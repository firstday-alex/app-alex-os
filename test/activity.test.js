// Activity by person. What matters: each window starts and is cut at the right local
// midnights, every kind of event lands on the right person, and nothing is credited to
// someone the data does not name.

import { test } from "node:test";
import assert from "node:assert/strict";
import { activityWindow, dayStarts, startOfLocalWeek, ACTIVITY_WINDOWS } from "../src/delta/window.js";
import { pairActivity, activityByPerson } from "../src/delta/activity.js";

const TZ = "America/Chicago";

test("today, yesterday and week to date start at local midnights", () => {
  // Thursday 2026-10-15, 14:30 Central (CDT, UTC-5).
  const now = new Date("2026-10-15T19:30:00Z");
  const today = activityWindow("today", now, TZ);
  assert.equal(today.start.toISOString(), "2026-10-15T05:00:00.000Z");
  assert.equal(today.end, null);
  const y = activityWindow("yesterday", now, TZ);
  assert.equal(y.start.toISOString(), "2026-10-14T05:00:00.000Z");
  assert.equal(y.end.toISOString(), "2026-10-15T05:00:00.000Z");
  assert.equal(activityWindow("wtd", now, TZ).start.toISOString(), "2026-10-12T05:00:00.000Z");
  assert.deepEqual(ACTIVITY_WINDOWS, ["today", "yesterday", "wtd"]);
  assert.throws(() => activityWindow("month", now, TZ), /window must be one of/);
});

test("on a Monday, week to date is today", () => {
  const monday = new Date("2026-10-12T15:00:00Z");
  assert.equal(startOfLocalWeek(monday, TZ).toISOString(), "2026-10-12T05:00:00.000Z");
});

test("week to date is cut at every midnight, across a DST change", () => {
  // DST ends Sunday 2026-11-01 in Chicago; Wednesday 2026-11-04 10:00 CST.
  const now = new Date("2026-11-04T16:00:00Z");
  const { start } = activityWindow("wtd", now, TZ);
  const cuts = dayStarts(start, now, TZ).map((d) => d.toISOString());
  assert.deepEqual(cuts, ["2026-11-02T06:00:00.000Z", "2026-11-03T06:00:00.000Z", "2026-11-04T06:00:00.000Z"]);
  // Sunday to Monday spans the 25 hour day.
  const sunday = new Date("2026-11-01T05:00:00Z");
  assert.deepEqual(dayStarts(sunday, new Date("2026-11-02T12:00:00Z"), TZ).map((d) => d.toISOString()), ["2026-11-01T05:00:00.000Z", "2026-11-02T06:00:00.000Z"]);
});

const ana = { id: 1, username: "Ana Ruiz" };
const ben = { id: 2, username: "Ben Ode" };
const task = (id, status, bucket, extra = {}) => ({ id, name: `Ticket ${id}`, url: `https://x/${id}`, status, bucket, assignees: [ana], commentCount: 0, ...extra });

test("status moves, finishes and pick-ups land on the ticket's people", () => {
  const before = { items: [task("a", "to do", "notStarted"), task("b", "in qa", "inProgress"), task("c", "in progress", "inProgress")] };
  const after = {
    items: [
      task("a", "in progress", "inProgress"),
      task("b", "done (this sprint)", "done"),
      task("c", "in progress", "inProgress", { assignees: [ana, ben] }),
    ],
  };
  const events = pairActivity(before, after, { dayKey: "2026-10-15" });
  const kinds = events.map((e) => `${e.taskId}:${e.kind}:${e.people.map((p) => p.name).join("+")}`);
  assert.deepEqual(kinds, ["a:moved:Ana Ruiz", "b:finished:Ana Ruiz", "c:pickedUp:Ben Ode"]);
  assert.equal(events[0].from, "to do");
  assert.equal(events[0].to, "in progress");
});

