// Backlog clean-up (Alex, 2026-12-03): Urgent needs a date; about 3 High and 3 Normal per
// person; every ticket carries ECOM ROCK, an assignee, Ready to Start and Task Category;
// requests first; stale Low offered for closing. And the write behind each fix: one
// field, only on an open backlog ticket the latest readout holds.

import { test } from "node:test";
import assert from "node:assert/strict";
import { backlogCleanup, missingFields, isRequest } from "../public/backlog-cleanup.js";
import { setBacklogField } from "../src/send/clickup-backlog.js";
import { dropdownOn, dropdownOptions } from "../src/collectors/clickup.js";

const DAY = 86_400_000;
const now = Date.UTC(2026, 11, 3);
const ak = { id: "1", username: "Akansha" };
const bt = { id: "2", username: "Blake" };
const full = { bigSwing: { optionId: "r1", label: "Upsells" }, readyToStart: { optionId: "rd", label: "Ready" }, taskCategory: { optionId: "c1", label: "Design" } };
const t = (id, priority, extra = {}) => ({ id, name: `T${id}`, bucket: "notStarted", priority, assignees: [ak], dateUpdated: now - DAY, ...full, ...extra });

test("Urgent needs an Ecom Begin Date; a due date alone does not count", () => {
  const c = backlogCleanup([t("a", "urgent", { ecomBeginDate: null }), t("b", "urgent", { ecomBeginDate: now }), t("c", "urgent", { ecomBeginDate: null, dueDate: now + DAY }), t("d", "urgent")], { now });
  assert.deepEqual(c.urgentNoDate.map((x) => x.id), ["a", "c"], "d comes from a readout that never read the field, so it is not judged");
});

test("Ecom Begin Date is written to its date field", async () => {
  const cfg = { ...config, clickup: { ...config.clickup, customFields: { ...config.clickup.customFields, ecomBeginDate: { id: "F_BEGIN" } } } };
  const calls = [];
  const store = { getLatestReport: async () => report, backend: { set: async () => {} } };
  const fetchImpl = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  };
  await setBacklogField({ config: cfg, store, token: "pk", taskId: "b1", field: "begin", value: "2026-12-03", fetchImpl, now: new Date(now) });
  assert.equal(calls[0].url, "https://api.clickup.com/api/v2/task/b1/field/F_BEGIN");
  assert.equal(new Date(calls[0].body.value).toISOString().slice(0, 10), "2026-12-03");
});

test("over the per-person target, the least ready are suggested to move down a level", () => {
  const items = [
    t("h1", "high"),
    t("h2", "high", { dueDate: now + DAY }),
    t("h3", "high"),
    t("h4", "high", { readyToStart: { optionId: "nr", label: "Not Ready to Start" }, bigSwing: null }),
    t("n1", "normal", { assignees: [bt] }),
  ];
  const c = backlogCleanup(items, { now, highPerPerson: 3, normalPerPerson: 3 });
  assert.equal(c.overCap.length, 1);
  const g = c.overCap[0];
  assert.equal(g.person.name, "Akansha");
  assert.equal(g.level, "high");
  assert.equal(g.over, 1);
  assert.equal(g.moveTo, "normal");
  assert.deepEqual(g.tickets.filter((x) => x.suggestDown).map((x) => x.id), ["h4"]);
  assert.equal(g.tickets[0].id, "h2", "Ready with a date is kept first");
});

test("over on Normal suggests Low; nobody assigned is not capped", () => {
  const items = [1, 2, 3, 4, 5].map((i) => t(`n${i}`, "normal", { assignees: [bt] })).concat([t("x", "normal", { assignees: [] })]);
  const c = backlogCleanup(items, { now });
  assert.equal(c.overCap.length, 1);
  assert.equal(c.overCap[0].moveTo, "low");
  assert.equal(c.overCap[0].over, 2);
});

test("missing fields are named, and completeness counts tickets with all four", () => {
  assert.deepEqual(missingFields({ assignees: [] }), ["rock", "assignee", "ready", "category"]);
  const c = backlogCleanup([t("ok", "low"), t("bad", "high", { taskCategory: null, assignees: [] })], { now });
  assert.equal(c.complete, 1);
  assert.deepEqual(c.missing.map((x) => [x.id, x.missing]), [["bad", ["assignee", "category"]]]);
});

test("requests: New Request or the outside-request tag; stale is Low untouched past the limit", () => {
  assert.equal(isRequest({ readyToStart: { label: "New Request" } }), true);
  assert.equal(isRequest({ tags: ["outside-request"] }), true);
  assert.equal(isRequest({ readyToStart: { label: "Ready" }, tags: [] }), false);
  const c = backlogCleanup([t("old", "low", { dateUpdated: now - 90 * DAY }), t("fresh", "low"), t("oldhigh", "high", { dateUpdated: now - 90 * DAY })], { now, staleDays: 60 });
  assert.deepEqual(c.stale.map((x) => [x.id, x.idleDays]), [["old", 90]]);
  assert.equal(c.noPriority.length, 0);
});

