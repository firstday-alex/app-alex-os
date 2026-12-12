// Live tests at a glance, and whether there is room to launch another (Alex, 2026-12-03:
// "what tests are live at a glance across what pages ... should we be launching another
// test or is our testing capacity basically maxed out").
//
// Capacity here is pages, not people: a page carries one test at a time, or the tests
// muddy each other's numbers. Tests sit on three layers:
//   pages      targeted at listed pages (a PDP, an LP, /pages/sale)
//   sitewide   no page rule, so on every page (a cart test)
//   checkout   shipping or checkout, which every order passes through
// Two tests on one page, two site-wide tests, or two checkout tests collide. A site-wide
// or checkout test on top of page tests is allowed and noted.
//
// Pace is read against the readiness gate (config intelligems.readinessGate: days and
// orders per arm): when each test will pass it, and which will not pass it inside the
// longest a test should run (maxDays). Pure; the page renders what this returns.

import { targetMatches, resolveCode, withNameTag, testCovers } from "./test-room.js";

const DAY = 86_400_000;
const STOP = new Set(["test", "tests", "launch", "queue", "dev", "lp", "build", "exp", "design", "plan", "bug", "ab", "offer", "the", "and", "vs", "v1", "v2", "v3", "v4", "new", "page", "pages", "products", "with", "for", "on", "of", "a", "to", "us", "online", "store", "site", "wide", "sitewide"]);

const tokens = (s) =>
  String(s ?? "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 1 && !STOP.has(w));

/** The bracketed words in a name: "[KDE-PDP] Packs" → ["kde", "pdp"]. */
const bracketTokens = (name) => [...String(name ?? "").matchAll(/\[([^\]]+)\]/g)].flatMap((m) => tokens(m[1]));

/** Paths named in free text: "/pages/sale", "/products/kids-...". */
const pathsIn = (text) => [...String(text ?? "").toLowerCase().matchAll(/\/(?:pages|products|collections)\/[a-z0-9-]+/g)].map((m) => m[0]);

/** Whether two page rules can match one URL. "contains" and "endsWith" rules are read loosely. */
function samePage(a, b) {
  if (a.path === b.path) return true;
  const loose = (x) => x.match && x.match !== "equals";
  return (loose(a) && b.path.includes(a.path)) || (loose(b) && a.path.includes(b.path));
}

/** Whether a path is on a test's exclude list ("URL does not contain kids-enrichment-vitamin"). */
const excluded = (path, excludes) => (excludes ?? []).some((x) => (x.match && x.match !== "equals" ? path.includes(x.path) : path === x.path || path.endsWith(x.path)));

/**
 * Whether two page rules from two tests land on the same page, minding what each stays
 * off: "every PDP but KDE's" and "KDE's PDP" do not meet. Two broad rules still meet,
 * whatever either leaves out.
 */
function rulesMeet(p, q, a, b) {
  if (!samePage(p, q)) return false;
  const concrete = p.match && p.match !== "equals" ? (q.match && q.match !== "equals" ? null : q.path) : p.path;
  return !concrete || !(excluded(concrete, a.excludes) || excluded(concrete, b.excludes));
}

/** A path as a short readable label: "/products/kids-enrichment-vitamin" → "PDP kids-enrichment-vitamin". */
export function pageLabel(path) {
  if (path === "/") return "Home";
  const m = String(path).match(/^\/(products|pages|collections)\/(.+)$/);
  if (!m) return path;
  return `${m[1] === "products" ? "PDP" : m[1] === "pages" ? "Page" : "Collection"} ${m[2]}`;
}

/** One test's pace against the gate. */
export function pace(test, { gate, maxDays, now }) {
  const days = Math.max(Number(test.daysRunning ?? 0), 0);
  const groups = test.groups ?? [];
  // An arm set to 0% takes no new visitors; it is paused, and is left out of the pace.
  const live = groups.filter((g) => g.percentage == null || Number(g.percentage) > 0);
  const paused = groups.filter((g) => g.percentage != null && Number(g.percentage) === 0).map((g) => g.name);
  const arms = live.length ? live : groups;
  const orders = arms.map((g) => Number(g.orders)).filter(Number.isFinite);
  const minOrders = orders.length ? Math.min(...orders) : null;
  const visitors = arms.map((g) => Number(g.visitors)).filter(Number.isFinite).reduce((a, b) => a + b, 0);
  const perDay = minOrders != null && days > 0 ? minOrders / days : null;
  const needOrders = minOrders == null ? null : Math.max(0, gate.minOrdersPerGroup - minOrders);
  const daysForOrders = needOrders == null ? null : needOrders === 0 ? 0 : perDay ? Math.ceil(needOrders / perDay) : Infinity;
  const daysForDays = Math.max(0, Math.ceil(gate.minDaysRunning - days));
  const etaDays = daysForOrders == null ? null : Math.max(daysForOrders, daysForDays);
  const rec = test.recommendation?.recommendation ?? "Keep Running";
  const gateMet = Boolean(test.recommendation?.gate?.ready) || etaDays === 0;

  let state;
  if (rec !== "Keep Running") state = "call";
  else if (gateMet && days >= maxDays) state = "flat";
  else if (gateMet) state = "gate-met";
  else if (etaDays != null && days + etaDays > maxDays) state = "slow";
  else state = "reading";

  return {
    days,
    minOrders,
    ordersPerArmPerDay: perDay == null ? null : Math.round(perDay * 10) / 10,
    visitorsPerDay: days > 0 && visitors ? Math.round(visitors / days) : null,
    etaDays,
    gateDate: etaDays != null && Number.isFinite(etaDays) ? new Date(now + etaDays * DAY).toISOString().slice(0, 10) : null,
    paused,
    recommendation: rec,
    state,
  };
}