test("a comment goes to its author when it was made in the period, else to the ticket's people", () => {
  const start = Date.parse("2026-10-15T05:00:00Z");
  const before = { items: [task("a", "in progress", "inProgress", { commentCount: 1 }), task("b", "in progress", "inProgress", { commentCount: 2 })] };
  const after = {
    items: [
      task("a", "in progress", "inProgress", { commentCount: 3, lastComment: { userId: "2", user: "Ben Ode", date: start + 3600000, text: "Ready for QA" } }),
      // Count grew but the latest comment on record is older than the period: author unknown.
      task("b", "in progress", "inProgress", { commentCount: 3, lastComment: { userId: "2", user: "Ben Ode", date: start - 3600000 } }),
    ],
  };
  const [a, b] = pairActivity(before, after, { dayKey: "2026-10-15", startMs: start });
  assert.equal(a.kind, "commented");
  assert.deepEqual(a.people, [{ id: "2", name: "Ben Ode" }]);
  assert.equal(a.count, 2);
  assert.equal(a.byAuthor, true);
  assert.deepEqual(b.people, [{ id: "1", name: "Ana Ruiz" }]);
  assert.equal(b.byAuthor, false);
});

test("an unread comment count is not read as a comment", () => {
  const before = { items: [task("a", "in progress", "inProgress", { commentCount: null })] };
  const after = { items: [task("a", "in progress", "inProgress", { commentCount: 4 })] };
  assert.deepEqual(pairActivity(before, after, { dayKey: "2026-10-15" }), []);
});

test("by person: counts are tickets, one row per ticket across days, quiet roster people listed", () => {
  const mon = pairActivity({ items: [task("a", "to do", "notStarted")] }, { items: [task("a", "in progress", "inProgress")] }, { dayKey: "2026-10-12" });
  const tue = pairActivity({ items: [task("a", "in progress", "inProgress")] }, { items: [task("a", "done (this sprint)", "done")] }, { dayKey: "2026-10-13" });
  const people = activityByPerson([...tue, ...mon], { roster: [{ clickupUserId: "1", name: "Ana Ruiz" }, { clickupUserId: "9", name: "Cy Quiet" }] });
  const [first, quiet] = people;
  assert.equal(first.name, "Ana Ruiz");
  assert.deepEqual(first.counts, { finished: 1, moved: 1, pickedUp: 0, commented: 0 });
  assert.equal(first.tickets, 1);
  assert.equal(first.items.length, 1);
  assert.deepEqual(first.items[0].events.map((e) => `${e.dayKey}:${e.kind}`), ["2026-10-12:moved", "2026-10-13:finished"]);
  assert.equal(first.items[0].status, "done (this sprint)");
  assert.equal(quiet.name, "Cy Quiet");
  assert.equal(quiet.tickets, 0);
});

test("Alex's housekeeping is not counted: joining or leaving the sprint, done (this sprint) to complete", () => {
  const before = { items: [task("a", "done (this sprint)", "done"), task("gone", "in progress", "inProgress")] };
  const after = { items: [task("a", "complete", "done"), task("new", "to do", "notStarted")] };
  assert.deepEqual(pairActivity(before, after, { dayKey: "2026-10-15" }), []);
});

test("nobody assigned sorts last", () => {
  const before = { items: [task("d", "to do", "notStarted", { assignees: [] }), task("e", "to do", "notStarted")] };
  const after = { items: [task("d", "in progress", "inProgress", { assignees: [] }), task("e", "in progress", "inProgress")] };
  const people = activityByPerson(pairActivity(before, after, { dayKey: "2026-10-15" }));
  assert.deepEqual(people.map((p) => p.name), ["Ana Ruiz", "Nobody assigned"]);
});

const cy = { id: 3, username: "Cy Quiet" };
const dee = { id: 4, username: "Dee Talk" };

