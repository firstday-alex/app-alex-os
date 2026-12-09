// Meetings tab (Alex, 2026-12-08): the next two working days from Google Calendar, what
// each needs before it starts, and his marks. Read only; addresses never leave memory.

import { test } from "node:test";
import assert from "node:assert/strict";
import { shapeMeeting, agendaText, meetingDays, rosterMatch, nameFromEmail, readCalendar } from "../src/collectors/calendar.js";
import { MeetingPrepStore, MEETING_PREP_KEY } from "../src/store/meeting-prep.js";
import { toPrep, prepHints, agendaDraft, askDraft } from "../public/meetings.js";

const ME = "me@firstday.com";
const roster = [{ name: "Blake Tucker", clickupUserId: "44140689" }, { name: "Robson Lopes", clickupUserId: "87349065" }];
const ev = (extra = {}) => ({
  id: "e1", status: "confirmed", summary: "Weekly sync", htmlLink: "https://calendar.google.com/x",
  start: { dateTime: "2026-12-09T15:00:00Z" }, end: { dateTime: "2026-12-09T15:30:00Z" },
  organizer: { email: ME }, attendees: [{ email: ME, responseStatus: "accepted" }, { email: "blake.tucker@firstday.com", responseStatus: "accepted" }],
  ...extra,
});

test("the next two working days skip the weekend", () => {
  assert.deepEqual(meetingDays("2026-12-11"), { today: "2026-12-11", next: "2026-12-14", after: "2026-12-15" }, "Friday → Monday, Tuesday");
  assert.deepEqual(meetingDays("2026-12-08"), { today: "2026-12-08", next: "2026-12-09", after: "2026-12-10" });
});

test("a meeting is shaped with names only, and teammates are matched by name", () => {
  const m = shapeMeeting(ev(), { calendarId: ME, roster });
  assert.equal(m.dayKey, "2026-12-09");
  assert.equal(m.organizerIsMe, true);
  assert.deepEqual(m.people, [{ name: "Blake Tucker", teamId: "44140689", response: "accepted", outside: false }]);
  assert.ok(!JSON.stringify(m).includes("@firstday.com"), "no address reaches the page");
  assert.equal(m.hasAgenda, false);
  assert.equal(nameFromEmail("jane.doe@x.com"), "Jane Doe");
  assert.equal(rosterMatch({ displayName: "Robson Lopes", email: "rl@x.com" }, roster)?.clickupUserId, "87349065");
  assert.equal(rosterMatch({ email: "blake@firstday.com" }, roster), null, "a first name alone is not enough");
});

test("cancelled, all-day, declined and focus blocks are left out; a block with only me is solo", () => {
  assert.equal(shapeMeeting(ev({ status: "cancelled" }), { calendarId: ME }), null);
  assert.equal(shapeMeeting(ev({ start: { date: "2026-12-09" } }), { calendarId: ME }), null);
  assert.equal(shapeMeeting(ev({ eventType: "focusTime" }), { calendarId: ME }), null);
  assert.equal(shapeMeeting(ev({ organizer: { email: "x@firstday.com" }, attendees: [{ email: ME, responseStatus: "declined" }, { email: "x@firstday.com" }] }), { calendarId: ME }), null);
  assert.deepEqual(shapeMeeting(ev({ attendees: [{ email: ME }] }), { calendarId: ME }), { solo: true, dayKey: "2026-12-09" });
});

test("the agenda is the invite's own words, without dial-in text, addresses or numbers", () => {
  const text = agendaText("<p>1. Q1 rocks</p><p>2. Ask: budget from jane@x.com</p>Join Zoom Meeting<br>https://zoom.us/j/123<br>Meeting ID: 123 456<br>Call +1 312 555 0100");
  assert.equal(text, "1. Q1 rocks\n2. Ask: budget from [email]");
  const m = shapeMeeting(ev({ description: "Join with Google Meet\nmeet.google.com/abc" }), { calendarId: ME, roster });
  assert.equal(m.hasAgenda, false);
  assert.equal(m.video, true);
});

test("prep hints: send an agenda, ask the organizer, reply, outside people, 1:1 talking points", () => {
  const mine = shapeMeeting(ev(), { calendarId: ME, roster });
  const hints = prepHints(mine, { talkingPoints: () => ["Two tickets stalled.", "Shipped this week: X."] });
  assert.match(hints[0].text, /no agenda\. Send one/);
  assert.equal(hints[0].copy, "agenda");
  assert.match(hints.at(-1).text, /^1:1 with Blake\. From the data: Two tickets stalled\./);
  assert.match(agendaDraft(mine, { talkingPoints: () => ["Two tickets stalled."] }), /^Agenda for our 1:1, Wed, Dec 9, 9:00 AM\n• Two tickets stalled\.\n• Anything in your way/);

  const theirs = shapeMeeting(ev({ organizer: { email: "jane.doe@partner.com", displayName: "Jane Doe" }, attendees: [{ email: ME, responseStatus: "needsAction" }, { email: "jane.doe@partner.com", displayName: "Jane Doe" }] }), { calendarId: ME, roster });
  const t = prepHints(theirs).map((h) => h.text);
  assert.match(t[0], /No agenda from Jane Doe\. Ask for one/);
  assert.match(t[1], /not replied/);
  assert.match(t[2], /1 person is from outside the company/);
  assert.match(askDraft(theirs), /^Hi Jane, ahead of "Weekly sync" \(Wed, Dec 9, 9:00 AM\): is there an agenda/);
  assert.equal(prepHints({ ...theirs, recurring: true, myResponse: "accepted", outside: 0 }).length, 0, "a recurring meeting without an agenda is not nagged about");
});

