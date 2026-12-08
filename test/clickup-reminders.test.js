// Alex's ClickUp reminders (2026-12-08). What matters: who a reminder is about comes from
// the title's initials and is never guessed; writes touch only the reminders list and never
// the assignees field; the move from the Slack List copies each row once and then ticks it.

import { test } from "node:test";
import assert from "node:assert/strict";
import { parseTitle, titleFor, initialsOf, reminderItem, readReminders, rosterByInitials } from "../src/collectors/clickup-reminders.js";
import { editReminder, createReminder } from "../src/send/clickup-reminder.js";
import { migrateSlackList, planRow, MIGRATION_KEY } from "../src/send/reminders-migrate.js";
import { todoKey } from "../src/collectors/slack-todos.js";

const LIST = "1700220000002083";
const config = {
  system: { timezone: "America/Chicago", http: { maxAttempts: 1 }, slack: { todoLists: ["F0LIST1"] } },
  clickup: {
    apiBase: "https://api.clickup.com/api/v2",
    reminders: { listId: LIST, name: "ClickUp reminders", doneStatus: "complete", fields: { checkIn: "CHK", slackRef: "SREF", clickupRef: "CREF" } },
  },
  people: {
    team: [{ name: "Blake Tucker", clickupUserId: "1" }, { name: "Robson Lopes", clickupUserId: "2" }, { name: "Alex Turney", clickupUserId: "9" }],
    alex: { name: "Alex Turney", clickupUserId: "9" },
  },
};
const now = new Date("2026-12-08T15:00:00Z");

function memStore() {
  const map = new Map();
  return { map, backend: { async get(k) { return map.has(k) ? structuredClone(map.get(k)) : null; }, async set(k, v) { map.set(k, structuredClone(v)); } } };
}

test("who comes from the title's initials, matched to the roster, never guessed", () => {
  assert.equal(initialsOf("Blake Tucker"), "BT");
  assert.deepEqual(parseTitle("BT: Next Steps 90 Day", config).person?.name, "Blake Tucker");
  assert.equal(parseTitle("bt : lower case works", config).person?.name, "Blake Tucker");
  const unknown = parseTitle("ZZ: Someone else", config);
  assert.equal(unknown.initials, "ZZ");
  assert.equal(unknown.person, null);
  assert.equal(parseTitle("Draft the Q1 rock list", config).initials, null);
  // Two people sharing initials map to nobody.
  const twins = { people: { team: [{ name: "Bo Tan" }, { name: "Bea Toms" }] } };
  assert.equal(rosterByInitials(twins).get("BT"), null);
});

test("titleFor puts initials in front, replacing any there; Alex gets none; nobody keeps what was typed", () => {
  assert.equal(titleFor("Next steps", { name: "Blake Tucker" }, config), "BT: Next steps");
  assert.equal(titleFor("BT: Next steps", { name: "Robson Lopes" }, config), "RL: Next steps");
  assert.equal(titleFor("BT: Next steps", { name: "Alex Turney" }, config), "Next steps");
  assert.equal(titleFor("ZZ: typed by hand", null, config), "ZZ: typed by hand");
});

test("a ClickUp task reads as a to-do row: dates as days in Chicago, links, and yours with no initials", () => {
  const task = {
    id: "1gaax8jb9qx", name: "BT: Next Steps 90 Day", url: "https://app.clickup.com/t/1gaax8jb9qx", status: { status: "to do" },
    date_created: String(Date.parse("2026-12-01T15:00:00Z")),
    due_date: String(Date.UTC(2026, 11, 10, 17)),
    custom_fields: [{ id: "CHK", value: String(Date.UTC(2026, 11, 9, 17)) }, { id: "SREF", value: "https://firstdayteam.slack.com/archives/C1/p1" }],
  };
  const row = reminderItem(task, config);
  assert.equal(row.key, todoKey("list", "cu:1gaax8jb9qx"));
  assert.equal(row.source, "clickup");
  assert.equal(row.text, "Next Steps 90 Day");
  assert.equal(row.owner, "Blake Tucker");
  assert.equal(row.due, "2026-12-10");
  assert.equal(row.checkIn, "2026-12-09");
  assert.deepEqual(row.links, [{ url: "https://firstdayteam.slack.com/archives/C1/p1", label: "Slack" }]);
  assert.equal(reminderItem({ ...task, name: "Just mine" }, config).owner, "Alex Turney");
  assert.equal(reminderItem({ ...task, name: "ZZ: who" }, config).owner, "ZZ (not on the roster)");
});

