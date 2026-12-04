// The page-code lookup table, read and edited from Live tests > Page codes.
//
//   GET  /page-codes                     { version, rows: [{ code, pages, layer, note }] }
//   POST /page-codes  { rows, version }  replaces the table; a stale version is refused (409)
//
// See src/store/page-codes.js.

import { loadConfig } from "../../src/config.js";
import { createLogger } from "../../src/lib/logger.js";
import { Store } from "../../src/lib/storage.js";
import { isAuthorized, unauthorized, json } from "../../src/lib/dashboard-auth.js";
import { PageCodesStore } from "../../src/store/page-codes.js";

export default async (req) => {
  const auth = isAuthorized(req);
  if (!auth.ok) return unauthorized(auth.reason);
  const config = loadConfig();
  const logger = createLogger({ base: { fn: "page-codes" } });
  const store = await Store.open({ config, logger });
  const codes = new PageCodesStore(store.backend, logger);
  try {
    if (req.method === "GET") return json(await codes.read(config));
    if (req.method !== "POST") return json({ error: "GET or POST." }, 405);
    const body = await req.json().catch(() => ({}));
    return json(await codes.save(body.rows, { expectedVersion: body.version, config }));
  } catch (err) {
    logger.warn("page_codes.refused", { err });
    return json({ error: err.message }, err.status ?? 500);
  }
};
