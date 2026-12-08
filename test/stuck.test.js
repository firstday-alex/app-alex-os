// Stuck tickets: one card per ticket whichever stuck checks caught it, ranked worst first,
// with the numbers it leads with.

import { test } from "node:test";
import assert from "node:assert/strict";
import { stuckTickets, stuckCount } from "../public/stuck.js";

const DAY = 86400000;
const now = Date.parse("2026-12-08T15:00:00Z");
const stale = (id) => ({ id: `clickup.stale_in_status:${id}`, rule: "clickup.stale_in_status", severity: "attention", layer: 2, subject: { type: "task", id } });
const stalled = (id) => ({ id: `clickup.stalled:${id}`, rule: "clickup.stalled", severity: "attention", layer: 2, subject: { type: "task", id }, values: { idleDays: 3 } });
const task = (id, inStatus, idle, open, extra = {}) => [
  id,
  { id, name: `T${id}`, url: `https://x/${id}`, status: "in progress", assignees: [{ username: "Blake Tucker" }], statusAge: { days: inStatus, exact: true }, idleDays: idle, sprintAge: { days: open, bound: false }, dateCreated: now - 400 * DAY, staleThresholdDays: 7, ...extra },
];

test("a ticket caught by both checks is one card, carrying both flags, the stale one leading", () => {
  const tasks = new Map([task("1", 13, 3, 26)]);
  const [card, ...rest] = stuckTickets([stalled("1"), stale("1")], tasks, now);
  assert.equal(rest.length, 0);
  assert.equal(card.flags.length, 2);
  assert.equal(card.primary.rule, "clickup.stale_in_status");
  assert.equal(card.daysInStatus, 13);
  // Days in the sprint, not since the ticket was created 400 days ago.
  assert.equal(card.daysInSprint, 26);
  assert.equal(card.sprintBound, false);
  assert.equal(card.idleDays, 3);
  assert.equal(card.limit, 7);
  assert.equal(card.pastLimit, true);
  assert.equal(card.untouched, true);
  assert.equal(stuckCount([stalled("1"), stale("1"), stalled("2"), { id: "x", rule: "nextstep.idle" }]), 2);
});

test("worst first: days in status, then days untouched, then days in sprint", () => {
  const tasks = new Map([task("a", 6, 1, 3), task("b", 13, 1, 4), task("c", 6, 4, 2), task("d", 6, 4, 40)]);
  const order = stuckTickets([stale("a"), stale("b"), stalled("c"), stalled("d")], tasks, now).map((c) => c.taskId);
  assert.deepEqual(order, ["b", "d", "c", "a"]);
});

test("a lower bound on time in status is kept as one, and a missing ticket still makes a card", () => {
  const tasks = new Map([task("1", 11, 3, 2, { statusAge: { days: 11, exact: false } })]);
  const [a, b] = stuckTickets([stale("1"), { ...stalled("9"), subject: { type: "task", id: "9", label: "Gone" } }], tasks, now);
  assert.equal(a.exact, false);
  assert.equal(b.name, "Gone");
  assert.equal(b.daysInStatus, null);
  assert.equal(b.daysInSprint, null);
  assert.equal(b.idleDays, 3);
});
