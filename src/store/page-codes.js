// The page-code lookup table, edited in the app (Alex, 2026-12-04: "a lookup table where I
// can edit it easily and add rows or change etc"). See netlify/functions/page-codes.mjs.
//
// One document, a list of rows: { code, pages: ["/products/...", "/products/*"], layer, note }.
// The first read seeds it from config intelligems.pageCodes; after that the stored table is
// the source and the config is only the starting point. Every save carries the version it
// was based on, and a stale one is refused rather than overwriting another edit. Every save
// is recorded under intelligems/page-codes-audit/.

import { rowsFromConfig } from "../../public/test-room.js";

const DOC_KEY = "intelligems/page-codes.json";
const AUDIT_PREFIX = "intelligems/page-codes-audit";
export const LAYERS = ["sitewide", "checkout"];

export class PageCodesError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

/** Cleans and checks rows; throws PageCodesError naming the row at fault. */
export function normalizeRows(rows) {
  if (!Array.isArray(rows)) throw new PageCodesError("Send the table as a list of rows.");
  if (rows.length > 500) throw new PageCodesError("That is more than 500 codes.");
  const seen = new Set();
  return rows
    .map((r, i) => {
      const code = String(r?.code ?? "").trim().toUpperCase().replace(/\s+/g, "-");
      const pages = (Array.isArray(r?.pages) ? r.pages : String(r?.pages ?? "").split(/[\n,]+/))
        .map((p) => String(p).trim())
        .filter(Boolean)
        .map((p) => (p.startsWith("http") ? new URL(p).pathname : p));
      const layer = r?.layer ? String(r.layer).toLowerCase() : null;
      const note = String(r?.note ?? "").trim().slice(0, 300);
      return { i, code, pages, layer, note };
    })
    .filter((r) => r.code || r.pages.length || r.note) // a blank row is dropped, not an error
    .map(({ i, code, pages, layer, note }) => {
      const at = `Row ${i + 1}${code ? ` (${code})` : ""}`;
      if (!code) throw new PageCodesError(`${at}: give it a code.`);
      if (!/^[A-Z0-9/][A-Z0-9/&+.-]*$/.test(code)) throw new PageCodesError(`${at}: a code is letters, numbers and dashes.`);
      if (seen.has(code)) throw new PageCodesError(`${at}: ${code} is in the table twice.`);
      seen.add(code);
      if (layer && !LAYERS.includes(layer)) throw new PageCodesError(`${at}: layer is sitewide or checkout.`);
      if (!layer && !pages.length) throw new PageCodesError(`${at}: give it at least one page, like /products/teens-kickstart-vitamin.`);
      const bad = pages.find((p) => !p.startsWith("/") || /\s/.test(p));
      if (bad) throw new PageCodesError(`${at}: "${bad}" is not a page path. Paths start with /.`);
      return { code, pages: layer ? [] : pages, layer, note };
    });
}

export class PageCodesStore {
  constructor(backend, logger) {
    this.backend = backend;
    this.logger = logger;
  }

  /** The table, seeded from config the first time. */
  async read(config) {
    const doc = await this.backend.get(DOC_KEY);
    if (doc) return doc;
    return { version: 0, rows: rowsFromConfig(config?.intelligems?.pageCodes), updatedAt: null, seededFrom: "config/intelligems.json" };
  }

  async save(rows, { expectedVersion, actor = "dashboard", config } = {}) {
    const current = await this.read(config);
    if (expectedVersion != null && Number(expectedVersion) !== current.version) {
      throw new PageCodesError(`The table changed since you opened it (you had version ${expectedVersion}, it is on ${current.version}). Reload and redo your change.`, 409);
    }
    const clean = normalizeRows(rows);
    const doc = { version: current.version + 1, rows: clean, updatedAt: new Date().toISOString() };
    await this.backend.set(DOC_KEY, doc);

    const before = new Map(current.rows.map((r) => [r.code, r]));
    const after = new Map(clean.map((r) => [r.code, r]));
    const changes = [
      ...clean.filter((r) => !before.has(r.code)).map((r) => ({ code: r.code, change: "added", to: r })),
      ...current.rows.filter((r) => !after.has(r.code)).map((r) => ({ code: r.code, change: "removed", from: r })),
      ...clean.filter((r) => before.has(r.code) && JSON.stringify(before.get(r.code)) !== JSON.stringify(r)).map((r) => ({ code: r.code, change: "updated", from: before.get(r.code), to: r })),
    ];
    try {
      await this.backend.set(`${AUDIT_PREFIX}/${doc.updatedAt}-v${doc.version}.json`, { at: doc.updatedAt, version: doc.version, actor, changes });
    } catch (err) {
      this.logger?.warn?.("page_codes.audit_failed", { err });
    }
    this.logger?.info?.("page_codes.saved", { version: doc.version, changes: changes.length });
    return doc;
  }
}
