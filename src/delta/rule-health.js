// Rule check: which kinds of flag get acted on, and which sit there ignored.
//
// A flag that nobody acts on is noise, and noise is what makes the real P1s easy to miss.
// This counts, for each rule over the last two weeks of official readouts, how many
// distinct flags it raised and what became of each one:
//
//   acted      Alex marked it Done or Waiting on someone
//   dismissed  Alex marked it Not a problem
//   cleared    it stopped being raised without Alex touching it (the team fixed it);
//              `fast` of those were gone within two readouts
//   ignored    still raised today, untouched, and open a working week or more
//
// Verdicts:
//   needs you      Alex acts on a fair share of them
//   ignored        never acted on, and most sit untouched or get marked not a problem.
//                  Suggested for Hygiene: still listed, never in the queue, never
//                  escalated. The numbers go with the suggestion so the call is Alex's,
//                  and a quieted rule can be brought back at any time.
//   clears itself  never acted on, and most are gone within two days anyway. Shown, not
//                  suggested: the team may be fixing them because the readout asked.
//   mixed          anything else, or too few to say
//
// The flag report card (Alex, 2026-12-08) adds what each decision was, from the decision log
// (src/store/flag-decisions.js), which also sees what the 8 AM readouts miss: a flag hidden
// for today, or put away for good. A flag's last decision in the window counts:
//
//   fixed / waiting          acted (as before)
//   never / notProblem       dismissed (as before), now told apart
//   hiddenToday / snoozed    hidden: pushed off, not decided
//
// One more verdict:
//   pushed off     never acted on, and you keep hiding most of them for later. Suggested
//                  for Tidy-ups too: a flag you keep putting off is raised too early or
//                  too often.
//
// Plain counting over stored reports. Nothing here decides; it only reports and suggests.

import { isContext } from "./flags.js";

export const RULE_HEALTH_DEFAULTS = { lookbackDays: 28, minRaised: 3, ignoredAfterWorkingDays: 5 };

const ACTED = new Set(["done", "waiting"]);

/** A flag raised at P2 by its rule, so moving it to Hygiene means something. */
const atAttention = (f) => f.severity === "attention" || f.originalSeverity === "attention" || f.quieted === true;

/**
 * @param {object} args
 * @param {Array<{dateKey:string, flags:object[]}>} args.history  past official readouts, any order
 * @param {object[]} args.today        today's annotated flags (age and triage on them)
 * @param {string} args.dateKey
 * @param {Set<string>|string[]} [args.quiet]  rules already moved to Hygiene
 * @param {object} [args.opts]
 */