test("done and closed tickets are left out", () => {
  const c = backlogCleanup([t("d", "urgent", { bucket: "done" }), t("c", "urgent", { closed: true })], { now });
  assert.equal(c.total, 0);
});

test("dropdowns are read from the task's own copy of the field, by id or orderindex", () => {
  const task = { custom_fields: [{ id: "f", value: 1, type_config: { options: [{ id: "a", name: "Design", orderindex: 0 }, { id: "b", name: "Dev", orderindex: 1 }] } }] };
  assert.deepEqual(dropdownOn(task, "f"), { optionId: "b", label: "Dev" });
  assert.equal(dropdownOn({ custom_fields: [{ id: "f", value: null }] }, "f"), null);
  assert.deepEqual(dropdownOptions([task], "f"), [{ id: "a", label: "Design" }, { id: "b", label: "Dev" }]);
});

/* ---------------------------------- the write ---------------------------------- */

const config = {
  clickup: {
    apiBase: "https://api.clickup.com/api/v2",
    customFields: { bigSwing: { id: "F_ROCK" }, readyToStart: { id: "F_READY" }, taskCategory: { id: "F_CAT" } },
    backlogCleanup: { closeStatus: "completed" },
  },
  people: { team: [{ name: "Blake", clickupUserId: 2 }] },
  system: { http: { maxAttempts: 1 } },
};
const report = {
  detail: {
    clickup: { tasks: [{ id: "sprint1", name: "On the sprint", bucket: "inProgress" }] },
    backlog: {
      items: [{ id: "b1", name: "Backlog one", bucket: "notStarted", priority: "high" }, { id: "b2", name: "Done one", bucket: "done" }],
      options: { rock: [{ id: "opt-r", label: "Upsells" }], readyToStart: [{ id: "opt-rd", label: "Ready" }], taskCategory: [{ id: "opt-c", label: "Design" }] },
    },
  },
};

function harness() {
  const calls = [];
  const written = [];
  const store = { getLatestReport: async () => report, backend: { set: async (k, v) => written.push([k, v]) } };
  const fetchImpl = async (url, init) => {
    calls.push({ url, method: init.method, body: JSON.parse(init.body) });
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  };
  const set = (field, value, taskId = "b1") => setBacklogField({ config, store, token: "pk", taskId, field, value, fetchImpl, now: new Date(now) });
  return { calls, written, set };
}

test("each field goes to ClickUp the way ClickUp takes it, and is recorded", async () => {
  const h = harness();
  await h.set("priority", "normal");
  await h.set("rock", "opt-r");
  await h.set("ready", "opt-rd");
  await h.set("category", "opt-c");
  await h.set("assignee", "2");
  await h.set("close", "");
  assert.deepEqual(h.calls, [
    { url: "https://api.clickup.com/api/v2/task/b1", method: "PUT", body: { priority: 3 } },
    { url: "https://api.clickup.com/api/v2/task/b1/field/F_ROCK", method: "POST", body: { value: "opt-r" } },
    { url: "https://api.clickup.com/api/v2/task/b1/field/F_READY", method: "POST", body: { value: "opt-rd" } },
    { url: "https://api.clickup.com/api/v2/task/b1/field/F_CAT", method: "POST", body: { value: "opt-c" } },
    { url: "https://api.clickup.com/api/v2/task/b1", method: "PUT", body: { assignees: { add: [2], rem: [] } } },
    { url: "https://api.clickup.com/api/v2/task/b1", method: "PUT", body: { status: "completed" } },
  ]);
  assert.equal(h.written.length, 6);
  assert.ok(h.written.every(([k]) => k.startsWith("clickup/writes/")));
});

test("refuses sprint tickets, done tickets, unknown options, off-roster people and other fields", async () => {
  const h = harness();
  await assert.rejects(h.set("priority", "high", "sprint1"), /not on the backlog/);
  await assert.rejects(h.set("priority", "high", "b2"), /already done/);
  await assert.rejects(h.set("priority", "asap"), /Urgent, High, Normal or Low/);
  await assert.rejects(h.set("rock", "nope"), /options the field has/);
  await assert.rejects(h.set("assignee", "99"), /roster/);
  await assert.rejects(h.set("name", "x"), /cannot be set/);
  assert.equal(h.calls.length, 0);
});

