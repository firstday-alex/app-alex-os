// Room to test, by page type (Alex, 2026-12-04: "somewhere to evaluate if we should be
// testing more things right now by page type").
//
// Puts two things side by side: where traffic lands (Shopify sessions and completed
// checkouts by landing page, last 28 days) and where tests are live (Intelligems page
// rules). Per page type it says how many pages have enough orders to read a test inside
// the longest a test should run, and which of those carry no test: that is the room.
//
// A page "can carry a test" when its checkouts, at the current pace, reach the readiness
// gate (minOrdersPerGroup per arm, two arms) within maxDays. Checkouts are sessions that
// landed on the page and completed checkout, so this undercounts pages reached
// mid-session (a PDP clicked from an LP): the bar is conservative, never generous.
//
// Two layers sit over every page: site-wide (a cart test) and checkout / shipping. Each is
// one slot. Pure; the Live tests page renders what this returns.

const ARMS = 2;

export const PAGE_TYPES = [
  ["home", "Home page"],
  ["pdp", "Product pages"],
  ["lp", "Landing pages"],
  ["sale", "Sale and shop pages"],
  ["collection", "Collections"],
  ["other", "Other (blog, account, apps)"],
];

const SALE = /sale|bfcm|black-friday|cyber|offer|shop-by|bundle-quiz|gift/;
const UTILITY = /contact|faq|shipping|return|login|account|track|privacy|terms|about|careers|wholesale|affiliate/;

/** Which page type a Shopify landing page is. */
export function pageType(type, path) {
  const t = String(type ?? "").toLowerCase();
  const p = String(path ?? "").toLowerCase();
  if (t === "homepage" || p === "/") return "home";
  if (t === "product" || p.startsWith("/products/")) return "pdp";
  if (t === "collection" || t === "list of collections" || p.startsWith("/collections")) return "collection";
  if (t === "custom page" || p.startsWith("/pages/")) {
    if (UTILITY.test(p)) return "other";
    return SALE.test(p) ? "sale" : "lp";
  }
  return "other";
}

// Shorthands the team writes in 🧪 Test Targeting, spelled out as they appear in paths.
const EXPAND = { bts: ["behind", "science"], pdp: [], lp: [], hp: ["home"], fbb: ["family", "bundle", "builder"] };
const FILLER = new Set(["the", "and", "of", "a", "to", "page", "pages", "test", "funnel", "on"]);
const words = (s) => String(s ?? "").toLowerCase().split(/[^a-z0-9]+/).filter((w) => w && !FILLER.has(w));

/**
 * Whether a ticket's 🧪 Test Targeting names this page (Alex, 2026-12-04: it indicates what
 * funnel a test should run on). A path in the text must match; otherwise every word of it,
 * shorthands spelled out ("TDK-BTS" → tdk, behind, science), must be in the path. "Home"
 * names the home page. Loose text ("Bundle Related Probably") matches nothing, and says so.
 */
export function targetMatches(text, path) {
  const t = String(text ?? "").toLowerCase();
  const p = String(path ?? "").toLowerCase();
  if (!t.trim() || !p) return false;
  const paths = [...t.matchAll(/\/(?:pages|products|collections)\/[a-z0-9-]+/g)].map((m) => m[0]);
  if (paths.length) return paths.some((x) => p === x || p.startsWith(`${x}/`));
  const want = words(t).flatMap((w) => EXPAND[w] ?? [w]);
  if (!want.length) return false;
  if (p === "/") return want.every((w) => w === "home" || w === "homepage");
  const have = new Set(words(p));
  return want.every((w) => have.has(w));
}

/** Whether a test's page rule matches a path; "contains" and "endsWith" are read loosely. */
function onPage(rule, path) {
  const r = String(rule.path ?? "").toLowerCase();
  const p = String(path).toLowerCase();
  if (!r) return false;
  if (rule.match === "contains") return p.includes(r);
  if (rule.match === "endsWith") return p.endsWith(r);
  if (rule.match === "startsWith") return p.startsWith(r);
  return p === r || p === `${r}/`;
}

/**
 * @param traffic  report.detail.shopify.pageTraffic: { days, rows: [{ type, path, sessions, checkouts }] }
 * @param tests    report.detail.intelligems.tests, each with experienceDiff.where (or null when not loaded)
 * @param opts     { gate: { minDaysRunning, minOrdersPerGroup }, maxDays, top, queue, minSessions }
 *                 queue: launch-ready tickets [{ id, name, url, testTargeting }], placed on pages by targeting
 */
