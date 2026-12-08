// Alex's reminders in ClickUp: the "Alex Turney Reminders" list (config clickup.reminders).
//
// Alex, 2026-12-08: "move the to-do lists from slack to this new alex turney reminder project
// on clickup ... i dont want to use assignees at all ... because i dont want them getting
// notifications". So who a reminder is about is written in its title, as initials:
//
//   "BT: Next Steps 90 Day"   about Blake Tucker (BT, from the roster in config/people.json)
//   "Draft the Q1 rock list"  no initials: Alex's own
//   "ZZ: Something"           initials nobody on the roster has: shown as "ZZ (not on the
//                             roster)", never guessed
//
// Read here into the same shape as a Slack List row (kind "list"), so From Slack on Start
// here draws, groups and acts on both alike. Nothing is written here.

import { httpJson } from "../lib/http.js";
import { todoKey } from "./slack-todos.js";
import { zonedParts } from "../lib/time.js";

const PREFIX = /^\s*([A-Za-z]{2,3})\s*:\s*(.+)$/s;

/** "Blake Tucker" -> "BT"; one word -> its first two letters. */
export function initialsOf(name) {
  const words = String(name ?? "").trim().split(/\s+/).filter(Boolean);
  if (!words.length) return "";
  if (words.length === 1) return words[0].slice(0, 2).toUpperCase();
  return `${words[0][0]}${words[words.length - 1][0]}`.toUpperCase();
}

/** Roster people by initials. Initials two people share map to nobody, so they are never guessed. */
export function rosterByInitials(config) {
  const people = [...(config.people?.team ?? []), ...(config.people?.alex ? [config.people.alex] : [])];
  const byKey = new Map();
  const seen = new Set();
  for (const p of people) {
    if (!p?.name || seen.has(p.name)) continue;
    seen.add(p.name);
    const k = String(p.initials ?? initialsOf(p.name)).toUpperCase();
    byKey.set(k, byKey.has(k) ? null : p);
  }
  return byKey;
}

/** A title split into who and what. */
export function parseTitle(title, config) {
  const m = String(title ?? "").match(PREFIX);
  if (!m) return { initials: null, person: null, text: String(title ?? "").trim() };
  const initials = m[1].toUpperCase();
  return { initials, person: rosterByInitials(config).get(initials) ?? null, text: m[2].trim() };
}

/**
 * The title for `text` about `person`: their initials in front, replacing any already there.
 * Alex: none. Nobody chosen: the text as written, so initials typed into it are kept.
 */
export function titleFor(text, person, config) {
  if (!person) return String(text ?? "").trim();
  const clean = parseTitle(text, config).text;
  const alex = config.people?.alex?.name;
  if (alex && person.name === alex) return clean;
  return `${String(person.initials ?? initialsOf(person.name)).toUpperCase()}: ${clean}`;
}

/** A ClickUp date (ms) as the calendar day in Alex's zone. */
export function dayOf(ms, timeZone) {
  const n = Number(ms);
  return Number.isFinite(n) && n > 0 ? zonedParts(new Date(n), timeZone).dateKey : null;
}

const fieldValue = (task, id) => (task.custom_fields ?? []).find((f) => f.id === id)?.value ?? null;

/** One ClickUp reminder as a to-do row. */
export function reminderItem(task, config) {
  const cfg = config.clickup?.reminders ?? {};
  const tz = config.system?.timezone ?? "America/Chicago";
  const { initials, person, text } = parseTitle(task.name, config);
  const alex = config.people?.alex?.name ?? null;
  const owner = person ? person.name : initials ? `${initials} (not on the roster)` : alex;
  const links = [
    fieldValue(task, cfg.fields?.slackRef) ? { url: fieldValue(task, cfg.fields.slackRef), label: "Slack" } : null,
    fieldValue(task, cfg.fields?.clickupRef) ? { url: fieldValue(task, cfg.fields.clickupRef), label: "ClickUp ref" } : null,
  ].filter(Boolean);
  return {
    key: todoKey("list", `cu:${task.id}`),
    kind: "list",
    source: "clickup",
    list: cfg.name ?? "ClickUp reminders",
    text,
    initials,
    unknownInitials: Boolean(initials && !person),
    owner,
    due: dayOf(task.due_date, tz),
    checkIn: dayOf(fieldValue(task, cfg.fields?.checkIn), tz),
    status: task.status?.status ?? null,
    at: task.date_created ? new Date(Number(task.date_created)).toISOString() : null,
    url: task.url ?? null,
    links,
    refLinks: true,
  };
}

/** The open tasks on the reminders list, raw. */
export async function fetchReminderTasks({ config, token, logger, fetchImpl }) {
  const cfg = config.clickup?.reminders;
  if (!cfg?.listId) return [];
  if (!token) throw new Error("CLICKUP_TOKEN is not set.");
  const http = config.system?.http ?? {};
  const out = [];
  for (let page = 0; page < 10; page++) {
    const url = `${config.clickup.apiBase}/list/${cfg.listId}/task?${new URLSearchParams({ page: String(page), include_closed: "false", subtasks: "true" })}`;
    const { body } = await httpJson(url, {
      headers: { authorization: token },
      logger,
      label: "clickup.reminders.list",
      fetchImpl,
      timeoutMs: http.timeoutMs,
      maxAttempts: Math.min(http.maxAttempts ?? 3, 3),
      backoffMsSchedule: http.backoffMsSchedule,
    });
    out.push(...(body?.tasks ?? []));
    if (body?.last_page !== false || !(body?.tasks ?? []).length) break;
  }
  return out;
}

/** Open reminders as to-do rows, soonest due first. */
export async function readReminders({ config, token, logger, fetchImpl }) {
  const tasks = await fetchReminderTasks({ config, token, logger, fetchImpl });
  const done = String(config.clickup?.reminders?.doneStatus ?? "complete").toLowerCase();
  return tasks
    .filter((t) => String(t.status?.status ?? "").toLowerCase() !== done && t.status?.type !== "closed")
    .map((t) => reminderItem(t, config))
    .sort((a, b) => String(a.due ?? "9999").localeCompare(String(b.due ?? "9999")));
}
