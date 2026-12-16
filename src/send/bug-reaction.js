// 🐛 on a message in #web-issues-and-requests makes a Bug ticket in Site Backlog and says so
// in the thread. Alex, 2026-12-11: "when someone reacts to a message / thread with 🐛 in
// #web-issues-and-requests (once per message) ... create a bug in our backlog with those
// relevant fields and the requestor of the original sent message ... once it's created reply
// to the latest message on that thread with the ticket link."
//
// In order:
//   1. slack-events sees reaction_added with :bug: on a message in the configured channel
//      (clickup.bugFromReaction), from anyone. It marks the message as taken, so a Slack
//      retry or a second 🐛 does nothing, and hands off to slack-ticket-background.
//   2. ticketFromThread (src/send/clickup-ticket.js) in bug mode: reads the whole thread the
//      message is in, files too; Claude drafts it with that message as the bug report and the
//      replies after it as the details. Type of Request is Bug, the Requestor is the person
//      who posted the message (only if they are a member of the list, never guessed), and
//      the bug tag is added when the space has one. Every other field only if the thread
//      supports it, checked against the list's live fields.
//      The same person's messages next to it (each within 2 minutes of the last, not in
//      another bug ticket) join it as part of the report; see sameAuthorChain.
//      Straight away, once it knows the thread, it says so there (BUG_ACK_TEXT).
//   3. Replies at the end of the thread (thread_ts = its root) as the bot, saying it is
//      Claude, with the ticket link. Recorded on the ticket's record so a retry never posts
//      twice.
//      Then a ✅ on the 🐛 message and every chained one (Alex, 2026-12-11), so the team
//      can see which messages are already in a ticket and need no 🐛 of their own.
//   4. On failure, Alex gets a DM from the bot with why; nothing is posted in the channel, and
//      the mark is cleared so taking the 🐛 off and adding it again tries again.
//
// 🆕 (:new:) works the same way and makes a New Feature Request instead (Alex, 2026-12-14:
// "yes but as a new feature not a bug"). Same channel, same once-per-message record, same
// chain and ✅, so a message is one ticket whichever of the two it gets first. See KINDS.
//
// Alex asked for this reply in the channel; it is the one place the bot answers the team.
// Nobody is @mentioned, and no Slack id is stored.

import { slackGet } from "../collectors/standup.js";
import { postMessage, slackCall } from "./slack.js";
import { ticketFromThread, bugClaimKey, bugKey } from "./clickup-ticket.js";

export { bugClaimKey };

export const BUG_REACTION = "bug";
export const FEATURE_REACTION = "new";
export const COVERED_REACTION = "white_check_mark";

/**
 * ✅ on each message in the ticket. Needs the bot scope reactions:write. A message already
 * marked, or one Slack refuses, is skipped: the ticket and the reply stand either way.
 */
export async function markCovered({ channel, tsList, token, config, logger, fetchImpl, call = slackCall }) {
  let marked = 0;
  const failed = [];
  for (const ts of [...new Set(tsList)]) {
    try {
      await call("reactions.add", { channel, timestamp: ts, name: COVERED_REACTION }, { token, logger, fetchImpl, config: { system: { http: { ...(config?.system?.http ?? {}), maxAttempts: 1 } } } });
      marked++;
    } catch (err) {
      if (err.slackError === "already_reacted") marked++;
      else {
        failed.push(err.slackError ?? err.message);
        logger?.warn?.("bug.mark_failed", { err: err.slackError ?? err.message });
      }
    }
  }
  return { marked, failed };
}

/** The settings, or null when the feature is off. featureReaction: null turns 🆕 off alone. */
export function bugSettings(config) {
  const s = config.clickup?.bugFromReaction;
  if (!s?.channelId || s.enabled === false) return null;
  return {
    channelId: s.channelId,
    channelName: s.channelName ?? "the channel",
    reaction: s.reaction ?? BUG_REACTION,
    featureReaction: s.featureReaction === undefined ? FEATURE_REACTION : s.featureReaction,
  };
}

