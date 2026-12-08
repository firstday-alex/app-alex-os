// Writes to Alex's reminders list in ClickUp (config clickup.reminders), from the to-do rows
// on Start here. Narrow on purpose, like the other ClickUp writers:
//
//   only the reminders list: a task is found by its key among that list's open tasks, and
//     its list is checked again before any write
//   only these changes:
//     due       the task's due date (a date, today or later)
//     checkIn   the Ecom Check-in Date field (a date, today or later)
//     assignee  who it is about: rewrites the title's initials ("BT: ..."). Never the
//               assignees field: Alex wants nobody notified (2026-12-08)
//     complete  status to the list's done status
//   and create: a new task on that list, with no assignees
//
// Every write is recorded under clickup/writes/ in this app's storage.

import { httpJson } from "../lib/http.js";
import { fetchReminderTasks, titleFor, initialsOf } from "../collectors/clickup-reminders.js";
import { todoKey } from "../collectors/slack-todos.js";
import { dueMs } from "./clickup-due.js";

export class ReminderWriteError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const norm = (s) => String(s ?? "").trim().toLowerCase();
const roster = (config) => [...(config.people?.team ?? []), ...(config.people?.alex ? [config.people.alex] : [])];

function todayIn(config, now) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: config.system?.timezone ?? "UTC" }).format(now);
}

function checkDate(value, config, now) {
  if (!DAY.test(String(value)) || value < todayIn(config, now)) throw new ReminderWriteError("Pick a date from today on.");
  return dueMs(value);
}

async function send(config, { method, path, body, token, logger, fetchImpl, label }) {
  const http = config.system?.http ?? {};
  const { body: out } = await httpJson(`${config.clickup.apiBase}${path}`, {
    method,
    headers: { authorization: token },
    body,
    logger,
    label,
    fetchImpl,
    timeoutMs: http.timeoutMs,
    maxAttempts: Math.min(http.maxAttempts ?? 3, 3),
    backoffMsSchedule: http.backoffMsSchedule,
  });
  return out;
}

async function record(store, logger, entry) {
  try {
    await store?.backend?.set(`clickup/writes/${entry.at}-reminder-${entry.action}.json`, entry);
  } catch (err) {
    logger?.warn?.("reminder.audit_failed", { err });
  }
}

/** Whether a to-do key is one of the ClickUp reminders (it is, if a task on the list hashes to it). */
export async function findReminder({ config, token, key, logger, fetchImpl }) {
  if (!config.clickup?.reminders?.listId || !token) return null;
  const tasks = await fetchReminderTasks({ config, token, logger, fetchImpl });
  return tasks.find((t) => todoKey("list", `cu:${t.id}`) === key) ?? null;
}

