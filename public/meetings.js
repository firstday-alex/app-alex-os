// Meetings tab (Alex, 2026-12-08): the prep each meeting in the next two working days
// needs, and the words to send. Plain code, shared with the tests; app.js draws the page.
// Nothing here sends anything: Alex copies the text and sends it himself.

const first = (name) => String(name ?? "").split(/\s+/)[0];

/**
 * Why the calendar is not usable, or null when it is (Alex, 2026-12-08: the Workspace only
 * shares free/busy outside the company, "just put it in gray in topnav since its not working").
 */
export function meetingsOff(data) {
  if (!data) return null;
  if (data.configured === false) return "Not connected to your calendar yet.";
  if (data.error) return data.error;
  if (data.detailsHidden && data.detailsHidden * 2 >= (data.events ?? 0)) return "Google shares only free/busy times with the app, so meetings cannot be read.";
  return null;
}

/** Meetings in the next two working days with no mark yet: the tab's badge. */
export function toPrep(data, marks = {}) {
  if (!data?.meetings || !data.days) return [];
  return data.meetings.filter((m) => (m.dayKey === data.days.next || m.dayKey === data.days.after) && !marks[m.id]);
}

/**
 * What a meeting needs before it starts, each with the thing to do.
 * @param m       a meeting from /meetings
 * @param ctx     { talkingPoints: (teamId) => string[] } for teammates on the roster
 * @returns [{ tone: "bad"|"warn"|"", text, copy?: "agenda"|"ask" }]
 */
export function prepHints(m, ctx = {}) {
  const out = [];
  if (!m.hasAgenda && m.organizerIsMe) out.push({ tone: "warn", text: "You set this up and the invite has no agenda. Send one so people come ready.", copy: "agenda" });
  else if (!m.hasAgenda && !m.recurring) out.push({ tone: "warn", text: `No agenda from ${m.organizer}. Ask for one, or for what they need from you.`, copy: "ask" });
  if (m.myResponse === "needsAction") out.push({ tone: "warn", text: "You have not replied to the invite." });
  else if (m.myResponse === "tentative") out.push({ tone: "", text: "You said maybe: confirm or decline." });
  if (m.outside) out.push({ tone: "", text: `${m.outside === 1 ? "1 person is" : `${m.outside} people are`} from outside the company: check what they need from you, and what you can share.` });
  const declined = (m.people ?? []).filter((p) => p.response === "declined");
  if (declined.length) out.push({ tone: declined.length * 2 >= m.peopleCount ? "bad" : "", text: `Declined: ${declined.map((p) => p.name).join(", ")}${declined.length * 2 >= m.peopleCount ? ". Half or more cannot come: move it or cancel it." : "."}` });
  const team = (m.people ?? []).filter((p) => p.teamId);
  if (m.peopleCount === 1 && team.length === 1 && ctx.talkingPoints) {
    const points = ctx.talkingPoints(team[0].teamId) ?? [];
    out.push({ tone: "", text: points.length ? `1:1 with ${first(team[0].name)}. From the data: ${points.slice(0, 3).join(" ")}` : `1:1 with ${first(team[0].name)}. Nothing to raise from the data: ask what is in their way.`, copy: "agenda" });
  }
  return out;
}

const when = (m, timeZone) => new Date(m.start).toLocaleString("en-US", { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZone });

/** An agenda to send: a 1:1's from the data, any other one an outline to fill in. */
export function agendaDraft(m, { timeZone = "America/Chicago", talkingPoints } = {}) {
  const team = (m.people ?? []).filter((p) => p.teamId);
  if (m.peopleCount === 1 && team.length === 1 && talkingPoints) {
    const points = talkingPoints(team[0].teamId) ?? [];
    return [`Agenda for our 1:1, ${when(m, timeZone)}`, ...points.slice(0, 6).map((p) => `• ${p}`), "• Anything in your way, and anything you need from me?"].join("\n");
  }
  return [`Agenda: ${m.title}, ${when(m, timeZone)}`, "Goal: ", "1. ", "2. ", "3. ", "Please read or bring: ", "Decisions we need: "].join("\n");
}

/** A note to the organizer asking for an agenda. */
export function askDraft(m, { timeZone = "America/Chicago" } = {}) {
  return `Hi ${first(m.organizer)}, ahead of "${m.title}" (${when(m, timeZone)}): is there an agenda, or anything you'd like me to read or bring?`;
}
