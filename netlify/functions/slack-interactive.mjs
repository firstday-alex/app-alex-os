// Slack's interactivity endpoint. Five kinds of click land here.
//
// "Add ECOM reminder", the message shortcut (callback id ecom_reminder): opens a form filled
// from the message, and its submission adds a ClickUp reminder linked to that message
// (src/send/reminder-command.js). Alex only.
//
// "Create ClickUp ticket", the message shortcut (callback id clickup_ticket): turns the
// whole thread, files included, into a Site Backlog ticket (src/send/clickup-ticket.js).
// Alex only. Handed to a background function; Alex gets an ephemeral reply with the link.
//
// "Save to daily notes", the message shortcut: saves the message to the Daily Speech's
// notes (src/send/slack-notes.js). Alex only.
//
// "Ask for recommendation". Slack expects an acknowledgement within three seconds and an
// Anthropic call takes longer, so this verifies the signature, hands off to the
// background function, and acknowledges. The answer arrives in the thread when ready.
//
// Triage: Done, Snooze, Not a problem. Written straight to the flag ledger, the same
// write the dashboard makes, and the button row is replaced in the message with what was
// done and by whom. Only Alex can triage: the readout is Alex's queue, and a teammate
// clearing a flag about their own work would defeat it. A click from anyone else is
// logged and otherwise ignored, with no reply: the system only communicates with Alex.

import { loadConfig } from "../../src/config.js";
import { createLogger } from "../../src/lib/logger.js";
import { Store } from "../../src/lib/storage.js";
import { dateKey } from "../../src/lib/time.js";
import { FlagLedger, keyForRef } from "../../src/store/flag-ledger.js";
import { SLACK_TRIAGE } from "../../src/render/report.js";
import { verifySlackSignature, IDENTITY_LINE } from "../../src/send/slack.js";
import { handleSaveShortcut, SAVE_NOTE_CALLBACK, whoFields, messageLink } from "../../src/send/slack-notes.js";
import { TICKET_CALLBACK, threadOf, handOffTicket } from "../../src/send/clickup-ticket.js";
import { REMINDER_CALLBACK, REMINDER_VIEW, handleReminderShortcut, handleReminderSubmission } from "../../src/send/reminder-command.js";

/** Replies through the response_url, the only way a block action can change its message. */
async function respond(payload, body, logger) {
  if (!payload.response_url) return;
  try {
    await fetch(payload.response_url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(2500),
    });
  } catch (err) {
    logger.warn("slack.respond_failed", { err });
  }
}

const ephemeral = (text) => ({ response_type: "ephemeral", replace_original: false, text: `${IDENTITY_LINE} ${text}` });

export async function handleTriage({ payload, action, config, store, logger, respondImpl = respond }) {
  const user = payload.user?.id ?? null;
  const alex = config.people?.alex?.slackUserId ?? null;
  // Without Alex's id there is no telling who clicked, so nobody can triage.
  if (!alex) {
    logger.warn("triage.alex_slack_id_unset", { user });
    return { ok: false, reason: "alex_unset" };
  }
  if (user !== alex) {
    logger.info("triage.ignored_other_user", { user });
    return { ok: false, reason: "not_alex" };
  }

  const ledger = new FlagLedger(store.backend, logger);
  const key = keyForRef(action.value, Object.keys((await ledger.read()).entries));
  if (!key) {
    await respondImpl(payload, ephemeral("That flag is no longer raised, so there is nothing to mark."), logger);
    return { ok: false, reason: "not_raised" };
  }

  const t = SLACK_TRIAGE[action.action_id];
  const entry = await ledger.setTriage(key, { status: t.status, workingDays: t.workingDays }, {
    today: dateKey(new Date(), config.system.timezone),
    workingWeekdays: config.system.schedule?.workingWeekdays,
    by: `slack:${user}`,
  });
  logger.info("triage.from_slack", { key, status: t.status });

  const label = t.status === "snoozed" ? `Snoozed until ${entry.triage.until}` : t.label;
  const blocks = (payload.message?.blocks ?? []).map((b) =>
    b.block_id === action.block_id
      ? { type: "context", block_id: b.block_id, elements: [{ type: "mrkdwn", text: `:white_check_mark: ${label} by <@${user}>. Undo on the dashboard.` }] }
      : b,
  );
  await respondImpl(payload, { replace_original: true, text: payload.message?.text ?? "Turnpups readout", blocks }, logger);
  return { ok: true, key, entry };
}

async function handOff(payload, logger) {
  return handOffTo("advisor-background", payload, logger);
}

