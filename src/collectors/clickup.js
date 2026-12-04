// Layer 2 collector. ClickUp sprint tickets.
//
// Deterministic. One endpoint does the core job:
//   GET /api/v2/list/{list_id}/task
// Custom fields ride along in the same call, so ROCK and TACTIC cost
// no extra request. Comments do NOT ride along: they are fetched only for tasks whose
// date_updated moved since the baseline, because a comment bumps date_updated.
//
// Auth: personal API token in the Authorization header with NO Bearer prefix.

import { httpJson, paginate } from "../lib/http.js";

const FIELD_MAP_CACHE_KEY = "clickup/field-map";
// One hour, not one day. The map holds the dropdown LABELS, and a label changes the
// moment somebody renames an option in ClickUp — which the cache cannot detect without
// fetching, so the only lever is how long a stale name can survive. One request an hour
// is nothing against a readout that names a project by a title nobody uses any more.
const FIELD_MAP_TTL_SECONDS = 60 * 60;

function authHeaders(token) {
  // ClickUp personal tokens go on Authorization with no scheme prefix.
  return { authorization: token };
}

/* --------------------------- custom field resolution --------------------------- */

/**
 * Resolves the ids of the TACTIC and ROCK fields, and builds the
 * dropdown option id -> label map.
 *
 * Dropdowns return the selected option as an id, not a label. Labels get renamed and ids
 * do not, so everything downstream keys on the id and carries the label only for display.
 */
/** The custom fields this system reads. Order matters only for readability. */
// The Project Owner field (taskOwner) is no longer read. Alex, 2026-11-17: the rocks each
// person owns are the source of truth for ownership; on a ticket, the assignees are who
// it belongs to, for follow-ups and kudos alike.
export const WANTED_FIELDS = ["leadershipPriority", "bigSwing"];

export function buildFieldMap(fields, clickupConfig) {
  const wanted = clickupConfig.customFields ?? {};
  const result = { leadershipPriority: null, bigSwing: null, options: {}, all: [] };

  const normalize = (s) => String(s ?? "").trim().toLowerCase();

  for (const field of fields ?? []) {
    result.all.push({ id: field.id, name: field.name, type: field.type });

    for (const key of WANTED_FIELDS) {
      const spec = wanted[key];
      if (!spec || result[key]) continue;
      const byId = spec.id && spec.id === field.id;
      const byName = (spec.matchName ?? []).some((n) => normalize(n) === normalize(field.name));
      if (!byId && !byName) continue;

      result[key] = { id: field.id, name: field.name, type: field.type };

      // A dropdown value comes back as EITHER the option's uuid OR its orderindex,
      // depending on the field and how it was written. A real task in this workspace
      // returns `value: 0`. Index both forms so either resolves, and always resolve to
      // the uuid, which is the only part that survives a rename or a reorder.
      const table = {};
      for (const opt of field.type_config?.options ?? []) {
        const canonicalId = String(opt.id ?? opt.orderindex);
        const entry = {
          id: canonicalId,
          label: opt.name ?? opt.label ?? String(opt.value ?? ""),
          orderindex: opt.orderindex,
        };
        table[canonicalId] = entry;
        if (opt.orderindex != null) table[String(opt.orderindex)] = entry;
      }
      result.options[field.id] = table;
    }
  }
  return result;
}

/** Resolves a raw dropdown value, in whichever form ClickUp sent it, to {optionId,label}. */
export function resolveDropdown(rawValue, optionTable) {
  if (rawValue == null || rawValue === "") return null;
  const key = String(rawValue.id ?? rawValue);
  const hit = optionTable?.[key];
  // Carry the canonical uuid, never the orderindex, so the link is stable.
  return hit ? { optionId: hit.id, label: hit.label } : { optionId: key, label: null, unresolved: true };
}

