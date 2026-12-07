// Activity by person: what happened on the sprint's tickets, and whose it was.
//
// Two snapshots in, events out (`pairActivity`); then the events of every day in a window
// gathered by person (`activityByPerson`). Plain code, no guessing:
//
//   finished   the ticket entered a done status          -> its assignees
//   moved      any other status change                   -> its assignees
//   picked up  someone was added to the ticket           -> the people added
//   commented  the comment count grew                    -> the latest comment's author, when
//                                                           that comment falls in the period;
//                                                           else the ticket's assignees
//
// Left out, because Alex does them (Alex, 2026-12-07): a ticket coming into the sprint or
// leaving it, and a move from one done status to another (done (this sprint) -> complete
// at rollover). None of those is the person's work.
//
// ClickUp does not say who changed a status, so a move is credited to the people on the
// ticket. A comment says who wrote it, so it is credited to them. Snapshots are compared
// day by day, so two moves on one day show as one (from where it was to where it ended).

const NOBODY = { id: "nobody", name: "Nobody assigned" };

function people(list) {
  return (list ?? []).map((u) => ({ id: String(u.id), name: u.username ?? String(u.id) }));
}

const isDone = (task) => task?.bucket === "done";

function base(task, dayKey) {
  return { taskId: String(task.id), name: task.name ?? "", url: task.url ?? null, status: task.status ?? null, dayKey };
}

/**
 * The events between two snapshots of the sprint.
 * @param before the earlier snapshot ({ items })
 * @param after the later one
 * @param dayKey the day the period belongs to, "2026-12-07"
 * @param startMs when the period began, to tell a comment made in it from an older one
 */
export function pairActivity(before, after, { dayKey, startMs = 0 } = {}) {
  const beforeById = new Map((before?.items ?? []).map((t) => [String(t.id), t]));
  const events = [];

  for (const task of after?.items ?? []) {
    const was = beforeById.get(String(task.id));
    const on = people(task.assignees);
    const owners = on.length ? on : [NOBODY];

    // New to the sprint: Alex's planning, not the person's work.
    if (!was) continue;

    // done (this sprint) -> complete is Alex's rollover, not a finish.
    if (was.status !== task.status && !(isDone(was) && isDone(task))) {
      const kind = isDone(task) && !isDone(was) ? "finished" : "moved";
      events.push({ ...base(task, dayKey), kind, from: was.status ?? null, to: task.status ?? null, people: owners });
    }

    const wasOn = new Set(people(was.assignees).map((p) => p.id));
    const added = on.filter((p) => !wasOn.has(p.id));
    if (added.length) events.push({ ...base(task, dayKey), kind: "pickedUp", people: added });

    const grew =
      typeof task.commentCount === "number" && typeof was.commentCount === "number" && task.commentCount > was.commentCount;
    if (grew) {
      const latest = task.lastComment ?? null;
      const authorKnown = latest?.userId && (latest.date ?? 0) >= startMs;
      events.push({
        ...base(task, dayKey),
        kind: "commented",
        count: task.commentCount - was.commentCount,
        text: authorKnown ? String(latest.text ?? "").slice(0, 160) : null,
        people: authorKnown ? [{ id: String(latest.userId), name: latest.user ?? String(latest.userId) }] : owners,
        byAuthor: Boolean(authorKnown),
      });
    }
  }
  return events;
}

export const KINDS = ["finished", "moved", "pickedUp", "commented"];

/**
 * Events gathered by person, most active first. Everyone on the roster appears, with zero
 * if nothing happened on their tickets, so a quiet day is visible rather than missing.
 * @param events from pairActivity, any number of days
 * @param roster [{ clickupUserId, name }]
 */
