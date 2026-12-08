// The flag report card (Alex, 2026-12-08): every decision on a flag is logged as it is made,
// and each rule's report counts what became of its flags, telling "never show again" from
// "not a problem" and counting what was only hidden for later.

import { test } from "node:test";
import assert from "node:assert/strict";
import { outcomeOf, ruleOfKey, logDecision, readDecisions, DECISIONS_KEY } from "../src/store/flag-decisions.js";
import { FlagLedger } from "../src/store/flag-ledger.js";
import { ruleHealth } from "../src/delta/rule-health.js";

function memBackend() {
  const map = new Map();
  return { map, async get(k) { return map.has(k) ? structuredClone(map.get(k)) : null; }, async set(k, v) { map.set(k, structuredClone(v)); }, async keys() { return [...map.keys()]; } };
}

test("each button's decision is named for what it meant", () => {
  assert.equal(outcomeOf("done"), "fixed");
  assert.equal(outcomeOf("waiting"), "waiting");
  assert.equal(outcomeOf("dismissed", "never show again"), "never");
  assert.equal(outcomeOf("dismissed", "not our problem"), "notProblem");
  assert.equal(outcomeOf("snoozed", "hidden for today"), "hiddenToday");
  assert.equal(outcomeOf("snoozed"), "snoozed");
  assert.equal(outcomeOf(null), "undone");
  assert.equal(ruleOfKey("clickup.stalled:868abc"), "clickup.stalled");
});

test("a decision saved through the ledger is logged; the log keeps 90 days", async () => {
  const backend = memBackend();
  const ledger = new FlagLedger(backend, null);
  await ledger.setTriage("clickup.stalled:1", { status: "snoozed", calendarDays: 1, note: "hidden for today" }, { today: "2026-12-08" });
  await ledger.setTriage("clickup.stalled:2", { status: "dismissed", note: "never show again" }, { today: "2026-12-08" });
  const log = await readDecisions(backend);
  assert.deepEqual(log.map((d) => [d.rule, d.outcome, d.date]), [["clickup.stalled", "hiddenToday", "2026-12-08"], ["clickup.stalled", "never", "2026-12-08"]]);
  await backend.set(DECISIONS_KEY, { entries: [{ date: "2026-08-01", key: "a:1", outcome: "fixed" }, ...log] });
  await logDecision(backend, { key: "a:2", status: "done", date: "2026-12-08" });
  assert.ok(!(await readDecisions(backend)).some((d) => d.date === "2026-08-01"), "older than 90 days is dropped");
});

const flag = (rule, id, extra = {}) => ({ rule, key: `${rule}:${id}`, severity: "attention", ...extra });

test("the report card counts each outcome, and a rule you keep putting off is suggested", () => {
  const history = [{ dateKey: "2026-12-01", flags: [flag("a.put_off", 1), flag("a.put_off", 2), flag("a.put_off", 3), flag("b.useful", 1), flag("b.useful", 2), flag("b.useful", 3), flag("c.noise", 1), flag("c.noise", 2), flag("c.noise", 3)] }];
  const today = [flag("a.put_off", 1), flag("a.put_off", 2), flag("a.put_off", 3), flag("c.noise", 3, { openDays: 6 })];
  const decisions = [
    { at: "1", date: "2026-12-02", key: "a.put_off:1", outcome: "hiddenToday" },
    { at: "2", date: "2026-12-03", key: "a.put_off:2", outcome: "hiddenToday" },
    { at: "3", date: "2026-12-03", key: "b.useful:1", outcome: "fixed" },
    { at: "4", date: "2026-12-03", key: "b.useful:2", outcome: "waiting" },
    { at: "5", date: "2026-12-04", key: "c.noise:1", outcome: "never" },
    { at: "6", date: "2026-12-04", key: "c.noise:2", outcome: "notProblem" },
    { at: "7", date: "2026-12-05", key: "b.useful:3", outcome: "never" },
    { at: "8", date: "2026-12-06", key: "b.useful:3", outcome: "undone" },
  ];
  const h = ruleHealth({ history, today, dateKey: "2026-12-08", decisions });
  const r = Object.fromEntries(h.rules.map((x) => [x.rule, x]));
  assert.equal(r["a.put_off"].hidden, 2);
  assert.equal(r["a.put_off"].verdict, "pushed off");
  assert.equal(r["a.put_off"].suggest, true);
  assert.equal(r["b.useful"].fixed, 1);
  assert.equal(r["b.useful"].waiting, 1);
  assert.equal(r["b.useful"].never, 0, "an undone decision does not count");
  assert.equal(r["b.useful"].verdict, "needs you");
  assert.equal(r["c.noise"].never, 1);
  assert.equal(r["c.noise"].notProblem, 1);
  assert.equal(r["c.noise"].ignored, 1);
  assert.equal(r["c.noise"].verdict, "ignored");
  assert.equal(h.totals.raised, 9);
  assert.equal(h.totals.fixed, 1);
  assert.equal(h.rules[0].suggest, true, "suggested rules first");
});
