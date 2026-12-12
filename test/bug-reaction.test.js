// 🐛 on a message in #web-issues-and-requests: one Bug ticket per message, Requestor = the
// message's author, and a reply at the end of the thread with the link.

import { test } from "node:test";
import assert from "node:assert/strict";
import { bugReactionTarget, bugReplyText, bugFromReaction, bugClaimKey, tellAlexBugFailed } from "../src/send/bug-reaction.js";
import { handleBugReaction } from "../netlify/functions/slack-events.mjs";

const CH = "CWEB";
const config = {
  system: { timezone: "America/Chicago", http: { maxAttempts: 1 } },
  clickup: { apiBase: "https://api.clickup.com/api/v2", backlogListId: "L1", bugFromReaction: { channelId: CH, channelName: "#web-issues-and-requests", reaction: "bug" } },
  people: { alex: { slackUserId: "UALEX" } },
};
const reaction = (o = {}) => ({ type: "reaction_added", user: "UREACT", reaction: "bug", item: { type: "message", channel: CH, ts: "1700000100.0001" }, ...o });

const FIELDS = [
  { id: "f-type", name: "Type of Request", type: "drop_down", type_config: { options: [{ id: "o-bug", name: "Bug" }, { id: "o-content", name: "Content Update" }] } },
  { id: "f-cat", name: "Task Category", type: "drop_down", type_config: { options: [{ id: "o-dev", name: "Development" }] } },
  { id: "f-rock", name: "🪨 ECOM ROCK", type: "drop_down", type_config: { options: [{ id: "o-bau", name: "Business as usual" }] } },
  { id: "f-tactic", name: "🎯 ECOM TACTIC", type: "drop_down", type_config: { options: [{ id: "o-tbug", name: "Bug" }] } },
  { id: "f-ready", name: "Ready to Start?", type: "drop_down", type_config: { options: [{ id: "o-new", name: "New Request" }] } },
  { id: "f-req", name: "Requestor", type: "users" },
];

function memStore() {
  const mem = new Map();
  return { mem, backend: { get: async (k) => mem.get(k) ?? null, set: async (k, v) => mem.set(k, v), del: async (k) => mem.delete(k) } };
}

test("only :bug: on a message in the configured channel counts", () => {
  assert.deepEqual(bugReactionTarget(reaction(), config), { channel: CH, ts: "1700000100.0001" });
  assert.equal(bugReactionTarget(reaction({ reaction: "eyes" }), config), null);
  assert.equal(bugReactionTarget(reaction({ item: { type: "message", channel: "COTHER", ts: "1.0" } }), config), null);
  assert.equal(bugReactionTarget(reaction({ item: { type: "file", channel: CH, ts: "1.0" } }), config), null);
  assert.equal(bugReactionTarget(reaction({ type: "reaction_removed" }), config), null);
  assert.equal(bugReactionTarget(reaction(), { clickup: { bugFromReaction: { channelId: CH, enabled: false } } }), null);
  assert.equal(bugReactionTarget(reaction(), { clickup: {} }), null);
});

test("the reply carries the link and Alex's words", () => {
  const t = bugReplyText({ url: "https://app.clickup.com/t/T9", name: "[Bug] Cart" });
  assert.match(t, /<https:\/\/app\.clickup\.com\/t\/T9\|\[Bug\] Cart>/);
  assert.match(t, /Please add any additional details to help the team recreate the issue you found\. Issues will be fixed in priority order using impact and level of effort to inform when\. Feel free to fill more details in the ticket if helpful\. Thanks!/);
});

test("the event is claimed once: a retry or a second 🐛 hands off nothing; a failed hand-off frees it", async () => {
  const store = memStore();
  const sent = [];
  const fetchImpl = async (url, opts) => (sent.push(JSON.parse(opts.body)), new Response("", { status: 202 }));
  const env = { URL: "https://x", DASHBOARD_COOKIE_SECRET: "s" };
  assert.equal(await handleBugReaction({ event: reaction(), config, store, env, fetchImpl }), "handed_off");
  assert.equal(await handleBugReaction({ event: reaction({ user: "USOMEONEELSE" }), config, store, env, fetchImpl }), "duplicate");
  assert.equal(await handleBugReaction({ event: reaction({ reaction: "tada" }), config, store, env, fetchImpl }), "ignored");
  assert.deepEqual(sent, [{ kind: "bug", channel: CH, ts: "1700000100.0001" }]);

  const other = { ...reaction(), item: { type: "message", channel: CH, ts: "1700000200.0001" } };
  const down = async () => new Response("", { status: 500 });
  assert.equal(await handleBugReaction({ event: other, config, store, env, fetchImpl: down }), "failed");
  assert.equal(store.mem.has(bugClaimKey(CH, "1700000200.0001")), false, "free to try again");
});

