// "Create ClickUp ticket", a Slack message shortcut (⋯ on any message). Alex, 2026-11-19:
// "take a thread with all attachments in the original message and in the thread, put it
// into my ClickUp project for Site Backlog and fill out all applicable fields."
//
// What it does, in order:
//   1. Reads the whole thread the message belongs to (conversations.replies), as Alex
//      (SLACK_USER_TOKEN, so any channel or DM Alex can see), else as the bot.
//   2. Downloads every file posted in the thread (the original message and the replies).
//   3. One Claude call (skills/ticket-from-thread/SKILL.md) drafts the name, description
//      and fields, given the list's live custom fields and options. Images go to Claude too.
//   4. Code checks every field against the live definitions: an option, person or tag that
//      does not exist is dropped, a URL that is not in the thread is dropped. Ready to
//      Start? is always New Request.
//   5. Creates the task in Site Backlog (status backlog), sets each field, uploads every
//      file as an attachment, and puts the images in the description.
//   6. Tells Alex, only Alex (ephemeral), with the link and what was filled.
//
// It only ever creates a new task. It never edits or moves an existing one. The same
// thread twice gives the link to the ticket already made, not a second ticket. Nothing
// posts to the thread. No Slack id is stored: the dedupe key is a hash.
// One exception, for 🐛 and 🆕 (Alex, 2026-12-15: "when a comment is on an existing thread
// that was already created a ticket for that comment should just get logged as a comment in
// the existing ticket"): a reaction in a thread that already has a ticket adds the message
// to that ticket as a comment, with its files, and makes no new ticket (commentOnThreadTicket).

import crypto from "node:crypto";
import { betaJSONSchemaOutputFormat } from "@anthropic-ai/sdk/helpers/beta/json-schema";
import { httpJson } from "../lib/http.js";
import { slackGet, slackToText } from "../collectors/standup.js";
import { ask, readSkill } from "../agents/anthropic.js";
import { PageCodesStore } from "../store/page-codes.js";

export const TICKET_CALLBACK = "clickup_ticket";

const MAX_FILES = 20;
const MAX_FILE_BYTES = 25 * 1024 * 1024;
const MAX_TOTAL_BYTES = 80 * 1024 * 1024;
const MAX_IMAGES_TO_CLAUDE = 6;
const MAX_IMAGE_TO_CLAUDE_BYTES = 4 * 1024 * 1024;
const CLAUDE_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const NEW_REQUEST = "new request";

/** The field names the draft may fill, as the list names them. Ready to Start? is code's. */
const DROPDOWNS = { typeOfRequest: "Type of Request", taskCategory: "Task Category", rock: "ECOM ROCK", tactic: "ECOM TACTIC", experimentType: "Experiment Type" };
const TEXTS = { experimentHypothesis: "Experiment Hypothesis", testingRequirements: "Testing Requirements", deploymentNotes: "Deployment Notes", testTargeting: "🧪 Test Targeting" };
const PRIORITY = { urgent: 1, high: 2, normal: 3, low: 4 };

const nullable = (type) => ({ anyOf: [{ type }, { type: "null" }] });
export const SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["name", "description", "fields", "openQuestions"],
  properties: {
    name: { type: "string" },
    description: { type: "string" },
    openQuestions: { type: "array", items: { type: "string" } },
    fields: {
      type: "object",
      additionalProperties: false,
      required: [...Object.keys(DROPDOWNS), ...Object.keys(TEXTS), "designReferenceUrl", "requestor", "collaborators", "priority", "tags", "dueDate"],
      properties: {
        ...Object.fromEntries(Object.keys(DROPDOWNS).map((k) => [k, nullable("string")])),
        ...Object.fromEntries(Object.keys(TEXTS).map((k) => [k, nullable("string")])),
        designReferenceUrl: nullable("string"),
        requestor: nullable("string"),
        collaborators: { type: "array", items: { type: "string" } },
        priority: nullable("string"),
        tags: { type: "array", items: { type: "string" } },
        dueDate: nullable("string"),
      },
    },
  },
};

export class TicketError extends Error {}

const norm = (s) => String(s ?? "").trim().toLowerCase().replace(/\s+/g, " ");
const strip = (s) => norm(s).replace(/[^\p{L}\p{N} ]/gu, "").trim();

/** Which thread: the message's parent when it is a reply, else the message itself. */
export function threadOf(payload) {
  const m = payload?.message ?? {};
  const channel = payload?.channel?.id ?? null;
  const ts = m.thread_ts ?? m.ts ?? null;
  return channel && ts ? { channel, ts } : null;
}

/**
 * The thread a pasted Slack message link points at: /archives/<channel>/p<ts>, with
 * ?thread_ts= when the link is to a reply. The link Slack hands a slash command may be
 * wrapped as <url> or <url|label>. Returns { channel, ts, link } or null.
 */
export function threadFromLink(text) {
  const raw = String(text ?? "").trim().replace(/^<|>$/g, "").split("|")[0];
  const m = raw.match(/^https:\/\/([a-z0-9-]+(?:\.enterprise)?)\.slack\.com\/archives\/([A-Z0-9]+)\/p(\d{10})(\d{6})(?:\?(.*))?$/i);
  if (!m) return null;
  const [, domain, channel, sec, micro, query] = m;
  const threadTs = new URLSearchParams(query ?? "").get("thread_ts");
  const ts = threadTs && /^\d{10}\.\d{6}$/.test(threadTs) ? threadTs : `${sec}.${micro}`;
  return { channel, ts, link: `https://${domain}.slack.com/archives/${channel}/p${ts.replace(".", "")}` };
}