/** The message a reaction_added event should turn into a ticket, and which kind, or null. */
export function bugReactionTarget(event, config) {
  const s = bugSettings(config);
  if (!s || event?.type !== "reaction_added") return null;
  const kind = event.reaction === s.reaction ? "bug" : s.featureReaction && event.reaction === s.featureReaction ? "feature" : null;
  if (!kind) return null;
  const item = event.item ?? {};
  if (item.type !== "message" || item.channel !== s.channelId || !item.ts) return null;
  return { channel: item.channel, ts: item.ts, kind };
}


/** Said in the thread straight away, before the ticket is made. Alex, 2026-12-12. */
export const BUG_ACK_TEXT =
  "🐛 Got it! Our little minions are working on creating your ticket. Any other messages you posted right around this one (within 2 minutes of each other) will be pulled into the same ticket automatically, so there's no need to 🐛 those too. I'll reply here with the link shortly.";

/** Said in the thread when the ticket could not be made after the ack. */
export const BUG_FAILED_TEXT = "Something went wrong creating this ticket. The team has been told and will follow up.";

/** Said in the thread straight away for a 🆕. */
export const FEATURE_ACK_TEXT =
  "🆕 Got it! Our little minions are working on creating your ticket. Any other messages you posted right around this one (within 2 minutes of each other) will be pulled into the same ticket automatically, so there's no need to 🆕 those too. I'll reply here with the link shortly.";

const PRO_TIP = ":bulb: *Pro tip:* open the ticket and click the bell :bell: at the top of the Comments panel (right side) to follow it, and you'll get an update on every status change and comment until it's done.";

/** What the thread is told. Alex's words. */
export function bugReplyText({ url, name }) {
  return [
    `I made a ticket for this bug: <${url}|${name}>`,
    "",
    "*What's next*",
    "• Please add any additional details to help the team recreate the issue you found.",
    "• Issues will be fixed in priority order using impact and level of effort to inform when.",
    "• Feel free to fill more details in the ticket if helpful.",
    "",
    PRO_TIP,
    "",
    "Thanks!",
  ].join("\n");
}

/** What the thread is told for a 🆕: the bug reply, reworded for something to build. */
export function featureReplyText({ url, name }) {
  return [
    `I made a ticket for this feature request: <${url}|${name}>`,
    "",
    "*What's next*",
    "• Please add any details that help the team build it: what it should do, where on the site, and why it matters.",
    "• Requests are picked up in priority order using impact and level of effort to inform when.",
    "• Feel free to fill more details in the ticket if helpful.",
    "",
    PRO_TIP,
    "",
    "Thanks!",
  ].join("\n");
}

/** What the thread is told when the message went into the ticket the thread already has. */
export function commentReplyText({ url, name }) {
  return [`This thread already has a ticket, so I added this to it as a comment instead of making a new one: <${url}|${name}>`, "", PRO_TIP, "", "Thanks!"].join("\n");
}

/** What differs between a 🐛 and a 🆕. Everything else is the same flow. */
export const KINDS = {
  bug: { emoji: "🐛", ack: BUG_ACK_TEXT, reply: bugReplyText, actor: "slack-bug-reaction" },
  feature: { emoji: "🆕", ack: FEATURE_ACK_TEXT, reply: featureReplyText, actor: "slack-feature-reaction" },
};

async function permalink({ channel, ts, env, config, logger, fetchImpl }) {
  for (const token of [env.SLACK_BOT_TOKEN, env.SLACK_USER_TOKEN].filter(Boolean)) {
    try {
      const body = await slackGet("chat.getPermalink", { channel, message_ts: ts }, { token, config, logger, fetchImpl });
      if (body.permalink) return body.permalink;
    } catch {
      // the ticket still links nothing rather than a made-up link
    }
  }
  return null;
}

/**
 * Makes the ticket (once per message) and replies in the thread (once per ticket).
 * In a thread that already has a ticket, the message goes into it as a comment ("commented").
 * @returns {{ status: "made" | "commented" | "already", url, replied }}
 */
