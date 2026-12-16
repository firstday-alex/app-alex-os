// 🐛 on a message in #web-issues-and-requests: one Bug ticket per message, Requestor = the
// message's author, and a reply at the end of the thread with the link.

import { test } from "node:test";
import assert from "node:assert/strict";
import { bugReactionTarget, bugReplyText, featureReplyText, bugFromReaction, bugClaimKey, tellAlexBugFailed } from "../src/send/bug-reaction.js";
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
  assert.deepEqual(bugReactionTarget(reaction(), config), { channel: CH, ts: "1700000100.0001", kind: "bug" });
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
  assert.match(t, /\*What's next\*\n• Please add any additional details to help the team recreate the issue you found\.\n• Issues will be fixed in priority order using impact and level of effort to inform when\.\n• Feel free to fill more details in the ticket if helpful\./);
  assert.match(t, /:bulb: \*Pro tip:\* open the ticket and click the bell :bell: at the top of the Comments panel/);
  assert.match(t, /Thanks!$/);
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

  const reacts = [];
  const call = async (method, body) => reacts.push([method, body]);
  const out = await bugFromReaction({ channel: CH, ts: REPLY, config, env, store, fetchImpl, askImpl, post, call, now: new Date("2026-12-11T15:00:00Z") });
  assert.deepEqual(reacts, [["reactions.add", { channel: CH, timestamp: REPLY, name: "white_check_mark" }]], "✅ on the 🐛 message");
  assert.equal(out.status, "made");
  assert.match(prompt, /A 🐛 reaction marked message \[2\] \(by Sam Lee\)/);
  assert.match(prompt, /Same on Safari 17/, "the follow-up replies are in");
  assert.match(out.summary, /Type of Request: Bug/);
  assert.match(out.summary, /Requestor: Sam Lee/, "the reacted message's author, not the model's pick");
  assert.match(out.summary, /Tags:\* cart, bug/);
  assert.match(out.summary, /ECOM TACTIC: Bug/);
  assert.match(out.summary, /ECOM ROCK: Business as usual/);
  assert.ok(calls.some((c) => c === "POST https://api.clickup.com/api/v2/task/T9/field/f-type"));

  assert.equal(posts.length, 2);
  assert.match(posts[0].text, /little minions are working on creating your ticket/, "said straight away");
  assert.equal(posts[0].threadTs, ROOT);
  assert.equal(posts[1].channel, CH);
  assert.equal(posts[1].threadTs, ROOT, "the reply goes at the end of the thread");
  assert.equal(posts[1].token, "xoxb-1", "as the bot, which says it is Claude");
  assert.match(posts[1].text, /<https:\/\/app\.clickup\.com\/t\/T9\|/);
  assert.ok(!JSON.stringify([...store.mem.values()]).match(/U[123]\b/), "no Slack user id is stored");

  const again = await bugFromReaction({ channel: CH, ts: REPLY, config, env, store, fetchImpl, askImpl, post, call });
  assert.equal(reacts.length, 1, "no second round of ✅");
  assert.equal(again.status, "already");
  assert.equal(posts.length, 2, "never a second ticket, ack or reply for the same message");
  assert.equal(calls.filter((c) => c.endsWith("/list/L1/task")).length, 1);
});

test("a failure goes to Alex alone, as the bot", async () => {
  const posts = [];
  await tellAlexBugFailed({ err: new Error("CLICKUP_TOKEN is not set."), config, env: { SLACK_BOT_TOKEN: "xoxb-1" }, post: async (m) => posts.push(m) });
  assert.equal(posts.length, 1);
  assert.equal(posts[0].channel, "UALEX");
  assert.match(posts[0].text, /did not become a ticket: CLICKUP_TOKEN is not set\..*\n.*add it again to retry/);
});

