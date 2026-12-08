// The sprint scorecard: a retro that writes itself (Alex, 2026-12-08, idea 2: "Sprint
// scorecard ... committed vs done, added mid-sprint, carried over (and by whom), and how much
// of the work tied to a rock. Trended over sprints").
//
// A sprint is a week, Monday to Friday. It is read from that week's official readouts, which
// hold every ticket on Current Sprint:
//
//   committed   on the sprint at the week's first readout, and not already done (a ticket
//               done when first seen is last sprint's work, waiting for the rollover)
//   added       came onto the sprint after the first readout
//   done        done at the last readout of the week (or last seen done)
//   not done    still open on the sprint at the last readout
//   dropped     left the sprint during the week without being done
//   carried     not done, and still on the sprint at next week's first readout (unknown
//               until that readout exists)
//   on a rock   has its ECOM ROCK field set
//
// Parked tickets and the Last Sprint list are left out. Plain code: readouts in, a card out.

import { shiftDateKey, weekdayOfKey } from "../lib/time.js";
import { parkedMarkers, parkedReason } from "./parked.js";

/** The Monday of a date's week, as YYYY-MM-DD. */
export function weekOf(key) {
  return shiftDateKey(key, -((weekdayOfKey(key) + 6) % 7));
}

const LIST_MAX = 25;

function sprintTickets(tasks, config) {
  const lastList = config?.clickup?.lastSprintListId != null ? String(config.clickup.lastSprintListId) : null;
  const markers = parkedMarkers(config);
  return (tasks ?? []).filter((t) => t?.id != null && !t.archived && (lastList == null || String(t.listId) !== lastList) && !parkedReason(t, markers));
}

/**
 * @param {object} args
 * @param {string} args.week                      the Monday
 * @param {Array<{dateKey, tasks}>} args.readouts  that week's official readouts
 * @param {Array<object>|null} [args.nextFirst]    tasks at next week's first readout, if any
 * @param {object} args.config
 */
export function sprintScorecard({ week, readouts, nextFirst = null, config }) {
  const days = [...(readouts ?? [])].filter((r) => r?.dateKey).sort((a, b) => a.dateKey.localeCompare(b.dateKey));
  if (!days.length) return null;
  const roster = [...(config?.people?.team ?? []), ...(config?.people?.alex ? [config.people.alex] : [])];
  const nameOf = (u) => roster.find((p) => String(p.clickupUserId) === String(u.id))?.name ?? u.username ?? "Someone";

  const seen = new Map(); // id -> { first, doneAtFirst, last, inFinal }
  days.forEach((day, i) => {
    for (const t of sprintTickets(day.tasks, config)) {
      const id = String(t.id);
      if (!seen.has(id)) seen.set(id, { first: i, doneAtFirst: t.bucket === "done", last: t });
      else seen.get(id).last = t;
    }
  });
  const finalIds = new Set(sprintTickets(days.at(-1).tasks, config).map((t) => String(t.id)));
  const nextIds = nextFirst ? new Set(sprintTickets(nextFirst, config).map((t) => String(t.id))) : null;

  const tickets = [...seen.entries()]
    .filter(([, s]) => !s.doneAtFirst)
    .map(([id, s]) => {
      const t = s.last;
      const done = t.bucket === "done";
      const inFinal = finalIds.has(id);
      return {
        id,
        name: t.name ?? "",
        url: t.url ?? null,
        status: t.status ?? null,
        who: (t.assignees ?? []).map(nameOf),
        committed: s.first === 0,
        done,
        dropped: !inFinal && !done,
        notDone: inFinal && !done,
        carried: nextIds ? inFinal && !done && nextIds.has(id) : null,
        onRock: Boolean(t.bigSwing),
      };
    });

  const count = (fn) => tickets.filter(fn).length;
  const people = new Map();
  for (const t of tickets) {
    for (const who of t.who.length ? t.who : ["Nobody assigned"]) {
      if (!people.has(who)) people.set(who, { name: who, committed: 0, committedDone: 0, added: 0, done: 0, notDone: 0, dropped: 0 });
      const p = people.get(who);
      if (t.committed) p.committed += 1;
      if (t.committed && t.done) p.committedDone += 1;
      if (!t.committed) p.added += 1;
      if (t.done) p.done += 1;
      if (t.notDone) p.notDone += 1;
      if (t.dropped) p.dropped += 1;
    }
  }
  const brief = (t) => ({ id: t.id, name: t.name, url: t.url, status: t.status, who: t.who });

  return {
    week,
    partial: !nextFirst,
    readouts: days.length,
    from: days[0].dateKey,
    to: days.at(-1).dateKey,
    total: tickets.length,
    committed: count((t) => t.committed),
    committedDone: count((t) => t.committed && t.done),
    added: count((t) => !t.committed),
    addedDone: count((t) => !t.committed && t.done),
    done: count((t) => t.done),
    notDone: count((t) => t.notDone),
    dropped: count((t) => t.dropped),
    carried: nextFirst ? count((t) => t.carried) : null,
    onRock: count((t) => t.onRock),
    onRockDone: count((t) => t.onRock && t.done),
    people: [...people.values()].sort((a, b) => b.committed + b.added - (a.committed + a.added) || a.name.localeCompare(b.name)),
    lists: {
      notDone: tickets.filter((t) => t.notDone).slice(0, LIST_MAX).map((t) => ({ ...brief(t), carried: t.carried })),
      added: tickets.filter((t) => !t.committed).slice(0, LIST_MAX).map((t) => ({ ...brief(t), done: t.done })),
      dropped: tickets.filter((t) => t.dropped).slice(0, LIST_MAX).map(brief),
    },
  };
}

