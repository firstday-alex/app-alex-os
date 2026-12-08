// Stuck tickets: the Stuck tickets tab in Your queue (was No movement; Alex, 2026-12-08).
//
// Two checks find a stuck ticket: clickup.stale_in_status (sat in one status past that
// status's limit) and clickup.stalled (in flight, nothing has touched it for days). The same
// ticket is often caught by both, so the tab shows one card per ticket, carrying both flags,
// led by its numbers and ranked worst first:
//
//   1. days in its current status, most first
//   2. days nothing has touched it
//   3. days since it came into the sprint (first seen on Current Sprint, in To Do)
//
// Plain code, shared with the tests. Nothing here reads the DOM.

export const STUCK_RULES = new Set(["clickup.stale_in_status", "clickup.stalled"]);

const taskIdOf = (flag) => String(flag.subject?.id ?? String(flag.id ?? "").slice(String(flag.id ?? "").indexOf(":") + 1)).split(":")[0];

/**
 * One entry per ticket, worst first.
 * @param flags the stuck flags in view
 * @param tasks Map of task id -> task from the report (statusAge, idleDays, dateCreated, ...)
 * @param now ms
 * @returns [{ taskId, task, flags, primary, daysInStatus, exact, daysInSprint, sprintBound, idleDays, limit, pastLimit }]
 */
export function stuckTickets(flags, tasks = new Map(), now = Date.now()) {
  const byTask = new Map();
  for (const f of flags) {
    if (!STUCK_RULES.has(f.rule)) continue;
    const id = taskIdOf(f);
    if (!byTask.has(id)) byTask.set(id, []);
    byTask.get(id).push(f);
  }
  const out = [];
  for (const [taskId, list] of byTask) {
    const task = tasks.get(taskId) ?? null;
    const stale = list.find((f) => f.rule === "clickup.stale_in_status") ?? null;
    const stalled = list.find((f) => f.rule === "clickup.stalled") ?? null;
    const daysInStatus = task?.statusAge?.days ?? null;
    const idleDays = task?.idleDays ?? stalled?.values?.idleDays ?? null;
    // Days since it was added to Current Sprint and went into To Do (Alex, 2026-12-08), not
    // since it was created: a ticket can sit in the backlog for months before a sprint.
    const daysInSprint = task?.sprintAge?.days ?? null;
    const limit = task?.stale?.threshold ?? task?.staleThresholdDays ?? null;
    out.push({
      taskId,
      task,
      flags: [stale, stalled].filter(Boolean),
      // The card's actions act on both; the stale one leads, since it is the stronger case.
      primary: stale ?? stalled,
      name: task?.name ?? list[0].subject?.label ?? "",
      url: task?.url ?? list[0].subject?.url ?? list[0].url ?? null,
      status: task?.status ?? stalled?.values?.status ?? null,
      assignees: (task?.assignees ?? []).map((u) => u.username).filter(Boolean),
      daysInStatus,
      exact: task?.statusAge ? Boolean(task.statusAge.exact) : true,
      daysInSprint,
      sprintBound: Boolean(task?.sprintAge?.bound),
      idleDays,
      limit,
      pastLimit: Boolean(stale),
      untouched: Boolean(stalled),
    });
  }
  const n = (v) => (typeof v === "number" ? v : -1);
  return out.sort(
    (a, b) =>
      n(b.daysInStatus) - n(a.daysInStatus) ||
      n(b.idleDays) - n(a.idleDays) ||
      n(b.daysInSprint) - n(a.daysInSprint) ||
      a.name.localeCompare(b.name),
  );
}

/** How many tickets a list of flags is about, counting a ticket caught by both checks once. */
export function stuckCount(flags) {
  return new Set(flags.filter((f) => STUCK_RULES.has(f.rule)).map(taskIdOf)).size;
}
