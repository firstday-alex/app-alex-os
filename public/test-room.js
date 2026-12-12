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

export const SURFACES = { PDP: "pdp", PDPS: "pdp", BTS: "bts", "BTS-LP": "bts", LP: "bts", SALE: "sale" };
const SURFACE_LABEL = { pdp: "PDP", bts: "BTS", sale: "SALE" };

/** A page as typed in the table: "/products/*" means every page under /products/. */
const ruleOf = (p) => (p.endsWith("*") ? { path: p.slice(0, -1), match: "startsWith" } : { path: p, match: "equals" });
const textOf = (r) => (r.match === "startsWith" ? `${r.path}*` : r.path);

/**
 * The lookup table as editable rows, one per code: { code, pages, layer, note }. From the
 * config shape (products by surface, groups) the app shipped with.
 */
export function rowsFromConfig(pageCodes) {
  if (!pageCodes) return [];
  const rows = [];
  for (const [code, p] of Object.entries(pageCodes.products ?? {})) {
    if (code.startsWith("_")) continue;
    for (const [surface, paths] of Object.entries(p)) {
      if (surface.startsWith("_")) continue;
      rows.push({ code: `${code}-${SURFACE_LABEL[surface] ?? surface.toUpperCase()}`, pages: [...paths], layer: null, note: p._evidence ?? "" });
    }
  }
  for (const [code, g] of Object.entries(pageCodes.groups ?? {})) {
    if (code.startsWith("_")) continue;
    rows.push({ code, pages: (g.pages ?? []).map(textOf), layer: g.layer ?? null, note: g._evidence ?? "" });
  }
  return rows;
}

/** A code as the table keys it: upper case, spaces and underscores as dashes ("Probiotic PDP" → PROBIOTIC-PDP). */
export const codeKey = (text) => String(text ?? "").trim().toUpperCase().replace(/[\s_]+/g, "-").replace(/\s*-[\s-]*/g, "-").replace(/^-+|-+$/g, "");

/**
 * Rows back into the shape resolveCode reads. A row named PRODUCT-SURFACE (TDK-PDP,
 * KDE-BTS, KCM-SALE) files under that product, so codes combine (KDE-TDK-PDP) and a bare
 * product code (TDK) means all its pages; any other row is a group, used as written.
 */
export function codesFromRows(rows) {
  const codes = { products: {}, surfaces: { ...SURFACES }, groups: {} };
  for (const r of rows ?? []) {
    const code = codeKey(r.code);
    if (!code) continue;
    const m = code.match(/^([A-Z0-9]+)-(PDPS?|BTS-LP|BTS|LP|SALE)$/);
    if (m && !r.layer) {
      const surface = SURFACES[m[2]];
      const product = (codes.products[m[1]] ??= {});
      product[surface] = [...(product[surface] ?? []), ...(r.pages ?? [])];
    }
    // Every row also answers to its own name, wildcards and all.
    codes.groups[code] = r.layer ? { layer: r.layer } : { pages: (r.pages ?? []).map(ruleOf) };
  }
  return codes;
}

/**
 * Tags that name a layer whatever the table holds (Alex, 2026-12-04: "[Checkout] ... should
 * also support [ALL] or [All] or [*]"). A row in the table with the same code wins.
 */
export const LAYER_WORDS = {
  ALL: { layer: "sitewide" },
  "*": { layer: "sitewide" },
  "ALL-PAGES": { layer: "sitewide" },
  SITEWIDE: { layer: "sitewide" },
  "SITE-WIDE": { layer: "sitewide" },
  CHECKOUT: { layer: "checkout" },
  SHIPPING: { layer: "checkout" },
};

/**
 * The pages a code means, from the lookup table (config intelligems.pageCodes; Alex,
 * 2026-12-04: "a lookup table of acronyms ... [TDK-PDP] ... which also can be used in the
 * ClickUp field for targeting"). Reads Intelligems bracket tags and 🧪 Test Targeting alike:
 *   a group           "HP", "Probiotic PDP", "/pages/sale"   → its pages
 *   product-surface   "TDK-PDP", "KDE-BTS", "KCM-Sale"         → that product's page
 *   several products  "KDE-TDK-PDP", "Broad-KDE-TDK-PDPs"      → each product's page
 *   a product alone   "TDK"                                     → all its known pages
 * A /pages/{code}-behind-the-science-lp in traffic counts as {code}-BTS without a listing.
 * Returns { rules: [{ path, match }], layer } or null when the code means nothing known.
 */
