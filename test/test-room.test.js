import { test } from "node:test";
import assert from "node:assert/strict";
import { testRoom, pageType, targetMatches, resolveCode, withNameTag } from "../public/test-room.js";
import { testCapacity } from "../public/test-capacity.js";
import { pageTrafficRows } from "../src/collectors/shopify.js";

const rows = [
  { type: "Homepage", path: "/", sessions: 100000, checkouts: 7000 },
  { type: "Product", path: "/products/kids-enrichment-vitamin", sessions: 60000, checkouts: 2000 },
  { type: "Product", path: "/products/tiny-pdp", sessions: 2000, checkouts: 40 },
  { type: "Custom Page", path: "/pages/tdk-behind-the-science-lp", sessions: 270000, checkouts: 2600 },
  { type: "Custom Page", path: "/pages/bfcm-sale", sessions: 30000, checkouts: 2500 },
  { type: "Custom Page", path: "/pages/contact-us", sessions: 90000, checkouts: 5000 },
];
const where = (scope, pages = []) => ({ experienceDiff: { where: { scope, pages } } });
const tests = [
  { name: "KDE PDP", ...where("pages", [{ path: "/products/kids-enrichment-vitamin", match: "contains" }]) },
  { name: "Cart", ...where("sitewide") },
];

test("pageType sorts landing pages into types", () => {
  assert.equal(pageType("Homepage", "/"), "home");
  assert.equal(pageType("Product", "/products/x"), "pdp");
  assert.equal(pageType("Custom Page", "/pages/kde-behind-the-science-lp"), "lp");
  assert.equal(pageType("Custom Page", "/pages/email-sms-sale"), "sale");
  assert.equal(pageType("Custom Page", "/pages/contact-us"), "other");
  assert.equal(pageType("Blog Article", "/blogs/x"), "other");
});

test("open pages are the ones with enough orders and no test", () => {
  const r = testRoom({ days: 28, rows }, tests, { maxDays: 28 });
  assert.deepEqual(r.openPages.map((p) => p.path), ["/", "/pages/tdk-behind-the-science-lp", "/pages/bfcm-sale"]);
  const pdp = r.types.find((t) => t.key === "pdp");
  assert.equal(pdp.status, "full");
  assert.equal(pdp.canCarry, 1);
  assert.deepEqual(pdp.liveTests, ["KDE PDP"]);
  assert.equal(r.types.find((t) => t.key === "home").status, "room");
  assert.equal(r.types.find((t) => t.key === "collection").status, "thin");
  assert.equal(r.verdict.level, "room");
  // A utility page is never suggested, whatever its traffic.
  assert.ok(!r.openPages.some((p) => p.path === "/pages/contact-us"));
});

test("gate days follow the checkout pace, floored at the gate's minimum days", () => {
  const r = testRoom({ days: 28, rows }, tests, { maxDays: 28 });
  const home = r.openPages.find((p) => p.path === "/");
  assert.equal(home.daysToGate, 7);
  const tdk = r.openPages.find((p) => p.path === "/pages/tdk-behind-the-science-lp");
  assert.equal(tdk.daysToGate, Math.ceil(600 / (2600 / 28)));
});

test("layers show which slot over every page is taken", () => {
  const r = testRoom({ days: 28, rows }, tests);
  assert.deepEqual(r.layers.map((l) => [l.scope, l.free]), [["sitewide", false], ["checkout", true]]);
});

test("without live tests nothing is called open or free", () => {
  const r = testRoom({ days: 28, rows }, null);
  assert.equal(r.testsLoaded, false);
  assert.equal(r.verdict.level, "none");
  assert.ok(r.layers.every((l) => !l.free));
});

test("every page tested means full", () => {
  const all = [{ name: "all", ...where("pages", rows.map((x) => ({ path: x.path, match: "equals" }))) }];
  assert.equal(testRoom({ days: 28, rows }, all).verdict.level, "full");
});

test("no traffic yet says so", () => {
  assert.equal(testRoom(null, tests).verdict.level, "none");
});