export function ruleHealth({ history = [], today = [], dateKey, quiet = [], decisions = [], opts = {} }) {
  const o = { ...RULE_HEALTH_DEFAULTS, ...opts };
  const quietSet = new Set(quiet);
  const days = [...history].filter((r) => r?.dateKey && r.dateKey < dateKey).sort((a, b) => a.dateKey.localeCompare(b.dateKey));
  const all = [...days, { dateKey, flags: today }];

  const keys = new Map(); // key -> { rule, statuses:Set, attention:boolean }
  for (const day of all) {
    for (const f of day.flags ?? []) {
      if (isContext(f) || !f.rule) continue;
      const key = f.key ?? String(f.id ?? "").replace(/^(\d{4}-\d{2}-\d{2}|nodate):/, "");
      if (!keys.has(key)) keys.set(key, { rule: f.rule, statuses: new Set(), attention: false, seen: 0 });
      const k = keys.get(key);
      k.seen += 1;
      if (f.triage?.status) k.statuses.add(f.triage.status);
      if (atAttention(f)) k.attention = true;
    }
  }
  const todayByKey = new Map(today.filter((f) => f.key).map((f) => [f.key, f]));
  // Each flag's last decision in the window, from the log; "undone" takes one back.
  const since = days[0]?.dateKey ?? dateKey;
  const lastDecision = new Map();
  for (const d of [...decisions].filter((x) => x?.key && (x.date ?? "") >= since).sort((a, b) => String(a.at).localeCompare(String(b.at)))) {
    if (d.outcome === "undone") lastDecision.delete(d.key);
    else lastDecision.set(d.key, d.outcome);
  }

  const rules = new Map();
  for (const [key, k] of keys) {
    if (!rules.has(k.rule)) rules.set(k.rule, { rule: k.rule, raised: 0, acted: 0, fixed: 0, waiting: 0, dismissed: 0, never: 0, notProblem: 0, hidden: 0, cleared: 0, fast: 0, ignored: 0, open: 0, canQuiet: false });
    const r = rules.get(k.rule);
    r.raised += 1;
    if (k.attention) r.canQuiet = true;
    const now = todayByKey.get(key);
    const logged = lastDecision.get(key);
    if (logged) {
      if (logged === "fixed" || logged === "waiting") {
        r.acted += 1;
        r[logged] += 1;
      } else if (logged === "never" || logged === "notProblem") {
        r.dismissed += 1;
        r[logged] += 1;
      } else r.hidden += 1;
      continue;
    }
    const acted = [...k.statuses].some((s) => ACTED.has(s));
    if (acted) {
      r.acted += 1;
      r[k.statuses.has("done") ? "fixed" : "waiting"] += 1;
    } else if (k.statuses.has("dismissed")) {
      r.dismissed += 1;
      r.notProblem += 1;
    } else if (k.statuses.has("snoozed")) r.hidden += 1;
    else if (!now) {
      r.cleared += 1;
      if (k.seen <= 2) r.fast += 1;
    }
    else if (!now.triage && (now.openDays ?? 0) >= o.ignoredAfterWorkingDays) r.ignored += 1;
    else r.open += 1;
  }

  const out = [...rules.values()].map((r) => {
    const quieted = quietSet.has(r.rule);
    let verdict = "mixed";
    if (r.raised >= o.minRaised) {
      if (r.acted >= Math.max(1, r.raised / 4)) verdict = "needs you";
      else if (r.acted === 0 && r.ignored + r.dismissed >= Math.max(2, r.raised / 2)) verdict = "ignored";
      else if (r.acted === 0 && r.hidden >= Math.max(2, r.raised / 2)) verdict = "pushed off";
      else if (r.acted === 0 && r.fast >= r.raised * 0.6) verdict = "clears itself";
    }
    return { ...r, quiet: quieted, canQuiet: r.canQuiet || quieted, verdict, suggest: (verdict === "ignored" || verdict === "pushed off") && !quieted && r.canQuiet };
  });
  const rank = { ignored: 0, "pushed off": 1, "clears itself": 2, mixed: 3, "needs you": 4 };
  out.sort((a, b) => b.suggest - a.suggest || rank[a.verdict] - rank[b.verdict] || b.raised - a.raised || a.rule.localeCompare(b.rule));

  const sum = (k) => out.reduce((n, r) => n + (r[k] ?? 0), 0);
  return {
    since: days[0]?.dateKey ?? dateKey,
    readouts: all.length,
    rules: out,
    suggested: out.filter((r) => r.suggest).length,
    totals: Object.fromEntries(["raised", "fixed", "waiting", "never", "notProblem", "hidden", "cleared", "ignored", "open"].map((k) => [k, sum(k)])),
    decisionsLogged: decisions.length > 0,
  };
}

/**
 * Moves a quieted rule's P2 flags to Hygiene before ages and escalation are worked out, so
 * a quiet rule never climbs back to P1 by age. P1s are never touched.
 */
export function applyQuietRules(flags, quiet) {
  const set = new Set(quiet);
  if (!set.size) return flags;
  return flags.map((f) => (set.has(f.rule) && f.severity === "attention" && !isContext(f) ? { ...f, severity: "info", quieted: true } : f));
}

/** "Quiet: 0 of 9 acted on. 6 sat a week or more untouched, 1 cleared on its own." */
export function ruleHealthLine(r) {
  const parts = [`${r.acted} of ${r.raised} acted on`];
  if (r.ignored) parts.push(`${r.ignored} sat a working week or more untouched`);
  if (r.dismissed) parts.push(`${r.dismissed} marked not a problem`);
  if (r.cleared) parts.push(`${r.cleared} cleared without you${r.fast ? ` (${r.fast} within two days)` : ""}`);
  if (r.open) parts.push(`${r.open} open under a week`);
  return parts.join(", ");
}