test("the chain: the same person's messages next to the 🐛 one, each within 2 minutes of the last, stopping at the first break", async () => {
  const { sameAuthorChain } = await import("../src/send/clickup-ticket.js");
  const m = (ts, user = "U1", extra = {}) => ({ ts: `${ts}.000100`, user, ...extra });
  const list = [
    m(1000), // 3+ minutes before the next: not in
    m(1300),
    m(1400),
    m(1500), // 🐛
    m(1590),
    m(1700),
    m(1720, "U2"), // someone else breaks it
    m(1730),
  ];
  assert.deepEqual(sameAuthorChain(list, "1500.000100").map((x) => x.ts), ["1300.000100", "1400.000100", "1590.000100", "1700.000100"]);
  assert.deepEqual(sameAuthorChain(list, "1500.000100", { taken: new Set(["1400.000100"]) }).map((x) => x.ts), ["1590.000100", "1700.000100"], "a message in another bug ticket breaks the chain");
  assert.deepEqual(sameAuthorChain([...list.slice(0, 3), m(1450, "U1", { bot_id: "B1" }), list[3]], "1500.000100"), [], "a bot message breaks it");
  assert.deepEqual(sameAuthorChain(list, "9999.000100"), []);
  const long = Array.from({ length: 15 }, (_, i) => m(2000 + i * 60));
  assert.equal(sameAuthorChain(long, long[7].ts).length, 14);
  assert.equal(sameAuthorChain(long, long[14].ts).length, 10, "at most 10 each way");
});

test("end to end: a 🐛 on a top-level message pulls in the same person's messages around it, but not one already in another bug ticket, and marks them taken", async () => {
  const { bugKey } = await import("../src/send/clickup-ticket.js");
  const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  const F = "1700001000.000100";
  const channel = [
    { ts: "1700000800.000100", user: "U2", text: "Old bug already filed" },
    { ts: "1700000900.000100", user: "U2", text: "Also the header is broken" }, // taken
    { ts: "1700000960.000100", user: "U2", text: "Checkout button does nothing" },
    { ts: F, user: "U2", text: "On iPhone 15, Safari" },
    { ts: "1700001050.000100", user: "U2", text: "Here is a screenshot", files: [{ name: "shot.png", mimetype: "image/png", size: 3, url_private_download: "https://files.slack.com/shot.png" }] },
    { ts: "1700001090.000100", user: "U3", text: "unrelated" },
  ];
  const fetchImpl = async (url) => {
    const u = String(url);
    if (u.includes("chat.getPermalink")) return json({ ok: true, permalink: "https://x.slack.com/archives/CWEB/p1700001000000100" });
    if (u.includes("conversations.history")) return json({ ok: true, messages: [...channel].reverse() });
    if (u.includes("conversations.replies")) return json({ ok: true, messages: [channel[3]] });
    if (u.includes("users.info")) return json({ ok: true, user: { real_name: "Sam Lee" } });
    if (u.startsWith("https://files.slack.com")) return new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { "content-type": "image/png" } });
    if (u.endsWith("/list/L1")) return json({ id: "L1", name: "Site Backlog", space: { id: "S1" }, statuses: [{ status: "backlog" }] });
    if (u.endsWith("/list/L1/field")) return json({ fields: FIELDS });
    if (u.endsWith("/list/L1/member")) return json({ members: [{ id: 21, username: "Sam Lee" }] });
    if (u.endsWith("/space/S1/tag")) return json({ tags: [{ name: "bug" }] });
    if (u.endsWith("/list/L1/task")) return json({ id: "T7", url: "https://app.clickup.com/t/T7" });
    if (u.includes("/attachment")) return json({ url: "https://cu/shot.png" });
    return json({});
  };
  let prompt = "";
  const askImpl = async ({ messages }) => {
    prompt = messages[0].content.map((b) => b.text ?? "").join("\n");
    return { refused: false, parsed: { name: "[Bug] Checkout button does nothing on iPhone", description: "## Request\nFix it.", openQuestions: [], fields: { typeOfRequest: null, taskCategory: null, rock: null, tactic: null, experimentType: null, experimentHypothesis: null, testingRequirements: null, deploymentNotes: null, testTargeting: null, designReferenceUrl: null, requestor: null, collaborators: [], priority: null, tags: [], dueDate: null } } };
  };
  const store = memStore();
  store.mem.set(bugKey(CH, "1700000900.000100"), { url: "https://app.clickup.com/t/OLD", name: "Header", at: "2026-12-10T00:00:00Z" });
  const posts = [];
  const env = { CLICKUP_TOKEN: "pk", SLACK_USER_TOKEN: "xoxp-1", SLACK_BOT_TOKEN: "xoxb-1" };
  const marked = [];
  const call = async (method, body) => {
    marked.push(body.timestamp);
    if (body.timestamp === F) {
      const e = new Error("already");
      e.slackError = "already_reacted";
      throw e;
    }
  };
  const out = await bugFromReaction({ channel: CH, ts: F, config, env, store, fetchImpl, askImpl, post: async (p) => posts.push(p), call, now: new Date("2026-12-11T15:00:00Z") });
  assert.deepEqual(marked.sort(), ["1700000960.000100", F, "1700001050.000100"].sort(), "✅ on the 🐛 message and each chained one, not the one in another ticket");
  assert.equal(out.marked, 3, "already marked counts as marked");

  assert.equal(out.status, "made");
  assert.match(prompt, /Checkout button does nothing/);
  assert.match(prompt, /Here is a screenshot/);
  assert.doesNotMatch(prompt, /header is broken/, "already in another bug ticket");
  assert.doesNotMatch(prompt, /unrelated/);
  assert.match(prompt, /Messages \[\d\], \[\d\] are Sam Lee's too/);
  assert.match(out.summary, /1 of 1 attached/, "the chained message's file comes too");
  assert.equal(posts.length, 2);
  assert.equal(posts[1].threadTs, F);

  // A 🐛 later on a chained message: no second ticket, no second reply.
  const later = await bugFromReaction({ channel: CH, ts: "1700000960.000100", config, env, store, fetchImpl, askImpl, post: async (p) => posts.push(p), call });
  assert.equal(later.status, "already");
  assert.equal(later.url, "https://app.clickup.com/t/T7");
  assert.equal(posts.length, 2);
});