test("pageTrafficRows reads array and object rows", () => {
  const columns = ["landing_page_type", "landing_page_path", "sessions", "sessions_that_completed_checkout"].map((name) => ({ name }));
  assert.deepEqual(pageTrafficRows({ columns, rows: [["Homepage", "/", "10", "2"]] }), [{ type: "Homepage", path: "/", sessions: 10, checkouts: 2 }]);
  assert.deepEqual(pageTrafficRows({ columns, rows: [{ landing_page_type: "Product", landing_page_path: "/products/a", sessions: "5", sessions_that_completed_checkout: "1" }] }), [{ type: "Product", path: "/products/a", sessions: 5, checkouts: 1 }]);
});

test("targetMatches reads the team's shorthand for a page", () => {
  assert.ok(targetMatches("TDK-BTS", "/pages/tdk-behind-the-science-lp"));
  assert.ok(!targetMatches("TDK-BTS", "/pages/kde-behind-the-science-lp"));
  assert.ok(targetMatches("/pages/sale", "/pages/sale"));
  assert.ok(!targetMatches("/pages/sale", "/pages/bfcm-sale"));
  assert.ok(targetMatches("Home", "/"));
  assert.ok(!targetMatches("Bundle Related Probably", "/pages/black-friday-family-bundle"));
  assert.ok(!targetMatches("", "/"));
});

test("a launch-ready ticket's targeting places it on its page", () => {
  const queue = [{ id: "q1", name: "1-Step Quiz", testTargeting: "TDK-BTS" }, { id: "q2", name: "Vague", testTargeting: "Bundle Related Probably" }, { id: "q3", name: "None" }];
  const r = testRoom({ days: 28, rows }, tests, { queue });
  assert.deepEqual(r.openPages.find((p) => p.path === "/pages/tdk-behind-the-science-lp").queued.map((q) => q.id), ["q1"]);
  assert.deepEqual(r.unplaced.map((q) => q.id), ["q2", "q3"]);
});

test("big pages too thin to read on orders are listed apart", () => {
  const thin = [...rows, { type: "Custom Page", path: "/pages/tgs-skin-sales-lp", sessions: 35000, checkouts: 127 }];
  const r = testRoom({ days: 28, rows: thin }, tests);
  assert.deepEqual(r.bigButThin.map((p) => p.path), ["/pages/tgs-skin-sales-lp"]);
  assert.ok(!r.openPages.some((p) => p.path === "/pages/tgs-skin-sales-lp"));
});

test("launch queue: Test Targeting on a live test's page is a may-overlap", () => {
  const live = [{ name: "[KDE-BTS] vs Gridwall", daysRunning: 10, groups: [], experienceDiff: { where: { scope: "pages", pages: [{ path: "/pages/kde-behind-the-science-lp", match: "equals" }] } } }];
  const c = testCapacity(live, [{ id: "a", name: "Quiz funnel", testTargeting: "KDE-BTS" }, { id: "b", name: "Quiz funnel two", testTargeting: "TDK-BTS" }]);
  assert.deepEqual(c.launch.map((l) => [l.id, l.mayOverlap.length > 0, l.targeting]), [["a", true, "KDE-BTS"], ["b", false, "TDK-BTS"]]);
});

import fs from "node:fs";
const codes = JSON.parse(fs.readFileSync(new URL("../config/intelligems.json", import.meta.url))).pageCodes;

test("resolveCode reads product-surface codes from the table", () => {
  assert.deepEqual(resolveCode("TDK-PDP", codes).rules.map((r) => r.path), ["/products/teens-kickstart-vitamin"]);
  assert.deepEqual(resolveCode("kde-bts", codes).rules.map((r) => r.path), ["/pages/kde-behind-the-science-lp"]);
  assert.deepEqual(resolveCode("KCM-Sale", codes).rules.map((r) => r.path), ["/pages/kcm-sale-producthero-lp"]);
  assert.deepEqual(resolveCode("Broad-KDE-TDK-PDPs", codes).rules.map((r) => r.path).sort(), ["/products/kids-enrichment-vitamin", "/products/teens-kickstart-vitamin"]);
  assert.deepEqual(resolveCode("TDK", codes).rules.map((r) => r.path).sort(), ["/pages/tdk-behind-the-science-lp", "/products/teens-kickstart-vitamin"]);
  assert.equal(resolveCode("Probiotic PDP", codes).rules.length, 5);
  assert.equal(resolveCode("CART", codes).layer, "sitewide");
  assert.equal(resolveCode("PEACHY", codes), null);
  assert.equal(resolveCode("XYZ-PDP", codes), null);
  // An unlisted BTS page found in traffic still resolves.
  assert.deepEqual(resolveCode("ABC-BTS", codes, ["/pages/abc-behind-the-science-lp"]).rules.map((r) => r.path), ["/pages/abc-behind-the-science-lp"]);
});