export async function editReminder({ config, store, logger, fetchImpl, token = process.env.CLICKUP_TOKEN, key, action, value, task = null, now = new Date() }) {
  const cfg = config.clickup?.reminders;
  if (!cfg?.listId) throw new ReminderWriteError("No reminders list is set up.", 500);
  if (!token) throw new ReminderWriteError("CLICKUP_TOKEN is not set.", 500);
  if (!["due", "checkIn", "assignee", "complete"].includes(action)) throw new ReminderWriteError("Which change?");
  const found = task ?? (await findReminder({ config, token, key, logger, fetchImpl }));
  if (!found) throw new ReminderWriteError("That reminder is no longer open. Reload.", 404);
  if (String(found.list?.id ?? cfg.listId) !== String(cfg.listId)) throw new ReminderWriteError("That task is not on the reminders list.", 409);
  const id = String(found.id);
  const base = { at: now.toISOString(), actor: "dashboard", action, taskId: id, listId: cfg.listId };

  if (action === "due") {
    const ms = checkDate(value, config, now);
    await send(config, { method: "PUT", path: `/task/${id}`, body: { due_date: ms, due_date_time: false }, token, logger, fetchImpl, label: "clickup.reminder.due" });
    await record(store, logger, { ...base, from: found.due_date ?? null, to: ms, date: value });
    return { ok: true, action, value };
  }
  if (action === "checkIn") {
    if (!cfg.fields?.checkIn) throw new ReminderWriteError("The reminders list has no check-in field set up.", 409);
    const ms = checkDate(value, config, now);
    await send(config, { method: "POST", path: `/task/${id}/field/${cfg.fields.checkIn}`, body: { value: ms, value_options: { time: false } }, token, logger, fetchImpl, label: "clickup.reminder.check_in" });
    await record(store, logger, { ...base, to: ms, date: value });
    return { ok: true, action, value };
  }
  if (action === "assignee") {
    const person = roster(config).find((p) => norm(p.name) === norm(value));
    if (!person) throw new ReminderWriteError("Pick someone on the team roster.");
    const name = titleFor(found.name, person, config);
    // The title only. Assignees are never sent, so nobody is notified.
    await send(config, { method: "PUT", path: `/task/${id}`, body: { name }, token, logger, fetchImpl, label: "clickup.reminder.who" });
    await record(store, logger, { ...base, from: found.name, to: name, who: person.name });
    return { ok: true, action, value: person.name, name };
  }
  const status = cfg.doneStatus ?? "complete";
  await send(config, { method: "PUT", path: `/task/${id}`, body: { status }, token, logger, fetchImpl, label: "clickup.reminder.complete" });
  await record(store, logger, { ...base, to: status });
  return { ok: true, action, value: true };
}

/**
 * A new reminder on the list. `who` is a roster name or empty (Alex's own); `due` and
 * `checkIn` are optional dates; `slackRef` an optional Slack link. No assignees.
 */
export async function createReminder({ config, store, logger, fetchImpl, token = process.env.CLICKUP_TOKEN, text, who = "", due = null, checkIn = null, slackRef = null, description = null, now = new Date(), allowPast = false }) {
  const cfg = config.clickup?.reminders;
  if (!cfg?.listId) throw new ReminderWriteError("No reminders list is set up.", 500);
  if (!token) throw new ReminderWriteError("CLICKUP_TOKEN is not set.", 500);
  const clean = String(text ?? "").replace(/\s+/g, " ").trim();
  if (!clean) throw new ReminderWriteError("What is the reminder?");
  const person = who ? roster(config).find((p) => norm(p.name) === norm(who)) : null;
  if (who && !person) throw new ReminderWriteError("Pick someone on the team roster, or nobody.");
  const date = (v) => (v ? (allowPast ? (DAY.test(String(v)) ? dueMs(v) : null) : checkDate(v, config, now)) : null);
  const dueAt = date(due);
  const checkAt = date(checkIn);
  const name = titleFor(clean.slice(0, 250), person, config);
  const custom = [
    checkAt && cfg.fields?.checkIn ? { id: cfg.fields.checkIn, value: checkAt, value_options: { time: false } } : null,
    slackRef && cfg.fields?.slackRef && /^https:\/\//.test(slackRef) ? { id: cfg.fields.slackRef, value: slackRef } : null,
  ].filter(Boolean);
  const body = {
    name,
    ...(description || clean.length > 250 ? { markdown_description: [clean.length > 250 ? clean : "", description ?? ""].filter(Boolean).join("\n\n") } : {}),
    ...(dueAt ? { due_date: dueAt, due_date_time: false } : {}),
    ...(custom.length ? { custom_fields: custom } : {}),
    notify_all: false,
  };
  const task = await send(config, { method: "POST", path: `/list/${cfg.listId}/task`, body, token, logger, fetchImpl, label: "clickup.reminder.create" });
  await record(store, logger, { at: now.toISOString(), actor: "dashboard", action: "create", taskId: task?.id ?? null, listId: cfg.listId, name, who: person?.name ?? null, initials: person ? initialsOf(person.name) : null });
  return { ok: true, id: task?.id ?? null, url: task?.url ?? null, name };
}