test("red, orange, green: most concerning first, each with its numbers and who to ask about what", () => {
  const before = {
    items: [
      task("a1", "in progress", "inProgress"),
      task("a2", "in progress", "inProgress"),
      task("c1", "in progress", "inProgress", { assignees: [cy], dateUpdated: 100 }),
      task("c2", "to do", "notStarted", { assignees: [cy], dateUpdated: 50 }),
      task("d1", "in progress", "inProgress", { assignees: [dee], commentCount: 1 }),
      task("d2", "in progress", "inProgress", { assignees: [dee], dateUpdated: 10 }),
    ],
  };
  const after = {
    items: [
      task("a1", "in qa", "inProgress"),
      task("a2", "done (this sprint)", "done"),
      task("c1", "in progress", "inProgress", { assignees: [cy], dateUpdated: 100 }),
      task("c2", "to do", "notStarted", { assignees: [cy], dateUpdated: 50 }),
      task("d1", "in progress", "inProgress", { assignees: [dee], commentCount: 2, lastComment: { userId: "4", user: "Dee Talk", date: 5 } }),
      task("d2", "in progress", "inProgress", { assignees: [dee], dateUpdated: 10 }),
    ],
  };
  const events = pairActivity(before, after, { dayKey: "2026-10-15", startMs: 0 });
  const roster = [ana, cy, dee, { id: 5, username: "Eve Empty" }].map((u) => ({ clickupUserId: String(u.id), name: u.username }));
  const people = activityByPerson(events, { roster, current: after, windowLabel: "today" });
  assert.deepEqual(people.map((p) => `${p.name}:${p.rating?.level}`), ["Cy Quiet:red", "Dee Talk:orange", "Eve Empty:orange", "Ana Ruiz:green"]);

  const [cyRow, deeRow] = people;
  assert.equal(cyRow.rating.reason, "2 open sprint tickets, 1 in progress; none moved, finished or got a comment today.");
  // The In Progress ticket is asked about before an older Not Started one.
  assert.equal(cyRow.rating.ask.taskId, "c1");
  assert.match(cyRow.rating.fix, /^Ask Cy where "Ticket c1" stands\.$/);
  assert.match(deeRow.rating.reason, /comments only, no ticket moved or finished today/);
  assert.equal(deeRow.rating.ask.taskId, "d2");
  assert.equal(people[2].rating.reason, "No open sprint tickets.");
  assert.equal(people[3].rating.fix, null);
});

test("half or more of the In Progress work untouched is orange even with a move; Alex is not rated", () => {
  const before = { items: ["1", "2", "3"].map((id) => task(id, "in progress", "inProgress")) };
  const after = { items: [task("1", "in qa", "inProgress"), task("2", "in progress", "inProgress"), task("3", "in progress", "inProgress")] };
  const events = pairActivity(before, after, { dayKey: "2026-10-15" });
  const [ana1] = activityByPerson(events, { current: after });
  assert.equal(ana1.rating.level, "orange");
  assert.match(ana1.rating.reason, /2 of 3 in progress not touched/);
  const [me] = activityByPerson(events, { current: after, me: "1" });
  assert.equal(me.rating, null);
});

test("the endpoint compares the snapshot before midnight with the latest, and needs a session", async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mos-activity-"));
  const saved = { MOS_STORAGE: process.env.MOS_STORAGE, MOS_DATA_DIR: process.env.MOS_DATA_DIR, DASHBOARD_COOKIE_SECRET: process.env.DASHBOARD_COOKIE_SECRET };
  process.env.MOS_STORAGE = "fs";
  process.env.MOS_DATA_DIR = dir;
  process.env.DASHBOARD_COOKIE_SECRET = "cookie-secret";
  try {
    const { Store } = await import("../src/lib/storage.js");
    const { loadConfig } = await import("../src/config.js");
    const { startOfLocalDay } = await import("../src/delta/window.js");
    const { zonedParts } = await import("../src/lib/time.js");
    const { issueSession } = await import("../src/lib/dashboard-auth.js");
    const config = loadConfig();
    const store = await Store.open({ config, mode: "fs", dir });
    const midnight = startOfLocalDay(new Date(), config.system.timezone);
    const put = (at, items) => {
      const p = zonedParts(at, config.system.timezone);
      return store.putSnapshot("clickup", { takenAt: at.toISOString(), items }, { dateKey: p.dateKey, timeKey: p.timeKey, mode: "hourly", runId: `t-${p.timeKey}` });
    };
    await put(new Date(midnight.getTime() - 55 * 60000), [task("a", "to do", "notStarted")]);
    await put(new Date(), [task("a", "done (this sprint)", "done")]);

    const { default: handler } = await import("../netlify/functions/activity.mjs");
    const denied = await handler(new Request("http://x/.netlify/functions/activity?window=today"));
    assert.equal(denied.status, 401);

    const cookie = `mos_session=${issueSession("cookie-secret", 1).value}`;
    const bad = await handler(new Request("http://x/.netlify/functions/activity?window=month", { headers: { cookie } }));
    assert.equal(bad.status, 400);

    const res = await handler(new Request("http://x/.netlify/functions/activity?window=today", { headers: { cookie } }));
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.coversWindow, true);
    assert.equal(body.days.length, 1);
    assert.equal(body.days[0].gapMinutes, 55);
    const anaRow = body.people.find((p) => p.name === "Ana Ruiz");
    assert.equal(anaRow.counts.finished, 1);
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