/** Hands the work to the background function; Slack wants an answer within three seconds. */
export async function handOffTicket(body, { logger, env = process.env, fetchImpl = globalThis.fetch } = {}) {
  const base = env.URL ?? env.DEPLOY_PRIME_URL ?? "http://localhost:8888";
  const res = await fetchImpl(`${base}/.netlify/functions/slack-ticket-background`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-mos-internal": env.DASHBOARD_COOKIE_SECRET ?? "" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(5000),
  });
  logger?.info?.("ticket.handed_off", { status: res.status });
  if (!res.ok) throw new Error(`the background job answered HTTP ${res.status}`);
}

/** A stable, id-free key for a thread, so the same one twice finds the ticket already made. */
export const threadKey = (channel, ts) => crypto.createHash("sha256").update(`${channel}:${ts}`).digest("hex").slice(0, 16);

/** Where the ticket made from a 🐛 on one message is recorded: once per message. */
export const bugKey = (channel, messageTs) => `clickup/from-slack-bug/${threadKey(channel, messageTs)}.json`;
/** The claim that stops a Slack retry or a second 🐛 from making a second ticket. */
export const bugClaimKey = (channel, ts) => `clickup/from-slack-bug/claimed-${threadKey(channel, ts)}.json`;

export const CHAIN_GAP_SECONDS = 120;
export const CHAIN_MAX_EACH_WAY = 10;

/**
 * Alex, 2026-12-11: a bug is often posted as a few messages in a row. The messages next to
 * the 🐛 one, by the same person, each within 2 minutes of the one before it in the chain,
 * and not already part of another bug ticket. Walks out both ways and stops at the first
 * break (someone else, a bot, a longer gap, a taken message). `list` is one place (a
 * thread's replies, or the channel's top-level messages), any order. Returns the chained
 * messages, oldest first, without the 🐛 one.
 */
export function sameAuthorChain(list, focusTs, { taken = new Set(), gapSeconds = CHAIN_GAP_SECONDS, maxEachWay = CHAIN_MAX_EACH_WAY } = {}) {
  const sorted = [...list].filter((m) => m?.ts).sort((a, b) => Number(a.ts) - Number(b.ts));
  const i = sorted.findIndex((m) => m.ts === focusTs);
  if (i < 0) return [];
  const author = sorted[i].user;
  if (!author || sorted[i].bot_id) return [];
  const fits = (m, prev) => m.user === author && !m.bot_id && !m.subtype?.startsWith?.("channel_") && !taken.has(m.ts) && Math.abs(Number(m.ts) - Number(prev.ts)) <= gapSeconds;
  const before = [];
  for (let j = i - 1, prev = sorted[i]; j >= 0 && before.length < maxEachWay && fits(sorted[j], prev); prev = sorted[j], j--) before.unshift(sorted[j]);
  const after = [];
  for (let j = i + 1, prev = sorted[i]; j < sorted.length && after.length < maxEachWay && fits(sorted[j], prev); prev = sorted[j], j++) after.push(sorted[j]);
  return [...before, ...after];
}

/** Of these messages, the ones already in a bug ticket (made or being made). */
async function takenByBugs(store, channel, tsList) {
  const taken = new Set();
  await Promise.all(
    tsList.map(async (ts) => {
      const hit = (await store.backend.get(bugKey(channel, ts)).catch(() => null)) ?? (await store.backend.get(bugClaimKey(channel, ts)).catch(() => null));
      if (hit) taken.add(ts);
    }),
  );
  return taken;
}

/** The channel's top-level messages around one, for the chain (top-level 🐛 only). */
async function channelAround({ channel, ts, tokens, config, logger, fetchImpl }) {
  const span = CHAIN_GAP_SECONDS * (CHAIN_MAX_EACH_WAY + 1);
  for (const token of tokens.filter(Boolean)) {
    try {
      const body = await slackGet("conversations.history", { channel, oldest: (Number(ts) - span).toFixed(6), latest: (Number(ts) + span).toFixed(6), inclusive: "true", limit: "100" }, { token, config, logger, fetchImpl });
      return (body.messages ?? []).filter((m) => !m.thread_ts || m.thread_ts === m.ts);
    } catch (err) {
      logger?.warn?.("ticket.channel_read_failed", { err: err.slackError ?? err.message });
    }
  }
  return [];
}

/**
 * The ticket a thread already has, or null: one made by a 🐛 or 🆕 on any of its messages
 * (or a message chained into one), or by the Create ClickUp ticket shortcut on the thread.
 * A claim alone (a ticket still being made) does not count.
 */
export async function threadTicket(store, channel, rootTs, messages, exceptTs = null) {
  const keys = [`clickup/from-slack/${threadKey(channel, rootTs)}.json`, ...messages.filter((m) => m.ts !== exceptTs).map((m) => bugKey(channel, m.ts))];
  for (const k of keys) {
    const hit = await store.backend.get(k).catch(() => null);
    if (hit?.taskId && hit?.url) return { name: hit.name, url: hit.url, taskId: hit.taskId };
  }
  return null;
}

