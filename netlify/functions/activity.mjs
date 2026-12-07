// Activity by person, over today, yesterday or the week to date.
//
//   GET /activity?window=today       local midnight to now
//   GET /activity?window=yesterday   yesterday's midnight to today's
//   GET /activity?window=wtd         Monday's midnight to now
//
// The window is cut at each local midnight. At every cut the newest stored ClickUp
// snapshot taken at or before it stands for that moment; consecutive ones are compared
// (src/delta/activity.js), the events are gathered by person, and each person is rated
// red, orange or green against their open sprint tickets, most concerning first. The answer names the
// snapshots it used and how far each sits from its cut, rather than claiming exact
// midnights it does not have. Read only: nothing is collected or written here.

import { loadConfig } from "../../src/config.js";
import { createLogger } from "../../src/lib/logger.js";
import { Store } from "../../src/lib/storage.js";
import { isAuthorized, unauthorized, json } from "../../src/lib/dashboard-auth.js";
import { zonedParts } from "../../src/lib/time.js";
import { ACTIVITY_WINDOWS, activityWindow, dayStarts, pickBaselineEntry } from "../../src/delta/window.js";
import { pairActivity, activityByPerson } from "../../src/delta/activity.js";

export default async (req) => {
  const auth = isAuthorized(req);
  if (!auth.ok) return unauthorized(auth.reason);

  const config = loadConfig();
  const logger = createLogger({ base: { fn: "activity" } });
  const store = await Store.open({ config, logger });
  const url = new URL(req.url);
  const window = url.searchParams.get("window") ?? "today";
  if (!ACTIVITY_WINDOWS.includes(window)) return json({ error: `window must be one of ${ACTIVITY_WINDOWS.join(", ")}` }, 400);

  const tz = config.system.timezone;
  const now = new Date();
  const { start, end } = activityWindow(window, now, tz);
  const index = await store.readIndex("clickup");
  let pool = (index.recent ?? []).filter((e) => e.takenAt);
  if (!pool.length) return json({ window, error: "No ClickUp snapshot is stored yet. Run a refresh first." }, 404);

  const cache = new Map();
  const load = async (key) => {
    if (!cache.has(key)) cache.set(key, await store.getSnapshot(key));
    return cache.get(key);
  };
  // The newest snapshot at or before `at` whose blob still exists (pruned ones are skipped).
  const snapshotAt = async (at) => {
    while (pool.length) {
      const pick = pickBaselineEntry(pool, at);
      if (!pick) return null;
      const snapshot = await load(pick.entry.key);
      if (snapshot) return { ...pick, snapshot };
      pool = pool.filter((e) => e.key !== pick.entry.key);
    }
    return null;
  };

  const cuts = dayStarts(start, end ?? now, tz);
  const points = [];
  for (const cut of cuts) points.push({ cut, dayKey: zonedParts(cut, tz).dateKey, ...(await snapshotAt(cut)) });
  const last = end ? await snapshotAt(end) : await snapshotAt(now);
  points.push({ cut: end ?? now, dayKey: null, ...last });

  const events = [];
  const days = [];
  for (let i = 0; i < points.length - 1; i++) {
    const from = points[i];
    const to = points[i + 1];
    const day = { dayKey: from.dayKey, from: from.entry?.takenAt ?? null, to: to.entry?.takenAt ?? null, gapMinutes: from.gapMinutes ?? null, coversDay: Boolean(from.coversWindow) };
    days.push(day);
    if (!from.snapshot || !to.snapshot || from.entry.key === to.entry.key) continue;
    events.push(...pairActivity(from.snapshot, to.snapshot, { dayKey: from.dayKey, startMs: new Date(from.entry.takenAt).getTime() }));
  }

  const roster = config.people?.team ?? [];
  return json({
    window,
    start: start.toISOString(),
    end: (end ?? now).toISOString(),
    // The earliest snapshot stood in for a start nothing was old enough to cover.
    coversWindow: Boolean(points[0]?.coversWindow),
    days,
    // Judged against open sprint work as of the window's last snapshot. Alex is not rated.
    people: activityByPerson(events, {
      roster,
      current: last?.snapshot ?? null,
      me: config.people?.alex?.clickupUserId ?? null,
      windowLabel: { today: "today", yesterday: "yesterday", wtd: "this week" }[window],
    }),
  });
};