export async function fetchFieldMap({ config, token, store, logger, fetchImpl, sleep, forceRefresh = false }) {
  const cu = config.clickup;
  if (!forceRefresh && store) {
    const cached = await store.getCached(FIELD_MAP_CACHE_KEY, { ttlSeconds: FIELD_MAP_TTL_SECONDS });
    // A cached map that is missing a field we want is stale in the way that matters:
    // someone just created the field in ClickUp and we would otherwise ignore it for a
    // day. Refetch instead of serving a map that cannot see it.
    // Likewise a map holding a different field id than config names: the field was
    // replaced in ClickUp (2026-12-03, ROCK and TACTIC were deleted and remade).
    const stale = (key) => {
      const spec = cu.customFields?.[key];
      return spec && (!cached?.[key] || (spec.id && cached[key].id !== spec.id));
    };
    const wantsButLacks = WANTED_FIELDS.some(stale);
    if (cached && !wantsButLacks) return cached;
    if (cached && wantsButLacks) {
      logger?.info?.("clickup.field_map_refetch", {
        reason: "a configured field is absent from the cached map, or has a different id",
        missing: WANTED_FIELDS.filter(stale),
      });
    }
  }

  const url = `${cu.apiBase}/list/${cu.sprintListId}/field`;
  const { body } = await httpJson(url, {
    headers: authHeaders(token),
    logger,
    label: "clickup.list.field",
    fetchImpl,
    timeoutMs: config.system.http.timeoutMs,
    maxAttempts: config.system.http.maxAttempts,
    backoffMsSchedule: config.system.http.backoffMsSchedule,
    sleep,
  });

  const map = buildFieldMap(body?.fields ?? [], cu);
  if (!map.leadershipPriority) {
    logger?.warn?.("clickup.field_missing", { field: "leadershipPriority", looked_for: cu.customFields?.leadershipPriority?.matchName });
  }
  if (!map.bigSwing) {
    logger?.warn?.("clickup.field_missing", { field: "bigSwing", looked_for: cu.customFields?.bigSwing?.matchName });
  }
  if (store) await store.setCached(FIELD_MAP_CACHE_KEY, map);
  return map;
}

/* ------------------------------ normalization ------------------------------ */

/** Buckets a task's custom status name into notStarted / inProgress / done. */
export function statusBucket(statusName, statusMap, logger) {
  const name = String(statusName ?? "").trim().toLowerCase();
  for (const bucket of ["done", "inProgress", "notStarted"]) {
    const names = (statusMap[bucket] ?? []).map((n) => String(n).trim().toLowerCase());
    if (names.includes(name)) return bucket;
  }
  logger?.warn?.("clickup.status_unmapped", { status: statusName, defaulted_to: "notStarted" });
  return "notStarted";
}

function customFieldValue(task, fieldId) {
  if (!fieldId) return undefined;
  const field = (task.custom_fields ?? []).find((f) => f.id === fieldId);
  return field?.value;
}

/**
 * One task, flattened to only what the delta and the checks need.
 *
 * A missing custom field is null, never an error. The spec is explicit: treat as null,
 * flag as unassigned or no priority, do not error.
 */
export function normalizeTask(task, { fieldMap, statusMap, logger }) {
  const priorityFieldId = fieldMap.leadershipPriority?.id ?? null;

  const leadershipPriority = resolveDropdown(
    customFieldValue(task, priorityFieldId),
    priorityFieldId ? fieldMap.options?.[priorityFieldId] : null,
  );

  // The Big Swing field is what the cross layer rule is actually about: "at least one,
  // and really only one, big swing tied to a leadership priority".
  const bigSwingFieldId = fieldMap.bigSwing?.id ?? null;
  const bigSwing = resolveDropdown(
    customFieldValue(task, bigSwingFieldId),
    bigSwingFieldId ? fieldMap.options?.[bigSwingFieldId] : null,
  );

  const statusName = task.status?.status ?? null;

  return {
    id: task.id,
    name: task.name ?? null,
    url: task.url ?? null,
    listId: task.list?.id ?? null,
    listName: task.list?.name ?? null,
    status: statusName,
    statusType: task.status?.type ?? null,
    bucket: statusBucket(statusName, statusMap, logger),
    assignees: (task.assignees ?? []).map((u) => ({ id: String(u.id), username: u.username ?? null })),
    leadershipPriority,
    bigSwing,
    priority: task.priority?.priority ?? null,
    // Read for parked tickets (src/delta/parked.js). Empty where the space has tags off.
    tags: (task.tags ?? []).map((t) => t.name).filter(Boolean),
    dueDate: task.due_date ? Number(task.due_date) : null,
    dateUpdated: task.date_updated ? Number(task.date_updated) : null,
    dateClosed: task.date_closed ? Number(task.date_closed) : null,
    // Set by ClickUp when a ticket enters a "done" type status, which "done (this sprint)" is.
    dateDone: task.date_done ? Number(task.date_done) : null,
    dateCreated: task.date_created ? Number(task.date_created) : null,
    archived: Boolean(task.archived),
    closed: Boolean(task.date_closed) || task.status?.type === "closed",
    commentCount: null, // filled in below only for tasks that moved
  };
}

