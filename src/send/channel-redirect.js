// 🐛 on a message in #mktg-web: reply in its thread with the channel update, pointing bugs,
// issues and requests to #web-issues-and-requests. Alex, 2026-12-16: "if bug emoji used in
// #mktg-web then it should reply in the thread with this message".
//
// No ticket is made here; that only happens in #web-issues-and-requests (bug-reaction.js).
// One reply per thread: a Slack retry, a second 🐛, or a 🐛 on another message in the same
// thread posts nothing more. As the bot, saying it is Claude (postMessage adds the line),
// nobody @mentioned, no Slack user id stored. On failure Alex alone gets a DM, and the mark is
// cleared so taking the 🐛 off and adding it again retries.

import { slackGet } from "../collectors/standup.js";
import { postMessage } from "./slack.js";

const DEFAULT_REACTION = "bug";

/** The redirect channels from config, each { channelId, channelName, reaction, targetChannelId }. */
export function redirectSettings(config) {
  const list = config.clickup?.bugRedirect;
  if (!Array.isArray(list)) return [];
  return list
    .filter((r) => r?.channelId && r.enabled !== false)
    .map((r) => ({
      channelId: r.channelId,
      channelName: r.channelName ?? "the channel",
      reaction: r.reaction ?? DEFAULT_REACTION,
      targetChannelId: r.targetChannelId ?? config.clickup?.bugFromReaction?.channelId ?? null,
    }));
}

/** The message a reaction_added event should answer with the redirect, or null. */
export function redirectTarget(event, config) {
  if (event?.type !== "reaction_added") return null;
  const item = event.item ?? {};
  if (item.type !== "message" || !item.ts) return null;
  const s = redirectSettings(config).find((r) => r.channelId === item.channel && r.reaction === event.reaction);
  if (!s) return null;
  return { channel: item.channel, ts: item.ts, settings: s };
}

/** Alex's words. The target channel is a real Slack link when its id is known. */
export function redirectText(targetChannelId) {
  const target = targetChannelId ? `<#${targetChannelId}>` : "#web-issues-and-requests";
  return [
    ":mega: *Channel update*",
    "",
    "To keep things organized, we’re splitting how we use our channels:",
    "",
    `:bug: *Bugs, issues and requests* → ${target}`,
    "• Read the pinned message there first",
    "• Create a backlog ticket if you can",
    "• Not sure it needs a ticket? Post it there and we’ll talk it through",
    "",
    ":bulb: *This channel* → working together on new ideas and analysis, plus sharing insights and wins",
    "",
    "If something lands in the wrong place, no stress, we’ll just point it over. Thanks, everyone! :raised_hands:",
  ].join("\n");
}

const msgKey = (channel, ts) => `redirect/msg/${channel}-${ts}.json`;
const threadKey = (channel, ts) => `redirect/thread/${channel}-${ts}.json`;

/** The thread root of a message: itself when it is top-level or unthreaded. */
async function threadRoot({ channel, ts, token, config, logger, fetchImpl }) {
  try {
    const body = await slackGet("conversations.replies", { channel, ts, limit: "1" }, { token, config, logger, fetchImpl });
    const m = (body.messages ?? []).find((x) => x.ts === ts) ?? body.messages?.[0];
    return m?.thread_ts ?? ts;
  } catch (err) {
    logger?.warn?.("redirect.root_lookup_failed", { err: err.slackError ?? err.message });
    return ts;
  }
}

/**
 * Answers a 🐛 in a redirect channel. Runs inside the Events request, so Slack calls make one
 * attempt each with a short timeout. Returns "ignored" | "duplicate" | "posted" | "failed".
 */
export async function handleRedirectReaction({ event, config, store, logger, env = process.env, fetchImpl = globalThis.fetch, post = postMessage }) {
  const target = redirectTarget(event, config);
  if (!target) return "ignored";
  const { channel, ts, settings } = target;
  const mk = msgKey(channel, ts);
  if (await store.backend.get(mk)) return "duplicate";
  await store.backend.set(mk, { at: new Date().toISOString() });

  const token = env.SLACK_BOT_TOKEN;
  const quick = { ...config, system: { ...config.system, http: { ...(config.system?.http ?? {}), maxAttempts: 1, timeoutMs: 2000 } } };
  const root = await threadRoot({ channel, ts, token, config: quick, logger, fetchImpl });
  const tk = threadKey(channel, root);
  if (await store.backend.get(tk)) {
    logger?.info?.("redirect.thread_already_told", {});
    return "duplicate";
  }
  await store.backend.set(tk, { at: new Date().toISOString() });

  try {
    await post({ channel, threadTs: root, text: redirectText(settings.targetChannelId), token, logger, fetchImpl, config: quick });
    logger?.info?.("redirect.posted", {});
    return "posted";
  } catch (err) {
    logger?.error?.("redirect.post_failed", { err: err.slackError ?? err.message });
    await store.backend.del?.(mk).catch(() => {});
    await store.backend.del?.(tk).catch(() => {});
    const alex = config.people?.alex?.slackUserId;
    if (alex && token) {
      await post({
        channel: alex,
        text: `A 🐛 in ${settings.channelName} should have got the channel-update reply, but Slack refused it: ${err.message}\nTake the 🐛 off the message and add it again to retry.`,
        token, logger, fetchImpl, config: quick,
      }).catch(() => {});
    }
    return "failed";
  }
}