test("old and stale: open tickets untouched 30+ days or created 90+ days ago, untouched longest first, once each", async () => {
  const { oldAndStale } = await import("../public/backlog-cleanup.js");
  const list = oldAndStale(
    [
      { id: "a", where: "backlog", bucket: "notStarted", dateUpdated: now - 40 * DAY, dateCreated: now - 50 * DAY },
      { id: "b", where: "sprint", bucket: "inProgress", dateUpdated: now - 2 * DAY, dateCreated: now - 120 * DAY },
      { id: "c", where: "backlog", bucket: "notStarted", dateUpdated: now - 95 * DAY, dateCreated: now - 200 * DAY },
      { id: "d", where: "backlog", bucket: "done", dateUpdated: now - 99 * DAY, dateCreated: now - 300 * DAY },
      { id: "e", where: "backlog", bucket: "notStarted", dateUpdated: now - DAY, dateCreated: now - 10 * DAY },
      { id: "c", where: "sprint", bucket: "notStarted", dateUpdated: now - 95 * DAY, dateCreated: now - 200 * DAY },
    ],
    { now },
  );
  assert.deepEqual(list.map((t) => [t.id, t.why]), [["c", ["stale", "old"]], ["a", ["stale"]], ["b", ["old"]]]);
  assert.equal(list[0].idleDays, 95);
});

test("ladders up: TACTIC, else a rock, else BAU, else nothing; above Low with nothing is flagged", async () => {
  const { laddersUp } = await import("../public/backlog-cleanup.js");
  assert.equal(laddersUp({ leadershipPriority: { optionId: "t" } }), "tactic");
  assert.equal(laddersUp({ bigSwing: { optionId: "r", label: "Upsells" } }), "rock");
  assert.equal(laddersUp({ bigSwing: { optionId: "b", label: "Business as usual" } }), "bau");
  assert.equal(laddersUp({}), null);
  const c = backlogCleanup(
    [
      t("high-none", "high", { bigSwing: null }),
      t("low-none", "low", { bigSwing: null }),
      t("normal-bau", "normal", { bigSwing: { optionId: "b", label: "Business as usual" } }),
      t("req-none", "high", { bigSwing: null, tags: ["outside-request"] }),
      t("stale-rock", "low", { dateUpdated: now - 90 * DAY }),
      t("stale-none", "low", { bigSwing: null, dateUpdated: now - 70 * DAY }),
    ],
    { now },
  );
  assert.deepEqual(c.offStrategy.map((x) => x.id), ["high-none", "req-none"], "Low is fine, BAU is BAU; a triaged request is judged like any ticket");
  assert.deepEqual(c.stale.map((x) => x.id), ["stale-none", "stale-rock"], "laddering up to nothing goes first");
});

test("the TACTIC field can be set on a backlog ticket", async () => {
  const cfg = { ...config, clickup: { ...config.clickup, customFields: { ...config.clickup.customFields, leadershipPriority: { id: "F_TAC" } } } };
  const rep = { detail: { backlog: { ...report.detail.backlog, options: { ...report.detail.backlog.options, tactic: [{ id: "opt-t", label: "Lead Quiz" }] } } } };
  const calls = [];
  const store = { getLatestReport: async () => rep, backend: { set: async () => {} } };
  const fetchImpl = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
  };
  const out = await setBacklogField({ config: cfg, store, token: "pk", taskId: "b1", field: "tactic", value: "opt-t", fetchImpl, now: new Date(now) });
  assert.deepEqual(calls, [{ url: "https://api.clickup.com/api/v2/task/b1/field/F_TAC", body: { value: "opt-t" } }]);
  assert.equal(out.value, "Lead Quiz");
});

test("a request with a priority and an owner is triaged, whatever its tag or Ready to Start say", async () => {
  const { needsTriage } = await import("../public/backlog-cleanup.js");
  const school = t("school", "normal", { tags: ["outside-request"], readyToStart: { optionId: "nr", label: "New Request" } });
  assert.equal(needsTriage(school), false);
  assert.equal(needsTriage({ ...school, assignees: [] }), true);
  assert.equal(needsTriage({ ...school, priority: null }), true);
  const c = backlogCleanup([school, t("promo", "urgent", { tags: ["outside-request"], dueDate: now + DAY })], { now });
  assert.equal(c.requests.length, 0);
  assert.deepEqual(c.missing.map((x) => [x.id, x.missing]), [["school", ["ready"]]], "New Request left in Ready to Start shows as a field to set");
});

test("a TACTIC that names no standup tactic (Bug, BAU Campaign) is business as usual, not strategy", async () => {
  const { laddersUp } = await import("../public/backlog-cleanup.js");
  const strategic = new Set(["t-quiz"]);
  assert.equal(laddersUp({ leadershipPriority: { optionId: "t-quiz" } }, strategic), "tactic");
  assert.equal(laddersUp({ leadershipPriority: { optionId: "t-bug", label: "Bug" } }, strategic), "bau");
  assert.equal(laddersUp({ leadershipPriority: { optionId: "t-bug" }, bigSwing: { optionId: "r", label: "Upsells" } }, strategic), "rock");
  assert.equal(laddersUp({ leadershipPriority: { optionId: "t-bug" } }), "tactic", "without the standup list, any TACTIC counts");
});