export function resolveCode(text, codes, knownPaths = []) {
  if (!codes || !String(text ?? "").trim()) return null;
  if (isExcludeTag(text)) return null; // a page to stay off, never one to run on
  const key = String(text).trim().toUpperCase().replace(/[\s_]+/g, "-").replace(/-+/g, "-").replace(/^BROAD-(?!PDP$)/, "");
  const groups = codes.groups ?? {};
  const g = groups[key] ?? groups[codeKey(text)] ?? LAYER_WORDS[key];
  if (g) return g.layer ? { rules: [], layer: g.layer } : { rules: g.pages ?? [], layer: null };
  const parts = key.split("-").filter(Boolean);
  const surfaces = codes.surfaces ?? {};
  // The surface is the longest known suffix: "BTS-LP" before "LP".
  let surface = null;
  for (const n of [2, 1]) {
    const tail = parts.slice(-n).join("-");
    if (parts.length > n && surfaces[tail]) {
      surface = surfaces[tail];
      parts.splice(-n);
      break;
    }
  }
  if (!parts.length) return null;
  const rules = [];
  for (const code of parts) {
    const product = codes.products?.[code];
    const fromTraffic = (s) => (s === "bts" ? knownPaths.filter((p) => p === `/pages/${code.toLowerCase()}-behind-the-science-lp`) : []);
    const paths = surface
      ? [...(product?.[surface] ?? []), ...fromTraffic(surface)]
      : [...Object.entries(product ?? {}).filter(([k]) => !k.startsWith("_")).flatMap(([, v]) => v), ...fromTraffic("bts")];
    if (!paths.length) return null; // one unknown code makes the whole tag unknown, not half right
    for (const path of new Set(paths)) rules.push({ path, match: "equals" });
  }
  return { rules, layer: null };
}

/**
 * A live test's place, with its name's say: Intelligems reads a test with no page rules as
 * site-wide, but "[Checkout] ..." in its name says it runs at checkout, and a page code
 * ("[KDE-TDK-TRMV-PDP] ...", Alex 2026-12-12: "it tells you all 3 are being tested") says
 * which pages; each page stays its own opportunity. Page rules always win. A place read
 * from the name carries fromName, so the page can say so.
 */
export function withNameTag(name, where, codes = null) {
  if (!where) return where;
  // "[Exclude-KDE-PDP]" names pages the test stays off. Page rules win: the tag only
  // fills in when Intelligems carries no negative rule.
  if (!(where.excludes ?? []).length) {
    const off = excludeTags(name).flatMap((code) => resolveCode(code, codes ?? {})?.rules ?? []);
    if (off.length) where = { ...where, excludes: off };
  }
  if (where.scope !== "sitewide") return where;
  const resolved = [...String(name ?? "").matchAll(/\[([^\]]+)\]/g)].map((m) => resolveCode(m[1], codes ?? {})).filter(Boolean);
  const layers = resolved.map((r) => r.layer).filter(Boolean);
  if (layers.includes("checkout") && !layers.includes("sitewide")) return { ...where, scope: "checkout" };
  if (layers.length || (where.pages ?? []).length) return where;
  const seen = new Set();
  const pages = resolved.flatMap((r) => r.rules).filter((r) => !seen.has(`${r.match}:${r.path}`) && seen.add(`${r.match}:${r.path}`));
  return pages.length ? { ...where, scope: "pages", pages, fromName: true } : where;
}

/**
 * Whether a ticket's 🧪 Test Targeting names this page (Alex, 2026-12-04: it indicates what
 * funnel a test should run on). A path in the text must match; then a code from the lookup
 * table (TDK-PDP, KDE-BTS, HP); otherwise every word of it, shorthands spelled out
 * ("TDK-BTS" → tdk, behind, science), must be in the path. Loose text ("Bundle Related
 * Probably") matches nothing, and says so.
 */