export function activityByPerson(events, { roster = [], current = null, me = null, windowLabel = "in this window" } = {}) {
  const rosterIds = new Set(roster.filter((r) => r.clickupUserId != null).map((r) => String(r.clickupUserId)));
  const meId = me == null ? null : String(me);
  const openTickets = (current?.items ?? []).filter((t) => t.bucket === "notStarted" || t.bucket === "inProgress");
  const openOf = (id) => openTickets.filter((t) => (t.assignees ?? []).some((u) => String(u.id) === id));
  const byId = new Map();
  const personFor = (p) => {
    if (!byId.has(p.id)) byId.set(p.id, { id: p.id, name: p.name, events: [] });
    return byId.get(p.id);
  };
  for (const r of roster) {
    if (r.clickupUserId != null) personFor({ id: String(r.clickupUserId), name: r.name });
  }
  // Anyone holding open sprint work is judged too, roster or not.
  for (const t of openTickets) for (const p of people(t.assignees)) personFor(p);
  for (const e of events) {
    for (const p of e.people ?? []) {
      const { people: _drop, ...rest } = e;
      personFor(p).events.push(rest);
    }
  }

  const out = [...byId.values()].map((p) => {
    const tickets = (kind) => new Set(p.events.filter((e) => e.kind === kind).map((e) => e.taskId)).size;
    const counts = {
      finished: tickets("finished"),
      moved: tickets("moved"),
      pickedUp: tickets("pickedUp"),
      commented: p.events.filter((e) => e.kind === "commented").reduce((n, e) => n + (e.count ?? 1), 0),
    };
    // One row per ticket, its events in day order, so a ticket that moved three times
    // reads as one line with its path.
    const byTask = new Map();
    for (const e of [...p.events].sort((a, b) => String(a.dayKey).localeCompare(String(b.dayKey)))) {
      if (!byTask.has(e.taskId)) byTask.set(e.taskId, { taskId: e.taskId, name: e.name, url: e.url, status: e.status, events: [] });
      const t = byTask.get(e.taskId);
      t.status = e.status ?? t.status;
      t.events.push(e);
    }
    const rank = (t) => (t.events.some((e) => e.kind === "finished") ? 0 : t.events.some((e) => e.kind === "moved") ? 1 : 2);
    const items = [...byTask.values()].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
    const person = { id: p.id, name: p.name, counts, tickets: byTask.size, items };
    const rated = rosterIds.has(p.id) || openOf(p.id).length > 0;
    person.rating = p.id === NOBODY.id || p.id === meId || !rated ? null : rate(person, openOf(p.id), windowLabel);
    return person;
  });

  return out.sort(
    (a, b) =>
      (a.rating ? 0 : 1) - (b.rating ? 0 : 1) ||
      (a.id === NOBODY.id) - (b.id === NOBODY.id) ||
      RANK[a.rating?.level] - RANK[b.rating?.level] ||
      (b.rating?.score ?? 0) - (a.rating?.score ?? 0) ||
      b.counts.finished - a.counts.finished ||
      b.tickets - a.tickets ||
      a.name.localeCompare(b.name),
  );
}

const RANK = { red: 0, orange: 1, green: 2, undefined: 3 };

/**
 * Red, orange or green, with the numbers behind it and what to do. Judged on the person's
 * own work in the window against their open sprint tickets right now:
 *
 *   red     they have open sprint tickets and nothing on them moved, finished or got a
 *           comment
 *   orange  something happened, but nothing moved or finished (comments only); or half or
 *           more of their In Progress tickets were not touched; or they have no open
 *           sprint tickets at all
 *   green   a ticket moved or finished, and most of their In Progress work was touched
 *
 * `score` orders people within a colour: more untouched open work is more concerning.
 */
export function rate(person, open, windowLabel = "in this window") {
  const touched = new Set(person.items.map((t) => t.taskId));
  const untouched = open.filter((t) => !touched.has(String(t.id)));
  const inProgress = open.filter((t) => t.bucket === "inProgress");
  const idleInProgress = inProgress.filter((t) => !touched.has(String(t.id)));
  const progressed = person.counts.finished + person.counts.moved;
  const any = progressed + person.counts.commented + person.counts.pickedUp;
  // The ticket to ask about: the In Progress one quiet longest, else any open one.
  const oldest = [...(idleInProgress.length ? idleInProgress : untouched)].sort((a, b) => (a.dateUpdated ?? 0) - (b.dateUpdated ?? 0))[0] ?? null;
  const ask = oldest ? { taskId: String(oldest.id), name: oldest.name ?? "", url: oldest.url ?? null, status: oldest.status ?? null, dateUpdated: oldest.dateUpdated ?? null } : null;
  const score = idleInProgress.length * 2 + untouched.length;
  const first = String(person.name).split(/\s+/)[0];
  const tickets = (n) => `${n} open sprint ticket${n === 1 ? "" : "s"}`;

  if (!open.length) {
    return {
      level: "orange",
      score: 0,
      reason: `No open sprint tickets${progressed ? `, after ${progressed} moved or finished` : ""}.`,
      fix: `Check ${first} has the next piece of work in the sprint.`,
      ask: null,
    };
  }
  if (!any) {
    return {
      level: "red",
      score: score + 100,
      reason: `${tickets(open.length)}${inProgress.length ? `, ${inProgress.length} in progress` : ""}; none moved, finished or got a comment ${windowLabel}.`,
      fix: ask ? `Ask ${first} where "${ask.name}" stands.` : `Ask ${first} for an update.`,
      ask,
    };
  }
  if (!progressed || (inProgress.length && idleInProgress.length * 2 >= inProgress.length)) {
    const why = !progressed
      ? `comments only, no ticket moved or finished ${windowLabel}`
      : `${idleInProgress.length} of ${inProgress.length} in progress not touched ${windowLabel}`;
    return {
      level: "orange",
      score,
      reason: `${tickets(open.length)}; ${why}.`,
      fix: ask ? `Ask ${first} about "${ask.name}" (${ask.status ?? "open"}).` : `Ask ${first} what is next to move.`,
      ask,
    };
  }
  return {
    level: "green",
    score,
    reason: `${progressed} moved or finished${idleInProgress.length ? `; ${idleInProgress.length} of ${inProgress.length} in progress not touched` : ""}.`,
    fix: null,
    ask: null,
  };
}
