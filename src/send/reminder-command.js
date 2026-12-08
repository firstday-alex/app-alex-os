// Adding a ClickUp reminder from Slack (Alex, 2026-12-08: "i need an app in slack to add
// reminder for me /ecom-reminder-alex with slack link to message (may be a thread)"). Two ways
// in, both Alex only; anyone else gets no reply, because the system only talks to Alex:
//
//   Message shortcut "Add ECOM reminder" (callback ecom_reminder), on any message, in a
//   thread or not: opens a form filled with the message's text, About (who, as title
//   initials), Due and Check-in. Saved with the Slack Ref Link to that exact message.
//
//   /ecom-reminder-alex <text> [message link] [due:<when>] [check:<when>]
//   Slack does not tell a slash command which thread it was typed in, so a link to a
//   message is pasted, or the shortcut is used. <when> is today, tomorrow, mon..sun (the
//   next one), 12/15 or 2026-12-15. Initials typed first ("BT: ...") say who it is about.
//
// The reminder goes to the ClickUp reminders list through createReminder: no assignees,
// nobody notified. Every reply says it is from Claude.

import { IDENTITY_LINE, slackCall } from "./slack.js";
import { createReminder } from "./clickup-reminder.js";

export const REMINDER_CALLBACK = "ecom_reminder";
export const REMINDER_VIEW = "ecom_reminder_view";

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const iso = (d) => d.toISOString().slice(0, 10);
const atNoon = (key) => new Date(`${key}T12:00:00Z`);

/** A date word as YYYY-MM-DD from `today`, or null when it is not one. */
export function resolveDay(word, today) {
  const w = String(word ?? "").trim().toLowerCase();
  const base = atNoon(today);
  const plus = (n) => iso(new Date(base.getTime() + n * 86400000));
  if (w === "today") return today;
  if (w === "tomorrow" || w === "tmrw") return plus(1);
  const dow = DAYS.findIndex((d) => w.startsWith(d) && w.length <= 9);
  if (dow >= 0) {
    const diff = (dow - base.getUTCDay() + 7) % 7 || 7;
    return plus(diff);
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(w)) return w;
  const md = w.match(/^(\d{1,2})\/(\d{1,2})$/);
  if (md) {
    const year = Number(today.slice(0, 4));
    let key = `${year}-${md[1].padStart(2, "0")}-${md[2].padStart(2, "0")}`;
    if (key < today) key = `${year + 1}-${key.slice(5)}`;
    return Number.isNaN(Date.parse(key)) ? null : key;
  }
  return null;
}

/** A Slack message link, kept whole (a reply's link carries ?thread_ts=). */
const LINK = /<?(https:\/\/[a-z0-9-]+(?:\.enterprise)?\.slack\.com\/archives\/[A-Z0-9]+\/p\d{16}(?:\?[^\s|>]*)?)(?:\|[^>]*)?>?/i;

/** The command's text split into the reminder, the message link, and dates. */
export function parseReminderText(raw, { today }) {
  let text = String(raw ?? "");
  const link = text.match(LINK)?.[1] ?? null;
  if (link) text = text.replace(LINK, " ");
  const out = { link, due: null, checkIn: null, problems: [] };
  text = text.replace(/\b(due|check|checkin|check-in):\s*(\S+)/gi, (_, which, when) => {
    const day = resolveDay(when, today);
    if (!day) out.problems.push(`I did not understand "${which}:${when}". Use today, tomorrow, mon..sun, 12/15 or 2026-12-15.`);
    else if (/^due$/i.test(which)) out.due = day;
    else out.checkIn = day;
    return " ";
  });
  out.text = cleanSlackText(text);
  return out;
}