test("a ✅ Slack refuses is told to Alex with the fix, and the ticket and reply stand", async () => {
  const { markCovered } = await import("../src/send/bug-reaction.js");
  const scopeErr = async () => {
    const e = new Error("missing_scope");
    e.slackError = "missing_scope";
    throw e;
  };
  assert.deepEqual(await markCovered({ channel: CH, tsList: ["1.0", "2.0", "1.0"], token: "x", config, call: scopeErr }), { marked: 0, failed: ["missing_scope", "missing_scope"] });

  const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  const store = memStore();
  const { bugKey } = await import("../src/send/clickup-ticket.js");
  // A ticket made earlier whose reply never went out: this run replies and marks.
  store.mem.set(bugKey(CH, "5.0"), { at: "2026-12-11T00:00:00Z", name: "[Bug] X", url: "https://app.clickup.com/t/T5", threadTs: "5.0", covered: ["5.0", "6.0"] });
  const posts = [];
  const out = await bugFromReaction({ channel: CH, ts: "5.0", config, env: { SLACK_BOT_TOKEN: "xoxb-1", CLICKUP_TOKEN: "pk" }, store, fetchImpl: async () => json({ ok: true }), post: async (p) => posts.push(p), call: scopeErr });
  assert.equal(out.replied, true);
  assert.equal(posts.length, 2);
  assert.equal(posts[0].channel, CH);
  assert.equal(posts[1].channel, "UALEX", "only Alex hears about it");
  assert.match(posts[1].text, /could not add ✅ to 2 of 2 messages.*missing_scope.*reactions:write/);
});

test("when the ticket fails after the ack, the thread is told so, not left hanging", async () => {
  const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  const fetchImpl = async (url) => {
    const u = String(url);
    if (u.includes("conversations.replies")) return json({ ok: true, messages: [{ ts: "8.0", user: "U2", text: "broken" }] });
    if (u.includes("conversations.history")) return json({ ok: true, messages: [] });
    if (u.includes("users.info")) return json({ ok: true, user: { real_name: "Sam Lee" } });
    if (u.includes("api.clickup.com")) return new Response("{}", { status: 500 });
    return json({ ok: true });
  };
  const posts = [];
  await assert.rejects(bugFromReaction({ channel: CH, ts: "8.0", config, env: { SLACK_BOT_TOKEN: "xoxb-1", CLICKUP_TOKEN: "pk" }, store: memStore(), fetchImpl, askImpl: async () => ({}), post: async (p) => posts.push(p), call: async () => {} }));
  assert.equal(posts.length, 2);
  assert.match(posts[0].text, /little minions/);
  assert.match(posts[1].text, /Something went wrong creating this ticket/);
  assert.equal(posts[1].threadTs, "8.0");
});

