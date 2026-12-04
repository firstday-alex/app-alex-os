// The writes behind the Backlog clean-up. See netlify/functions/backlog-fix.mjs.
//
// One ticket, one field at a time, and only an open ticket on the backlog the latest
// readout holds: this cleans the backlog, it is not a general way to edit ClickUp.
//
//   priority   PUT /task/{id}  { priority: 1..4 }             urgent, high, normal, low
//   due        PUT /task/{id}  { due_date, due_date_time }    a date, today to a year out
//   begin      POST /task/{id}/field/{Ecom Begin Date} { value: ms }   within a year either way
//   assignee   PUT /task/{id}  { assignees: { add: [id] } }   a roster person; only adds
//   close      PUT /task/{id}  { status: <closeStatus> }      the backlog's closed status
//   rock | tactic | ready | category   POST /task/{id}/field/{fieldId} { value: optionId }
//                              an option the field has, as the readout read it
//
// Every write is recorded under clickup/writes/.

import { httpJson } from "../lib/http.js";
import { dueMs, DueWriteError } from "./clickup-due.js";

export class BacklogWriteError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

const PRIORITY = { urgent: 1, high: 2, normal: 3, low: 4 };
const DROPDOWN = { rock: "rock", tactic: "tactic", ready: "readyToStart", category: "taskCategory" };
export const BACKLOG_FIELDS = ["priority", "due", "begin", "assignee", "close", ...Object.keys(DROPDOWN)];

function dropdownFieldId(config, report, field) {
  if (field === "rock") return config.clickup.customFields?.bigSwing?.id ?? null;
  if (field === "tactic") return config.clickup.customFields?.leadershipPriority?.id ?? null;
  if (field === "ready") return config.clickup.customFields?.readyToStart?.id ?? null;
  if (field === "category") return config.clickup.customFields?.taskCategory?.id ?? null;
  return null;
}

export async function setBacklogField({ config, store, logger, token, taskId, field, value, fetchImpl, now = new Date() }) {
  const id = String(taskId ?? "");
  if (!/^[a-z0-9]+$/i.test(id)) throw new BacklogWriteError("Which ticket?");
  if (!BACKLOG_FIELDS.includes(field)) throw new BacklogWriteError("That field cannot be set from here.");
  if (!token) throw new BacklogWriteError("CLICKUP_TOKEN is not set.", 500);

  const report = await store.getLatestReport({});
  const backlog = report?.detail?.backlog;
  const task = (backlog?.items ?? []).find((t) => String(t.id) === id);
  if (!task) throw new BacklogWriteError("That ticket is not on the backlog in the latest readout. Refresh and try again.", 409);
  if (task.bucket === "done" || task.closed) throw new BacklogWriteError("That ticket is already done.", 409);

  const cu = config.clickup;
  let url = `${cu.apiBase}/task/${id}`;
  let method = "PUT";
  let body;
  let from = null;
  let to = value ?? null;

  if (field === "priority") {
    const p = String(value ?? "").toLowerCase();
    if (!PRIORITY[p]) throw new BacklogWriteError("Pick Urgent, High, Normal or Low.");
    body = { priority: PRIORITY[p] };
    from = task.priority ?? null;
    to = p;
  } else if (field === "due") {
    let ms;
    try {
      ms = dueMs(value);
    } catch (err) {
      if (err instanceof DueWriteError) throw new BacklogWriteError(err.message);
      throw err;
    }
    if (ms < now.getTime() - 2 * 86_400_000) throw new BacklogWriteError("That date has passed. Pick today or later.");
    if (ms > now.getTime() + 366 * 86_400_000) throw new BacklogWriteError("Pick a date within the next year.");
    body = { due_date: ms, due_date_time: false };
    from = task.dueDate ?? null;
    to = ms;
  } else if (field === "begin") {
    // 📅 Ecom Begin Date, a date custom field: POST /task/{id}/field/{fieldId} { value: ms }.
    const fieldId = cu.customFields?.ecomBeginDate?.id;
    if (!fieldId) throw new BacklogWriteError("The Ecom Begin Date field is not configured.", 500);
    let ms;
    try {
      ms = dueMs(value);
    } catch (err) {
      if (err instanceof DueWriteError) throw new BacklogWriteError(err.message);
      throw err;
    }
    if (ms < now.getTime() - 366 * 86_400_000 || ms > now.getTime() + 366 * 86_400_000) throw new BacklogWriteError("Pick a date within a year of today.");
    url = `${cu.apiBase}/task/${id}/field/${fieldId}`;
    method = "POST";
    body = { value: ms, value_options: { time: false } };
    from = task.ecomBeginDate ?? null;
    to = ms;
  } else if (field === "assignee") {
    const roster = [...(config.people?.team ?? []), ...(config.people?.alex ? [config.people.alex] : [])];
    const person = roster.find((p) => p.clickupUserId != null && String(p.clickupUserId) === String(value));
    if (!person) throw new BacklogWriteError("Pick someone on the team roster.");
    body = { assignees: { add: [Number(person.clickupUserId)], rem: [] } };
    to = person.name ?? String(person.clickupUserId);
  } else if (field === "close") {
    const status = config.clickup.backlogCleanup?.closeStatus;
    if (!status) throw new BacklogWriteError("No closed status is configured for the backlog (clickup.backlogCleanup.closeStatus).", 500);
    body = { status };
    from = task.status ?? null;
    to = status;
  } else {
    const fieldId = dropdownFieldId(config, report, field);
    if (!fieldId) throw new BacklogWriteError(`The ${field} field is not configured.`, 500);
    const options = backlog?.options?.[DROPDOWN[field]] ?? [];
    const option = options.find((o) => String(o.id) === String(value ?? ""));
    if (!option) throw new BacklogWriteError("Pick one of the options the field has in ClickUp.");
    url = `${cu.apiBase}/task/${id}/field/${fieldId}`;
    method = "POST";
    body = { value: option.id };
    const current = field === "rock" ? task.bigSwing : field === "tactic" ? task.leadershipPriority : field === "ready" ? task.readyToStart : task.taskCategory;
    from = current?.label ?? null;
    to = option.label;
  }

  const http = config.system.http ?? {};
  await httpJson(url, {
    method,
    headers: { authorization: token },
    body,
    logger,
    label: `clickup.backlog.set_${field}`,
    fetchImpl,
    timeoutMs: http.timeoutMs,
    maxAttempts: Math.min(http.maxAttempts ?? 3, 3),
    backoffMsSchedule: http.backoffMsSchedule,
  });

  const at = now.toISOString();
  const entry = { at, actor: "dashboard", where: "backlog clean-up", field, taskId: id, name: task.name, from, to };
  try {
    await store.backend.set(`clickup/writes/${at}-backlog-${field}.json`, entry);
  } catch (err) {
    logger?.warn?.("backlog_fix.audit_failed", { err });
  }
  logger?.info?.("backlog_fix.set", { field });
  return { taskId: id, field, value: to };
}