/** Slack's markup as plain text: <url|label> as label, <@U…|name> as @name. */
export function cleanSlackText(text) {
  return String(text ?? "")
    .replace(/<@[UW][A-Z0-9]+\|([^>]+)>/g, "@$1")
    .replace(/<@[UW][A-Z0-9]+>/g, "@someone")
    .replace(/<#[A-Z0-9]+\|([^>]+)>/g, "#$1")
    .replace(/<(https?:[^|>]+)\|([^>]+)>/g, "$2")
    .replace(/<(https?:[^>]+)>/g, "$1")
    .replace(/<!(here|channel|everyone)>/g, "@$1")
    .replace(/\s+/g, " ")
    .trim();
}

const isAlex = (userId, config) => Boolean(config.people?.alex?.slackUserId) && userId === config.people.alex.slackUserId;
const say = (text) => ({ response_type: "ephemeral", text: `${IDENTITY_LINE} ${text}` });
const todayIn = (config, now) => new Intl.DateTimeFormat("en-CA", { timeZone: config.system?.timezone ?? "UTC" }).format(now);

/** /ecom-reminder-alex. Returns the ephemeral reply, or null for anyone but Alex. */
export async function handleReminderCommand({ params, config, store, logger, create = createReminder, now = new Date() }) {
  if (!isAlex(params.get("user_id"), config)) {
    logger?.info?.("reminder.command_ignored", {});
    return null;
  }
  const command = params.get("command") || "/ecom-reminder-alex";
  const parsed = parseReminderText(params.get("text"), { today: todayIn(config, now) });
  if (parsed.problems.length) return say(parsed.problems.join(" "));
  if (!parsed.text) {
    return say(`Write the reminder after the command: ${command} BT: check the 90 day test <message link> due:fri check:mon. For a message or thread, ⋯ → Add ECOM reminder on it fills this in for you.`);
  }
  try {
    const made = await create({ config, store, logger, text: parsed.text, due: parsed.due, checkIn: parsed.checkIn, slackRef: parsed.link, now });
    const bits = [parsed.due ? `due ${parsed.due}` : "", parsed.checkIn ? `check in ${parsed.checkIn}` : "", parsed.link ? "linked to the message" : "no message link"].filter(Boolean).join(", ");
    return say(`Added to your ClickUp reminders: <${made.url}|${made.name}> (${bits}). Nobody is assigned.`);
  } catch (err) {
    logger?.warn?.("reminder.command_failed", { err });
    return say(`I could not add that: ${err.message}`);
  }
}

/** The form the shortcut opens, filled from the message. */
export function reminderModal({ text, link, config }) {
  const people = [...(config.people?.team ?? [])].map((p) => p.name).filter((n) => n && n !== config.people?.alex?.name);
  const opt = (label, value) => ({ text: { type: "plain_text", text: label.slice(0, 75) }, value });
  return {
    type: "modal",
    callback_id: REMINDER_VIEW,
    private_metadata: JSON.stringify({ link }),
    title: { type: "plain_text", text: "ECOM reminder" },
    submit: { type: "plain_text", text: "Add to ClickUp" },
    close: { type: "plain_text", text: "Cancel" },
    blocks: [
      { type: "context", elements: [{ type: "mrkdwn", text: `:robot_face: _Claude, the Turnpups MOS bot, adds this to your ClickUp reminders. Nobody is assigned or notified._` }] },
      { type: "input", block_id: "text", label: { type: "plain_text", text: "Reminder" }, element: { type: "plain_text_input", action_id: "v", multiline: true, max_length: 400, initial_value: String(text ?? "").slice(0, 400) } },
      { type: "input", block_id: "who", optional: true, label: { type: "plain_text", text: "About (initials in the title)" }, element: { type: "static_select", action_id: "v", placeholder: { type: "plain_text", text: "Just me" }, options: [opt("Just me", "-"), ...people.map((n) => opt(n, n))] } },
      { type: "input", block_id: "due", optional: true, label: { type: "plain_text", text: "Due" }, element: { type: "datepicker", action_id: "v" } },
      { type: "input", block_id: "check", optional: true, label: { type: "plain_text", text: "Check in" }, element: { type: "datepicker", action_id: "v" } },
      { type: "context", elements: [{ type: "mrkdwn", text: link ? `Slack link: ${link}` : "No message link could be made for this message." }] },
    ],
  };
}

/** The shortcut: opens the form. Alex only. */
export async function handleReminderShortcut({ payload, config, logger, token = process.env.SLACK_BOT_TOKEN, link, call = slackCall }) {
  if (!isAlex(payload.user?.id, config)) {
    logger?.info?.("reminder.shortcut_ignored", {});
    return { ok: false, reason: "not_alex" };
  }
  const text = cleanSlackText(payload.message?.text ?? "");
  await call("views.open", { trigger_id: payload.trigger_id, view: reminderModal({ text, link, config }) }, { token, logger, config: { system: { http: { maxAttempts: 1, timeoutMs: 2500 } } } });
  return { ok: true };
}

/** The form saved: makes the reminder and shows its link in the form, or says what to fix. */
export async function handleReminderSubmission({ payload, config, store, logger, create = createReminder, now = new Date() }) {
  if (!isAlex(payload.user?.id, config)) return null;
  const v = payload.view?.state?.values ?? {};
  const text = String(v.text?.v?.value ?? "").trim();
  const whoRaw = v.who?.v?.selected_option?.value ?? "-";
  const due = v.due?.v?.selected_date ?? null;
  const checkIn = v.check?.v?.selected_date ?? null;
  let link = null;
  try {
    link = JSON.parse(payload.view?.private_metadata ?? "{}").link ?? null;
  } catch {
    link = null;
  }
  const today = todayIn(config, now);
  const errors = {};
  if (!text) errors.text = "Write what to remember.";
  if (due && due < today) errors.due = "Pick today or later.";
  if (checkIn && checkIn < today) errors.check = "Pick today or later.";
  if (Object.keys(errors).length) return { response_action: "errors", errors };
  try {
    const made = await create({ config, store, logger, text, who: whoRaw === "-" ? "" : whoRaw, due, checkIn, slackRef: link, now });
    return {
      response_action: "update",
      view: {
        type: "modal",
        title: { type: "plain_text", text: "ECOM reminder" },
        close: { type: "plain_text", text: "Done" },
        blocks: [
          { type: "section", text: { type: "mrkdwn", text: `:white_check_mark: Added to your ClickUp reminders: <${made.url}|${made.name}>` } },
          { type: "context", elements: [{ type: "mrkdwn", text: `:robot_face: _${IDENTITY_LINE}_ Nobody is assigned.` }] },
        ],
      },
    };
  } catch (err) {
    logger?.warn?.("reminder.submit_failed", { err });
    return { response_action: "errors", errors: { text: `Not added: ${err.message}`.slice(0, 150) } };
  }
}