test("Test Targeting with a code places the ticket on its page", () => {
  assert.ok(targetMatches("TDK-PDP", "/products/teens-kickstart-vitamin", codes));
  assert.ok(!targetMatches("TDK-PDP", "/pages/tdk-behind-the-science-lp", codes));
  assert.ok(targetMatches("TDK-BTS, KDE-PDP", "/products/kids-enrichment-vitamin", codes));
  assert.ok(targetMatches("HP", "/", codes));
  assert.ok(targetMatches("Broad-PDP", "/products/kids-daily-focus", codes));
});

test("launch queue: a code in the ticket name stands in when Test Targeting is empty", () => {
  const live = [{ name: "[Teens Multi PDP] Stack", daysRunning: 5, groups: [], experienceDiff: { where: { scope: "pages", pages: [{ path: "/products/teens-kickstart-vitamin", match: "endsWith" }] } } }];
  const c = testCapacity(live, [{ id: "x", name: "[TDK-PDP] New buy box" }, { id: "y", name: "[KCM-PDP] Price per gummy v2" }], { codes });
  assert.deepEqual(c.launch.map((l) => [l.id, l.mayOverlap.length > 0]), [["x", true], ["y", false]]);
});

test("TRMV is the toddler multivitamin: PDP and BTS", () => {
  assert.deepEqual(resolveCode("TRMV-PDP", codes).rules.map((r) => r.path), ["/products/the-no-junk-toddlers-multivitamin"]);
  assert.deepEqual(resolveCode("TRMV-BTS", codes).rules.map((r) => r.path), ["/pages/trmv-behind-the-science-lp"]);
});

test("[ALL], [All], [*] and [Checkout] name a layer, with or without a table row", () => {
  for (const tag of ["ALL", "All", "*", "all pages", "Sitewide"]) assert.equal(resolveCode(tag, codes)?.layer, "sitewide", tag);
  for (const tag of ["Checkout", "CHECKOUT", "shipping"]) assert.equal(resolveCode(tag, codes)?.layer, "checkout", tag);
  assert.equal(resolveCode("*", { products: {}, surfaces: {}, groups: {} })?.layer, "sitewide");
  // A row in the table wins over the built-in word.
  assert.deepEqual(resolveCode("ALL", { groups: { ALL: { pages: [{ path: "/", match: "equals" }] } } }).rules, [{ path: "/", match: "equals" }]);
});

test("a [Checkout] tag on a live test puts it at checkout; page rules still win", () => {
  assert.equal(withNameTag("[Checkout] Free shipping bar", { scope: "sitewide", pages: [] }, codes).scope, "checkout");
  assert.equal(withNameTag("Cart upgrade", { scope: "sitewide", pages: [] }, codes).scope, "sitewide");
  const onPage = { scope: "pages", pages: [{ path: "/", match: "equals" }] };
  assert.equal(withNameTag("[Checkout] Home hero", onPage, codes), onPage);
  const r = testRoom({ days: 28, rows }, [{ name: "[Checkout] Ship threshold", ...where("sitewide") }], { codes });
  assert.deepEqual(r.layers.map((l) => [l.scope, l.free]), [["sitewide", true], ["checkout", false]]);
});

test("launch queue: [Checkout] and [*] tickets land on the live test of that layer", () => {
  const live = [
    { name: "Shipping test", ...where("checkout") },
    { name: "Cart 90 Day Upgrade", ...where("sitewide") },
  ].map((t, i) => ({ id: String(i), status: "started", startedAt: Date.now() - 3 * 86400000, ...t }));
  const c = testCapacity(live, [
    { id: "a", name: "[Checkout] Shipping copy" },
    { id: "b", name: "Promo bar", testTargeting: "[*]" },
    { id: "c", name: "Thing", testTargeting: "All" },
  ], { codes });
  const by = Object.fromEntries(c.launch.map((l) => [l.id, l.mayOverlap]));
  assert.deepEqual(by.a, ["Shipping test"]);
  assert.deepEqual(by.b, ["Cart 90 Day Upgrade"]);
  assert.deepEqual(by.c, ["Cart 90 Day Upgrade"]);
});

