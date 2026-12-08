// Adding a ClickUp reminder from Slack: /ecom-reminder-alex and the Add ECOM reminder
// shortcut. What matters: Alex only, silence for anyone else; the message link (a reply's
// included) rides along as the Slack Ref Link; dates read the way they are written.

import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveDay, parseReminderText, cleanSlackText, handleReminderCommand, reminderModal, handleReminderShortcut, handleReminderSubmission, REMINDER_VIEW } from "../src/send/reminder-command.js";
import { messageLink } from "../src/send/slack-notes.js";

const today = "2026-12-08"; // a Tuesday
const now = new Date("2026-12-08T15:00:00Z");
const config = {
  system: { timezone: "America/Chicago" },
  people: { team: [{ name: "Blake Tucker" }, { name: "Alex Turney" }], alex: { name: "Alex Turney", slackUserId: "UALEX" } },
};

test("dates: today, tomorrow, the next weekday, 12/15 and ISO", () => {
  assert.equal(resolveDay("today", today), "2026-12-08");
  assert.equal(resolveDay("tomorrow", today), "2026-12-09");
  assert.equal(resolveDay("fri", today), "2026-12-11");
  assert.equal(resolveDay("Tuesday", today), "2026-12-15", "today's weekday means next week's");
  assert.equal(resolveDay("12/15", today), "2026-12-15");
  assert.equal(resolveDay("1/5", today), "2027-01-05", "a month-day already past is next year's");
  assert.equal(resolveDay("2026-12-20", today), "2026-12-20");
  assert.equal(resolveDay("someday", today), null);
});

test("the command text: link (a reply's thread kept), dates, and the reminder left over", () => {
  const link = "https://firstdayteam.slack.com/archives/C09DZE9AVS7/p1796228207957239?thread_ts=1796228100.000100&cid=C09DZE9AVS7";
  const p = parseReminderText(`BT: check the 90 day test <${link}> due:fri check:mon`, { today });
  assert.equal(p.text, "BT: check the 90 day test");
  assert.equal(p.link, link);
  assert.equal(p.due, "2026-12-11");
  assert.equal(p.checkIn, "2026-12-14");
  assert.deepEqual(p.problems, []);
  assert.match(parseReminderText("x due:someday", { today }).problems[0], /did not understand "due:someday"/);
  assert.equal(cleanSlackText("ask <@U1|blake> about <https://a.b/c|the doc>"), "ask @blake about the doc");
});

test("the command: Alex gets the reminder and its link; anyone else gets nothing", async () => {
  const made = [];
  const create = async (args) => {
    made.push(args);
    return { url: "https://app.clickup.com/t/new1", name: args.text };
  };
  const params = (user, text) => new URLSearchParams({ user_id: user, command: "/ecom-reminder-alex", text });
  assert.equal(await handleReminderCommand({ params: params("UOTHER", "hi"), config, create, now }), null);
  assert.equal(made.length, 0);

  const reply = await handleReminderCommand({ params: params("UALEX", "BT: next steps <https://w.slack.com/archives/C1/p1796228207957239> due:fri"), config, create, now });
  assert.equal(made[0].text, "BT: next steps");
  assert.equal(made[0].slackRef, "https://w.slack.com/archives/C1/p1796228207957239");
  assert.equal(made[0].due, "2026-12-11");
  assert.match(reply.text, /^Posted by Claude/);
  assert.match(reply.text, /Added to your ClickUp reminders: <https:\/\/app\.clickup\.com\/t\/new1\|BT: next steps>/);
  assert.match(reply.text, /Nobody is assigned/);
  assert.match((await handleReminderCommand({ params: params("UALEX", ""), config, create, now })).text, /Write the reminder after the command/);
});

test("the shortcut opens a form filled from the message, with the link to it; Alex only", async () => {
  const payload = { user: { id: "UALEX" }, trigger_id: "TR1", team: { domain: "firstdayteam" }, channel: { id: "C1" }, message: { ts: "1796228207.957239", thread_ts: "1796228100.000100", text: "Can <@U2|blake> decide next steps?" } };
  const link = messageLink(payload);
  assert.equal(link, "https://firstdayteam.slack.com/archives/C1/p1796228207957239?thread_ts=1796228100.000100&cid=C1");
  const calls = [];
  const call = async (method, body) => calls.push({ method, body });
  await handleReminderShortcut({ payload, config, link, call, token: "xoxb" });
  assert.equal(calls[0].method, "views.open");
  const view = calls[0].body.view;
  assert.equal(view.callback_id, REMINDER_VIEW);
  assert.equal(JSON.parse(view.private_metadata).link, link);
  assert.equal(view.blocks.find((b) => b.block_id === "text").element.initial_value, "Can @blake decide next steps?");
  assert.match(JSON.stringify(view.blocks[0]), /Claude, the Turnpups MOS bot/);
  const who = view.blocks.find((b) => b.block_id === "who").element.options.map((o) => o.value);
  assert.deepEqual(who, ["-", "Blake Tucker"], "Just me, then the team without Alex");

  const other = await handleReminderShortcut({ payload: { ...payload, user: { id: "UOTHER" } }, config, link, call, token: "xoxb" });
  assert.equal(other.ok, false);
  assert.equal(calls.length, 1);
});

test("the form saved: the reminder with the message link; past dates and empty text sent back", async () => {
  const made = [];
  const create = async (args) => {
    made.push(args);
    return { url: "https://app.clickup.com/t/new2", name: "BT: decide next steps" };
  };
  const view = reminderModal({ text: "", link: "https://w.slack.com/archives/C1/p1796228207957239", config });
  const submit = (values) => ({ user: { id: "UALEX" }, view: { ...view, state: { values } } });
  const ok = await handleReminderSubmission({
    payload: submit({ text: { v: { value: "decide next steps" } }, who: { v: { selected_option: { value: "Blake Tucker" } } }, due: { v: { selected_date: "2026-12-11" } }, check: { v: { selected_date: null } } }),
    config, create, now,
  });
  assert.equal(made[0].who, "Blake Tucker");
  assert.equal(made[0].slackRef, "https://w.slack.com/archives/C1/p1796228207957239");
  assert.equal(ok.response_action, "update");
  assert.match(JSON.stringify(ok.view), /app\.clickup\.com\/t\/new2/);

  const bad = await handleReminderSubmission({ payload: submit({ text: { v: { value: " " } }, due: { v: { selected_date: "2026-12-01" } } }), config, create, now });
  assert.deepEqual(bad, { response_action: "errors", errors: { text: "Write what to remember.", due: "Pick today or later." } });
  assert.equal(await handleReminderSubmission({ payload: { ...submit({}), user: { id: "UOTHER" } }, config, create, now }), null);
});
