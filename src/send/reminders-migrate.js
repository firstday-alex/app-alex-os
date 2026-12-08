// Moves the open rows of Alex's ECOM Slack List to his ClickUp reminders list (Alex,
// 2026-12-08: "move the to-do lists from slack to this new alex turney reminder project on
// clickup"; then "copy, then tick in Slack").
//
// For each open row, in order:
//   1. create a ClickUp reminder: the row's text, the holder's initials in front (a roster
//      person; Alex or nobody: none; someone off the roster: their initials, and their name in
//      the description), its due and check-in dates as they are (past ones kept, so nothing
//      looks newer than it is), and the Slack Ref Link back to the row. No assignees.
//   2. tick the row done in Slack, so it is tracked in one place.
//
// Safe to run again: each row's ClickUp task is recorded (clickup/reminders-migration.json)
// the moment it is made, so a row is never copied twice, and a row copied but not yet ticked
// is only ticked. A run does at most `batch` rows, so one call stays inside a function's
// time limit; the page calls again until nothing is pending.

import { slackTodos } from "../collectors/slack-todos.js";
import { initialsOf } from "../collectors/clickup-reminders.js";
import { createReminder } from "./clickup-reminder.js";
import { editListItem } from "./slack-list-edit.js";

export const MIGRATION_KEY = "clickup/reminders-migration.json";

const norm = (s) => String(s ?? "").trim().toLowerCase();

export async function readMigration(store) {
  const doc = (await store?.backend?.get(MIGRATION_KEY)) ?? null;
  return { rows: doc?.rows ?? {}, startedAt: doc?.startedAt ?? null, lastRunAt: doc?.lastRunAt ?? null };
}

/** How a Slack row becomes a reminder: its title text, who, and a note. */
export function planRow(row, config, today) {
  const people = [...(config.people?.team ?? []), ...(config.people?.alex ? [config.people.alex] : [])];
  const person = row.owner ? people.find((p) => norm(p.name) === norm(row.owner)) ?? null : null;
  const offRoster = Boolean(row.owner && !person);
  const text = offRoster ? `${initialsOf(row.owner)}: ${row.text}` : row.text;
  const linkLines = (row.links ?? []).map((l) => `- ${l.label ? `${l.label}: ` : ""}${l.url}`);
  const description = [
    `Moved from the ECOM Slack List on ${today}.`,
    offRoster ? `With ${row.owner} (not on the team roster).` : "",
    linkLines.length ? `Links in the Slack row:\n${linkLines.join("\n")}` : "",
  ].filter(Boolean).join("\n\n");
  return { key: row.key, text, who: person?.name ?? "", due: row.due ?? null, checkIn: row.checkIn ?? null, slackRef: row.url ?? null, description, owner: row.owner ?? null, offRoster };
}

/**
 * @param dryRun true to list what would move without writing anything
 * @returns { moved: [...], ticked, pending, plan?, errors }
 */
export async function migrateSlackList({ config, store, logger, env = process.env, fetchImpl, now = new Date(), dryRun = false, batch = 8 }) {
  const token = env.CLICKUP_TOKEN;
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: config.system?.timezone ?? "UTC" }).format(now);
  const slack = await slackTodos({ config, env, logger, fetchImpl, now });
  const rows = (slack.lists ?? []).filter((r) => r.source !== "clickup");
  const state = await readMigration(store);
  const plan = rows.map((r) => ({ ...planRow(r, config, today), copied: Boolean(state.rows[r.key]?.taskId) }));
  if (dryRun) return { pending: plan.length, plan, notes: slack.notes ?? [] };

  const save = async () => {
    await store.backend.set(MIGRATION_KEY, { rows: state.rows, startedAt: state.startedAt ?? now.toISOString(), lastRunAt: new Date().toISOString() });
  };
  const moved = [];
  const errors = [];
  let ticked = 0;
  for (const p of plan.slice(0, batch)) {
    try {
      if (!state.rows[p.key]?.taskId) {
        const made = await createReminder({ config, store, logger, fetchImpl, token, text: p.text, who: p.who, due: p.due, checkIn: p.checkIn, slackRef: p.slackRef, description: p.description, now, allowPast: true });
        state.rows[p.key] = { taskId: made.id, url: made.url, at: new Date().toISOString(), ticked: false };
        await save();
        moved.push({ text: made.name, url: made.url });
      }
      await editListItem({ config, env, logger, fetchImpl, store, key: p.key, action: "complete", now });
      state.rows[p.key].ticked = true;
      await save();
      ticked += 1;
    } catch (err) {
      errors.push(`${p.text.slice(0, 60)}: ${err.message}`);
      logger?.warn?.("reminders_migrate.row_failed", { err });
    }
  }
  return { moved, ticked, pending: Math.max(0, plan.length - ticked), errors };
}
