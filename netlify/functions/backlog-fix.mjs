// Fixes one field on one open backlog ticket in ClickUp, from the Backlog clean-up.
//
//   POST /backlog-fix   { taskId, field, value }
//
// field is priority, due, begin (Ecom Begin Date), assignee, close, rock, tactic, ready or category. Narrow on purpose:
// only open tickets on the backlog the latest readout holds, only values the field has.
// Every write is recorded under clickup/writes/. See src/send/clickup-backlog.js.

import { loadConfig } from "../../src/config.js";
import { createLogger } from "../../src/lib/logger.js";
import { Store } from "../../src/lib/storage.js";
import { isAuthorized, unauthorized, json } from "../../src/lib/dashboard-auth.js";
import { setBacklogField } from "../../src/send/clickup-backlog.js";

export default async (req) => {
  const auth = isAuthorized(req);
  if (!auth.ok) return unauthorized(auth.reason);
  if (req.method !== "POST") return json({ error: "POST only." }, 405);
  const config = loadConfig();
  const logger = createLogger({ base: { fn: "backlog-fix" } });
  const store = await Store.open({ config, logger });
  const body = await req.json().catch(() => ({}));
  try {
    return json(await setBacklogField({ config, store, logger, token: process.env.CLICKUP_TOKEN, taskId: body.taskId, field: body.field, value: body.value }));
  } catch (err) {
    logger.warn("backlog_fix.refused", { err });
    return json({ error: err.message }, err.status ?? 500);
  }
};