/**
 * @param tests   report.detail.intelligems.tests
 * @param queue   open ClickUp tickets marked launch-ready (sprint and backlog)
 * @param opts    { gate: { minDaysRunning, minOrdersPerGroup }, maxDays, soonDays, now, codes }
 */
export function testCapacity(tests, queue = [], opts = {}) {
  const now = opts.now ?? Date.now();
  const gate = { minDaysRunning: 7, minOrdersPerGroup: 300, ...(opts.gate ?? {}) };
  const maxDays = opts.maxDays ?? 28;
  const soonDays = opts.soonDays ?? 3;

  const live = (tests ?? []).map((t) => {
    const where = withNameTag(t.name, t.experienceDiff?.where ?? { scope: "sitewide", pages: [], device: null }, opts.codes);
    return {
      id: t.id,
      name: t.name,
      consoleUrl: t.consoleUrl ?? null,
      scope: where.scope,
      pages: where.pages ?? [],
      fromName: Boolean(where.fromName),
      device: where.device ?? null,
      sends: where.sends ?? [],
      excludes: where.excludes ?? [],
      pace: pace(t, { gate, maxDays, now }),
      words: new Set(bracketTokens(t.name)),
      pageWords: new Set([...(where.pages ?? []).map((p) => p.path), ...(where.sends ?? [])].flatMap((p) => tokens(p))),
    };
  });

  // Collisions: same layer, same place.
  const collisions = [];
  for (let i = 0; i < live.length; i++) {
    for (let j = i + 1; j < live.length; j++) {
      const [a, b] = [live[i], live[j]];
      if (a.device && b.device && a.device !== b.device) continue;
      let where = null;
      if (a.scope === "pages" && b.scope === "pages") {
        const shared = a.pages.filter((p) => b.pages.some((q) => rulesMeet(p, q, a, b)));
        if (shared.length) where = shared.map((p) => p.path).join(", ");
      } else if (a.scope === b.scope && a.scope !== "pages") where = a.scope === "checkout" ? "checkout and shipping" : "every page";
      if (where) collisions.push({ a: a.name, b: b.name, where });
    }
  }

  // Pages under test, each with what is on it; then the layers on top.
  const pageMap = new Map();
  for (const t of live.filter((x) => x.scope === "pages")) {
    for (const p of t.pages) {
      if (!pageMap.has(p.path)) pageMap.set(p.path, { path: p.path, label: pageLabel(p.path), tests: [] });
      pageMap.get(p.path).tests.push({ name: t.name, device: t.device, state: t.pace.state });
    }
  }
  const pages = [...pageMap.values()].sort((a, b) => a.path.localeCompare(b.path));
  const overlays = live.filter((t) => t.scope !== "pages").map((t) => ({ name: t.name, scope: t.scope, device: t.device }));

  // What frees up, and when.
  const freeNow = live.filter((t) => ["call", "flat"].includes(t.pace.state));
  const freeSoon = live
    .filter((t) => t.pace.state === "reading" && t.pace.etaDays != null && t.pace.etaDays <= soonDays)
    .sort((a, b) => a.pace.etaDays - b.pace.etaDays);
  const slow = live.filter((t) => t.pace.state === "slow");
  // Past the gate with no clear result: still holding their pages.
  const pastGate = live.filter((t) => t.pace.state === "gate-met");
  const held = (list) => list.reduce((n, t) => n + (t.scope === "pages" ? t.pages.length : 1), 0);
  const nextOpen = live
    .filter((t) => !freeNow.includes(t) && t.pace.etaDays != null && Number.isFinite(t.pace.etaDays))
    .sort((a, b) => a.pace.etaDays - b.pace.etaDays)[0] ?? null;

  // The launch queue: for each ticket, which live test it may land on.
  const launch = (queue ?? []).map((q) => {
    const paths = pathsIn(q.name);
    const words = new Set(bracketTokens(q.name).concat(tokens(q.name)));
    // A hint, not a verdict: the ticket names a page the test uses, shares a bracket tag
    // with it ("[KDE-PDP]"), or shares two or more words with a page it runs on or sends
    // traffic to ("Family Bundle Builder" and /pages/family-bundle-builder-gridwall).
    // 🧪 Test Targeting, when set, is the ticket's own word on where it runs: read first.
    // Without it, a bracket tag in the name that the code table knows ("[TDK-PDP] ...") stands in.
    const tags = [...String(q.name ?? "").matchAll(/\[([^\]]+)\]/g)].map((m) => m[1]);
    const targeting = q.testTargeting ?? null;
    const aim = targeting ?? (tags.some((x) => resolveCode(x, opts.codes)) ? tags.join(", ") : null);
    // A code or path the table resolves is the answer; the name guesses below are only for
    // tickets without one.
    const pieces = aim ? aim.split(/[,;\]\[]+/).map((x) => x.trim()).filter(Boolean) : [];
    const known = Boolean(aim) && (/\/(pages|products|collections)\//i.test(aim) || pieces.some((x) => resolveCode(x, opts.codes)));
    const hits = live.filter((t) => {
      // The ticket's pages from the code table, checked against the test's pages and what it stays off.
      const aimRules = pieces.flatMap((x) => resolveCode(x, opts.codes)?.rules ?? []);
      const aimed = Boolean(aim) && ([...t.pages.map((x) => x.path), ...t.sends].some((path) => targetMatches(aim, path, opts.codes) && !excluded(path, t.excludes)) || (t.scope === "pages" && aimRules.some((r) => t.pages.some((tp) => rulesMeet(r, tp, { excludes: [] }, t)))) || (t.scope !== "pages" && pieces.some((x) => resolveCode(x, opts.codes)?.layer === t.scope)));
      if (aimed || known) return aimed;
      if (paths.some((p) => [...t.pages, ...t.sends.map((x) => ({ path: x, match: "equals" }))].some((tp) => samePage({ path: p, match: "equals" }, tp)))) return true;
      if (bracketTokens(q.name).some((w) => t.words.has(w))) return true;
      return [...words].filter((w) => t.pageWords.has(w)).length >= 2;
    });
    const why = hits.map((t) => t.name);
    return { id: q.id, name: q.name, url: q.url ?? null, where: q.where ?? null, targeting, aim, mayOverlap: why, clear: !why.length && words.size > 0 };
  });

  // The call.
  let verdict;
  const clearLaunch = launch.filter((l) => !l.mayOverlap.length);
  if (collisions.length) verdict = { level: "fix", text: `Fix first: ${collisions.length === 1 ? "two tests share" : `${collisions.length} pairs of tests share`} a page, so neither reads cleanly.` };
  else if (freeNow.length && launch.length) verdict = { level: "call", text: `Make the call on ${freeNow.length === 1 ? "1 test" : `${freeNow.length} tests`} first; that frees ${freeNow.map((t) => (t.scope === "pages" ? t.pages.map((p) => pageLabel(p.path)).join(", ") : t.scope === "checkout" ? "checkout" : "the site-wide slot")).join("; ")}. Then launch.` };
  else if (clearLaunch.length) verdict = { level: "go", text: `Room to launch: ${clearLaunch.length === 1 ? "1 launch-ready test lands" : `${clearLaunch.length} launch-ready tests land`} on pages with no live test.` };
  else if (launch.length) verdict = { level: "hold", text: `Hold: every launch-ready test lands on a page already under test.${nextOpen ? ` Next to free up: "${nextOpen.name}", ${nextOpen.pace.etaDays === 0 ? "now" : `in about ${nextOpen.pace.etaDays} days`}.` : ""}` };
  else if (freeNow.length) verdict = { level: "call", text: `${freeNow.length === 1 ? "1 test is" : `${freeNow.length} tests are`} ready for a call, and nothing is marked Test is Launch Ready in ClickUp. Call them, and queue the next test.` };
  else verdict = { level: "idle", text: `Nothing is marked Test is Launch Ready in ClickUp. Any page not listed below is free to test.${nextOpen ? ` Next slot to open: "${nextOpen.name}", in about ${nextOpen.pace.etaDays} days.` : ""}` };

  if (pastGate.length && verdict.level !== "fix") {
    verdict.text += ` ${pastGate.length === 1 ? "1 test has" : `${pastGate.length} tests have`} passed the gate with no clear result and ${pastGate.length === 1 ? "holds" : "hold"} ${held(pastGate) === 1 ? "1 page" : `${held(pastGate)} pages`}; past ${maxDays} days, call ${pastGate.length === 1 ? "it" : "them"} flat to free the space.`;
  }

  return {
    count: live.length,
    pastGate: pastGate.map((t) => t.name),
    tests: live.map(({ words, pageWords, ...t }) => t).sort((a, b) => order(a.pace.state) - order(b.pace.state) || (a.pace.etaDays ?? 1e9) - (b.pace.etaDays ?? 1e9)),
    pages,
    overlays,
    collisions,
    freeNow: freeNow.map((t) => t.name),
    freeSoon: freeSoon.map((t) => ({ name: t.name, etaDays: t.pace.etaDays })),
    slow: slow.map((t) => t.name),
    launch,
    verdict,
    gate,
    maxDays,
  };
}

const order = (s) => ["call", "flat", "gate-met", "reading", "slow"].indexOf(s);
