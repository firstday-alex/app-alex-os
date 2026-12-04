// Backlog clean-up: what to fix on the open backlog, each item a thing to do.
//
// Alex, 2026-12-03:
//   - Urgent is for work with a date: at least an Ecom Begin Date (Alex, 2026-12-03: "they
//     don't need a due date in urgent, they just need at least ecom start date").
//   - Per person, about 3 High and 3 Normal on the backlog; the rest Low.
//   - Every ticket should carry ECOM ROCK, an assignee, Ready to Start and Task Category.
//   - Requests (Ready to Start = New Request, or tagged outside-request) are triaged first.
//   - Even Low gets cleaned: Low tickets nobody has touched in a long while are offered
//     for closing.
//
// Pure: takes the backlog items the readout carries, returns lists. The page renders
// them and the fixes go to ClickUp through /backlog-fix.

export const PRIORITIES = ["urgent", "high", "normal", "low"];
export const REQUIRED = [
  ["rock", "ECOM ROCK"],
  ["assignee", "assignee"],
  ["ready", "Ready to Start"],
  ["category", "Task Category"],
];

const DAY = 86_400_000;
const norm = (s) => String(s ?? "").trim().toLowerCase();
const prio = (t) => (PRIORITIES.includes(norm(t.priority)) ? norm(t.priority) : null);

/**
 * Which of the four fields a ticket is missing, as keys of REQUIRED. Ready to Start still
 * on New Request counts as unset once the ticket is triaged: it says nothing about
 * whether the work can start.
 */
export function missingFields(t, settings = {}) {
  const out = [];
  if (!t.bigSwing?.optionId) out.push("rock");
  if (!(t.assignees ?? []).length) out.push("assignee");
  const newReq = (settings.requestReadyLabels ?? ["New Request"]).map(norm).includes(norm(t.readyToStart?.label));
  if (!t.readyToStart?.optionId || newReq) out.push("ready");
  if (!t.taskCategory?.optionId) out.push("category");
  return out;
}

/**
 * What a ticket ladders up to (Alex, 2026-12-03: "if it doesn't ladder up to strategy
 * might be more signal to be low priority or get rid of"): "tactic" when ECOM TACTIC is
 * set, else "rock" when ECOM ROCK is a rock, "bau" when ECOM ROCK is Business as usual,
 * and null when neither field is set.
 */
export function laddersUp(t, strategicTacticIds = null) {
  const tactic = t.leadershipPriority?.optionId == null ? null : String(t.leadershipPriority.optionId);
  // Only a TACTIC that names a standup tactic is strategy. The others (Bug, BAU Campaign,
  // Shipping Rates, Landing Page Intake) are business-as-usual buckets.
  const strategic = tactic && (!strategicTacticIds || strategicTacticIds.has(tactic));
  if (strategic) return "tactic";
  if (!t.bigSwing?.optionId) return tactic ? "bau" : null;
  return /\bbau\b|business as usual/i.test(String(t.bigSwing.label ?? "")) ? "bau" : "rock";
}

/** A request: marked New Request, or carrying a request tag. The tag stays for good. */
export function isRequest(t, settings = {}) {
  const labels = (settings.requestReadyLabels ?? ["New Request"]).map(norm);
  const tags = (settings.requestTags ?? ["outside-request"]).map(norm);
  return labels.includes(norm(t.readyToStart?.label)) || (t.tags ?? []).some((g) => tags.includes(norm(g)));
}

/**
 * A request still to triage: nobody has given it a priority and an owner yet (Alex,
 * 2026-12-03: "it's already assigned and has priority, so why is it set to triage?").
 * Once both are set it is triaged, whatever its tag or Ready to Start say.
 */
export function needsTriage(t, settings = {}) {
  return isRequest(t, settings) && (!prio(t) || !(t.assignees ?? []).length);
}

/**
 * Over the per-person target, the tickets suggested to move down one level: the ones
 * least ready to start. Kept first, in order: Ready to Start = Ready, then has a due
 * date, then has a ROCK, then most recently touched. The rest past the target are the
 * suggestion. A ticket on two people counts for each.
 */
function keepOrder(a, b) {
  const score = (t) => [norm(t.readyToStart?.label) === "ready" || t.ready ? 1 : 0, t.dueDate ? 1 : 0, t.bigSwing?.optionId ? 1 : 0];
  const [sa, sb] = [score(a), score(b)];
  for (let i = 0; i < sa.length; i++) if (sa[i] !== sb[i]) return sb[i] - sa[i];
  return (b.dateUpdated ?? 0) - (a.dateUpdated ?? 0);
}

/**
 * @param items   the readout's open backlog tickets
 * @param opts    { highPerPerson, normalPerPerson, staleDays, requestTags, requestReadyLabels, now, nameOf }
 */
