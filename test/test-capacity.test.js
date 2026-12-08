// Live tests and launch capacity (Alex, 2026-12-03): what is live on which pages, how
// fast each heads to the readiness gate, collisions, and whether there is room to launch.

import { test } from "node:test";
import assert from "node:assert/strict";
import { testCapacity, pace, pageLabel } from "../public/test-capacity.js";
import { testPages, pathOf } from "../src/collectors/experience-diff.js";

const now = Date.UTC(2026, 11, 3);
const gate = { minDaysRunning: 7, minOrdersPerGroup: 300 };
const arms = (a, b, pa = 50, pb = 50) => [
  { name: "Control", percentage: pa, orders: a, visitors: a * 30 },
  { name: "V1", percentage: pb, orders: b, visitors: b * 30 },
];
const live = (name, where, { days = 10, groups = arms(400, 380), rec = "Keep Running", ready = false } = {}) => ({
  id: name,
  name,
  daysRunning: days,
  groups,
  experienceDiff: { where: { scope: "pages", pages: [], device: null, sends: [], ...where } },
  recommendation: { recommendation: rec, gate: { ready } },
});
const page = (path, match = "equals") => ({ path, match });

test("page targeting: URL rules, split-test origins and destinations, checkout, site-wide, device", () => {
  const pdp = testPages({
    experiencePageTargeting: [{ filterType: "url", expression: [{ query: { type: "urlPath", filter: "contains", value: "https://firstday.com/products/kids-enrichment-vitamin" } }] }],
    audience: { filters: [{ expression: [{ query: { type: "device", value: "mobile" } }] }] },
  });
  assert.deepEqual(pdp, { scope: "pages", pages: [page("/products/kids-enrichment-vitamin", "contains")], device: "mobile", sends: [], excludes: [] });
  const split = testPages({ variations: [{ redirects: [{ originUrl: "https://firstday.com/pages/kde-bts/", destinationUrl: "https://firstday.com/pages/fbb-grid?view=v2" }] }] });
  assert.deepEqual(split.pages, [page("/pages/kde-bts")]);
  assert.deepEqual(split.sends, ["/pages/fbb-grid"]);
  assert.equal(testPages({ testTypes: { hasTestShipping: true } }).scope, "checkout");
  assert.equal(testPages({ testTypes: {} }).scope, "sitewide");
  assert.equal(pathOf("/Pages/Sale/"), "/pages/sale");
  assert.equal(pageLabel("/products/kids-enrichment-vitamin"), "PDP kids-enrichment-vitamin");
});

test("pace: days to the gate from the smallest live arm; a 0% arm is paused and left out", () => {
  const p = pace({ daysRunning: 4, groups: [...arms(200, 216), { name: "V2", percentage: 0, orders: 10 }] }, { gate, maxDays: 28, now });
  assert.equal(p.minOrders, 200);
  assert.equal(p.ordersPerArmPerDay, 50);
  assert.equal(p.etaDays, 3, "100 more orders at 50 a day is 2 days, but 7 days is 3 away");
  assert.deepEqual(p.paused, ["V2"]);
  assert.equal(p.state, "reading");
});

test("states: ready for a call, past the gate, flat past the limit, too slow", () => {
  const st = (o) => pace({ ...o, groups: o.groups ?? arms(400, 400) }, { gate, maxDays: 28, now }).state;
  assert.equal(st({ daysRunning: 10, recommendation: { recommendation: "Ship", gate: { ready: true } } }), "call");
  assert.equal(st({ daysRunning: 15, recommendation: { recommendation: "Keep Running", gate: { ready: true } } }), "gate-met");
  assert.equal(st({ daysRunning: 30, recommendation: { recommendation: "Keep Running", gate: { ready: true } } }), "flat");
  assert.equal(st({ daysRunning: 10, groups: arms(50, 60) }), "slow", "5 orders a day needs 50 more days to reach 300");
});

test("two tests on one page collide; a site-wide test on top of page tests does not", () => {
  const c = testCapacity([
    live("A", { pages: [page("/products/x", "contains")] }),
    live("B", { pages: [page("/products/x-pack")] }),
    live("Cart", { scope: "sitewide" }),
  ], [], { gate, now });
  assert.deepEqual(c.collisions, [{ a: "A", b: "B", where: "/products/x" }]);
  assert.equal(c.verdict.level, "fix");
  assert.deepEqual(c.overlays.map((o) => o.name), ["Cart"]);
});

test("mobile-only and desktop-only tests on one page do not collide; two checkout tests do", () => {
  const c = testCapacity([
    live("M", { pages: [page("/pages/sale")], device: "mobile" }),
    live("D", { pages: [page("/pages/sale")], device: "desktop" }),
    live("Ship1", { scope: "checkout" }),
    live("Ship2", { scope: "checkout" }),
  ], [], { gate, now });
  assert.deepEqual(c.collisions.map((x) => x.where), ["checkout and shipping"]);
});

test("the call: room to launch, call first, hold", () => {
  const kde = live("[KDE-PDP] Packs", { pages: [page("/products/kids-enrichment-vitamin")], sends: ["/pages/family-bundle-builder-gridwall"] });
  const go = testCapacity([kde], [{ id: "1", name: "[TEST LAUNCH] /pages/all-in-1-bundle" }], { gate, now });
  assert.equal(go.verdict.level, "go");
  assert.equal(go.launch[0].mayOverlap.length, 0);

  const hold = testCapacity([kde], [{ id: "2", name: "[KDE-PDP] next round" }, { id: "3", name: "Family Bundle Builder V4" }], { gate, now });
  assert.equal(hold.verdict.level, "hold");
  assert.deepEqual(hold.launch.map((l) => l.mayOverlap), [["[KDE-PDP] Packs"], ["[KDE-PDP] Packs"]]);

  const call = testCapacity([live("Done", { pages: [page("/pages/sale")] }, { rec: "Ship", ready: true })], [{ id: "4", name: "[Sale] next" }], { gate, now });
  assert.equal(call.verdict.level, "call");
  assert.match(call.verdict.text, /Page sale/);
});

test("tests past the gate with no clear result are named as holding pages", () => {
  const c = testCapacity([live("Flatish", { pages: [page("/a"), page("/b")] }, { days: 17, groups: arms(600, 650), ready: true })], [], { gate, now });
  assert.deepEqual(c.pastGate, ["Flatish"]);
  assert.match(c.verdict.text, /hold 2 pages|holds 2 pages/);
});