test("the badge counts the next two working days' unmarked meetings, not today's", () => {
  const data = { days: { today: "2026-12-08", next: "2026-12-09", after: "2026-12-10" }, meetings: [{ id: "a", dayKey: "2026-12-08" }, { id: "b", dayKey: "2026-12-09" }, { id: "c", dayKey: "2026-12-10" }] };
  assert.deepEqual(toPrep(data, {}).map((m) => m.id), ["b", "c"]);
  assert.deepEqual(toPrep(data, { b: { status: "notNeeded" } }).map((m) => m.id), ["c"]);
});

test("marks keep only the id, day and mark, and old ones are dropped", async () => {
  const map = new Map();
  const backend = { async get(k) { return map.get(k) ?? null; }, async set(k, v) { map.set(k, v); } };
  const s = new MeetingPrepStore(backend);
  await s.mark({ id: "old", dayKey: "2026-11-01", status: "prepped" });
  const doc = await s.mark({ id: "e1", dayKey: "2026-12-09", status: "prepped", todayKey: "2026-12-08" });
  assert.deepEqual(Object.keys(doc.marks), ["e1"]);
  assert.deepEqual(Object.keys(map.get(MEETING_PREP_KEY).marks.e1).sort(), ["at", "dayKey", "status"]);
  await assert.rejects(s.mark({ id: "e1", status: "sent" }), /Mark must be/);
  assert.deepEqual((await s.mark({ id: "e1", status: null })).marks, {});
});

test("without the calendar id or service account it says what to set up", async () => {
  const r = await readCalendar({ env: {}, config: {} });
  assert.equal(r.configured, false);
  assert.deepEqual(r.missing, ["a Google service account", "MEETINGS_CALENDAR_ID"]);
  assert.match(r.setup.join(" "), /Google Calendar API.*See all event details.*MEETINGS_CALENDAR_ID/s);
});

test("Meetings is a top tab, badged by its page", async () => {
  const { readFileSync } = await import("node:fs");
  const app = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
  const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
  assert.match(app, /\{ id: "meetings", pages: \[\["meetings", "Next two days"\]\] \}/);
  assert.match(app, /PAGE_BADGED_GROUPS = new Set\(\["rocks", "meetings"\]\)/);
  assert.match(html, /data-group="meetings"/);
  assert.match(html, /id="view-meetings"/);
});

test("an empty page says what was left out: free/busy only is spotted", async () => {
  const { readCalendar: read } = await import("../src/collectors/calendar.js");
  const { clearGoogleTokenCache } = await import("../src/lib/google.js");
  const { generateKeyPairSync } = await import("node:crypto");
  clearGoogleTokenCache();
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const env = { GOOGLE_SERVICE_ACCOUNT_EMAIL: "sa@p.iam.gserviceaccount.com", GOOGLE_PRIVATE_KEY: privateKey.export({ type: "pkcs8", format: "pem" }), MEETINGS_CALENDAR_ID: ME };
  const busy = (h) => ({ id: `b${h}`, status: "confirmed", start: { dateTime: `2026-12-09T${h}:00:00Z` }, end: { dateTime: `2026-12-09T${h}:30:00Z` } });
  const fetchImpl = async (url) => new Response(JSON.stringify(url.includes("oauth2") ? { access_token: "t", expires_in: 3600 } : { items: [busy(15), busy(17), ev({ id: "x", attendees: [{ email: ME, responseStatus: "declined" }, { email: "b@firstday.com" }], organizer: { email: "b@firstday.com" } })] }), { status: 200 });
  const r = await read({ env, config: { system: { timezone: "America/Chicago" } }, now: new Date("2026-12-08T20:00:00Z"), fetchImpl });
  assert.equal(r.events, 3);
  assert.equal(r.detailsHidden, 2);
  assert.equal(r.solo, 2);
  assert.equal(r.leftOut.declined, 1);
  assert.equal(r.meetings.length, 0);
});

test("the tab greys out while the calendar cannot be read", async () => {
  const { meetingsOff } = await import("../public/meetings.js");
  assert.match(meetingsOff({ events: 10, detailsHidden: 9, meetings: [] }), /free\/busy/);
  assert.match(meetingsOff({ configured: false }), /Not connected/);
  assert.equal(meetingsOff({ events: 10, detailsHidden: 0, meetings: [] }), null);
  assert.equal(meetingsOff(null), null, "not greyed before it has loaded");
});