export function backlogCleanup(items, opts = {}) {
  const now = opts.now ?? Date.now();
  const caps = { high: opts.highPerPerson ?? 3, normal: opts.normalPerPerson ?? 3 };
  const staleDays = opts.staleDays ?? 60;
  const nameOf = opts.nameOf ?? ((u) => u.username ?? String(u.id));
  const open = (items ?? []).filter((t) => t.bucket !== "done" && !t.archived && !t.closed);

  const requests = open.filter((t) => needsTriage(t, opts));
  // Only once the field has been read: a readout from before it was collected carries no
  // ecomBeginDate key at all, and would otherwise flag every Urgent ticket.
  const urgentNoDate = open.filter((t) => prio(t) === "urgent" && "ecomBeginDate" in t && !t.ecomBeginDate);
  const noPriority = open.filter((t) => !prio(t));

  // Per person, per level. Nobody assigned is not a person to cap; it shows under missing.
  const people = new Map();
  for (const t of open) {
    const p = prio(t);
    if (p !== "high" && p !== "normal") continue;
    for (const u of t.assignees ?? []) {
      const id = String(u.id);
      if (!people.has(id)) people.set(id, { id, name: nameOf(u), high: [], normal: [] });
      people.get(id)[p].push(t);
    }
  }
  const overCap = [];
  for (const person of people.values()) {
    for (const level of ["high", "normal"]) {
      const list = [...person[level]].sort(keepOrder);
      if (list.length <= caps[level]) continue;
      overCap.push({
        person: { id: person.id, name: person.name },
        level,
        cap: caps[level],
        count: list.length,
        over: list.length - caps[level],
        moveTo: level === "high" ? "normal" : "low",
        tickets: list.map((t, i) => ({ ...t, suggestDown: i >= caps[level] })),
      });
    }
  }
  overCap.sort((a, b) => b.over - a.over || a.person.name.localeCompare(b.person.name));

  // Above Low and laddering up to nothing: set a ROCK or TACTIC, or it is Low.
  const offStrategy = open
    .filter((t) => ["urgent", "high", "normal"].includes(prio(t)) && !laddersUp(t, opts.strategicTacticIds) && !requests.includes(t))
    .sort((a, b) => PRIORITIES.indexOf(prio(a)) - PRIORITIES.indexOf(prio(b)) || (a.dateUpdated ?? 0) - (b.dateUpdated ?? 0));

  const missing = open
    .map((t) => ({ ...t, missing: missingFields(t, opts) }))
    .filter((t) => t.missing.length)
    .sort((a, b) => PRIORITIES.indexOf(prio(a) ?? "low") - PRIORITIES.indexOf(prio(b) ?? "low") || b.missing.length - a.missing.length);

  const stale = open
    .filter((t) => (prio(t) ?? "low") === "low" && !needsTriage(t, opts))
    .map((t) => ({ ...t, idleDays: Math.floor((now - (t.dateUpdated ?? t.dateCreated ?? now)) / DAY) }))
    .filter((t) => t.idleDays >= staleDays)
    .map((t) => ({ ...t, ladder: laddersUp(t, opts.strategicTacticIds) }))
    // Laddering up to nothing first: the clearest to close.
    .sort((a, b) => Number(Boolean(a.ladder)) - Number(Boolean(b.ladder)) || b.idleDays - a.idleDays);

  const complete = open.filter((t) => !missingFields(t, opts).length).length;
  const byLevel = Object.fromEntries([...PRIORITIES, "none"].map((p) => [p, open.filter((t) => (prio(t) ?? "none") === p).length]));

  return {
    total: open.length,
    complete,
    byLevel,
    caps,
    staleDays,
    requests,
    urgentNoDate,
    noPriority,
    offStrategy,
    overCap,
    missing,
    stale,
    /** How many things there are to do, for the section's count. */
    todo: requests.length + urgentNoDate.length + noPriority.length + offStrategy.length + overCap.reduce((n, g) => n + g.over, 0) + missing.length + stale.length,
  };
}

/**
 * Old and stale (Alex, 2026-12-03: "a list of tasks somewhere in there for me to view
 * that are old / stale"): every open ticket, sprint or backlog, any priority, that nobody
 * has touched in staleDays or that was created more than oldDays ago. Untouched longest
 * first. Each carries idleDays, ageDays and why: "stale", "old" or both.
 *
 * @param tickets  [{ ...task, where: "sprint" | "backlog" }]
 */
export function oldAndStale(tickets, { staleDays = 30, oldDays = 90, now = Date.now(), strategicTacticIds = null } = {}) {
  const seen = new Set();
  return (tickets ?? [])
    .filter((t) => t.bucket !== "done" && !t.archived && !t.closed && !seen.has(String(t.id)) && seen.add(String(t.id)))
    .map((t) => {
      const idleDays = Math.floor((now - (t.dateUpdated ?? t.dateCreated ?? now)) / DAY);
      const ageDays = t.dateCreated ? Math.floor((now - t.dateCreated) / DAY) : null;
      const why = [idleDays >= staleDays ? "stale" : null, ageDays != null && ageDays >= oldDays ? "old" : null].filter(Boolean);
      return { ...t, idleDays, ageDays, why, ladder: laddersUp(t, strategicTacticIds) };
    })
    .filter((t) => t.why.length)
    .sort((a, b) => b.idleDays - a.idleDays || (b.ageDays ?? 0) - (a.ageDays ?? 0));
}