/* -------------------------------- collection -------------------------------- */

export async function fetchTaskPages({ config, token, logger, fetchImpl, sleep, listId = null, label = "clickup.list.task" }) {
  const cu = config.clickup;
  const q = cu.taskQuery ?? {};
  const http = config.system.http;

  const result = await paginate({
    label,
    maxPages: http.maxPages,
    logger,
    fetchPage: async (page) => {
      const params = new URLSearchParams({
        page: String(page),
        include_closed: String(q.include_closed ?? true),
        subtasks: String(q.subtasks ?? false),
        include_timl: String(q.include_timl ?? true),
        order_by: "updated",
      });
      const url = `${cu.apiBase}/list/${listId ?? cu.sprintListId}/task?${params}`;
      const { body } = await httpJson(url, {
        headers: authHeaders(token),
        logger,
        label,
        fetchImpl,
        timeoutMs: http.timeoutMs,
        maxAttempts: http.maxAttempts,
        backoffMsSchedule: http.backoffMsSchedule,
        sleep,
      });
      return body ?? {};
    },
    extract: (body) => body.tasks ?? [],
    isLastPage: (body) => body.last_page === true,
  });

  return result;
}

/**
 * Where tickets that left the sprint list went (Alex, 2026-11-22: "I don't know what it's
 * referring to"). The backlog is already read, so a ticket there costs nothing; the rest are
 * looked up one by one (at most 10, and only on a day something left). Never throws.
 * @returns {Promise<Record<string, {where: string, list?: string, status?: string}>>}
 */
export async function findWhereabouts({ config, token, logger, fetchImpl, sleep, ids, backlog = null }) {
  const out = {};
  const inBacklog = new Map((backlog ?? []).map((t) => [String(t.id), t]));
  const http = config.system.http;
  for (const id of ids.slice(0, 10)) {
    const b = inBacklog.get(String(id));
    if (b) {
      out[id] = { where: "backlog", list: "Backlog", status: b.status ?? null };
      continue;
    }
    try {
      const { body } = await httpJson(`${config.clickup.apiBase}/task/${encodeURIComponent(id)}`, {
        headers: authHeaders(token),
        logger,
        label: "clickup.task.whereabouts",
        fetchImpl,
        timeoutMs: http.timeoutMs,
        maxAttempts: Math.min(http.maxAttempts ?? 2, 2),
        backoffMsSchedule: http.backoffMsSchedule,
        sleep,
      });
      out[id] = {
        where: body?.archived ? "archived" : "list",
        list: body?.list?.name ?? null,
        status: body?.status?.status ?? null,
      };
    } catch (err) {
      out[id] = { where: err?.status === 404 || err?.status === 401 ? "deleted" : "unknown" };
    }
  }
  return out;
}

