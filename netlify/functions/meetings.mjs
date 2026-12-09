// Meetings tab: the next two working days from Alex's Google Calendar, and his prep marks.
//
//   GET  /meetings                              { configured, days, meetings, solo, marks } or { configured: false, setup }
//   POST /meetings  { id, dayKey, status }      status "prepped", "notNeeded" or null (clear)
//
// The calendar is read only (src/collectors/calendar.js); the marks live in Blobs
// (src/store/meeting-prep.js). Nothing is sent to anyone.

import { loadConfig } from "../../src/config.js";
import { createLogger } from "../../src/lib/logger.js";
import { Store } from "../../src/lib/storage.js";
import { isAuthorized, unauthorized, json } from "../../src/lib/dashboard-auth.js";
import { readCalendar } from "../../src/collectors/calendar.js";
import { MeetingPrepStore } from "../../src/store/meeting-prep.js";
import { dateKey } from "../../src/lib/time.js";

export default async (req) => {
  const auth = isAuthorized(req);
  if (!auth.ok) return unauthorized(auth.reason);
  const config = loadConfig();
  const logger = createLogger({ base: { fn: "meetings" } });
  const store = await Store.open({ config, logger });
  const prep = new MeetingPrepStore(store.backend);
  try {
    if (req.method === "POST") {
      const body = await req.json().catch(() => ({}));
      const doc = await prep.mark({ id: body.id, dayKey: body.dayKey, status: body.status ?? null, todayKey: dateKey(new Date(), config.system?.timezone) });
      return json({ marks: doc.marks });
    }
    if (req.method !== "GET") return json({ error: "GET or POST." }, 405);
    const { marks } = await prep.read();
    let cal;
    try {
      cal = await readCalendar({ config, logger });
    } catch (err) {
      logger.warn("meetings.read_failed", { err });
      const status = err.status ?? err.response?.status;
      const why = status === 404 || status === 403
        ? "Google refused the calendar: it is not shared with the service account yet, the Calendar API is off in its project, or MEETINGS_CALENDAR_ID is wrong."
        : `The calendar could not be read: ${err.message}`;
      return json({ configured: true, error: why, marks });
    }
    return json({ ...cal, marks });
  } catch (err) {
    logger.warn("meetings.refused", { err });
    return json({ error: err.message }, err.status ?? 500);
  }
};
