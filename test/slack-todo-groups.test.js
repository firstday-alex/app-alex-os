// Slack to-dos by when, and whose. What matters: each item shows once, in the most urgent
// group it fits; Yours / With others splits on who holds a list row; the one-click dates
// land on working days.

import { test } from "node:test";
import assert from "node:assert/strict";
import { groupSlackTodos, groupOf, isMine, ownerCounts, nextWorkingDay, nextMonday, addDays, daysBetween } from "../public/slack-todo-groups.js";

const today = "2026-12-08"; // a Tuesday
const now = Date.parse("2026-12-08T16:00:00Z");
const row = (key, extra = {}) => ({ key, kind: "list", text: key, ...extra });

test("each item lands in the most urgent group it fits", () => {
  const g = (i) => groupOf(i, { today, nowMs: now });
  assert.equal(g(row("a", { due: "2026-12-01", checkIn: "2026-12-05" })), "overdue", "overdue beats check-in");
  assert.equal(g(row("b", { due: "2026-12-20", checkIn: "2026-12-08" })), "checkin");
  assert.equal(g(row("c", { due: today })), "today");
  assert.equal(g(row("d", { due: "2026-12-15" })), "week");
  assert.equal(g(row("e", { due: "2026-12-16" })), "later");
  assert.equal(g(row("f")), "nodate");
  assert.equal(g({ kind: "reminder", at: "2026-12-08T10:00:00Z" }), "overdue", "a reminder whose time has passed");
  assert.equal(g({ kind: "reminder", at: "2026-12-08T20:00:00Z" }), "today");
  assert.equal(g({ kind: "reminder", at: null }), "nodate");
  assert.equal(g({ kind: "saved", at: "2026-11-01T00:00:00Z" }), "saved");
});

test("groups come in order, empty ones left out, oldest date first within one", () => {
  const items = [row("late2", { due: "2026-12-05" }), row("late1", { due: "2026-12-02" }), row("none"), { key: "s", kind: "saved" }];
  const groups = groupSlackTodos(items, { today, nowMs: now });
  assert.deepEqual(groups.map((x) => x.id), ["overdue", "nodate", "saved"]);
  assert.deepEqual(groups[0].items.map((i) => i.key), ["late1", "late2"]);
});

test("Yours is anything not held by someone else; With others is the rest", () => {
  const me = "Alex Turney";
  assert.equal(isMine(row("a", { owner: "alex turney" }), me), true);
  assert.equal(isMine(row("b"), me), true, "nobody on it");
  assert.equal(isMine(row("c", { owner: "Blake Tucker" }), me), false);
  assert.equal(isMine({ kind: "reminder" }, me), true);
  const items = [row("a", { owner: me }), row("c", { owner: "Blake Tucker", due: "2026-12-01" })];
  assert.deepEqual(ownerCounts(items, me), { all: 2, mine: 1, others: 1 });
  assert.deepEqual(groupSlackTodos(items, { today, nowMs: now, me, who: "others" }).flatMap((x) => x.items.map((i) => i.key)), ["c"]);
});

test("one-click dates: tomorrow skips the weekend, Mon is the coming Monday", () => {
  assert.equal(nextWorkingDay("2026-12-08"), "2026-12-09");
  assert.equal(nextWorkingDay("2026-12-11"), "2026-12-14", "Friday to Monday");
  assert.equal(nextMonday("2026-12-08"), "2026-12-14");
  assert.equal(nextMonday("2026-12-14"), "2026-12-21", "on a Monday, the next one");
  assert.equal(addDays("2026-12-31", 1), "2027-01-01");
  assert.equal(daysBetween("2026-11-26", today), 12);
});

test("ClickUp reminders: quick actions write to ClickUp; a nudge goes to whoever the initials name, never to Alex", async () => {
  const { rowActions, nudgeWho } = await import("../public/slack-todo-groups.js");
  assert.deepEqual(rowActions({ kind: "list", source: "clickup" }), ["quick", "nudge", "checkIn", "due", "assignee", "complete"]);
  assert.ok(rowActions({ kind: "list" }).includes("complete"), "a Slack List row keeps its edits");
  assert.deepEqual(rowActions({ kind: "reminder" }), ["dismiss", "done"]);
  assert.equal(nudgeWho({ owner: "Blake Tucker" }, "Alex Turney"), "Blake Tucker");
  assert.equal(nudgeWho({ owner: "Alex Turney" }, "Alex Turney"), "");
  assert.equal(nudgeWho({ owner: "ZZ (not on the roster)" }, "Alex Turney"), "");
});

test("a ClickUp reminder is dated by its check-in first, its due date only without one", async () => {
  const { groupOf, groupSlackTodos } = await import("../public/slack-todo-groups.js");
  const today = "2026-12-08";
  const cu = (x) => ({ kind: "list", source: "clickup", ...x });
  assert.equal(groupOf(cu({ checkIn: "2026-12-14" }), { today }), "week", "a check-in with no due date is not 'no date'");
  assert.equal(groupOf(cu({ checkIn: "2026-12-08" }), { today }), "checkin");
  assert.equal(groupOf(cu({ checkIn: "2026-12-01" }), { today }), "checkin");
  assert.equal(groupOf(cu({ checkIn: "2027-01-20", due: "2026-12-10" }), { today }), "later", "the check-in decides, not the due date");
  assert.equal(groupOf(cu({ due: "2026-12-01", checkIn: "2026-12-20" }), { today }), "overdue", "past due still shows as overdue");
  assert.equal(groupOf(cu({ due: "2026-12-08" }), { today }), "today");
  assert.equal(groupOf(cu({}), { today }), "nodate");
  const week = groupSlackTodos([cu({ key: "a", checkIn: "2026-12-12", due: "2026-12-09" }), cu({ key: "b", checkIn: "2026-12-10" })], { today })[0];
  assert.deepEqual(week.items.map((i) => i.key), ["b", "a"], "sorted by check-in");
});
