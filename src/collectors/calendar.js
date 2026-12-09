// Meetings from Alex's Google Calendar, read only (Alex, 2026-12-08: "a meetings top level
// tab that will integrate with my google calendar and help me prep for meetings ... 1 to 2
// days out and i just check mark them").
//
// Read with the app's Google service account (src/lib/google.js), scope
// calendar.events.readonly: nothing here can change the calendar. Alex shares his
// calendar with the service account's email ("See all event details") and sets
// MEETINGS_CALENDAR_ID (his calendar id, his own address) as a Netlify env var; it is not
// in the repo.
//
// Attendee addresses are used in memory only: to tell Alex apart, to match teammates on
// the roster by name and to see who is from outside the company. They are never stored or
// sent to the page; the page gets names.

import { googleAccessToken, serviceAccountFrom } from "../lib/google.js";
import { httpJson } from "../lib/http.js";
import { addWorkingDays, dateKey, shiftDateKey } from "../lib/time.js";

export const CALENDAR_READONLY = "https://www.googleapis.com/auth/calendar.events.readonly";
const API = "https://www.googleapis.com/calendar/v3/calendars";

/** What to set up, in order, for the page to say when the calendar cannot be read. */
export function meetingsSetup(account) {
  return [
    "In the Google Cloud project that holds the app's service account, turn on the Google Calendar API.",
    `In Google Calendar, Settings › your calendar › Share with specific people: add ${account?.email ?? "the service account's email (the one the changelog sheet is shared with)"} with "See all event details".`,
    "In Netlify, set MEETINGS_CALENDAR_ID to your calendar's id (your own email address for your main calendar), then redeploy.",
  ];
}

/** Today and the next two working days, as date keys. */
export function meetingDays(todayKey, workingWeekdays = [1, 2, 3, 4, 5]) {
  const next = addWorkingDays(todayKey, 1, workingWeekdays);
  return { today: todayKey, next, after: addWorkingDays(next, 1, workingWeekdays) };
}

export async function readCalendar({ env = process.env, config, now = new Date(), fetchImpl, sleep, logger } = {}) {
  const account = serviceAccountFrom(env);
  const calendarId = String(env.MEETINGS_CALENDAR_ID ?? "").trim();
  if (!account || !calendarId) return { configured: false, setup: meetingsSetup(account), missing: [!account && "a Google service account", !calendarId && "MEETINGS_CALENDAR_ID"].filter(Boolean) };
  const timeZone = config?.system?.timezone ?? "America/Chicago";
  const days = meetingDays(dateKey(now, timeZone), config?.system?.schedule?.workingWeekdays);
  const token = await googleAccessToken({ account, scope: CALENDAR_READONLY, fetchImpl, sleep, logger });
  const params = new URLSearchParams({
    timeMin: new Date(Date.parse(`${days.today}T00:00:00Z`) - 86_400_000).toISOString(),
    timeMax: new Date(Date.parse(`${shiftDateKey(days.after, 1)}T12:00:00Z`)).toISOString(),
    singleEvents: "true",
    orderBy: "startTime",
    maxResults: "250",
  });
  const res = await httpJson(`${API}/${encodeURIComponent(calendarId)}/events?${params}`, {
    headers: { authorization: `Bearer ${token}` },
    label: "google.calendar",
    maxAttempts: 3,
    fetchImpl,
    sleep,
    logger,
  });
  const roster = (config?.people?.team ?? []).filter((p) => p.name);
  const keep = new Set(Object.values(days));
  const meetings = [];
  let solo = 0;
  // What was left out and why, so an empty page can say which (Alex, 2026-12-08: "it
  // showing no meeting, but i have meetings").
  const items = res.body?.items ?? [];
  const leftOut = { cancelled: 0, allDay: 0, declined: 0, blocks: 0, otherDays: 0 };
  let detailsHidden = 0;
  for (const ev of items) {
    if (ev.start?.dateTime && !keep.has(dateKey(new Date(ev.start.dateTime), timeZone))) {
      leftOut.otherDays += 1;
      continue;
    }
    // Free/busy only: Google sends the times and nothing else.
    if (!ev.summary && !(ev.attendees ?? []).length && !ev.organizer?.email) detailsHidden += 1;
    const why = whyLeftOut(ev, { calendarId });
    if (why && why !== "solo") {
      leftOut[why] += 1;
      continue;
    }
    const m = shapeMeeting(ev, { calendarId, roster, timeZone });
    if (!m) continue;
    if (m.solo) solo += 1;
    else meetings.push(m);
  }
  logger?.info?.("meetings.read", { events: items.length, meetings: meetings.length, solo, detailsHidden, ...leftOut });
  return { configured: true, days, meetings, solo, events: items.length, leftOut, detailsHidden, timeZone, readAt: now.toISOString() };
}

/** Why an event is not a meeting to prep: "cancelled", "allDay", "blocks" (focus, out of office), "declined", "solo", or null. */
export function whyLeftOut(ev, { calendarId } = {}) {
  if (!ev || ev.status === "cancelled") return "cancelled";
  if (!ev.start?.dateTime) return "allDay";
  if (["focusTime", "outOfOffice", "workingLocation"].includes(ev.eventType)) return "blocks";
  const me = lower(calendarId);
  const attendees = (ev.attendees ?? []).filter((a) => !a.resource);
  const mine = attendees.find((a) => a.self || lower(a.email) === me);
  const organizerIsMe = Boolean(ev.organizer?.self) || lower(ev.organizer?.email) === me;
  if ((mine?.responseStatus ?? (organizerIsMe ? "accepted" : "needsAction")) === "declined") return "declined";
  if (!attendees.some((a) => a !== mine && lower(a.email) !== me)) return "solo";
  return null;
}