/** The finished tickets on the Last Sprint list (clickup.lastSprintListId), or [] when unset or unreadable. */
export async function fetchLastSprint({ config, token, logger, fetchImpl, sleep }) {
  const listId = config.clickup?.lastSprintListId;
  if (!listId) return [];
  try {
    const { items } = await fetchTaskPages({ config, token, logger, fetchImpl, sleep, listId, label: "clickup.last_sprint.task" });
    // Finished ones only: an open ticket left there is not this sprint's work, and must not
    // raise sprint flags.
    const done = new Set((config.clickup.statusMap?.done ?? []).map((x) => String(x).toLowerCase()));
    return items.filter((t) => ["closed", "done"].includes(t.status?.type) || done.has(String(t.status?.status ?? "").toLowerCase()));
  } catch (err) {
    logger?.warn?.("clickup.last_sprint_failed", { err });
    return [];
  }
}

/** Whether a backlog ticket has Ready to Start = Ready. A dropdown value comes back as the option id or as its orderindex, so either counts. */
export function isReadyTask(task, ready) {
  const value = (task.custom_fields ?? []).find((f) => f.id === ready?.id)?.value;
  if (value == null) return false;
  return String(value) === String(ready.readyOptionId) || (ready.readyOrderindex != null && Number(value) === Number(ready.readyOrderindex));
}

/**
 * One dropdown on a raw task, read from the task's own copy of the field: { optionId,
 * label } or null when unset. The task carries the field's options, so no field map is
 * needed, which is what lets the backlog read fields the sprint list's map does not hold.
 */
export function dropdownOn(task, fieldId) {
  if (!fieldId) return null;
  const field = (task.custom_fields ?? []).find((f) => f.id === fieldId);
  if (!field || field.value == null || field.value === "") return null;
  const options = field.type_config?.options ?? [];
  const hit = options.find((o) => String(o.id) === String(field.value)) ?? options.find((o) => o.orderindex != null && Number(o.orderindex) === Number(field.value));
  return hit ? { optionId: String(hit.id), label: hit.name ?? null } : { optionId: String(field.value), label: null, unresolved: true };
}

/** A text custom field's value, trimmed, or null. */
export function textOn(task, fieldId) {
  if (!fieldId) return null;
  const f = (task.custom_fields ?? []).find((x) => x.id === fieldId);
  const v = f?.value == null ? "" : String(f.value).trim();
  return v || null;
}

/** A date field on a raw task as epoch ms, or null when unset. */
export function dateOn(task, fieldId) {
  if (!fieldId) return null;
  const value = (task.custom_fields ?? []).find((f) => f.id === fieldId)?.value;
  const ms = value == null || value === "" ? NaN : Number(value);
  return Number.isFinite(ms) ? ms : null;
}

/** A people field on a raw task: [{ id, username }], empty when unset. */
export function usersOn(task, fieldId) {
  if (!fieldId) return [];
  const value = (task.custom_fields ?? []).find((f) => f.id === fieldId)?.value;
  return (Array.isArray(value) ? value : value ? [value] : []).map((u) => ({ id: String(u.id), username: u.username ?? u.email ?? String(u.id) }));
}

/** A dropdown's options as the backlog's tasks carry them: [{ id, label }] in ClickUp's order, or null. */
export function dropdownOptions(rawTasks, fieldId) {
  if (!fieldId) return null;
  for (const task of rawTasks ?? []) {
    const field = (task.custom_fields ?? []).find((f) => f.id === fieldId);
    const options = field?.type_config?.options;
    if (Array.isArray(options) && options.length) {
      return [...options].sort((a, b) => (a.orderindex ?? 0) - (b.orderindex ?? 0)).map((o) => ({ id: String(o.id), label: o.name ?? String(o.id) }));
    }
  }
  return null;
}

/** Open backlog tickets, optionally filtered by ClickUp to Ready only. */
async function fetchBacklogPages({ config, token, logger, fetchImpl, sleep, label, filter = null }) {
  const cu = config.clickup;
  const http = config.system.http;
  return paginate({
    label,
    maxPages: Math.min(http.maxPages ?? 10, 10),
    logger,
    fetchPage: async (page) => {
      const params = new URLSearchParams({ page: String(page), include_closed: "false", subtasks: "false" });
      if (filter) params.set("custom_fields", JSON.stringify(filter));
      const url = `${cu.apiBase}/list/${cu.backlogListId}/task?${params}`;
      const { body } = await httpJson(url, {
        headers: authHeaders(token),
        logger,
        label,
        fetchImpl,
        timeoutMs: http.timeoutMs,
        maxAttempts: http.maxAttempts,
        backoffMsSchedule: http.backoffMsSchedule,
        sleep,
      });
      return body ?? {};
    },
    extract: (body) => body.tasks ?? [],
    isLastPage: (body) => body.last_page === true,
  });
}

