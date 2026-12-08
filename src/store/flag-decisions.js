// Every decision Alex makes on a flag, as it is made (Alex, 2026-12-08: the flag report card).
//
// The flag ledger keeps only the decision in force, and only while the flag is raised, and
// the 8 AM readouts miss what happens during the day: a flag hidden for today at 10 is gone
// by the next morning. So each decision is also appended here, with what it meant:
//
//   fixed        Done / I fixed it
//   waiting      Waiting on someone
//   never        Never show again
//   notProblem   Not a problem
//   hiddenToday  Dismiss / hide for today
//   snoozed      Snoozed for some working days
//   undone       the decision was taken back
//
// Kept 90 days. A failure here never blocks the decision itself.

import { shiftDateKey } from "../lib/time.js";

export const DECISIONS_KEY = "flags/decisions.json";
export const NEVER_NOTE = "never show again";
export const HIDDEN_NOTE = "hidden for today";
const KEEP_DAYS = 90;
const MAX_ENTRIES = 5000;

/** What a triage meant, from its status and note. */
export function outcomeOf(status, note = "") {
  const n = String(note ?? "").trim().toLowerCase();
  if (status == null) return "undone";
  if (status === "done") return "fixed";
  if (status === "waiting") return "waiting";
  if (status === "dismissed") return n === NEVER_NOTE ? "never" : "notProblem";
  if (status === "snoozed") return n === HIDDEN_NOTE ? "hiddenToday" : "snoozed";
  return "undone";
}

/** A flag key is `<rule>:<subject>`. */
export const ruleOfKey = (key) => String(key ?? "").split(":")[0];

export async function readDecisions(backend) {
  const doc = await backend.get(DECISIONS_KEY);
  return Array.isArray(doc?.entries) ? doc.entries : [];
}

/** Appends one decision; drops what is older than 90 days. */
export async function logDecision(backend, { key, status, note, by = "dashboard", date, at = new Date().toISOString() }) {
  if (!key || !date) return;
  const entries = await readDecisions(backend);
  const floor = shiftDateKey(date, -KEEP_DAYS);
  const kept = entries.filter((e) => (e.date ?? "") >= floor);
  kept.push({ at, date, key, rule: ruleOfKey(key), outcome: outcomeOf(status, note), by });
  await backend.set(DECISIONS_KEY, { updatedAt: at, entries: kept.slice(-MAX_ENTRIES) });
}