/** A fake ClickUp: the reminders list's tasks, and every write recorded. */
function clickup(tasks) {
  const writes = [];
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const method = init.method ?? "GET";
    if (method === "GET" && u.pathname === `/api/v2/list/${LIST}/task`) {
      return new Response(JSON.stringify({ tasks, last_page: true }), { status: 200, headers: { "content-type": "application/json" } });
    }
    writes.push({ method, path: u.pathname, body: init.body ? JSON.parse(init.body) : null });
    const out = method === "POST" && u.pathname.endsWith("/task") ? { id: `new${writes.length}`, url: `https://app.clickup.com/t/new${writes.length}` } : {};
    return new Response(JSON.stringify(out), { status: 200, headers: { "content-type": "application/json" } });
  };
  return { fetchImpl, writes };
}

const open = (id, name, extra = {}) => ({ id, name, status: { status: "to do", type: "open" }, list: { id: LIST }, ...extra });

test("reads only open reminders, soonest due first", async () => {
  const { fetchImpl } = clickup([open("a", "Later", { due_date: String(Date.UTC(2026, 11, 20, 17)) }), open("b", "Done one", { status: { status: "complete", type: "closed" } }), open("c", "Sooner", { due_date: String(Date.UTC(2026, 11, 9, 17)) })]);
  const rows = await readReminders({ config, token: "pk", fetchImpl });
  assert.deepEqual(rows.map((r) => r.text), ["Sooner", "Later"]);
});

test("edits: due, check-in, who (the title only, never assignees), complete; each recorded", async () => {
  const task = open("t1", "BT: Next steps");
  const { fetchImpl, writes } = clickup([task]);
  const store = memStore();
  const key = todoKey("list", "cu:t1");
  await editReminder({ config, store, fetchImpl, token: "pk", key, action: "due", value: "2026-12-10", now });
  await editReminder({ config, store, fetchImpl, token: "pk", key, action: "checkIn", value: "2026-12-09", now });
  const who = await editReminder({ config, store, fetchImpl, token: "pk", key, action: "assignee", value: "Robson Lopes", now });
  await editReminder({ config, store, fetchImpl, token: "pk", key, action: "complete", now });
  assert.equal(who.name, "RL: Next steps");
  assert.deepEqual(writes.map((w) => `${w.method} ${w.path}`), ["PUT /api/v2/task/t1", "POST /api/v2/task/t1/field/CHK", "PUT /api/v2/task/t1", "PUT /api/v2/task/t1"]);
  assert.deepEqual(writes[0].body, { due_date: Date.UTC(2026, 11, 10, 17), due_date_time: false });
  assert.deepEqual(writes[2].body, { name: "RL: Next steps" });
  assert.deepEqual(writes[3].body, { status: "complete" });
  assert.ok(writes.every((w) => !("assignees" in (w.body ?? {}))), "assignees are never sent");
  assert.equal([...store.map.keys()].filter((k) => k.startsWith("clickup/writes/")).length, 4);
  await assert.rejects(editReminder({ config, store, fetchImpl, token: "pk", key, action: "due", value: "2026-12-01", now }), /from today on/);
  await assert.rejects(editReminder({ config, store, fetchImpl, token: "pk", key: todoKey("list", "cu:other"), action: "complete", now }), /no longer open/);
  await assert.rejects(editReminder({ config, store, fetchImpl, token: "pk", key, action: "assignee", value: "Nobody Known", now }), /roster/);
  // A task found but on another list is refused.
  await assert.rejects(editReminder({ config, store, fetchImpl, token: "pk", key, action: "complete", task: { ...task, list: { id: "999" } }, now }), /not on the reminders list/);
});

test("create: on the reminders list, initials in the title, no assignees, nobody notified", async () => {
  const { fetchImpl, writes } = clickup([]);
  const store = memStore();
  const made = await createReminder({ config, store, fetchImpl, token: "pk", text: "Next steps on 90 day", who: "Blake Tucker", due: "2026-12-10", checkIn: "2026-12-09", now });
  assert.equal(made.name, "BT: Next steps on 90 day");
  assert.equal(writes[0].path, `/api/v2/list/${LIST}/task`);
  assert.equal(writes[0].body.notify_all, false);
  assert.ok(!("assignees" in writes[0].body));
  assert.deepEqual(writes[0].body.custom_fields, [{ id: "CHK", value: Date.UTC(2026, 11, 9, 17), value_options: { time: false } }]);
  await assert.rejects(createReminder({ config, store, fetchImpl, token: "pk", text: " ", now }), /What is the reminder/);
  await assert.rejects(createReminder({ config, store, fetchImpl, token: "pk", text: "x", who: "Stranger", now }), /roster/);
});

