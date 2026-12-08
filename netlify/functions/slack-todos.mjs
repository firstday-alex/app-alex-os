// Alex's to-dos from Slack for Today's moves. See src/collectors/slack-todos.js.
//
//   GET  /slack-todos                              reminders, the ECOM list and saved messages, read live
//   POST /slack-todos  { dismiss: key }            hide one here for today; it is back tomorrow
//   POST /slack-todos  { done: key, reminderId }   complete the reminder in Slack
//   POST /slack-todos  { done: key }               hide one here for good (only its hash is kept)
//   POST /slack-todos  { undo: key }               bring one back
//   POST /slack-todos  { edit: { key, action, value } }   change an ECOM list row in Slack:
//                      action due | checkIn (a date), assignee (a roster name), complete
//                      (src/send/slack-list-edit.js). The same edit on a ClickUp reminder
//                      goes to src/send/clickup-reminder.js instead (assignee there sets the
//                      title's initials; assignees are never touched)
//   POST /slack-todos  { create: { text, who, due, checkIn } }   a new ClickUp reminder
//   POST /slack-todos  { migrate: true, dryRun }   move the ECOM Slack List's open rows to the
//                      ClickUp reminders list, a batch at a time (src/send/reminders-migrate.js)
//
// GET also reads Alex's ClickUp reminders list (config clickup.reminders) into `lists`, with
// source "clickup", and says how many Slack List rows are still to move.

import { loadConfig } from "../../src/config.js";
import { createLogger } from "../../src/lib/logger.js";
import { Store } from "../../src/lib/storage.js";
import { isAuthorized, unauthorized, json } from "../../src/lib/dashboard-auth.js";
import { slackTodos, completeReminder } from "../../src/collectors/slack-todos.js";
import { editListItem } from "../../src/send/slack-list-edit.js";
import { readReminders } from "../../src/collectors/clickup-reminders.js";
import { findReminder, editReminder, createReminder } from "../../src/send/clickup-reminder.js";
import { migrateSlackList, readMigration } from "../../src/send/reminders-migrate.js";

const DONE_KEY = "slack/todos-done.json";
const KEEP_DAYS = 30;
const KEY = /^(todo|reminder|saved|list):[0-9a-f]{16}$/;

export default async (req) => {
  const auth = isAuthorized(req);
  if (!auth.ok) return unauthorized(auth.reason);
  const config = loadConfig();
  const logger = createLogger({ base: { fn: "slack-todos" } });
  const store = await Store.open({ config, logger });
  const read = async () => {
    const doc = (await store.backend.get(DONE_KEY)) ?? {};
    return { done: doc.done ?? {}, dismissed: doc.dismissed ?? {} };
  };
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: config.system?.timezone ?? "UTC" }).format(new Date());

  try {
    if (req.method === "GET") {
      const doc = await read();
      const hidden = [...Object.keys(doc.done), ...Object.entries(doc.dismissed).filter(([, day]) => day === today).map(([k]) => k)];
      const hiddenSet = new Set(hidden);
      const out = await slackTodos({ config, logger, done: hiddenSet });
      const notes = [...(out.notes ?? [])];
      let reminders = [];
      if (config.clickup?.reminders?.listId) {
        try {
          reminders = (await readReminders({ config, token: process.env.CLICKUP_TOKEN, logger })).filter((i) => !hiddenSet.has(i.key));
        } catch (err) {
          notes.push(`Your ClickUp reminders could not be read: ${err.message}`);
        }
      }
      // Slack List rows still to move: any open one is, once copied rows are ticked in Slack.
      const slackRows = (out.lists ?? []).length;
      const migration = await readMigration(store);
      return json({ ...out, lists: [...reminders, ...(out.lists ?? [])], notes, migration: { pending: slackRows, moved: Object.keys(migration.rows).length, enabled: Boolean(config.clickup?.reminders?.listId) } });
    }
    if (req.method !== "POST") return json({ error: "GET or POST." }, 405);
    const body = await req.json().catch(() => ({}));
    if (body.edit) {
      const { key, action, value } = body.edit;
      const task = await findReminder({ config, token: process.env.CLICKUP_TOKEN, key, logger }).catch(() => null);
      if (task) return json(await editReminder({ config, store, logger, key, action, value, task }));
      return json(await editListItem({ config, logger, store, key, action, value }));
    }
    if (body.create) {
      const c = body.create;
      return json(await createReminder({ config, store, logger, text: c.text, who: c.who ?? "", due: c.due || null, checkIn: c.checkIn || null }));
    }
    if (body.migrate) return json(await migrateSlackList({ config, store, logger, dryRun: Boolean(body.dryRun) }));

    const doc = await read();
    const key = String(body.done ?? body.dismiss ?? body.undo ?? "");
    if (!KEY.test(key)) return json({ error: "Which item?" }, 400);
    if (body.dismiss) doc.dismissed[key] = today;
    else if (body.done) {
      if (body.reminderId) await completeReminder({ config, logger, reminderId: body.reminderId });
      doc.done[key] = new Date().toISOString();
    } else {
      delete doc.done[key];
      delete doc.dismissed[key];
    }
    // Old marks fall away: an item past its window is not shown again anyway.
    const cutoff = Date.now() - KEEP_DAYS * 86_400_000;
    for (const [k, at] of Object.entries(doc.done)) if (Date.parse(at) < cutoff) delete doc.done[k];
    for (const [k, day] of Object.entries(doc.dismissed)) if (day < today) delete doc.dismissed[k];
    await store.backend.set(DONE_KEY, doc);
    return json({ ok: true });
  } catch (err) {
    logger.warn("slack_todos.failed", { err });
    return json({ error: err.message }, err.status ?? 500);
  }
};