async function handOffTo(fn, payload, logger) {
  const base = process.env.URL ?? process.env.DEPLOY_PRIME_URL ?? "http://localhost:8888";
  const response = await fetch(`${base}/.netlify/functions/${fn}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-mos-internal": process.env.DASHBOARD_COOKIE_SECRET ?? "" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(5000),
  });
  logger.info("slack.handed_off", { fn, status: response.status });
  if (!response.ok && response.status !== 202) throw new Error(`${fn} answered HTTP ${response.status}`);
}

export default async (req) => {
  const logger = createLogger({ base: { fn: "slack-interactive" } });
  const rawBody = await req.text();

  const verified = verifySlackSignature({
    signingSecret: process.env.SLACK_SIGNING_SECRET,
    signature: req.headers.get("x-slack-signature"),
    timestamp: req.headers.get("x-slack-request-timestamp"),
    rawBody,
  });
  if (!verified.ok) {
    logger.warn("slack.signature_rejected", { reason: verified.reason });
    return new Response("forbidden", { status: 403 });
  }

  let payload;
  try {
    payload = JSON.parse(new URLSearchParams(rawBody).get("payload") ?? "{}");
  } catch {
    return new Response("bad payload", { status: 400 });
  }

  const action = (payload.actions ?? [])[0];
  const config = loadConfig();

  // "Add ECOM reminder": the form, then the reminder. Alex only; anyone else gets nothing.
  if (payload.type === "message_action" && payload.callback_id === REMINDER_CALLBACK) {
    try {
      await handleReminderShortcut({ payload, config, logger, link: messageLink(payload) });
    } catch (err) {
      logger.error("reminder.shortcut_failed", { err });
      if (payload.user?.id === config.people?.alex?.slackUserId) await respond(payload, ephemeral(`I could not open the reminder form: ${err.message}`), logger);
    }
    return new Response("", { status: 200 });
  }
  if (payload.type === "view_submission" && payload.view?.callback_id === REMINDER_VIEW) {
    try {
      const body = await handleReminderSubmission({ payload, config, store: await Store.open({ config, logger }), logger });
      return body ? new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } }) : new Response("", { status: 200 });
    } catch (err) {
      logger.error("reminder.submit_failed", { err });
      return new Response(JSON.stringify({ response_action: "errors", errors: { text: `Not added: ${err.message}`.slice(0, 150) } }), { status: 200, headers: { "content-type": "application/json" } });
    }
  }

  // "Create ClickUp ticket": Alex only; anyone else gets no reply at all.
  if (payload.type === "message_action" && payload.callback_id === TICKET_CALLBACK) {
    const alexId = config.people?.alex?.slackUserId ?? null;
    if (!alexId || payload.user?.id !== alexId) {
      logger.info("ticket.shortcut_ignored", whoFields(payload.user?.id, config, payload.enterprise?.id));
      return new Response("", { status: 200 });
    }
    const thread = threadOf(payload);
    if (!thread) {
      await respond(payload, ephemeral("I could not tell which thread that was."), logger);
      return new Response("", { status: 200 });
    }
    const root = { ...payload, message: { ts: thread.ts } };
    try {
      await handOffTicket({ ...thread, link: messageLink(root), responseUrl: payload.response_url ?? null }, { logger });
      await respond(payload, ephemeral("Reading the thread and its files to make a Site Backlog ticket. I'll reply here with the link in a minute."), logger);
    } catch (err) {
      logger.error("ticket.handoff_failed", { err });
      await respond(payload, ephemeral(`I could not start that ticket: ${err.message}`), logger);
    }
    return new Response("", { status: 200 });
  }

  // Every other message shortcut on this app saves a note, whatever its callback id, so
  // one renamed in the Slack app still works rather than going silent.
  if (payload.type === "message_action") {
    logger.info("slack.shortcut_received", { callbackId: payload.callback_id, expected: SAVE_NOTE_CALLBACK, ...whoFields(payload.user?.id, config, payload.enterprise?.id) });
    try {
      const store = await Store.open({ config, logger });
      const body = await handleSaveShortcut({ payload, config, backend: store.backend, token: process.env.SLACK_BOT_TOKEN, logger });
      if (body) await respond(payload, body, logger);
    } catch (err) {
      logger.error("notes.shortcut_failed", { err });
      if (payload.user?.id && payload.user.id === config.people?.alex?.slackUserId) await respond(payload, ephemeral(`I could not save that: ${err.message}`), logger);
    }
    return new Response("", { status: 200 });
  }

  // Every button here is Alex's. Anyone else's click gets no reply at all, because the
  // system only communicates with Alex.
  const alex = config.people?.alex?.slackUserId ?? null;
  if (payload.type === "block_actions" && (!alex || payload.user?.id !== alex)) {
    logger.info("slack.click_ignored", { user: payload.user?.id ?? null, action: action?.action_id ?? null, alexIdSet: Boolean(alex) });
    return new Response("", { status: 200 });
  }

  if (payload.type === "block_actions" && SLACK_TRIAGE[action?.action_id]) {
    try {
      await handleTriage({ payload, action, config, store: await Store.open({ config, logger }), logger });
    } catch (err) {
      logger.error("triage.failed", { err });
      await respond(payload, ephemeral(`I could not save that: ${err.message}`), logger);
    }
    return new Response("", { status: 200 });
  }
  if (payload.type !== "block_actions" || action?.action_id !== "ask_advisor") {
    return new Response("", { status: 200 });
  }

  logger.info("advisor.button_clicked", { flagId: action.value, clickedBy: payload.user?.id ?? null });

  try {
    await handOff(
      {
        flagId: action.value,
        channel: payload.channel?.id ?? null,
        threadTs: payload.message?.thread_ts ?? payload.message?.ts ?? null,
        clickedBy: payload.user?.id ?? null,
      },
      logger,
    );
  } catch (err) {
    logger.error("advisor.handoff_failed", { err });
    return new Response(
      JSON.stringify({ response_type: "ephemeral", text: `${IDENTITY_LINE} I could not start that recommendation: ${err.message}` }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }

  return new Response(
    JSON.stringify({
      response_type: "ephemeral",
      text: `${IDENTITY_LINE} Working on that recommendation. It will land in this thread.`,
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
};