const lower = (s) => String(s ?? "").trim().toLowerCase();
const domainOf = (email) => lower(email).split("@")[1] ?? "";
const tokens = (s) => lower(s).split(/[^a-z]+/).filter(Boolean);

/** "jane.doe@x.com" → "Jane Doe": a name for someone the invite gives no name for. */
export function nameFromEmail(email) {
  return tokens(String(email ?? "").split("@")[0]).map((w) => w[0].toUpperCase() + w.slice(1)).join(" ") || "Someone";
}

/** The roster person an attendee is, by name: the display name, or every part of the name in the address. */
export function rosterMatch(attendee, roster) {
  const shown = lower(attendee.displayName);
  const local = new Set(tokens(String(attendee.email ?? "").split("@")[0]));
  return roster.find((p) => lower(p.name) === shown || (tokens(p.name).length > 1 && tokens(p.name).every((t) => local.has(t)))) ?? null;
}

const BOILERPLATE = /zoom\.us|meet\.google|teams\.microsoft|join (with|by|zoom|the|microsoft)|meeting id|passcode|dial[- ]in|one tap mobile|-::~|invitation from google|learn more about meet|^\s*or (call|dial)|\+1 ?\d{3}/i;

/** The invite's own words: HTML, conferencing boilerplate, addresses and phone numbers taken out. */
export function agendaText(description) {
  const text = String(description ?? "")
    .replace(/<br\s*\/?>|<\/(p|div|li)>/gi, "\n")
    .replace(/<li[^>]*>/gi, "• ")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">");
  return text
    .split(/\n/)
    .map((l) => l.trim())
    .filter((l) => l && !BOILERPLATE.test(l))
    .map((l) => l.replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, "[email]").replace(/\+?\d[\d\s().-]{8,}\d/g, "[number]").replace(/https?:\/\/\S+/g, "[link]"))
    .join("\n")
    .trim();
}

/** Docs linked from the invite: attachments, then Google Docs, Sheets and Slides in the text. */
function docLinks(ev) {
  const out = (ev.attachments ?? []).filter((a) => a.fileUrl).map((a) => ({ title: a.title || "Attachment", url: a.fileUrl }));
  for (const m of String(ev.description ?? "").matchAll(/https:\/\/docs\.google\.com\/(document|spreadsheets|presentation)\/d\/[\w-]+[^\s"'<>]*/g)) {
    if (!out.some((x) => x.url === m[0])) out.push({ title: { document: "Google Doc", spreadsheets: "Google Sheet", presentation: "Google Slides" }[m[1]], url: m[0] });
  }
  return out.slice(0, 5);
}

/**
 * One event as the page shows it, or null when it is not a meeting to prep (cancelled,
 * all day, declined, focus time, out of office). { solo: true } for a block with nobody else.
 */
export function shapeMeeting(ev, { calendarId, roster = [], timeZone = "America/Chicago" } = {}) {
  if (!ev || ev.status === "cancelled" || !ev.start?.dateTime) return null;
  if (["focusTime", "outOfOffice", "workingLocation"].includes(ev.eventType)) return null;
  const me = lower(calendarId);
  const attendees = (ev.attendees ?? []).filter((a) => !a.resource);
  const mine = attendees.find((a) => a.self || lower(a.email) === me);
  const organizerIsMe = Boolean(ev.organizer?.self) || lower(ev.organizer?.email) === me;
  const myResponse = mine?.responseStatus ?? (organizerIsMe ? "accepted" : "needsAction");
  if (myResponse === "declined") return null;
  const dayKey = dateKey(new Date(ev.start.dateTime), timeZone);
  const others = attendees.filter((a) => a !== mine && lower(a.email) !== me);
  if (!others.length) return { solo: true, dayKey };
  const myDomain = domainOf(calendarId);
  const people = others.map((a) => {
    const person = rosterMatch(a, roster);
    return { name: person?.name ?? a.displayName ?? nameFromEmail(a.email), teamId: person?.clickupUserId ?? null, response: a.responseStatus ?? null, outside: Boolean(myDomain) && domainOf(a.email) !== myDomain };
  });
  const organizer = organizerIsMe ? "you" : (people.find((p) => p.name && lower(ev.organizer?.displayName) === lower(p.name))?.name ?? ev.organizer?.displayName ?? nameFromEmail(ev.organizer?.email));
  const agenda = agendaText(ev.description);
  const where = `${ev.location ?? ""} ${ev.description ?? ""}`;
  return {
    id: ev.id,
    dayKey,
    start: ev.start.dateTime,
    end: ev.end?.dateTime ?? null,
    title: ev.summary || "(no title)",
    organizerIsMe,
    organizer,
    myResponse,
    people: people.slice(0, 15),
    peopleCount: people.length,
    outside: people.filter((p) => p.outside).length,
    hasAgenda: agenda.length >= 20,
    agenda: agenda.slice(0, 600),
    links: docLinks(ev),
    video: Boolean(ev.hangoutLink || ev.conferenceData || /zoom\.us|meet\.google|teams\.microsoft/i.test(where)),
    recurring: Boolean(ev.recurringEventId),
    htmlLink: ev.htmlLink ?? null,
  };
}
