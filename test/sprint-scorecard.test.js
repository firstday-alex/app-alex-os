// The sprint scorecard (Alex, 2026-12-08): each weekly sprint read from its official
// readouts. Planned is what was on the sprint at the first readout and not already done;
// last sprint's done work, the Last Sprint list and parked tickets are left out.

import { test } from "node:test";
import assert from "node:assert/strict";
import { sprintScorecard, weekOf, updateScorecards, SCORECARD_KEY } from "../src/delta/sprint-scorecard.js";
import { retroLines, retroText } from "../public/scorecard.js";

const config = {
  clickup: { lastSprintListId: "LAST" },
  people: { team: [{ name: "Blake Tucker", clickupUserId: "1" }, { name: "Robson Lopes", clickupUserId: "2" }] },
};
const t = (id, bucket, who = "1", extra = {}) => ({ id, name: `T${id}`, url: `u/${id}`, bucket, status: bucket === "done" ? "done (this sprint)" : "to do", listId: "SPRINT", assignees: [{ id: who }], bigSwing: null, ...extra });

test("weeks start on Monday", () => {
  assert.equal(weekOf("2026-12-08"), "2026-12-07");
  assert.equal(weekOf("2026-12-07"), "2026-12-07");
  assert.equal(weekOf("2026-12-13"), "2026-12-07", "Sunday belongs to the week before it");
});

test("planned, added, done, dropped and carried are read from the week's readouts", () => {
  const mon = [t("a", "notStarted"), t("b", "notStarted", "2", { bigSwing: "Rock X" }), t("c", "notStarted"), t("old", "done"), t("last", "done", "1", { listId: "LAST" }), t("p", "notStarted", "1", { name: "[Waiting for Test Slot] thing" })];
  const wed = [t("a", "done"), t("b", "inProgress", "2", { bigSwing: "Rock X" }), t("c", "notStarted"), t("d", "notStarted", "2")];
  const fri = [t("a", "done"), t("b", "inProgress", "2", { bigSwing: "Rock X" }), t("d", "done", "2")];
  const nextMon = [t("b", "inProgress", "2")];
  const card = sprintScorecard({ week: "2026-11-30", readouts: [{ dateKey: "2026-12-04", tasks: fri }, { dateKey: "2026-11-30", tasks: mon }, { dateKey: "2026-12-02", tasks: wed }], nextFirst: nextMon, config });
  assert.equal(card.committed, 3, "a, b, c: not old (done when first seen), not Last Sprint, not parked");
  assert.equal(card.committedDone, 1);
  assert.equal(card.added, 1);
  assert.equal(card.addedDone, 1);
  assert.equal(card.done, 2);
  assert.equal(card.notDone, 1);
  assert.equal(card.dropped, 1, "c left the sprint undone");
  assert.equal(card.carried, 1);
  assert.equal(card.onRock, 1);
  assert.equal(card.partial, false);
  const blake = card.people.find((p) => p.name === "Blake Tucker");
  assert.deepEqual([blake.committed, blake.committedDone, blake.dropped], [2, 1, 1]);
  assert.deepEqual(card.lists.dropped.map((x) => x.id), ["c"]);
  const open = sprintScorecard({ week: "2026-11-30", readouts: [{ dateKey: "2026-11-30", tasks: mon }], config });
  assert.equal(open.carried, null, "unknown until next Monday's readout");
  assert.equal(open.partial, true);
});

test("the retro names the numbers and what to do", () => {
  const card = { week: "2026-11-30", committed: 10, committedDone: 5, added: 6, addedDone: 2, done: 7, notDone: 4, dropped: 1, carried: 4, total: 16, onRock: 6, people: [{ name: "Blake Tucker", committed: 4, committedDone: 1, notDone: 3 }, { name: "Robson Lopes", committed: 6, committedDone: 4, notDone: 1 }] };
  const prev = { committed: 10, committedDone: 8, total: 10, onRock: 7 };
  const text = retroLines(card, prev).map((l) => l.text);
  assert.match(text[0], /Did 5 of 10 planned tickets \(50%\) \(down from 80% the week before\)\. Plan less/);
  assert.match(text[1], /6 tickets came in after Monday \(38% of the sprint\), 2 done\. More than a third/);
  assert.match(text[2], /4 tickets carried into the next sprint: Blake 3, Robson 1/);
  assert.match(text.join("\n"), /38% of the sprint was on a rock \(down from 70%/);
  assert.match(text.join("\n"), /Finished under half of what they planned: Blake 1 of 4/);
  assert.match(retroText(card, prev), /^Sprint retro, week of 2026-11-30\n• Did 5/);
});

test("past weeks are kept once final; this week is rebuilt with today's tickets", async () => {
  const map = new Map();
  const backend = { async get(k) { return map.has(k) ? structuredClone(map.get(k)) : null; }, async set(k, v) { map.set(k, structuredClone(v)); }, async keys(p) { return [...map.keys()].filter((k) => k.startsWith(p)); } };
  const report = (tasks) => ({ detail: { clickup: { tasks } } });
  map.set("reports/2026-11-30-official-x", report([t("a", "notStarted")]));
  map.set("reports/2026-12-04-official-x", report([t("a", "done")]));
  map.set("reports/2026-12-07-official-x", report([t("b", "notStarted")]));
  const weeks = await updateScorecards({ store: { backend }, config, dateKey: "2026-12-08", todayTasks: [t("b", "done")] });
  assert.deepEqual(weeks.map((w) => [w.week, w.partial, w.done]), [["2026-11-30", false, 1], ["2026-12-07", true, 1]]);
  assert.ok(map.get(SCORECARD_KEY).weeks["2026-11-30"]);
});