/**
 * The planning pool for the next sprint: backlog tickets with Ready to Start = Ready.
 * Filtered by ClickUp, so the whole backlog is never pulled. Open tickets only.
 */
export async function fetchBacklogReady({ config, token, logger, fetchImpl, sleep }) {
  const cu = config.clickup;
  const ready = cu.customFields?.readyToStart;
  if (!cu.backlogListId || !ready?.id || !ready.readyOptionId) return null;

  const result = await fetchBacklogPages({
    config,
    token,
    logger,
    fetchImpl,
    sleep,
    label: "clickup.backlog.task",
    filter: [{ field_id: ready.id, operator: "=", value: ready.readyOptionId }],
  });

  // Checked again here, not trusted to the filter: if ClickUp ever ignored it, the pool
  // would silently become the whole backlog.
  const items = result.items.filter((task) => isReadyTask(task, ready));
  if (items.length !== result.items.length) {
    logger?.warn?.("clickup.backlog_filter_not_applied", { returned: result.items.length, ready: items.length });
  }
  return { ...result, items };
}

/**
 * Every open backlog ticket, for the Rocks view's planning: what is queued under each
 * rock, Ready or not. The backlog is small (48 open on 2026-10-27), so it is pulled
 * whole, a page or two. Ready is marked per ticket rather than asked of ClickUp.
 */
export async function fetchBacklogOpen({ config, token, logger, fetchImpl, sleep }) {
  if (!config.clickup.backlogListId) return null;
  return fetchBacklogPages({ config, token, logger, fetchImpl, sleep, label: "clickup.backlog.open" });
}

/**
 * Comments for tasks that moved. A comment bumps date_updated, so comparing
 * date_updated against the baseline catches new comments cheaply. Capped per run so a
 * board-wide edit cannot blow through the rate limit.
 */
export async function fetchCommentsForChanged({ config, token, tasks, baselineTasks, logger, fetchImpl, sleep }) {
  const cu = config.clickup;
  const http = config.system.http;
  const cap = cu.rules?.commentFetchCapPerRun ?? 60;
  if (cu.rules?.fetchCommentsOnlyWhenUpdated === false) return { comments: {}, fetched: 0, skipped: 0 };

  const baselineById = new Map((baselineTasks ?? []).map((t) => [t.id, t]));
  const moved = tasks.filter((task) => {
    const before = baselineById.get(task.id);
    if (!before) return true; // brand new task, fetch once
    // An open ticket whose latest comment was never read, once, so the Sprint view can
    // say what was last said on it without waiting for the ticket to move.
    if (task.bucket !== "done" && before.lastComment === undefined) return true;
    return (task.dateUpdated ?? 0) > (before.dateUpdated ?? 0);
  });

  const target = moved.slice(0, cap);
  if (moved.length > cap) {
    logger?.warn?.("clickup.comment_fetch_capped", { moved: moved.length, cap });
  }

  const comments = {};
  for (const task of target) {
    try {
      const url = `${cu.apiBase}/task/${task.id}/comment`;
      const { body } = await httpJson(url, {
        headers: authHeaders(token),
        logger,
        label: "clickup.task.comment",
        fetchImpl,
        timeoutMs: http.timeoutMs,
        maxAttempts: http.maxAttempts,
        backoffMsSchedule: http.backoffMsSchedule,
        sleep,
      });
      const list = body?.comments ?? [];
      comments[task.id] = {
        count: list.length,
        ids: list.map((c) => String(c.id)),
        latest: list.length
          ? {
              id: String(list[0].id),
              user: list[0].user?.username ?? null,
              userId: list[0].user?.id == null ? null : String(list[0].user.id),
              date: list[0].date ? Number(list[0].date) : null,
              text: String(list[0].comment_text ?? "").slice(0, 280),
              // Who the comment @mentions. A question put to someone by name is the
              // clearest record of who a ticket is waiting on.
              mentions: (list[0].comment ?? [])
                .filter((part) => part?.type === "tag" && part.user?.username)
                .map((part) => ({ id: String(part.user.id), username: part.user.username })),
            }
          : null,
      };
    } catch (err) {
      // One task's comments failing must not sink the whole collector.
      logger?.warn?.("clickup.comment_fetch_failed", { taskId: task.id, err });
      comments[task.id] = { count: null, ids: [], latest: null, error: true };
    }
  }

  return { comments, fetched: target.length, skipped: tasks.length - target.length };
}

