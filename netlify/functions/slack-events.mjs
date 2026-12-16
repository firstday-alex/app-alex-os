// Slack's Events endpoint. Replies to a readout land here and drive the Learning Skill.
// A 🐛 reaction in #web-issues-and-requests lands here too and becomes a Bug ticket, and a 🆕
// a New Feature Request (src/send/bug-reaction.js), whoever adds it. A 🐛 in #mktg-web gets
// the channel-update reply pointing to #web-issues-and-requests (src/send/channel-redirect.js).
//
// Learning is limited to the owner’s replies to this bot’s own official readout.
// Other conversations are not feedback, even if Slack delivers their events.

import { loadConfig } from "../../src/config.js";
import { createLogger } from "../../src/lib/logger.js";
import { Store } from "../../src/lib/storage.js";
import { dateKey } from "../../src/lib/time.js";
import { verifySlackSignature } from "../../src/send/slack.js";
import { bugReactionTarget, bugClaimKey } from "../../src/send/bug-reaction.js";
import { handleRedirectReaction } from "../../src/send/channel-redirect.js";

/** A 🐛 or 🆕 on a message: claim it once, hand it to the background job. Exported for tests. */
export async function handleBugReaction({ event, config, store, logger, env = process.env, fetchImpl = globalThis.fetch }) {
  const target = bugReactionTarget(event, config);
  if (!target) return "ignored";
  const claim = bugClaimKey(target.channel, target.ts);
  if (await store.backend.get(claim)) {
    logger?.info?.("bug.already_claimed", {});
    return "duplicate";
  }
  await store.backend.set(claim, { at: new Date().toISOString() });
  const base = env.URL ?? env.DEPLOY_PRIME_URL ?? "http://localhost:8888";
  try {
    const res = await fetchImpl(`${base}/.netlify/functions/slack-ticket-background`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-mos-internal": env.DASHBOARD_COOKIE_SECRET ?? "" },
      body: JSON.stringify({ kind: target.kind, channel: target.channel, ts: target.ts }),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    logger?.info?.("bug.handed_off", { status: res.status });
    return "handed_off";
  } catch (err) {
    logger?.error?.("bug.handoff_failed", { err });
    await store.backend.del?.(claim).catch(() => {});
    return "failed";
  }
}

export async function handleSlackEvent(req, {
  env = process.env,
  openStore = (options) => Store.open(options),
  fetchImpl = globalThis.fetch,
} = {}) {
  const config = loadConfig();
  const logger = createLogger({ base: { fn: "slack-events" } });
  const rawBody = await req.text();

  let body;
  try {
    body = JSON.parse(rawBody);
  } catch {
    return new Response("bad body", { status: 400 });
  }

  // Slack's one-time URL verification handshake.
  if (body.type === "url_verification") {
    return new Response(JSON.stringify({ challenge: body.challenge }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }

  const verified = verifySlackSignature({
    signingSecret: env.SLACK_SIGNING_SECRET,
    signature: req.headers.get("x-slack-signature"),
    timestamp: req.headers.get("x-slack-request-timestamp"),
    rawBody,
  });
  if (!verified.ok) {
    logger.warn("slack.signature_rejected", { reason: verified.reason });
    return new Response("forbidden", { status: 403 });
  }

  const event = body.event ?? {};

  if (event.type === "reaction_added") {
    const store = await openStore({ config, logger });
    await handleBugReaction({ event, config, store, logger, env, fetchImpl });
    await handleRedirectReaction({ event, config, store, logger, env, fetchImpl });
    return new Response("", { status: 200 });
  }

  const alexSlackId = config.people?.alex?.slackUserId;
  const readoutChannel = env.SLACK_READOUT_CHANNEL?.trim();
  if (event.type !== "message" || event.bot_id || event.subtype ||
      !alexSlackId || event.user !== alexSlackId ||
      !readoutChannel || event.channel !== readoutChannel ||
      typeof event.thread_ts !== "string" || !/^\d{1,12}\.\d+$/.test(event.thread_ts) ||
      typeof event.text !== "string" || !event.text.trim()) {
    return new Response("", { status: 200 });
  }

  // Compare the Slack parent with the receipt from our daily Slack send, not the
  // author of the reply alone. Use the parent's date, so feedback on an older
  // readout can still work after a weekday rollover.
  const store = await openStore({ config, logger });
  const parentDate = dateKey(new Date(Number(event.thread_ts) * 1000), config.system.timezone);
  const receipt = await store.wasSent(parentDate);
  if (receipt?.channel !== event.channel || receipt.ts !== event.thread_ts) {
    return new Response("", { status: 200 });
  }

  // Slack retries an event it believes was not acknowledged. Do the work once.
  const dedupeKey = `learning/seen/${event.client_msg_id ?? `${event.channel}-${event.ts}`}.json`;
  if (await store.backend.get(dedupeKey)) {
    logger.info("learning.duplicate_event", { ts: event.ts });
    return new Response("", { status: 200 });
  }
  await store.backend.set(dedupeKey, { at: new Date().toISOString() });

  const feedback = {
    text: event.text ?? "",
    user: event.user ?? null,
    channel: event.channel ?? null,
    ts: event.ts ?? null,
    threadTs: event.thread_ts ?? null,
  };

  const base = env.URL ?? env.DEPLOY_PRIME_URL ?? "http://localhost:8888";
  try {
    const response = await fetchImpl(`${base}/.netlify/functions/learning-background`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-mos-internal": env.DASHBOARD_COOKIE_SECRET ?? "" },
      body: JSON.stringify({ feedback }),
      signal: AbortSignal.timeout(5000),
    });
    logger.info("learning.handed_off", { status: response.status, ts: event.ts });
  } catch (err) {
    logger.error("learning.handoff_failed", { err });
  }

  return new Response("", { status: 200 });
}

export default (req) => handleSlackEvent(req);