test("end to end: a 🐛 on a reply reads the whole thread, files a Bug for its author, and replies once at the end of the thread", async () => {
  const calls = [];
  const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  const ROOT = "1700000000.0001";
  const REPLY = "1700000100.0001";
  const thread = [
    { ts: ROOT, user: "U1", text: "Weekly site check thread" },
    { ts: REPLY, thread_ts: ROOT, user: "U2", text: "The cart drawer does not open on iPhone" },
    { ts: "1700000200.0001", thread_ts: ROOT, user: "U3", text: "Same on Safari 17, product page" },
  ];
  const fetchImpl = async (url, opts = {}) => {
    const u = String(url);
    calls.push(`${opts.method ?? "GET"} ${u.replace(/\?.*/, "")}`);
    if (u.includes("chat.getPermalink")) return json({ ok: true, permalink: "https://x.slack.com/archives/CWEB/p1700000100000100" });
    if (u.includes("conversations.replies")) {
      const ts = new URL(u).searchParams.get("ts");
      return json({ ok: true, messages: ts === ROOT ? thread : [thread[0], thread[1]] });
    }
    if (u.includes("users.info")) return json({ ok: true, user: { real_name: u.includes("U2") ? "Sam Lee" : u.includes("U3") ? "Pat Kim" : "Tom Murphy" } });
    if (u.endsWith("/list/L1")) return json({ id: "L1", name: "Site Backlog", space: { id: "S1" }, statuses: [{ status: "backlog" }] });
    if (u.endsWith("/list/L1/field")) return json({ fields: FIELDS });
    if (u.endsWith("/list/L1/member")) return json({ members: [{ id: 21, username: "Sam Lee" }, { id: 11, username: "Tom Murphy" }] });
    if (u.endsWith("/space/S1/tag")) return json({ tags: [{ name: "bug" }, { name: "cart" }] });
    if (u.endsWith("/list/L1/task")) return json({ id: "T9", url: "https://app.clickup.com/t/T9" });
    return json({});
  };
  let prompt = "";
  const askImpl = async ({ messages }) => {
    prompt = messages[0].content.map((b) => b.text ?? "").join("\n");
    // The model tries the wrong type and requestor; code overrides both.
    return { refused: false, parsed: { name: "[Bug] Cart drawer does not open on iPhone", description: "## Request\nFix it.", openQuestions: ["Which product page?"], fields: { typeOfRequest: "Content Update", taskCategory: "Development", rock: null, tactic: null, experimentType: null, experimentHypothesis: null, testingRequirements: null, deploymentNotes: null, testTargeting: null, designReferenceUrl: null, requestor: "Tom Murphy", collaborators: [], priority: null, tags: ["cart"], dueDate: null } } };
  };
  const posts = [];
  const post = async (m) => posts.push(m);
  const store = memStore();
  const env = { CLICKUP_TOKEN: "pk", SLACK_USER_TOKEN: "xoxp-1", SLACK_BOT_TOKEN: "xoxb-1" };

  const out = await bugFromReaction({ channel: CH, ts: REPLY, config, env, store, fetchImpl, askImpl, post, now: new Date("2026-12-11T15:00:00Z") });
  assert.equal(out.status, "made");
  assert.match(prompt, /A 🐛 reaction marked message \[2\] \(by Sam Lee\)/);
  assert.match(prompt, /Same on Safari 17/, "the follow-up replies are in");
  assert.match(out.summary, /Type of Request: Bug/);
  assert.match(out.summary, /Requestor: Sam Lee/, "the reacted message's author, not the model's pick");
  assert.match(out.summary, /Tags:\* cart, bug/);
  assert.match(out.summary, /ECOM TACTIC: Bug/);
  assert.match(out.summary, /ECOM ROCK: Business as usual/);
  assert.ok(calls.some((c) => c === "POST https://api.clickup.com/api/v2/task/T9/field/f-type"));

  assert.equal(posts.length, 1);
  assert.equal(posts[0].channel, CH);
  assert.equal(posts[0].threadTs, ROOT, "the reply goes at the end of the thread");
  assert.equal(posts[0].token, "xoxb-1", "as the bot, which says it is Claude");
  assert.match(posts[0].text, /<https:\/\/app\.clickup\.com\/t\/T9\|/);
  assert.ok(!JSON.stringify([...store.mem.values()]).match(/U[123]\b/), "no Slack user id is stored");

  const again = await bugFromReaction({ channel: CH, ts: REPLY, config, env, store, fetchImpl, askImpl, post });
  assert.equal(again.status, "already");
  assert.equal(posts.length, 1, "never a second ticket or reply for the same message");
  assert.equal(calls.filter((c) => c.endsWith("/list/L1/task")).length, 1);
});

test("a failure goes to Alex alone, as the bot", async () => {
  const posts = [];
  await tellAlexBugFailed({ err: new Error("CLICKUP_TOKEN is not set."), config, env: { SLACK_BOT_TOKEN: "xoxb-1" }, post: async (m) => posts.push(m) });
  assert.equal(posts.length, 1);
  assert.equal(posts[0].channel, "UALEX");
  assert.match(posts[0].text, /did not become a ticket: CLICKUP_TOKEN is not set\..*\n.*add it again to retry/);
});
