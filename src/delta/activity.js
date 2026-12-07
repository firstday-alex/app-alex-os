// Activity by person: what happened on the sprint's tickets, and whose it was.
//
// Two snapshots in, events out (`pairActivity`); then the events of every day in a window
// gathered by person (`activityByPerson`). Plain code, no guessing:
//
//   finished   the ticket entered a done status          -> its assignees
//   moved      any other status change                   -> its assignees
//   added      new on the sprint since the earlier one   -> its assignees
//   picked up  someone was added to the ticket           -> the people added
//   commented  the comment count grew                    -> the latest comment's author, when
//                                                           that comment falls in the period;
//                                                           else the ticket's assignees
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

    if (!was) {
      events.push({ ...base(task, dayKey), kind: "added", to: task.status ?? null, people: owners });
      continue;
    }

    if (was.status !== task.status) {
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

export const KINDS = ["finished", "moved", "added", "pickedUp", "commented"];

/**
 * Events gathered by person, most active first. Everyone on the roster appears, with zero
 * if nothing happened on their tickets, so a quiet day is visible rather than missing.
 * @param events from pairActivity, any number of days
 * @param roster [{ clickupUserId, name }]
 */
export function activityByPerson(events, { roster = [] } = {}) {
  const byId = new Map();
  const personFor = (p) => {
    if (!byId.has(p.id)) byId.set(p.id, { id: p.id, name: p.name, events: [] });
    return byId.get(p.id);
  };
  for (const r of roster) {
    if (r.clickupUserId != null) personFor({ id: String(r.clickupUserId), name: r.name });
  }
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
      added: tickets("added"),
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
    const rank = (t) => (t.events.some((e) => e.kind === "finished") ? 0 : t.events.some((e) => e.kind === "moved" || e.kind === "added") ? 1 : 2);
    const items = [...byTask.values()].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
    return { id: p.id, name: p.name, counts, tickets: byTask.size, items };
  });

  return out.sort(
    (a, b) =>
      (a.id === NOBODY.id) - (b.id === NOBODY.id) ||
      b.counts.finished - a.counts.finished ||
      b.tickets - a.tickets ||
      a.name.localeCompare(b.name),
  );
}