test("codes ignore capitalization: [Cart], [CART], [cart], Tdk-Pdp", () => {
  for (const tag of ["Cart", "CART", "cart", "cArT"]) assert.equal(resolveCode(tag, codes)?.layer, "sitewide", tag);
  assert.deepEqual(resolveCode("Tdk-Pdp", codes).rules, resolveCode("TDK-PDP", codes).rules);
  assert.equal(targetMatches("[tdk-pdp]", "/products/teens-kickstart-vitamin", codes), true);
});

test("space, dash and underscore are the same in a code: [Probiotic PDP] = Probiotic-PDP", () => {
  for (const tag of ["Probiotic PDP", "Probiotic-PDP", "probiotic_pdp", "Probiotic - PDP"]) assert.equal(resolveCode(tag, codes)?.rules.length, 5, tag);
  assert.equal(targetMatches("[Probiotic PDP]", "/products/kids-belly-biotic", codes), true);
  assert.equal(targetMatches("TDK BTS", "/pages/tdk-behind-the-science-lp", codes), true);
});

test("Room to test's badge counts every page worth a test, the big-traffic few-order ones included", async () => {
  const { testRoomCount } = await import("../public/test-room.js");
  assert.equal(testRoomCount({ testsLoaded: true, openCount: 3, bigButThinCount: 2, bigButThin: [1, 2] }), 5);
  assert.equal(testRoomCount({ testsLoaded: true, openCount: 0, bigButThin: [1] }), 1);
  assert.equal(testRoomCount({ testsLoaded: false, openCount: 3, bigButThinCount: 2 }), 0, "unknown when tests did not load");
  assert.equal(testRoomCount(null), 0);
});

test("a page code in a live test's name places it when Intelligems has no page rule: [KDE-TDK-TRMV-PDP] is all three core PDPs, each still its own page", () => {
  const c = { products: { KDE: { pdp: ["/products/kids-enrichment-vitamin"] }, TDK: { pdp: ["/products/teens-kickstart-vitamin"] }, TRMV: { pdp: ["/products/the-no-junk-toddlers-multivitamin"] } }, surfaces: { PDP: "pdp" }, groups: {} };
  const w = withNameTag("[KDE-TDK-TRMV-PDP] Buy box copy", { scope: "sitewide", pages: [], device: null }, c);
  assert.equal(w.scope, "pages");
  assert.equal(w.fromName, true);
  assert.deepEqual(w.pages.map((p) => p.path), ["/products/kids-enrichment-vitamin", "/products/teens-kickstart-vitamin", "/products/the-no-junk-toddlers-multivitamin"]);
  // Page rules win; an unknown code or no tag leaves it site-wide; [ALL] stays site-wide.
  const ruled = { scope: "pages", pages: [{ path: "/products", match: "contains" }] };
  assert.equal(withNameTag("[KDE-TDK-TRMV-PDP] x", ruled, c), ruled);
  assert.equal(withNameTag("[ZZZ-PDP] x", { scope: "sitewide", pages: [] }, c).scope, "sitewide");
  assert.equal(withNameTag("Buy box copy", { scope: "sitewide", pages: [] }, c).scope, "sitewide");
  assert.equal(withNameTag("[ALL] [KDE-PDP] x", { scope: "sitewide", pages: [] }, c).scope, "sitewide");

  const traffic = { days: 28, rows: [
    { type: "product", path: "/products/kids-enrichment-vitamin", sessions: 50000, checkouts: 2000 },
    { type: "product", path: "/products/teens-kickstart-vitamin", sessions: 40000, checkouts: 1500 },
    { type: "product", path: "/products/the-no-junk-toddlers-multivitamin", sessions: 30000, checkouts: 1200 },
    { type: "product", path: "/products/kids-calming-magnesium", sessions: 20000, checkouts: 900 },
  ] };
  const r = testRoom(traffic, [{ name: "[KDE-TDK-TRMV-PDP] Buy box copy", experienceDiff: { where: { scope: "sitewide", pages: [], device: null } } }], { codes: c });
  assert.equal(r.layers.find((l) => l.scope === "sitewide").free, true, "not counted as a site-wide test");
  assert.deepEqual(r.openPages.map((p) => p.path), ["/products/kids-calming-magnesium"], "the three core PDPs read as under test; the rest stay open, page by page");
});