/** The comment for a message added to a thread's ticket: who, when, what, which files, the source. */
export function threadCommentText(lines, { emoji, channelName, link, files }) {
  const out = [`Added by Claude after a ${emoji} reaction in ${channelName ?? "Slack"}: more from the thread this ticket came from.`, ""];
  for (const l of lines) {
    out.push(`${l.who}, ${l.at}:`, l.text || "(no text)");
    if (l.files.length) out.push(`Files: ${l.files.join(", ")}`);
    out.push("");
  }
  const notCopied = files.filter((f) => !f.uploaded);
  if (files.length) out.push(`${files.length - notCopied.length} of ${files.length} file${files.length === 1 ? "" : "s"} attached to the ticket${notCopied.length ? ` (not copied: ${notCopied.map((f) => `${f.name}, ${f.skipped ?? "upload failed"}`).join("; ")})` : ""}.`);
  if (link) out.push(`Slack: ${link}`);
  return out.join("\n").trim().slice(0, 60000);
}

async function commentOnThreadTicket({ prior, channel, key, bug, reacted, messages, rootTs, link, emoji, slackToken, clickupToken, config, store, logger, fetchImpl }) {
  // The same person's messages next to it go in the same comment, as they would in a ticket.
  const near = messages.filter((m) => m.ts !== bug.messageTs && m.user === reacted.user);
  const taken = await takenByBugs(store, channel, near.map((m) => m.ts));
  const chain = rootTs === bug.messageTs ? [] : sameAuthorChain(messages, bug.messageTs, { taken });
  const mine = messages.filter((m) => m.ts === bug.messageTs || chain.some((c) => c.ts === m.ts));
  const names = await namesFor(mine, { token: slackToken, config, logger, fetchImpl });
  const lines = threadLines(mine, names, { timeZone: config.system.timezone });
  const files = await downloadFiles(mine, { token: slackToken, logger, fetchImpl });
  for (const f of files.filter((x) => x.buffer)) {
    try {
      f.uploaded = await uploadFile({ config, token: clickupToken, taskId: prior.taskId, file: f, fetchImpl });
    } catch (err) {
      f.skipped = `ClickUp refused the upload (${err.message})`;
      logger?.warn?.("ticket.upload_failed", { err: err.message });
    }
  }
  const post = cu(config, clickupToken, logger, fetchImpl);
  const channelName = config.clickup?.bugFromReaction?.channelName ?? null;
  await post(`/task/${prior.taskId}/comment`, { method: "POST", label: "clickup.task.comment_from_slack", body: { comment_text: threadCommentText(lines, { emoji, channelName, link, files }), notify_all: false } });

  const at = new Date().toISOString();
  const record = { at, ...prior, threadTs: rootTs, commented: true, covered: [bug.messageTs, ...chain.map((c) => c.ts)] };
  await store.backend.set(key, record).catch(() => {});
  for (const c of chain) await store.backend.set(bugKey(channel, c.ts), { ...record, chainedTo: bug.messageTs, repliedAt: at }).catch(() => {});
  await store.backend
    .set(`clickup/writes/${at}-comment.json`, { at, actor: bug.kind === "feature" ? "slack-feature-reaction" : "slack-bug-reaction", action: "comment on task", taskId: prior.taskId, url: prior.url, messages: record.covered.length, files: files.map((f) => ({ name: f.name, copied: Boolean(f.uploaded), skipped: f.skipped })) })
    .catch((err) => logger?.warn?.("ticket.audit_failed", { err }));
  logger?.info?.("ticket.commented_from_slack", { messages: record.covered.length, files: files.filter((f) => f.uploaded).length });
  return { text: `Added to <${prior.url}|${prior.name}> as a comment (the thread already had this ticket).`, task: record, key, commented: true, chained: chain.length };
}

// ─── Slack ──────────────────────────────────────────────────────────────────────────

/**
 * The thread's messages, oldest first. Tries each token in turn: Alex's user token can read
 * anything Alex can; the bot only channels it is in.
 */
export async function readThread({ channel, ts, tokens, config, logger, fetchImpl }) {
  let lastErr = null;
  for (const token of tokens.filter(Boolean)) {
    try {
      const messages = [];
      let cursor;
      do {
        const body = await slackGet("conversations.replies", { channel, ts, limit: "200", ...(cursor ? { cursor } : {}) }, { token, config, logger, fetchImpl });
        messages.push(...(body.messages ?? []));
        cursor = body.response_metadata?.next_cursor || null;
      } while (cursor && messages.length < 1000);
      return { messages, token };
    } catch (err) {
      lastErr = err;
      logger?.warn?.("ticket.thread_read_failed", { err: err.slackError ?? err.message });
    }
  }
  throw new TicketError(`I could not read that thread: ${lastErr?.message ?? "no Slack token is set"}. Ecom OS reads threads with SLACK_USER_TOKEN, which needs the user scopes channels:history, groups:history, im:history and mpim:history.`);
}

/** Names for every author and mention, from users.info; an id never leaves this function. */
async function namesFor(messages, { token, config, logger, fetchImpl }) {
  const ids = new Set();
  for (const m of messages) {
    if (m.user) ids.add(m.user);
    for (const x of String(m.text ?? "").matchAll(/<@([A-Z0-9]+)>/g)) ids.add(x[1]);
  }
  const names = new Map();
  for (const m of messages) {
    const p = m.user_profile;
    if (m.user && p) names.set(m.user, p.real_name || p.display_name || p.name);
  }
  await Promise.all(
    [...ids].filter((id) => !names.has(id)).slice(0, 30).map(async (id) => {
      try {
        const body = await slackGet("users.info", { user: id }, { token, config, logger, fetchImpl });
        const n = body.user?.real_name || body.user?.profile?.real_name || body.user?.profile?.display_name || body.user?.name;
        if (n) names.set(id, n);
      } catch {
        // users:read missing: the name stays "someone"
      }
    }),
  );
  return names;
}