export async function bugFromReaction({ channel, ts, kind = "bug", config, env = process.env, store, logger, fetchImpl, askImpl, now, post = postMessage, call = slackCall }) {
  const k = KINDS[kind] ?? KINDS.bug;
  const s = bugSettings(config) ?? { channelName: "Slack" };
  const link = await permalink({ channel, ts, env, config, logger, fetchImpl });
  // Once per message, even if the job runs again.
  const ackKey = bugKey(channel, ts).replace(/\.json$/, "-ack.json");
  let acked = null;
  const onStart = async ({ threadTs }) => {
    if (!env.SLACK_BOT_TOKEN || (await store.backend.get(ackKey).catch(() => null))) return;
    await post({ channel, threadTs, text: k.ack, token: env.SLACK_BOT_TOKEN, logger, fetchImpl, config });
    acked = { threadTs };
    await store.backend.set(ackKey, { at: new Date().toISOString() }).catch(() => {});
  };
  let out;
  try {
    out = await ticketFromThread({
      channel,
      ts,
      link,
      bug: { messageTs: ts, kind: KINDS[kind] ? kind : "bug", origin: `after a ${k.emoji} reaction in ${s.channelName}`, onStart },
      config,
      env,
      store,
      logger,
      fetchImpl,
      ...(askImpl ? { askImpl } : {}),
      ...(now ? { now } : {}),
    });
  } catch (err) {
    // The thread was told a ticket is coming: don't leave it hanging. Alex gets the why.
    if (acked) await post({ channel, threadTs: acked.threadTs, text: BUG_FAILED_TEXT, token: env.SLACK_BOT_TOKEN, logger, fetchImpl, config }).catch(() => {});
    throw err;
  }
  const record = out.existing ?? out.task;
  if (record.repliedAt) return { status: "already", url: record.url, replied: false };

  if (!env.SLACK_BOT_TOKEN) throw new Error(`made ${record.url} but SLACK_BOT_TOKEN is not set, so nothing was posted in the thread`);
  await post({ channel, threadTs: record.threadTs ?? ts, text: out.commented ? commentReplyText(record) : k.reply(record), token: env.SLACK_BOT_TOKEN, logger, fetchImpl, config });
  await store.backend.set(out.key, { ...record, repliedAt: new Date().toISOString() }).catch((err) => logger?.warn?.("bug.reply_record_failed", { err }));
  const { marked, failed } = await markCovered({ channel, tsList: record.covered ?? [ts], token: env.SLACK_BOT_TOKEN, config, logger, fetchImpl, call });
  if (failed.length) {
    const why = [...new Set(failed)].join(", ");
    const fix = failed.includes("missing_scope") ? " The bot token needs the reactions:write scope: api.slack.com → the app → OAuth & Permissions → Bot Token Scopes, add it, then Reinstall to Workspace." : "";
    await tellAlex({ text: `${out.commented ? "Commented on" : "Made"} <${record.url}|${record.name}> and replied in the thread, but could not add ✅ to ${failed.length} of ${marked + failed.length} message${marked + failed.length === 1 ? "" : "s"} in ${s.channelName} (${why}).${fix}`, config, env, logger, fetchImpl, post });
  }
  logger?.info?.("bug.ticket_replied", { existing: Boolean(out.existing), commented: Boolean(out.commented), marked });
  return { status: out.existing ? "already" : out.commented ? "commented" : "made", url: record.url, replied: true, marked, summary: out.text };
}

/** A DM from the bot to Alex, and only Alex. */
async function tellAlex({ text, config, env, logger, fetchImpl, post }) {
  const alex = config.people?.alex?.slackUserId;
  if (!alex || !env.SLACK_BOT_TOKEN) return;
  await post({ channel: alex, text, token: env.SLACK_BOT_TOKEN, logger, fetchImpl, config }).catch((e) => logger?.warn?.("bug.tell_alex_failed", { err: e }));
}

/** Tells Alex, and only Alex, when a 🐛 or 🆕 did not become a ticket. */
export async function tellAlexBugFailed({ err, kind = "bug", config, env = process.env, logger, fetchImpl, post = postMessage }) {
  const emoji = (KINDS[kind] ?? KINDS.bug).emoji;
  const alex = config.people?.alex?.slackUserId;
  if (!alex || !env.SLACK_BOT_TOKEN) return;
  const s = bugSettings(config) ?? { channelName: "Slack" };
  await post({
    channel: alex,
    text: `A ${emoji} in ${s.channelName} did not become a ticket: ${err.message}\nNothing was posted in the thread. Take the ${emoji} off the message and add it again to retry.`,
    token: env.SLACK_BOT_TOKEN,
    logger,
    fetchImpl,
    config,
  }).catch((e) => logger?.warn?.("bug.tell_alex_failed", { err: e }));
}
