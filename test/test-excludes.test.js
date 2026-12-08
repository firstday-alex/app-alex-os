// Exclusions (Alex, 2026-12-08): "[Broad-PDP] [Exclude-KDE-PDP] Retest Auto Apply Discount"
// runs on every PDP but KDE's. A negative page rule, or an [Exclude-...] tag, is a page the
// test stays off: it must not clash with a test on that page, and that page is still free.

import { test } from "node:test";
import assert from "node:assert/strict";
import { testPages, negativeMatch } from "../src/collectors/experience-diff.js";
import { withNameTag, excludeTags, resolveCode, testCovers, testRoom } from "../public/test-room.js";
import { testCapacity } from "../public/test-capacity.js";

// The live test's page targeting, as Intelligems returns it.
const broad = {
  experiencePageTargeting: [{ filterType: "url", expression: [
    { query: { value: "/products/", filter: "contains", type: "urlPath" } },
    { query: { value: "kids-enrichment-vitamin", filter: "doesNotContain", type: "urlPath" } },
    { operator: "and" },
  ] }],
  testTypes: { hasTestOnsiteInjections: true },
};
const KDE = "/products/kids-enrichment-vitamin";
const TDK = "/products/tummy-digest-kids";

test("a negative rule is an exclusion, not a page", () => {
  const where = testPages(broad);
  assert.equal(where.scope, "pages");
  assert.deepEqual(where.pages, [{ path: "/products", match: "contains" }]);
  assert.deepEqual(where.excludes, [{ path: "/kids-enrichment-vitamin", match: "contains" }]);
  assert.equal(testCovers(where, TDK), true);
  assert.equal(testCovers(where, KDE), false);
  assert.equal(negativeMatch("doesNotContain"), "contains");
  assert.equal(negativeMatch("notEquals"), "equals");
  assert.equal(negativeMatch("contains"), null);
});

test("[Exclude-...] tags name pages to stay off, never pages to run on", () => {
  const codes = { products: { KDE: { pdp: [KDE] } }, surfaces: { PDP: "pdp" }, groups: {} };
  assert.deepEqual(excludeTags("[Broad-PDP] [Exclude-KDE-PDP] Retest Auto Apply Discount"), ["KDE-PDP"]);
  assert.equal(resolveCode("Exclude-KDE-PDP", codes), null);
  const where = withNameTag("[Broad-PDP] [Exclude-KDE-PDP] x", { scope: "pages", pages: [{ path: "/products", match: "contains" }], excludes: [] }, codes);
  assert.deepEqual(where.excludes, [{ path: KDE, match: "equals" }]);
});

test("no clash with a test on the excluded page; a clash with one on another PDP", () => {
  const live = (id, name, where) => ({ id, name, experienceDiff: { where }, daysRunning: 1, groups: [] });
  const onKde = { scope: "pages", pages: [{ path: KDE, match: "equals" }] };
  const onTdk = { scope: "pages", pages: [{ path: TDK, match: "equals" }] };
  const name = "[Broad-PDP] [Exclude-KDE-PDP] Retest Auto Apply Discount";
  const c = testCapacity([live("a", name, testPages(broad)), live("b", "[KDE-PDP] Packs", onKde)], []);
  assert.deepEqual(c.collisions, []);
  const c2 = testCapacity([live("a", name, testPages(broad)), live("c", "[TDK-PDP] Bundle", onTdk)], []);
  assert.equal(c2.collisions.length, 1);
});

test("Room to test counts the excluded page as free", () => {
  const rows = [{ type: "Product", path: KDE, sessions: 50000, checkouts: 4000 }, { type: "Product", path: TDK, sessions: 50000, checkouts: 4000 }];
  const r = testRoom({ days: 28, rows }, [{ name: "broad", experienceDiff: { where: testPages(broad) } }]);
  assert.deepEqual(r.openPages.map((p) => p.path), [KDE]);
});
