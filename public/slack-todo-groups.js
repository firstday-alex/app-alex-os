// Slack to-dos on Start here, sorted by what needs doing when (Alex, 2026-12-08: "what else
// can you do to make the slack to do list management easier"). Plain code, shared with the
// tests; app.js draws it.
//
// Each item lands in the first group it fits, so it shows once:
//   overdue     due before today (a reminder: its time has passed)
//   checkin     a list row whose check-in date is today or past: time to ask its owner
//   today       due today
//   week        due in the next 7 days
//   later       due after that
//   nodate      a list row or reminder with no date
//
// A ClickUp reminder is dated by its check-in (the Ecom Check-in Date field) first, and its
// due date only when it has no check-in (Alex, 2026-12-08: "it should be checking the
// check-in custom field").
//   saved       saved messages, which carry no date
//
// Dates are YYYY-MM-DD strings in Alex's zone, as the Slack List gives them.

export const SLACK_GROUPS = [
  ["overdue", "Overdue", "Past due: do it, or move the date"],
  ["checkin", "Check in today", "Check-in date reached: ask the owner how it is going"],
  ["today", "Due today", ""],
  ["week", "This week", "In the next 7 days"],
  ["later", "Later", ""],
  ["nodate", "No date", "Give each a check-in date, or complete it"],
  ["saved", "Saved messages", "Saved for later in Slack"],
];

const DAY_MS = 86400000;
const toMs = (iso) => Date.parse(`${iso}T12:00:00Z`);
const toIso = (ms) => new Date(ms).toISOString().slice(0, 10);

/**
 * What a to-do row offers on the page. A ClickUp reminder (Alex, 2026-12-08: "enable me to
 * update the clickup tickets through quick actions") moves its check-in in one click, and
 * sets check-in, due date and who, or completes it, each written to ClickUp.
 */
export function rowActions(item) {
  if (item.source === "clickup") return ["quick", "nudge", "checkIn", "due", "assignee", "complete"];
  if (item.kind === "list") return ["quick", "nudge", "due", "checkIn", "assignee", "dismiss", "complete"];
  if (item.kind === "reminder") return ["dismiss", "done"];
  return ["dismiss", "remove"];
}

/** Who a nudge on a row goes to: its holder, unless that is Alex (a reminder of his own). */
export function nudgeWho(item, me) {
  return item.owner && item.owner !== me && !/not on the roster/.test(item.owner) ? item.owner : "";
}

export function addDays(iso, n) {
  return toIso(toMs(iso) + n * DAY_MS);
}

/** The next Monday to Friday after `iso`. */
export function nextWorkingDay(iso) {
  let d = addDays(iso, 1);
  while ([0, 6].includes(new Date(toMs(d)).getUTCDay())) d = addDays(d, 1);
  return d;
}

/** The coming Monday; on a Monday, the one a week on. */
export function nextMonday(iso) {
  const dow = new Date(toMs(iso)).getUTCDay();
  return addDays(iso, ((8 - dow) % 7) || 7);
}

/** Whole days between two YYYY-MM-DD dates, b minus a. */
export function daysBetween(a, b) {
  return Math.round((toMs(b) - toMs(a)) / DAY_MS);
}

const same = (a, b) => String(a ?? "").trim().toLowerCase() === String(b ?? "").trim().toLowerCase();

/** Alex's own: anything not a list row, a list row with nobody on it, or one he holds. */
export function isMine(item, me) {
  return item.kind !== "list" || !item.owner || (Boolean(me) && same(item.owner, me));
}

/** Which group an item belongs in. `nowMs` decides whether a reminder's time has passed. */
export function groupOf(item, { today, nowMs = Date.now() }) {
  if (item.kind === "saved") return "saved";
  if (item.kind === "reminder") {
    if (!item.at) return "nodate";
    if (Date.parse(item.at) < nowMs) return "overdue";
    const day = toIso(Date.parse(item.at));
    return day === today ? "today" : daysBetween(today, day) <= 7 ? "week" : "later";
  }
  const due = item.due ?? null;
  if (item.source === "clickup") {
    if (due && due < today) return "overdue";
    if (item.checkIn && item.checkIn <= today) return "checkin";
    const day = item.checkIn ?? due;
    if (!day) return "nodate";
    if (day === today) return "today";
    return daysBetween(today, day) <= 7 ? "week" : "later";
  }
  if (due && due < today) return "overdue";
  if (item.checkIn && item.checkIn <= today) return "checkin";
  if (!due) return "nodate";
  if (due === today) return "today";
  return daysBetween(today, due) <= 7 ? "week" : "later";
}

/**
 * Items in their groups, in SLACK_GROUPS order, empty groups left out. Within a group the
 * oldest date first; undated rows oldest added first.
 * @param who "all" | "mine" | "others"
 */
export function groupSlackTodos(items, { today, nowMs = Date.now(), me = null, who = "all" } = {}) {
  const kept = (items ?? []).filter((i) => who === "all" || (who === "mine" ? isMine(i, me) : !isMine(i, me)));
  const when = (i) => (i.source === "clickup" ? i.checkIn ?? i.due : i.due ?? i.checkIn) ?? (i.at ? String(i.at).slice(0, 10) : "9999");
  return SLACK_GROUPS.map(([id, label, hint]) => ({
    id,
    label,
    hint,
    items: kept.filter((i) => groupOf(i, { today, nowMs }) === id).sort((a, b) => String(when(a)).localeCompare(String(when(b)))),
  })).filter((g) => g.items.length);
}

/** Counts for the Yours / With others filter. */
export function ownerCounts(items, me) {
  const all = items ?? [];
  const mine = all.filter((i) => isMine(i, me)).length;
  return { all: all.length, mine, others: all.length - mine };
}