test("a Slack row's plan: roster holder's initials, Alex none, someone off the roster named in the description", () => {
  const row = { key: "list:0000000000000001", text: "Draft rocks", owner: "Blake Tucker", due: "2026-12-01", url: "https://w.slack.com/lists/T/F?record_id=R1", links: [{ url: "https://app.clickup.com/t/x", label: "spec" }] };
  const p = planRow(row, config, "2026-12-08");
  assert.equal(p.who, "Blake Tucker");
  assert.equal(p.due, "2026-12-01", "a past due date is kept as it was");
  assert.match(p.description, /Moved from the ECOM Slack List on 2026-12-08/);
  assert.match(p.description, /spec: https:\/\/app\.clickup\.com\/t\/x/);
  assert.equal(planRow({ ...row, owner: "Alex Turney" }, config, "2026-12-08").who, "Alex Turney");
  const off = planRow({ ...row, owner: "Drew Smith" }, config, "2026-12-08");
  assert.equal(off.who, "");
  assert.equal(off.text, "DS: Draft rocks");
  assert.match(off.description, /With Drew Smith \(not on the team roster\)/);
});

test("the move copies each Slack row once, then ticks it; a second run copies nothing again", async () => {
  const slackRows = [
    { id: "Rec1", fields: [{ column_id: "Col1", text: "Draft rocks" }, { column_id: "Col3", date: ["2026-12-10"] }, { column_id: "Col2", checkbox: [false] }] },
    { id: "Rec2", fields: [{ column_id: "Col1", text: "Call vendor" }, { column_id: "Col2", checkbox: [false] }] },
  ];
  const ticked = new Set();
  const cu = clickup([]);
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    if (u.host === "slack.com") {
      const method = u.pathname.split("/").pop();
      const replies = {
        "auth.test": () => ({ ok: true, user_id: "UALEX", url: "https://w.slack.com/", team_id: "T1" }),
        "reminders.list": () => ({ ok: true, reminders: [] }),
        "stars.list": () => ({ ok: true, items: [] }),
        "slackLists.items.list": () => ({ ok: true, list: { title: "ECOM", list_metadata: { schema: [{ id: "Col1", name: "Name" }, { id: "Col3", name: "Due Date", type: "date" }, { id: "Col2", name: "Done", type: "checkbox" }] } }, items: slackRows.filter((r) => !ticked.has(r.id)) }),
        "slackLists.items.update": () => {
          ticked.add(JSON.parse(init.body).cells[0].row_id);
          return { ok: true };
        },
      };
      const reply = replies[method]?.();
      return new Response(JSON.stringify(reply ?? { ok: true }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return cu.fetchImpl(url, init);
  };
  const env = { SLACK_USER_TOKEN: "xoxp-1", CLICKUP_TOKEN: "pk" };
  const store = memStore();

  const dry = await migrateSlackList({ config, store, env, fetchImpl, now, dryRun: true });
  assert.equal(dry.pending, 2);
  assert.equal(cu.writes.length, 0, "a dry run writes nothing");

  const first = await migrateSlackList({ config, store, env, fetchImpl, now, batch: 1 });
  assert.equal(first.ticked, 1);
  assert.equal(first.pending, 1);
  const second = await migrateSlackList({ config, store, env, fetchImpl, now });
  assert.equal(second.ticked, 1);
  assert.equal(second.pending, 0);
  assert.equal(cu.writes.filter((w) => w.method === "POST").length, 2, "one ClickUp task per row");
  assert.deepEqual([...ticked].sort(), ["Rec1", "Rec2"]);
  assert.equal(cu.writes[0].body.custom_fields?.find((f) => f.id === "SREF")?.value, "https://w.slack.com/lists/T1/F0LIST1?record_id=Rec1");
  assert.equal(Object.keys((await store.backend.get(MIGRATION_KEY)).rows).length, 2);

  const again = await migrateSlackList({ config, store, env, fetchImpl, now });
  assert.equal(again.pending, 0);
  assert.equal(cu.writes.filter((w) => w.method === "POST").length, 2, "nothing copied twice");
});