test("the ticket writer gets the page-code table, so kde pdp is the real page, never a guessed name", async () => {
  const { pageCodeLines } = await import("../src/send/clickup-ticket.js");
  assert.deepEqual(pageCodeLines([
    { code: "KDE-PDP", pages: ["/products/kids-enrichment-vitamin"] },
    { code: "ALL", layer: "sitewide", pages: [] },
    { code: "SALE", pages: ["/pages/sale*"] },
  ]), ["- KDE-PDP: https://firstday.com/products/kids-enrichment-vitamin", "- ALL: every page (site-wide)", "- SALE: /pages/sale*"]);

  const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  const fetchImpl = async (url) => {
    const u = String(url);
    if (u.includes("conversations.replies")) return json({ ok: true, messages: [{ ts: "9.0", user: "U2", text: "image off center on kde pdp" }] });
    if (u.includes("conversations.history")) return json({ ok: true, messages: [] });
    if (u.includes("users.info")) return json({ ok: true, user: { real_name: "Sam Lee" } });
    if (u.endsWith("/list/L1")) return json({ id: "L1", name: "Site Backlog", space: { id: "S1" }, statuses: [{ status: "backlog" }] });
    if (u.endsWith("/list/L1/field")) return json({ fields: FIELDS });
    if (u.endsWith("/list/L1/task")) return json({ id: "T3", url: "https://app.clickup.com/t/T3" });
    return json({ ok: true });
  };
  let prompt = "";
  const askImpl = async ({ messages }) => {
    prompt = messages[0].content.map((b) => b.text ?? "").join("\n");
    return { refused: false, parsed: { name: "[Bug] x", description: "x", openQuestions: [], fields: {} } };
  };
  const cfg = { ...config, intelligems: { pageCodes: { products: { KDE: { pdp: ["/products/kids-enrichment-vitamin"] }, TDK: { pdp: ["/products/teens-kickstart-vitamin"] }, TRMV: { pdp: ["/products/the-no-junk-toddlers-multivitamin"] } } } } };
  await bugFromReaction({ channel: CH, ts: "9.0", config: cfg, env: { SLACK_BOT_TOKEN: "xoxb-1", CLICKUP_TOKEN: "pk" }, store: memStore(), fetchImpl, askImpl, post: async () => {}, call: async () => {} });
  assert.match(prompt, /- KDE-PDP: https:\/\/firstday\.com\/products\/kids-enrichment-vitamin/);
  assert.match(prompt, /- TRMV-PDP: https:\/\/firstday\.com\/products\/the-no-junk-toddlers-multivitamin/);
  assert.match(prompt, /KDE-TDK-TRMV-PDP is the KDE, TDK and TRMV PDPs, the three core multivitamin product pages/);
  assert.match(prompt, /never expand it into a name/);
});

test("🆕 (:new:) on a message in the channel is a feature request; it can be turned off alone", () => {
  assert.deepEqual(bugReactionTarget(reaction({ reaction: "new" }), config), { channel: CH, ts: "1700000100.0001", kind: "feature" });
  const off = { clickup: { bugFromReaction: { ...config.clickup.bugFromReaction, featureReaction: null } } };
  assert.equal(bugReactionTarget(reaction({ reaction: "new" }), off), null);
  assert.equal(bugReactionTarget(reaction(), off).kind, "bug", "🐛 still works");
});

test("a 🆕 hands off as kind feature, and the same message cannot then become a second ticket by 🐛", async () => {
  const store = memStore();
  const sent = [];
  const fetchImpl = async (url, opts) => (sent.push(JSON.parse(opts.body)), new Response("", { status: 202 }));
  const env = { URL: "https://x", DASHBOARD_COOKIE_SECRET: "s" };
  assert.equal(await handleBugReaction({ event: reaction({ reaction: "new" }), config, store, env, fetchImpl }), "handed_off");
  assert.equal(await handleBugReaction({ event: reaction(), config, store, env, fetchImpl }), "duplicate");
  assert.deepEqual(sent, [{ kind: "feature", channel: CH, ts: "1700000100.0001" }]);
});

test("the feature reply carries the link and asks what to build, not how to recreate", () => {
  const t = featureReplyText({ url: "https://app.clickup.com/t/T8", name: "[Feature] Size chart" });
  assert.match(t, /^I made a ticket for this feature request: <https:\/\/app\.clickup\.com\/t\/T8\|\[Feature\] Size chart>/);
  assert.match(t, /what it should do, where on the site, and why it matters/);
  assert.doesNotMatch(t, /recreate|bug/i);
  assert.match(t, /click the bell :bell:/);
  assert.match(t, /Thanks!$/);
});