export function targetMatches(text, path, codes = null, knownPaths = []) {
  const t = String(text ?? "").toLowerCase();
  const p = String(path ?? "").toLowerCase();
  if (!t.trim() || !p) return false;
  const paths = [...t.matchAll(/\/(?:pages|products|collections)\/[a-z0-9-]+/g)].map((m) => m[0]);
  if (paths.length) return paths.some((x) => p === x || p.startsWith(`${x}/`));
  // Several codes in one field ("TDK-BTS, KDE-BTS" or "[TDK-BTS][KDE-BTS]"): any may match.
  const pieces = String(text).split(/[,;\]\[]+|\s+and\s+|\s*\+\s*/i).map((x) => x.trim()).filter(Boolean);
  const resolved = pieces.map((x) => resolveCode(x, codes, knownPaths));
  if (codes && resolved.some(Boolean)) return resolved.some((r) => r && r.rules.some((rule) => onPage(rule, p)));
  const want = words(t).flatMap((w) => EXPAND[w] ?? [w]);
  if (!want.length) return false;
  if (p === "/") return want.every((w) => w === "home" || w === "homepage");
  const have = new Set(words(p));
  return want.every((w) => have.has(w));
}

/** "[Exclude-KDE-PDP]", "Exclude KDE PDP", "Excl-TDK": a tag naming pages to stay off. */
export const isExcludeTag = (text) => /^\s*excl(?:ude)?[\s:_-]+/i.test(String(text ?? ""));
/** The codes in a name's exclude tags: "[Broad-PDP] [Exclude-KDE-PDP] x" → ["KDE-PDP"]. */
export function excludeTags(name) {
  return [...String(name ?? "").matchAll(/\[([^\]]+)\]/g)].map((m) => m[1]).filter(isExcludeTag).map((t) => t.replace(/^\s*excl(?:ude)?[\s:_-]+/i, "").trim()).filter(Boolean);
}
/** Whether a test's place covers a path: on one of its pages and off all its excludes. */
export function testCovers(where, path) {
  return (where?.pages ?? []).some((rule) => onPage(rule, path)) && !(where?.excludes ?? []).some((rule) => onPage(rule, path));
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
 * @param opts     { gate: { minDaysRunning, minOrdersPerGroup }, maxDays, top, queue, minSessions, codes }
 *                 codes: the page-code lookup table, config intelligems.pageCodes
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
  const knownPaths = rows.map((r) => r.path);
  const live = (tests ?? []).map((t) => ({ name: t.name, url: t.consoleUrl ?? null, where: withNameTag(t.name, t.experienceDiff?.where ?? null, opts.codes) }));

  const totalSessions = rows.reduce((n, r) => n + (r.sessions ?? 0), 0);
  const totalCheckouts = rows.reduce((n, r) => n + (r.checkouts ?? 0), 0);

  const pages = rows.map((r) => {
    const perDay = (r.checkouts ?? 0) / days;
    const daysToGate = perDay > 0 ? Math.max(gate.minDaysRunning, Math.ceil(need / perDay)) : null;
    const type = pageType(r.type, r.path);
    const on = live.filter((t) => t.where?.scope === "pages" && testCovers(t.where, r.path));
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
      queued: queue.filter((q) => targetMatches(q.testTargeting, r.path, opts.codes, knownPaths)).map((q) => ({ id: q.id, name: q.name, url: q.url ?? null })),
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
    bigButThinCount: bigButThin.length,
    // Launch-ready tickets whose targeting names no page in the traffic: to place by hand.
    unplaced: queue.filter((q) => !pages.some((p) => targetMatches(q.testTargeting, p.path, opts.codes, knownPaths))).map((q) => ({ id: q.id, name: q.name, url: q.url ?? null, testTargeting: q.testTargeting ?? null })),
    verdict,
  };
}

const pct = (a, b) => (b ? `${Math.round((a / b) * 100)}%` : "0%");

/**
 * Pages worth a test, for the Room to test badge (Alex, 2026-12-08: "badge metrics and the
 * subnav based on how many pages worth a test ... the big traffic too few orders are good
 * opportunities just for more engagement / lead capture tests ... include all those"):
 * pages with enough orders and no test, plus big-traffic pages with too few orders and no
 * test. Zero when live tests did not load, since then which pages are free is unknown.
 */
export function testRoomCount(r) {
  if (!r?.testsLoaded) return 0;
  return (r.openCount ?? 0) + (r.bigButThinCount ?? r.bigButThin?.length ?? 0);
}

/** "/products/kids-belly-biotic" → "PDP kids-belly-biotic". */
export function pathLabel(path) {
  if (path === "/") return "Home";
  const m = String(path).match(/^\/(products|pages|collections)\/(.+)$/);
  if (!m) return path;
  return `${m[1] === "products" ? "PDP" : m[1] === "pages" ? "Page" : "Collection"} ${m[2]}`;
}