export async function fetchTeamMembers({ config, token, logger, fetchImpl, sleep }) {
  const http = config.system.http;
  try {
    const { body } = await httpJson(`${config.clickup.apiBase}/team`, {
      headers: authHeaders(token),
      logger,
      label: "clickup.team",
      fetchImpl,
      timeoutMs: http.timeoutMs,
      maxAttempts: http.maxAttempts,
      backoffMsSchedule: http.backoffMsSchedule,
      sleep,
    });
    const members = (body?.teams ?? []).flatMap((team) =>
      (team.members ?? []).map((m) => ({ id: String(m.user?.id), username: m.user?.username ?? null, email: m.user?.email ?? null })),
    );
    return members;
  } catch (err) {
    logger?.warn?.("clickup.team_fetch_failed", { err });
    return [];
  }
}

/**
 * The collector. Returns a snapshot, or throws. Callers treat a throw as "this section is
 * missing" and still render the rest of the readout.
 */
export async function collectClickUp({ config, token, store, logger, fetchImpl, sleep, baseline = null, now = new Date(), mode = "refresh" }) {
  if (!token) throw new Error("CLICKUP_TOKEN is not set");

  // The official readout always fetches the map fresh. It is one request, once a day,
  // and it is the difference between the 8 AM message naming a project correctly and
  // naming it whatever it was called yesterday.
  const fieldMap = await fetchFieldMap({
    config,
    token,
    store,
    logger,
    fetchImpl,
    sleep,
    forceRefresh: mode === "official",
  });
  const { items: sprintTasks, pages, truncated } = await fetchTaskPages({ config, token, logger, fetchImpl, sleep });
  // Last sprint's finished tickets. Alex, 2026-11-19: at rollover they move from Current
  // Sprint to the "Last Sprint" list (status complete), so Current Sprint holds only this
  // sprint. Read here and merged in, so last week's wins, the Workshop's "done last sprint"
  // and the Impact record still see them, and a ticket that moved lists is not read as
  // gone. A ticket on both lists keeps its Current Sprint copy. A failure costs only these.
  const lastSprint = await fetchLastSprint({ config, token, logger, fetchImpl, sleep });
  const inSprint = new Set(sprintTasks.map((t) => String(t.id)));
  const rawTasks = [...sprintTasks, ...lastSprint.filter((t) => !inSprint.has(String(t.id)))];

  // Ready to Start rides along on sprint tickets too, for the test launch queue on Live
  // tests ("Test is Launch Ready" can sit on either list).
  const readyFieldId = config.clickup.customFields?.readyToStart?.id ?? null;
  const categoryFieldId = config.clickup.customFields?.taskCategory?.id ?? null;
  const requestorFieldId = config.clickup.customFields?.requestor?.id ?? null;
  const tasks = rawTasks.map((task) => ({
    ...normalizeTask(task, { fieldMap, statusMap: config.clickup.statusMap, logger }),
    readyToStart: dropdownOn(task, readyFieldId),
    // Task Category and Requestor, for the Landing pages tab (Alex, 2026-12-03).
    taskCategory: dropdownOn(task, categoryFieldId),
    requestor: usersOn(task, requestorFieldId),
    ecomBeginDate: dateOn(task, config.clickup.customFields?.ecomBeginDate?.id),
    testTargeting: textOn(task, config.clickup.customFields?.testTargeting?.id),
  }));

  const { comments, fetched } = await fetchCommentsForChanged({
    config,
    token,
    tasks,
    baselineTasks: baseline?.items ?? null,
    logger,
    fetchImpl,
    sleep,
  });

  const baselineById = new Map((baseline?.items ?? []).map((t) => [t.id, t]));
  for (const task of tasks) {
    const fresh = comments[task.id];
    // A task we did not re-fetch has not moved, so its comments are unchanged. null means
    // read and none; undefined means never read.
    if (fresh && !fresh.error) {
      task.commentCount = fresh.count;
      task.lastComment = fresh.latest;
    } else {
      task.commentCount = baselineById.get(task.id)?.commentCount ?? null;
      task.lastComment = baselineById.get(task.id)?.lastComment;
    }
  }

  // The whole open backlog, and the next sprint's pool within it. A failure here costs
  // the planning panels, never the readout.
  let backlog = null;
  let backlogOptions = null;
  let backlogReady = null;
  let backlogReadyError = null;
  if (config.clickup.preSprint?.enabled) {
    try {
      const pulled = await fetchBacklogOpen({ config, token, logger, fetchImpl, sleep });
      const ready = config.clickup.customFields?.readyToStart;
      const categoryId = config.clickup.customFields?.taskCategory?.id ?? null;
      // Ready to Start and Task Category ride along for the backlog clean-up (Alex,
      // 2026-12-03: every backlog ticket should carry ECOM ROCK, an assignee, Ready to
      // Start and Task Category).
      backlog = pulled
        ? pulled.items.map((task) => ({
            ...normalizeTask(task, { fieldMap, statusMap: config.clickup.statusMap, logger }),
            ready: isReadyTask(task, ready),
            readyToStart: dropdownOn(task, ready?.id),
            taskCategory: dropdownOn(task, categoryId),
            requestor: usersOn(task, config.clickup.customFields?.requestor?.id),
            ecomBeginDate: dateOn(task, config.clickup.customFields?.ecomBeginDate?.id),
            testTargeting: textOn(task, config.clickup.customFields?.testTargeting?.id),
          }))
        : null;
      backlogOptions = pulled
        ? {
            readyToStart: dropdownOptions(pulled.items, ready?.id),
            taskCategory: dropdownOptions(pulled.items, categoryId),
            rock: dropdownOptions(pulled.items, fieldMap.bigSwing?.id),
            tactic: dropdownOptions(pulled.items, fieldMap.leadershipPriority?.id),
          }
        : null;
      backlogReady = backlog && ready?.id && ready.readyOptionId ? backlog.filter((t) => t.ready) : null;
    } catch (err) {
      backlogReadyError = err.message;
      logger?.warn?.("clickup.backlog_failed", { err });
    }
  }

  // Tickets on yesterday's list that are not on today's: find where each went.
  const nowIds = new Set(tasks.map((t) => String(t.id)));
  const goneIds = (baseline?.items ?? []).map((t) => String(t.id)).filter((id) => !nowIds.has(id));
  const whereabouts = goneIds.length ? await findWhereabouts({ config, token, logger, fetchImpl, sleep, ids: goneIds, backlog }) : {};

  const members = (config.people?.team ?? []).some((p) => p.clickupUserId != null)
    ? config.people.team.map((p) => ({ id: String(p.clickupUserId), username: p.name, fromConfig: true }))
    : await fetchTeamMembers({ config, token, logger, fetchImpl, sleep });

  return {
    source: "clickup",
    takenAt: now.toISOString(),
    listId: config.clickup.sprintListId,
    fieldMap: { leadershipPriority: fieldMap.leadershipPriority, bigSwing: fieldMap.bigSwing, options: fieldMap.options },
    items: tasks,
    comments,
    members,
    backlog,
    backlogOptions,
    backlogReady,
    backlogReadyError,
    whereabouts,
    meta: { pages, truncated, commentsFetched: fetched, taskCount: tasks.length },
  };
}