/** The thread as plain lines for Claude and the description: who, when, what, which files. */
export function threadLines(messages, names, { timeZone }) {
  const fmt = new Intl.DateTimeFormat("en-US", { timeZone, month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  return messages.map((m, i) => {
    const text = slackToText(String(m.text ?? "").replace(/<@([A-Z0-9]+)>/g, (w, id) => (names.has(id) ? `@${names.get(id)}` : "@someone"))).trim();
    const who = (m.user && names.get(m.user)) || m.username || m.bot_profile?.name || "Someone";
    const files = (m.files ?? []).filter((f) => f.mode !== "tombstone").map((f) => f.name || f.title || "file");
    return {
      n: i + 1,
      who,
      at: m.ts ? fmt.format(new Date(Number(m.ts) * 1000)) : "",
      text,
      files,
    };
  });
}

/** Every file posted in the thread, downloaded. Over the limits, a file is listed but not copied. */
export async function downloadFiles(messages, { token, logger, fetchImpl = globalThis.fetch }) {
  const out = [];
  let total = 0;
  for (const m of messages) {
    for (const f of m.files ?? []) {
      if (f.mode === "tombstone" || f.mode === "external") continue;
      const entry = { name: f.name || f.title || `file-${out.length + 1}`, mimetype: f.mimetype || "application/octet-stream", size: f.size ?? null, permalink: f.permalink ?? null, buffer: null, skipped: null };
      out.push(entry);
      const url = f.url_private_download || f.url_private;
      if (out.length > MAX_FILES) entry.skipped = `more than ${MAX_FILES} files`;
      else if (!url) entry.skipped = "Slack gave no download link";
      else if ((f.size ?? 0) > MAX_FILE_BYTES) entry.skipped = "over 25 MB";
      else if (total + (f.size ?? 0) > MAX_TOTAL_BYTES) entry.skipped = "the thread's files are over 80 MB in all";
      if (entry.skipped) continue;
      try {
        const res = await fetchImpl(url, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(60000) });
        const type = res.headers.get("content-type") ?? "";
        // Without files:read Slack answers with its sign-in page, not the file.
        if (!res.ok || (/text\/html/.test(type) && !/html/.test(entry.mimetype))) throw new Error(res.ok ? "Slack sent a sign-in page (the token needs files:read)" : `HTTP ${res.status}`);
        entry.buffer = Buffer.from(await res.arrayBuffer());
        total += entry.buffer.length;
      } catch (err) {
        entry.skipped = `could not download: ${err.message}`;
        logger?.warn?.("ticket.file_download_failed", { err: err.message });
      }
    }
  }
  return out;
}

// ─── ClickUp ────────────────────────────────────────────────────────────────────────

function cu(config, token, logger, fetchImpl) {
  const http = config.system.http ?? {};
  return (path, { method = "GET", body, label } = {}) =>
    httpJson(`${config.clickup.apiBase}${path}`, {
      method,
      headers: { authorization: token },
      body,
      logger,
      label: label ?? `clickup.${method.toLowerCase()}`,
      fetchImpl,
      timeoutMs: http.timeoutMs,
      maxAttempts: Math.min(http.maxAttempts ?? 3, 3),
      backoffMsSchedule: http.backoffMsSchedule,
    }).then((r) => r.body);
}

const SITE = "https://firstday.com";

/**
 * The page-code table (the one edited on the dashboard, else the config seed) as lines for
 * Claude, so "kde pdp" in a thread becomes the real page and not a guessed name. Alex,
 * 2026-12-12: KDE-TDK-TRMV-PDP is the three core multivitamin PDPs.
 */
export function pageCodeLines(rows) {
  const lines = [];
  for (const r of rows ?? []) {
    if (!r?.code) continue;
    if (r.layer) lines.push(`- ${r.code}: ${r.layer === "checkout" ? "checkout" : "every page (site-wide)"}`);
    else if (r.pages?.length) lines.push(`- ${r.code}: ${r.pages.map((p) => (p.includes("*") ? p : `${SITE}${p}`)).join(", ")}`);
  }
  return lines;
}

async function pageCodesFor({ store, config, logger }) {
  try {
    return pageCodeLines((await new PageCodesStore(store.backend, logger).read(config)).rows);
  } catch (err) {
    logger?.warn?.("ticket.page_codes_unread", { err: err.message });
    return [];
  }
}

/** The list's live fields, its members and its space's tags. */
export async function listContext({ listId, config, token, logger, fetchImpl }) {
  const get = cu(config, token, logger, fetchImpl);
  const [list, fields, members] = await Promise.all([
    get(`/list/${listId}`),
    get(`/list/${listId}/field`),
    get(`/list/${listId}/member`).catch(() => ({ members: [] })),
  ]);
  const tags = list?.space?.id ? await get(`/space/${list.space.id}/tag`).then((b) => b.tags ?? []).catch(() => []) : [];
  return {
    list: { id: String(list.id), name: list.name, statuses: (list.statuses ?? []).map((s) => s.status) },
    fields: fields.fields ?? [],
    members: (members.members ?? []).map((m) => ({ id: String(m.id), name: m.username ?? "" })).filter((m) => m.name),
    tags: tags.map((t) => t.name).filter(Boolean),
  };
}

const fieldByName = (fields, name) => fields.find((f) => norm(f.name) === norm(name)) ?? fields.find((f) => strip(f.name) === strip(name));
const optionOf = (field, name) => {
  if (!field || name == null) return null;
  const opts = field.type_config?.options ?? [];
  return opts.find((o) => norm(o.name) === norm(name)) ?? opts.find((o) => strip(o.name) === strip(name)) ?? null;
};

/** A person on the list by full name, or by a first name only one member has. */
export function memberByName(members, name) {
  if (!name) return null;
  const exact = members.filter((m) => norm(m.name) === norm(name));
  if (exact.length === 1) return exact[0];
  const first = norm(name).split(" ")[0];
  const byFirst = members.filter((m) => norm(m.name).split(" ")[0] === first);
  return byFirst.length === 1 && norm(name).split(" ").length === 1 ? byFirst[0] : exact[0] ?? null;
}

/**
 * The draft checked against the list. Returns what to write and what was dropped and why,
 * so nothing the model made up reaches ClickUp.
 */
export function checkDraft(draft, ctx, { threadText, today }) {
  const f = draft?.fields ?? {};
  const set = [];
  const dropped = [];
  const want = (key, label, value, ok, why) => (value == null || value === "" || (Array.isArray(value) && !value.length) ? null : ok ? true : (dropped.push(`${label} "${Array.isArray(value) ? value.join(", ") : value}": ${why}`), false));

  for (const [key, label] of Object.entries(DROPDOWNS)) {
    const field = fieldByName(ctx.fields, label);
    const opt = optionOf(field, f[key]);
    if (want(key, label, f[key], field && opt, field ? "not an option on this list" : "no such field on this list")) set.push({ id: field.id, name: field.name, value: opt.id, shown: opt.name });
  }
  const ready = fieldByName(ctx.fields, "Ready to Start?");
  const newRequest = ready?.type_config?.options?.find((o) => norm(o.name) === NEW_REQUEST);
  if (newRequest) set.push({ id: ready.id, name: ready.name, value: newRequest.id, shown: newRequest.name });

  for (const [key, label] of Object.entries(TEXTS)) {
    const field = fieldByName(ctx.fields, label);
    const text = typeof f[key] === "string" ? f[key].trim() : null;
    if (want(key, label, text, Boolean(field), "no such field on this list")) set.push({ id: field.id, name: field.name, value: text.slice(0, 5000), shown: text.length > 60 ? `${text.slice(0, 57)}…` : text });
  }

  const urlField = fieldByName(ctx.fields, "Design Reference URL");
  const url = typeof f.designReferenceUrl === "string" ? f.designReferenceUrl.trim() : null;
  if (want("designReferenceUrl", "Design Reference URL", url, urlField && /^https?:\/\/\S+$/.test(url ?? "") && threadText.includes(url.replace(/[>|].*$/, "")), urlField ? "not a link from the thread" : "no such field")) {
    set.push({ id: urlField.id, name: urlField.name, value: url, shown: url });
  }

  const requestorField = fieldByName(ctx.fields, "Requestor");
  const requestor = memberByName(ctx.members, f.requestor);
  if (want("requestor", "Requestor", f.requestor, requestorField && requestor, requestorField ? "not a member of this list in ClickUp" : "no such field")) {
    set.push({ id: requestorField.id, name: requestorField.name, value: { add: [Number(requestor.id)], rem: [] }, shown: requestor.name });
  }
  const collabField = fieldByName(ctx.fields, "Other Task Collaborators");
  const collabs = [];
  for (const n of f.collaborators ?? []) {
    const m = memberByName(ctx.members, n);
    if (m && !collabs.some((c) => c.id === m.id)) collabs.push(m);
    else if (!m) dropped.push(`Collaborator "${n}": not a member of this list in ClickUp`);
  }
  if (collabField && collabs.length) set.push({ id: collabField.id, name: collabField.name, value: { add: collabs.map((c) => Number(c.id)), rem: [] }, shown: collabs.map((c) => c.name).join(", ") });

  const tags = [];
  for (const t of f.tags ?? []) {
    const hit = ctx.tags.find((x) => norm(x) === norm(t));
    if (hit && !tags.includes(hit)) tags.push(hit);
    else if (!hit) dropped.push(`Tag "${t}": not a tag in this space (no new tags are made)`);
  }

  const priority = PRIORITY[norm(f.priority)] ?? null;
  let dueDate = null;
  if (f.dueDate) {
    const d = /^\d{4}-\d{2}-\d{2}$/.test(f.dueDate) ? new Date(`${f.dueDate}T17:00:00Z`) : null;
    if (d && !Number.isNaN(d.getTime()) && f.dueDate >= today) dueDate = d.getTime();
    else dropped.push(`Due date "${f.dueDate}": not a date from today on`);
  }

  const name = String(draft?.name ?? "").replace(/\s+/g, " ").trim().slice(0, 200) || "Request from Slack";
  return { name, set, tags, priority, dueDate, dropped };
}

/** The attribution line, the draft, the open questions and where it came from. */
export function descriptionOf(draft, { people, date, link, files, origin = null }) {
  const lines = [`_Created by Claude from a Slack thread${people.length ? ` with ${people.join(", ")}` : ""} (${date}), ${origin ?? "at Alex's request"}._`, ""];
  lines.push(String(draft?.description ?? "").trim());
  const open = (draft?.openQuestions ?? []).map((q) => String(q).trim()).filter(Boolean);
  if (open.length && !/##\s*open questions/i.test(draft?.description ?? "")) lines.push("", "## Open questions before starting", ...open.map((q) => `- ${q}`));
  if (link) lines.push("", "## Source", `[The Slack thread](${link})`);
  if (files.length) {
    lines.push("", "## Files from the thread");
    for (const f of files) {
      if (f.uploaded?.url && /^image\//.test(f.mimetype)) lines.push(`![${f.name}](${f.uploaded.url})`);
      else if (f.uploaded?.url) lines.push(`- [${f.name}](${f.uploaded.url})`);
      else lines.push(`- ${f.name}${f.skipped ? ` (not copied: ${f.skipped}${f.permalink ? `; [open in Slack](${f.permalink})` : ""})` : ""}`);
    }
  }
  return lines.join("\n").slice(0, 60000);
}

async function uploadFile({ config, token, taskId, file, fetchImpl = globalThis.fetch }) {
  const form = new FormData();
  form.append("attachment", new Blob([file.buffer], { type: file.mimetype }), file.name);
  const res = await fetchImpl(`${config.clickup.apiBase}/task/${taskId}/attachment`, { method: "POST", headers: { authorization: token }, body: form, signal: AbortSignal.timeout(120000) });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.err ?? `HTTP ${res.status}`);
  return { url: body.url ?? null };
}

// ─── The whole thing ───────────────────────────────────────────────────────────────

/**
 * @param bug  set by the 🐛 or 🆕 reaction (src/send/bug-reaction.js): { messageTs, kind, origin, onStart }.
 *             Then `ts` may be a reply; the ticket is about that one message (once per message,
 *             not per thread), Type of Request is Bug (kind "bug") or New Feature Request
 *             (kind "feature") and the Requestor is its author.
 * @returns {{ text: string }} what to tell Alex.
 */
export async function ticketFromThread({ channel, ts, link, bug = null, config, env = process.env, store, logger, fetchImpl, now = new Date(), askImpl = ask }) {
  const clickupToken = env.CLICKUP_TOKEN;
  if (!clickupToken) throw new TicketError("CLICKUP_TOKEN is not set.");
  const listId = String(config.clickup?.ticketFromSlack?.listId ?? config.clickup?.backlogListId ?? "");
  if (!listId) throw new TicketError("No list to put it in: set clickup.backlogListId in config/clickup.json.");

  const key = bug ? bugKey(channel, bug.messageTs) : `clickup/from-slack/${threadKey(channel, ts)}.json`;
  const earlier = await store.backend.get(key).catch(() => null);
  if (earlier?.url) return { text: `This ${bug ? "message" : "thread"} is already a ticket: <${earlier.url}|${earlier.name}> (made ${earlier.at.slice(0, 10)}). Add anything new there as a comment.`, existing: earlier, key };

  const tz = config.system.timezone;
  const tokens = [env.SLACK_USER_TOKEN?.startsWith("xoxp-") ? env.SLACK_USER_TOKEN : null, env.SLACK_BOT_TOKEN];
  let { messages, token: slackToken } = await readThread({ channel, ts, tokens, config, logger, fetchImpl });
  // A reaction can be on a reply: read the whole thread it sits in.
  const reacted = bug ? messages.find((m) => m.ts === bug.messageTs) : null;
  const feature = bug?.kind === "feature";
  const emoji = feature ? "🆕" : "🐛";
  if (bug && !reacted) throw new TicketError(`Slack did not return the message the ${emoji} is on.`);
  const rootTs = reacted?.thread_ts ?? (bug ? bug.messageTs : ts);
  if (bug && rootTs !== ts) ({ messages, token: slackToken } = await readThread({ channel, ts: rootTs, tokens, config, logger, fetchImpl }));
  if (!messages.length) throw new TicketError("That thread came back empty.");
  // A thread that already has a ticket gets this message as a comment on it, not a second ticket.
  if (bug) {
    const prior = await threadTicket(store, channel, rootTs, messages, bug.messageTs);
    if (prior) return commentOnThreadTicket({ prior, channel, key, bug, reacted, messages, rootTs, link, emoji, slackToken, clickupToken, config, store, logger, fetchImpl });
  }
  // The 🐛 flow says "working on it" in the thread now that it knows which thread.
  if (bug?.onStart) await bug.onStart({ threadTs: rootTs }).catch((err) => logger?.warn?.("bug.ack_failed", { err: err.message }));

  // The same person's messages right next to the 🐛 one belong to the same report.
  let chain = [];
  if (bug) {
    const inThread = rootTs !== bug.messageTs;
    const place = inThread ? messages : await channelAround({ channel, ts: bug.messageTs, tokens, config, logger, fetchImpl });
    const near = place.filter((m) => m.ts !== bug.messageTs && m.user === reacted.user && Math.abs(Number(m.ts) - Number(bug.messageTs)) <= CHAIN_GAP_SECONDS * (CHAIN_MAX_EACH_WAY + 1));
    const taken = await takenByBugs(store, channel, near.map((m) => m.ts));
    chain = sameAuthorChain(place.some((m) => m.ts === bug.messageTs) ? place : [...place, reacted], bug.messageTs, { taken });
    if (!inThread) messages = [...messages, ...chain.filter((c) => !messages.some((m) => m.ts === c.ts))].sort((a, b) => Number(a.ts) - Number(b.ts));
  }
  const names = await namesFor(messages, { token: slackToken, config, logger, fetchImpl });
  const lines = threadLines(messages, names, { timeZone: tz });
  const focus = bug ? lines[messages.findIndex((m) => m.ts === bug.messageTs)] ?? null : null;
  const chained = chain.map((c) => lines[messages.findIndex((m) => m.ts === c.ts)]).filter(Boolean);
  const [files, ctx, codeLines] = await Promise.all([downloadFiles(messages, { token: slackToken, logger, fetchImpl }), listContext({ listId, config, token: clickupToken, logger, fetchImpl }), pageCodesFor({ store, config, logger })]);

  const threadText = lines.map((l) => l.text).join("\n");
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: tz }).format(now);
  const options = (label) => (fieldByName(ctx.fields, label)?.type_config?.options ?? []).map((o) => o.name);
  const images = files.filter((f) => f.buffer && CLAUDE_IMAGE_TYPES.has(f.mimetype) && f.buffer.length <= MAX_IMAGE_TO_CLAUDE_BYTES).slice(0, MAX_IMAGES_TO_CLAUDE);

  const result = await askImpl({
    system: readSkill("ticket-from-thread"),
    config,
    env,
    logger,
    maxTokens: 8000,
    effort: "medium",
    outputFormat: betaJSONSchemaOutputFormat(SCHEMA, "clickup_ticket"),
    messages: [
      {
        role: "user",
        content: [
          ...images.flatMap((f) => [
            { type: "text", text: `Image posted in the thread: ${f.name}` },
            { type: "image", source: { type: "base64", media_type: f.mimetype, data: f.buffer.toString("base64") } },
          ]),
          {
            type: "text",
            text: [
              `Today is ${today}. The ticket goes in ClickUp list "${ctx.list.name}".`,
              ...(focus
                ? [
                    "",
                    ...(chained.length ? [`Messages ${chained.map((l) => `[${l.n}]`).join(", ")} are ${focus.who}'s too, posted within 2 minutes of each other around [${focus.n}]: treat them as part of the same report.`] : []),
                    feature
                      ? `A 🆕 reaction marked message [${focus.n}] (by ${focus.who}) as a new feature request. The ticket is for that feature, not a bug: what should be built or changed, where on the site, who it is for and why, from message [${focus.n}] and the replies that follow it. typeOfRequest is New Feature Request, requestor is ${focus.who}; tactic and rock only if the thread ties it to one, rock otherwise Business as usual. List every missing detail needed to build it (page or URL, what it should do, designs, the goal or how success is measured, any deadline) in openQuestions.`
                      : `A 🐛 reaction marked message [${focus.n}] (by ${focus.who}) as a bug report. The ticket is for that bug: what is broken, where, on which device or browser, and the steps to see it, from message [${focus.n}] and the replies that follow it. typeOfRequest is Bug, tactic is Bug, requestor is ${focus.who}; rock is Business as usual unless the thread ties it to a rock. List every missing detail needed to recreate it (page or URL, device, browser, steps, expected vs actual) in openQuestions.`,
                  ]
                : []),
              "",
              "THE THREAD (oldest first):",
              ...lines.map((l) => `[${l.n}] ${l.who} (${l.at}): ${l.text || "(no text)"}${l.files.length ? `\n    files: ${l.files.join(", ")}` : ""}`),
              "",
              ...(codeLines.length
                ? [
                    "PAGE CODES the team uses for site pages (a code is PRODUCT-SURFACE, case and spaces don't matter: \"kde pdp\" is KDE-PDP). Codes combine: KDE-TDK-TRMV-PDP is the KDE, TDK and TRMV PDPs, the three core multivitamin product pages (kids, teens, toddler). A code not listed here is unknown: never expand it into a name.",
                    ...codeLines,
                    "",
                  ]
                : []),
              "THE FIELDS YOU MAY FILL, with the only values each accepts:",
              ...Object.entries(DROPDOWNS).map(([k, label]) => `- ${k} (${label}): ${JSON.stringify(options(label))}`),
              ...Object.entries(TEXTS).map(([k, label]) => `- ${k} (${label}): free text`),
              "- designReferenceUrl: a link copied exactly from the thread, or null",
              `- requestor, collaborators: names from this list's members: ${JSON.stringify(ctx.members.map((m) => m.name))}`,
              `- tags: only from: ${JSON.stringify(ctx.tags)}`,
              `- priority: one of ${JSON.stringify(Object.keys(PRIORITY))}, or null`,
              "- dueDate: YYYY-MM-DD only if the thread names a date, else null",
            ].join("\n"),
          },
        ],
      },
    ],
  });
  if (result.refused || !result.parsed) throw new TicketError(result.refused ? "Claude declined to draft this one." : "Claude's draft came back unreadable. Try again.");
  const draft = result.parsed;
  if (feature) {
    // Code's, not the model's: a 🆕 is a New Feature Request (option read live 2026-12-14),
    // asked for by the person who posted it. ECOM TACTIC has no feature option, so the tactic
    // stays the model's call from the thread; never Bug.
    const f0 = draft.fields ?? {};
    const optionNamed = (label, name) => optionOf(fieldByName(ctx.fields, label), name)?.name ?? null;
    draft.fields = {
      ...f0,
      typeOfRequest: optionNamed(DROPDOWNS.typeOfRequest, "New Feature Request") ?? f0.typeOfRequest ?? null,
      tactic: f0.tactic && norm(f0.tactic) !== "bug" ? f0.tactic : null,
      rock: f0.rock ?? optionNamed(DROPDOWNS.rock, "Business as usual"),
      taskCategory: f0.taskCategory ?? optionNamed(DROPDOWNS.taskCategory, "Development"),
      requestor: focus?.who !== "Someone" ? focus?.who ?? null : null,
      tags: (f0.tags ?? []).filter((t) => norm(t) !== "bug"),
    };
  } else if (bug) {
    // Code's, not the model's: a 🐛 is a Bug, asked for by the person who posted it.
    // ECOM TACTIC has a Bug option (read live 2026-12-11); the rock stays the model's call when
    // the thread ties it to one, else Business as usual. Development unless it said otherwise.
    const f0 = draft.fields ?? {};
    const optionNamed = (label, name) => optionOf(fieldByName(ctx.fields, label), name)?.name ?? null;
    draft.fields = {
      ...f0,
      typeOfRequest: "Bug",
      tactic: optionNamed(DROPDOWNS.tactic, "Bug") ?? f0.tactic ?? null,
      rock: f0.rock ?? optionNamed(DROPDOWNS.rock, "Business as usual"),
      taskCategory: f0.taskCategory ?? optionNamed(DROPDOWNS.taskCategory, "Development"),
      requestor: focus?.who !== "Someone" ? focus?.who ?? null : null,
    };
    if (ctx.tags.some((t) => norm(t) === "bug")) draft.fields.tags = [...new Set([...(draft.fields.tags ?? []), "bug"])];
  }
  const checked = checkDraft(draft, ctx, { threadText, today });

  const people = [...new Set(lines.map((l) => l.who).filter((w) => w !== "Someone"))];
  const date = lines[0]?.at?.replace(/,.*$/, "") ?? today;
  const origin = bug?.origin ?? null;
  const post = cu(config, clickupToken, logger, fetchImpl);
  const status = ctx.list.statuses.find((s) => norm(s) === "backlog") ?? ctx.list.statuses[0];
  const task = await post(`/list/${listId}/task`, {
    method: "POST",
    label: "clickup.task.create_from_slack",
    body: {
      name: checked.name,
      markdown_content: descriptionOf(draft, { people, date, link, files: [], origin }),
      ...(status ? { status } : {}),
      ...(checked.priority ? { priority: checked.priority } : {}),
      ...(checked.tags.length ? { tags: checked.tags } : {}),
      ...(checked.dueDate ? { due_date: checked.dueDate, due_date_time: false } : {}),
    },
  });

  // Each field on its own, so one refused value does not lose the rest.
  const filled = [];
  for (const s of checked.set) {
    try {
      await post(`/task/${task.id}/field/${s.id}`, { method: "POST", label: "clickup.task.set_field", body: { value: s.value } });
      filled.push(`${s.name}: ${s.shown}`);
    } catch (err) {
      checked.dropped.push(`${s.name}: ClickUp refused it (${err.message})`);
    }
  }

  for (const f of files.filter((x) => x.buffer)) {
    try {
      f.uploaded = await uploadFile({ config, token: clickupToken, taskId: task.id, file: f, fetchImpl });
    } catch (err) {
      f.skipped = `ClickUp refused the upload (${err.message})`;
      logger?.warn?.("ticket.upload_failed", { err: err.message });
    }
  }
  if (files.length) {
    await post(`/task/${task.id}`, { method: "PUT", label: "clickup.task.add_files_to_description", body: { markdown_content: descriptionOf(draft, { people, date, link, files, origin }) } }).catch((err) => logger?.warn?.("ticket.description_update_failed", { err: err.message }));
  }

  const at = new Date().toISOString();
  const record = { at, name: checked.name, url: task.url, taskId: task.id, threadTs: rootTs, ...(bug ? { covered: [bug.messageTs, ...chain.map((c) => c.ts)] } : {}) };
  await store.backend.set(key, record).catch(() => {});
  // The chained messages are in this ticket now: a 🐛 on one of them later makes no second one.
  for (const c of chain) await store.backend.set(bugKey(channel, c.ts), { ...record, chainedTo: bug.messageTs, repliedAt: at }).catch(() => {});
  await store.backend
    .set(`clickup/writes/${at}-ticket.json`, { at, actor: feature ? "slack-feature-reaction" : bug ? "slack-bug-reaction" : "slack-shortcut", action: "create task", listId, taskId: task.id, url: task.url, filled, tags: checked.tags, priority: checked.priority, dropped: checked.dropped, files: files.map((f) => ({ name: f.name, copied: Boolean(f.uploaded), skipped: f.skipped })) })
    .catch((err) => logger?.warn?.("ticket.audit_failed", { err }));
  logger?.info?.("ticket.created_from_slack", { fields: filled.length, files: files.filter((f) => f.uploaded).length, dropped: checked.dropped.length });

  const copied = files.filter((f) => f.uploaded).length;
  const empty = [...Object.values(DROPDOWNS), ...Object.values(TEXTS), "Design Reference URL", "Requestor"].filter((label) => !filled.some((x) => x.startsWith(`${fieldByName(ctx.fields, label)?.name ?? label}:`)));
  const text = [
    `Made <${task.url}|${checked.name}> in ${ctx.list.name} (status ${status ?? "default"}).`,
    filled.length ? `*Filled:* ${filled.join(" · ")}` : null,
    checked.tags.length ? `*Tags:* ${checked.tags.join(", ")}` : null,
    checked.priority ? `*Priority:* ${Object.keys(PRIORITY).find((k) => PRIORITY[k] === checked.priority)}` : null,
    files.length ? `*Files:* ${copied} of ${files.length} attached${files.some((f) => f.skipped) ? ` (not copied: ${files.filter((f) => f.skipped).map((f) => `${f.name}, ${f.skipped}`).join("; ")})` : ""}` : null,
    empty.length ? `*Left empty (the thread didn't say):* ${empty.join(", ")}` : null,
    checked.dropped.length ? `*Dropped, not on the list:* ${checked.dropped.join("; ")}` : null,
  ].filter(Boolean).join("\n");
  return { text, task: record, key, filled, dropped: checked.dropped, chained: chain.length };
}
