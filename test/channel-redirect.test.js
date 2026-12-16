// 🐛 in #mktg-web: one reply per thread with the channel update, no ticket.

import { test } from "node:test";
import assert from "node:assert/strict";
import { redirectTarget, redirectText, handleRedirectReaction } from "../src/send/channel-redirect.js";

const MK = "CMKTG";
const WEB = "CWEB";
const config = {
  system: { timezone: "America/Chicago", http: { maxAttempts: 1 } },
  clickup: {
    bugFromReaction: { channelId: WEB, channelName: "#web-issues-and-requests", reaction: "bug" },
    bugRedirect: [{ channelId: MK, channelName: "#mktg-web", reaction: "bug" }],
  },
  people: { alex: { slackUserId: "UALEX" } },
};
const reaction = (o = {}) => ({ type: "reaction_added", user: "UREACT", reaction: "bug", item: { type: "message", channel: MK, ts: "1700000100.000100" }, ...o });

function memStore() {
  const mem = new Map();
  return { mem, backend: { get: async (k) => mem.get(k) ?? null, set: async (k, v) => mem.set(k, v), del: async (k) => mem.delete(k) } };
}

// conversations.replies answers with the reacted message; replies carry thread_ts.
function slack(threadOf = {}) {
  return async (url) => {
    const u = new URL(url);
    const ts = u.searchParams.get("ts");
    const m = { ts, ...(threadOf[ts] ? { thread_ts: threadOf[ts] } : {}) };
    return new Response(JSON.stringify({ ok: true, messages: [m] }), { status: 200, headers: { "content-type": "application/json" } });
  };
}

test("only :bug: on a message in #mktg-web counts; #web-issues-and-requests is left to the ticket flow", () => {
  assert.equal(redirectTarget(reaction(), config).ts, "1700000100.000100");
  assert.equal(redirectTarget(reaction({ reaction: "new" }), config), null);
  assert.equal(redirectTarget(reaction({ item: { type: "message", channel: WEB, ts: "1.0" } }), config), null);
  assert.equal(redirectTarget(reaction({ type: "reaction_removed" }), config), null);
  assert.equal(redirectTarget(reaction(), { clickup: { bugRedirect: [{ channelId: MK, enabled: false }] } }), null);
  assert.equal(redirectTarget(reaction(), { clickup: {} }), null);
});

test("the text is Alex's channel update, with a real link to #web-issues-and-requests", () => {
  const t = redirectText(WEB);
  assert.match(t, /^:mega: \*Channel update\*/);
  assert.match(t, /:bug: \*Bugs, issues and requests\* → <#CWEB>/);
  assert.match(t, /• Read the pinned message there first\n• Create a backlog ticket if you can\n• Not sure it needs a ticket\? Post it there and we’ll talk it through/);
  assert.match(t, /:bulb: \*This channel\* → working together on new ideas and analysis, plus sharing insights and wins/);
  assert.match(t, /Thanks, everyone! :raised_hands:$/);
  assert.doesNotMatch(t, /<@/);
});

test("replies in the thread root, once per thread, whoever reacts and on whichever message", async () => {
  const store = memStore();
  const posts = [];
  const post = async (p) => (posts.push(p), { ok: true });
  const fetchImpl = slack({ "1700000200.000200": "1700000100.000100" });
  const env = { SLACK_BOT_TOKEN: "xoxb" };
  assert.equal(await handleRedirectReaction({ event: reaction(), config, store, env, fetchImpl, post }), "posted");
  assert.equal(await handleRedirectReaction({ event: reaction({ user: "UOTHER" }), config, store, env, fetchImpl, post }), "duplicate");
  const reply = reaction({ item: { type: "message", channel: MK, ts: "1700000200.000200" } });
  assert.equal(await handleRedirectReaction({ event: reply, config, store, env, fetchImpl, post }), "duplicate");
  assert.equal(posts.length, 1);
  assert.equal(posts[0].channel, MK);
  assert.equal(posts[0].threadTs, "1700000100.000100");
  assert.match(posts[0].text, /Channel update/);
});

test("a 🐛 on a reply in a fresh thread posts to that thread's root", async () => {
  const posts = [];
  const event = reaction({ item: { type: "message", channel: MK, ts: "1700000900.000900" } });
  await handleRedirectReaction({ event, config, store: memStore(), env: { SLACK_BOT_TOKEN: "x" }, fetchImpl: slack({ "1700000900.000900": "1700000800.000800" }), post: async (p) => posts.push(p) });
  assert.equal(posts[0].threadTs, "1700000800.000800");
});

test("a refused reply goes to Alex alone, and the mark is cleared so a re-added 🐛 retries", async () => {
  const store = memStore();
  const posts = [];
  const post = async (p) => {
    posts.push(p);
    if (p.channel === MK) throw Object.assign(new Error("slack.chat.postMessage failed: not_in_channel"), { slackError: "not_in_channel" });
  };
  assert.equal(await handleRedirectReaction({ event: reaction(), config, store, env: { SLACK_BOT_TOKEN: "x" }, fetchImpl: slack(), post }), "failed");
  assert.equal(posts.length, 2);
  assert.equal(posts[1].channel, "UALEX");
  assert.match(posts[1].text, /#mktg-web.*not_in_channel/s);
  assert.equal(store.mem.size, 0);
});
