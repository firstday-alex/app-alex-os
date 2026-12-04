// Page codes, edited in the app (Alex, 2026-12-04): rows in, the resolver's shape out.

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { rowsFromConfig, codesFromRows, resolveCode, targetMatches } from "../public/test-room.js";
import { PageCodesStore, normalizeRows } from "../src/store/page-codes.js";

const config = { intelligems: JSON.parse(fs.readFileSync(new URL("../config/intelligems.json", import.meta.url))) };
const memory = () => {
  const m = new Map();
  return { m, get: async (k) => (m.has(k) ? structuredClone(m.get(k)) : null), set: async (k, v) => void m.set(k, structuredClone(v)) };
};

test("rows from the config resolve exactly as the config does", () => {
  const rows = rowsFromConfig(config.intelligems.pageCodes);
  const codes = codesFromRows(rows);
  for (const code of ["TDK-PDP", "KDE-BTS", "TRMV-PDP", "KCM-SALE", "TDK", "KDE-TDK-PDP", "Broad-KDE-TDK-PDPs", "HP", "Probiotic PDP", "Broad-PDP", "CART"]) {
    const a = resolveCode(code, config.intelligems.pageCodes);
    const b = resolveCode(code, codes);
    assert.deepEqual(
      b && { layer: b.layer, paths: b.rules.map((r) => `${r.match}:${r.path}`).sort() },
      a && { layer: a.layer, paths: a.rules.map((r) => `${r.match}:${r.path}`).sort() },
      code,
    );
  }
});

test("a new row works straight away, combined with others", () => {
  const rows = [...rowsFromConfig(config.intelligems.pageCodes), { code: "TGS-SALE", pages: ["/pages/tgs-skin-sales-lp"], layer: null, note: "" }, { code: "TGS-PDP", pages: ["/products/teens-glow-skin"], layer: null, note: "" }];
  const codes = codesFromRows(rows);
  assert.ok(targetMatches("TGS-SALE", "/pages/tgs-skin-sales-lp", codes));
  assert.deepEqual(resolveCode("TGS", codes).rules.map((r) => r.path).sort(), ["/pages/tgs-skin-sales-lp", "/products/teens-glow-skin"]);
  assert.deepEqual(resolveCode("TGS-TDK-PDP", codes).rules.map((r) => r.path).sort(), ["/products/teens-glow-skin", "/products/teens-kickstart-vitamin"]);
});

test("a * page means every page under it", () => {
  const codes = codesFromRows([{ code: "SALES", pages: ["/pages/sale*"] }]);
  assert.ok(targetMatches("SALES", "/pages/sale-bfcm", codes));
  assert.ok(!targetMatches("SALES", "/pages/bfcm", codes));
});

test("normalizeRows cleans and refuses what cannot work", () => {
  assert.deepEqual(normalizeRows([{ code: " tdk-pdp ", pages: "https://firstday.com/products/teens-kickstart-vitamin\n" }, { code: "", pages: [], note: "" }]), [
    { code: "TDK-PDP", pages: ["/products/teens-kickstart-vitamin"], layer: null, note: "" },
  ]);
  assert.throws(() => normalizeRows([{ code: "A-PDP", pages: ["/x"] }, { code: "a-pdp", pages: ["/y"] }]), /twice/);
  assert.throws(() => normalizeRows([{ code: "A-PDP", pages: [] }]), /at least one page/);
  assert.throws(() => normalizeRows([{ code: "A-PDP", pages: ["products/x"] }]), /not a page path/);
  assert.throws(() => normalizeRows([{ pages: ["/x"] }]), /give it a code/);
  assert.deepEqual(normalizeRows([{ code: "cart", layer: "sitewide", pages: ["/ignored"] }]), [{ code: "CART", pages: [], layer: "sitewide", note: "" }]);
});

test("the store seeds from config, saves with a version, refuses a stale one, and audits", async () => {
  const backend = memory();
  const store = new PageCodesStore(backend);
  const first = await store.read(config);
  assert.equal(first.version, 0);
  assert.ok(first.rows.some((r) => r.code === "TRMV-PDP"));
  const saved = await store.save([...first.rows, { code: "TGS-SALE", pages: ["/pages/tgs-skin-sales-lp"] }], { expectedVersion: 0, config });
  assert.equal(saved.version, 1);
  assert.equal((await store.read(config)).rows.length, first.rows.length + 1);
  await assert.rejects(store.save(first.rows, { expectedVersion: 0, config }), (err) => err.status === 409);
  const audit = [...backend.m.keys()].filter((k) => k.startsWith("intelligems/page-codes-audit/"));
  assert.equal(audit.length, 1);
  assert.deepEqual(backend.m.get(audit[0]).changes.map((c) => [c.code, c.change]), [["TGS-SALE", "added"]]);
});

test("a code typed with spaces is saved with dashes and found either way", () => {
  const rows = normalizeRows([{ code: "Gift box  PDP", pages: "/products/gift-box" }]);
  assert.equal(rows[0].code, "GIFT-BOX-PDP");
  const codes = codesFromRows([{ code: "Gift box PDP", pages: ["/products/gift-box"] }]);
  assert.deepEqual(resolveCode("[Gift Box PDP]".slice(1, -1), codes).rules.map((r) => r.path), ["/products/gift-box"]);
  assert.deepEqual(resolveCode("gift-box-pdp", codes).rules.map((r) => r.path), ["/products/gift-box"]);
});
