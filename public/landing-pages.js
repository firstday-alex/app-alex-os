// Landing pages (Alex, 2026-12-03): every open ticket with Task Category = Landing Page,
// "any LP or landing page, usually from an outside requestor", in one place. Current
// sprint first, then the backlog. Tickets whose name reads like a landing page but carry
// another category, or none, are suggested so the category gets used. Pure.

const norm = (s) => String(s ?? "").trim().toLowerCase();
const PRIORITY = ["urgent", "high", "normal", "low"];

/** A name that reads like a landing page: [LP], LPs, lander, landing page, a /pages/ path. */
export const looksLikeLandingPage = (name) => /\[(new )?lps?\]|\blps?\b|landing page|lander|\/pages\//i.test(String(name ?? ""));

export function landingPages(tickets, { categoryLabel = "Landing Page", requestTags = ["outside-request"], notSuggested = ["AB Test Launch", "Testing"] } = {}) {
  const seen = new Set();
  const open = (tickets ?? []).filter((t) => t.bucket !== "done" && !t.archived && !t.closed && !seen.has(String(t.id)) && seen.add(String(t.id)));
  const isLp = (t) => norm(t.taskCategory?.label) === norm(categoryLabel);
  const outside = (t) => (t.tags ?? []).some((g) => requestTags.map(norm).includes(norm(g)));
  // Urgent first, no priority last; then soonest due.
  const rank = (t) => (PRIORITY.includes(norm(t.priority)) ? PRIORITY.indexOf(norm(t.priority)) : PRIORITY.length);
  const order = (a, b) => rank(a) - rank(b) || (a.dueDate ?? Infinity) - (b.dueDate ?? Infinity);
  const shape = (t) => ({ ...t, outside: outside(t) });
  const lps = open.filter(isLp).map(shape);
  const byRequestor = new Map();
  for (const t of lps) {
    const names = (t.requestor ?? []).map((u) => u.username);
    for (const n of names.length ? names : ["No requestor"]) byRequestor.set(n, (byRequestor.get(n) ?? 0) + 1);
  }
  return {
    sprint: lps.filter((t) => t.where === "sprint").sort(order),
    backlog: lps.filter((t) => t.where === "backlog").sort(order),
    total: lps.length,
    outside: lps.filter((t) => t.outside).length,
    byRequestor: [...byRequestor.entries()].sort((a, b) => b[1] - a[1]).map(([name, count]) => ({ name, count })),
    // A test that mentions an LP is a test: those categories are not suggested.
    // ECOM TACTIC = Landing Page Intake is an LP too (Alex added it 2026-12-03).
    suggest: open
      .filter((t) => !isLp(t) && (looksLikeLandingPage(t.name) || /landing page/i.test(String(t.leadershipPriority?.label ?? ""))) && !notSuggested.map(norm).includes(norm(t.taskCategory?.label)))
      .map(shape),
  };
}