/** The week's report keys: `<prefix>/<YYYY-MM-DD>-official-...`, the latest per day. */
export function officialKeysByDay(keys, prefix) {
  const out = new Map();
  for (const k of keys) {
    const m = k.match(/\/(\d{4}-\d{2}-\d{2})-official-/);
    if (!m || !k.startsWith(`${prefix}/`)) continue;
    if (!out.has(m[1]) || k > out.get(m[1])) out.set(m[1], k);
  }
  return out;
}

export const SCORECARD_KEY = "sprints/scorecards.json";
export const SCORECARD_WEEKS = 8;

/**
 * Builds or refreshes the last eight weeks' cards. A week is final once next week's first
 * readout exists, and is then kept as it is. The current week is rebuilt each run, with
 * today's tickets from this run.
 *
 * @param {object} args.store        { backend: { get, set, keys } }
 * @param {string} args.dateKey      today
 * @param {Array<object>} args.todayTasks  this run's sprint tickets
 */
export async function updateScorecards({ store, config, dateKey, todayTasks = [], prefix = "reports" }) {
  const saved = (await store.backend.get(SCORECARD_KEY)) ?? { weeks: {} };
  const weeks = { ...(saved.weeks ?? {}) };
  const byDay = officialKeysByDay(await store.backend.keys(`${prefix}/`), prefix);
  const thisWeek = weekOf(dateKey);
  const mondays = Array.from({ length: SCORECARD_WEEKS }, (_, i) => shiftDateKey(thisWeek, -7 * (SCORECARD_WEEKS - 1 - i)));
  const tasksOf = async (day) => {
    if (day === dateKey) return todayTasks;
    const key = byDay.get(day);
    if (!key) return null;
    const r = await store.backend.get(key).catch(() => null);
    return r?.detail?.clickup?.tasks ?? null;
  };
  const daysOf = (monday) => Array.from({ length: 7 }, (_, i) => shiftDateKey(monday, i)).filter((d) => d <= dateKey && (byDay.has(d) || d === dateKey));

  for (const monday of mondays) {
    if (weeks[monday] && !weeks[monday].partial) continue;
    const readouts = [];
    for (const d of daysOf(monday)) {
      const tasks = await tasksOf(d);
      if (tasks) readouts.push({ dateKey: d, tasks });
    }
    if (!readouts.length) continue;
    const nextMonday = shiftDateKey(monday, 7);
    const nextDay = nextMonday <= dateKey ? daysOf(nextMonday)[0] : null;
    const nextFirst = nextDay ? await tasksOf(nextDay) : null;
    const card = sprintScorecard({ week: monday, readouts, nextFirst, config });
    if (card) weeks[monday] = card;
  }
  const keep = Object.fromEntries(Object.entries(weeks).filter(([k]) => k >= mondays[0]));
  await store.backend.set(SCORECARD_KEY, { updatedAt: new Date().toISOString(), weeks: keep });
  return Object.values(keep).sort((a, b) => a.week.localeCompare(b.week));
}