export function testRoom(traffic, tests, opts = {}) {
  const gate = { minDaysRunning: 7, minOrdersPerGroup: 300, ...(opts.gate ?? {}) };
  const maxDays = opts.maxDays ?? 28;
  const days = Number(traffic?.days ?? 28) || 28;
  const need = gate.minOrdersPerGroup * ARMS;
  const rows = traffic?.rows ?? [];
  const testsLoaded = Array.isArray(tests);
  const queue = opts.queue ?? [];
  const live = (tests ?? []).map((t) => ({ name: t.name, url: t.consoleUrl ?? null, where: t.experienceDiff?.where ?? null }));

  const totalSessions = rows.reduce((n, r) => n + (r.sessions ?? 0), 0);
  const totalCheckouts = rows.reduce((n, r) => n + (r.checkouts ?? 0), 0);

  const pages = rows.map((r) => {
    const perDay = (r.checkouts ?? 0) / days;
    const daysToGate = perDay > 0 ? Math.max(gate.minDaysRunning, Math.ceil(need / perDay)) : null;
    const type = pageType(r.type, r.path);
    const on = live.filter((t) => t.where?.scope === "pages" && (t.where.pages ?? []).some((rule) => onPage(rule, r.path)));
    return {
      path: r.path,
      type,
      sessions: r.sessions ?? 0,
      checkouts: r.checkouts ?? 0,
      checkoutRate: r.sessions ? (r.checkouts ?? 0) / r.sessions : null,
      daysToGate,
      // Utility pages and the like are never suggested, whatever their traffic.
      canCarry: type !== "other" && daysToGate != null && daysToGate <= maxDays,
      tests: on.map((t) => t.name),
      queued: queue.filter((q) => targetMatches(q.testTargeting, r.path)).map((q) => ({ id: q.id, name: q.name, url: q.url ?? null })),
    };
  });

  const types = PAGE_TYPES.map(([key, label]) => {
    const list = pages.filter((p) => p.type === key);
    const sessions = list.reduce((n, p) => n + p.sessions, 0);
    const checkouts = list.reduce((n, p) => n + p.checkouts, 0);
    const carry = list.filter((p) => p.canCarry);
    const open = carry.filter((p) => !p.tests.length).sort((a, b) => b.checkouts - a.checkouts);
    const tested = list.filter((p) => p.tests.length);
    const liveHere = [...new Set(tested.flatMap((p) => p.tests))];
    let status;
    if (key === "other") status = "skip";
    else if (!carry.length) status = tested.length ? "full" : "thin";
    else status = open.length ? "room" : "full";
    return {
      key,
      label,
      sessions,
      checkouts,
      sessionShare: totalSessions ? sessions / totalSessions : 0,
      checkoutShare: totalCheckouts ? checkouts / totalCheckouts : 0,
      pages: list.length,
      canCarry: carry.length,
      underTest: tested.length,
      liveTests: liveHere,
      open,
      // Checkouts landing on pages that could carry a test and carry none.
      openCheckouts: open.reduce((n, p) => n + p.checkouts, 0),
      status,
    };
  });

  // The two layers over every page.
  const layer = (scope, label) => {
    const on = live.filter((t) => t.where?.scope === scope).map((t) => t.name);
    return { scope, label, tests: on, free: testsLoaded && !on.length };
  };
  const layers = [layer("sitewide", "Site-wide (cart, header, every page)"), layer("checkout", "Checkout and shipping")];

  const openPages = pages.filter((p) => p.canCarry && !p.tests.length).sort((a, b) => b.checkouts - a.checkouts);
  // Lots of visitors, too few orders to read a test on orders in time: candidates for a
  // test judged on add to cart or click-through instead, or for fixing the page first.
  const minSessions = opts.minSessions ?? 10000;
  const bigButThin = testsLoaded
    ? pages.filter((p) => p.type !== "other" && !p.tests.length && !p.canCarry && p.sessions >= minSessions).sort((a, b) => b.sessions - a.sessions)
    : [];
  const coveredCheckouts = pages.filter((p) => p.tests.length).reduce((n, p) => n + p.checkouts, 0);
  const openCheckouts = openPages.reduce((n, p) => n + p.checkouts, 0);

  let verdict;
  if (!rows.length) verdict = { level: "none", text: "No page traffic in this readout yet. Refresh to pull sessions by landing page from Shopify." };
  else if (!testsLoaded) verdict = { level: "none", text: "Live tests did not load, so which pages are free cannot be told. Traffic by page type is below." };
  else if (openPages.length) {
    const top = openPages.slice(0, 3);
    verdict = {
      level: "room",
      text: `Yes: ${openPages.length === 1 ? "1 page has" : `${openPages.length} pages have`} enough orders to read a test inside ${maxDays} days and carry none, ${pct(openCheckouts, totalCheckouts)} of checkouts. Biggest: ${top.map((p) => `${pathLabel(p.path)} (${p.checkouts.toLocaleString("en-US")} checkouts, gate in ~${p.daysToGate} days)`).join("; ")}.`,
    };
  } else verdict = { level: "full", text: `Every page with enough orders to read a test inside ${maxDays} days already carries one. More tests now would land on thin pages or stack on live ones.` };

  return {
    days,
    maxDays,
    gate,
    need,
    testsLoaded,
    totalSessions,
    totalCheckouts,
    coveredShare: totalCheckouts ? coveredCheckouts / totalCheckouts : 0,
    openShare: totalCheckouts ? openCheckouts / totalCheckouts : 0,
    types,
    layers,
    openPages: openPages.slice(0, opts.top ?? 25),
    openCount: openPages.length,
    bigButThin: bigButThin.slice(0, opts.top ?? 25),
    // Launch-ready tickets whose targeting names no page in the traffic: to place by hand.
    unplaced: queue.filter((q) => !pages.some((p) => targetMatches(q.testTargeting, p.path))).map((q) => ({ id: q.id, name: q.name, url: q.url ?? null, testTargeting: q.testTargeting ?? null })),
    verdict,
  };
}

const pct = (a, b) => (b ? `${Math.round((a / b) * 100)}%` : "0%");

/** "/products/kids-belly-biotic" → "PDP kids-belly-biotic". */
export function pathLabel(path) {
  if (path === "/") return "Home";
  const m = String(path).match(/^\/(products|pages|collections)\/(.+)$/);
  if (!m) return path;
  return `${m[1] === "products" ? "PDP" : m[1] === "pages" ? "Page" : "Collection"} ${m[2]}`;
}