test("end to end: a 🆕 files a New Feature Request for the author, never Bug, and says 🆕 in the thread", async () => {
  const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  const M = "1700003000.000100";
  const fields = FIELDS.map((f) => (f.id === "f-type" ? { ...f, type_config: { options: [...f.type_config.options, { id: "o-feat", name: "New Feature Request" }] } } : f));
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    const u = String(url);
    calls.push([`${opts.method ?? "GET"} ${u.replace(/\?.*/, "")}`, opts.body]);
    if (u.includes("chat.getPermalink")) return json({ ok: true, permalink: "https://x.slack.com/archives/CWEB/p1700003000000100" });
    if (u.includes("conversations.replies")) return json({ ok: true, messages: [{ ts: M, user: "U2", text: "Can we add a size chart to the TDK PDP?" }] });
    if (u.includes("conversations.history")) return json({ ok: true, messages: [] });
    if (u.includes("users.info")) return json({ ok: true, user: { real_name: "Sam Lee" } });
    if (u.endsWith("/list/L1")) return json({ id: "L1", name: "Site Backlog", space: { id: "S1" }, statuses: [{ status: "backlog" }] });
    if (u.endsWith("/list/L1/field")) return json({ fields });
    if (u.endsWith("/list/L1/member")) return json({ members: [{ id: 21, username: "Sam Lee" }] });
    if (u.endsWith("/space/S1/tag")) return json({ tags: [{ name: "bug" }, { name: "idea" }] });
    if (u.endsWith("/list/L1/task")) return json({ id: "T8", url: "https://app.clickup.com/t/T8" });
    return json({});
  };
  let prompt = "";
  const askImpl = async ({ messages }) => {
    prompt = messages[0].content.map((b) => b.text ?? "").join("\n");
    // The model reaches for Bug; code overrides the type, drops the Bug tactic and the bug tag.
    return { refused: false, parsed: { name: "[Feature] Size chart on the TDK PDP", description: "## Request\nAdd it.", openQuestions: ["Which sizes?"], fields: { typeOfRequest: "Bug", taskCategory: null, rock: null, tactic: "Bug", experimentType: null, experimentHypothesis: null, testingRequirements: null, deploymentNotes: null, testTargeting: null, designReferenceUrl: null, requestor: null, collaborators: [], priority: null, tags: ["bug", "idea"], dueDate: null } } };
  };
  const posts = [];
  const store = memStore();
  const out = await bugFromReaction({ channel: CH, ts: M, kind: "feature", config, env: { CLICKUP_TOKEN: "pk", SLACK_USER_TOKEN: "xoxp-1", SLACK_BOT_TOKEN: "xoxb-1" }, store, fetchImpl, askImpl, post: async (p) => posts.push(p), call: async () => {}, now: new Date("2026-12-14T15:00:00Z") });
  assert.equal(out.status, "made");
  assert.match(prompt, /A 🆕 reaction marked message \[1\] \(by Sam Lee\) as a new feature request/);
  assert.doesNotMatch(prompt, /🐛/);
  assert.match(out.summary, /Type of Request: New Feature Request/);
  assert.match(out.summary, /Requestor: Sam Lee/);
  assert.doesNotMatch(out.summary, /ECOM TACTIC: Bug/);
  assert.match(out.summary, /Tags:\* idea$/m, "no bug tag on a feature");
  const created = JSON.parse(calls.find(([c]) => c.endsWith("/list/L1/task"))[1]);
  assert.match(created.markdown_content, /after a 🆕 reaction in #web-issues-and-requests/);
  assert.equal(posts.length, 2);
  assert.match(posts[0].text, /^🆕 Got it!.*no need to 🆕 those too/);
  assert.match(posts[1].text, /I made a ticket for this feature request: <https:\/\/app\.clickup\.com\/t\/T8\|/);
  const audit = [...store.mem.entries()].find(([k]) => k.startsWith("clickup/writes/"))[1];
  assert.equal(audit.actor, "slack-feature-reaction");
});

