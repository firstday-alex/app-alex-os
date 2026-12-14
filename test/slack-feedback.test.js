import { createHmac } from "node:crypto";
import assert from "node:assert/strict";
import { test } from "node:test";

import { handleSlackEvent } from "../netlify/functions/slack-events.mjs";
import { handleFeedback } from "../src/agents/learning-skill.js";
import { loadConfig } from "../src/config.js";

const config = loadConfig();
const owner = config.people.alex.slackUserId;
const readout = "CREADOUT";
const parent = `${Date.parse("2026-12-11T14:00:00Z") / 1000}.000001`;
const unrelated = `${Date.parse("2026-12-11T14:00:00Z") / 1000}.000002`;
const env = {
  SLACK_SIGNING_SECRET: "test-secret",
  SLACK_READOUT_CHANNEL: readout,
  URL: "https://example.invalid",
};
const reply = {
  type: "message", user: owner, channel: readout,
  thread_ts: parent, ts: "1797264000.000100", text: "Please change this threshold.",
};

function request(event, secret = env.SLACK_SIGNING_SECRET) {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const body = JSON.stringify({ type: "event_callback", event });
  const signature = createHmac("sha256", secret).update(`v0:${timestamp}:${body}`).digest("hex");
  return new Request(`${env.URL}/.netlify/functions/slack-events`, {
    method: "POST", body,
    headers: { "x-slack-signature": `v0=${signature}`, "x-slack-request-timestamp": timestamp },
  });
}

function fixture(receipt = { channel: readout, ts: parent }) {
  const jobs = [];
  const dates = [];
  const keys = new Map();
  let storeOpens = 0;
  const options = {
    env,
    openStore: async () => {
      storeOpens += 1;
      return {
        wasSent: async (date) => (dates.push(date), receipt),
        backend: { get: async (key) => keys.get(key), set: async (key, value) => keys.set(key, value) },
      };
    },
    fetchImpl: async (url, { body }) => {
      jobs.push({ url, payload: JSON.parse(body) });
      return new Response("", { status: 202 });
    },
  };
  return { options, jobs, dates, keys, opens: () => storeOpens };
}

test("Slack authenticates first and silently ignores owner replies in all other channels", async () => {
  const f = fixture();
  assert.equal((await handleSlackEvent(request(reply, "wrong-secret"), f.options)).status, 403);
  for (const channel of [config.system.slack.standup.channelId, "COTHER", "DDIRECT"]) {
    assert.equal((await handleSlackEvent(request({ ...reply, channel }), f.options)).status, 200);
  }
  assert.equal(f.opens(), 0);
  assert.deepEqual(f.jobs, []);
});

test("owner and configured channel are required; bots, edits and top-level messages are ignored", async () => {
  const f = fixture();
  for (const overrides of [
    { user: "UOTHER" }, { bot_id: "BOTHER" }, { subtype: "message_changed" },
    { thread_ts: undefined }, { thread_ts: "invalid" }, { text: "  " },
  ]) {
    assert.equal((await handleSlackEvent(request({ ...reply, ...overrides }), f.options)).status, 200);
  }
  const noChannel = { ...f.options, env: { ...env, SLACK_READOUT_CHANNEL: "" } };
  assert.equal((await handleSlackEvent(request(reply), noChannel)).status, 200);
  assert.equal(f.opens(), 0);
});

test("only the saved official readout parent is eligible, even within the readout channel", async () => {
  const f = fixture();
  assert.equal((await handleSlackEvent(request({ ...reply, thread_ts: unrelated }), f.options)).status, 200);
  assert.deepEqual(f.jobs, []);
  assert.equal(f.keys.size, 0);
  for (const receipt of [null, { ts: parent, channel: "COTHER" }]) {
    const missing = fixture(receipt);
    assert.equal((await handleSlackEvent(request(reply), missing.options)).status, 200);
    assert.deepEqual(missing.jobs, []);
  }
});

test("an owner reply on an earlier official readout hands off once across retries", async () => {
  const f = fixture();
  for (let i = 0; i < 2; i += 1) {
    assert.equal((await handleSlackEvent(request(reply), f.options)).status, 200);
  }
  assert.deepEqual(f.dates, ["2026-12-11", "2026-12-11"]);
  assert.equal(f.jobs.length, 1);
  assert.match(f.jobs[0].url, /learning-background$/);
  assert.deepEqual(f.jobs[0].payload.feedback, {
    text: reply.text, user: owner, channel: readout, ts: reply.ts, threadTs: parent,
  });
});

test("the bug reaction still reaches the separate ticket handler", async () => {
  const f = fixture();
  const channel = config.clickup.bugFromReaction.channelId;
  const event = { type: "reaction_added", user: "UTEAM", reaction: "bug", item: { type: "message", channel, ts: parent } };
  assert.equal((await handleSlackEvent(request(event), f.options)).status, 200);
  assert.equal(f.jobs.length, 1);
  assert.match(f.jobs[0].url, /slack-ticket-background$/);
  assert.deepEqual(f.jobs[0].payload, { kind: "bug", channel, ts: parent });
});

test("non-actionable feedback is silent, even on a genuine readout", async () => {
  const result = await handleFeedback({
    feedback: { text: "Thanks", channel: readout, threadTs: parent },
    config, env: { SLACK_BOT_TOKEN: "fake-token" },
    propose: async () => ({ actionable: false, reasoning: "Thank-you only" }),
    fetchImpl: async () => assert.fail("must not post a no-op reply"),
  });
  assert.deepEqual(result, { proposed: false, reason: "Thank-you only" });
});