test("a failed 🆕 is told to Alex with 🆕, not 🐛", async () => {
  const posts = [];
  await tellAlexBugFailed({ err: new Error("boom"), kind: "feature", config, env: { SLACK_BOT_TOKEN: "xoxb-1" }, post: async (m) => posts.push(m) });
  assert.match(posts[0].text, /^A 🆕 in #web-issues-and-requests did not become a ticket: boom\n.*Take the 🆕 off/);
});

test("a 🐛 or 🆕 in a thread that already has a ticket adds the message to it as a comment, files and all, and makes no new ticket", async () => {
  // Alex, 2026-12-15: "when a comment is on an existing thread that was already created a
  // ticket for that comment should just get logged as a comment in the existing ticket".
  const { bugKey, threadTicket } = await import("../src/send/clickup-ticket.js");
  const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  const ROOT = "1700000000.0001";
  const FIRST = "1700000100.0001";
  const LATER = "1700000500.0001";
  const thread = [
    { ts: ROOT, user: "U1", text: "Weekly site check thread" },
    { ts: FIRST, thread_ts: ROOT, user: "U2", text: "The cart drawer does not open on iPhone" },
    { ts: LATER, thread_ts: ROOT, user: "U3", text: "Also broken on Android", files: [{ name: "android.png", mimetype: "image/png", size: 3, url_private_download: "https://files.slack.com/android.png" }] },
    { ts: "1700000560.0001", thread_ts: ROOT, user: "U3", text: "Chrome 120" },
  ];
  const calls = [];
  const bodies = {};
  const fetchImpl = async (url, opts = {}) => {
    const u = String(url);
    calls.push(`${opts.method ?? "GET"} ${u.replace(/\?.*/, "")}`);
    if (typeof opts.body === "string") bodies[u] = JSON.parse(opts.body);
    if (u.includes("chat.getPermalink")) return json({ ok: true, permalink: "https://x.slack.com/archives/CWEB/p1700000500000100" });
    if (u.includes("conversations.replies")) return json({ ok: true, messages: thread });
    if (u.includes("users.info")) return json({ ok: true, user: { real_name: "Pat Kim" } });
    if (u.includes("files.slack.com")) return new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { "content-type": "image/png" } });
    if (u.endsWith("/task/T9/attachment")) return json({ url: "https://cdn.clickup/android.png" });
    return json({});
  };
  const store = memStore();
  const made = { at: "2026-12-11T15:00:00Z", name: "[Bug] Cart drawer", url: "https://app.clickup.com/t/T9", taskId: "T9", threadTs: ROOT, covered: [FIRST], repliedAt: "2026-12-11T15:01:00Z" };
  await store.backend.set(bugKey(CH, FIRST), made);
  // A claim alone (a ticket still being made) is not a ticket.
  await store.backend.set(bugClaimKey(CH, ROOT), { at: "x" });
  assert.equal(await threadTicket(memStore(), CH, ROOT, thread), null);

  const posts = [];
  const post = async (m) => posts.push(m);
  const reacts = [];
  const call = async (method, body) => reacts.push([method, body]);
  const askImpl = async () => assert.fail("no ticket is drafted");
  const env = { CLICKUP_TOKEN: "pk", SLACK_USER_TOKEN: "xoxp-1", SLACK_BOT_TOKEN: "xoxb-1" };
  const out = await bugFromReaction({ channel: CH, ts: LATER, kind: "feature", config, env, store, fetchImpl, askImpl, post, call });

  assert.equal(out.status, "commented");
  assert.equal(out.url, "https://app.clickup.com/t/T9");
  assert.ok(!calls.some((c) => c.endsWith("/list/L1/task")), "no new ticket");
  assert.ok(calls.includes("POST https://api.clickup.com/api/v2/task/T9/attachment"), "the file goes on the ticket");
  const comment = bodies["https://api.clickup.com/api/v2/task/T9/comment"];
  assert.ok(comment, "a comment on the thread's ticket");
  assert.match(comment.comment_text, /^Added by Claude after a 🆕 reaction in #web-issues-and-requests/);
  assert.match(comment.comment_text, /Pat Kim, .*:\nAlso broken on Android\nFiles: android\.png/);
  assert.match(comment.comment_text, /Chrome 120/, "the same person's next message comes with it");
  assert.doesNotMatch(comment.comment_text, /cart drawer does not open/, "not what the ticket already has");
  assert.match(comment.comment_text, /1 of 1 file attached to the ticket/);
  assert.equal(comment.notify_all, false);

  assert.equal(posts.length, 1, "no 'creating your ticket' ack, just the reply");
  assert.equal(posts[0].threadTs, ROOT);
  assert.match(posts[0].text, /already has a ticket, so I added this to it as a comment instead of making a new one: <https:\/\/app\.clickup\.com\/t\/T9\|\[Bug\] Cart drawer>/);
  assert.deepEqual(reacts.map((r) => r[1].timestamp), [LATER, "1700000560.0001"], "✅ on the message and its chain");
  assert.equal((await store.backend.get(bugKey(CH, LATER))).commented, true);
  assert.ok([...store.mem.keys()].some((k) => /^clickup\/writes\/.*-comment\.json$/.test(k)), "the write is audited");

  // The same reaction again (a retry) does nothing more.
  const again = await bugFromReaction({ channel: CH, ts: LATER, kind: "feature", config, env, store, fetchImpl, askImpl, post, call });
  assert.equal(again.status, "already");
  assert.equal(posts.length, 1);
});
