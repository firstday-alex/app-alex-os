// The dashboard. Reads the same storage the 8 AM readout is built from, and can trigger
// the same pipeline on demand.
//
// The refresh path polls rather than awaits: a background function returns 202 straight
// away and the caller cannot wait for its result.

import { groupByPerson, groupLine, YOU, NOBODY } from "./flag-groups.js";
import { stuckTickets, stuckCount } from "./stuck.js";
import { otherKindOf, rockPageKind, ROCK_SETUP_RULES } from "./flag-groups.js";
import { retroLines, retroText, pct as scPct } from "./scorecard.js";
import { toPrep, prepHints, agendaDraft, askDraft, meetingsOff } from "./meetings.js";
import { groupSlackTodos, groupOf as slackGroupOf, ownerCounts, nextWorkingDay, nextMonday, daysBetween as isoDaysBetween, nudgeWho } from "./slack-todo-groups.js";
import { weekStartOf as qWeekStartOf, monthName as qMonthName, shortDay as qShortDay } from "./quarter.js";
import { buildAgenda, agendaText } from "./workshop.js";
import { kudosWeek, kudosPage, kudosFileName, addImages, taskIdOf, winKeyOf } from "./kudos.js";
import { reportHtml } from "./kudos-report.js";
import { groupStarred } from "./starred.js";
import { backlogCleanup, oldAndStale, laddersUp, REQUIRED as BACKLOG_REQUIRED } from "./backlog-cleanup.js";
import { testCapacity, pageLabel } from "./test-capacity.js";
import { testRoom, testRoomCount, pathLabel, targetMatches, resolveCode, codesFromRows } from "./test-room.js";
import { landingPages } from "./landing-pages.js";
import { buildChanges, buildLastWeekWins, buildStandupUpdate, buildThisWeekWins, changeLine, changesText, lastWeekText, standupUpdateText, windowStart } from "./update-text.js";

const $ = (id) => document.getElementById(id);
const layerLabel = (layer) => (layer === "cross" ? "CROSS" : layer === 0 ? "STORE" : `L${layer}`);
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const FN = "/.netlify/functions";

/* A sign-in lasts system.dashboard.sessionTtlHours. A tab left open past that keeps
   showing what it last loaded while every call behind it fails, which read as
   "Could not load the rocks: unauthorized" over a list that looked fine. So any call to
   our own functions that comes back 401 sends Alex to the sign-in screen, and signing
   in again reloads everything. */
const nativeFetch = window.fetch.bind(window);
window.fetch = async (input, init) => {
  const response = await nativeFetch(input, init);
  const url = String(input?.url ?? input);
  if (response.status === 401 && url.startsWith(FN) && !url.endsWith("/login")) sessionExpired();
  return response;
};

function sessionExpired() {
  if (!$("login").classList.contains("hidden")) return;
  $("shell").classList.add("hidden");
  $("login").classList.remove("hidden");
  $("login-note").textContent = "Your session ran out. Sign in again and the page will reload where you were.";
  $("login-note").classList.remove("hidden");
  $("password").value = "";
  $("password").focus();
}
let state = { report: null, openItems: [], advisorButtonText: "Ask for recommendation", rocks: null, settings: null, testNotes: null };

/* ---------------------------------- auth ---------------------------------- */

$("login-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const error = $("login-error");
  error.classList.add("hidden");
  const response = await fetch(`${FN}/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password: $("password").value }),
  });
  if (response.ok) {
    $("login-note").classList.add("hidden");
    $("login").classList.add("hidden");
    $("shell").classList.remove("hidden");
    load();
  } else {
    const body = await response.json().catch(() => ({}));
    error.textContent = body.error ?? "Sign in failed.";
    error.classList.remove("hidden");
  }
});

/* ---------------------------------- load ---------------------------------- */

async function load() {
  const response = await fetch(`${FN}/report`, { headers: { accept: "application/json" } });
  if (response.status === 401) {
    $("shell").classList.add("hidden");
    $("login").classList.remove("hidden");
    return;
  }
  // A valid cookie from an earlier visit means we can skip the sign-in screen.
  $("login").classList.add("hidden");
  $("shell").classList.remove("hidden");

  const body = await response.json();
  state.openItems = body.openItems ?? [];
  state.advisorButtonText = body.advisorButtonText ?? state.advisorButtonText;
  state.today = body.today ?? null;
  state.flagEntries = body.flagEntries ?? null;
  state.quietRules = body.quietRules ?? {};
  state.alexName = body.alexName ?? null;
  state.people = body.people ?? [];
  state.me = body.me ?? null;
  // The Meetings badge: read the calendar in the background, whatever page is open.
  loadMeetings().then(() => renderMeetings()).catch(() => {});

  if (body.empty) {
    $("banners").innerHTML = `<div class="note"><strong>Nothing yet.</strong> ${esc(body.message)}</div>`;
    return;
  }
  state.report = withoutTestActions(body.report);
  render();
  // Test owners live in the notes. Fetched alongside so the attention list can use them.
  if (!state.testNotes) loadTestNotes().then(() => state.report && renderAllFlags({ rebuildTools: true }));
}

/* --------------------------------- render --------------------------------- */

/* Intelligems' metric-based actions are out of this app (Alex, 2026-11-22: "ab test tickets
   can stay just want to take the metric based actions out from intelligems"): every
   intelligems.* flag (verdict changed, ready for a call, probability crossed, metric moved,
   ...) is dropped as the readout arrives. AB test tickets in ClickUp, and the test data on
   rocks and 1:1s, stay. The readout still carries them for the Slack send. */
function withoutTestActions(report) {
  if (!report) return report;
  return { ...report, flags: (report.flags ?? []).filter((f) => !String(f.rule ?? "").startsWith("intelligems.")) };
}

// Rules that no longer exist. Each run recomputes flags, so they only appear in a readout
// saved before the rule went; hiding them here keeps an older readout from showing them.
// The Project Owner (Task Owner) field was deleted in ClickUp: assignees are who a ticket belongs to.
const RETIRED_RULES = new Set(["clickup.no_task_owner", "clickup.multiple_task_owners", "clickup.owner_field_missing"]);

function render() {
  const report = state.report;
  report.flags = (report.flags ?? []).filter((f) => !RETIRED_RULES.has(f.rule));
  const s = report.summary;

  $("chip-mode").textContent = { official: "8 AM readout", test: "test send" }[report.mode] ?? "refreshed";
  $("drawer-baseline").textContent = `Baseline ${report.baseline.describe}`;
  $("drawer-generated").textContent = `Pulled ${new Date(report.generatedAt).toLocaleString()}`;

  const banners = [];
  for (const missing of report.missing ?? []) {
    banners.push(
      `<div class="missing"><strong>Missing section: ${esc(missing.section)}.</strong> ${esc(missing.reason)}. The rest of this readout is complete.</div>`,
    );
  }
  for (const problem of (report.configProblems ?? []).filter((p) => p.level === "fatal")) {
    banners.push(`<div class="missing"><strong>Config problem.</strong> ${esc(problem.message)}</div>`);
  }
  $("banners").innerHTML = banners.join("");

  const flags = report.flags ?? [];
  state.flagCtx = flagContextIndex(report);

  // Each part is drawn on its own. One that fails says so in place, and the rest of the
  // page, and the rocks load after it, still happen: a broken section must not blank
  // the dashboard.
  const failed = [];
  const part = (name, fn) => {
    try {
      fn();
    } catch (err) {
      console.error(`render ${name}`, err);
      failed.push(name);
    }
  };
  part("the flags", () => renderAllFlags({ rebuildTools: true }));
  part("Layer 1", () => renderLayer1(report));
  part("the workshop", () => renderWorkshop(report));
  part("the sprint", () => renderLayer2(report));
  part("the backlog", () => renderBacklog());
  part("Live tests", () => renderLiveTests());
  part("Room to test", () => renderRoomToTest());
  part("Landing pages", () => renderLandingPages());
  part("the update", () => renderUpdate(report));
  // Only when it is the page on screen: it calls the server, which other pages do not need.
  if (!$("view-donehygiene")?.classList.contains("hidden")) part("Ticket Hygiene", () => renderDoneHygiene());
  $("report-text").textContent = report.text ?? "";
  if (failed.length) {
    $("banners").insertAdjacentHTML(
      "beforeend",
      `<div class="missing"><strong>Part of the page could not be drawn:</strong> ${esc(failed.join(", "))}. The rest is complete. Refresh to try again.</div>`,
    );
  }
  loadRocks();
}

/* ------------------------- Layer 0. store metrics ------------------------- */

const MONEY = new Intl.NumberFormat(undefined, { style: "currency", currency: "USD", maximumFractionDigits: 0 });
const MONEY2 = new Intl.NumberFormat(undefined, { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 2 });
const COUNT = new Intl.NumberFormat();

function formatMetric(value, format, { precise = false } = {}) {
  if (value == null) return "—";
  if (format === "money") return (precise ? MONEY2 : MONEY).format(value);
  if (format === "percent") return `${(value * 100).toFixed(2)}%`;
  return COUNT.format(Math.round(value));
}

function renderFlags(container, flags, emptyText) {
  if (flags.length === 0) {
    container.innerHTML = `<p class="sub">${esc(emptyText)}</p>`;
    return;
  }
  container.innerHTML = flags.map(flagCard).join("");
}

/* ------------------------------- flag triage -------------------------------
   Triage is read from the live ledger the report endpoint sends alongside the report,
   so a flag handled after the 8 AM run shows as handled. A snooze or a wait runs out on
   its date, the same rule the pipeline applies. */

const TRIAGE_LABEL = { done: "Done", snoozed: "Snoozed", waiting: "Waiting on", dismissed: "Not a problem" };
const NEVER_NOTE = "never show again";
const keyOf = (flag) => flag.key ?? String(flag.id ?? "").replace(/^(\d{4}-\d{2}-\d{2}|nodate):/, "");
// Store moves and control-group moves are context for reading results, not things to
// act on: shown with the store numbers, never in a flag list. Mirrors CONTEXT_RULES.
const CONTEXT_RULES = new Set(["shopify.metric_moved", "intelligems.control_moved"]);
const isContextFlag = (f) => CONTEXT_RULES.has(f?.rule);
// Store numbers (month to date, the funnel) live in the separate reporting dashboard,
// linked from Resources in the top bar.
const ECOM_HUB = "https://ecomreporting.netlify.app/";

function triageOf(flag) {
  const t = state.flagEntries ? state.flagEntries[keyOf(flag)]?.triage : flag.triage;
  if (!t?.status) return null;
  if (t.until && state.today && t.until <= state.today) return null;
  if (doneButBack(t)) return null;
  return t;
}
/* Done that did not take: marked done two or more days ago and still raised, so it comes
   back open (Alex, 2026-11-20: rock-linking tasks "i never fixed but i cant find"; one had
   sat hidden as done since Oct 20 while still true every morning). */
function doneButBack(t) {
  if (t?.status !== "done" || !t.at || !state.today) return false;
  const doneDay = new Date(t.at).toLocaleDateString("en-CA");
  return (Date.parse(`${state.today}T12:00:00Z`) - Date.parse(`${doneDay}T12:00:00Z`)) / 86_400_000 >= 2;
}
const backSince = (flag) => {
  const t = state.flagEntries ? state.flagEntries[keyOf(flag)]?.triage : flag.triage;
  return doneButBack(t) ? new Date(t.at).toLocaleDateString(undefined, { month: "short", day: "numeric" }) : null;
};
const viewOf = (flag) => {
  if (isContextFlag(flag)) return "context";
  const t = triageOf(flag);
  return !t ? "open" : t.status === "waiting" ? "waiting" : "parked";
};

function fmtDay(key) {
  if (!key) return "";
  const [y, m, d] = key.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" });
}

/** Everything that shows flags, redrawn together so a triage moves a flag everywhere at once. */
function renderAllFlags({ rebuildTools = false } = {}) {
  const flags = state.report?.flags ?? [];
  if (moves.data) renderMoves();
  renderTopThree(flags);
  // The 1:1 view shows the same flags, so a triage there redraws it too.
  if (!$("view-people")?.classList.contains("hidden")) renderPeople();
  renderNextSteps();
  renderRuleCheck();
  renderCleaning();
  renderRockRisk();
  // Start here re-ranks as flags are handled; the tab badges follow it.
  renderStart();
  renderMetrics();
  if (!$("view-donehygiene")?.classList.contains("hidden")) renderDoneHygiene();
}

/* -------------------------------- rule check --------------------------------
   Which kinds of flag get acted on and which sit ignored, from the last two weeks of
   readouts (src/delta/rule-health.js). A rule can be moved to Hygiene here: its P2s stop
   coming to the queue and never escalate, from the next run. P1 rules cannot be. */

const RULE_VERDICT = {
  ignored: { label: "Noise", cls: "bad", sub: "Never acted on; most sit untouched, are put away for good or marked not a problem.", fix: "Move it to Tidy-ups, or ask Claude to tighten the rule." },
  "pushed off": { label: "Put off", cls: "bad", sub: "Never acted on; you keep hiding these for later.", fix: "It is raised too early or too often: move it to Tidy-ups, or ask Claude to raise it later." },
  "clears itself": { label: "Clears itself", cls: "warn", sub: "Never acted on, and most are gone within two days anyway.", fix: "Probably fine: the team fixes these once flagged. Leave it." },
  mixed: { label: "Mixed", cls: "", sub: "", fix: "" },
  "needs you": { label: "Useful", cls: "good", sub: "You act on a fair share of these.", fix: "Keep it." },
};
/** Rules suggested for Tidy-ups and not yet moved: the page's badge. */
function reportCardSuggested() {
  const h = state.report?.detail?.ruleHealth;
  const quiet = state.quietRules ?? {};
  return (h?.rules ?? []).filter((r) => r.suggest && !Object.hasOwn(quiet, r.rule)).length;
}


function renderRuleCheck() {
  const host = $("rule-check");
  if (!host) return;
  const h = state.report?.detail?.ruleHealth;
  if (!h?.rules) {
    host.innerHTML = `<p class="sub">The rule check appears after the next refresh.</p>`;
    sectionCount("rules", "");
    return;
  }
  const quiet = state.quietRules ?? {};
  const isQuiet = (rule) => Object.hasOwn(quiet, rule);
  const suggested = h.rules.filter((r) => r.suggest && !isQuiet(r.rule));
  const quieted = Object.keys(quiet);
  sectionCount("rules", [suggested.length ? `${suggested.length} suggested for Tidy-ups` : "", quieted.length ? `${quieted.length} in Tidy-ups` : ""].filter(Boolean).join(" · ") || "nothing to change", suggested.length > 0);

  const cell = (n, cls = "") => `<td class="num${n ? ` ${cls}` : " rc-zero"}">${esc(n ?? 0)}</td>`;
  const row = (r) => {
    const v = RULE_VERDICT[r.verdict] ?? RULE_VERDICT.mixed;
    const q = isQuiet(r.rule);
    const button = q
      ? `<button type="button" class="ghost sm" data-quiet="${esc(r.rule)}" data-on="0">Bring back to the queue</button>`
      : r.canQuiet
        ? `<button type="button" class="${r.suggest ? "sm" : "ghost sm"}" data-quiet="${esc(r.rule)}" data-on="1">Move to Tidy-ups</button>`
        : `<span class="meta" title="Raised as a P1, so it is never moved out of the queue">P1 rule</span>`;
    const pct = r.raised ? Math.round((100 * (r.fixed ?? r.acted ?? 0)) / r.raised) : 0;
    return `<tr${r.suggest && !q ? ' class="rc-suggest"' : ""}>
        <td class="wrap"><strong>${esc(ruleLabel(r.rule))}</strong><br><span class="meta">${esc(r.rule)}</span></td>
        <td><span class="chip ${esc(v.cls)}"${v.sub ? ` title="${esc(v.sub)}"` : ""}>${esc(q ? "In Tidy-ups" : v.label)}</span>${!q && v.fix ? `<br><span class="meta rc-fix">${esc(v.fix)}</span>` : ""}</td>
        ${cell(r.raised)}
        <td class="num"><b>${esc(pct)}%</b></td>
        ${cell(r.fixed ?? r.acted, "rc-good")}${cell(r.waiting)}${cell(r.never, "rc-bad")}${cell(r.notProblem ?? r.dismissed, "rc-bad")}${cell(r.hidden, "rc-warn")}${cell(r.cleared)}${cell(r.ignored, "rc-bad")}
        <td>${button}</td>
      </tr>`;
  };
  // A rule quieted since it last fired still needs a way back.
  const missing = quieted.filter((rule) => !h.rules.some((r) => r.rule === rule)).map((rule) => ({ rule, raised: 0, acted: 0, verdict: "mixed", canQuiet: true }));
  const t = h.totals;
  const totalLine = t
    ? [`${t.raised} flags raised`, `${t.fixed} fixed`, t.waiting ? `${t.waiting} waiting on someone` : "", t.never ? `${t.never} put away for good` : "", t.notProblem ? `${t.notProblem} not a problem` : "", t.hidden ? `${t.hidden} hidden for later` : "", t.cleared ? `${t.cleared} cleared without you` : "", t.ignored ? `${t.ignored} sat a week untouched` : ""].filter(Boolean).join(" · ")
    : "";
  host.innerHTML = `
    <p class="rc-total"><b>Since ${esc(fmtDay(h.since))}</b> (${esc(plural(h.readouts, "readout", "readouts"))}): ${esc(totalLine)}</p>
    ${suggested.length ? `<p class="sub"><strong>${esc(plural(suggested.length, "rule is", "rules are"))} noise.</strong> Move ${suggested.length === 1 ? "it" : "them"} to Tidy-ups: still listed under the Tidy-ups filter, below everything else, and never escalating. From the next refresh; bring one back any time.</p>` : `<p class="sub"><strong>No rule is noise right now.</strong></p>`}
    ${h.decisionsLogged ? "" : `<p class="meta">Hidden for later and put away for good are counted from 2026-12-08, when the log of your decisions began; before then, only what the 8 AM readouts saw.</p>`}
    <p class="triage-error hidden" id="rule-check-error"></p>
    <div class="scroll"><table class="rule-check">
      <thead><tr><th>Rule</th><th>Verdict</th><th class="num">Raised</th><th class="num" title="Share fixed">Fixed %</th><th class="num">Fixed</th><th class="num">Waiting</th><th class="num" title="Never show again">Put away</th><th class="num">Not a problem</th><th class="num" title="Dismissed for today or snoozed, never decided">Hidden</th><th class="num" title="Gone without you touching it">Cleared alone</th><th class="num" title="Still raised, untouched a working week or more">Untouched</th><th></th></tr></thead>
      <tbody>${[...h.rules, ...missing].map(row).join("")}</tbody>
    </table></div>`;
}

document.addEventListener("click", async (event) => {
  const el = event.target.closest("[data-quiet]");
  if (!el) return;
  const rule = el.dataset.quiet;
  const on = el.dataset.on === "1";
  el.disabled = true;
  try {
    const res = await fetch(`${FN}/flags`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ quietRule: rule, quiet: on }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
    state.quietRules = body.quietRules ?? {};
    renderRuleCheck();
    renderTabBadgesOnly();
  } catch (err) {
    el.disabled = false;
    const box = $("rule-check-error");
    if (box) {
      box.textContent = `Not saved: ${err.message}`;
      box.classList.remove("hidden");
    }
  }
});

/**
 * Site-wide moves, above the store tiles: store metrics that moved, and control groups
 * that moved with them. Read before any test result, and nothing to triage.
 */
/**
 * Today's 3: the three open flags to do first. A copy of src/delta/priority.js so the
 * list re-ranks as flags are handled during the day; a test pins that the two agree.
 */
const PRIORITY_BASE = { p1: 100, attention: 50, prompt: 40 };
function priorityScore(flag) {
  const base = PRIORITY_BASE[flag.severity];
  if (base == null) return null;
  const age = Math.min(flag.openDays ?? 0, 10) * 3;
  const escalated = flag.escalated ? 10 : 0;
  const rock = flag.layer === 1 || flag.subject?.type === "priority" || flag.rule === "intelligems.ready_for_call" ? 15 : 0;
  // A rock off course is the decision the week turns on: it leads the queue over aged
  // ticket flags, which can climb to +40 by age and escalation alone.
  const course = flag.rule === "leadership.rock_off_course" ? 30 : 0;
  return base + age + escalated + rock + course;
}
// Today's 3 is the top of the queue (rankedFlags, below).
function topFlags(flags, n = 3) {
  return rankedFlags(flags).slice(0, n);
}

/* ---------------------------------- queue ----------------------------------
   Everything open that needs Alex, ranked the same way as Today's 3, on one screen: the
   top 3 as full cards, the rest one line each (click a line to open it), and a tray of
   what was hidden or handled, so × never makes a flag disappear without a way back. */

const QUEUE_ROWS = 10;
const SEV_SHORT = { p1: "P1", attention: "P2", prompt: "Decision", info: "Tidy-up" };
const queue = { all: false, open: new Set(), orgOpen: false };

function rankedFlags(flags) {
  return flags
    .map((flag, index) => ({ flag, index, score: triageOf(flag) || isContextFlag(flag) ? null : priorityScore(flag) }))
    .filter((x) => x.score != null)
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map((x) => x.flag);
}

function triageShort(t) {
  if (!t) return "";
  if (t.status === "snoozed") return t.note === "hidden for today" ? "Hidden today" : `Snoozed to ${fmtDay(t.until)}`;
  if (t.status === "waiting") return `Waiting on ${t.waitingOn} to ${fmtDay(t.until)}`;
  if (t.status === "dismissed" && t.note === NEVER_NOTE) return "Never shown again";
  return TRIAGE_LABEL[t.status] ?? t.status;
}

/** Whom a flag's nudge goes to: the first person on it who is not Alex. */
function nudgeTarget(flag) {
  const me = String(state.alexName ?? "").toLowerCase();
  return flagContext(flag).owners.find((o) => String(o).toLowerCase() !== me) ?? null;
}
// Replies Alex owes are his to answer, not someone to nudge.
const canNudge = (flag) => Boolean(nudgeTarget(flag)) && !UNBLOCK_RULES.has(flag.rule);

/* Nudge on a row: open the row's full card, then its nudge draft. */
document.addEventListener("click", (event) => {
  const b = event.target.closest("[data-q-nudge]");
  if (!b) return;
  const id = b.dataset.qNudge;
  const row = b.closest(".q-row");
  row?.querySelector("[data-q-open], [data-ns-open], [data-mv-open]")?.click();
  requestAnimationFrame(() => {
    const card = [...document.querySelectorAll(`.q-opened .flag[data-flag="${CSS.escape(id)}"]`)].find((el) => el.getClientRects().length);
    if (!card) return;
    openPanel(card, "nudge");
    card.scrollIntoView({ behavior: "smooth", block: "center" });
  });
});

/** One line: severity, what, who and how long, the main link, Nudge, and Done / × (or Bring back). */
/** The tickets a flag is about: its own ticket, or the ones it lists (carried over, too much in progress). */
function ticketsOfFlag(flag) {
  const tasks = state.flagCtx?.tasks ?? new Map();
  const subject = subjectOf(flag);
  if (subject.type === "task") return [tasks.get(baseId(subject.id))].filter(Boolean);
  return (flag.values?.tickets ?? []).map((t) => tasks.get(String(t.id))).filter(Boolean);
}

/**
 * The latest ClickUp comment on each of a flag's tickets, for Latest comment on a row.
 * Alex, 2026-11-22: "maybe there is like a view latest comment button that lets me see the
 * latest update?" Read from the readout; nothing is fetched.
 */
function latestCommentsHtml(flag) {
  const tickets = ticketsOfFlag(flag);
  if (!tickets.length) return "";
  const many = tickets.length > 1;
  return tickets
    .map((t) => {
      const c = t.lastComment;
      const head = many ? `<span class="q-c-ticket">${t.url ? `<a href="${esc(t.url)}" target="_blank" rel="noreferrer">${esc(t.name)}</a>` : esc(t.name)}</span>` : "";
      const body =
        c === undefined
          ? `<span class="meta">Comments not read yet; they are read on the next refresh.</span>`
          : c
            ? `<strong>${esc(c.user ?? "someone")}</strong>, ${esc(agoText(c.date))}: ${esc(c.text || "(no text)")}`
            : `<span class="meta">No comments on this ticket.</span>`;
      return `<div class="q-c-line">${head}${body}</div>`;
    })
    .join("");
}

/* Stuck tickets (Alex, 2026-12-08: "each card per ticket should make it super bold and lead
   with ... # of days open and # of days in status and rank by worst to least bad ... we
   dont need to break out stale in status vs stalled"). Days open is days since it was added
   to Current Sprint in To Do (Alex, 2026-12-08), shown as "days in sprint". A ticket caught
   by both checks is one card; its buttons act on both flags (data-siblings). */
function stuckList(flags) {
  const list = stuckTickets(flags, state.flagCtx?.tasks ?? new Map());
  if (!list.length) return `<p class="sub q-empty">No stuck tickets.</p>`;
  return `<p class="q-label q-tier q-tier-high">Stuck tickets <span class="q-tier-n">${esc(list.length)}</span> <span class="meta">worst first: longest in one status, then longest untouched. All counts are working days (Mon–Fri).</span></p>
    <div class="q-list q-stuck-list">${list.map(stuckCard).join("")}</div>`;
}

function stuckCard(s) {
  const flag = s.primary;
  const t = triageOf(flag);
  const comments = latestCommentsHtml(flag);
  const siblings = s.flags.filter((x) => x !== flag).map((x) => x.id).join(",");
  const num = (n, label, cls = "") => `<span class="q-stuck-num${cls}"><b>${esc(n)}</b><span>${esc(label)}</span></span>`;
  const inStatus = s.daysInStatus == null ? "?" : `${s.exact ? "" : "≥"}${s.daysInStatus}`;
  const over = s.limit != null && s.daysInStatus != null && s.daysInStatus > s.limit;
  const why = [
    s.pastLimit && s.limit != null ? `past the ${s.limit} working day mark for ${s.status ?? "this status"}` : "",
    s.untouched && s.idleDays != null ? `nothing has touched it for ${plural(s.idleDays, "working day", "working days")}` : "",
  ].filter(Boolean).join(" · ");
  const meta = [s.assignees.join(", ") || "Nobody assigned", why, t ? triageShort(t) : ""].filter(Boolean).join(" · ");
  return `<div class="flag q-row q-stuck sev-${esc(flag.severity)}"${t ? " data-triaged" : ""} data-flag="${esc(flag.id)}" data-key="${esc(keyOf(flag))}" data-layer="${esc(flag.layer)}"${siblings ? ` data-siblings="${esc(siblings)}"` : ""}>
      <div class="q-stuck-nums">
        ${num(inStatus, `days in ${s.status ?? "status"}`, over ? " q-stuck-over" : "")}
        ${num(s.daysInSprint == null ? "?" : `${s.sprintBound ? "≥" : ""}${s.daysInSprint}`, "days in sprint")}
        ${s.idleDays != null ? num(s.idleDays, "days untouched") : ""}
      </div>
      <div class="q-stuck-body">
        <p class="q-stuck-name">${s.url ? `<a href="${esc(s.url)}" target="_blank" rel="noreferrer">${esc(s.name)}</a>` : esc(s.name)}</p>
        <p class="q-meta">${esc(meta)}</p>
      </div>
      <span class="q-acts">
        ${t ? "" : `<button type="button" class="sm q-fixed" data-triage="done" title="Done. Comes back if it is still true in two days.">I fixed it</button>`}
        ${comments ? `<button type="button" class="ghost sm" data-q-comment aria-expanded="false" title="The latest ClickUp comment on the ticket">Latest comment</button>` : ""}
        ${t
          ? `<button type="button" class="ghost sm" data-triage="clear">Bring back</button>`
          : `${canNudge(flag) ? `<button type="button" class="ghost sm" data-q-nudge="${esc(flag.id)}" title="Draft a nudge to ${esc(nudgeTarget(flag))}, to copy or schedule in Slack">Nudge</button>` : ""}
             <button type="button" class="ghost sm" data-triage="hide-today" title="Hide it for today. Back tomorrow if it is still true.">Dismiss</button>
             <button type="button" class="ghost sm" data-triage="never" title="Never show this one again. Find it under Handled to bring it back.">Never show again</button>`}
      </span>
      ${comments ? `<div class="q-comment" hidden>${comments}</div>` : ""}
    </div>`;
}

/** The other flags a merged card stands for, so its buttons act on all of them. */
function siblingFlags(card) {
  const ids = new Set(String(card?.dataset.siblings ?? "").split(",").filter(Boolean));
  return ids.size ? (state.report?.flags ?? []).filter((f) => ids.has(f.id)) : [];
}

function queueRow(flag, { also = 0, who = null } = {}) {
  const ctx = flagContext(flag);
  const comments = latestCommentsHtml(flag);
  const t = triageOf(flag);
  const link = ctx.links.find((l) => l.clickup) ?? ctx.links.find((l) => l.external) ?? ctx.links.find((l) => !l.more);
  const age = flag.isNew ? "new today" : flag.openDays ? `${plural(flag.openDays, "day", "days")} open` : "";
  const back = backSince(flag);
  const meta = [back ? `↺ marked done ${back}, still true` : "", who ?? ctx.owners.join(", "), age, flag.escalated ? "escalated" : "", also ? `+${also} more on this ticket` : "", t ? triageShort(t) : ""].filter(Boolean).join(" · ");
  return `<div class="flag q-row sev-${esc(flag.severity)}"${t ? " data-triaged" : ""} data-flag="${esc(flag.id)}" data-key="${esc(keyOf(flag))}" data-layer="${esc(flag.layer)}">
      <span class="q-sev${ACTION_LABEL[nextActionOf(flag)] ? ` q-act q-act-${esc(nextActionOf(flag))}` : ""}" title="${esc(SEV_SHORT[flag.severity] ?? flag.severity)}">${esc(ACTION_LABEL[nextActionOf(flag)] ?? SEV_SHORT[flag.severity] ?? flag.severity)}</span>
      <button type="button" class="q-msg" data-q-open="${esc(flag.id)}" title="Open the full card">${esc(flag.message)}</button>
      <span class="q-meta">${esc(meta)}</span>
      ${link ? `<span class="q-link"><a class="ql" href="${esc(link.href)}"${link.external ? ' target="_blank" rel="noreferrer"' : ""}>${esc(link.label)}${link.external ? " ↗" : ""}</a></span>` : ""}
      <span class="q-acts">
        ${inlineRockFix(flag)}
        ${t ? "" : `<button type="button" class="${ROCK_FIX_RULES.has(flag.rule) ? "ghost " : ""}sm q-fixed" data-triage="done" title="Done. Comes back if it is still true in two days.">I fixed it</button>`}
        ${comments ? `<button type="button" class="ghost sm" data-q-comment aria-expanded="false" title="The latest ClickUp comment on ${ticketsOfFlag(flag).length > 1 ? "each ticket" : "the ticket"}">Latest comment</button>` : ""}
        ${t
          ? `<button type="button" class="ghost sm" data-triage="clear">Bring back</button>`
          : `${canNudge(flag) ? `<button type="button" class="ghost sm" data-q-nudge="${esc(flag.id)}" title="Draft a nudge to ${esc(nudgeTarget(flag))}, to copy or schedule in Slack">Nudge</button>` : ""}
             <button type="button" class="ghost sm" data-triage="hide-today" title="Hide it for today. Back tomorrow if it is still true.">Dismiss</button>
             <button type="button" class="ghost sm" data-triage="never" title="Never show this one again. Find it under Handled to bring it back.">Never show again</button>`}
      </span>
      ${comments ? `<div class="q-comment" hidden>${comments}</div>` : ""}
    </div>`;
}

// Latest comment: show or hide the comments under the row, in place.
document.addEventListener("click", (event) => {
  const b = event.target.closest("[data-q-comment]");
  if (!b) return;
  const box = b.closest(".q-row")?.querySelector(".q-comment");
  if (!box) return;
  box.hidden = !box.hidden;
  b.setAttribute("aria-expanded", String(!box.hidden));
  b.textContent = box.hidden ? "Latest comment" : "Hide comment";
});

/* Routine sprint checks, one item per person (public/flag-groups.js, shared with the
   readout). A group sits where its highest-ranked flag would, so a person with an old
   overdue ticket rises with it. */
const groupOpts = () => ({ tasks: state.flagCtx?.tasks ?? new Map(), alexName: state.alexName });
const groupId = (g) => `group:${g.person}`;

/** A person's routine items as one card: the summary, each item one line, and the actions for all of them. */
function groupCard(g) {
  const who = g.person === YOU ? "Yours" : g.person;
  const canNudge = g.person !== YOU && g.person !== NOBODY;
  const oldest = Math.max(...g.flags.map((f) => f.openDays ?? 0));
  return `<div class="flag q-group sev-attention" data-group-person="${esc(g.person)}">
      <p class="msg"><strong>${esc(who)}</strong> · ${esc(plural(g.flags.length, "sprint item", "sprint items"))}: ${esc(g.summary)}</p>
      <p class="meta">Sprint · grouped by person${oldest ? ` · oldest open ${esc(plural(oldest, "working day", "working days"))}` : ""}</p>
      ${(() => {
        const none = g.flags.filter((f) => f.rule === "nextstep.no_assignee" && !triageOf(f));
        return none.length > 1 ? ownerPicker(none, { label: `Assign the ${none.length} tickets with nobody on them to` }) : "";
      })()}
      <div class="q-list">${g.flags.map((f) => (queue.open.has(f.id) ? `<div class="q-opened">${flagCard(f)}<button type="button" class="link-btn" data-q-open="${esc(f.id)}">Close</button></div>` : queueRow(f))).join("")}</div>
      <div class="triage-actions">
        ${canNudge ? `<button type="button" class="sm" data-group-act="nudge">Draft one nudge to ${esc(g.person)}</button>` : ""}
        <button type="button" class="ghost sm" data-group-act="done" title="You fixed them all. Any still true in two days comes back.">Fixed all</button>
        <button type="button" class="ghost sm" data-group-act="hide" title="Hide all of these for today. Back tomorrow if they still hold.">Dismiss all today</button>
      </div>
      <div class="group-panel hidden"></div>
    </div>`;
}

/** The group, folded to one line in the "Then" list. */
function groupRow(g) {
  const oldest = Math.max(...g.flags.map((f) => f.openDays ?? 0));
  const meta = [plural(g.flags.length, "item", "items"), oldest ? `oldest ${plural(oldest, "day", "days")} open` : "new today"].join(" · ");
  return `<div class="flag q-row q-group-row sev-attention">
      <span class="q-sev">P2 ×${esc(g.flags.length)}</span>
      <button type="button" class="q-msg" data-q-open="${esc(groupId(g))}" title="Open ${esc(g.person)}'s items">${esc(groupLine(g))}</button>
      <span class="q-meta">${esc(meta)}</span>
      <span class="q-acts"><button type="button" class="ghost sm" data-q-open="${esc(groupId(g))}">Open</button></span>
    </div>`;
}

/**
 * Rock decisions that Today's rock moves already offers (or that Alex picked), so the queue
 * does not show the same decision a second time. They stay under Needs your attention.
 */
function inRockMoves(flags) {
  const d = moves.data;
  /* Replies and reviews owed (UNBLOCK_RULES) used to be left out here for Today's moves'
     Unblock tab. That tab is gone, so they stay in the queue under Reply, with I fixed it
     (Alex, 2026-11-23: marked fixed, "but it still shows in start here"). */
  if (!d) return new Set();
  const rocks = new Set([...d.picks, ...d.suggestions].filter((m) => m.source === "course").map((m) => String(m.impact?.rockId)));
  return new Set([...flags.filter((f) => f.rule === "leadership.rock_off_course" && rocks.has(String(f.subject?.id ?? "").split(":")[0])).map((f) => f.id)]);
}

/* The queue's filters: which pile (open, waiting, handled), what kind (P1, P2, decision,
   tidy-up), whose, which area, and a search. With no filter the queue is ranked with the
   top three in full; with any filter it is a flat list to work down quickly. */
/* What needs you is one module (Alex, 2026-11-22: "next steps and your queue and today's
   moves ... they are all the same ... clear design and filters in one module to house all of
   them so its easy to use and filter and only the highest priority things are done first").
   The filter row is what to do; every row says it; Do first is the top three by priority.
   Tidy-ups live on Cleaning › Tidy-ups, linked from the bottom. */
/* Nudges are split by what the nudge is about, not one Nudge tab (Alex, 2026-11-22: "I'd
   rather break it into its sub categories in the nav like rock setup"). "nudge" still works
   as a filter for every nudge at once (Start here's "nudges to send" opens on it). */
const NUDGE_KINDS = {
  "nextstep.carried_over": "carried",
  "clickup.stalled": "stalled",
  "clickup.stale_in_status": "stalled",
  "nextstep.idle": "idle",
  "nextstep.question_unanswered": "unanswered",
  "nextstep.bounced_back": "bounced",
};
const QUEUE_KINDS = [
  ["", "All"], ["reply", "Reply"], ["decide", "Decide"],
  ["carried", "Carried over"], ["stalled", "Stuck tickets"], ["idle", "Nothing started"], ["unanswered", "Unanswered"], ["bounced", "Bounced back"], ["nudge-other", "Other nudges"],
  ["o-tests", "Tests"], ["o-left", "Left the sprint"], ["o-data", "Data problems"],
  ["due", "Due dates"], ["other", "Other"],
];
const NUDGE_TABS = new Set(["carried", "stalled", "idle", "unanswered", "bounced", "nudge-other"]);
const ACTION_LABEL = { reply: "Reply", decide: "Decide", nudge: "Nudge" };
/** What a flag is, as the filter row names it: its tier when low (due dates, rock setup), else what to do. */
const actionKey = (f) => {
  if (tierOf(f) !== "high") return tierOf(f);
  const act = nextActionOf(f);
  if (act === "nudge") return NUDGE_KINDS[f.rule] ?? "nudge-other";
  return ACTION_LABEL[act] ? act : otherKindOf(f);
};
/** Whether a flag is in a kind filter; "nudge" means any nudge. */
const kindMatches = (f, k) => !k || (k === "nudge" ? NUDGE_TABS.has(actionKey(f)) : actionKey(f) === k);
/** A kind's count. Stuck tickets counts tickets: one caught by both stuck checks is one card. */
const kindCount = (list, k) => {
  const hits = list.filter((x) => kindMatches(x, k));
  return k === "stalled" ? stuckCount(hits) : hits.length;
};
const QUEUE_VIEWS = [["open", "Open"], ["waiting", "Waiting"], ["parked", "Handled"]];
/* kind null = not chosen yet: What needs you opens on a chooser of the kinds, each with its
   count, rather than straight on All (Alex, 2026-11-22: "instead of opening to all I'd
   rather show all the filter buttons on the main screen for user to choose one first"). */
queue.f = { view: "open", kind: null, person: "", area: "", q: "" };
const KIND_HINT = {
  "": "Everything, ranked, with Do first on top",
  reply: "Questions only you can answer",
  decide: "Sprint calls to make",
  carried: "Tickets carried over from last sprint: cut, split or re-scope",
  stalled: "One card per ticket, worst first: days in its status, days open",
  idle: "People with nothing in progress but work waiting",
  unanswered: "Questions on tickets nobody has answered",
  bounced: "Sent back from QA or deploy",
  "nudge-other": "Other things to nudge someone about",
  due: "Dates slipping or missing",
  org: "Rock & tactic setup, low priority",
  "o-rocks": "Rocks at risk, off course or overloaded",
  "o-tests": "Live test results: calls to make, verdicts, metrics out of band",
  "o-left": "Tickets that left Current Sprint: move back or confirm",
  "o-data": "A source could not be read or is not set up",
  other: "Anything that fits none of the above",
};
/** The opening screen: one big button per kind that has something in it. */
function kindChooser(base) {
  const tone = (k) => (["reply"].includes(k) ? "high" : k === "decide" || k === "o-rocks" ? "decide" : NUDGE_TABS.has(k) ? "nudge" : k === "due" ? "due" : k === "org" ? "org" : "other");
  const cards = QUEUE_KINDS
    .map(([k, l]) => [k, l, kindCount(base, k)])
    .filter(([k, , n]) => k !== "" && n)
    .map(([k, l, n]) => `<button type="button" class="kc kc-${k === "" ? "all" : tone(k)}" data-qf-kind="${k}">
        <span class="kc-top"><b>${esc(l)}</b><span class="kc-n">${esc(n)}</span></span>
        <span class="kc-hint">${esc(KIND_HINT[k] ?? "")}</span>
      </button>`)
    .join("");
  return `<p class="q-label">Pick what to work on</p><div class="kc-grid">${cards}</div>`;
}
const queueFiltered = () => Boolean(queue.f.kind || queue.f.person || queue.f.area || queue.f.q.trim());

/** Every flag in a pile, ranked: P1, P2 and decisions by priority, then tidy-ups by age. */
/* Flags whose fix is a field on a ticket live on Ticket Hygiene, not in Your queue (Alex,
   2026-11-22: "let's put no rock under hygiene"). */
/* Due dates too (Alex, 2026-11-22: "due dates should go under ticket hygiene"): overdue, due
   and not started, and in progress with no date, each set from a date picker there. */
const HYGIENE_RULES = new Set(["crosslayer.no_big_swing", "nextstep.no_due_date", "nextstep.overdue", "nextstep.due_not_started"]);
const DUE_GROUPS = [["nextstep.overdue", "Overdue"], ["nextstep.due_not_started", "Due soon, not started"], ["nextstep.no_due_date", "In progress, no due date"]];
/** Open due-date flags about an open ticket, most overdue first. */
function dueFlags() {
  return (state.report?.flags ?? [])
    .filter((f) => DUE_GROUPS.some(([r]) => r === f.rule) && viewOf(f) === "open" && flagTask(f))
    .sort((a, b) => (b.values?.daysOver ?? 0) - (a.values?.daysOver ?? 0) || (a.values?.daysLeft ?? 99) - (b.values?.daysLeft ?? 99));
}
/** Open "no ROCK" flags, one per person, with the tickets still to place. */
function noRockPeople() {
  return rankedFlags(state.report?.flags ?? [])
    .filter((f) => f.rule === "crosslayer.no_big_swing")
    .map((f) => ({ flag: f, name: f.subject?.label ?? "Someone", tickets: ticketsWithoutRock(f) }))
    .filter((p) => p.tickets.length);
}

/* Tiers (Alex, 2026-11-22: "group them by type: due date related vs rock / tactic
   organization (those are low priority) vs higher importance things"). Your queue's open
   list is three sections in this order; Do first only takes from the first. */
const TIER_DUE = new Set(["nextstep.overdue", "nextstep.due_not_started", "nextstep.no_due_date", "nextstep.rock_due_not_moving"]);
// Rock & tactic setup: its flags are on Rocks › Rocks at risk now (public/flag-groups.js).
const TIER_ORG = ROCK_SETUP_RULES;
const TIERS = [
  ["high", "Needs you", "Replies, sprint calls, nudges and rocks in trouble, highest first"],
  ["due", "Due dates", "Dates slipping or missing"],
  ["org", "Rock & tactic setup", "Low priority: linking, fields and check-ins to tidy when there is time"],
];
const tierOf = (f) => (TIER_DUE.has(f.rule) ? "due" : TIER_ORG.has(f.rule) ? "org" : "high");
/** A row's tier: a person's folded group takes its most important flag's. */
function itemTier(i) {
  if (i.kind === "flag") return tierOf(i.flag);
  if (i.kind === "group") {
    const t = i.flags.map(tierOf);
    return t.includes("high") ? "high" : t.includes("due") ? "due" : "org";
  }
  return "high";
}
/** Section header; Rock & tactic setup folds shut until opened. */
function tierHead(tier, n, extra = "") {
  const [, label, hint] = TIERS.find(([k]) => k === tier);
  const fold = tier === "org" ? `<button type="button" class="link-btn" data-q-tier-fold>${queue.orgOpen ? "Hide" : "Show"}</button>` : "";
  return `<p class="q-label q-tier q-tier-${tier}">${esc(label)} <span class="q-tier-n">${esc(n)}</span> <span class="meta">${esc(hint)}</span>${extra}${fold}</p>`;
}
/** The due-date line that points to Ticket Hygiene, where ticket due dates are set. */
function dueHygieneLink() {
  const n = typeof dueFlags === "function" ? dueFlags().length : 0;
  return n ? `<a class="q-tier-link" href="#donehygiene" data-start-go="donehygiene" data-start-hyg="due">${esc(plural(n, "ticket due date", "ticket due dates"))} to set on Ticket Hygiene →</a>` : "";
}
/** The open list in tier sections. `limitHigh` caps the first section (Show all lifts it). */
function tierSections(items, line, { limitHigh = Infinity, more = () => "" } = {}) {
  const out = [];
  for (const [tier] of TIERS) {
    const list = items.filter((i) => itemTier(i) === tier);
    const link = tier === "due" && (!queue.f.kind || queue.f.kind === "due") ? dueHygieneLink() : "";
    if (!list.length && !link) continue;
    if (tier === "org" && !queue.orgOpen) { out.push(`<div class="q-tier-sec q-tier-sec-org">${tierHead(tier, list.length)}</div>`); continue; }
    const shown = tier === "high" && !queue.all ? list.slice(0, limitHigh) : list;
    out.push(`<div class="q-tier-sec q-tier-sec-${tier}">${tierHead(tier, list.length + (link ? dueFlags().length : 0))}
      ${link ? `<p class="q-tier-note">${link}</p>` : ""}
      ${shown.length ? `<div class="q-list">${runs(shown, line)}</div>` : ""}
      ${tier === "high" && list.length > limitHigh ? more(list.length) : ""}</div>`);
  }
  return out.join("");
}

function queuePool(flags, view, covered) {
  if (view !== "open") return flags.filter((f) => !isContextFlag(f) && viewOf(f) === view);
  // Everything to act on, ranked; tidying (missing fields, tidy-ups) is on Cleaning.
  // Rocks in trouble and rock setup are on Rocks › Rocks at risk (Alex, 2026-12-08).
  const elsewhere = (f) => covered.has(f.id) || nextActionOf(f) === "fix" || HYGIENE_RULES.has(f.rule) || Boolean(rockPageKind(f));
  return rankedFlags(flags).filter((f) => !elsewhere(f));
}

/* A test's alerts as one line: every metric that moved, every probability crossed and the
   verdict, under the test's name, placed where its highest-ranked alert would be. */
const TEST_RULE_WORD = {
  "intelligems.ready_for_call": "ready for a call",
  "intelligems.verdict_changed": "verdict changed",
  "intelligems.gate_disagreement": "past the readiness gate",
  "intelligems.probability_crossed": "crossed 95%",
};
function foldTests(items) {
  const byTest = new Map();
  const out = [];
  for (const i of items) {
    const f = i.kind === "flag" || !i.kind ? i.flag ?? i : null;
    const sub = f ? subjectOf(f) : null;
    if (sub?.type === "test" && sub.label) {
      if (!byTest.has(sub.label)) {
        const g = { kind: "test", name: sub.label, flags: [] };
        byTest.set(sub.label, g);
        out.push(g);
      }
      byTest.get(sub.label).flags.push(f);
    } else out.push(i.kind ? i : { kind: "flag", flag: i });
  }
  return out.map((i) => (i.kind === "test" && i.flags.length === 1 ? { kind: "flag", flag: i.flags[0] } : i));
}
const testKey = (g) => `test:${g.name}`;

/** "6 updates: 3 metrics moved (conversion rate, …) · crossed 95% ×3". */
function testSummary(g) {
  const metrics = [];
  const counts = new Map();
  for (const f of g.flags) {
    if (f.rule === "intelligems.p1_out_of_band") {
      const m = String(f.message).match(/:\s*([^:]+?)(?:,| moved)/);
      if (m) metrics.push(m[1].trim());
      continue;
    }
    const w = TEST_RULE_WORD[f.rule] ?? ruleLabel(f.rule);
    counts.set(w, (counts.get(w) ?? 0) + 1);
  }
  const bits = [];
  if (metrics.length) bits.push(`${plural(metrics.length, "metric", "metrics")} moved (${[...new Set(metrics)].join(", ")})`);
  for (const [w, n] of counts) bits.push(n > 1 ? `${w} ×${n}` : w);
  return `${plural(g.flags.length, "update", "updates")}: ${bits.join(" · ")}`;
}

function testRow(g) {
  const sev = g.flags.some((f) => f.severity === "p1") ? "p1" : g.flags.some((f) => f.severity === "attention") ? "attention" : g.flags[0].severity;
  const isNew = g.flags.some((f) => f.isNew);
  const days = Math.max(...g.flags.map((f) => f.openDays ?? 0));
  return `<div class="flag q-row q-group-row q-test-row sev-${esc(sev)}">
      <span class="q-sev">${esc(SEV_SHORT[sev] ?? sev)} ×${esc(g.flags.length)}</span>
      <button type="button" class="q-msg" data-q-open="${esc(testKey(g))}" title="Open each update">"${esc(g.name)}" · ${esc(testSummary(g))}</button>
      <span class="q-meta">Test · ${esc(isNew ? "new today" : days ? `${plural(days, "day", "days")} open` : "")}</span>
      <span class="q-acts">
        <a class="ql" href="${AB_TESTING}" target="_blank" rel="noreferrer">AB Testing ↗</a>
        <button type="button" class="ghost sm" data-q-open="${esc(testKey(g))}">Open</button>
        <button type="button" class="ghost sm" data-test-done="${esc(g.name)}" title="Mark all ${g.flags.length} updates on this test Done">Done all</button>
      </span>
    </div>`;
}

function testOpened(g, close) {
  return `<div class="q-opened q-test-open">
      <p class="q-test-head">"${esc(g.name)}" <span class="meta">${esc(testSummary(g))}</span>
        <button type="button" class="ghost sm" data-test-done="${esc(g.name)}">Done all</button></p>
      <div class="q-list">${g.flags.map((f) => queueRow(f)).join("")}</div>
      ${close}
    </div>`;
}

document.addEventListener("click", async (event) => {
  const b = event.target.closest("[data-test-done]");
  if (!b) return;
  b.disabled = true;
  const name = b.dataset.testDone;
  const flags = (state.report?.flags ?? []).filter((f) => subjectOf(f).type === "test" && subjectOf(f).label === name && !triageOf(f));
  const failed = await saveTriageMany(flags, { status: "done", note: "all updates on this test handled" });
  if (failed.length) alert(`Not saved on ${failed.length}: ${failed[0]}`);
});

/* Alerts of the same kind sit together within a priority, and a run of two or more gets a
   thin vertical label ("No due date"), so a batch of the same fix is seen at once. */
const itemRule = (i) => (i.kind === "flag" ? i.flag.rule : null);
const itemSev = (i) => (i.kind === "flag" ? i.flag.severity : i.kind === "test" ? (i.flags.some((f) => f.severity === "p1") ? "p1" : "attention") : "attention");
function clusterByKind(items) {
  const order = new Map();
  items.forEach((i, n) => {
    const k = `${itemSev(i)}|${itemRule(i) ?? `#${n}`}`;
    if (!order.has(k)) order.set(k, n);
  });
  const key = (i, n) => `${itemSev(i)}|${itemRule(i) ?? `#${n}`}`;
  return items
    .map((i, n) => ({ i, n, at: order.get(key(i, n)) }))
    .sort((a, b) => a.at - b.at || a.n - b.n)
    .map((x) => x.i);
}
function runs(list, line) {
  const out = [];
  for (let n = 0; n < list.length; ) {
    const rule = itemRule(list[n]);
    let m = n + 1;
    while (rule && m < list.length && itemRule(list[m]) === rule) m++;
    if (m - n >= 2) {
      out.push(`<div class="q-run" title="${esc(m - n)} × ${esc(ruleLabel(rule))}"><span class="q-run-label">${esc(ruleLabel(rule))}</span><div class="q-run-rows">${list.slice(n, m).map(line).join("")}</div></div>`);
    } else out.push(line(list[n]));
    n = m;
  }
  return out.join("");
}

function queueMatches(f, { kind = true } = {}) {
  const { person, area } = queue.f;
  const q = queue.f.q.trim().toLowerCase();
  if (kind && queue.f.kind && f.severity !== queue.f.kind) return false;
  if (area && String(f.layer) !== area) return false;
  const ctx = flagContext(f);
  if (person && !(ctx.owners.length ? ctx.owners : [NO_OWNER]).includes(person)) return false;
  if (q && !`${f.message} ${ctx.owners.join(" ")} ${ctx.itemLabel} ${triageOf(f)?.waitingOn ?? ""}`.toLowerCase().includes(q)) return false;
  return true;
}

/** The tidy-ups count with a way there: tidying has its own home on Cleaning. */
function tidyLink() {
  const n = tidyFlags().length;
  return n ? `<p class="q-tidy"><a href="#cleaning">${esc(plural(n, "tidy-up", "tidy-ups"))} (missing fields) are on Cleaning › Tidy-ups →</a></p>` : "";
}

function renderTopThree(flags) {
  const host = $("start-here");
  if (!host) return;
  // The frame (and the search box in it) is built once, so typing never loses focus.
  if (!$("q-body")) {
    host.innerHTML = `<div class="glass q-glass">
      <header class="q-header">
        <div><h2>Your queue<span id="q-kind-name"></span></h2><p class="mv-sub" id="q-sub"></p></div>
        <div id="q-moved"></div>
        <div class="q-score" id="q-score"></div>
      </header>
      <div class="q-tools">
        <div id="q-filters"></div>
        <button type="button" id="q-search-toggle" class="q-search-toggle" aria-label="Search the queue" title="Search the queue"><svg viewBox="0 0 24 24" width="17" height="17" aria-hidden="true"><circle cx="10.5" cy="10.5" r="6.5" fill="none" stroke="currentColor" stroke-width="2.2"/><path d="M15.5 15.5 21 21" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/></svg></button>
        <input type="search" id="q-search" class="q-search" placeholder="Search the queue" aria-label="Search the queue">
      </div>
      <div id="q-body"></div>
    </div>`;
  }
  const covered = inRockMoves(flags);
  const f = queue.f;
  const pool = queuePool(flags, f.view, covered);
  const base = pool.filter((x) => queueMatches(x, { kind: false }));
  const shownFlags = base.filter((x) => kindMatches(x, f.kind));
  if (f.kind === "") f.kind = null;
  const choosing = f.view === "open" && f.kind === null && !f.person && !f.area && !f.q.trim();
  const openPool = f.view === "open" ? pool : queuePool(flags, "open", covered);
  queue.lines = openPool.length;
  queue.p1 = openPool.filter((x) => x.severity === "p1").length;
  const cleared = flags.filter((x) => triageOf(x)?.status === "done").length;

  // Which tab is open, said in the heading, so it is obvious below the nav (Alex, 2026-12-08).
  const kindLabel = f.kind ? (f.kind === "nudge" ? "All nudges" : QUEUE_KINDS.find(([k]) => k === f.kind)?.[1] ?? f.kind) : "";
  $("q-kind-name").innerHTML = kindLabel || f.person
    ? `<span class="q-kind-sep">›</span><span class="q-kind-pill">${esc(kindLabel || "All")}</span>${f.person ? `<span class="q-kind-who">${esc(f.person)}</span>` : ""}`
    : "";
  $("q-sub").textContent = f.kind && KIND_HINT[f.kind] && f.view === "open"
    ? `${KIND_HINT[f.kind]} · ${plural(kindCount(shownFlags, f.kind), "item", "items")}`
    : f.view === "open"
    ? `${plural(openPool.length, "item", "items")} open${queue.p1 ? ` · ${queue.p1} P1` : ""}`
    : `${plural(pool.length, "item", "items")} ${f.view === "waiting" ? "waiting on someone" : "done, snoozed or hidden"}`;
  $("q-score").innerHTML = `<span class="q-big">${esc(openPool.length)}</span><span class="q-big-k">open</span>${cleared ? `<span class="q-cleared">✓ ${esc(cleared)} cleared</span>` : ""}`;
  $("q-moved").innerHTML = covered.size && f.view === "open"
    ? (() => {
        const waiting = flags.filter((x) => covered.has(x.id) && UNBLOCK_RULES.has(x.rule) && viewOf(x) === "open").length;
        const rocks = flags.filter((x) => covered.has(x.id) && !UNBLOCK_RULES.has(x.rule) && viewOf(x) === "open").length;
        // One short line (Alex, 2026-11-22: "condense the line ... wrapping to two lines").
        // Waiting on you is in Your own work on Start here; rock decisions are on Rocks › Rock moves.
        return [
          waiting ? `<button type="button" class="q-moved" data-q-focus title="In Your own work on Start here">${esc(`${waiting} waiting on you`)} → Start here</button>` : "",
          rocks ? `<button type="button" class="q-moved" data-q-rockmoves title="On Rocks › Rock moves">${esc(plural(rocks, "rock decision", "rock decisions"))} → Rock moves</button>` : "",
        ].join("");
      })() : "";

  // Filters. People and areas come from the whole pile, so a choice never hides itself.
  const owners = [...new Set(pool.flatMap((x) => { const o = flagContext(x).owners; return o.length ? o : [NO_OWNER]; }))]
    .sort((x, y) => (x === NO_OWNER) - (y === NO_OWNER) || x.localeCompare(y));
  const areas = AREA_ORDER.filter((k) => pool.some((x) => String(x.layer) === k));
  if (f.person && !owners.includes(f.person)) f.person = "";
  if (f.area && !areas.includes(f.area)) f.area = "";
  const option = (value, label, selected) => `<option value="${esc(value)}"${value === selected ? " selected" : ""}>${esc(label)}</option>`;
  const viewCount = (v) => (v === "open" ? openPool.length : flags.filter((x) => !isContextFlag(x) && viewOf(x) === v).length);
  $("q-filters").innerHTML = `
    <div class="q-seg" role="group" aria-label="Pile">${QUEUE_VIEWS
      .map(([k, l]) => `<button type="button" class="${f.view === k ? "on" : ""}" aria-pressed="${f.view === k}" data-qf-view="${k}">${esc(l)} <span>${esc(viewCount(k))}</span></button>`)
      .join("")}</div>
    <select id="q-person" class="sm" aria-label="Person">${option("", "Everyone", f.person)}${owners.map((o) => option(o, o, f.person)).join("")}</select>
    <select id="q-area" class="sm" aria-label="Area">${option("", "All areas", f.area)}${areas.map((k) => option(k, AREA_LABEL[k] ?? k, f.area)).join("")}</select>
    ${queueFiltered() ? `<button type="button" class="link-btn" data-qf-clear>Clear</button>` : ""}`;

  // The kinds are the third row of the nav, so they stay in reach while scrolling.
  // Opened on every nudge at once (from Start here): that shows as its own tab until changed.
  const kinds = f.kind === "nudge" ? [...QUEUE_KINDS.slice(0, 3), ["nudge", "All nudges"], ...QUEUE_KINDS.slice(3)] : QUEUE_KINDS;
  $("kindtabs").innerHTML = kinds
    .map(([k, l]) => {
      const n = kindCount(base, k);
      if (k && !n && f.kind !== k) return "";
      const tone = NUDGE_TABS.has(k) || k === "nudge" ? " nudge" : "";
      // All is the chooser now (Alex, 2026-11-22: "just replace the all state with that new state").
      const on = k === "" ? f.kind === null || f.kind === "" : f.kind === k;
      return `<button type="button" class="kindtab ${k || "all"}${tone}${on ? " on" : ""}" aria-pressed="${on}" data-qf-kind="${k === "" ? "choose" : k}">${esc(l)} <span>${esc(n)}</span></button>`;
    })
    .join("");

  if (choosing && base.length) {
    $("q-body").innerHTML = kindChooser(base);
    return;
  }

  const close = (id) => `<button type="button" class="link-btn" data-q-open="${esc(id)}">Close</button>`;
  const row = (x) => (queue.open.has(x.id) ? `<div class="q-opened">${flagCard(x)}${close(x.id)}</div>` : queueRow(x));
  const body = $("q-body");
  if (!shownFlags.length) {
    body.innerHTML = (f.view === "waiting" ? scheduledList() : "") + (pool.length
      ? `<p class="sub q-empty">Nothing matches these filters. <button type="button" class="link-btn" data-qf-clear>Clear filters</button></p>`
      : `<p class="sub q-empty">${esc({ open: "Nothing open that needs you.", waiting: "Nothing is waiting on anyone.", parked: "Nothing done, snoozed or hidden." }[f.view])}</p>`);
    return;
  }
  const more = (n) => (n > 0 ? `<button type="button" class="link-btn q-all" data-q-more>${queue.all ? "Show fewer" : `Show all ${n}`}</button>` : "");

  // Stuck tickets: one card per ticket, numbers first, worst first.
  if (f.view === "open" && f.kind === "stalled") {
    body.innerHTML = stuckList(shownFlags);
    return;
  }

  // Filtered, or a pile other than open: a flat list, newest decisions first as ranked.
  if (f.view !== "open" || queueFiltered()) {
    const folded = clusterByKind(foldTests(shownFlags.map((x) => ({ kind: "flag", flag: x }))));
    const list = queue.all ? folded : folded.slice(0, 25);
    const line = (i) => (i.kind === "test" ? (queue.open.has(testKey(i)) ? testOpened(i, close(testKey(i))) : testRow(i)) : row(i.flag));
    body.innerHTML = f.view === "open"
      ? tierSections(folded, line, { limitHigh: 25, more })
      : `${f.view === "waiting" ? scheduledList() : ""}<div class="q-list">${runs(list, line)}</div>${more(folded.length > 25 ? folded.length : 0)}`;
    return;
  }

  // Unfiltered open queue: routine sprint checks fold into one line per person, top three in full.
  const grouped = groupByPerson(shownFlags, groupOpts());
  const groups = grouped.groups;
  const items = foldTests(grouped.items);
  state.queueGroups = new Map(groups.map((g) => [g.person, g]));
  // Do first is the top three that need you; due dates and rock setup never take a slot.
  const high = items.filter((i) => itemTier(i) === "high");
  const top = high.slice(0, 3);
  const rest = clusterByKind(items.filter((i) => !top.includes(i)));
  const card = (i) => (i.kind === "group" ? groupCard(i) : i.kind === "test" ? testOpened(i, "") : flagCard(i.flag));
  const line = (i) => {
    if (i.kind === "group") return queue.open.has(groupId(i)) ? `<div class="q-opened">${groupCard(i)}${close(groupId(i))}</div>` : groupRow(i);
    if (i.kind === "test") return queue.open.has(testKey(i)) ? testOpened(i, close(testKey(i))) : testRow(i);
    return row(i.flag);
  };
  body.innerHTML = `${tidyLink()}
    ${top.length ? `<p class="q-label q-tier q-tier-high">Do first <span class="meta">the three that matter most right now</span></p><div class="q-tops">${top.map((i, n) => `<div class="q-top"><span class="q-rank">${n + 1}</span>${card(i)}</div>`).join("")}</div>` : ""}
    ${tierSections(rest, line, { limitHigh: QUEUE_ROWS, more })}`;
}

$("start-here")?.addEventListener("click", (event) => {
  const v = event.target.closest("[data-qf-view]");
  const k = event.target.closest("[data-qf-kind]");
  const clear = event.target.closest("[data-qf-clear]");
  if (!v && !k && !clear) return;
  if (v) {
    queue.f.view = v.dataset.qfView;
    if (queue.f.view === "waiting") { sched.data = null; loadScheduled(); }
  }
  if (k) queue.f.kind = k.dataset.qfKind === "choose" ? null : k.dataset.qfKind;
  if (clear) {
    Object.assign(queue.f, { kind: "", person: "", area: "", q: "" });
    if ($("q-search")) $("q-search").value = "";
  }
  queue.all = false;
  renderTopThree(state.report?.flags ?? []);
});
$("start-here")?.addEventListener("click", (event) => {
  if (!event.target.closest("[data-q-tier-fold]")) return;
  queue.orgOpen = !queue.orgOpen;
  renderTopThree(state.report?.flags ?? []);
});
$("kindtabs").addEventListener("click", (event) => {
  const k = event.target.closest("[data-qf-kind]");
  if (!k) return;
  queue.f.kind = k.dataset.qfKind === "choose" ? null : k.dataset.qfKind;
  queue.all = false;
  renderTopThree(state.report?.flags ?? []);
  if (window.scrollY > ($("start-here")?.offsetTop ?? 0)) $("start-here")?.scrollIntoView({ block: "start" });
});
$("start-here")?.addEventListener("change", (event) => {
  const key = { "q-person": "person", "q-area": "area" }[event.target.id];
  if (!key) return;
  queue.f[key] = event.target.value;
  queue.all = false;
  renderTopThree(state.report?.flags ?? []);
});
$("start-here")?.addEventListener("input", (event) => {
  if (event.target.id !== "q-search") return;
  queue.f.q = event.target.value;
  renderTopThree(state.report?.flags ?? []);
});

/**
 * One message for everything a person has open: each ticket once, with where it is, when
 * it is due and the question to answer, the same reasoning as a single ticket's nudge.
 * For Alex to send himself; nothing is sent from here.
 */
function groupNudgeText(g) {
  const tasks = state.flagCtx?.tasks ?? new Map();
  const seen = new Set();
  const lines = [];
  const found = [];
  const addTicket = (id, fallbackName, fallbackUrl) => {
    const key = String(id);
    if (seen.has(key)) return;
    seen.add(key);
    const task = tasks.get(key);
    if (task) {
      found.push(task);
      const f = ticketFacts(task);
      const url = task.url ?? fallbackUrl;
      lines.push(`"${task.name}": ${f.where} ${f.ask}${url ? ` ${url}` : ""}`);
    } else if (fallbackName) lines.push(`"${fallbackName}"${fallbackUrl ? ` ${fallbackUrl}` : ""}`);
  };
  for (const f of g.flags) {
    const subject = subjectOf(f);
    if (subject.type === "task") addTicket(baseId(subject.id), subject.label, subject.url ?? f.url);
    else if (Array.isArray(f.values?.tickets) && f.values.tickets.length) for (const t of f.values.tickets) addTicket(t.id, t.name, t.url);
    else if (!seen.has(f.id)) {
      seen.add(f.id);
      lines.push(f.message);
    }
  }
  const shown = lines.slice(0, 10);
  const more = lines.length - shown.length;
  const name = matchPerson(g.person)?.name ?? g.person;
  return [
    nudgeEmojis(found),
    `@${name} Can you give me a quick update on a few of your sprint items?`,
    [...shown.map((l) => `• ${l}`), ...(more > 0 ? [`• and ${more} more on the sprint board`] : [])].join("\n"),
    NUDGE_CLOSE.replace("keep it moving", "keep them moving"),
  ].filter(Boolean).join("\n\n");
}

/** Triage on several flags at once: saved one after another, drawn once at the end. */
async function saveTriageMany(flags, payload) {
  const failed = [];
  for (const f of flags) {
    try {
      const res = await fetch(`${FN}/flags`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ key: keyOf(f), layer: f.layer, ...payload }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
      state.flagEntries = { ...(state.flagEntries ?? {}), [body.key]: body.entry };
      if (body.today) state.today = body.today;
    } catch (err) {
      failed.push(err.message);
    }
  }
  renderAllFlags();
  return failed;
}

/** "Assign in ClickUp" on a nobody-assigned card: adds the assignee, then marks the cards Done. */
document.addEventListener("click", async (event) => {
  const button = event.target.closest("[data-owner-set]");
  if (!button) return;
  const box = button.closest("[data-owner-fix]");
  const ownerId = box.querySelector("[data-owner-pick]")?.value;
  const say = (text, bad = true) => {
    box.querySelector(".owner-msg")?.remove();
    box.insertAdjacentHTML("beforeend", `<span class="owner-msg ${bad ? "triage-error" : "meta"}">${esc(text)}</span>`);
  };
  if (!ownerId) return say("Choose someone first.");
  const keys = new Set(box.dataset.ownerFix.split("|"));
  const flags = (state.report?.flags ?? []).filter((f) => keys.has(keyOf(f)));
  const taskIds = flags.map((f) => baseId(subjectOf(f).id));
  const name = box.querySelector("[data-owner-pick]").selectedOptions[0]?.textContent ?? "them";
  button.disabled = true;
  say("Saving to ClickUp…", false);
  try {
    const res = await fetch(`${FN}/ticket-assignee`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ taskIds, assigneeId: ownerId }) });
    const body = await res.json().catch(() => ({}));
    if (!res.ok && !body.set?.length) throw new Error(body.error ?? body.failed?.[0]?.error ?? `HTTP ${res.status}`);
    const done = new Set((body.set ?? []).map(String));
    for (const t of state.report?.detail?.clickup?.tasks ?? []) {
      if (done.has(String(t.id))) t.assignees = [...(t.assignees ?? []), { id: ownerId, username: body.assignee?.name ?? name }];
    }
    const failed = await saveTriageMany(
      flags.filter((f) => done.has(baseId(subjectOf(f).id))),
      { status: "done", note: `Assigned to ${body.assignee?.name ?? name} in ClickUp` },
    );
    if (body.failed?.length || failed.length) alert(`Assigned on ${done.size} of ${taskIds.length}. Not set: ${body.failed?.[0]?.error ?? failed[0]}`);
  } catch (err) {
    button.disabled = false;
    say(`Not set: ${err.message}`);
  }
});

$("start-here").addEventListener("click", async (event) => {
  const act = event.target.closest("[data-group-act]");
  if (!act) return;
  const box = act.closest("[data-group-person]");
  const g = state.queueGroups?.get(box?.dataset.groupPerson);
  if (!g) return;
  const panel = box.querySelector(".group-panel");
  const open = g.flags.filter((f) => !triageOf(f));
  const report = (failed) => {
    if (!failed.length) return;
    const again = $("start-here").querySelector(`[data-group-person="${CSS.escape(g.person)}"] .group-panel`) ?? panel;
    again.classList.remove("hidden");
    again.innerHTML = `<p class="triage-error">${esc(plural(failed.length, "item was", "items were"))} not saved: ${esc(failed[0])}</p>`;
  };
  if (act.dataset.groupAct === "done") return report(await saveTriageMany(open, { status: "done" }));
  if (act.dataset.groupAct === "hide") return report(await saveTriageMany(open, { status: "snoozed", calendarDays: 1, note: "hidden for today" }));
  if (act.dataset.groupAct === "nudge") {
    if (!panel.classList.contains("hidden") && panel.dataset.kind === "nudge") return panel.classList.add("hidden");
    const name = matchPerson(g.person)?.name ?? g.person;
    panel.dataset.kind = "nudge";
    panel.innerHTML = `
      <label class="wide">To ${esc(name)} <span class="meta">Copy it to send yourself, or schedule it below.</span>
        <textarea class="group-nudge-text" rows="${Math.min(14, g.flags.length + 4)}">${esc(groupNudgeText(g))}</textarea></label>
      <button type="button" class="sm" data-group-act="nudge-copy">Copy, and mark all waiting on ${esc(name)}</button>
      ${scheduleRow()}`;
    panel.classList.remove("hidden");
    return;
  }
  if (act.dataset.groupAct === "nudge-copy") {
    const name = matchPerson(g.person)?.name ?? g.person;
    try {
      await navigator.clipboard.writeText(panel.querySelector(".group-nudge-text")?.value ?? "");
    } catch {
      panel.insertAdjacentHTML("afterbegin", `<p class="triage-error">The browser would not copy. Select the message and copy it by hand.</p>`);
      return;
    }
    return report(await saveTriageMany(open, { status: "waiting", waitingOn: name }));
  }
});

$("start-here").addEventListener("click", (event) => {
  if (event.target.closest("[data-q-rockmoves]")) {
    location.hash = "rockmoves";
    return;
  }
  if (event.target.closest("[data-q-focus]")) {
    location.hash = "start";
    return setTimeout(() => $("focus")?.scrollIntoView({ behavior: "smooth", block: "start" }), 80);
  }
  const more = event.target.closest("[data-q-more]");
  const open = event.target.closest("[data-q-open]");
  if (more) queue.all = !queue.all;
  else if (open) {
    const id = open.dataset.qOpen;
    queue.open.has(id) ? queue.open.delete(id) : queue.open.add(id);
  } else return;
  renderTopThree(state.report?.flags ?? []);
});
$("start-here").addEventListener("toggle", (event) => {
}, true);

function sectionCount(name, text, urgent = false) {
  const el = $(`sec-${name}-count`);
  if (!el) return;
  el.textContent = text;
  el.classList.toggle("urgent", urgent);
}

function ageBadges(flag) {
  const out = [];
  if (flag.isNew) out.push(`<span class="chip age-new">new today</span>`);
  else if (flag.openDays) out.push(`<span class="chip">open ${esc(plural(flag.openDays, "working day", "working days"))}</span>`);
  if (flag.escalated) out.push(`<span class="chip bad" title="Left at Attention past the escalation mark, so it is now a P1">escalated</span>`);
  return out.join("");
}

function triageBanner(flag, t) {
  const what =
    t.status === "waiting"
      ? `Waiting on <strong>${esc(t.waitingOn)}</strong> until ${esc(fmtDay(t.until))}`
      : t.status === "snoozed"
        ? `Snoozed until ${esc(fmtDay(t.until))}`
        : `<strong>${esc(TRIAGE_LABEL[t.status] ?? t.status)}</strong>`;
  return `<p class="triage-state">${what}${t.note ? ` · ${esc(t.note)}` : ""}
    <button type="button" class="link-btn" data-triage="clear">Undo</button></p>`;
}

// Done and the advisor stay out; everything else that handles a flag sits under one menu.
// A compact card keeps its quick fix folded until "Fix it here".
/** What each action in Take action does, for the ⓘ beside it. */
const ACTION_HELP = {
  fix: "Opens this flag's quick fix right here on the card.",
  nudge: "Writes a short message to the person on this, for you to copy and send yourself. Nothing is sent from here. Copying it marks the flag Waiting on them for 2 working days.",
  waiting: "You have asked someone and are waiting to hear back. Pick who, and when to check back (2 working days unless you change it). It leaves your queue until then, and comes back if it still holds.",
  snooze1: "Hides it until the next working day. If the problem is still there, it comes back.",
  snooze3: "Hides it for 3 working days, skipping weekends. If the problem is still there, it comes back.",
  snooze5: "Hides it for 5 working days. If the problem is still there, it comes back.",
  done: "You fixed it. It leaves your queue; if it is still true two days later, it comes back marked ↺ so a fix that did not take is not lost. Undo from Handled.",
  advise: "Asks Claude for a recommendation on this flag: what to do, why, and the trade-offs, weighed against this quarter's rocks. One model call per click; a second click shows the same answer.",
  dismiss: "The flag is wrong, or this does not matter here. It stays hidden as long as the same problem is raised; if it clears and happens again later, it is new. Add why if you like: the Rule check counts these to find noisy rules.",
};
const SNOOZE_NOTE = " It keeps aging while hidden, so a P2 can come back as a P1.";

const infoIcon = (help) => `<span class="act-info" tabindex="0" role="note" aria-label="${esc(help)}" data-tip="${esc(help)}">i</span>`;

function triageActions(flag, { compact = false, fix = false } = {}) {
  const item = (act, label, help, extra = "") =>
    `<div class="menu-row"><button type="button" class="menu-item" data-triage="${act}"${extra}>${esc(label)}</button>${infoIcon(help)}</div>`;
  return `<div class="triage-actions">
      <span class="act-with-info"><button type="button" class="sm" data-triage="done">I fixed it</button>${infoIcon(ACTION_HELP.done)}</span>
      <details class="act-menu">
        <summary class="btn-ghost sm">Take action ▾</summary>
        <div class="act-pop">
          ${compact && fix ? item("fix-toggle", "Fix it here", ACTION_HELP.fix) : ""}
          ${item("nudge-open", "Draft a nudge", ACTION_HELP.nudge)}
          ${item("waiting-open", "Waiting on…", ACTION_HELP.waiting)}
          ${flagTask(flag) ? item("due-open", "Set due date…", "Set this ticket's due date in ClickUp. Only the due date changes.") : ""}
          <span class="menu-sep">Snooze</span>
          ${item("snooze", "1 working day", ACTION_HELP.snooze1 + SNOOZE_NOTE, ' data-days="1"')}
          ${item("snooze", "3 working days", ACTION_HELP.snooze3 + SNOOZE_NOTE, ' data-days="3"')}
          ${item("snooze", "1 week", ACTION_HELP.snooze5 + SNOOZE_NOTE, ' data-days="5"')}
          <span class="menu-sep"></span>
          ${item("dismiss-open", "Not a problem…", ACTION_HELP.dismiss)}
        </div>
      </details>
      ${flag.advisable ? `<span class="act-with-info"><button type="button" class="ghost sm advise" data-flag="${esc(flag.id)}">${esc(state.advisorButtonText)}</button>${infoIcon(ACTION_HELP.advise)}</span>` : ""}
    </div>
    <div class="triage-panel hidden"></div>`;
}

/**
 * A flag: what is wrong and why, then where to go and what to do. The first external link
 * (the ClickUp ticket, the Intelligems test) is the primary quicklink. The × hides the
 * flag for the rest of the calendar day; it is back tomorrow if the condition still holds.
 * `compact` is the Next steps card: no rule line, quick fix folded, `also` on the badges.
 */
function flagCard(flag, { compact = false, also = 0 } = {}) {
  const ctx = flagContext(flag);
  const t = triageOf(flag);
  // ClickUp links are primary; on a card without one, the first external link is.
  const primary = ctx.links.some((l) => l.clickup) ? -1 : ctx.links.findIndex((l) => l.external);
  const links = ctx.links
    .map((l, i) =>
      l.more
        ? `<span class="ql more">${esc(l.label)}</span>`
        : l.external
          ? `<a class="ql${l.clickup || i === primary ? " primary" : ""}" href="${esc(l.href)}" target="_blank" rel="noreferrer"${l.title ? ` title="${esc(l.title)}"` : ""}>${esc(l.label)} ↗</a>`
          : `<a class="ql" href="${esc(l.href)}">${esc(l.label)}</a>`,
    )
    .join("");
  const fix = t ? "" : quickFix(flag);
  const badges = `${also ? `<span class="chip">+${esc(also)} more on this ticket</span>` : ""}${ageBadges(flag)}`;
  return `
      <div class="flag sev-${esc(flag.severity)}${compact ? " ns-compact" : ""}"${t ? " data-triaged" : ""} data-flag="${esc(flag.id)}" data-key="${esc(keyOf(flag))}" data-layer="${esc(flag.layer)}">
        ${t ? "" : `<button type="button" class="flag-x" data-triage="ask" title="Close: fixed, dismiss for today, or never show again" aria-label="Close this card">×</button>`}
        <p class="msg">${esc(flag.message)}</p>
        <p class="meta" title="${esc(flag.rule)}">${esc(AREA_LABEL[flag.layer] ?? layerLabel(flag.layer))}${ctx.owners.length ? ` · ${esc(ctx.owners.join(", "))}` : ""}</p>
        ${badges || links ? `<div class="flag-foot">${links ? `<span class="quicklinks">${links}</span>` : ""}<span class="flag-badges">${badges}</span></div>` : ""}
        ${t ? triageBanner(flag, t) : `${fix}${triageActions(flag, { compact, fix: Boolean(fix) })}`}
        <div class="advice hidden"></div>
      </div>`;
}

/* --------------------------- needs your attention ---------------------------
   A flag names its subject by type and id. These lookups turn that into who owns it and
   where to go to fix it: the ClickUp ticket, the rock editor, the test's readout and its
   Intelligems page. Subject ids carry a suffix per rule (`<rockId>:status`,
   `<testId>:gate`), so they are matched on the part before the first colon. */

const AREA_LABEL = { 1: "Rocks", cross: "Team", 3: "Tests", 2: "Sprint", 0: "Store" };
const AREA_ORDER = ["1", "cross", "3", "2", "0"]; // the same order sortFlags uses
const NO_OWNER = "No owner";

const baseId = (id) => String(id ?? "").split(":")[0];
const ruleLabel = (rule) => {
  const s = String(rule ?? "").split(".").pop().replace(/_/g, " ");
  return s.charAt(0).toUpperCase() + s.slice(1);
};

function flagContextIndex(report) {
  const d = report.detail ?? {};
  return {
    tasks: new Map((d.clickup?.tasks ?? []).map((t) => [String(t.id), t])),
    tests: new Map((d.intelligems?.tests ?? []).map((t) => [String(t.id), t])),
    rocks: new Map([...(d.leadership?.queue ?? []), ...(d.leadership?.backlog ?? [])].map((r) => [String(r.id), r])),
  };
}

/** The flag's subject. Reports from before clickup.stale_in_status carried one rebuild it from the id. */
function subjectOf(flag) {
  if (flag.subject) return flag.subject;
  if (flag.rule === "clickup.stale_in_status") {
    return { type: "task", id: flag.id.slice(flag.id.indexOf(":") + 1), label: null, url: flag.url ?? null };
  }
  return { type: "none", id: flag.id, label: null };
}

function flagContext(flag) {
  const idx = state.flagCtx ?? { tasks: new Map(), tests: new Map(), rocks: new Map() };
  const subject = subjectOf(flag);
  const id = baseId(subject.id);
  const links = [];
  let owners = [];
  let itemLabel = subject.label;
  let url = null;

  switch (subject.type) {
    case "task": {
      const task = idx.tasks.get(id);
      itemLabel ??= task?.name;
      // The assignees: a nudge goes to the person doing the work.
      owners = [...new Set((task?.assignees ?? []).map((u) => u.username).filter(Boolean))];
      url = subject.url ?? flag.url ?? task?.url ?? null;
      // ClickUp only: a Sprint link was the same on every ticket.
      if (url) links.push({ label: "ClickUp", href: url, external: true, clickup: true });
      break;
    }
    case "test": {
      const test = idx.tests.get(id);
      itemLabel ??= test?.name;
      // The Tests view's notes, when loaded, are newer than the report: an owner chosen
      // there this afternoon counts now rather than at tomorrow's run.
      const assignee = state.testNotes?.notes?.[id]?.assignee;
      const named = assignee ? (state.testNotes.assignees ?? []).find((p) => String(p.id) === String(assignee))?.name : null;
      const owner = named ?? test?.owner?.name;
      if (owner) owners = [owner];
      url = test?.consoleUrl ?? null;
      if (test) links.push({ label: "AB Testing", href: AB_TESTING, external: true });
      if (url) links.push({ label: "Intelligems", href: url, external: true });
      break;
    }
    case "priority": {
      const rock = idx.rocks.get(id);
      if (rock?.owner?.name) owners = [rock.owner.name];
      links.push({ label: "Edit rock", href: `#rocks/${encodeURIComponent(id)}` });
      if (rock?.intelligemsExperienceId) {
        links.push({ label: "AB Testing", href: AB_TESTING, external: true });
      }
      break;
    }
    case "person":
      owners = subject.label ? [subject.label] : [];
      links.push({ label: "Their rocks", href: `#rocks/${encodeURIComponent(subject.label ?? "")}` });
      // Person subject ids start with their ClickUp id (`<id>:carried:<week>`); the 1:1 page opens on it.
      if (subject.id) links.push({ label: "Their 1:1", href: `#people/${encodeURIComponent(String(subject.id).split(":")[0])}` });
      break;
    case "field":
      // The dropdown flags are fixed by relinking rocks; the missing-field ones in Setup.
      links.push(String(flag.rule).startsWith("leadership.dropdown_") ? { label: "Rocks", href: "#rocks" } : { label: "Setup", href: "#setup" });
      break;
    case "list":
      // Tickets that left the list: a link to each, so they can be checked in ClickUp.
      for (const t of (flag.values?.tasks ?? []).filter((x) => x.url).slice(0, 5)) {
        links.push({ label: String(t.name).length > 40 ? `${String(t.name).slice(0, 38)}…` : t.name, href: t.url, external: true });
      }
      links.push({ label: "Sprint Management", href: "#sprint" });
      break;
    case "queue":
    case "swingOption":
      links.push({ label: "Rocks", href: "#rocks" });
      break;
    case "metric":
      links.push({ label: "Ecom Reporting Hub", href: ECOM_HUB, external: true });
      break;
  }
  // A flag about a person or a rock names several tickets: each gets its ClickUp link,
  // ahead of the in-app ones. A long list stops at four and the rest are a count.
  const tickets = Array.isArray(flag.values?.tickets) ? flag.values.tickets.filter((t) => t?.url) : [];
  if (subject.type !== "task" && tickets.length) {
    const short = (name) => (String(name).length > 28 ? `${String(name).slice(0, 26).trimEnd()}…` : String(name));
    links.unshift(
      ...tickets.slice(0, 4).map((t) => ({ label: short(t.name), title: t.name, href: t.url, external: true, clickup: true })),
      ...(tickets.length > 4 ? [{ label: `+${tickets.length - 4} more`, more: true }] : []),
    );
  }
  return { owners, links, url, itemKey: `${subject.type}:${id}`, itemLabel: itemLabel ?? ruleLabel(flag.rule) };
}

/* -------------------------------- quick fixes --------------------------------
   A Layer 1 flag is about a rock, and rocks are this system's own data, so the fix can
   sit on the flag: the one field the rule is about, saved through the same rocks API
   the editor uses, versioned and audited the same way. A flag fixed here is marked Done,
   and the next run clears it for good once the rule no longer fires.

   ClickUp and Intelligems flags get no quick fix. The system does not write to those
   platforms; their links go there instead. */

const todayKey = () => state.today ?? new Date().toISOString().slice(0, 10);
const rockById = (id) => (state.rocks?.rocks ?? []).find((r) => String(r.id) === String(id)) ?? null;

/* When the rocks come from Supabase they are read only here. What can still be set is
   what only this app holds, per rock and per tactic: the ClickUp owner, the Big Swing,
   and the links. */
const fromSupabase = () => state.rocks?.source === "supabase";
const SB_NOTE = "This rock comes from Supabase. Change it in the standup app; the dashboard reads it from there.";
/** Every Big Swing option a rock is reached through: its own and, from Supabase, its tactics'. */
const swingIdsOf = (r) => (r?.clickupBigSwingOptionIds ?? (r?.clickupBigSwingOptionId ? [r.clickupBigSwingOptionId] : [])).map(String);
const ownsSwing = (r, optionId) => optionId != null && swingIdsOf(r).includes(String(optionId));
/** A rock, or a Supabase tactic, by id: anything a Big Swing or an owner can be set on. */
function linkTargetById(id) {
  for (const r of state.rocks?.rocks ?? []) {
    if (String(r.id) === String(id)) return { ...r, kind: "rock" };
    for (const t of r.tactics ?? []) if (String(t.id) === String(id)) return { ...t, kind: "tactic", rock: r };
  }
  return null;
}

/** Rules whose fix is one field on one rock: what to show and what it writes. */
const ROCK_FIXES = {
  "leadership.mini_readout_overdue": "checkin",
  "leadership.mini_readout_unknown": "checkin",
  "leadership.check_in_overdue": "checkin",
  "leadership.rock_at_risk": "status",
  "leadership.shipped_without_date": "shipped",
  "leadership.rock_without_kpi": "kpi",
  "leadership.unassigned": "owner",
  "leadership.rock_not_linked": "link",
  "crosslayer.rock_work_stalled": "stalled",
};

/**
 * Who should be on the tickets with nobody assigned: a roster picker that adds the
 * assignee in ClickUp, then marks the cards Done.
 */
function ownerPicker(flags, { label = "Assign to" } = {}) {
  const people = (state.people ?? []).filter((p) => p.clickupUserId);
  const options = [...(state.me ? [{ clickupUserId: state.me, name: "Me" }] : []), ...people];
  if (!options.length) return "";
  const guess = "";
  return `<div class="quick-fix" data-owner-fix="${esc(flags.map(keyOf).join("|"))}">
      <label>${esc(label)} <select class="sm" data-owner-pick><option value="">Choose…</option>${options
        .map((p) => `<option value="${esc(p.clickupUserId)}"${String(p.clickupUserId) === String(guess) ? " selected" : ""}>${esc(p.name)}</option>`)
        .join("")}</select></label>
      <button type="button" class="sm" data-owner-set>Assign in ClickUp</button>
    </div>`;
}

/* --------------------------------- set ROCK ---------------------------------
   On a card about tickets with no ROCK (the ClickUp field once called Big Swing): pick a
   live rock per ticket and set it in ClickUp (netlify/functions/ticket-rock.mjs). */

const ROCK_FIX_RULES = new Set(["clickup.no_big_swing_set", "crosslayer.no_big_swing", "crosslayer.unrelated_pile"]);

/** Active rocks with a ClickUp ROCK option: what a ticket can be put on. Mirrors src/send/clickup-rock.js. */
function rockChoices() {
  return (state.report?.detail?.leadership?.queue ?? [])
    .filter((r) => r.state === "active")
    .map((r) => ({ id: r.id, title: r.title, bau: Boolean(r.bau), optionIds: r.clickupBigSwingOptionIds ?? (r.clickupBigSwingOptionId ? [r.clickupBigSwingOptionId] : []) }))
    .filter((r) => r.optionIds.length)
    .sort((a, b) => a.bau - b.bau || a.title.localeCompare(b.title));
}

/** The open tickets a flag is about that have no ROCK on a live rock. */
function ticketsWithoutRock(flag) {
  const tasks = state.flagCtx?.tasks ?? new Map();
  const live = new Set(rockChoices().flatMap((r) => r.optionIds.map(String)));
  const unplaced = (t) => t && t.bucket !== "done" && !t.archived && !(t.bigSwing?.optionId && live.has(String(t.bigSwing.optionId)));
  const subject = subjectOf(flag);
  if (subject.type === "task") return [tasks.get(baseId(subject.id))].filter(unplaced);
  if (subject.type === "person") {
    const who = baseId(subject.id);
    return [...tasks.values()].filter((t) => (t.assignees ?? []).some((u) => String(u.id) === who)).filter(unplaced);
  }
  return [];
}

function rockPicker(flag) {
  const tickets = ticketsWithoutRock(flag).slice(0, 8);
  const rocks = rockChoices();
  if (!tickets.length || !rocks.length) return "";
  const options = `<option value="">ROCK…</option>${rocks.map((r) => `<option value="${esc(r.id)}">${esc(r.title)}</option>`).join("")}`;
  return `<div class="quick-fix rock-fix" data-rock-fix="${esc(keyOf(flag))}">
      <p class="rock-fix-head">Set ROCK in ClickUp</p>
      ${tickets
        .map((t) => `<div class="rock-fix-row">
          <span class="rock-fix-name">${t.url ? `<a href="${esc(t.url)}" target="_blank" rel="noreferrer">${esc(t.name)}</a>` : esc(t.name)}</span>
          <select class="sm" data-rock-pick="${esc(t.id)}" aria-label="ROCK for ${esc(t.name)}">${options}</select>
        </div>`)
        .join("")}
      <div class="rock-fix-acts"><button type="button" class="sm" data-rock-set>Set ROCK</button><span class="rock-fix-msg meta"></span></div>
    </div>`;
}

/* The same pick on the compact row, so a ROCK is set without opening the card (Alex,
   2026-12-08: "allow me to set rock directly here ... there is no set rock dropdown"). One
   ticket gets the dropdown in place; a card about several opens to the full picker. When
   nothing can be picked, the row says why instead of showing an empty control. */
function inlineRockFix(flag) {
  if (!ROCK_FIX_RULES.has(flag.rule) || triageOf(flag)) return "";
  const tickets = ticketsWithoutRock(flag);
  const rocks = rockChoices();
  if (!rocks.length) return `<span class="meta q-rockfix-why">No live rock has a ClickUp ROCK option yet: link one on Rocks.</span>`;
  if (!tickets.length) return "";
  if (tickets.length > 1) return `<button type="button" class="sm" data-q-open="${esc(flag.id)}">Set ROCK on ${esc(tickets.length)} tickets…</button>`;
  const t = tickets[0];
  return `<span class="q-rockfix" data-rock-fix="${esc(keyOf(flag))}">
      <select class="sm" data-rock-pick="${esc(t.id)}" aria-label="ROCK for ${esc(t.name)}"><option value="">Choose a ROCK…</option>${rocks.map((r) => `<option value="${esc(r.id)}">${esc(r.title)}</option>`).join("")}</select>
      <button type="button" class="sm" data-rock-set>Set ROCK</button>
      <span class="rock-fix-msg meta"></span>
    </span>`;
}

document.addEventListener("click", async (event) => {
  const button = event.target.closest("[data-rock-set]");
  if (!button) return;
  const box = button.closest("[data-rock-fix]");
  const say = (text, bad = false) => {
    const el = box.querySelector(".rock-fix-msg");
    el.textContent = text;
    el.classList.toggle("triage-error", bad);
  };
  const picks = [...box.querySelectorAll("[data-rock-pick]")].filter((sel) => sel.value).map((sel) => ({ taskId: sel.dataset.rockPick, rockId: sel.value }));
  if (!picks.length) return say("Choose a ROCK for at least one ticket.", true);
  const byRock = new Map();
  for (const p of picks) byRock.set(p.rockId, [...(byRock.get(p.rockId) ?? []), p.taskId]);
  button.disabled = true;
  say("Saving to ClickUp…");
  const done = [];
  const failed = [];
  for (const [rockId, taskIds] of byRock) {
    try {
      const res = await fetch(`${FN}/ticket-rock`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ taskIds, rockId }) });
      const body = await res.json().catch(() => ({}));
      if (!res.ok && !body.set?.length) throw new Error(body.error ?? body.failed?.[0]?.error ?? `HTTP ${res.status}`);
      for (const id of body.set ?? []) {
        const t = state.flagCtx?.tasks.get(String(id));
        if (t) t.bigSwing = { optionId: body.rock.optionId, label: body.rock.title };
        done.push(id);
      }
      for (const f of body.failed ?? []) failed.push(f.error);
    } catch (err) {
      failed.push(err.message);
    }
  }
  if (!done.length) {
    button.disabled = false;
    return say(`Not set: ${failed[0]}`, true);
  }
  // The card is handled once none of its tickets is left without a ROCK.
  const flag = (state.report?.flags ?? []).find((f) => keyOf(f) === box.dataset.rockFix);
  if (flag && !ticketsWithoutRock(flag).length) {
    await saveTriageMany([flag], { status: "done", note: `ROCK set in ClickUp on ${plural(done.length, "ticket", "tickets")}` });
  } else {
    renderAllFlags();
  }
  if (failed.length) alert(`ROCK set on ${done.length}. Not set on ${failed.length}: ${failed[0]}`);
});

/* -------------------------------- set due date --------------------------------
   On a card about a ticket's due date (none, overdue, due and not started), or from Take
   action on any ticket card: pick a date and set it in ClickUp (netlify/functions/ticket-due.mjs). */

const DUE_RULES = new Set(["nextstep.no_due_date", "nextstep.overdue", "nextstep.due_not_started"]);

/** The open ticket a flag is about, if it is about one. */
function flagTask(flag) {
  const sub = subjectOf(flag);
  const t = sub.type === "task" ? state.flagCtx?.tasks.get(baseId(sub.id)) : null;
  return t && t.bucket !== "done" ? t : null;
}

/** Friday this week, or next Friday from the weekend, as YYYY-MM-DD. */
function nextFriday() {
  const d = new Date();
  const add = (5 - d.getDay() + 7) % 7 || (d.getDay() === 5 ? 0 : 7);
  d.setDate(d.getDate() + add);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function dueFix(flag) {
  const t = flagTask(flag);
  if (!t) return "";
  const today = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  const min = `${today.getFullYear()}-${pad(today.getMonth() + 1)}-${pad(today.getDate())}`;
  const now = t.dueDate ? `Now due ${new Date(t.dueDate).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" })}.` : "No due date yet.";
  return `<div class="quick-fix due-fix" data-due-fix="${esc(keyOf(flag))}" data-task="${esc(t.id)}">
      <label>Due date <input type="date" class="sm" data-due-date min="${min}" value="${esc(nextFriday())}"></label>
      <button type="button" class="sm" data-due-set>Set in ClickUp</button>
      <span class="meta">${esc(now)}</span>
      <span class="due-msg meta"></span>
    </div>`;
}

document.addEventListener("click", async (event) => {
  const button = event.target.closest("[data-due-set]");
  if (!button) return;
  const box = button.closest("[data-due-fix]");
  const msg = box.querySelector(".due-msg");
  const date = box.querySelector("[data-due-date]")?.value;
  if (!date) {
    msg.textContent = "Pick a date.";
    return;
  }
  button.disabled = true;
  msg.textContent = "Saving to ClickUp…";
  try {
    const res = await fetch(`${FN}/ticket-due`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ taskId: box.dataset.task, date }) });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
    const t = state.flagCtx?.tasks.get(String(box.dataset.task));
    if (t) t.dueDate = body.dueDate;
    const when = new Date(body.dueDate).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" });
    // A card about the due date is handled by setting one; any other card just learns the date.
    const flag = (state.report?.flags ?? []).find((f) => keyOf(f) === box.dataset.dueFix);
    if (flag && DUE_RULES.has(flag.rule)) await saveTriageMany([flag], { status: "done", note: `Due date set to ${when} in ClickUp` });
    else {
      msg.textContent = `Due ${when} in ClickUp.`;
      button.disabled = false;
    }
  } catch (err) {
    button.disabled = false;
    msg.textContent = `Not set: ${err.message}`;
    msg.classList.add("triage-error");
  }
});

function quickFix(flag) {
  if (flag.rule === "nextstep.no_assignee") return ownerPicker([flag]);
  if (DUE_RULES.has(flag.rule)) return dueFix(flag);
  if (ROCK_FIX_RULES.has(flag.rule)) return rockPicker(flag);
  // A rock off course: every reason with its fix, and the plan to re-plan it in.
  if (flag.rule === "leadership.rock_off_course") {
    const signals = flag.values?.signals ?? [];
    return `<div class="quick-fix quick-fix-rows">
      ${signals.length ? `<ul class="plain qp-flag-sigs">${signals.map((x) => `<li class="qp-sig ${esc(x.level)}">${esc(x.text)}. <span class="meta">Fix: ${esc(x.fix)}.</span></li>`).join("")}</ul>` : ""}
      <a class="ql primary" href="#plan/${esc(baseId(subjectOf(flag).id))}">Open in the Quarter plan</a>
    </div>`;
  }
  if (!String(flag.rule).startsWith("leadership.") && !["crosslayer.big_swing_without_rock", "crosslayer.rock_work_stalled"].includes(flag.rule)) return "";
  if (!state.rocks) return `<div class="quick-fix"><span class="meta">Loading the rock to edit…</span></div>`;
  const subject = subjectOf(flag);
  const kind = ROCK_FIXES[flag.rule];

  if (kind) {
    const rock = rockById(baseId(subject.id));
    if (!rock) return "";
    const id = esc(rock.id);
    const field = (inner) => `<div class="quick-fix" data-rock="${id}">${inner}</div>`;
    // Status, check-ins, KPI and dates live in Supabase. The owner and the Big Swing are
    // still this app's, so those two fixes stay.
    if (fromSupabase() && !["owner", "link"].includes(kind)) {
      const tickets = (flag.values?.tickets ?? [])
        .map((t) => `<a href="${esc(t.url ?? "#")}" target="_blank" rel="noreferrer">${esc(t.name)} · ${esc(t.idleDays)}d ↗</a>`)
        .join("");
      return field(`<span class="meta">${esc(SB_NOTE)}</span>${tickets ? `<span class="flag-links">${tickets}</span>` : ""}`);
    }
    switch (kind) {
      case "checkin":
        return field(`
          <button type="button" class="sm" data-qf="checkin-today">Checked in today</button>
          <label>or on <input type="date" class="sm" data-qf-input="checkInDate" value="${esc(rock.checkInDate ?? "")}"></label>
          <button type="button" class="ghost sm" data-qf="save" data-field="checkInDate">Save date</button>`);
      case "stalled": {
        // Say it is in trouble, or that you looked and it is fine; the tickets are where to
        // see why it stopped.
        const tickets = (flag.values?.tickets ?? [])
          .map((t) => `<a href="${esc(t.url ?? "#")}" target="_blank" rel="noreferrer">${esc(t.name)} · ${esc(t.idleDays)}d ↗</a>`)
          .join("");
        return field(`
          ${rock.status === "at_risk" ? "" : `<button type="button" class="sm" data-qf="set" data-field="status" data-value="at_risk">Mark At Risk</button>`}
          <button type="button" class="ghost sm" data-qf="checkin-today">Checked in today</button>
          ${tickets ? `<span class="flag-links">${tickets}</span>` : ""}`);
      }
      case "status":
        return field(`
          <span class="meta">Status</span>
          <button type="button" class="sm" data-qf="set" data-field="status" data-value="on_track">Back on track</button>
          <button type="button" class="ghost sm" data-qf="set" data-field="status" data-value="done">Done</button>
          <button type="button" class="ghost sm" data-qf="set" data-field="state" data-value="backlog">Move to backlog</button>`);
      case "shipped":
        return field(`
          <label>Shipped on <input type="date" class="sm" data-qf-input="shippedAt" max="${esc(todayKey())}" value="${esc(todayKey())}"></label>
          <button type="button" class="sm" data-qf="save" data-field="shippedAt">Save</button>`);
      case "kpi":
        return field(`
          <label class="grow">KPI <input type="text" class="sm" data-qf-input="kpi" placeholder="The number that says whether it worked"></label>
          <button type="button" class="sm" data-qf="save" data-field="kpi">Save</button>`);
      case "owner": {
        const people = state.rocks.people ?? [];
        return field(`
          <label>Owner <select class="sm" data-qf-input="owner"><option value="">Choose…</option>${people.map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join("")}</select></label>
          <button type="button" class="sm" data-qf="save" data-field="owner">Assign</button>
          ${fromSupabase() ? "" : `<button type="button" class="ghost sm" data-qf="set" data-field="state" data-value="backlog">Move to backlog</button>`}`);
      }
      case "link": {
        // Tickets reach a rock through the Big Swing field, so that is the link to set.
        const swings = state.rocks.bigSwingOptions ?? { available: false, options: [] };
        if (!swings.available || !swings.options?.length) return field(`<span class="meta">The Big Swing options could not be loaded${swings.reason ? `: ${esc(swings.reason)}` : ""}. Use Edit rock.</span>`);
        return field(`
          <label>Big Swing <select class="sm" data-qf-input="clickupBigSwingOptionId"><option value="">Choose…</option>${swings.options.map((o) => `<option value="${esc(o.id)}"${o.label.toLowerCase() === String(rock.title).toLowerCase() ? " selected" : ""}>${esc(o.label)}</option>`).join("")}</select></label>
          <button type="button" class="sm" data-qf="save" data-field="clickupBigSwingOptionId">Link</button>`);
      }
    }
  }

  // Work on a Big Swing no live rock claims. Per Big Swing: add it as a rock, owned by
  // the person doing the work and linked to it; or link an existing rock to it; or, when
  // its rock is in the backlog, make that rock active.
  if (flag.rule === "crosslayer.big_swing_without_rock") {
    // Older reports carry names only; those can still be added, just not linked by id.
    const refs = (flag.values?.swingRefs ?? (flag.values?.swings ?? []).map((label) => ({ label, optionId: null, parkedRockId: null }))).filter((ref) => !swingClaimed(ref));
    if (!refs.length) return "";
    return `<div class="quick-fix quick-fix-rows" data-multi="${esc(flag.rule)}">
      ${refs.map((ref) => swingRow(ref, { ownerId: flag.values?.ownerId ?? "" })).join("")}
      <span class="meta">${
        fromSupabase()
          ? "Link it to the rock or tactic it serves. If it is new work, add the tactic in the standup app first."
          : `A new rock is active, on track, owned by ${esc(subjectOf(flag).label ?? "them")} and linked to the Big Swing. Edit it afterwards for the KPI and dates.`
      }</span>
    </div>`;
  }

  // A Big Swing option in ClickUp that no live rock claims. The same fixes, plus an owner
  // to choose (nobody is doing the work in this flag's view) and "Not a rock", for an
  // option that is ongoing work rather than a project; that sets this one flag aside
  // while the option stays unclaimed, and the others stay.
  if (flag.rule === "leadership.dropdown_orphan_option") {
    const ref = { label: flag.values?.label ?? subjectOf(flag).label, optionId: flag.values?.optionId ?? null, parkedRockId: flag.values?.parkedRockId ?? null };
    if (!ref.optionId || swingClaimed(ref)) return "";
    return `<div class="quick-fix quick-fix-rows">
      ${swingRow(ref, { chooseOwner: true, notARock: true })}
      <span class="meta">${
        fromSupabase()
          ? "Link it to the rock or tactic it serves, or set it aside as not a rock."
          : "A new rock is active and on track, linked to this Big Swing. Edit it afterwards for the KPI and dates."
      }</span>
    </div>`;
  }

  // Rocks linked to a Big Swing option that is no longer in the dropdown: relink each.
  // Reports from before the flag carried rock ids name rocks by title only.
  if (flag.rule === "leadership.dropdown_missing_option") {
    // A Supabase rock can hold several Big Swings through its tactics; relink in the editor.
    if (fromSupabase()) return `<div class="quick-fix"><span class="meta">Open the rock on Planning › Rocks and relink the rock or tactic whose ROCK option is gone.</span></div>`;
    const swings = state.rocks.bigSwingOptions ?? { available: false, options: [] };
    const current = new Set((swings.options ?? []).map((o) => String(o.id)));
    const rocks = (flag.values?.missing ?? [])
      .map((m) => (typeof m === "string" ? (state.rocks.rocks ?? []).find((r) => r.title === m) : rockById(m.id)))
      .filter((r) => r && r.state === "active" && !current.has(String(r.clickupBigSwingOptionId ?? "")));
    if (!rocks.length) return "";
    if (!swings.available || !swings.options?.length) return `<div class="quick-fix"><span class="meta">The Big Swing options could not be loaded${swings.reason ? `: ${esc(swings.reason)}` : ""}. Use Edit rock.</span></div>`;
    const choices = (rock) =>
      swings.options.map((o) => `<option value="${esc(o.id)}"${o.label.toLowerCase() === String(rock.title).toLowerCase() ? " selected" : ""}>${esc(o.label)}</option>`).join("");
    return `<div class="quick-fix quick-fix-rows" data-multi="${esc(flag.rule)}">
      ${rocks
        .map((r) => `<div class="qf-row" data-rock="${esc(r.id)}">
          <span class="qf-title">${esc(r.title)}</span>
          <select class="sm" data-qf-input="clickupBigSwingOptionId"><option value="">Choose a Big Swing…</option>${choices(r)}</select>
          <button type="button" class="sm" data-qf="save" data-field="clickupBigSwingOptionId">Link</button>
        </div>`)
        .join("")}
      <span class="meta">No option for it? Add one to the Big Swing field in ClickUp, then refresh.</span>
    </div>`;
  }

  // Too many rocks on one person, or unassigned rocks with nobody free: the fix is a
  // choice of which rocks go to the backlog, so list them.
  const backloggable =
    flag.rule === "leadership.over_capacity"
      ? (state.rocks.rocks ?? []).filter((r) => r.state === "active" && String(r.owner) === String(subject.id))
      : flag.rule === "leadership.should_be_backlogged"
        ? (state.rocks.rocks ?? []).filter((r) => r.state === "active" && !r.owner)
        : [];
  if (!backloggable.length) return "";
  if (fromSupabase()) return `<div class="quick-fix"><span class="meta">Rocks come from Supabase, so there is no backlog here. Reassign owners on the Rocks tab, or change the rocks in the standup app.</span></div>`;
  return `<div class="quick-fix quick-fix-list" data-multi="${esc(flag.rule)}">
    <span class="meta">Move to the backlog:</span>
    ${backloggable
      .map((r) => `<span class="qf-rock" data-rock="${esc(r.id)}">${esc(r.title)}
          <button type="button" class="ghost sm" data-qf="set" data-field="state" data-value="backlog">Backlog</button></span>`)
      .join("")}
  </div>`;
}

/** Whether a live (active or shipped) rock already claims a Big Swing, by id or name. */
function swingClaimed(ref) {
  return (state.rocks?.rocks ?? []).some(
    (r) =>
      (r.state === "active" || r.state === "shipped") &&
      ((ref.optionId && ownsSwing(r, ref.optionId)) ||
        String(r.title).trim().toLowerCase() === String(ref.label).trim().toLowerCase()),
  );
}

/**
 * One row of fixes for a Big Swing no live rock claims: add it as a rock, make its
 * backlog rock active, or link an existing rock to it. Shared by the person-level flag
 * (who is working on it) and the option-level one (nobody yet).
 */
function swingRow(ref, { ownerId = "", chooseOwner = false, notARock = false } = {}) {
  const sorted = (state.rocks?.rocks ?? []).slice().sort((a, b) => String(a.title).localeCompare(String(b.title)));
  const parked = ref.parkedRockId ? rockById(ref.parkedRockId) : null;
  // A rock named nearly the same ("Ready to Pour" for "New Products: Ready to Pour") is
  // almost always the one meant, so it is offered first.
  const likely = ref.optionId ? likelyRock(ref.label, sorted) : null;
  // From Supabase, the choices are each rock and the open tactics under it.
  const targets = fromSupabase()
    ? sorted.flatMap((r) => [r, ...(r.tactics ?? []).filter((t) => t.status !== "done").map((t) => ({ ...t, label: `${r.title} › ${t.title}` }))])
    : sorted;
  const best = ref.optionId && fromSupabase() ? likelyRock(ref.label, targets) : likely;
  const rockChoices = targets
    .map((r) => `<option value="${esc(r.id)}"${r.id === best?.id ? " selected" : ""}>${esc(r.label ?? r.title)}${!r.state || r.state === "active" ? "" : ` (${esc(r.state)})`}</option>`)
    .join("");
  const owners = (state.rocks?.people ?? []).map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join("");
  return `<div class="qf-row" data-swing="${esc(ref.label)}" data-swing-id="${esc(ref.optionId ?? "")}" data-owner="${esc(ownerId)}">
    <span class="qf-title">${esc(ref.label)}</span>
    ${fromSupabase()
      ? ""
      : parked && parked.state === "backlog"
        ? `<button type="button" class="sm" data-qf="swing-activate" data-rock-id="${esc(parked.id)}">Make "${esc(parked.title)}" active</button>`
        : `${chooseOwner ? `<select class="sm" data-qf-input="swing-owner" aria-label="Owner"><option value="">Owner…</option>${owners}</select>` : ""}
         <button type="button" class="sm" data-qf="swing-add">Add as rock</button>`}
    ${ref.optionId
      ? `<select class="sm" data-qf-input="swing-rock" aria-label="Existing rock"><option value="">${fromSupabase() ? "link a rock or tactic…" : "or link a rock…"}</option>${rockChoices}</select>
         <button type="button" class="${best ? "" : "ghost "}sm" data-qf="swing-link">Link</button>
         ${best ? `<span class="meta">Looks like "${esc(best.title)}"</span>` : ""}`
      : ""}
    ${notARock ? `<button type="button" class="ghost sm" data-qf="swing-not-rock" title="Ongoing work, not a project: set this flag aside">Not a rock</button>` : ""}
  </div>`;
}

/**
 * The rock most likely meant by a Big Swing name that matches no rock exactly: the one
 * sharing the most words with it, as long as it shares at least half of the shorter
 * name's words. Null when nothing is close, rather than a guess.
 */
function likelyRock(label, rocks) {
  const words = (s) => new Set(String(s).toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 1));
  const want = words(label);
  let best = null;
  let bestScore = 0;
  for (const r of rocks) {
    const have = words(r.title);
    const shared = [...want].filter((w) => have.has(w)).length;
    const score = shared / Math.max(1, Math.min(want.size, have.size));
    if (shared > 0 && score > bestScore) {
      best = r;
      bestScore = score;
    }
  }
  return bestScore >= 0.5 ? best : null;
}

/** What a fix did, in words, kept as the Done note so the Parked view says how it was fixed. */
function fixNote(field, value) {
  const people = new Map((state.rocks?.people ?? []).map((p) => [p.id, p.name]));
  if (field === "checkInDate") return `Checked in ${value}`;
  if (field === "shippedAt") return `Shipped date set to ${value}`;
  if (field === "kpi") return `KPI set: ${value}`;
  if (field === "owner") return `Assigned to ${people.get(value) ?? value}`;
  if (field === "clickupBigSwingOptionId") return "Linked to a Big Swing";
  if (field === "status") return `Status set to ${(state.rocks?.statusLabels ?? {})[value] ?? value}`;
  if (field === "state") return `Moved to ${value}`;
  return "Fixed";
}

/**
 * Whether the change actually ends the condition. A check-in dated before the window
 * still leaves the rock overdue, and marking that flag Done would hide it while the rule
 * keeps firing, so it stays open instead.
 */
function stillOverdue(flag, field, value) {
  const tolerance = flag?.values?.toleranceWindowDays;
  if (field !== "checkInDate" || tolerance == null) return null;
  const days = Math.round((Date.parse(todayKey()) - Date.parse(value)) / 86_400_000);
  return days > tolerance ? { days, tolerance } : null;
}

function saveRockField(card, rockId, field, value) {
  return saveRockPatch(card, { id: rockId, [field]: value }, { field, value, note: fixNote(field, value) });
}

/**
 * Writes one change to the rocks: a patch to an existing rock (with its id), or a new
 * rock (without). `field` and `value` are only for the check-in rule, which needs to
 * know whether the date actually ends the overdue condition.
 */
async function saveRockPatch(card, rock, { field = null, value = null, note = "Fixed" } = {}) {
  const errorAt = card.querySelector(".quick-fix");
  try {
    if (fromSupabase()) {
      // Only the owner and the Big Swing can be set on a Supabase rock or tactic.
      const { id, ...patch } = rock;
      if (!id) throw new Error("Rocks come from Supabase. Add it in the standup app.");
      await saveLinks(id, patch);
    } else {
      const res = await fetch(`${FN}/rocks`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ rock, version: state.rocks?.version }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        // Someone changed the rocks since this page loaded: take theirs, and say so.
        if (res.status === 409) await loadRocks();
        throw new Error(body.error ?? `HTTP ${res.status}`);
      }
      state.rocks = { ...state.rocks, version: body.version, rocks: body.rocks };
      renderRocks();
    }

    // A list fix is only done when nothing is left on the list.
    const multi = card.querySelector("[data-multi]");
    const flag = findFlag(card);
    const remaining = multi && flag ? quickFix(flag) : "";
    const overdue = stillOverdue(flag, field, value);
    if (overdue) {
      showQuickFixError(errorAt ?? card, `Saved, but ${value} is ${overdue.days} days ago, past the ${overdue.tolerance} day window, so this stays open.`);
    } else if (!multi || !remaining) {
      await saveTriage(card, { status: "done", note });
    } else {
      renderAllFlags();
    }
  } catch (err) {
    showQuickFixError(errorAt ?? card, `Not saved: ${err.message}`);
  }
}

/**
 * Sets the owner, Big Swing or links on one Supabase rock or tactic, then reloads the
 * rocks so every view that draws from them catches up. Throws on a refusal.
 */
async function saveLinks(id, links) {
  const allowed = ["owner", "clickupBigSwingOptionId", "experimentLinks", "reportLinks", "websiteUrl", "notes"];
  const patch = Object.fromEntries(Object.entries(links).filter(([k]) => allowed.includes(k)));
  if (!Object.keys(patch).length) throw new Error(SB_NOTE);
  const res = await fetch(`${FN}/rocks?links=1`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id, title: linkTargetById(id)?.title ?? null, links: patch, version: state.rocks?.version }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 409) await loadRocks();
    throw new Error(body.error ?? `HTTP ${res.status}`);
  }
  await loadRocks();
}

function showQuickFixError(host, message) {
  let box = host.querySelector(".triage-error");
  if (!box) {
    box = document.createElement("p");
    box.className = "triage-error";
    host.append(box);
  }
  box.textContent = message;
}

document.addEventListener("click", (event) => {
  const el = event.target.closest("[data-qf]");
  if (!el) return;
  const card = el.closest(".flag[data-key]");

  // Unclaimed Big Swings: rows keyed on the swing, not on a rock.
  const row = el.closest("[data-swing]");
  if (card && row) {
    const label = row.dataset.swing;
    const optionId = row.dataset.swingId || null;
    if (el.dataset.qf === "swing-add") {
      const owner = row.dataset.owner || row.querySelector('[data-qf-input="swing-owner"]')?.value || null;
      return saveRockPatch(
        card,
        { title: label, state: "active", status: "on_track", owner, ...(optionId ? { clickupBigSwingOptionId: optionId } : {}) },
        { note: `Added "${label}" as a rock` },
      );
    }
    if (el.dataset.qf === "swing-not-rock") {
      return saveTriage(card, { status: "dismissed", note: `"${label}" is ongoing work, not a rock` });
    }
    if (el.dataset.qf === "swing-activate") {
      const id = el.dataset.rockId;
      return saveRockPatch(card, { id, state: "active", ...(optionId ? { clickupBigSwingOptionId: optionId } : {}) }, { note: `Made "${rockById(id)?.title ?? label}" active` });
    }
    if (el.dataset.qf === "swing-link") {
      const id = row.querySelector('[data-qf-input="swing-rock"]')?.value;
      if (!id) return showQuickFixError(el.closest(".quick-fix"), "Pick a rock first.");
      const rock = linkTargetById(id) ?? rockById(id);
      // A rock already on another Big Swing would lose that link, so say so first.
      if (rock?.clickupBigSwingOptionId && String(rock.clickupBigSwingOptionId) !== String(optionId)) {
        if (!window.confirm(`"${rock.title}" is linked to another Big Swing. Move its link to "${label}"?`)) return;
      }
      return saveRockPatch(card, { id, clickupBigSwingOptionId: optionId }, { note: `Linked "${rock?.title ?? id}" to ${label}` });
    }
    return;
  }

  const rockId = el.closest("[data-rock]")?.dataset.rock;
  if (!card || !rockId) return;

  if (el.dataset.qf === "checkin-today") return saveRockField(card, rockId, "checkInDate", todayKey());
  if (el.dataset.qf === "set") return saveRockField(card, rockId, el.dataset.field, el.dataset.value);
  if (el.dataset.qf === "save") {
    // A card fixing several rocks has one input per rock, so read the one in this row.
    const input = (el.closest("[data-rock]") ?? card).querySelector(`[data-qf-input="${el.dataset.field}"]`);
    const value = (input?.value ?? "").trim();
    if (!value) return showQuickFixError(el.closest(".quick-fix"), "Fill it in first.");
    return saveRockField(card, rockId, el.dataset.field, value);
  }
});

/* ------------------------------ triage actions ------------------------------ */

/** After ×: a few seconds to take it back, and a pointer to where it went. */
/** What a × means, asked: fixed, dismiss for today, or never show again. Resolves to the choice or null. */
function askClose(message) {
  return new Promise((resolve) => {
    document.getElementById("close-ask")?.remove();
    const box = document.createElement("div");
    box.id = "close-ask";
    box.className = "close-ask";
    box.setAttribute("role", "dialog");
    box.setAttribute("aria-modal", "true");
    box.innerHTML = `<div class="close-ask-card">
        <p class="close-ask-q">What do you want to do with this?</p>
        ${message ? `<p class="meta close-ask-msg">${esc(message.slice(0, 220))}</p>` : ""}
        <button type="button" data-close-choice="done"><strong>I fixed it</strong><span class="meta">Hidden. Comes back if it is still true in two days.</span></button>
        <button type="button" data-close-choice="today"><strong>Dismiss for today</strong><span class="meta">Back tomorrow if it is still true.</span></button>
        <button type="button" data-close-choice="never"><strong>Never show again</strong><span class="meta">Gone for good. Bring it back from Handled.</span></button>
        <button type="button" class="ghost" data-close-choice="">Cancel</button>
      </div>`;
    const finish = (v) => {
      box.remove();
      document.removeEventListener("keydown", onKey);
      resolve(v || null);
    };
    const onKey = (e) => e.key === "Escape" && finish(null);
    box.addEventListener("click", (e) => {
      const b = e.target.closest("[data-close-choice]");
      if (b) return finish(b.dataset.closeChoice);
      if (e.target === box) finish(null);
    });
    document.addEventListener("keydown", onKey);
    document.body.append(box);
    box.querySelector("[data-close-choice]")?.focus();
  });
}

function undoToast(flagId, key, layer, said = "Hidden for today.", siblings = []) {
  document.getElementById("undo-toast")?.remove();
  const bar = document.createElement("div");
  bar.id = "undo-toast";
  bar.innerHTML = `${esc(said)} It is under <strong>Handled</strong> in Your queue. <button type="button" class="link-btn">Undo</button>`;
  bar.querySelector("button").addEventListener("click", async () => {
    bar.remove();
    const holder = document.createElement("div");
    Object.assign(holder.dataset, { flag: flagId, key, layer });
    if (siblings.length) await saveTriageMany(siblings, { status: null });
    await saveTriage(holder, { status: null });
  });
  document.body.append(bar);
  setTimeout(() => bar.remove(), 8000);
}

const findFlag = (card) => (state.report?.flags ?? []).find((f) => f.id === card.dataset.flag);

/* ------------------------------ schedule a nudge ------------------------------
   Under a drafted nudge: schedule it into Alex's own Slack DM at a chosen time, for Alex to
   send on (netlify/functions/slack-schedule.mjs). Alex, 2026-11-20: "i want these to instead
   send to me". Nothing goes to the teammate. A line saying Claude drafted it is added. */

/** 9:00 on the next working day, as a datetime-local value. */
function nextMorning() {
  const d = new Date();
  d.setDate(d.getDate() + 1);
  while (d.getDay() === 0 || d.getDay() === 6) d.setDate(d.getDate() + 1);
  d.setHours(9, 0, 0, 0);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function scheduleRow() {
  return `<div class="sched-row">
      <label>Or remind yourself in Slack at <input type="datetime-local" class="sm" data-sched-at value="${esc(nextMorning())}"></label>
      <button type="button" class="ghost sm" data-sched-send>Schedule in Slack</button>
      <span class="meta">Lands in your DM with yourself, ready to send on. Nothing goes to them.</span>
      <span class="sched-msg"></span>
    </div>`;
}

/* What is scheduled in Slack right now, read from Slack each time the Waiting pile opens. */
const sched = { data: null, loading: false, error: null };
async function loadScheduled() {
  if (sched.loading) return;
  sched.loading = true;
  try {
    const res = await fetch(`${FN}/slack-schedule`);
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
    sched.data = body;
    sched.error = null;
  } catch (err) {
    sched.error = err.message;
  } finally {
    sched.loading = false;
    if (queue.f.view === "waiting") renderTopThree(state.report?.flags ?? []);
  }
}
function scheduledList() {
  if (sched.error) return `<p class="meta sched-list">Scheduled in Slack: could not read. ${esc(sched.error)}</p>`;
  if (!sched.data) return `<p class="meta sched-list">Reading what is scheduled in Slack…</p>`;
  const items = sched.data.items ?? [];
  const when = (iso) => new Date(iso).toLocaleString(undefined, { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  return `<div class="sched-list">
      <p class="q-label">Nudges coming to your Slack DM <span class="meta">${items.length ? `from ${esc(sched.data.from ?? "your account")}` : "nothing scheduled"}</span></p>
      ${items.map((m) => `<div class="flag q-row sched-item">
          <span class="q-sev">${esc(when(m.postAt))}</span>
          <span class="q-msg" title="${esc(m.text)}">To ${esc(m.to)}: ${esc(m.text)}</span>
          <span class="q-meta">Waiting to send</span>
          <span class="q-acts"><button type="button" class="ghost sm" data-sched-cancel="${esc(m.scheduledId)}" data-sched-channel="${esc(m.channel)}">Cancel</button></span>
        </div>`).join("")}
    </div>`;
}
document.addEventListener("click", async (event) => {
  const b = event.target.closest("[data-sched-cancel]");
  if (!b) return;
  b.disabled = true;
  const res = await fetch(`${FN}/slack-schedule`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ cancel: { channel: b.dataset.schedChannel, scheduledId: b.dataset.schedCancel } }) });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    b.disabled = false;
    return alert(`Not cancelled: ${body.error ?? `HTTP ${res.status}`}`);
  }
  sched.data = null;
  loadScheduled();
});

function schedToast(result) {
  document.getElementById("undo-toast")?.remove();
  const bar = document.createElement("div");
  bar.id = "undo-toast";
  const when = new Date(result.postAt).toLocaleString(undefined, { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  bar.innerHTML = `Nudge for ${esc(result.to)} will land in your own Slack DM ${esc(when)}${result.from ? ` (${esc(result.from)})` : ""}, ready to send on. Nothing goes to ${esc(result.to)}. Slack does not list it until then; the Waiting pile does. <button type="button" class="link-btn">Cancel it</button>`;
  bar.querySelector("button").addEventListener("click", async () => {
    const res = await fetch(`${FN}/slack-schedule`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ cancel: { channel: result.channel, scheduledId: result.scheduledId } }) });
    const body = await res.json().catch(() => ({}));
    bar.innerHTML = res.ok ? `Cancelled. The reminder will not come.` : `Not cancelled: ${esc(body.error ?? `HTTP ${res.status}`)}`;
    sched.data = null;
    setTimeout(() => bar.remove(), 5000);
  });
  document.body.append(bar);
  setTimeout(() => bar.remove(), 15000);
}

document.addEventListener("click", async (event) => {
  const button = event.target.closest("[data-sched-send]");
  if (!button) return;
  const panel = button.closest(".triage-panel, .group-panel, .delegate-panel");
  const card = button.closest(".flag[data-key]");
  const group = button.closest("[data-group-person]");
  const msg = panel.querySelector(".sched-msg");
  const say = (text, bad = true) => { msg.textContent = text; msg.classList.toggle("triage-error", bad); };
  const text = panel.querySelector("#tp-text, .group-nudge-text")?.value ?? "";
  const g = group ? state.queueGroups?.get(group.dataset.groupPerson) : null;
  const to = g ? matchPerson(g.person)?.name ?? g.person : panel.querySelector("#tp-person")?.value;
  if (!to || to === "__other") return say("Pick who it goes to.");
  const at = panel.querySelector("[data-sched-at]")?.value;
  if (!at) return say("Pick a time.");
  button.disabled = true;
  say("Scheduling…", false);
  try {
    const res = await fetch(`${FN}/slack-schedule`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ to, text, postAt: new Date(at).toISOString() }) });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
    schedToast(body);
    // Scheduled is as good as sent: the card waits on them, as Copy does.
    if (g) await saveTriageMany(g.flags.filter((f) => !triageOf(f)), { status: "waiting", waitingOn: body.to });
    else if (card) await saveTriage(card, { status: "waiting", waitingOn: body.to });
  } catch (err) {
    button.disabled = false;
    say(`Not scheduled: ${err.message}`);
  }
});

async function saveTriage(card, payload) {
  const errorBox = card.querySelector(".triage-error");
  try {
    const res = await fetch(`${FN}/flags`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ key: card.dataset.key, layer: card.dataset.layer, ...payload }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
    applyEntry(body);
  } catch (err) {
    showPanelError(card, `Could not save: ${err.message}`, errorBox);
  }
}

function applyEntry(body) {
  state.flagEntries = { ...(state.flagEntries ?? {}), [body.key]: body.entry };
  if (body.today) state.today = body.today;
  renderAllFlags();
}

function showPanelError(card, message) {
  const panel = card.querySelector(".triage-panel") ?? card;
  panel.classList.remove("hidden");
  let box = panel.querySelector(".triage-error");
  if (!box) {
    box = document.createElement("p");
    box.className = "triage-error";
    panel.prepend(box);
  }
  box.textContent = message;
}

/** Everyone a flag could be waiting on: its owners first, then the roster. */
function peopleFor(flag) {
  const owners = flagContext(flag).owners;
  const roster = (state.people ?? []).map((p) => p.name);
  return [...new Set([...owners.map((o) => matchPerson(o)?.name ?? o), ...roster])];
}

/** The roster entry for a name as ClickUp spells it: exact, else a unique first-name match. */
function matchPerson(name) {
  const want = String(name ?? "").trim().toLowerCase();
  const people = state.people ?? [];
  const exact = people.filter((p) => p.name.toLowerCase() === want);
  if (exact.length === 1) return exact[0];
  const first = people.filter((p) => p.name.toLowerCase().split(/\s+/)[0] === want.split(/\s+/)[0]);
  return first.length === 1 ? first[0] : null;
}

/**
 * A nudge for Alex to send himself. The system never contacts the team, so this is only
 * ever copied: fixed wording, no model, edited before it is copied.
 */
/* ------------------------------- nudge drafts -------------------------------
   Written the way Alex writes them (his example, 2026-11-17):

     :package: :test_tube:

     @Blake Tucker Can we send a message ... getting alignment on test options for
     shipping test. I see that Oleks left comment last morning so want to keep that moving.
     ... Just want to make sure we are all on the same page ... and can keep it moving.
     Thanks! Feel free to adjust whatever you think will have better performance ...

   So: topic emojis, @ the person, the ask, what Alex saw (status, due date, the last
   comment and who left it), the why (keep it moving, same page), room for them to adjust,
   and thanks. Every fact comes from ClickUp; nothing is guessed. */

const NUDGE_EMOJI = [
  [/\b(a\/?b|ab)\b.*test|\btest\b/i, ":test_tube:"],
  [/bundle|box|shipping|ship\b|kit|gift/i, ":package:"],
  [/checkout|cart/i, ":shopping_trolley:"],
  [/subscri/i, ":repeat:"],
  [/\b(lp|pdp|plp|landing|page|hero|homepage)\b/i, ":page_facing_up:"],
  [/launch|new product/i, ":rocket:"],
  [/\b(bug|fix|broken)\b/i, ":hammer_and_wrench:"],
];
/** Up to two topic emojis for the tickets, from their names and rocks. */
function nudgeEmojis(tasks) {
  const text = tasks.map((t) => `${t.name ?? ""} ${t.bigSwing?.label ?? ""}`).join(" ");
  return NUDGE_EMOJI.filter(([re]) => re.test(text)).slice(0, 2).map(([, e]) => e).join(" ");
}

/** "today", "yesterday morning", "Monday afternoon", "4 days ago". */
function whenSaid(ms) {
  const d = new Date(ms);
  const part = d.getHours() < 12 ? "morning" : d.getHours() < 17 ? "afternoon" : "evening";
  const midnight = (x) => new Date(new Date(x).toDateString()).getTime();
  const days = Math.round((midnight(Date.now()) - midnight(ms)) / 86_400_000);
  if (days <= 0) return `this ${part}`;
  if (days === 1) return `yesterday ${part}`;
  if (days < 7) return `${d.toLocaleDateString(undefined, { weekday: "long" })} ${part}`;
  return `${days} days ago`;
}

/** What Alex can see on a ticket, in his words: where it is, the due date, the last comment, and the ask. */
function ticketFacts(task) {
  const stage = stageOf(task);
  const status = String(task.status ?? "").toLowerCase();
  const midnight = (ms) => new Date(new Date(ms).toDateString()).getTime();
  const daysToDue = task.dueDate ? Math.round((midnight(task.dueDate) - midnight(Date.now())) / 86_400_000) : null;
  const dueOn = task.dueDate ? new Date(task.dueDate).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" }) : null;
  const days = task.statusAge?.days;
  const forDays = days != null ? ` for ${task.statusAge.exact ? "" : "at least "}${plural(days, "day", "days")}` : "";
  const label = { work: status || "in progress", review: status || "review", deploy: "ready for deploy", blocked: "blocked" }[stage.id];
  const where = stage.id === "start"
    ? "It hasn't been started yet"
    : days === 0
      ? `It just moved to ${label}`
      : stage.id === "review" ? `It's been in ${label}${forDays}` : `It's been ${label}${forDays}`;
  const when =
    daysToDue == null ? " and there's no due date on it" : daysToDue < 0 ? ` and was due ${dueOn}` : daysToDue === 0 ? " and it's due today" : ` and it's due ${dueOn}`;
  const late = daysToDue != null && daysToDue < 0;
  const ask = {
    start: late ? "When can we get it started, and what's a realistic new date?" : daysToDue == null ? "When are you planning to start it? Can you add a due date too?" : `When are you starting it, so it still lands by ${dueOn}?`,
    work: late ? "What's left, and what's the new date?" : daysToDue == null ? "What's left, and when do you think it's done? Can you add a due date too?" : `What's left, and are we still on track for ${daysToDue === 0 ? "today" : dueOn}?`,
    review: late ? "What's left in review, and what's the new date?" : "What's left in review, and who's it waiting on?",
    deploy: "What's holding the deploy, and when can it go out?",
    blocked: "What's it blocked on? Happy to help unblock it.",
  }[stage.id];
  const c = task.lastComment;
  const who = c ? (state.me != null && String(c.userId) === String(state.me) ? "I" : String(c.user ?? "someone").split(/\s+/)[0]) : null;
  const fresh = c?.date && Date.now() - c.date < 3 * 86_400_000;
  const comment = !c?.date ? "" : fresh
    ? `I see ${who} left a comment ${whenSaid(c.date)}, so want to keep that moving.`
    : who === "I"
      ? `I last commented ${whenSaid(c.date)}, so want to get it moving again.`
      : `The last comment was ${whenSaid(c.date)} (${who}), so want to get it moving again.`;
  return { where: `${where}${when}.`, ask, comment };
}

const NUDGE_CLOSE = "Just want to make sure we're all on the same page and can keep it moving. Feel free to adjust whatever you think works best. Thanks!";

/** A ticket's nudge, in Alex's voice. `to` is who it goes to (a full name). */
function ticketNudge(task, url, to) {
  const f = ticketFacts(task);
  const head = nudgeEmojis([task]);
  return [
    head,
    `${to ? `@${to} ` : ""}Can you give me a quick update on "${task.name}"? ${f.where}${f.comment ? ` ${f.comment}` : ""}`,
    `${f.ask} ${NUDGE_CLOSE}${url ? `\n${url}` : ""}`,
  ].filter(Boolean).join("\n\n");
}

function nudgeText(flag) {
  const { url } = flagContext(flag);
  const subject = subjectOf(flag);
  const task = subject.type === "task" ? state.flagCtx?.tasks.get(baseId(subject.id)) : null;
  const to = peopleFor(flag)[0] ?? null;
  if (task) return ticketNudge(task, url, to);
  // A flag about several tickets (carried over, not started, ...): one bullet per ticket.
  const listed = (flag.values?.tickets ?? []).map((t) => state.flagCtx?.tasks.get(String(t.id)) ?? null).filter(Boolean);
  // Carried over: ask the owner to cut, split or re-scope, one bullet per ticket.
  if (flag.rule === "nextstep.carried_over") {
    const items = listed.length ? listed : (flag.values?.tickets ?? []);
    const one = items.length === 1;
    return [
      `${to ? `@${to} ` : ""}${one ? "This one" : "These"} carried over from last sprint:`,
      items.map((t) => `• "${t.name}"${t.status ? ` (${t.status})` : ""}${t.url ? ` ${t.url}` : ""}`).join("\n"),
      `Do you want to cut, split or re-scope ${one ? "it" : "them"} for this sprint? If ${one ? "it is" : "they are"} still the right size, what's left and when do you think ${one ? "it lands" : "they land"}?`,
      NUDGE_CLOSE.replace("keep it moving", one ? "keep it moving" : "keep them moving"),
    ].join("\n\n");
  }
  if (listed.length) {
    return [
      nudgeEmojis(listed),
      `${to ? `@${to} ` : ""}Can you give me a quick update on ${listed.length === 1 ? "this one" : "these"}?`,
      listed.map((t) => { const f = ticketFacts(t); return `• "${t.name}": ${f.where} ${f.ask}${t.url ? ` ${t.url}` : ""}`; }).join("\n"),
      NUDGE_CLOSE.replace("keep it moving", listed.length === 1 ? "keep it moving" : "keep them moving"),
    ].filter(Boolean).join("\n\n");
  }
  return `${to ? `@${to} ` : ""}Can you give me a quick update on this? ${flag.message}\n\nWhat's the next step, and when do you think it moves? ${NUDGE_CLOSE}${url ? `\n${url}` : ""}`;
}

function openPanel(card, kind) {
  const flag = findFlag(card);
  const panel = card.querySelector(".triage-panel");
  if (!flag || !panel) return;
  if (panel.dataset.kind === kind && !panel.classList.contains("hidden")) {
    panel.classList.add("hidden");
    return;
  }
  panel.dataset.kind = kind;
  const people = peopleFor(flag);
  const personSelect = (id) =>
    `<select id="${id}" class="sm">${people.map((p) => `<option value="${esc(p)}">${esc(p)}</option>`).join("")}<option value="__other">Someone else…</option></select>`;

  if (kind === "waiting") {
    panel.innerHTML = `
      <label>Waiting on ${personSelect("tp-person")}</label>
      <label>Check back in <select id="tp-days" class="sm"><option value="1">1 working day</option><option value="2" selected>2 working days</option><option value="3">3 working days</option><option value="5">1 week</option></select></label>
      <button type="button" class="sm" data-triage="waiting-save">Save</button>`;
  } else if (kind === "dismiss") {
    panel.innerHTML = `
      <label class="wide">Why is it not a problem? <span class="meta">Optional. Kept with the flag, and useful feedback for the rules.</span>
        <textarea id="tp-note" rows="2"></textarea></label>
      <button type="button" class="sm" data-triage="dismiss-save">Set aside</button>`;
  } else if (kind === "due") {
    panel.innerHTML = dueFix(flag) || `<p class="meta">This card is not about one open ticket.</p>`;
  } else if (kind === "nudge") {
    panel.innerHTML = `
      <label>To ${personSelect("tp-person")}</label>
      <label class="wide">Message <span class="meta">Copy it to send yourself, or schedule it below.</span>
        <textarea id="tp-text" rows="4">${esc(nudgeText(flag))}</textarea></label>
      <button type="button" class="sm" data-triage="nudge-copy">Copy, and mark waiting</button>
      ${scheduleRow()}`;
  }
  panel.classList.remove("hidden");
}

function chosenPerson(card) {
  const value = card.querySelector("#tp-person")?.value;
  if (value !== "__other") return value;
  return (window.prompt("Who is it waiting on?") ?? "").trim();
}

document.addEventListener("click", async (event) => {
  const el = event.target.closest("[data-triage]");
  if (!el || el.tagName === "SELECT") return;
  const card = el.closest(".flag[data-key]");
  if (!card) return;
  const action = el.dataset.triage;
  el.closest("details.act-menu")?.removeAttribute("open");
  // A Stuck tickets card stands for both stuck checks on its ticket: the same answer goes on each.
  const siblings = siblingFlags(card);
  const alsoSiblings = (payload) => (siblings.length ? saveTriageMany(siblings, payload) : null);

  if (action === "done") {
    await alsoSiblings({ status: "done" });
    return saveTriage(card, { status: "done" });
  }
  if (action === "clear") {
    await alsoSiblings({ status: null });
    return saveTriage(card, { status: null });
  }
  if (action === "never") {
    const { key, layer, flag } = card.dataset;
    await alsoSiblings({ status: "dismissed", note: NEVER_NOTE });
    await saveTriage(card, { status: "dismissed", note: NEVER_NOTE });
    return undoToast(flag, key, layer, "Won't show again.", siblings);
  }
  if (action === "ask") {
    // Alex, 2026-11-20: an ambiguous × asks what is meant.
    const choice = await askClose(card.querySelector(".msg")?.textContent ?? "");
    if (!choice) return;
    const { key, layer, flag } = card.dataset;
    if (choice === "done") return saveTriage(card, { status: "done" });
    if (choice === "never") {
      await saveTriage(card, { status: "dismissed", note: NEVER_NOTE });
      return undoToast(flag, key, layer, "Won't show again.");
    }
    await saveTriage(card, { status: "snoozed", calendarDays: 1, note: "hidden for today" });
    return undoToast(flag, key, layer);
  }
  if (action === "hide-today") {
    const { key, layer, flag } = card.dataset;
    await alsoSiblings({ status: "snoozed", calendarDays: 1, note: "hidden for today" });
    await saveTriage(card, { status: "snoozed", calendarDays: 1, note: "hidden for today" });
    return undoToast(flag, key, layer, undefined, siblings);
  }
  if (action === "snooze") return saveTriage(card, { status: "snoozed", workingDays: Number(el.dataset.days) });
  if (action === "fix-toggle") return card.classList.toggle("open");
  if (action === "waiting-open") return openPanel(card, "waiting");
  if (action === "dismiss-open") return openPanel(card, "dismiss");
  if (action === "nudge-open") return openPanel(card, "nudge");
  if (action === "due-open") return openPanel(card, "due");
  if (action === "dismiss-save") return saveTriage(card, { status: "dismissed", note: card.querySelector("#tp-note")?.value ?? "" });
  if (action === "waiting-save") {
    const who = chosenPerson(card);
    if (!who) return;
    return saveTriage(card, { status: "waiting", waitingOn: who, workingDays: Number(card.querySelector("#tp-days")?.value ?? 2) });
  }
  if (action === "nudge-copy") {
    const who = chosenPerson(card);
    if (!who) return;
    try {
      await navigator.clipboard.writeText(card.querySelector("#tp-text")?.value ?? "");
    } catch {
      return showPanelError(card, "The browser would not copy. Select the message and copy it by hand.");
    }
    return saveTriage(card, { status: "waiting", waitingOn: who });
  }
});

/* -------------------------------- Ecom Rocks map --------------------------------
   Each rock as a hub: a circle with its title and owner, ringed by its course; its
   tactics branch out with their owners and status. Click a tactic for the tickets on it;
   click a rock to fold its tactics away (and back). Tickets are placed as the rock check
   places them (src/delta/rock-course.js placeTicket): a TACTIC value naming one of the
   rock's tactics, else a ROCK option the rock or a tactic is linked through, else a ROCK
   label equal to the rock's title. */

const rmap = { collapsed: new Set(), tactic: null, rockTickets: null };

/* -------------------------------- workshop --------------------------------
   The rock workshop agenda (public/workshop.js): live rock × tactic items ranked, quiet ones
   grayed. Skip / Discuss anyway are kept in this browser for the week. */
const ws = { include: new Set(), skip: new Set(), week: null, agenda: null };
function wsLoad(since) {
  if (ws.week === since) return;
  ws.week = since;
  try {
    const saved = JSON.parse(localStorage.getItem("workshop-picks") ?? "{}");
    const mine = saved.week === since ? saved : {};
    ws.include = new Set(mine.include ?? []);
    ws.skip = new Set(mine.skip ?? []);
  } catch {
    ws.include = new Set();
    ws.skip = new Set();
  }
}
function wsSave() {
  try {
    localStorage.setItem("workshop-picks", JSON.stringify({ week: ws.week, include: [...ws.include], skip: [...ws.skip] }));
  } catch {}
}
function renderWorkshop(report) {
  const host = $("workshop");
  if (!host) return;
  const detail = report.detail?.leadership;
  if (!detail?.queue) {
    host.innerHTML = `<div class="missing">The rocks were not in the latest readout.</div>`;
    return;
  }
  const rocks = detail.queue.filter((r) => r.state === "active");
  const courses = new Map((report.detail?.rockCourse ?? []).map((c) => [c.id, c]));
  const tasks = [...(report.detail?.clickup?.tasks ?? []), ...(report.detail?.backlog?.items ?? []).map((t) => ({ ...t, fromBacklog: true }))];
  const agenda = (ws.agenda = buildAgenda({ rocks, courses, tasks, placeOf: (t) => placeTicketOnRock(rocks, t) }));
  wsLoad(agenda.since);
  const on = [...agenda.live.filter((i) => !ws.skip.has(i.key)), ...agenda.quiet.filter((i) => ws.include.has(i.key))];
  const off = [...agenda.live.filter((i) => ws.skip.has(i.key)), ...agenda.quiet.filter((i) => !ws.include.has(i.key))];
  const first = (n) => (n ? String(n).split(/\s+/)[0] : "");
  const link = (x) => (x.url ? `<a href="${esc(x.url)}" target="_blank" rel="noreferrer">${esc(x.name)}</a>` : esc(x.name));
  const item = (i, n) => {
    const owner = i.tactic?.owner ?? i.rock.owner;
    const tone = TACTIC_TONE[i.tactic ? i.tactic.status : i.rock.status] ?? "on";
    const added = !i.live;
    return `<li class="wk-item${n == null ? " wk-quiet" : ""}">
      <span class="dw-rank">${n ?? "–"}</span>
      <div class="wk-body">
        <div class="wk-rock">${esc(i.rock.title)}${i.rock.course !== "on" ? ` <span class="wk-course course-${esc(i.rock.course)}">${i.rock.course === "off" ? "off course" : "drifting"}</span>` : ""}</div>
        <div class="wk-title">${i.tactic ? esc(i.tactic.title) : "Rock update"}${owner ? ` <span class="meta">· ${esc(first(owner))}</span>` : ""}</div>
        <div class="dw-tags">
          ${i.workshop ? `<span class="dw-tag dw-rock">Workshop Priority</span>` : ""}
          ${i.bau ? `<span class="dw-tag">business as usual</span>` : ""}
          ${tone !== "on" ? `<span class="dw-tag wk-tone tone-${esc(tone)}">${esc(TACTIC_WORD[i.tactic ? i.tactic.status : i.rock.status] ?? "")}</span>` : ""}
          ${i.reasons.map((r) => `<span class="dw-tag">${esc(r)}</span>`).join("")}
          ${i.quietWhy ? `<span class="dw-tag">${esc(i.quietWhy)}</span>` : ""}
          ${added && n != null ? `<span class="dw-tag dw-carry">added by you</span>` : ""}
        </div>
        ${i.tactic?.notes ? `<p class="wk-notes">${esc(i.tactic.notes)}</p>` : ""}
        ${i.show.length || i.moving.length ? `<ul class="wk-tickets">
          ${i.show.slice(0, 4).map((x) => `<li><span class="wk-done">✓</span> ${link(x)} <span class="meta">${esc(x.who.join(", "))}</span></li>`).join("")}
          ${i.moving.slice(0, 3).map((x) => `<li><span class="mt-status">${esc(x.status ?? "")}</span> ${link(x)} <span class="meta">${esc(x.who.join(", "))}</span></li>`).join("")}
          ${i.show.length + i.moving.length > 7 ? `<li class="meta">and ${esc(i.show.length + i.moving.length - 7)} more</li>` : ""}
        </ul>` : ""}
      </div>
      <button type="button" class="ghost sm" data-wk="${esc(i.key)}">${n == null ? "Discuss anyway" : "Skip"}</button>
    </li>`;
  };
  host.innerHTML = `
    <div class="bar up-bar">
      <button type="button" id="wk-copy">Copy agenda</button>
      <span class="meta" data-copy-note="workshop">${esc(plural(on.length, "item", "items"))} to go over, ${esc(off.length)} grayed. Activity since ${esc(new Date(agenda.since).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" }))}.</span>
    </div>
    <article class="ds-speech wk">
      ${on.length ? `<ol class="dw-list">${on.map((i, n) => item(i, n + 1)).join("")}</ol>` : `<p class="sub">Nothing on the rocks has moved in the last two sprints.</p>`}
    </article>
    ${off.length ? `<section class="wk-off"><div class="sp-group-head"><h3>Not worth going over</h3><span class="meta">${esc(plural(off.length, "item", "items"))}: nothing done or moving, or skipped by you</span></div>
      <ol class="dw-list">${off.map((i) => item(i, null)).join("")}</ol></section>` : ""}`;
}
document.addEventListener("click", async (event) => {
  const b = event.target.closest("[data-wk]");
  if (b) {
    const key = b.dataset.wk;
    const live = ws.agenda?.live.some((i) => i.key === key);
    const set = live ? ws.skip : ws.include;
    set.has(key) ? set.delete(key) : set.add(key);
    wsSave();
    if (state.report) renderWorkshop(state.report);
    return;
  }
  if (event.target.closest("#wk-copy") && ws.agenda) {
    const note = document.querySelector('[data-copy-note="workshop"]');
    try {
      await navigator.clipboard.writeText(agendaText(ws.agenda, { include: ws.include, skip: ws.skip }));
      if (note) note.textContent = "Copied.";
    } catch {
      if (note) note.textContent = "The browser would not copy.";
    }
  }
});

function placeTicketOnRock(rocks, task) {
  const ids = (xs) => (xs ?? []).filter(Boolean).map(String);
  const tacticOpt = task?.leadershipPriority?.optionId == null ? null : String(task.leadershipPriority.optionId);
  const swingOpt = task?.bigSwing?.optionId == null ? null : String(task.bigSwing.optionId);
  const swingLabel = String(task?.bigSwing?.label ?? "").trim().toLowerCase();
  const swingsOf = (r) => ids(r.clickupBigSwingOptionIds ?? (r.clickupBigSwingOptionId ? [r.clickupBigSwingOptionId] : []));
  const rock =
    rocks.find((r) => tacticOpt && ids(r.clickupTacticOptionIds).includes(tacticOpt)) ??
    (swingOpt ? rocks.find((r) => swingsOf(r).includes(swingOpt)) : null) ??
    (swingLabel ? rocks.find((r) => String(r.title ?? "").trim().toLowerCase() === swingLabel) : null);
  if (!rock) return null;
  const tactic = (rock.tactics ?? []).find((t) => onTacticOf(rock, t, task));
  return { rockId: rock.id, tacticId: tactic?.id ?? null };
}

/**
 * Whether a ticket sits on this tactic (2026-12-03). By ECOM TACTIC first: its option, or
 * its label naming the tactic. By the tactic's own ROCK option only when that option is
 * the tactic's alone: since the fields were remade, tactics point at their rock's option,
 * which every ticket on the rock carries, so that link says nothing about the tactic.
 */
function onTacticOf(rock, tactic, task) {
  const norm = (s) => String(s ?? "").trim().toLowerCase();
  const tacticOpt = task?.leadershipPriority?.optionId == null ? null : String(task.leadershipPriority.optionId);
  if (tacticOpt && String(tactic.clickupTacticOptionId ?? "") === tacticOpt) return true;
  if (task?.leadershipPriority?.label && norm(task.leadershipPriority.label) === norm(tactic.title)) return true;
  const swing = tactic.clickupBigSwingOptionId == null ? null : String(tactic.clickupBigSwingOptionId);
  if (!swing || String(task?.bigSwing?.optionId ?? "") !== swing) return false;
  if ([rock.ownBigSwingOptionId, rock.clickupOptionId].filter(Boolean).map(String).includes(swing)) return false;
  return (rock.tactics ?? []).filter((t) => String(t.clickupBigSwingOptionId ?? "") === swing).length === 1;
}


const ownerName = (o) => (o && typeof o === "object" ? o.name : o) || null;
const initials = (name) => (name ? String(name).trim().split(/\s+/).slice(0, 2).map((w) => w[0]).join("").toUpperCase() : "?");
const TACTIC_TONE = { done: "done", shipped: "done", on_track: "on", at_risk: "risk", off_track: "off", overdue: "off", blocked: "off" };
const TACTIC_WORD = { done: "done", shipped: "shipped", on_track: "on track", at_risk: "at risk", off_track: "off track", overdue: "overdue", blocked: "blocked" };

function renderLayer1(report) {
  const host = $("layer1");
  if (!host) return;
  const section = report.sections.leadership;
  const detail = report.detail?.leadership;
  if (!section?.present) {
    host.innerHTML = `<div class="missing">Missing. ${esc(section?.reason ?? "not collected")}</div>`;
    return;
  }
  const rocks = (detail.queue ?? []).filter((r) => r.state === "active");
  const courses = new Map((report.detail?.rockCourse ?? []).map((c) => [c.id, c]));
  const tasks = [...(report.detail?.clickup?.tasks ?? []), ...(report.detail?.backlog?.items ?? []).map((t) => ({ ...t, fromBacklog: true }))]
    .filter((t) => !t.archived);
  // tickets per rock and per tactic
  const onRock = new Map();
  const onTactic = new Map();
  for (const t of tasks) {
    const place = placeTicketOnRock(rocks, t);
    if (!place) continue;
    const key = place.tacticId ? `${place.rockId}:${place.tacticId}` : place.rockId;
    const map = place.tacticId ? onTactic : onRock;
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(t);
  }
  const allIds = rocks.map((r) => r.id);
  const allFolded = allIds.length && allIds.every((id) => rmap.collapsed.has(id));

  const ticketList = (list, title, rock) => {
    const open = list.filter((t) => t.bucket !== "done");
    const done = list.length - open.length;
    return `<div class="glass rm-tickets">
        <p class="rm-tickets-head">${esc(title)} <span class="meta">${esc(plural(open.length, "open ticket", "open tickets"))}${done ? ` · ${esc(done)} done` : ""}</span>${rock ? `<a class="meta rm-edit" href="#rocks/${encodeURIComponent(rock.id)}">Edit rock →</a>` : ""}</p>
        ${list.length
          ? `<ul class="plain">${[...list].sort((a, b) => (a.bucket === "done") - (b.bucket === "done")).map((t) => `<li class="${t.bucket === "done" ? "rm-done" : ""}">
              <span class="mt-status st-${esc(stageOf(t).id)}">${esc(t.status ?? "")}</span>
              ${t.url ? `<a href="${esc(t.url)}" target="_blank" rel="noreferrer">${esc(t.name)}</a>` : esc(t.name)}
              <span class="meta">${esc((t.assignees ?? []).map((u) => String(u.username ?? "").split(/\s+/)[0]).join(", ") || "nobody")}${t.fromBacklog ? " · backlog" : ""}${t.dueDate && t.bucket !== "done" ? ` · ${esc(dueText(t))}` : ""}</span>
            </li>`).join("")}</ul>`
          : `<p class="meta">No tickets carry this in ClickUp yet. Set the ticket's ROCK or TACTIC to it.</p>`}
      </div>`;
  };

  // One column per rock: the rock's circle on top, its tactics hanging below on a branch.
  const column = (rock) => {
    const course = courses.get(rock.id)?.course ?? "on";
    const tactics = rock.tactics ?? [];
    const folded = rmap.collapsed.has(rock.id);
    const owner = ownerName(rock.owner);
    const rockTickets = onRock.get(rock.id) ?? [];
    const tacticNode = (t) => {
      const key = `${rock.id}:${t.id}`;
      const tickets = onTactic.get(key) ?? [];
      const openN = tickets.filter((x) => x.bucket !== "done").length;
      const tone = TACTIC_TONE[t.status] ?? "on";
      const tOwner = ownerName(t.owner);
      return `<button type="button" class="rb-tactic tone-${tone}${rmap.tactic === key ? " picked" : ""}" data-rm-tactic="${esc(key)}" title="${esc(t.title)} · ${esc(tOwner ?? "No owner")} · ${esc(TACTIC_WORD[t.status] ?? t.status ?? "")}${openN ? ` · ${esc(plural(openN, "open ticket", "open tickets"))}` : ""}">
          <span class="rb-tnode">${esc(tOwner ? initials(tOwner) : "–")}${openN ? `<span class="rb-count">${openN}</span>` : ""}</span>
          <span class="rb-tlabel"><span class="rb-ttitle">${esc(t.title)}</span><span class="rb-tmeta">${esc(tOwner ? tOwner.split(/\s+/)[0] : "No owner")}${tone !== "on" ? ` · <span class="rb-tstatus tone-${tone}">${esc(TACTIC_WORD[t.status] ?? t.status ?? "")}</span>` : ""}</span></span>
        </button>`;
    };
    return `<div class="rb-col course-${esc(course)}${folded ? " folded" : ""}">
        <button type="button" class="rb-rock" data-rm-rock="${esc(rock.id)}" aria-expanded="${!folded}" title="${esc(rock.title)}: click to ${folded ? "show" : "fold"} its tactics">
          <span class="rb-hub"><span class="rb-title">${esc(rock.title)}</span></span>
          <span class="rb-owner"><span class="rm-av">${esc(initials(owner))}</span>${esc(owner ? owner.split(/\s+/)[0] : "No owner")}</span>
          <span class="rm-course course-${esc(course)}">${esc(COURSE_WORD[course] ?? course)}</span>
        </button>
        ${folded
          ? `<button type="button" class="rb-more" data-rm-rock="${esc(rock.id)}">+${tactics.length} ${tactics.length === 1 ? "tactic" : "tactics"}</button>`
          : tactics.length ? `<div class="rb-tactics">${tactics.map(tacticNode).join("")}</div>` : `<p class="rb-none">No tactics yet</p>`}
        ${rockTickets.length && !folded ? `<button type="button" class="rb-rocklink${rmap.rockTickets === rock.id ? " on" : ""}" data-rm-rocktickets="${esc(rock.id)}">${esc(plural(rockTickets.length, "ticket", "tickets"))} on the rock</button>` : ""}
      </div>`;
  };

  // The tickets for whatever is picked, under the board.
  let detailHtml = "";
  if (rmap.tactic) {
    const [rid, tid] = rmap.tactic.split(":");
    const rock = rocks.find((r) => r.id === rid);
    const t = rock?.tactics?.find((x) => x.id === tid);
    if (t && !rmap.collapsed.has(rid)) detailHtml = ticketList(onTactic.get(rmap.tactic) ?? [], `${t.title} · ${rock.title}`, rock);
  } else if (rmap.rockTickets) {
    const rock = rocks.find((r) => r.id === rmap.rockTickets);
    if (rock) detailHtml = ticketList(onRock.get(rock.id) ?? [], `${rock.title}, no tactic`, rock);
  }

  host.innerHTML = `
    <div class="rm-bar">
      <span class="meta">${esc(plural(rocks.length, "active rock", "active rocks"))} · ${esc(plural(rocks.reduce((n, r) => n + (r.tactics ?? []).length, 0), "tactic", "tactics"))}. Click a tactic for its tickets; click a rock to fold it.</span>
      <button type="button" class="ghost sm" data-rm-all="${allFolded ? "open" : "fold"}">${allFolded ? "Show all tactics" : "Fold all"}</button>
    </div>
    <div class="glass rb-board" style="--cols:${rocks.length}">${rocks.map(column).join("")}</div>
    ${detailHtml}`;
}

$("layer1")?.addEventListener("click", (event) => {
  const all = event.target.closest("[data-rm-all]");
  const rock = event.target.closest("[data-rm-rock]");
  const tactic = event.target.closest("[data-rm-tactic]");
  const rockT = event.target.closest("[data-rm-rocktickets]");
  if (all) {
    const ids = (state.report?.detail?.leadership?.queue ?? []).filter((r) => r.state === "active").map((r) => r.id);
    rmap.collapsed = all.dataset.rmAll === "fold" ? new Set(ids) : new Set();
    rmap.tactic = null;
  } else if (rock) {
    const id = rock.dataset.rmRock;
    rmap.collapsed.has(id) ? rmap.collapsed.delete(id) : rmap.collapsed.add(id);
    if (rmap.tactic?.startsWith(`${id}:`)) rmap.tactic = null;
  } else if (tactic) {
    rmap.tactic = rmap.tactic === tactic.dataset.rmTactic ? null : tactic.dataset.rmTactic;
    rmap.rockTickets = null;
  } else if (rockT) {
    rmap.rockTickets = rmap.rockTickets === rockT.dataset.rmRocktickets ? null : rockT.dataset.rmRocktickets;
    rmap.tactic = null;
  } else return;
  if (state.report) renderLayer1(state.report);
});


/* ------------------------------- staleness -------------------------------
   One label, used by both the sprint table and the staleness view, so the two cannot
   drift on what "at least" means.

   `exact` is the whole point. A ticket first seen mid-flight has been in its status
   longer than we watched, so its number is a floor taken from its last activity date,
   and it says "at least". Once we have seen the transition ourselves it is a
   measurement and drops the qualifier. Unknown renders as a dash, never as 0d, which
   would read as "just moved". */

function stalenessLabel(task) {
  const age = task.statusAge;
  if (!age) return '<span class="age-unknown" title="Not tracked yet. The clock starts the first time the 8 AM run sees this ticket.">—</span>';

  const qualifier = age.exact ? "" : "≥";
  const tone = task.stale ? (age.days >= task.stale.threshold * 2 ? "age-bad" : "age-warn") : "";
  const title = age.exact
    ? `In ${task.status} since ${new Date(age.since).toLocaleDateString()}, watched by this system.`
    : `At least ${age.days} days: nothing has touched this ticket since ${new Date(age.since).toLocaleDateString()}, so it has been in ${task.status} at least that long.${
        age.ceilingDays ? ` Created ${age.ceilingDays} days ago, so that is the upper bound.` : ""
      }`;

  return `<span class="age ${tone}" title="${esc(title)}">${esc(qualifier)}${esc(age.days)}d</span>`;
}

/**
 * Who a backlog ticket is queued for: its primary assignee, the first one listed. Other
 * assignees are collaborators, so they do not count as having the work queued.
 */
function primaryAssignee(task) {
  return toPeople(task.assignees).slice(0, 1);
}

/** One backlog ticket as a list line: Ready chip, link, its primary assignee. */
function backlogLine(t) {
  const names = primaryAssignee(t).map((p) => p.name);
  return `<li>${t.ready ? '<span class="chip good">Ready</span> ' : ""}${t.url ? `<a href="${esc(t.url)}" target="_blank" rel="noreferrer">${esc(t.name)}</a>` : esc(t.name)} <span class="meta">${names.length ? initialsHtml(names) : "nobody assigned"}</span></li>`;
}

/* ------------------------------ backlog clean-up ------------------------------
   Alex, 2026-12-03: "i need more focus on helping clean the backlog". Urgent is for dated
   work; about 3 High and 3 Normal per person, the rest Low; every ticket carries ECOM
   ROCK, an assignee, Ready to Start and Task Category; requests are triaged first; stale
   Low tickets are offered for closing. Rules in public/backlog-cleanup.js; each fix saves
   one field to ClickUp through /backlog-fix. */

const bfNote = { text: "", error: false };
/** The ECOM TACTIC options that name a standup tactic: only these count as strategy. Null when unknown. */
function strategicTacticIds() {
  const queue = state.report?.detail?.leadership?.queue;
  if (!queue) return null;
  return new Set(queue.flatMap((r) => (r.clickupTacticOptionIds ?? []).map(String)));
}
const bfShowAll = new Set();
const PRIO_LABEL = { urgent: "Urgent", high: "High", normal: "Normal", low: "Low" };

function bfSelect(t, field, options, current, placeholder) {
  const opts = options.map((o) => `<option value="${esc(o.id)}"${String(o.id) === String(current ?? "") ? " selected" : ""}>${esc(o.label)}</option>`).join("");
  return `<select class="sm" data-bf-field="${esc(field)}" data-id="${esc(t.id)}" aria-label="${esc(placeholder)} for ${esc(t.name)}"><option value="">${esc(placeholder)}</option>${opts}</select>`;
}

function bfControls(t, fields) {
  const opts = state.report?.detail?.backlog?.options ?? {};
  const people = (state.people ?? []).filter((p) => p.clickupUserId).map((p) => ({ id: String(p.clickupUserId), label: p.name }));
  const out = [];
  for (const f of fields) {
    if (f === "priority") out.push(bfSelect(t, "priority", Object.entries(PRIO_LABEL).map(([id, label]) => ({ id, label })), String(t.priority ?? "").toLowerCase(), "Priority…"));
    if (f === "rock" && opts.rock) out.push(bfSelect(t, "rock", opts.rock, t.bigSwing?.optionId, "ECOM ROCK…"));
    if (f === "tactic" && opts.tactic) out.push(bfSelect(t, "tactic", opts.tactic, t.leadershipPriority?.optionId, "ECOM TACTIC…"));
    if (f === "ready" && opts.readyToStart) out.push(bfSelect(t, "ready", opts.readyToStart, t.readyToStart?.optionId, "Ready to Start…"));
    if (f === "category" && opts.taskCategory) out.push(bfSelect(t, "category", opts.taskCategory, t.taskCategory?.optionId, "Task Category…"));
    if (f === "assignee" && people.length) out.push(bfSelect(t, "assignee", people, null, "Assign…"));
  }
  return out.join("");
}

function bfRow(t, controls, extra = "") {
  const names = toPeople(t.assignees).map((p) => p.name);
  const p = String(t.priority ?? "").toLowerCase();
  const bits = [
    p ? `<span class="chip${p === "urgent" ? " bad" : p === "high" ? " warn" : ""}">${esc(PRIO_LABEL[p] ?? p)}</span>` : `<span class="chip">no priority</span>`,
    names.length ? initialsHtml(names) : "nobody",
    t.bigSwing?.label ? esc(t.bigSwing.label) : null,
  ].filter(Boolean);
  return `<div class="sp-drift-row" data-bf-row="${esc(t.id)}">
    <span class="sp-name">${t.url ? `<a href="${esc(t.url)}" target="_blank" rel="noreferrer">${esc(t.name)}</a>` : esc(t.name)}</span>
    <span class="meta">${bits.join(" · ")}${extra}</span>
    <span class="grow"></span>
    ${controls}
  </div>`;
}

/** One block of the clean-up: a heading that says what to do, then its tickets, 12 shown until "all". */
function bfBlock(key, sev, title, why, rows) {
  if (!rows.length) return "";
  const shown = bfShowAll.has(key) ? rows : rows.slice(0, 12);
  const more = rows.length > shown.length ? `<button type="button" class="ghost sm" data-bf-more="${esc(key)}">Show all ${esc(rows.length)}</button>` : "";
  return `<div class="flag ${sev} sp-drift">
    <p class="msg"><strong>${title}</strong> <span class="meta">${esc(why)}</span></p>
    ${shown.join("")}${more}
  </div>`;
}

function cleanupHtml(info) {
  const cfg = state.report?.detail?.backlogCleanupSettings ?? {};
  const c = backlogCleanup(info.items, { ...cfg, strategicTacticIds: strategicTacticIds(), nameOf: (u) => u.username ?? String(u.id) });
  if (!c.total) return "";
  const lv = c.byLevel;
  const mix = ["urgent", "high", "normal", "low"].map((p) => `${PRIO_LABEL[p]} ${lv[p]}`).join(" · ") + (lv.none ? ` · no priority ${lv.none}` : "");
  const pct = Math.round((c.complete / c.total) * 100);
  const missingNames = Object.fromEntries(BACKLOG_REQUIRED);

  const begin = (t) => `<span class="bf-due"><label class="meta">Ecom Begin <input type="date" class="sm" data-bf-date="${esc(t.id)}" value="${esc(todayKey())}"></label><button type="button" class="sm" data-bf-set="begin" data-id="${esc(t.id)}">Set</button></span>`;
  const btn = (t, field, value, label) => `<button type="button" class="ghost sm" data-bf-set="${esc(field)}" data-value="${esc(value)}" data-id="${esc(t.id)}">${esc(label)}</button>`;

  const blocks = [
    bfBlock("requests", "sev-p1", `${esc(plural(c.requests.length, "request", "requests"))} to triage.`, "Marked New Request or tagged outside-request, with no priority or no owner yet. Give each both; then it is triaged.",
      c.requests.map((t) => bfRow(t, bfControls(t, ["priority", "assignee", "ready"])))),
    bfBlock("urgent", "sev-p1", `${esc(plural(c.urgentNoDate.length, "Urgent ticket has", "Urgent tickets have"))} no Ecom Begin Date.`, "Urgent needs at least an Ecom Begin Date. Set it, or move the ticket to High.",
      c.urgentNoDate.map((t) => bfRow(t, `${begin(t)}${btn(t, "priority", "high", "Move to High")}`))),
    ...c.overCap.map((g) =>
      bfBlock(`cap-${g.person.id}-${g.level}`, "sev-attention", `${esc(g.person.name)} has ${esc(g.count)} ${esc(PRIO_LABEL[g.level])}, target ${esc(g.cap)}.`,
        `Move ${g.over} to ${PRIO_LABEL[g.moveTo]}. Suggested: the ones least ready to start (marked); keep whichever matter most.`,
        g.tickets.map((t) => bfRow(t, t.suggestDown ? btn(t, "priority", g.moveTo, `Move to ${PRIO_LABEL[g.moveTo]}`) : bfControls(t, ["priority"]), t.suggestDown ? ` · <strong>suggested → ${esc(PRIO_LABEL[g.moveTo])}</strong>` : "")))),
    bfBlock("offstrategy", "sev-attention", `${esc(plural(c.offStrategy.length, "ticket above Low ladders", "tickets above Low ladder"))} up to no rock or tactic.`, "No ECOM ROCK and no ECOM TACTIC. Set one if it serves a rock; if not, it is Low, or close it.",
      c.offStrategy.map((t) => bfRow(t, `${bfControls(t, ["rock", "tactic"])}${btn(t, "priority", "low", "Move to Low")}`))),
    bfBlock("nopriority", "sev-attention", `${esc(plural(c.noPriority.length, "ticket has", "tickets have"))} no priority.`, "Pick one; Low is fine for anything not this sprint or next.",
      c.noPriority.map((t) => bfRow(t, bfControls(t, ["priority"])))),
    bfBlock("missing", "sev-info", `${esc(plural(c.missing.length, "ticket is", "tickets are"))} missing a field.`, "Every backlog ticket should carry ECOM ROCK, an assignee, Ready to Start and Task Category. Highest priority first.",
      c.missing.map((t) => bfRow(t, bfControls(t, t.missing), ` · needs ${esc(t.missing.map((m) => (m === "ready" && t.readyToStart?.optionId ? "Ready to Start (still says New Request)" : missingNames[m])).join(", "))}`))),
    bfBlock("stale", "sev-info", `${esc(plural(c.stale.length, "Low ticket has", "Low tickets have"))} sat untouched ${esc(c.staleDays)}+ days.`, "Close what will not happen (sets completed; it can be reopened in ClickUp), or raise its priority if it will.",
      c.stale.map((t) => bfRow(t, `${btn(t, "close", "", "Close")}${bfControls(t, ["priority"])}`, ` · untouched ${esc(t.idleDays)} days${t.ladder ? "" : " · <strong>ladders up to nothing</strong>"}`))),
  ].join("");

  return `<details class="section" open><summary><h2>Clean up</h2><span class="sec-count">${esc(c.todo)}</span></summary>
    <p class="sub"><strong>${esc(c.complete)} of ${esc(c.total)}</strong> open tickets (${esc(pct)}%) have ECOM ROCK, an assignee, Ready to Start and Task Category. ${esc(mix)}. Target per person: ${esc(c.caps.high)} High and ${esc(c.caps.normal)} Normal, the rest Low.</p>
    ${bfNote.text ? `<p class="meta${bfNote.error ? " triage-error" : ""}">${esc(bfNote.text)}</p>` : ""}
    ${blocks || `<p class="sub">Nothing to clean: every open backlog ticket is set and within the targets.</p>`}
  </details>`;
}

/* Old and stale: every open ticket, sprint or backlog, untouched 30+ days or created 90+
   days ago, untouched longest first. Backlog rows can be closed or re-prioritised here;
   sprint rows link to ClickUp. */
let osWhere = "all";
function oldStaleHtml() {
  const d = state.report?.detail ?? {};
  const cfg = d.backlogCleanupSettings?.oldStale ?? {};
  const tickets = [
    ...(d.clickup?.tasks ?? []).map((t) => ({ ...t, where: "sprint" })),
    ...(d.backlog?.items ?? []).map((t) => ({ ...t, where: "backlog" })),
  ];
  const all = oldAndStale(tickets, { staleDays: cfg.staleDays ?? 30, oldDays: cfg.oldDays ?? 90, strategicTacticIds: strategicTacticIds() });
  const counts = { all: all.length, backlog: all.filter((t) => t.where === "backlog").length, sprint: all.filter((t) => t.where === "sprint").length, nothing: all.filter((t) => !t.ladder).length };
  const list = osWhere === "all" ? all : osWhere === "nothing" ? all.filter((t) => !t.ladder) : all.filter((t) => t.where === osWhere);
  const tabs = [["all", "All"], ["backlog", "Backlog"], ["sprint", "Sprint"], ["nothing", "Ladders up to nothing"]]
    .map(([id, label]) => `<button type="button" class="ghost dod-window${id === osWhere ? " on" : ""}" data-os-where="${id}">${label} <span class="meta">${counts[id]}</span></button>`)
    .join("");
  const rows = list
    .map((t) => {
      const p = String(t.priority ?? "").toLowerCase();
      const names = toPeople(t.assignees).map((x) => x.name);
      const controls = t.where === "backlog" ? `<button type="button" class="ghost sm" data-bf-set="close" data-value="" data-id="${esc(t.id)}">Close</button>${bfControls(t, ["priority"])}` : "";
      return `<tr data-bf-row="${esc(t.id)}">
        <td class="wrap">${t.url ? `<a href="${esc(t.url)}" target="_blank" rel="noreferrer">${esc(t.name)}</a>` : esc(t.name)}</td>
        <td>${esc(t.where)}<br><span class="meta">${esc(t.status ?? "")}</span></td>
        <td>${p ? `<span class="chip${p === "urgent" ? " bad" : p === "high" ? " warn" : ""}">${esc(PRIO_LABEL[p] ?? p)}</span>` : "—"}</td>
        <td>${names.length ? initialsHtml(names) : "nobody"}</td>
        <td class="wrap">${t.ladder === "tactic" ? esc(t.leadershipPriority?.label ?? "tactic") : t.ladder === "rock" ? esc(t.bigSwing?.label ?? "rock") : t.ladder === "bau" ? '<span class="meta">BAU</span>' : '<span class="chip bad">nothing</span>'}</td>
        <td><strong>${esc(t.idleDays)}</strong></td>
        <td>${esc(t.ageDays ?? "—")}</td>
        <td>${controls}</td></tr>`;
    })
    .join("");
  return `<details class="section" open><summary><h2>Old and stale</h2><span class="sec-count">${esc(all.length)}</span></summary>
    <p class="sub">Open tickets nobody has touched in ${esc(cfg.staleDays ?? 30)}+ days, or created ${esc(cfg.oldDays ?? 90)}+ days ago, untouched longest first. Close what will not happen, starting with what ladders up to no rock or tactic; give the rest a priority and a nudge.</p>
    <div class="dod-windows" role="tablist" aria-label="Where">${tabs}</div>
    ${list.length ? `<div class="scroll"><table><thead><tr><th>Ticket</th><th>Where</th><th>Priority</th><th>Who</th><th>Ladders up to</th><th>Untouched (days)</th><th>Age (days)</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>` : `<p class="sub">Nothing old or stale here.</p>`}
  </details>`;
}

document.addEventListener("click", (event) => {
  const w = event.target.closest("[data-os-where]");
  if (!w) return;
  osWhere = w.dataset.osWhere;
  renderBacklog();
});

async function bfSave(id, field, value, el) {
  if (el) el.disabled = true;
  bfNote.text = "Saving to ClickUp…";
  bfNote.error = false;
  try {
    const res = await fetch(`${FN}/backlog-fix`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ taskId: id, field, value }) });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
    // Reflect it here until the next readout reads it back from ClickUp.
    const items = state.report?.detail?.backlog?.items ?? [];
    const t = items.find((x) => String(x.id) === String(id));
    const opts = state.report?.detail?.backlog?.options ?? {};
    if (t) {
      if (field === "priority") t.priority = body.value;
      if (field === "due") t.dueDate = body.value;
      if (field === "begin") t.ecomBeginDate = body.value;
      if (field === "close") t.bucket = "done";
      if (field === "assignee") t.assignees = [...(t.assignees ?? []), { id: String(value), username: body.value }];
      const pick = (list) => (list ?? []).find((o) => String(o.id) === String(value));
      if (field === "rock") t.bigSwing = { optionId: String(value), label: pick(opts.rock)?.label ?? body.value };
      if (field === "tactic") t.leadershipPriority = { optionId: String(value), label: pick(opts.tactic)?.label ?? body.value };
      if (field === "ready") t.readyToStart = { optionId: String(value), label: pick(opts.readyToStart)?.label ?? body.value };
      if (field === "category") t.taskCategory = { optionId: String(value), label: pick(opts.taskCategory)?.label ?? body.value };
      if (field === "ready") t.ready = String(t.readyToStart.label ?? "").toLowerCase() === "ready";
    }
    const what = field === "close" ? "closed" : field === "begin" ? `Ecom Begin Date ${new Date(body.value).toLocaleDateString(undefined, { month: "short", day: "numeric", timeZone: "UTC" })}` : field === "due" ? `due ${new Date(body.value).toLocaleDateString(undefined, { month: "short", day: "numeric", timeZone: "UTC" })}` : `${field === "rock" ? "ECOM ROCK" : field === "tactic" ? "ECOM TACTIC" : field === "ready" ? "Ready to Start" : field === "category" ? "Task Category" : field} → ${PRIO_LABEL[body.value] ?? body.value}`;
    bfNote.text = `Saved in ClickUp: "${t?.name ?? id}" ${what}.`;
  } catch (err) {
    bfNote.text = `Not saved: ${err.message}`;
    bfNote.error = true;
  }
  renderBacklog();
  renderLandingPages();
}

document.addEventListener("change", (event) => {
  const sel = event.target.closest("select[data-bf-field]");
  if (!sel || !sel.value) return;
  bfSave(sel.dataset.id, sel.dataset.bfField, sel.value, sel);
});

document.addEventListener("click", (event) => {
  const more = event.target.closest("[data-bf-more]");
  if (more) {
    bfShowAll.add(more.dataset.bfMore);
    renderBacklog();
    return;
  }
  const btn = event.target.closest("[data-bf-set]");
  if (!btn) return;
  const field = btn.dataset.bfSet;
  const id = btn.dataset.id;
  if (field === "due" || field === "begin") {
    const date = document.querySelector(`[data-bf-date="${CSS.escape(id)}"]`)?.value;
    if (!date) {
      bfNote.text = "Pick a date first.";
      bfNote.error = true;
      return renderBacklog();
    }
    return bfSave(id, field, date, btn);
  }
  bfSave(id, field, btn.dataset.value, btn);
});

/* ---------------------------------- backlog ----------------------------------
   Its own tab, apart from the sprint: the pre-planning check on the Ready pool, then
   every open backlog ticket under the rock it reaches through its Big Swing, Ready first.
   Tickets on no rock are grouped by their Big Swing so the missing link is plain. */

function renderBacklog() {
  const box = $("backlog-view");
  if (!box || !state.report) return;
  const info = state.report.detail?.backlog;
  if (!info?.available) {
    box.innerHTML = `<div class="note"><strong>Backlog not loaded.</strong> ${esc(info?.reason ?? "")}</div>`;
    return;
  }
  const open = info.items.filter((t) => t.bucket !== "done");
  const byRock = new Map();
  const offRock = new Map();
  for (const t of open) {
    const rock = rockForTask(t);
    const [map, key, title] = rock ? [byRock, rock.id, rock.title] : [offRock, t.bigSwing?.label ?? "No Big Swing", t.bigSwing?.label ?? "No Big Swing"];
    if (!map.has(key)) map.set(key, { title, rockId: rock?.id ?? null, tasks: [] });
    map.get(key).tasks.push(t);
  }
  const readyFirst = (list) => [...list].sort((a, b) => Number(b.ready) - Number(a.ready));
  const group = (g) => {
    const ready = g.tasks.filter((t) => t.ready).length;
    return `<section class="rk-month-group">
      <div class="sp-group-head"><h3>${esc(g.title)}</h3><span class="meta">${esc(plural(g.tasks.length, "ticket", "tickets"))}${ready ? `, ${esc(ready)} Ready` : ""}</span>
        ${g.rockId ? `<span class="grow"></span><a class="meta" href="#rocks/${encodeURIComponent(g.rockId)}">Rock →</a>` : ""}</div>
      <ul class="plain">${readyFirst(g.tasks).map(backlogLine).join("")}</ul>
    </section>`;
  };
  const sortGroups = (map) => [...map.values()].sort((a, b) => b.tasks.filter((t) => t.ready).length - a.tasks.filter((t) => t.ready).length || b.tasks.length - a.tasks.length);
  const off = sortGroups(offRock);
  box.innerHTML = `
    ${cleanupHtml(info)}
    ${oldStaleHtml()}
    ${state.rocks ? "" : `<p class="sub">Loading the rocks to place each ticket…</p>`}
    <details class="section"><summary><h2>By rock</h2><span class="sec-count">${esc(open.length - off.reduce((n, g) => n + g.tasks.length, 0))}</span></summary>
      ${sortGroups(byRock).map(group).join("") || `<p class="sub">No open backlog ticket reaches a rock yet.</p>`}
    </details>
    ${off.length
      ? `<details class="section"><summary><h2>On no rock</h2><span class="sec-count">${esc(off.reduce((n, g) => n + g.tasks.length, 0))}</span></summary>
          <p class="sub">Open backlog tickets whose Big Swing no rock claims, or that have none. Either they belong under a rock, or they are BAU.</p>
          ${off.map(group).join("")}
        </details>`
      : ""}
    ${coverageHtml(open)}`;
}

// The backlog's urgent and high tickets are what Alex queues for the following week's
// sprint, so coverage is read from those, by ClickUp priority.
const QUEUED_PRIORITIES = ["urgent", "high"];

/**
 * Next sprint coverage: does each person, and each active rock, have at least one urgent
 * or high ticket queued. A zero is information for planning, not a fault, so it is
 * shown plainly rather than flagged.
 */
/** People as initials, full name on hover (Alex, 2026-11-22: "shorten names to initials"). */
const initialsHtml = (names) => names.map((n) => `<abbr class="initials" title="${esc(n)}">${esc(initials(n))}</abbr>`).join(", ");

function coverageHtml(open) {
  const queued = open
    .filter((t) => QUEUED_PRIORITIES.includes(String(t.priority ?? "").toLowerCase()))
    .sort((a, b) => QUEUED_PRIORITIES.indexOf(a.priority) - QUEUED_PRIORITIES.indexOf(b.priority));
  const line = (t, { showRock = true, showWho = true } = {}) => {
    const rock = rockForTask(t);
    const names = primaryAssignee(t).map((p) => p.name);
    const bits = [showRock ? esc(rock?.title ?? t.bigSwing?.label ?? "no ROCK") : null, showWho ? (names.length ? initialsHtml(names) : "nobody assigned") : null].filter(Boolean);
    return `<li><span class="chip${t.priority === "urgent" ? " bad" : " warn"}">${esc(t.priority)}</span> ${
      t.url ? `<a href="${esc(t.url)}" target="_blank" rel="noreferrer">${esc(t.name)}</a>` : esc(t.name)
    }${bits.length ? ` <span class="meta">${bits.join(" · ")}</span>` : ""}</li>`;
  };
  const cell = (list, opts) => (list.length ? `<ul class="plain">${list.map((t) => line(t, opts)).join("")}</ul>` : `<span class="meta">none queued</span>`);

  // People: everyone on the roster, then anyone else a queued ticket names.
  const people = new Map(
    (state.people ?? []).filter((p) => p.clickupUserId && p.countsTowardCapacity !== false).map((p) => [String(p.clickupUserId), { name: p.name, tasks: [] }]),
  );
  for (const t of queued) {
    for (const p of primaryAssignee(t)) {
      if (!people.has(p.id)) people.set(p.id, { name: p.name, tasks: [] });
      people.get(p.id).tasks.push(t);
    }
  }
  const personRows = [...people.values()]
    .map((p) => `<tr><td>${initialsHtml([p.name])}</td><td class="wrap">${cell(p.tasks, { showWho: false })}</td></tr>`)
    .join("");

  const rocks = (state.rocks?.rocks ?? []).filter((r) => r.state === "active");
  const rockRows = rocks
    .map((r) => {
      const list = queued.filter((t) => rockForTask(t)?.id === r.id);
      return `<tr><td><a href="#rocks/${encodeURIComponent(r.id)}">${esc(r.title)}</a></td><td class="wrap">${cell(list, { showRock: false })}</td></tr>`;
    })
    .join("");
  const onNoRock = queued.filter((t) => !rockForTask(t));
  const emptyPeople = [...people.values()].filter((p) => !p.tasks.length).length;
  const emptyRocks = rocks.filter((r) => !queued.some((t) => rockForTask(t)?.id === r.id)).length;

  return `<details class="section" open><summary><h2>Next sprint coverage</h2><span class="sec-count">${esc(queued.length)}</span></summary>
    <p class="sub">The backlog's urgent and high priority tickets, the work queued for next sprint, laid out by person and by rock. ${esc(
      plural(emptyPeople, "person has", "people have"),
    )} nothing queued and ${esc(plural(emptyRocks, "rock has", "rocks have"))} nothing queued. That can be fine; it is here to plan against.</p>
    <h3>By person</h3>
    <div class="scroll"><table><thead><tr><th>Who</th><th>Urgent and high tickets</th></tr></thead><tbody>${personRows}</tbody></table></div>
    <h3>By rock</h3>
    ${state.rocks
      ? `<div class="scroll"><table><thead><tr><th>Rock</th><th>Urgent and high tickets</th></tr></thead><tbody>${rockRows}${
          onNoRock.length ? `<tr><td class="meta">On no rock</td><td class="wrap">${cell(onNoRock)}</td></tr>` : ""
        }</tbody></table></div>`
      : `<p class="sub">Loading the rocks…</p>`}
  </details>`;
}

/* ------------------------------- sprint board -------------------------------
   The week's commitment: every open ticket on the sprint, where it is, and what it is
   waiting on. Built from what the readout already holds, so it costs no extra request.

   "Waiting on" is worked out, never guessed. In order: a flag Alex marked as waiting on
   someone, then the ticket's status read as a stage (QA, deploy, to start), then whether
   it has stalled. The latest ClickUp comment sits under it, with who said it and when,
   because that is usually where the actual answer is. */

// Each stage, in the order a ticket worth asking about comes first.
const STAGES = [
  { id: "blocked", label: "Blocked", statuses: ["blocked"] },
  { id: "deploy", label: "Waiting on deploy", statuses: ["ready for deploy"] },
  { id: "review", label: "Waiting on QA or review", statuses: ["qa", "vqa", "in review"] },
  { id: "work", label: "Being worked", statuses: ["in-progress", "in progress"] },
  { id: "start", label: "Waiting to start", statuses: ["to do", "open", "not started", "backlog"] },
];
const STAGE_BY_STATUS = new Map(STAGES.flatMap((st) => st.statuses.map((x) => [x, st])));
const STAGE_TONE = { blocked: "bad", deploy: "warn", review: "warn", work: "", start: "" };
// The person view's swimlanes, left to right in the order a ticket moves. Blocked only
// gets a lane when something is blocked.
const LANES = [
  { id: "start", label: "To do" },
  { id: "work", label: "In progress" },
  { id: "review", label: "QA / review" },
  { id: "deploy", label: "Ready for deploy" },
  { id: "blocked", label: "Blocked" },
];

let sprintGroup = "person";
// By person: titles only (Alex, 2026-11-22: "condense to just title so i can see more at a
// glance"), or the full card with chips, waits and the last comment.
let sprintDetail = false;
// By person, narrowed to the people (and tickets) a stale-work check finds: "" for everyone.
let sprintFilter = "";

/**
 * The stale-work filters on the by-person board. Alex, 2026-11-22: "add filters for stale
 * tickets instead to just auto-show only applicable people ... no ticket movement, no ticket
 * movement + no comments + no assignee change, too much work in-progress flag, ticket rolled
 * over flag". "Since the last working day" means before the previous working day: on Monday a
 * ticket moved on Friday is fine, one last moved on Thursday is not. Tickets still in To do
 * have not started, so they are not counted as stale here; the person chips say that.
 */
const SPRINT_FILTERS = [
  { id: "nomove", label: "No movement", why: "In flight, and its status has not changed since before the previous working day." },
  { id: "quiet", label: "No movement, comments or reassignment", why: "As No movement, and nobody has commented, edited it or changed who is on it since then either." },
  { id: "wip", label: "Too much in progress", why: "The Too much in progress next step: more tickets in progress at once than the limit." },
  { id: "rolled", label: "Rolled over", why: "The Carried over next step: open since before this sprint began." },
];

/** The ticket ids each next-step flag names, by rule, from the report's flags. */
function flaggedTickets(rule) {
  const ids = new Set();
  for (const f of state.report?.flags ?? []) if (f.rule === rule) for (const t of f.values?.tickets ?? []) ids.add(String(t.id));
  return ids;
}

/** Which open tickets each filter keeps. */
function staleChecks(open, delta) {
  const reassigned = new Set((delta?.changes?.assigneeChanges ?? []).map((c) => String(c.id)));
  const inFlight = (t) => stageOf(t).id !== "start";
  const old = staleSince;
  const nomove = (t) => inFlight(t) && old(t.statusAge?.since ?? t.dateUpdated);
  const wip = flaggedTickets("nextstep.too_much_in_progress");
  const rolled = flaggedTickets("nextstep.carried_over");
  return {
    nomove,
    quiet: (t) => nomove(t) && old(t.lastComment?.date ?? null) && old(t.dateUpdated) && !reassigned.has(String(t.id)),
    wip: (t) => wip.has(String(t.id)),
    rolled: (t) => rolled.has(String(t.id)),
  };
}
// The Big Swing the board is narrowed to: "" for every ticket, NO_SWING for tickets without one.
let sprintSwing = "";
const NO_SWING = "__none__";
const swingKey = (t) => (t.bigSwing?.label ? String(t.bigSwing.label) : NO_SWING);

/** The rock a ticket serves, through its Big Swing option, else by Big Swing label. */
function rockForTask(task) {
  const swing = task?.bigSwing;
  const rocks = (state.rocks?.rocks ?? []).filter((r) => r.state !== "shipped" || swingIdsOf(r).length);
  // A TACTIC naming one of a rock's open tactics links the ticket too (linkByName, server side).
  const tacticId = task?.leadershipPriority?.optionId;
  const byTactic = tacticId != null ? rocks.find((r) => (r.clickupTacticOptionIds ?? []).map(String).includes(String(tacticId))) ?? null : null;
  if (!swing?.optionId && !swing?.label) return byTactic;
  return (
    rocks.find((r) => ownsSwing(r, swing.optionId)) ??
    rocks.find((r) => swing.label && String(r.title).trim().toLowerCase() === String(swing.label).trim().toLowerCase()) ??
    byTactic
  );
}

// A ticket belongs to its assignees: who it is followed up with and who gets the kudos.
// Ownership above the ticket is the rocks'. (The Project Owner field was retired 2026-11-17.)
const toPeople = (list) => (list ?? []).map((u) => ({ id: String(u.id), name: u.username ?? String(u.id) }));
const doersOf = (task) => toPeople(task.assignees);
/** Who a ticket belongs to: its assignees. Same rule as the cross layer. */
const accountable = (task) => doersOf(task);
const firstName = (p) => String(p.name).split(/\s+/)[0];
const isMe = (p) => state.me != null && p.id === String(state.me);
const nameList = (list) => list.map(firstName).join(", ");

/** Whose turn it is on a ticket: its assignees. */
const doing = (task) => doersOf(task);

/**
 * Who Alex should reach out to about a ticket, and why. In order: someone the ticket is
 * waiting on by name; someone who asked Alex a question in the last comment; the owner,
 * whose job it is to keep it moving; and, when Alex owns it or nobody does, whoever is
 * doing the work.
 */
function reachOut(task) {
  const marked = (state.report?.flags ?? []).find(
    (f) => viewOf(f) === "waiting" && baseId(f.subject?.id) === String(task.id) && triageOf(f)?.waitingOn,
  );
  if (marked) return { verb: "Ask", who: triageOf(marked).waitingOn, why: "you marked it waiting on them" };

  const first = (name) => String(name ?? "someone").split(/\s+/)[0];
  const c = task.lastComment;
  if (c && task.bucket !== "done") {
    const mentions = (c.mentions ?? []).filter((m) => String(m.id) !== String(c.userId));
    if (mentions.some((m) => isMe({ id: String(m.id) }))) return { verb: "Reply to", who: first(c.user), why: `asked you ${agoText(c.date)}`, tone: "warn" };
    const others = mentions.filter((m) => !isMe({ id: String(m.id) }));
    if (others.length) {
      const asker = isMe({ id: String(c.userId) }) ? "you asked" : `${first(c.user)} asked`;
      return { verb: "Ask", who: others.map((m) => first(m.username)).join(", "), why: `${asker} ${agoText(c.date)}` };
    }
  }

  const doers = doersOf(task).filter((p) => !isMe(p));
  if (doers.length) return { verb: "Ask", who: nameList(doers), why: "", isOwner: true };
  if (doersOf(task).length) return { verb: "On you", who: "", why: "" };
  return { verb: "Nobody to ask", who: "", why: "nobody assigned", tone: "bad" };
}

/** "Robson, Cristobal on it". Empty when the Ask line already names them. */
function rolesText(task, ask = null) {
  const doers = doersOf(task);
  if (ask?.isOwner) return "";
  return doers.length ? `${nameList(doers)} on it` : "nobody assigned";
}

function stageOf(task) {
  return STAGE_BY_STATUS.get(String(task.status ?? "").toLowerCase()) ?? { id: "work", label: task.status ?? "Unknown status" };
}

/** What a ticket is waiting on, and why we think so. */
function waitingOn(task) {
  // Marked on the ticket as fine where it is ("[Waiting for Test Slot]"): not chased.
  if (task.parked) return { text: `Parked: ${task.parked}`, why: "marked on the ticket", tone: "" };
  const marked = (state.report?.flags ?? []).find(
    (f) => viewOf(f) === "waiting" && baseId(f.subject?.id) === String(task.id) && triageOf(f)?.waitingOn,
  );
  if (marked) return { text: `Waiting on ${triageOf(marked).waitingOn}`, why: "you marked it", tone: "warn" };
  const stage = stageOf(task);
  // The last comment put a question to someone by name: that is who it waits on.
  const c = task.lastComment;
  const asked = (c?.mentions ?? []).filter((m) => m.id !== c.userId).map((m) => m.username);
  if (asked.length && task.bucket !== "done") {
    // A ticket nobody has started is not alarming until its status moves.
    const tone = stage.id === "start" ? "" : Date.now() - c.date > 2 * DAY_MS ? "bad" : "warn";
    return { text: `Waiting on ${asked.join(", ")}`, why: `${c.user ?? "someone"} asked ${agoText(c.date)}`, tone, act: tone === "bad" ? `Chase ${String(asked[0]).split(/\s+/)[0]}: answered yet?` : null };
  }
  if (stage.id === "work" && task.signal === "stalled") {
    return { text: "Stalled: needs a question", why: `untouched ${task.idleDays ?? "?"}d`, tone: "bad", act: "Nudge: why no progress?" };
  }
  if (stage.id === "work") {
    const who = nameList(doing(task));
    return { text: who ? `With ${who}` : "Nobody on it", why: task.status, tone: who ? "" : "bad", act: who ? null : "Assign: who owns this?" };
  }
  return { text: stage.label, why: task.status, tone: STAGE_TONE[stage.id] ?? "", act: stage.id === "blocked" ? "Unblock: what is it waiting on?" : null };
}

/** The ClickUp due date as a chip: red once it has passed, amber within two days. */
function dueChip(task) {
  if (!task.dueDate || task.bucket === "done") return "";
  const due = new Date(task.dueDate);
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const dueDay = new Date(due);
  dueDay.setHours(0, 0, 0, 0);
  const days = Math.round((dueDay - today) / DAY_MS);
  const label = due.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
  const text = days < 0 ? `overdue ${-days}d (${label})` : days === 0 ? "due today" : days === 1 ? "due tomorrow" : `due ${label}`;
  const tone = days < 0 ? " sp-due-bad" : days <= 2 ? " sp-due-warn" : "";
  return `<span class="chip sp-due${tone}" title="ClickUp due date: ${esc(due.toLocaleString())}">${esc(text)}</span>`;
}

function agoText(ms) {
  if (!ms) return "";
  const days = Math.floor((Date.now() - ms) / DAY_MS);
  return days <= 0 ? "today" : days === 1 ? "yesterday" : `${days}d ago`;
}

/** A ticket as just its title, for the compact board: red edge when it needs a question; the rest on hover. */
function ticketTitle(task) {
  const wait = waitingOn(task);
  const tip = [wait.act, task.status, wait.text, task.statusAge ? `${task.statusAge.exact ? "" : "at least "}${plural(task.statusAge.days, "day", "days")} in status` : "", task.bigSwing?.label].filter(Boolean).join(" · ");
  const name = esc(task.name);
  return `<div class="sp-title${wait.tone === "bad" ? " sp-title-bad" : wait.tone === "warn" ? " sp-title-warn" : ""}" title="${esc(tip)}">${task.url ? `<a href="${esc(task.url)}" target="_blank" rel="noreferrer">${name}</a>` : name}</div>`;
}

/** One ticket: name, where it is, what it waits on, and the last thing said on it. */
function ticketRow(task, { lane = false } = {}) {
  const wait = waitingOn(task);
  const stage = stageOf(task);
  // In a lane the column already says the status, unless the lane holds several.
  const showStatus = !lane || stage.id === "review" || !STAGE_BY_STATUS.has(String(task.status ?? "").toLowerCase());
  // "Waiting to start" under a To do column says nothing; only a question put to someone does.
  const quietStart = lane && stage.id === "start" && wait.text === stage.label;
  // "With Cristobal" says nothing the who line has not; only a stall or a wait does.
  const ask = task.bucket === "done" ? null : reachOut(task);
  const quietWork = stage.id === "work" && !wait.tone && wait.text.startsWith("With ");
  // A wait read off a comment or marked by hand is what the Ask line already says. Fold it
  // in, keeping its colour, rather than saying it twice.
  const askCarriesWait = Boolean(ask) && /asked|you marked it/.test(wait.why ?? "");
  if (askCarriesWait && wait.tone && (!ask.tone || wait.tone === "bad")) ask.tone = wait.tone;
  const rock = rockForTask(task);
  const c = task.lastComment;
  const said =
    c === undefined
      ? `<span class="meta">Comments not read yet. They are read on the next refresh.</span>`
      : c
        ? `<span class="sp-said"><strong>${esc(c.user ?? "someone")}</strong>, ${esc(agoText(c.date))}: ${esc(c.text || "(no text)")}</span>`
        : `<span class="meta">No comments.</span>`;
  return `<div class="sp-row${wait.tone === "bad" ? " sp-row-bad" : ""}${lane ? " sp-card" : ""}">
      <div class="sp-line">
        <span class="sp-name">${task.url ? `<a href="${esc(task.url)}" target="_blank" rel="noreferrer">${esc(task.name)}</a>` : esc(task.name)}</span>
        <span class="sp-chips">
          ${showStatus ? `<span class="chip">${esc(task.status ?? "")}</span>` : ""}
          ${task.bucket === "done" || stage.id === "start" ? "" : stalenessLabel(task)}
          ${dueChip(task)}
          ${rock ? `<a class="chip owner" href="#rocks/${encodeURIComponent(rock.id)}">${esc(rock.title)}</a>` : task.bigSwing?.label ? `<span class="chip">${esc(task.bigSwing.label)}</span>` : ""}
        </span>
      </div>
      <div class="sp-line sp-sub sp-who">
        ${ask ? `<span class="sp-ask${ask.tone ? ` sp-wait-${ask.tone}` : ""}">${esc([ask.verb, ask.who].filter(Boolean).join(" "))}</span>${ask.why ? `<span class="meta">${esc(ask.why)}</span>` : ""}` : ""}
        <span class="meta">${esc(rolesText(task, ask))}</span>
      </div>
      ${quietStart || quietWork || askCarriesWait ? "" : `<div class="sp-line sp-sub">
        <span class="sp-wait${wait.tone ? ` sp-wait-${wait.tone}` : ""}">${esc(wait.text)}</span>
        <span class="meta">${esc(wait.why ?? "")}</span>
      </div>`}
      <div class="sp-line sp-sub">${said}</div>
    </div>`;
}

const stageRank = (task) => {
  if (task.signal === "stalled") return -1;
  const i = STAGES.findIndex((st) => st.id === stageOf(task).id);
  return i < 0 ? STAGES.length : i;
};

/* -------------------------- done tickets that changed hands --------------------------
   Done this sprint, but not on the people it had when it came onto the sprint: put it back,
   or keep it (remembered in this browser). src/delta/assignee-drift.js does the comparing.
   Its own tab after Sprint Management (Alex, 2026-11-22: "Done Tickets Hygeine"). */
// `for` is the readout the check ran against; undefined until it has run once.
const drift = { for: undefined, tickets: null, error: null, note: "" };
const DRIFT_KEEP = "mos.driftKeep";
// Kept tickets stay on the list, greyed and moved to the bottom, with when they were kept, so
// the call can still be changed (Alex, 2026-11-22). Stored as { key: ISO date }; an older
// list of keys still reads.
const keptDrift = () => {
  try {
    const raw = JSON.parse(localStorage.getItem(DRIFT_KEEP) ?? "{}");
    return new Map(Array.isArray(raw) ? raw.map((k) => [k, null]) : Object.entries(raw));
  } catch {
    return new Map();
  }
};
const saveKept = (kept) => {
  try {
    localStorage.setItem(DRIFT_KEEP, JSON.stringify(Object.fromEntries([...kept].slice(-500))));
  } catch {}
};
// Kept per ticket and per change, so a ticket that changes hands again is asked about again.
const driftKey = (t) => `${t.id}:${t.now.map((u) => u.id).sort().join(",")}`;
const namesOf = (list) => (list.length ? list.map((u) => handleFor(u)).join(" and ") : "nobody");

async function loadDrift(forReport) {
  drift.for = forReport;
  const res = await fetch(`${FN}/assignee-drift`).then((r) => r.json()).catch(() => null);
  drift.tickets = res?.tickets ?? [];
  drift.error = res?.error ?? (res ? null : "could not reach the server");
  renderDoneHygiene();
}

/* Done Tickets Hygiene has three tabs (Alex, 2026-11-22: "update any not set rock fields or
   tactic fields with dropdowns and tab between assignees, rocks, and tactics"): who it is on,
   ROCK not on a live rock, TACTIC not set. Each sets the field in ClickUp from a dropdown. */
let hygieneTab = null; // first open: No ROCK when anyone has it, else Assignees
const tactics = { options: null, error: null, loading: false };
const hygieneNote = { rocks: "", tactics: "" };

async function loadTacticOptions() {
  tactics.loading = true;
  const res = await fetch(`${FN}/ticket-tactic`).then((r) => r.json()).catch(() => null);
  tactics.options = res?.options ?? [];
  tactics.error = res?.error ?? (res ? null : "could not reach the server");
  tactics.loading = false;
  renderDoneHygiene();
}

/** Done this sprint (the open tickets' report entries), with a link and who did it. */
const doneTickets = () => doneThisSprint(state.report?.detail?.clickup?.tasks ?? []);
const liveRockOption = (t) => {
  const live = new Set(rockChoices().flatMap((r) => r.optionIds.map(String)));
  return t.bigSwing?.optionId && live.has(String(t.bigSwing.optionId));
};
const needsRock = () => doneTickets().filter((t) => !liveRockOption(t));
const needsTactic = () => doneTickets().filter((t) => !t.leadershipPriority?.optionId);

function hygieneRow(t, control, extra = "") {
  const who = doing(t).map((u) => handleFor(u)).join(", ") || "nobody";
  return `<div class="sp-drift-row" data-hyg-row="${esc(t.id)}">
    <span class="sp-name">${t.url ? `<a href="${esc(t.url)}" target="_blank" rel="noreferrer">${esc(t.name)}</a>` : esc(t.name)}</span>
    <span class="meta">${esc(who)}${extra}</span>
    <span class="grow"></span>
    ${control}
  </div>`;
}

/** Due dates: overdue, due and not started, no date; set a date or open the card to nudge. */
const hygOpen = new Set();
function dueHtml() {
  const list = dueFlags();
  if (!list.length) return `<p class="sub">No open ticket is overdue, due soon without being started, or in progress without a due date.</p>`;
  const extra = (f) => {
    const v = f.values ?? {};
    if (f.rule === "nextstep.overdue") return ` · ${esc(plural(v.daysOver ?? 0, "day", "days"))} overdue · ${esc(v.status ?? "")}`;
    if (f.rule === "nextstep.due_not_started") return ` · due ${v.daysLeft === 0 ? "today" : v.daysLeft === 1 ? "tomorrow" : `in ${esc(v.daysLeft)} days`}, not started`;
    return " · in progress";
  };
  return DUE_GROUPS.map(([rule, label]) => {
    const group = list.filter((f) => f.rule === rule);
    if (!group.length) return "";
    return `<div class="flag ${rule === "nextstep.overdue" ? "sev-p1" : rule === "nextstep.due_not_started" ? "sev-attention" : "sev-info"} sp-drift">
      <p class="msg"><strong>${esc(label)}</strong> <span class="meta">${esc(group.length)}</span></p>
      ${group
        .map((f) => {
          const t = flagTask(f);
          const more = `<button type="button" class="ghost sm" data-hyg-card="${esc(f.id)}">${hygOpen.has(f.id) ? "Close" : canNudge(f) ? "Nudge…" : "More"}</button>`;
          return hygieneRow(t, `${dueFix(f)}${more}`, extra(f)) + (hygOpen.has(f.id) ? `<div class="q-opened">${flagCard(f)}</div>` : "");
        })
        .join("")}
    </div>`;
  }).join("");
}

/** Open sprint work with no ROCK, per person: pick a rock for a ticket and Set. */
function noRockHtml() {
  const people = noRockPeople();
  if (!people.length) return `<p class="sub">Everyone with open sprint tickets has at least one on a live rock.</p>${hygieneNote.rocks ? `<p class="meta">${esc(hygieneNote.rocks)}</p>` : ""}`;
  const rocks = rockChoices();
  if (!rocks.length) return `<div class="missing">No live rocks with a ClickUp ROCK option to choose from.</div>`;
  const options = `<option value="">ROCK…</option>${rocks.map((r) => `<option value="${esc(r.id)}">${esc(r.title)}</option>`).join("")}`;
  return `${hygieneNote.rocks ? `<p class="meta">${esc(hygieneNote.rocks)}</p>` : ""}${people
    .map((p) => `<div class="flag sev-p1 sp-drift">
      <p class="msg"><strong>${esc(p.name)}</strong> has ${esc(plural(p.tickets.length, "open sprint ticket", "open sprint tickets"))} and none is on a live rock. Set a ROCK on their main ticket; one is enough.</p>
      ${p.tickets
        .slice(0, 10)
        .map((t) => hygieneRow(t, `<select class="sm" data-hyg-rock="${esc(t.id)}" aria-label="ROCK for ${esc(t.name)}">${options}</select><button type="button" class="sm" data-hyg-set="rock" data-id="${esc(t.id)}">Set</button>`, `${t.status ? ` · ${esc(t.status)}` : ""}${t.bigSwing?.label ? ` · now "${esc(t.bigSwing.label)}", not a live rock` : ""}`))
        .join("")}
    </div>`)
    .join("")}`;
}

function rocksHtml() {
  const list = needsRock();
  const rocks = rockChoices();
  if (!list.length) return `<p class="sub">Every ticket done this sprint has its ROCK set to a live rock.</p>${hygieneNote.rocks ? `<p class="meta">${esc(hygieneNote.rocks)}</p>` : ""}`;
  if (!rocks.length) return `<div class="missing">No live rocks with a ClickUp ROCK option to choose from.</div>`;
  const options = `<option value="">ROCK…</option>${rocks.map((r) => `<option value="${esc(r.id)}">${esc(r.title)}</option>`).join("")}`;
  return `<div class="flag sev-attention sp-drift">
    <p class="msg"><strong>${esc(plural(list.length, "done ticket has", "done tickets have"))} no live ROCK.</strong> Pick one and press Set; it saves to ClickUp.</p>
    ${list
      .map((t) => hygieneRow(t, `<select class="sm" data-hyg-rock="${esc(t.id)}" aria-label="ROCK for ${esc(t.name)}">${options}</select><button type="button" class="sm" data-hyg-set="rock" data-id="${esc(t.id)}">Set</button>`, t.bigSwing?.label ? ` · now "${esc(t.bigSwing.label)}", not a live rock` : ""))
      .join("")}
    ${hygieneNote.rocks ? `<p class="meta">${esc(hygieneNote.rocks)}</p>` : ""}
  </div>`;
}

function tacticsHtml() {
  const list = needsTactic();
  if (!list.length) return `<p class="sub">Every ticket done this sprint has its TACTIC set.</p>${hygieneNote.tactics ? `<p class="meta">${esc(hygieneNote.tactics)}</p>` : ""}`;
  if (!tactics.options && !tactics.error) {
    if (!tactics.loading) loadTacticOptions();
    return `<p class="meta">Reading the TACTIC options from ClickUp…</p>`;
  }
  if (tactics.error) return `<div class="missing">The TACTIC options could not be read: ${esc(tactics.error)}</div>`;
  const queue = state.report?.detail?.leadership?.queue ?? [];
  const label = new Map(tactics.options.map((o) => [o.id, o.label]));
  /* Every tactic grouped under its rock (Alex, 2026-11-23: "more of these tactics should be
     groupable"): the ticket's own rock first, then the other rocks in order, then any
     tactic on no rock. A tactic shows under each rock it belongs to. */
  const tacticIds = (r) => (r.clickupTacticOptionIds ?? []).map(String).filter((id) => label.has(id));
  const rocksWithTactics = queue.filter((r) => tacticIds(r).length);
  const onARock = new Set(rocksWithTactics.flatMap(tacticIds));
  const loose = tactics.options.filter((o) => !onARock.has(String(o.id)));
  const opt = (id) => `<option value="${esc(id)}">${esc(label.get(id))}</option>`;
  const select = (t) => {
    const rock = queue.find((r) => (r.clickupBigSwingOptionIds ?? [r.clickupBigSwingOptionId]).map(String).includes(String(t.bigSwing?.optionId ?? "")));
    const ordered = rock && tacticIds(rock).length ? [rock, ...rocksWithTactics.filter((r) => r !== rock)] : rocksWithTactics;
    const groups = `${ordered
      .map((r) => `<optgroup label="${esc(r === rock ? `${r.title} (this ticket's rock)` : r.title)}">${tacticIds(r).map(opt).join("")}</optgroup>`)
      .join("")}${loose.length ? `<optgroup label="${ordered.length ? "Not on a rock" : "All tactics"}">${loose.map((o) => opt(String(o.id))).join("")}</optgroup>` : ""}`;
    return `<select class="sm" data-hyg-tactic="${esc(t.id)}" aria-label="TACTIC for ${esc(t.name)}"><option value="">TACTIC…</option>${groups}</select><button type="button" class="sm" data-hyg-set="tactic" data-id="${esc(t.id)}">Set</button>`;
  };
  return `<div class="flag sev-attention sp-drift">
    <p class="msg"><strong>${esc(plural(list.length, "done ticket has", "done tickets have"))} no TACTIC.</strong> Pick one and press Set; it saves to ClickUp.</p>
    ${list.map((t) => hygieneRow(t, select(t), t.bigSwing?.label ? ` · ROCK ${esc(t.bigSwing.label)}` : "")).join("")}
    ${hygieneNote.tactics ? `<p class="meta">${esc(hygieneNote.tactics)}</p>` : ""}
  </div>`;
}

/** The Done Tickets Hygiene tab: checks once per readout, then renders what it found. */
function renderDoneHygiene() {
  const box = $("done-hygiene");
  if (!box) return;
  // Opened straight on this tab (a reload, a link): the readout is not in yet. render()
  // calls this again once it is, so wait rather than check against nothing.
  if (!state.report) {
    box.innerHTML = `<p class="meta">Loading the readout…</p>`;
    return;
  }
  const forReport = state.report.generatedAt ?? "unknown";
  if (drift.for !== forReport) {
    drift.for = forReport;
    drift.tickets = null;
    loadDrift(forReport);
  }
  const kept = keptDrift();
  const counts = {
    norock: noRockPeople().length,
    due: dueFlags().length,
    assignees: drift.tickets == null ? "…" : drift.tickets.filter((t) => !kept.has(driftKey(t))).length,
    rocks: needsRock().length,
    tactics: needsTactic().length,
  };
  if (!hygieneTab) hygieneTab = counts.norock ? "norock" : counts.due ? "due" : "assignees";
  const tabs = [["norock", "No ROCK (open)"], ["due", "Due dates"], ["assignees", "Done: assignees"], ["rocks", "Done: ROCK"], ["tactics", "Done: TACTIC"]]
    .map(([id, label]) => `<button type="button" role="tab" class="ghost dod-window${id === hygieneTab ? " on" : ""}" aria-selected="${id === hygieneTab}" data-hyg-tab="${id}">${esc(label)} <span class="meta">${esc(counts[id])}</span></button>`)
    .join("");
  const body =
    hygieneTab === "norock"
      ? noRockHtml()
      : hygieneTab === "due"
      ? dueHtml()
      : hygieneTab === "rocks"
      ? rocksHtml()
      : hygieneTab === "tactics"
        ? tacticsHtml()
        : drift.tickets == null
          ? `<p class="meta">Checking this sprint's done tickets…</p>`
          : driftHtml() || `<p class="sub">Every ticket done this sprint is on the people it had when it came onto the sprint.</p>`;
  box.innerHTML = `<div class="dod-windows hyg-tabs" role="tablist" aria-label="Ticket checks">${tabs}</div>${body}`;
}

document.addEventListener("click", async (event) => {
  const card = event.target.closest("[data-hyg-card]");
  if (card) {
    const id = card.dataset.hygCard;
    hygOpen.has(id) ? hygOpen.delete(id) : hygOpen.add(id);
    renderDoneHygiene();
    return;
  }
  const tab = event.target.closest("[data-hyg-tab]");
  if (tab) {
    hygieneTab = tab.dataset.hygTab;
    renderDoneHygiene();
    return;
  }
  const btn = event.target.closest("[data-hyg-set]");
  if (!btn) return;
  const which = btn.dataset.hygSet;
  const id = btn.dataset.id;
  const sel = document.querySelector(which === "rock" ? `[data-hyg-rock="${CSS.escape(id)}"]` : `[data-hyg-tactic="${CSS.escape(id)}"]`);
  const key = which === "rock" ? "rocks" : "tactics";
  if (!sel?.value) {
    hygieneNote[key] = `Choose a ${which === "rock" ? "ROCK" : "TACTIC"} first.`;
    return renderDoneHygiene();
  }
  btn.disabled = true;
  const t = state.flagCtx?.tasks?.get(String(id)) ?? (state.report?.detail?.clickup?.tasks ?? []).find((x) => String(x.id) === String(id));
  try {
    const res = await fetch(`${FN}/${which === "rock" ? "ticket-rock" : "ticket-tactic"}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(which === "rock" ? { taskIds: [id], rockId: sel.value } : { taskIds: [id], optionId: sel.value }),
    });
    const out = await res.json().catch(() => ({}));
    if (!res.ok || !out.set?.length) throw new Error(out.error ?? out.failed?.[0]?.error ?? `HTTP ${res.status}`);
    // Update the ticket here too, so it leaves the list without waiting for a refresh.
    const tasksList = state.report?.detail?.clickup?.tasks ?? [];
    for (const x of [t, tasksList.find((y) => String(y.id) === String(id)), state.flagCtx?.tasks?.get(String(id))].filter(Boolean)) {
      if (which === "rock") x.bigSwing = { optionId: out.rock.optionId, label: out.rock.title };
      else x.leadershipPriority = { optionId: out.tactic.id, label: out.tactic.label };
    }
    hygieneNote[key] = `"${t?.name ?? "The ticket"}" now has ${which === "rock" ? `ROCK ${out.rock.title}` : `TACTIC ${out.tactic.label}`} in ClickUp.`;
  } catch (err) {
    hygieneNote[key] = `Not set: ${err.message}`;
  }
  renderDoneHygiene();
});

function driftHtml() {
  if (drift.tickets == null) return "";
  if (drift.error) return `<div class="missing">The check could not run: ${esc(drift.error)}</div>`;
  const kept = keptDrift();
  const all = drift.tickets ?? [];
  if (!all.length) return drift.note ? `<p class="meta">${esc(drift.note)}</p>` : "";
  // Still to decide first, then the kept ones, greyed.
  const open = all.filter((t) => !kept.has(driftKey(t)));
  const list = [...open, ...all.filter((t) => kept.has(driftKey(t)))];
  const day = (key) => new Date(`${key}T12:00:00`).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
  const keptOn = (iso) => (iso ? ` ${new Date(iso).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" })}` : "");
  const head = open.length
    ? `<strong>${esc(plural(open.length, "done ticket", "done tickets"))} changed hands this sprint.</strong> Put each back on who it had when it came onto the sprint, or keep it as is.${open.length < all.length ? ` ${esc(all.length - open.length)} kept, at the bottom.` : ""}`
    : `<strong>All ${esc(plural(all.length, "done ticket that changed hands is", "done tickets that changed hands are"))} kept as is.</strong> You can still put any of them back.`;
  return `<div class="flag ${open.length ? "sev-attention" : "sev-info"} sp-drift">
    <p class="msg">${head}</p>
    ${list
      .map((t) => {
        const key = driftKey(t);
        const isKept = kept.has(key);
        return `<div class="sp-drift-row${isKept ? " sp-drift-kept" : ""}" data-drift="${esc(t.id)}">
        <span class="sp-name">${t.url ? `<a href="${esc(t.url)}" target="_blank" rel="noreferrer">${esc(t.name)}</a>` : esc(t.name)}</span>
        <span class="meta">${esc(namesOf(t.was))} on ${esc(day(t.firstSeen))} → now ${esc(namesOf(t.now))}</span>
        ${isKept ? `<span class="chip sp-kept-chip">Kept as is${esc(keptOn(kept.get(key)))}</span>` : ""}
        <span class="grow"></span>
        <button type="button" class="sm${isKept ? " ghost" : ""}" data-drift-restore="${esc(t.id)}">Put back to ${esc(namesOf(t.was))}</button>
        ${isKept ? `<button type="button" class="sm ghost" data-drift-unkeep="${esc(key)}">Undo keep</button>` : `<button type="button" class="sm ghost" data-drift-keep="${esc(key)}">Keep as is</button>`}
      </div>`;
      })
      .join("")}
    ${drift.note ? `<p class="meta">${esc(drift.note)}</p>` : ""}
  </div>`;
}

document.addEventListener("click", async (event) => {
  const keep = event.target.closest("[data-drift-keep]");
  if (keep) {
    const kept = keptDrift();
    kept.set(keep.dataset.driftKeep, new Date().toISOString());
    saveKept(kept);
    renderDoneHygiene();
    return;
  }
  const unkeep = event.target.closest("[data-drift-unkeep]");
  if (unkeep) {
    const kept = keptDrift();
    kept.delete(unkeep.dataset.driftUnkeep);
    saveKept(kept);
    renderDoneHygiene();
    return;
  }
  const put = event.target.closest("[data-drift-restore]");
  if (!put) return;
  const t = (drift.tickets ?? []).find((x) => x.id === put.dataset.driftRestore);
  put.disabled = true;
  try {
    const res = await fetch(`${FN}/assignee-drift`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ taskId: put.dataset.driftRestore }) });
    const out = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(out.error ?? `HTTP ${res.status}`);
    drift.tickets = drift.tickets.filter((x) => x.id !== put.dataset.driftRestore);
    drift.note = `"${t?.name ?? "The ticket"}" is back on ${namesOf(out.assignees ?? [])} in ClickUp.`;
  } catch (err) {
    drift.note = `Not changed: ${err.message}`;
  }
  renderDoneHygiene();
});

/* --------------------------------- start here ---------------------------------
   One ranked list across the app, in front of What needs you. Alex, 2026-11-22: "a lot of
   great functionality ... the challenge is making it easier on the user (me) to understand
   where i should look first and whats most important"; opened "throughout the day and first
   thing before posting virtual standup and before marketing standup at 12:30". Nothing new
   is computed: each item counts what its own page already shows, so the numbers agree.
   Order: blocked on Alex, then people without enough work, P1s, rocks off course, the day's
   own job (Friday wins, Monday roll-overs), no movement, then hygiene. */

const START_MAX = 7;
const MARKETING_STANDUP = { h: 12, m: 30 };

/** Every person on the sprint board with their attention, as Sprint Management ranks them. */
function sprintPeopleAttention() {
  const tasks = state.report?.detail?.clickup?.tasks ?? [];
  const open = tasks.filter((t) => t.bucket !== "done");
  const done = doneThisSprint(tasks);
  const roster = (state.people ?? []).filter((p) => p.clickupUserId && p.countsTowardCapacity !== false && String(p.clickupUserId) !== String(state.me ?? ""));
  const byId = new Map(roster.map((p) => [String(p.clickupUserId), { id: String(p.clickupUserId), name: p.name, tasks: [] }]));
  for (const t of open) for (const u of doing(t)) if (byId.has(String(u.id))) byId.get(String(u.id)).tasks.push(t);
  return [...byId.values()].map((p) => ({ ...p, attention: personAttention(p.tasks, done.filter((t) => doing(t).some((u) => String(u.id) === p.id))) }));
}

const firstNames = (people) => listed(people.map((p) => String(p.name).split(/\s+/)[0]));
function listed(xs) {
  return xs.length <= 1 ? xs.join("") : xs.length <= 4 ? `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}` : `${xs.slice(0, 3).join(", ")} and ${xs.length - 3} more`;
}

/** Next-step flags as "Blake: carried 2 over · Dee: 3 in progress at once", one per call. */
const CALL_SHORT = {
  "nextstep.carried_over": (f) => `carried ${f.values?.tickets?.length ?? "some"} over`,
  "nextstep.too_much_in_progress": (f) => `${f.values?.count ?? "too many"} in progress at once`,
  "nextstep.idle": () => "nothing in progress",
};
function shortCalls(flags) {
  const parts = flags.map((f) => {
    const who = String(f.values?.who ?? f.subject?.label ?? "").split(/\s+/)[0];
    let what = CALL_SHORT[f.rule]?.(f);
    if (!what) {
      what = String(f.message).split(/[:.]/)[0];
      if (who && what.toLowerCase().startsWith(who.toLowerCase() + " ")) what = what.slice(who.length + 1);
      what = what.slice(0, 60);
    }
    return who ? `${who}: ${what}` : what;
  });
  return parts.length > 4 ? `${parts.slice(0, 4).join(" · ")} · and ${parts.length - 4} more` : parts.join(" · ");
}

/* Replies, counted by ticket (Alex, 2026-11-22: "why does this say 2 replies only you can
   give?"). One ticket can raise several: someone @mentioned you, it waits on your review, or
   it is your own ticket and has stalled. Each ticket is listed once, with its reasons. */
function replyReason(f) {
  if (f.rule === "nextstep.reply_owed") return `${f.values?.who ?? "someone"} @mentioned you`;
  if (f.rule === "nextstep.awaiting_you") return `waiting on you in ${f.values?.status ?? "review"}`;
  if (f.rule === "clickup.stalled") return `yours, untouched ${f.values?.idleDays ?? "for"} days`;
  if (f.rule === "clickup.stale_in_status") return "yours, stuck in its status";
  return String(f.message).split(/[:.]/)[0].slice(0, 50);
}
function replyTickets(flags) {
  const byTicket = new Map();
  for (const f of flags) {
    const s = subjectOf(f);
    const key = s.type === "task" ? baseId(s.id) : f.id;
    if (!byTicket.has(key)) byTicket.set(key, { name: String(s.label ?? f.values?.who ?? "").replace(/^\[[^\]]*\]\s*/, ""), why: [] });
    const why = replyReason(f);
    if (!byTicket.get(key).why.includes(why)) byTicket.get(key).why.push(why);
  }
  const parts = [...byTicket.values()].map((t) => `${t.name}: ${t.why.join(" and ")}`);
  return { count: byTicket.size, detail: parts.length > 3 ? `${parts.slice(0, 3).join(" · ")} · and ${parts.length - 3} more` : parts.join(" · ") };
}

/** The ranked items: { score, group, tone, text, detail, go: { view, filter?, ns? } }. */
function startItems() {
  if (!state.report) return [];
  const items = [];
  const add = (x) => items.push(x);
  const all = rankedFlags(state.report.flags ?? []).filter((f) => !HYGIENE_RULES.has(f.rule));
  // Rock alerts are counted once, as "rocks off course" pointing at Rocks › Rocks at risk,
  // not again among the calls, P1s and the rest of Your queue.
  const open = all.filter((f) => !rockPageKind(f));
  const by = (fn) => open.filter(fn);
  const now = new Date();

  // Replies and sprint calls are listed together under Next steps on What needs you, by
  // action. Open goes to that group.
  const replies = by((f) => nextActionOf(f) === "reply");
  if (replies.length) {
    const r = replyTickets(replies);
    add({ score: 100, group: "team", tone: "bad", text: `${plural(r.count, "ticket needs", "tickets need")} you`, detail: r.detail, go: { view: "readout", ns: "reply" } });
  }
  const decide = by((f) => nextActionOf(f) === "decide");
  if (decide.length) add({ score: 90, group: "team", tone: "bad", text: `${plural(decide.length, "sprint call", "sprint calls")} to make`, detail: shortCalls(decide), go: { view: "readout", ns: "decide" } });

  const people = sprintPeopleAttention();
  const noWork = people.filter((p) => p.attention.reasons.some((r) => /^(No open tickets|Nothing in progress|All waiting on QA\/deploy)$/.test(r.text)));
  if (noWork.length) add({ score: 85, group: "team", tone: "bad", text: `Not enough work: ${firstNames(noWork)}`, detail: noWork.map((p) => `${String(p.name).split(/\s+/)[0]}: ${p.attention.reasons.find((r) => /^(No open|Nothing in|All waiting)/.test(r.text)).text.replace(/^./, (c) => c.toLowerCase())}`).join(" · "), go: { view: "sprint" } });

  const p1 = by((f) => f.severity === "p1" && !nextActionOf(f) && !HYGIENE_RULES.has(f.rule));
  if (p1.length) add({ score: 75, group: "team", tone: "bad", text: `${plural(p1.length, "P1 item", "P1 items")} open`, detail: p1.slice(0, 2).map((f) => f.message).join(" · "), go: { view: "readout" } });

  const offCourse = all.filter((f) => f.rule === "leadership.rock_off_course");
  if (offCourse.length) add({ score: 70, group: "rocks", tone: "bad", text: `${plural(offCourse.length, "rock", "rocks")} off course`, detail: offCourse.map((f) => f.subject?.label).filter(Boolean).join(" · "), go: { view: "rockrisk" } });

  // The day's own job.
  const weekday = now.getDay();
  if (weekday === 5 || (weekday === 4 && now.getHours() >= 14)) {
    add({ score: 65, group: "kudos", tone: "warn", text: "Wins week: make the Kudos page and the Report PDF", detail: "This week's wins: untick anything that should not go in, then Kudos page, Report PDF and Save version.", go: { view: "thisweek" } });
  }
  const rolled = by((f) => f.rule === "nextstep.carried_over");
  if (rolled.length && weekday === 1) add({ score: 60, group: "team", tone: "warn", text: `Monday: ${plural(rolled.length, "person", "people")} carried tickets over`, detail: "Cut, split or re-scope them before the sprint gets going.", go: { view: "sprint", filter: "rolled" } });

  const stale = people.filter((p) => p.attention.reasons.some((r) => /^Nothing moved/.test(r.text)) && !noWork.includes(p));
  if (stale.length) add({ score: 55, group: "team", tone: "warn", text: `No ticket movement: ${firstNames(stale)}`, detail: stale.map((p) => `${String(p.name).split(/\s+/)[0]}: ${p.attention.reasons.find((r) => /^Nothing moved/.test(r.text)).text.replace(/^./, (c) => c.toLowerCase())}`).join(" · "), go: { view: "sprint", filter: "nomove" } });

  // Hygiene: the Done Tickets Hygiene counts.
  const kept = keptDrift();
  const changed = (drift.tickets ?? []).filter((t) => !kept.has(driftKey(t))).length;
  const noRock = needsRock().length;
  const noTactic = needsTactic().length;
  const dues = dueFlags();
  if (dues.length) {
    const n = (r) => dues.filter((f) => f.rule === r).length;
    const bits = DUE_GROUPS.map(([r, l]) => (n(r) ? `${n(r)} ${l.toLowerCase()}` : "")).filter(Boolean);
    add({ score: n("nextstep.overdue") ? 62 : 28, group: "team", tone: n("nextstep.overdue") ? "warn" : "", text: `Due dates: ${bits.join(", ")}`, detail: "Set a new date in ClickUp, or nudge the owner, on Ticket Hygiene › Due dates.", go: { view: "donehygiene", hyg: "due" } });
  }
  const openNoRock = noRockPeople();
  if (openNoRock.length) add({ score: 72, group: "team", tone: "bad", text: `No ROCK on any open ticket: ${openNoRock.map((p) => String(p.name).split(/\s+/)[0]).join(", ")}`, detail: "Pick a rock for their main ticket on Ticket Hygiene › No ROCK.", go: { view: "donehygiene", hyg: "norock" } });
  const parts = [changed && `${plural(changed, "changed hands", "changed hands")}`, noRock && `${noRock} without a live ROCK`, noTactic && `${noTactic} without a TACTIC`].filter(Boolean);
  if (parts.length) add({ score: 30, group: "team", tone: "", text: `Done tickets to tidy: ${parts.join(", ")}`, detail: "Put back or keep, then set the missing fields from a dropdown.", go: { view: "donehygiene" } });

  // The rest of Next steps, then the rest of Your queue.
  const nudges = by((f) => nextActionOf(f) === "nudge");
  if (nudges.length) add({ score: 45, group: "team", tone: "", text: `${plural(nudges.length, "nudge", "nudges")} to send`, detail: shortCalls(nudges), go: { view: "readout", ns: "nudge" } });
  const fixes = by((f) => nextActionOf(f) === "fix");
  if (fixes.length) add({ score: 25, group: "team", tone: "", text: `${plural(fixes.length, "ticket", "tickets")} to fix (missing fields)`, detail: "Tidy when there is time.", go: { view: "cleaning" } });
  const rest = by((f) => !nextActionOf(f) && f.severity !== "p1" && f.rule !== "leadership.rock_off_course").length;
  if (rest > 0) add({ score: 20, group: "team", tone: "", text: `${plural(rest, "other item", "other items")} in Your queue`, detail: "Rocks, Slack to-dos and the rest, ranked.", go: { view: "readout" } });

  return items.sort((a, b) => b.score - a.score);
}

/**
 * Alex's own stand-up post today in #ecomm-team, from the Team stand-ups read (live from
 * Slack): its time, or null when there is none yet. There is no set time to post (Alex,
 * 2026-11-22: "its just when i start working around 7-9am"), so the first step stays until
 * the post is there instead of counting down to a time.
 */
function myStandupPostedAt() {
  const data = standup.data;
  if (!data || !state.alexName) return null;
  const today = (data.days ?? []).find((d) => d.dateKey === data.today);
  const mine = (today?.posts ?? []).find((p) => isPerson(p.name, { name: state.alexName }));
  return mine?.postedAt ?? null;
}

/** The stand-up prep strip: the virtual stand-up post until it is posted, and marketing at 12:30. */
function standupPrep(now = new Date()) {
  const weekend = now.getDay() === 0 || now.getDay() === 6;
  if (weekend) return "";
  // Read Slack once for the page; Start here redraws when it is in.
  if (!standup.data && !standup.loading && !standup.error) loadStandup().catch(() => {}).finally(() => renderStart());
  const posted = myStandupPostedAt();
  const mins = now.getHours() * 60 + now.getMinutes();
  const at = MARKETING_STANDUP.h * 60 + MARKETING_STANDUP.m;
  const marketingOver = mins >= at + 30;
  if (posted && marketingOver) return "";
  const left = at - mins;
  const until = left > 0 ? (left >= 60 ? `in ${Math.floor(left / 60)}h ${left % 60}m` : `in ${left} min`) : "now";
  const time = (ms) => new Date(ms).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  const first = posted
    ? `<a class="start-step done" href="#standup"><b>✓ Virtual stand-up posted</b><span class="meta">at ${esc(time(posted))} · Team stand-ups</span></a>`
    : `<a class="start-step${standup.data ? " soon" : ""}" href="#mystandup"><b>Post your virtual stand-up</b><span class="meta">${standup.loading ? "Checking Slack… · " : standup.error ? "Could not check Slack · " : "Not posted yet today · "}1. My stand-up, then 3. Daily summary to copy</span></a>`;
  const second = marketingOver
    ? ""
    : `<a class="start-step${left <= 45 ? " soon" : ""}" href="#speech"><b>Before marketing stand-up at 12:30</b><span class="meta">${esc(until)} · 4. Speak talking points</span></a>`;
  return `<div class="start-prep">${first}${second}</div>`;
}

function renderStart() {
  // The done-ticket check is the one count that needs the server; run it once per readout,
  // whichever page is open, so the Start here list and the tab badges both have it.
  if (state.report && drift.for !== state.report.generatedAt) {
    drift.for = state.report.generatedAt;
    drift.tickets = null;
    loadDrift(state.report.generatedAt).then(() => renderStart());
  }
  const items = startItems();
  renderTabBadges(items);
  const box = $("start-page");
  if (!box || $("view-start")?.classList.contains("hidden")) return;
  if (!state.report) {
    box.innerHTML = `<p class="meta">Loading the readout…</p>`;
    return;
  }
  const top = items.slice(0, START_MAX);
  const more = items.length - top.length;
  box.innerHTML = `${standupPrep()}
    ${
      top.length
        ? `<ol class="start-list">${top
            .map(
              (x, i) => `<li class="start-item${x.tone ? ` start-${esc(x.tone)}` : ""}">
            <span class="start-rank">${i + 1}</span>
            <div class="start-body"><p class="start-text">${esc(x.text)}</p>${x.detail ? `<p class="meta start-detail">${esc(x.detail)}</p>` : ""}</div>
            <button type="button" class="sm" data-start-go="${esc(x.go.view)}"${x.go.filter ? ` data-start-filter="${esc(x.go.filter)}"` : ""}${x.go.ns ? ` data-start-ns="${esc(x.go.ns)}"` : ""}${x.go.hyg ? ` data-start-hyg="${esc(x.go.hyg)}"` : ""}>Open →</button>
          </li>`,
            )
            .join("")}</ol>${more ? `<p class="meta">${esc(plural(more, "more item", "more items"))} below these; they show here as the top ones clear.</p>` : ""}`
        : `<div class="start-clear"><b>Nothing needs you right now.</b><span class="meta">Every page is clear. This updates as the day moves.</span></div>`
    }
    ${drift.tickets == null ? `<p class="meta">Still checking done tickets…</p>` : ""}`;
}

/** A count on each top tab that has something to act on; none means skip it. Page tabs too. */
function renderTabBadges(items) {
  pageBadges = pageCounts(items);
  if (typeof phoneTitle === "function") setTimeout(phoneTitle, 0);
  for (const b of document.querySelectorAll("#subtabs .subtab[data-view]")) {
    b.querySelector(".tab-badge")?.remove();
    b.insertAdjacentHTML("beforeend", subtabBadge(b.dataset.view));
  }
  const counts = {};
  for (const x of items) if (x.tone) counts[x.group] = (counts[x.group] ?? 0) + 1;
  lastStartCounts = counts;
  drawTopBadges();
}
let lastStartCounts = {};
/** The top tabs' badges. Rocks adds up its pages (rocks off course, rock moves to make). */
function drawTopBadges() {
  for (const tab of document.querySelectorAll("#tabs .tab[data-group]")) {
    tab.querySelector(".tab-badge")?.remove();
    const g = tab.dataset.group;
    const pages = NAV_GROUPS.find((x) => x.id === g)?.pages ?? [];
    const byPage = PAGE_BADGED_GROUPS.has(g) ? pages.map(([v]) => pageBadges[v]).filter((b) => b?.n) : [];
    const extra = (EXTRA_BADGE_PAGES[g] ?? []).reduce((t, v) => t + (pageBadges[v]?.n ?? 0), 0);
    const n = PAGE_BADGED_GROUPS.has(g) ? byPage.reduce((t, b) => t + b.n, 0) : (lastStartCounts[g] ?? 0) + extra;
    const urgent = PAGE_BADGED_GROUPS.has(g) ? byPage.some((b) => b.urgent) : Boolean(lastStartCounts[g]);
    if (n) tab.insertAdjacentHTML("beforeend", `<span class="tab-badge${urgent ? "" : " quiet"}" title="${esc(plural(n, "thing", "things"))} to act on${PAGE_BADGED_GROUPS.has(g) ? "" : " in Start here"}">${esc(n)}</span>`);
  }
}
/** After the rock moves load or change: their page badge and the Rocks tab, without
 * redrawing Start here. */
function renderTabBadgesOnly() {
  if (!state.report) return;
  pageBadges.rockmoves = rockMovesBadge();
  pageBadges.meetings = meetingsBadge();
  for (const b of document.querySelectorAll("#subtabs .subtab[data-view]")) {
    b.querySelector(".tab-badge")?.remove();
    b.insertAdjacentHTML("beforeend", subtabBadge(b.dataset.view));
  }
  drawTopBadges();
}

document.addEventListener("click", (event) => {
  const go = event.target.closest("[data-start-go]");
  if (!go) return;
  if (go.dataset.startGo === "sprint") {
    sprintGroup = "person";
    sprintFilter = go.dataset.startFilter ?? "";
    // The board was drawn with the old filter; draw it again with this one.
    if (state.report) renderLayer2(state.report);
  }
  if (go.dataset.startHyg) hygieneTab = go.dataset.startHyg;
  location.hash = go.dataset.startGo;
  // A reply, sprint call or nudge: open Your queue filtered to that action.
  if (go.dataset.startNs !== undefined) showQueue({ kind: go.dataset.startNs });
});

// The prep strip counts down to 12:30; redraw it every minute while Start here is open.
setInterval(() => {
  if (!$("view-start")?.classList.contains("hidden")) renderStart();
}, 60_000);

/** Midnight starting the working day before today: Friday on a Saturday, Sunday or Monday. */
function prevWorkingDayStart(now = new Date()) {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  do d.setDate(d.getDate() - 1);
  while (d.getDay() === 0 || d.getDay() === 6);
  return d.getTime();
}

/** Nothing since before the previous working day began (or never): stale. */
const staleSince = (ms) => ms == null || ms < prevWorkingDayStart();

/** Weekdays from `ms` to now: Friday afternoon to Monday morning is 1, not 3. */
function workingDaysSince(ms) {
  if (!ms) return null;
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  const end = new Date();
  end.setHours(0, 0, 0, 0);
  let n = 0;
  while (d < end) {
    d.setDate(d.getDate() + 1);
    if (d.getDay() !== 0 && d.getDay() !== 6) n++;
  }
  return n;
}

/**
 * Why a person needs a look on the sprint board, most pressing first, and a score to order
 * people by. Alex, 2026-11-22: "emphasis and priority ... on anyone with not enough work AND
 * anyone that hasn't moved any tickets in the last day and things like that". A move is a
 * ticket entering its status (the board's own snapshots) or being done this sprint; tickets
 * still in To do have not moved.
 */
function personAttention(open, done) {
  const reasons = [];
  let score = 0;
  const add = (pts, text, tone, why) => {
    score += pts;
    reasons.push({ text, tone, why });
  };
  const inStage = (id) => open.filter((t) => stageOf(t).id === id);
  const working = inStage("work").length;
  const waitingOnOthers = inStage("review").length + inStage("deploy").length;
  const todo = inStage("start").length;
  if (!open.length) add(100, "No open tickets", "bad", "Nothing open on the sprint: give them work.");
  else if (!working && !todo && waitingOnOthers) add(60, "All waiting on QA/deploy", "bad", "Everything they have is with someone else, so they have nothing to work on.");
  else if (!working) add(55, "Nothing in progress", "bad", `${plural(todo, "ticket", "tickets")} to do, none started.`);
  else if (open.length === 1) add(35, "Only 1 ticket", "warn", "One open ticket: line up the next one.");
  const moves = [
    ...open.filter((t) => stageOf(t).id !== "start" && t.statusAge?.since).map((t) => t.statusAge.since),
    ...done.map((t) => t.dateClosed ?? t.dateDone ?? t.statusAge?.since).filter(Boolean),
  ];
  const last = moves.length ? Math.max(...moves) : null;
  const since = workingDaysSince(last);
  if (open.length && staleSince(last)) {
    add(50 + Math.min(since ?? 5, 10) * 5, last == null ? "Nothing moved this sprint" : `Nothing moved since ${new Date(last).toLocaleDateString(undefined, { weekday: "short" })}`, since == null || since >= 3 ? "bad" : "warn", last == null ? "None of their tickets has changed status this sprint." : `Last move ${new Date(last).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" })}.`);
  }
  const stuck = open.filter((t) => t.signal === "stalled" || stageOf(t).id === "blocked").length;
  // Scored, not shown: the red tickets' action chips ("Nudge: why no progress?") say it.
  score += 15 * stuck;
  const wip = flaggedTickets("nextstep.too_much_in_progress");
  if (open.some((t) => wip.has(String(t.id)))) add(20, "Too much in progress", "warn", "More tickets in progress at once than the limit: ask which gets finished first.");
  const rolled = flaggedTickets("nextstep.carried_over");
  const carried = open.filter((t) => rolled.has(String(t.id))).length;
  if (carried) add(10 * carried, `${carried} rolled over`, "warn", "Open since before this sprint began.");
  const overdue = open.filter((t) => t.dueDate && t.dueDate < Date.now()).length;
  if (overdue) add(10 * overdue, `${overdue} overdue`, "warn", "Past their ClickUp due date.");
  return { score, reasons };
}

function renderLayer2(report) {
  const section = report.sections.clickup;
  const delta = report.detail?.clickup;
  if (!section?.present) {
    $("layer2").innerHTML = `<div class="missing">Missing. ${esc(section?.reason ?? "not collected")}</div>`;
    return;
  }
  const allTasks = delta.tasks ?? [];
  // The Big Swings on the sprint, by how many open tickets carry each.
  const swingCounts = new Map();
  for (const t of allTasks.filter((t) => t.bucket !== "done")) swingCounts.set(swingKey(t), (swingCounts.get(swingKey(t)) ?? 0) + 1);
  if (sprintSwing && !swingCounts.has(sprintSwing)) sprintSwing = "";
  const swingOptions = [...swingCounts.entries()]
    .filter(([k]) => k !== NO_SWING)
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([k, n]) => `<option value="${esc(k)}"${k === sprintSwing ? " selected" : ""}>${esc(k)} (${esc(n)})</option>`)
    .join("");
  const swingSelect = `<select id="sprint-swing" aria-label="Big Swing">
      <option value="">All Big Swings</option>${swingOptions}
      ${swingCounts.has(NO_SWING) ? `<option value="${NO_SWING}"${sprintSwing === NO_SWING ? " selected" : ""}>No Big Swing (${esc(swingCounts.get(NO_SWING))})</option>` : ""}
    </select>`;
  const tasks = sprintSwing ? allTasks.filter((t) => swingKey(t) === sprintSwing) : allTasks;
  const open = tasks.filter((t) => t.bucket !== "done").sort((a, b) => stageRank(a) - stageRank(b));
  const doneThisWeek = doneThisSprint(tasks);

  // One line, read left to right from what needs a question to what is fine. A count
  // that needs attention is coloured only when it is above zero; the rest stay quiet.
  const count = (fn) => open.filter(fn).length;
  const stat = (n, k, tone = "") => `<span class="sp-stat${n && tone ? ` ${tone}` : ""}${n ? "" : " zero"}"><strong>${esc(n)}</strong> ${esc(k)}</span>`;
  const tiles = [
    stat(count((t) => t.signal === "stalled" || stageOf(t).id === "blocked"), "stalled or blocked", "bad"),
    stat(count((t) => stageOf(t).id === "review"), "waiting on QA", "warn"),
    stat(count((t) => stageOf(t).id === "deploy"), "waiting on deploy", "warn"),
    stat(count((t) => stageOf(t).id === "work" && t.signal !== "stalled"), "being worked"),
    stat(count((t) => stageOf(t).id === "start"), "not started"),
    stat(doneThisWeek.length, "done this week", "good"),
  ].join("");

  let groups;
  let filterCounts = null;
  if (sprintGroup === "stage") {
    const stalled = open.filter((t) => t.signal === "stalled" && stageOf(t).id === "work");
    groups = [
      { title: "Stalled: needs a question", tasks: stalled },
      ...STAGES.map((st) => ({ title: st.label, tasks: open.filter((t) => stageOf(t).id === st.id && !stalled.includes(t)) })),
    ];
  } else {
    const roster = (state.people ?? []).filter((p) => p.clickupUserId);
    const byId = new Map();
    for (const t of open) {
      // By person: the assignees.
      const who = doing(t);
      if (!who.length) who.push({ id: "", name: "Unassigned" });
      for (const p of who) {
        if (!byId.has(p.id)) byId.set(p.id, { title: p.name, tasks: [] });
        byId.get(p.id).tasks.push(t);
      }
    }
    // Everyone who counts toward capacity gets a row, even with nothing open: that is the
    // person who most needs work.
    if (!sprintSwing) for (const p of roster.filter((p) => p.countsTowardCapacity !== false && String(p.clickupUserId) !== String(state.me ?? ""))) if (!byId.has(String(p.clickupUserId))) byId.set(String(p.clickupUserId), { title: p.name, tasks: [] });
    const order = (id) => {
      const i = roster.findIndex((p) => String(p.clickupUserId) === id);
      return id === "" ? 1e6 : i < 0 ? 1e5 : i;
    };
    const doneBy = (id) => doneThisWeek.filter((t) => doing(t).some((u) => String(u.id) === id));
    // Pinned to the bottom whatever their sprint looks like (config/people.json sprintBoardLast).
    const last = new Set(roster.filter((p) => p.sprintBoardLast).map((p) => String(p.clickupUserId)));
    groups = [...byId.entries()]
      .map(([id, g]) => ({ ...g, personId: id, attention: id === "" ? { score: 0, reasons: [] } : personAttention(g.tasks, doneBy(id)) }))
      // Who needs a look first, then the roster order.
      .sort((a, b) => last.has(a.personId) - last.has(b.personId) || b.attention.score - a.attention.score || order(a.personId) - order(b.personId));
    // A stale-work filter: only the people it finds, with only the tickets it finds.
    const checks = staleChecks(open, delta);
    filterCounts = Object.fromEntries(SPRINT_FILTERS.map((f) => [f.id, groups.filter((g) => g.personId !== "" && g.tasks.some(checks[f.id])).length]));
    if (sprintFilter) groups = groups.map((g) => ({ ...g, tasks: g.tasks.filter(checks[sprintFilter]) })).filter((g) => g.tasks.length);
  }

  const lanes = LANES.filter((l) => l.id !== "blocked" || open.some((t) => stageOf(t).id === "blocked"));
  // Worst first, then soonest due; tickets with no due date last.
  const worstFirst = (list) =>
    [...list].sort((a, b) => (waitingOn(b).tone === "bad") - (waitingOn(a).tone === "bad") || (a.dueDate ?? Infinity) - (b.dueDate ?? Infinity));
  const laneHtml = (tasks) =>
    `<div class="sp-lanes" style="--sp-cols:${lanes.length}">${lanes
      .map((l) => {
        const inLane = worstFirst(tasks.filter((t) => stageOf(t).id === l.id));
        return `<div class="sp-lane sp-lane-${l.id}">
          <p class="sp-lane-head">${esc(l.label)} <span class="meta">${esc(inLane.length)}</span></p>
          ${inLane.map((t) => (sprintDetail ? ticketRow(t, { lane: true }) : ticketTitle(t))).join("")}
        </div>`;
      })
      .join("")}</div>`;

  const groupHtml = groups
    .filter((g) => g.tasks.length || (!sprintFilter && g.attention?.reasons.length))
    .map((g) => {
      // What to do about the red tickets, by action: "Nudge: why no progress? ×2".
      const acts = new Map();
      for (const t of g.tasks) {
        const w = waitingOn(t);
        if (w.tone === "bad") acts.set(w.act ?? "Ask what it needs", [...(acts.get(w.act ?? "Ask what it needs") ?? []), t.name]);
      }
      // Each chip opens What needs you › Next steps for this person: the signal here, the
      // action there (Alex, 2026-11-22: one home per thing).
      const toNs = g.personId ? ` data-ns-person="${esc(g.title)}" role="link" tabindex="0"` : "";
      const actChips = [...acts].map(([act, names]) => `<span class="chip sp-act"${toNs} title="${esc(`${names.join("\n")}\n\nOpen ${g.title}'s next steps`)}">${esc(act)}${names.length > 1 ? ` ×${names.length}` : ""}</span>`).join("");
      const reasons = (g.attention?.reasons ?? []).map((r) => `<span class="chip sp-att sp-att-${esc(r.tone)}"${toNs} title="${esc(`${r.why} Open ${g.title}'s next steps.`)}">${esc(r.text)}</span>`).join("");
      return `<section class="sp-group${sprintDetail ? "" : " sp-compact"}${g.attention?.score >= 50 ? " sp-group-flag" : ""}">
        <div class="sp-group-head"><h3>${esc(g.title)}</h3><span class="meta">${esc(plural(g.tasks.length, "ticket", "tickets"))}</span>${actChips}${reasons}
          ${g.personId ? `<span class="grow"></span><a class="meta" href="#people/${encodeURIComponent(g.personId)}">1:1 prep →</a>` : ""}</div>
        ${sprintGroup !== "stage" ? laneHtml(g.tasks) : g.tasks.map((t) => ticketRow(t)).join("")}
      </section>`;
    })
    .join("");

  // The board first: by person, the people who need a look on top, titles only by default.
  $("layer2").innerHTML = `
    <p class="sp-stats">${tiles}</p>
    <div class="bar sp-bar">
      <div class="dod-windows" role="group" aria-label="Group by">
        ${[["person", "By person"], ["stage", "By status"]].map(([id, label]) => `<button type="button" class="ghost dod-window${id === sprintGroup ? " on" : ""}" data-sprint-group="${id}" aria-pressed="${id === sprintGroup}">${esc(label)}</button>`).join("")}
      </div>
      ${sprintGroup === "person" ? `<div class="dod-windows" role="group" aria-label="Detail">${[[false, "Titles"], [true, "Full detail"]].map(([on, label]) => `<button type="button" class="ghost dod-window${on === sprintDetail ? " on" : ""}" data-sprint-detail="${on}" aria-pressed="${on === sprintDetail}">${esc(label)}</button>`).join("")}</div>` : ""}
      ${swingSelect}
      <span class="meta">${esc(plural(open.length, "open ticket", "open tickets"))}${sprintSwing ? ` on ${esc(sprintSwing === NO_SWING ? "no Big Swing" : sprintSwing)}` : ""}${sprintGroup === "person" ? ", who needs a look first" : ", worst first"}</span>
    </div>
    ${
      filterCounts
        ? `<div class="dod-windows sp-filters" role="group" aria-label="Show only">
        <button type="button" class="ghost dod-window${sprintFilter ? "" : " on"}" data-sprint-filter="" aria-pressed="${!sprintFilter}">Everyone</button>
        ${SPRINT_FILTERS.map((f) => `<button type="button" class="ghost dod-window${f.id === sprintFilter ? " on" : ""}${filterCounts[f.id] ? "" : " zero"}" data-sprint-filter="${f.id}" aria-pressed="${f.id === sprintFilter}" title="${esc(f.why)}">${esc(f.label)} <span class="meta">${esc(filterCounts[f.id])}</span></button>`).join("")}
      </div>`
        : ""
    }
    <p class="meta sp-actions-note">What to do about these (reply, decide, nudge) is in <a href="#readout" data-start-go="readout" data-start-ns="">What needs you</a>; click a person's chip to see just theirs.</p>
    ${groupHtml || `<p class="sub">${sprintFilter ? `Nobody right now: ${esc(SPRINT_FILTERS.find((f) => f.id === sprintFilter)?.why ?? "")}` : "Nothing open on the sprint."}</p>`}
    ${delta.hasBaseline ? "" : `<div class="note"><strong>First run.</strong> There is no previous snapshot, so there is no day over day comparison yet.</div>`}
    <details class="section">
      <summary><h2>What changed</h2><span class="sec-count">${esc(delta.counts?.changed ?? 0)}</span></summary>
      <div class="dod-windows" role="group" aria-label="Compare against">
        ${Object.entries(DOD_WINDOWS).map(([id, w]) => `<button type="button" class="ghost dod-window${id === dodWindow ? " on" : ""}" data-window="${id}" aria-pressed="${id === dodWindow}">${esc(w.label)}</button>`).join("")}
      </div>
      <p class="meta" id="dod-basis">${delta.baselineDate ? `Against the readout baseline from ${esc(fmtWhen(delta.baselineDate))}.` : ""}</p>
      <div id="dod">${renderDayOverDay(delta)}</div>
      <div id="dod-rocks"></div>
    </details>`;
  // Always fetched, even for the readout window: it is what brings the rock changes.
  loadDodWindow(dodWindow);
  renderNextSteps();
}

/* -------------------------------- next steps --------------------------------
   Every ticket check that ends in something Alex does, filed under the action: reply,
   nudge, decide, fix. The nextstep.* flags say their own action; the older ticket flags
   are filed here by rule. A stalled or stuck ticket Alex owns with nobody else assigned is
   a reply, not a nudge: nobody else will move it. Same cards and buttons as the readout. */

// In the order to work them: what only Alex can unblock, then the sprint calls, then
// asking others, then ticket hygiene. `show` is how many are listed before "more", and a
// group with show 0 starts folded.
const NEXT_ACTIONS = [
  { id: "reply", label: "Reply", sub: "Waiting on you. Start here.", show: 5 },
  { id: "decide", label: "Decide", sub: "A call on the sprint.", show: 3 },
  { id: "nudge", label: "Nudge", sub: "Ask whoever is doing it.", show: 3 },
];
// Fix (missing fields) is not a Next steps tab: it lives on Cleaning › Tidy-ups, the one home
// for tidying (Alex, 2026-11-22).
const NS_IDS = new Set(NEXT_ACTIONS.map((a) => a.id));
const RULE_ACTION = {
  "clickup.stalled": "nudge",
  "clickup.stale_in_status": "nudge",
  "clickup.no_big_swing_set": "fix",
};

function nextActionOf(flag) {
  if (flag.rule === "nextstep.carried_over") return "nudge";
  const own = flag.values?.action ?? RULE_ACTION[flag.rule];
  if (!own) return null;
  if (own === "nudge" && subjectOf(flag).type === "task") {
    const task = state.flagCtx?.tasks.get(baseId(subjectOf(flag).id));
    // Alex's own ticket is a reply only when nobody else is assigned; otherwise the nudge
    // goes to the assignee, as the drafted nudge does.
    if (task && doersOf(task).some(isMe) && !doersOf(task).some((p) => !isMe(p))) return "reply";
  }
  return own;
}

/* Next steps on What needs you (moved from Sprint Management 2026-11-22): the same compact rows as Your queue, grouped by what to
   do (reply, decide, nudge, fix), with tabs to show one kind. A row opens to the full card. */
const ns = { action: "", person: "", open: new Set(), all: new Set() };
const NS_ROWS = 6;

function renderNextSteps() {
  const root = $("next-steps");
  if (!root) return;
  const all = (state.report?.flags ?? []).filter((f) => NS_IDS.has(nextActionOf(f)));
  // One person's actions, from a chip on Sprint Management.
  const forPerson = (f) => !ns.person || [...flagContext(f).owners, f.values?.who, f.subject?.label].some((n) => n && isPerson(String(n), { name: ns.person }));
  const open = all.filter((f) => viewOf(f) === "open" && forPerson(f));
  const handled = all.length - open.length;
  const sev = { p1: 0, attention: 1, prompt: 2, info: 3 };

  const groups = NEXT_ACTIONS.map((a) => {
    const sorted = open.filter((f) => nextActionOf(f) === a.id).sort((x, y) => (sev[x.severity] ?? 9) - (sev[y.severity] ?? 9));
    // One row per ticket per action: "stalled" and "stuck in its status" are often the
    // same ticket and the same nudge. The others ride along as a count.
    const seen = new Map();
    const list = [];
    for (const f of sorted) {
      const sub = subjectOf(f);
      const k = sub.type === "task" ? `task:${baseId(sub.id)}` : f.key ?? f.id;
      if (seen.has(k)) seen.get(k).also += 1;
      else {
        const entry = { flag: f, also: 0 };
        seen.set(k, entry);
        list.push(entry);
      }
    }
    return { a, list };
  }).filter((g) => g.list.length);
  const total = groups.reduce((n, g) => n + g.list.length, 0);
  $("next-steps-count").textContent = total ? `${total} open` : "nothing open";
  if (ns.action && !groups.some((g) => g.a.id === ns.action)) ns.action = "";

  const personBar = ns.person
    ? `<p class="ns-person">Showing <strong>${esc(ns.person)}</strong>'s sprint actions <button type="button" class="ghost sm" data-ns-person="">Show everyone</button></p>`
    : "";
  if (!total) {
    root.innerHTML = `<div class="glass ns-glass">${personBar}<p class="sub">${ns.person ? `Nothing to do for ${esc(ns.person)} right now.` : "Nothing to do on the sprint right now."}${handled ? ` ${esc(plural(handled, "handled item is", "handled items are"))} under Handled in Your queue (Today).` : ""}</p></div>`;
    return;
  }
  const tabs = `<div class="q-kinds ns-tabs" role="group" aria-label="Show">
      <button type="button" class="q-kind all${ns.action ? "" : " on"}" data-ns-action="">All <span>${esc(total)}</span></button>
      ${groups.map((g) => `<button type="button" class="q-kind ns-${g.a.id}${ns.action === g.a.id ? " on" : ""}" data-ns-action="${g.a.id}">${esc(g.a.label)} <span>${esc(g.list.length)}</span></button>`).join("")}
    </div>`;
  const close = (id) => `<button type="button" class="link-btn" data-ns-open="${esc(id)}">Close</button>`;
  const row = ({ flag, also }) =>
    ns.open.has(flag.id)
      ? `<div class="q-opened">${flagCard(flag, { also })}${close(flag.id)}</div>`
      : queueRow(flag, { also }).replace(`data-q-open="${esc(flag.id)}"`, `data-ns-open="${esc(flag.id)}"`);
  const sections = groups
    .filter((g) => !ns.action || g.a.id === ns.action)
    .map((g) => {
      const full = ns.action === g.a.id || ns.all.has(g.a.id);
      const list = full ? g.list : g.list.slice(0, NS_ROWS);
      const more = g.list.length - NS_ROWS;
      return `<section class="ns-group ns-${g.a.id}">
        <div class="ns-head"><span class="ns-pill">${esc(g.a.label)}</span><span class="ns-n">${esc(g.list.length)}</span><span class="ns-sub">${esc(g.a.sub)}</span></div>
        <div class="q-list">${list.map(row).join("")}</div>
        ${more > 0 && ns.action !== g.a.id ? `<button type="button" class="link-btn q-all" data-ns-all="${g.a.id}">${full ? "Show fewer" : `Show all ${g.list.length}`}</button>` : ""}
      </section>`;
    })
    .join("");
  root.innerHTML = `<div class="glass ns-glass">${personBar}${tabs}${sections}${handled ? `<p class="meta ns-handled">${esc(plural(handled, "handled item is", "handled items are"))} under Handled in Your queue (Today).</p>` : ""}</div>`;
}

document.addEventListener("click", (event) => {
  const chip = event.target.closest("[data-ns-person]");
  if (!chip) return;
  showQueue({ person: chip.dataset.nsPerson });
});

/** Open What needs you with Your queue filtered: by action ("reply", "nudge", ...) or person. */
function showQueue({ kind = "", person = "" } = {}) {
  queue.keepKind = true;
  const owners = new Set((state.report?.flags ?? []).flatMap((f) => flagContext(f).owners));
  const match = person ? [...owners].find((o) => isPerson(o, { name: person })) ?? person : "";
  Object.assign(queue.f, { view: "open", kind, person: match, area: "", q: "" });
  if ($("q-search")) $("q-search").value = "";
  queue.all = false;
  location.hash = "readout";
  renderTopThree(state.report?.flags ?? []);
  setTimeout(() => $("start-here")?.scrollIntoView({ behavior: "smooth", block: "start" }), 60);
}

document.addEventListener("click", (event) => {
  if (!event.target.closest("#next-steps")) return;
  const tab = event.target.closest("[data-ns-action]");
  const open = event.target.closest("[data-ns-open]");
  const all = event.target.closest("[data-ns-all]");
  if (tab) ns.action = tab.dataset.nsAction;
  else if (open) {
    const id = open.dataset.nsOpen;
    ns.open.has(id) ? ns.open.delete(id) : ns.open.add(id);
  } else if (all) {
    const id = all.dataset.nsAll;
    ns.all.has(id) ? ns.all.delete(id) : ns.all.add(id);
  } else return;
  renderNextSteps();
});

// One action menu open at a time; a click anywhere else closes it.
document.addEventListener("click", (event) => {
  const inside = event.target.closest("details.act-menu");
  for (const menu of document.querySelectorAll("details.act-menu[open]")) if (menu !== inside) menu.removeAttribute("open");
});

$("layer2")?.addEventListener("change", (event) => {
  if (event.target.id !== "sprint-swing") return;
  sprintSwing = event.target.value;
  if (state.report) renderLayer2(state.report);
});

$("layer2")?.addEventListener("click", (event) => {
  const filter = event.target.closest("[data-sprint-filter]");
  if (filter) {
    sprintFilter = filter.dataset.sprintFilter;
    if (state.report) renderLayer2(state.report);
    return;
  }
  const detail = event.target.closest("[data-sprint-detail]");
  if (detail) {
    sprintDetail = detail.dataset.sprintDetail === "true";
    if (state.report) renderLayer2(state.report);
    return;
  }
  const button = event.target.closest("[data-sprint-group]");
  if (!button) return;
  sprintGroup = button.dataset.sprintGroup;
  if (state.report) renderLayer2(state.report);
});

/* ------------------------------- write-ups -------------------------------
   Pasteable lists, built in update-text.js from the tickets the report already holds;
   this only draws them and copies them. */

/** The @name for a ClickUp user: their handle from the roster, else their first name. */
function handleFor(user) {
  const person = (state.people ?? []).find((p) => p.clickupUserId && String(p.clickupUserId) === String(user.id));
  return person?.handle || String(person?.name ?? user.username ?? user.id).split(/\s+/)[0];
}

function renderUpdate(report) {
  renderWins("thisweek", report);
  renderWins("lastweek", report);
  if (standup.data) renderUpsu();
  if (speech.loaded) renderSpeech(); // the In progress column reads the readout
  if (summary.edited == null) renderSummary();
}

/* ---------------------------- this / last week's wins ----------------------------
   The same write-up twice: this week's from tickets done this sprint, last week's from
   last sprint's closed status. By rock, then kudos by person; untick, then copy. */

const winsViews = {
  thisweek: { title: "This week's wins", build: buildThisWeekWins, excluded: new Set(), wins: null, empty: 'No tickets are in "done (this sprint)" right now.' },
  lastweek: { title: "Last week's wins", build: buildLastWeekWins, excluded: new Set(), wins: null, empty: 'No finished tickets on the Last Sprint list right now.' },
};

function renderWins(kind, report) {
  const v = winsViews[kind];
  const root = $(kind);
  if (!root) return;
  const section = report.sections.clickup;
  if (!section?.present) {
    root.innerHTML = `<div class="missing">Missing. ${esc(section?.reason ?? "not collected")}</div>`;
    return;
  }
  const wins = (v.wins = v.build(report.detail?.clickup?.tasks ?? [], { handleFor }));
  if (!wins.count) {
    root.innerHTML = `<p class="sub">${esc(v.empty)}</p>`;
    return;
  }
  const day = (ms) => new Date(ms).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
  const text = lastWeekText(wins, v.excluded, { title: v.title });
  const weekId = kudosWeek(wins).id;
  v.weekId = weekId;
  if (!kudosPhotos[weekId]) loadWeekPhotos(weekId);
  const photos = kudosPhotos[weekId]?.map ?? {};
  const photoCtl = (t) => {
    const key = winKeyOf(t.id);
    const id = photos[key];
    return `<span class="kp-photo">${
      id
        ? `<img src="${FN}/kudos?photo=${esc(id)}" alt="" loading="lazy"><button type="button" class="link-btn" data-kp-pick="${esc(key)}" data-kp-week="${esc(weekId)}">Change</button><button type="button" class="link-btn" data-kp-clear="${esc(key)}" data-kp-week="${esc(weekId)}">Remove</button>`
        : kudosAttached[key]
          ? `<img src="${esc(kudosAttached[key])}" alt="" loading="lazy"><span class="meta">on the ClickUp ticket</span><button type="button" class="link-btn" data-kp-pick="${esc(key)}" data-kp-week="${esc(weekId)}">Replace</button>`
          : `<button type="button" class="link-btn" data-kp-pick="${esc(key)}" data-kp-week="${esc(weekId)}" title="Attaches the photo to the ClickUp ticket. The kudos page shows the newest image on the ticket, so this is the one it shows.">📷 Add photo</button>`
    }</span>`;
  };
  const item = (t) => `<div class="up-item kp-item"><label class="kp-label">
      <input type="checkbox" data-wins-kind="${kind}" data-wins-task="${esc(t.id)}"${v.excluded.has(String(t.id)) ? "" : " checked"}>
      <span>${esc(t.plainName ?? t.name)}</span></label>
      ${t.url ? `<a class="meta" href="${esc(t.url)}" target="_blank" rel="noreferrer">open</a>` : ""}
      ${photoCtl(t)}
    </div>`;
  root.innerHTML = `
    <p class="meta">${esc(plural(wins.count, "ticket", "tickets"))} done ${wins.from ? `${esc(day(wins.from))} to ${esc(day(wins.to))}` : ""} · ${esc(plural(wins.rocks.length, "rock", "rocks"))} · ${esc(plural(wins.kudos.length, "person", "people"))}. From ClickUp as pulled ${esc(new Date(report.generatedAt).toLocaleString())}.</p>
    <div class="bar up-bar"><button type="button" data-wins-copy="${kind}">Copy all</button><button type="button" data-wins-kudos="${kind}" title="The kudos page, filled with the ticked wins: opens a preview and downloads the .html">Kudos page</button><button type="button" class="ghost" data-wins-report="${kind}" title="A report of the ticked wins with every image printed, ready to save as a PDF">Report PDF</button><button type="button" class="ghost" data-wins-save="${kind}" title="Save this page, with its photos, under a name in Kudos › Kudos pages">Save version</button><span class="meta" data-wins-note="${kind}"></span></div>
    <details class="wins-text"${v.textOpen ? " open" : ""} data-wins-fold="${kind}">
      <summary>Write-up to paste <span class="meta">${esc(plural(text.split("\n").filter(Boolean).length, "line", "lines"))} · Copy all copies it without opening</span></summary>
      <textarea class="up-text" data-wins-text="${kind}" rows="${Math.min(20, text.split("\n").length + 1)}" readonly>${esc(text)}</textarea>
    </details>
    <h3 class="lw-head">By rock</h3>
    ${wins.rocks
      .map(
        (r) => `<section class="up-group">
        <div class="sp-group-head"><h3>${esc(r.label)}</h3></div>
        ${r.tasks.map(item).join("")}
      </section>`,
      )
      .join("")}
    <h3 class="lw-head">Kudos</h3>
    <div class="lw-kudos">${wins.kudos
      .map(
        (p) => `<div class="lw-person">
        <div class="lw-person-head"><strong>🙌 ${esc(p.who)}</strong>${p.rocks.length ? `<span class="meta">${esc(p.rocks.join(", "))}</span>` : ""}</div>
        <ul class="plain">${p.tasks.map((t) => `<li>${esc(t.plainName ?? t.name)}</li>`).join("")}</ul>
      </div>`,
      )
      .join("")}</div>`;
}

// The write-up starts folded; remember if Alex opened it, so a redraw keeps it open.
document.addEventListener("toggle", (event) => {
  const kind = event.target.dataset?.winsFold;
  if (kind && winsViews[kind]) winsViews[kind].textOpen = event.target.open;
}, true);

document.addEventListener("change", (event) => {
  const kind = event.target.dataset?.winsKind;
  const v = winsViews[kind];
  if (!v?.wins) return;
  const id = event.target.dataset.winsTask;
  if (event.target.checked) v.excluded.delete(id);
  else v.excluded.add(id);
  document.querySelector(`[data-wins-text="${kind}"]`).value = lastWeekText(v.wins, v.excluded, { title: v.title });
});
document.addEventListener("click", async (event) => {
  const kind = event.target.dataset?.winsCopy;
  if (!kind) return;
  const note = document.querySelector(`[data-wins-note="${kind}"]`);
  try {
    await navigator.clipboard.writeText(document.querySelector(`[data-wins-text="${kind}"]`).value);
    note.textContent = "Copied.";
  } catch {
    note.textContent = "The browser would not copy. Select the text and copy it by hand.";
  }
});

/* The kudos page: Alex's page design (public/kudos/template.html) filled with the ticked
   wins. Opens a preview in a new tab and downloads the file, with the monster image inside it,
   so it can be sent as is or published as a Claude page. */
const asDataUrl = (blob) =>
  new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result);
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
/* Photos on wins, and saved versions (Alex, 2026-11-21). A photo Alex adds replaces the
   ClickUp ticket's image on the page. Images are shrunk in the browser (longest side 1400px,
   JPEG) before they are stored or put in a page, so a page with many stays small. */
const kudosPhotos = {}; // weekId → { map: { winKey: photoId } }

// A Kudos page tab attached a photo to a ticket: show it on the wins list too.
window.addEventListener("message", (event) => {
  if (event.origin !== location.origin) return;
  const got = event.data?.kudosAttached;
  if (!got || !/^\d{4}-\d{2}-\d{2}$/.test(String(got.week)) || !/^t[A-Za-z0-9_.-]{1,200}$/.test(String(got.key))) return;
  if (/^data:image\/(png|jpeg|gif|webp);base64,/.test(String(got.photo))) kudosAttached[got.key] = got.photo;
  loadWeekPhotos(got.week);
});

async function loadWeekPhotos(weekId) {
  kudosPhotos[weekId] = { map: {}, loading: true };
  const res = await fetch(`${FN}/kudos?week=${encodeURIComponent(weekId)}`).then((r) => r.json()).catch(() => null);
  kudosPhotos[weekId] = { map: res?.photos ?? {} };
  if (state.report) for (const kind of Object.keys(winsViews)) if (winsViews[kind].weekId === weekId) renderWins(kind, state.report);
}

async function shrinkImage(blob, max = 1400) {
  try {
    if (blob.type === "image/gif" && blob.size < 1_500_000) return asDataUrl(blob); // keep the animation
    const bmp = await createImageBitmap(blob);
    const scale = Math.min(1, max / Math.max(bmp.width, bmp.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(bmp.width * scale);
    canvas.height = Math.round(bmp.height * scale);
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(bmp, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL("image/jpeg", 0.85);
  } catch {
    return asDataUrl(blob);
  }
}

const kudosPost = async (body) => {
  const res = await fetch(`${FN}/kudos`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).catch(() => null);
  const out = await res?.json().catch(() => ({}));
  if (!res?.ok) throw new Error(out?.error ?? "could not reach the server");
  return out;
};

const kudosFile = Object.assign(document.createElement("input"), { type: "file", accept: "image/png,image/jpeg,image/gif,image/webp", hidden: true });
document.body.append(kudosFile);
let kudosPick = null;
/** Photos attached to a ticket this session, by win key, so the list can show them. */
const kudosAttached = {};

/**
 * Add a photo to a win: attach it to the ClickUp ticket, where the kudos page takes the
 * newest image from. A photo kept here from before (the old way) is taken off the win, or it
 * would keep covering the ticket's image.
 */
async function attachKudosPhoto(key, weekId, file) {
  const photo = await shrinkImage(file);
  const res = await fetch(`${FN}/kudos-image`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ task: taskIdOf(key), photo }) }).catch(() => null);
  const out = await res?.json().catch(() => ({}));
  if (!res?.ok) throw new Error(out?.error ?? "could not reach the server");
  kudosAttached[key] = photo;
  if (kudosPhotos[weekId]?.map?.[key]) kudosPhotos[weekId] = { map: (await kudosPost({ week: weekId, key, photoId: null })).photos };
}

kudosFile.addEventListener("change", async () => {
  const file = kudosFile.files?.[0];
  const pick = kudosPick;
  kudosFile.value = "";
  if (!file || !pick) return;
  try {
    await attachKudosPhoto(pick.key, pick.weekId, file);
  } catch (err) {
    alert(`The photo was not saved: ${err.message}`);
  }
  if (state.report) for (const kind of Object.keys(winsViews)) renderWins(kind, state.report);
});

document.addEventListener("click", async (event) => {
  const pick = event.target.closest("[data-kp-pick]");
  if (pick) {
    kudosPick = { key: pick.dataset.kpPick, weekId: pick.dataset.kpWeek };
    kudosFile.click();
    return;
  }
  const clear = event.target.closest("[data-kp-clear]");
  if (!clear) return;
  try {
    const out = await kudosPost({ week: clear.dataset.kpWeek, key: clear.dataset.kpClear, photoId: null });
    kudosPhotos[clear.dataset.kpWeek] = { map: out.photos };
  } catch (err) {
    alert(`Not changed: ${err.message}`);
  }
  if (state.report) for (const kind of Object.keys(winsViews)) renderWins(kind, state.report);
});

const kudosAssets = () =>
  Promise.all([
    fetch("kudos/template.html", { cache: "no-cache" }).then((r) => (r.ok ? r.text() : Promise.reject(new Error(`template: HTTP ${r.status}`)))),
    fetch("kudos/monster.png").then((r) => (r.ok ? r.blob() : Promise.reject(new Error(`image: HTTP ${r.status}`)))).then(asDataUrl),
  ]);

/** Fetch `n` jobs four at a time, saying how far along it is. */
async function fourAtATime(items, job, say) {
  let next = 0;
  let done = 0;
  const worker = async () => {
    while (next < items.length) {
      const it = items[next++];
      await job(it);
      say?.(++done, items.length);
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, items.length) }, worker));
}

/**
 * Each win's image: Alex's photo when there is one, else the newest image on its ClickUp
 * ticket. `freeze`, for a saved version, returns the ClickUp attachment's link (a copy is kept
 * as "photo:<id>" only when ClickUp gave no link), and "photo:<id>" for photos kept here, for a
 * saved version; otherwise data URLs to put straight in the page.
 */
async function kudosImages(week, { freeze = false, say } = {}) {
  const mine = kudosPhotos[week.id]?.map ?? (await fetch(`${FN}/kudos?week=${week.id}`).then((r) => r.json()).then((r) => r.photos ?? {}).catch(() => ({})));
  const keys = week.rocks.flatMap((r) => r.w.map((x) => x.k));
  const images = new Map();
  let failed = 0;
  let fromClickUp = 0;
  await fourAtATime(
    keys,
    async (key) => {
      try {
        if (mine[key]) {
          if (freeze) images.set(key, `photo:${mine[key]}`);
          else {
            const r = await fetch(`${FN}/kudos?photo=${mine[key]}`);
            if (r.ok) images.set(key, await asDataUrl(await r.blob()));
          }
          return;
        }
        // no-store: a photo just attached must not lose to a copy the browser kept.
        const res = await fetch(`${FN}/kudos-image?task=${encodeURIComponent(taskIdOf(key))}`, { cache: "no-store" });
        if (res.status === 204) return;
        if (res.status !== 200) return void failed++;
        // A saved version keeps a copy here: ClickUp's image links carry a one-use token that
        // expires, so a saved link showed nothing when the version was opened (2026-11-24).
        const small = await shrinkImage(await res.blob());
        fromClickUp++;
        images.set(key, freeze ? `photo:${(await kudosPost({ photo: small })).id}` : small);
      } catch {
        failed++;
      }
    },
    say,
  );
  const mineKeys = keys.filter((k) => mine[k]);
  return { images, failed, fromClickUp, mine: mineKeys.length, mineKeys };
}

/** The wins starred on the kudos page this week (s: 1), so they open on top (Alex, 2026-11-24). */
async function markStars(week) {
  const stars = await fetch(`${FN}/kudos?week=${week.id}`).then((r) => r.json()).then((r) => r.stars ?? {}).catch(() => ({}));
  for (const r of week.rocks) for (const x of r.w) if (stars[x.k]) x.s = 1;
}

/** Open the page in the tab opened on the click, and download it. */
function openAndDownload(html, fileName, tab) {
  const url = URL.createObjectURL(new Blob([html], { type: "text/html" }));
  if (tab) tab.location.href = url;
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

document.addEventListener("click", async (event) => {
  const kind = event.target.dataset?.winsKudos;
  const v = winsViews[kind];
  if (!v?.wins) return;
  const note = document.querySelector(`[data-wins-note="${kind}"]`);
  const week = kudosWeek(v.wins, v.excluded);
  if (!week.rocks.length) {
    note.textContent = "Every win is unticked, so there is nothing to put on the page.";
    return;
  }
  const tab = window.open("", "_blank"); // now, while the click still counts, or the browser blocks it
  note.textContent = "Making the kudos page…";
  try {
    const [template, monster] = await kudosAssets();
    const got = await kudosImages(week, { say: (n, of) => (note.textContent = `Gathering images (${n} of ${of})…`) });
    const withImage = addImages(week, got.images);
    await markStars(week);
    // The tab can add and remove photos on this week's wins, saved here (Alex, 2026-11-21).
    const app = { api: new URL(`${FN}/kudos`, location.href).href, imageApi: new URL(`${FN}/kudos-image`, location.href).href, origin: location.origin, week: week.id, mine: got.mineKeys };
    openAndDownload(kudosPage(template, week, monster, app), kudosFileName(week), tab);
    const n = week.rocks.reduce((sum, r) => sum + r.w.length, 0);
    note.textContent = `Kudos page for ${week.label}: ${plural(n, "win", "wins")} across ${plural(week.rocks.length, "rock", "rocks")}, ${withImage} with an image (${got.mine} your photos, ${got.fromClickUp} from ClickUp)${got.failed ? `; ${got.failed} could not be read` : ""}. Downloaded ${kudosFileName(week)}${tab ? " and opened it in a new tab" : ""}. Save version keeps it in Kudos › Kudos pages.`;
  } catch (err) {
    if (tab) tab.close();
    note.textContent = `The kudos page could not be made: ${err.message}`;
  }
});

// The wins report: opens in a tab that starts Save as PDF (src: public/kudos-report.js).
document.addEventListener("click", async (event) => {
  const kind = event.target.dataset?.winsReport;
  const v = winsViews[kind];
  if (!v?.wins) return;
  const note = document.querySelector(`[data-wins-note="${kind}"]`);
  const week = kudosWeek(v.wins, v.excluded);
  if (!week.rocks.length) {
    note.textContent = "Every win is unticked, so there is nothing to report.";
    return;
  }
  const tab = window.open("", "_blank"); // now, while the click still counts
  note.textContent = "Making the report…";
  try {
    const got = await kudosImages(week, { say: (n, of) => (note.textContent = `Gathering images (${n} of ${of})…`) });
    const html = reportHtml(v.wins, { excluded: v.excluded, images: got.images, handleFor, title: v.title, weekLabel: week.label, pulledAt: state.report?.generatedAt });
    if (!tab) throw new Error("the browser blocked the new tab; allow pop-ups for this site and try again");
    const url = URL.createObjectURL(new Blob([html], { type: "text/html" }));
    tab.location.href = url;
    setTimeout(() => URL.revokeObjectURL(url), 120_000);
    note.textContent = `Report for ${week.label} opened${got.failed ? ` (${got.failed} image(s) could not be read)` : ""}. In the print window, choose Save as PDF.`;
  } catch (err) {
    if (tab) tab.close();
    note.textContent = `The report could not be made: ${err.message}`;
  }
});

document.addEventListener("click", async (event) => {
  const kind = event.target.dataset?.winsSave;
  const v = winsViews[kind];
  if (!v?.wins) return;
  const note = document.querySelector(`[data-wins-note="${kind}"]`);
  const week = kudosWeek(v.wins, v.excluded);
  if (!week.rocks.length) {
    note.textContent = "Every win is unticked, so there is nothing to save.";
    return;
  }
  const already = (kudosRepo.versions ?? []).filter((x) => x.weekId === week.id).length;
  const name = prompt("Name this version", `${week.label}${already ? ` v${already + 1}` : ""}`);
  if (name == null) return;
  event.target.disabled = true;
  try {
    const got = await kudosImages(week, { freeze: true, say: (n, of) => (note.textContent = `Noting each image (${n} of ${of})…`) });
    for (const r of week.rocks) for (const x of r.w) if (got.images.has(x.k)) x.i = got.images.get(x.k);
    await markStars(week);
    const out = await kudosPost({ save: { name, kind, week } });
    kudosRepo.versions = out.versions;
    renderKudosRepo();
    note.textContent = `Saved "${out.version.name}" in Kudos › Kudos pages: ${plural(out.version.wins, "win", "wins")}, ${out.version.photos} with an image.`;
  } catch (err) {
    note.textContent = `Not saved: ${err.message}`;
  }
  event.target.disabled = false;
});

/* --------------------------- Kudos › Kudos pages ---------------------------
   The saved versions, by week, newest first: open, download, rename, take off the list. */
const kudosRepo = { versions: null, error: null };

async function loadKudosRepo() {
  const res = await fetch(`${FN}/kudos?versions=1`).then((r) => r.json()).catch(() => null);
  kudosRepo.versions = res?.versions ?? [];
  kudosRepo.error = res ? null : "Could not read the saved pages.";
  renderKudosRepo();
}

function renderKudosRepo() {
  const root = $("kudospages");
  if (!root) return;
  if (!kudosRepo.versions) {
    root.innerHTML = `<p class="sub">Loading…</p>`;
    return;
  }
  const byWeek = new Map();
  for (const x of kudosRepo.versions) {
    if (!byWeek.has(x.weekId)) byWeek.set(x.weekId, { label: x.weekLabel, items: [] });
    byWeek.get(x.weekId).items.push(x);
  }
  const weeks = [...byWeek.entries()].sort((a, b) => b[0].localeCompare(a[0]));
  root.innerHTML = `${kudosRepo.error ? `<div class="missing">${esc(kudosRepo.error)}</div>` : ""}
    ${
      weeks.length
        ? weeks
            .map(
              ([, g]) => `<article class="ds-speech dw ds-card tp-card">
          <p class="ds-card-head">${esc(g.label)} <span class="meta">${esc(plural(g.items.length, "version", "versions"))}</span></p>
          <ol class="tp-list">${g.items
            .map(
              (x) => `<li class="tp-row kp-row">
              <span class="dw-rank">📄</span>
              <div class="tp-body"><div class="tp-title">${esc(x.name)}</div>
                <div class="tp-meta">saved ${esc(new Date(x.savedAt).toLocaleString(undefined, { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }))} · from ${esc(x.kind === "thisweek" ? "This week's wins" : "Last week's wins")} · ${esc(plural(x.wins, "win", "wins"))} · ${esc(plural(x.photos, "image", "images"))}</div>
                <div class="sl-mini"><button type="button" class="link-btn" data-kv-open="${esc(x.id)}">Open</button><button type="button" class="link-btn" data-kv-download="${esc(x.id)}">Download</button><button type="button" class="link-btn" data-kv-rename="${esc(x.id)}">Rename</button><button type="button" class="link-btn" data-kv-remove="${esc(x.id)}">Remove</button><span class="meta" data-kv-note="${esc(x.id)}"></span></div>
              </div><span></span>
            </li>`,
            )
            .join("")}</ol>
        </article>`,
            )
            .join("")
        : `<p class="meta">Nothing saved yet. On This week's wins or Last week's wins, press Save version.</p>`
    }`;
}

document.addEventListener("click", async (event) => {
  const b = event.target.closest("[data-kv-open], [data-kv-download], [data-kv-rename], [data-kv-remove]");
  if (!b) return;
  const id = b.dataset.kvOpen ?? b.dataset.kvDownload ?? b.dataset.kvRename ?? b.dataset.kvRemove;
  const note = document.querySelector(`[data-kv-note="${id}"]`);
  const meta = (kudosRepo.versions ?? []).find((x) => x.id === id);
  try {
    if (b.dataset.kvRename) {
      const name = prompt("New name", meta?.name ?? "");
      if (!name) return;
      kudosRepo.versions = (await kudosPost({ rename: { id, name } })).versions;
      return renderKudosRepo();
    }
    if (b.dataset.kvRemove) {
      if (!confirm(`Take "${meta?.name}" off Kudos pages?`)) return;
      kudosRepo.versions = (await kudosPost({ remove: id })).versions;
      return renderKudosRepo();
    }
    const tab = b.dataset.kvOpen ? window.open("", "_blank") : null;
    note.textContent = "Building the page…";
    const v = await fetch(`${FN}/kudos?version=${encodeURIComponent(id)}`).then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))));
    const [template, monster] = await kudosAssets();
    const week = v.week;
    const images = new Map();
    // Each image: a photo kept here, or a link to the ClickUp attachment, fetched through the
    // server (the token stays there) and put inside the page so it opens anywhere.
    const refs = week.rocks.flatMap((r) => r.w.filter((x) => /^(photo:|https:\/\/)/.test(x.i ?? "")));
    let missing = 0;
    await fourAtATime(refs, async (x) => {
      const at = x.i.startsWith("photo:") ? `${FN}/kudos?photo=${encodeURIComponent(x.i.slice(6))}` : `${FN}/kudos-image?url=${encodeURIComponent(x.i)}`;
      let r = await fetch(at).catch(() => null);
      // Versions saved before 2026-11-24 kept ClickUp links, which stop working after one use:
      // fall back to the newest image on the win's ticket.
      if (r?.status !== 200 && !x.i.startsWith("photo:")) r = await fetch(`${FN}/kudos-image?task=${encodeURIComponent(taskIdOf(x.k))}`).catch(() => null);
      if (r?.status === 200) images.set(x.k, await shrinkImage(await r.blob()));
      else missing++;
    });
    for (const r of week.rocks) for (const x of r.w) delete x.i;
    addImages(week, images);
    const html = kudosPage(template, week, monster);
    if (b.dataset.kvOpen) {
      const url = URL.createObjectURL(new Blob([html], { type: "text/html" }));
      if (tab) tab.location.href = url;
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } else openAndDownload(html, kudosFileName(week, v.name), null);
    note.textContent = missing ? `${plural(missing, "image", "images")} could not be read.` : "";
  } catch (err) {
    if (note) note.textContent = `Could not: ${err.message}`;
  }
});

/** Where the changelog was read from, or why it was not. */
function changelogNote(changelog) {
  if (!changelog) return "";
  if (changelog.error) return `<p class="meta">Changes to production: not read. ${esc(changelog.error)}</p>`;
  const link = changelog.sheet?.url ? `<a href="${esc(changelog.sheet.url)}" target="_blank" rel="noreferrer">${esc(changelog.sheet.tab ?? "changelog")}</a>` : "the changelog sheet";
  return `<p class="meta">Changes to production from ${link}, read ${esc(new Date(changelog.takenAt).toLocaleString())}${changelog.latest ? `; latest row ${esc(changelog.latest)}` : ""}.</p>`;
}

/* -------------------------- day over day: windows --------------------------
   The 8 AM readout always compares against the previous working day's 8 AM snapshot.
   Here the same view can also be asked about the last 24 hours, or today since
   midnight. Each answer names the snapshot it actually compared against. */

const DOD_WINDOWS = {
  readout: { label: "Since 8 AM readout" },
  "24h": { label: "Last 24 hours" },
  today: { label: "Today" },
};
let dodWindow = (() => {
  try {
    const saved = localStorage.getItem("mos.dodWindow");
    return DOD_WINDOWS[saved] ? saved : "readout";
  } catch {
    return "readout";
  }
})();

function fmtWhen(iso) {
  const d = new Date(iso);
  const day = d.toDateString() === new Date().toDateString() ? "today" : d.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
  return `${day} ${d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}`;
}

async function loadDodWindow(window) {
  const basis = $("dod-basis");
  if (!basis) return;
  const res = await fetch(`${FN}/compare?window=${encodeURIComponent(window)}`).catch(() => null);
  const body = res ? await res.json().catch(() => ({})) : {};
  if (window !== dodWindow || !$("dod")) return; // the toggle moved on while this loaded
  if (!res?.ok) {
    basis.textContent = body.error ?? "Could not load that comparison.";
    return;
  }
  const gap = body.gapMinutes;
  basis.innerHTML = `Snapshot from ${esc(fmtWhen(body.current.takenAt))} against ${esc(fmtWhen(body.baseline.takenAt))}${
    window === "readout" ? " (the readout baseline)" : ""
  }.${
    !body.coversWindow
      ? ` <strong>Covers less than the window:</strong> the oldest snapshot stored is from ${esc(fmtWhen(body.baseline.takenAt))}.`
      : gap != null && gap > 90
        ? ` The nearest snapshot was ${esc(Math.round(gap / 60))}h before the window's start, so this covers a little more than it says.`
        : ""
  }`;
  $("dod").innerHTML = renderDayOverDay(body.delta);
  $("dod-rocks").innerHTML = renderRockChanges(body.rockChanges ?? []);
}

const ROCK_FIELD_LABEL = {
  title: "renamed", status: "status", state: "queue", owner: "owner", kpi: "KPI", startDate: "start", checkInDate: "check-in",
  shippedAt: "shipped", clickupOptionId: "Rock Reference link", clickupBigSwingOptionId: "Big Swing link",
  intelligemsExperienceId: "experiment", standupRockId: "standup link", websiteUrl: "website", notes: "notes",
};

/** What changed on the rocks in the window, from the audit trail. */
function renderRockChanges(entries) {
  const changes = entries.flatMap((e) => e.changes.map((c) => ({ ...c, at: e.at, actor: e.actor })));
  const head = `<h3>Rocks in this window</h3>`;
  if (!changes.length) return `${head}<p class="sub">No rock changes in this window.</p>`;
  const people = new Map((state.rocks?.people ?? []).map((p) => [p.id, p.name]));
  const statusLabels = { on_track: "On Track", at_risk: "At Risk", done: "Done", ...(state.rocks?.statusLabels ?? {}) };
  const show = (field, v) =>
    v == null || v === "" ? "none" : field === "owner" ? people.get(v) ?? v : field === "status" ? statusLabels[v] ?? v : v;
  const row = (c) => {
    const move = c.change === "created" ? "new" : c.change === "removed" ? "gone" : c.diff?.status ? (c.diff.status.to === "at_risk" ? "back" : "forward") : "talk";
    const label = { created: "+ Added", removed: "✕ Removed", updated: "• Changed" }[c.change];
    const diffs = Object.entries(c.diff ?? {}).map(([f, d]) =>
      f === "notes"
        ? `<div class="dod-note">notes edited</div>`
        : `<div class="dod-note">${esc(ROCK_FIELD_LABEL[f] ?? f)}: <span class="dod-person">${esc(show(f, d.from))}</span> → <span class="dod-person">${esc(show(f, d.to))}</span></div>`,
    ).join("");
    return `<li class="dod-row ${move}"><span class="dod-badge ${move}">${label}</span>
      <div class="dod-main"><div class="dod-name">${esc(c.title ?? c.id)}</div>${diffs}
      <div class="dod-note">${esc(fmtWhen(c.at))} · ${esc(c.actor)}</div></div></li>`;
  };
  return `${head}<ul class="dod-list">${changes.map(row).join("")}</ul>`;
}

document.addEventListener("click", (event) => {
  // Only the day over day windows. The same button style is used for other toggles
  // (sprint grouping, the update mode), and those must not change the window.
  const button = event.target.closest(".dod-window[data-window]");
  if (!button) return;
  dodWindow = button.dataset.window;
  try { localStorage.setItem("mos.dodWindow", dodWindow); } catch { /* per-viewer nicety only */ }
  document.querySelectorAll(".dod-window[data-window]").forEach((b) => {
    b.classList.toggle("on", b === button);
    b.setAttribute("aria-pressed", String(b === button));
  });
  loadDodWindow(dodWindow);
});

/* ------------------------------ day over day ------------------------------
   One row per ticket, not one line per change: a ticket that shipped, was reassigned
   and got three comments is one story, and reading it as five scattered bullets is
   how the story gets lost. Rows are ordered by what needs a look first. */

const MOVE = {
  back: { label: "Moved back", icon: "↩", rank: 0 },
  shipped: { label: "Shipped", icon: "✓", rank: 1 },
  forward: { label: "Moved forward", icon: "→", rank: 2 },
  new: { label: "New", icon: "+", rank: 3 },
  gone: { label: "Gone", icon: "✕", rank: 4 },
  talk: { label: "Activity", icon: "•", rank: 5 },
};

function renderDayOverDay(delta) {
  const ch = delta.changes;
  const order = delta.statusOrder ?? [];
  const norm = (s) => String(s ?? "").trim().toLowerCase();
  const rankOf = (s) => order.findIndex((o) => o.name === norm(s));
  const bucketOf = (s) => order.find((o) => o.name === norm(s))?.bucket ?? null;

  // The stepper shows only the statuses this board actually uses, in workflow order.
  const used = new Set([...(delta.tasks ?? []).map((t) => norm(t.status)), ...ch.statusChanges.flatMap((t) => [norm(t.from), norm(t.to)])]);
  const stages = order.filter((o) => used.has(o.name)).filter((o, i, all) => all.findIndex((x) => x.name === o.name) === i);

  const byId = new Map();
  const row = (t) => {
    const key = String(t.id ?? t.name);
    if (!byId.has(key)) byId.set(key, { id: key, name: t.name, url: t.url, move: null, from: null, to: null, notes: [], comments: [] });
    return byId.get(key);
  };

  for (const t of ch.statusChanges) {
    const r = row(t);
    r.from = t.from;
    r.to = t.to;
    const [a, b] = [rankOf(t.from), rankOf(t.to)];
    r.move =
      bucketOf(t.to) === "done" && bucketOf(t.from) !== "done" ? "shipped"
      : norm(t.to) === "blocked" || (a >= 0 && b >= 0 && b < a) ? "back"
      : "forward";
  }
  for (const t of ch.newTasks) Object.assign(row(t), { move: "new", to: t.status });
  for (const t of ch.disappeared) Object.assign(row(t), { move: "gone", from: t.status });
  for (const [list, what] of [[ch.assigneeChanges, "assignee"], [ch.ownerChanges ?? [], "owner"], [ch.priorityChanges, "priority"]]) {
    for (const t of list) row(t).notes.push({ what, from: t.from, to: t.to });
  }
  for (const t of ch.newComments) row(t).comments.push({ added: t.added, user: t.latest?.user, text: t.latest?.text });

  const rows = [...byId.values()].map((r) => ({ ...r, move: r.move ?? "talk" }));
  if (!rows.length) return '<p class="sub">No changes since the baseline.</p>';
  rows.sort((x, y) => MOVE[x.move].rank - MOVE[y.move].rank || String(x.name).localeCompare(String(y.name)));

  const count = (m) => rows.filter((r) => r.move === m).length;
  const commented = rows.filter((r) => r.comments.length).length;
  const tiles = [
    ["shipped", count("shipped")], ["forward", count("forward")], ["back", count("back")], ["new", count("new")],
  ].map(([m, n]) => `<div class="dod-tile ${m}${n ? "" : " zero"}"><span class="dod-n">${n}</span><span class="dod-l">${MOVE[m].icon} ${MOVE[m].label}</span></div>`).join("")
    + `<div class="dod-tile talk${commented ? "" : " zero"}"><span class="dod-n">${commented}</span><span class="dod-l">💬 Discussed</span></div>`;

  // A dot per stage: where it was (hollow), where it is now (filled), the run between lit.
  const stepper = (r) => {
    if (r.from == null && r.to == null) return "";
    const [a, b] = [stages.findIndex((s) => s.name === norm(r.from)), stages.findIndex((s) => s.name === norm(r.to))];
    if ((r.from != null && a < 0) || (r.to != null && b < 0) || !stages.length) {
      return `<span class="dod-text">${esc(r.from ?? "")}${r.from != null && r.to != null ? " → " : ""}${esc(r.to ?? "")}</span>`;
    }
    const lo = Math.min(a < 0 ? b : a, b < 0 ? a : b);
    const hi = Math.max(a, b);
    const dots = stages.map((s, i) => {
      const cls = [i === b ? "now" : "", i === a ? "was" : "", i > lo && i < hi ? "pass" : "", i > lo && i <= hi && a >= 0 && b >= 0 ? "lit" : ""].filter(Boolean).join(" ");
      return `<span class="dod-stage ${cls}" title="${esc(s.name)}"><span class="dod-dot"></span></span>`;
    }).join("");
    return `<span class="dod-stepper ${r.move}" role="img" aria-label="${esc(`${r.from ?? "new"} to ${r.to ?? "removed"}`)}">${dots}</span>
      <span class="dod-text">${r.from != null ? `<s>${esc(r.from)}</s> → ` : ""}<strong>${esc(r.to ?? "removed")}</strong></span>`;
  };

  const people = (v) => esc(v ?? "none");
  const item = (r) => `
    <li class="dod-row ${r.move}">
      <span class="dod-badge ${r.move}">${MOVE[r.move].icon} ${MOVE[r.move].label}</span>
      <div class="dod-main">
        <div class="dod-name">${r.url ? `<a href="${esc(r.url)}" target="_blank" rel="noreferrer">${esc(r.name)}</a>` : esc(r.name)}</div>
        <div class="dod-move">${stepper(r)}</div>
        ${r.notes.map((n) => `<div class="dod-note">${esc(n.what)}: <span class="dod-person">${people(n.from)}</span> → <span class="dod-person">${people(n.to)}</span></div>`).join("")}
        ${r.comments.map((c) => `<blockquote class="dod-comment"><span class="meta">💬 +${esc(c.added)}${c.user ? ` · ${esc(c.user)}` : ""}</span>${c.text ? `<span class="dod-quote">${esc(c.text)}</span>` : ""}</blockquote>`).join("")}
      </div>
    </li>`;

  return `
    <div class="dod-tiles">${tiles}</div>
    ${stages.length ? `<p class="meta dod-legend">Pipeline: ${stages.map((s) => esc(s.name)).join(" → ")}. Hollow dot is where a ticket was yesterday, filled is where it is now.</p>` : ""}
    <ul class="dod-list">${rows.map(item).join("")}</ul>`;
}

/* Tests live in the Ecom Roadmap's AB Testing view (Resources). The test notes are still
   read here, because a flag about a test names its owner from them. */
const AB_TESTING = "https://ecom-fd-roadmap.netlify.app/?view=tests";

async function loadTestNotes() {
  const res = await fetch(`${FN}/test-notes`).then((r) => r.json()).catch(() => null);
  if (res) state.testNotes = res;
}


/* -------------------------------- actions -------------------------------- */

document.addEventListener("click", async (event) => {
  const button = event.target.closest("button.advise");
  if (!button) return;

  const card = button.closest(".flag");
  const target = card.querySelector(".advice");
  button.disabled = true;
  const original = button.textContent;
  button.textContent = "Thinking…";
  target.classList.remove("hidden");
  target.textContent = "Asking the strategic advisor. This is the one place the system spends tokens.";

  try {
    const response = await fetch(`${FN}/advisor`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ flagId: button.dataset.flag }),
    });
    const body = await response.json();
    target.textContent = response.ok ? body.text : `Could not get a recommendation. ${body.error ?? body.reason ?? ""}`;
  } catch (err) {
    target.textContent = `Could not get a recommendation. ${err.message}`;
  } finally {
    button.disabled = false;
    button.textContent = original;
  }
});

$("refresh").addEventListener("click", async () => {
  const button = $("refresh");
  button.disabled = true;
  button.textContent = "Re-pulling…";
  const before = state.report?.runId ?? null;

  try {
    const response = await fetch(`${FN}/refresh`, { method: "POST" });
    const body = await response.json();
    if (!body.started) {
      button.textContent = "Refresh now";
      button.disabled = false;
      $("banners").innerHTML = `<div class="note">${esc(body.reason ?? "Refresh did not start.")}</div>`;
      return;
    }

    // The background function returned 202. Poll storage for the new report rather than
    // waiting on the function.
    for (let attempt = 0; attempt < 40; attempt += 1) {
      await new Promise((r) => setTimeout(r, 1500));
      const check = await fetch(`${FN}/report`).then((r) => r.json()).catch(() => null);
      if (check && !check.empty && check.report.runId !== before) {
        state.report = withoutTestActions(check.report);
        state.openItems = check.openItems ?? state.openItems;
        render();
        break;
      }
    }
  } finally {
    button.disabled = false;
    button.textContent = "Refresh now";
  }
});


/* ------------------------------ test readout ------------------------------
   Proving the 8 AM Slack send works, on demand. The parts that break are the parts a
   dry run cannot reach: channel membership, a scope lost to a reinstall, blocks Slack
   will not accept. Those only fail against the real API.

   It posts to a channel other people read, so it arms first and sends on the second
   click. The arming lapses on its own, because a button left armed is a button that
   posts by accident. */

const TEST_READOUT_LABEL = "Send a test readout";
let armTimer = null;

function disarmTestReadout() {
  const button = $("test-readout");
  if (!button) return;
  clearTimeout(armTimer);
  armTimer = null;
  button.dataset.armed = "";
  button.classList.remove("armed");
  button.textContent = TEST_READOUT_LABEL;
}

$("test-readout")?.addEventListener("click", async () => {
  const button = $("test-readout");
  const note = $("test-readout-note");

  if (button.dataset.armed !== "1") {
    button.dataset.armed = "1";
    button.classList.add("armed");
    button.textContent = "Click again to post to Slack";
    note.textContent = "This posts a real message to the readout channel. It is labelled as a test. Click away to cancel.";
    // Arming lapses by itself rather than waiting to be clicked days later.
    armTimer = setTimeout(disarmTestReadout, 8000);
    return;
  }

  clearTimeout(armTimer);
  armTimer = null;
  button.classList.remove("armed");
  button.dataset.armed = "";
  button.disabled = true;
  button.textContent = "Posting…";

  try {
    const response = await fetch(`${FN}/test-readout`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ confirm: "send-test-readout" }),
    });
    const body = await response.json().catch(() => ({}));

    if (!body.started) {
      button.textContent = TEST_READOUT_LABEL;
      note.textContent = body.reason ?? "The test readout did not start.";
      return;
    }

    // The send rides the same background run as a refresh, so the dashboard picks up the
    // new report the same way and the readout on screen is the one that was posted.
    note.textContent = "Pulling live data and posting. This takes about as long as a refresh.";
    const before = state.report?.runId ?? null;
    for (let attempt = 0; attempt < 40; attempt += 1) {
      await new Promise((r) => setTimeout(r, 1500));
      const check = await fetch(`${FN}/report`).then((r) => r.json()).catch(() => null);
      if (check && !check.empty && check.report.runId !== before) {
        state.report = withoutTestActions(check.report);
        state.openItems = check.openItems ?? state.openItems;
        render();
        note.textContent = "Posted. Check the readout channel in Slack for the message marked TEST.";
        return;
      }
    }
    note.textContent = "Still running. The post may land shortly — check Slack rather than clicking again.";
  } catch (err) {
    note.textContent = `The test readout failed: ${err.message}`;
  } finally {
    button.disabled = false;
    button.textContent = TEST_READOUT_LABEL;
  }
});

// Opening a view, or closing the drawer, cancels an armed send.
for (const nav of document.querySelectorAll(".nav")) nav.addEventListener("click", disarmTestReadout);
$("scrim")?.addEventListener("click", disarmTestReadout);


// Already signed in from a previous visit? The cookie will tell us.
load();


/* ---------------------------------- rocks ----------------------------------
   Layer 1's data, on its own screen. A list you can scan, and one rock at a time in a
   modal, because a dozen rocks each with nine fields is not a table anyone can read. */

async function loadRocks() {
  try {
    const res = await fetch(`${FN}/rocks`);
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error ?? `HTTP ${res.status}`);
    state.rocks = await res.json();
    rocksError(null);
    // Nothing to create, import or file by queue when the rocks are read from Supabase.
    for (const id of ["new-rock-btn", "import-rocks-btn", "rock-state-filter"]) $(id)?.classList.toggle("hidden", fromSupabase());
    $("rocks-sub").textContent = fromSupabase()
      ? "Each rock, the tactics under it, and the sprint and backlog tickets that reach them through ClickUp: a ROCK value with the rock's name, or a TACTIC value with a tactic's name."
      : $("rocks-sub").dataset.storeText;
    renderRocks();
    // The flags' quick fixes and the sprint's rock links are drawn from the rocks, so
    // they wait for them.
    if (state.report) {
      renderAllFlags();
      renderLayer2(state.report);
      renderBacklog();
      renderPeople();
    }
  } catch (err) {
    rocksError(`Could not load the rocks: ${err.message}`);
  }
}

function rocksError(message) {
  const box = $("rocks-error");
  if (!message) return box.classList.add("hidden");
  box.textContent = message;
  box.classList.remove("hidden");
}

const STATUS_TONE = { on_track: "on_track", at_risk: "at_risk", off_track: "off_track", done: "done" };

/* ------------------------- ClickUp names vs the standup -------------------------
   ROCK and TACTIC in ClickUp should carry the standup's rock and tactic names, 1:1.
   Tickets link by those names (src/collectors/clickup-names.js), so this lists what
   lines up and what to rename, as a checklist to work through in ClickUp. */

function namesChecklist(data) {
  const n = data.names;
  if (!n) return "";
  const lines = [];
  for (const r of (data.rocks ?? []).filter((r) => !r.bau)) {
    lines.push(`${r.rockMatch ? "✓" : "✗"} ROCK "${r.title}"${r.rockMatch ? (r.rockMatch.match === "exact" ? "" : ` (close: "${r.rockMatch.label}", rename to match)`) : " – no ROCK value names it"}`);
    for (const t of (r.tactics ?? []).filter((t) => t.status !== "done")) {
      lines.push(`    ${t.tacticMatch ? "✓" : "✗"} TACTIC "${t.title}"${t.tacticMatch ? (t.tacticMatch.match === "exact" ? "" : ` (close: "${t.tacticMatch.label}", rename to match)`) : " – no TACTIC value names it"}`);
    }
  }
  if (n.staleRockOptions.length) lines.push("", "Old ROCK values (name no rock): rename or remove", ...n.staleRockOptions.map((o) => `    ${o.label}`));
  if (n.staleTacticOptions.length) lines.push("", "Old TACTIC values (name no open tactic): rename or remove", ...n.staleTacticOptions.map((o) => `    ${o.label}`));
  return lines.join("\n");
}

let nmOpen = false;
/** The rocks opened on the Rocks page, kept across re-renders until the page reloads. */
const sbOpen = new Set();
document.addEventListener("toggle", (event) => {
  const el = event.target;
  if (!el?.matches?.("[data-sb-rock]")) return;
  el.open ? sbOpen.add(el.dataset.sbRock) : sbOpen.delete(el.dataset.sbRock);
}, true);
document.addEventListener("toggle", (event) => {
  if (event.target?.matches?.("[data-nm-box]")) nmOpen = event.target.open;
}, true);

function renderNames(data) {
  const host = $("rocks-names");
  if (!host) return;
  const n = data.names;
  if (!n) {
    host.innerHTML = "";
    return;
  }
  const rocks = (data.rocks ?? []).filter((r) => !r.bau);
  const tactics = rocks.flatMap((r) => (r.tactics ?? []).filter((t) => t.status !== "done"));
  const rocksOk = rocks.filter((r) => r.rockMatch?.match === "exact").length;
  const tacticsOk = tactics.filter((t) => t.tacticMatch?.match === "exact").length;
  const todo = rocks.length - rocksOk + tactics.length - tacticsOk + n.staleRockOptions.length + n.staleTacticOptions.length;
  const mark = (m) => (m ? (m.match === "exact" ? `<span class="nm-ok">✓</span>` : `<span class="nm-close">≈</span>`) : `<span class="nm-bad">✗</span>`);
  const said = (m, kind) => (m ? (m.match === "exact" ? "" : ` <span class="meta">close: "${esc(m.label)}", rename to match</span>`) : ` <span class="meta">no ${kind} value names it</span>`);
  // Starts collapsed (Alex, 2026-12-03); stays open once opened, until the page reloads.
  host.innerHTML = `<details class="nm-box" data-nm-box${nmOpen ? " open" : ""}>
    <summary><strong>ClickUp ROCK and TACTIC vs the standup</strong> <span class="meta">${rocksOk} of ${rocks.length} rocks and ${tacticsOk} of ${tactics.length} open tactics match exactly${todo ? ` · ${todo} to fix in ClickUp` : ""}</span></summary>
    <p class="sub">Tickets reach a rock through a ROCK value with the rock's name, or a TACTIC value with one of its tactic's names. Rename the values in ClickUp to match these exactly; this updates on the next load.</p>
    <div class="bar"><button type="button" class="ghost sm" id="nm-copy">Copy as a checklist</button><span class="meta" id="nm-note"></span></div>
    <ul class="nm-list">${rocks
      .map(
        (r) => `<li>${mark(r.rockMatch)} <strong>${esc(r.title)}</strong> <span class="meta">ROCK</span>${said(r.rockMatch, "ROCK")}
          <ul>${(r.tactics ?? []).filter((t) => t.status !== "done").map((t) => `<li>${mark(t.tacticMatch)} ${esc(t.title)} <span class="meta">TACTIC</span>${said(t.tacticMatch, "TACTIC")}</li>`).join("")}</ul></li>`,
      )
      .join("")}</ul>
    ${n.staleRockOptions.length ? `<p class="nm-head">Old ROCK values in ClickUp <span class="meta">name no rock: rename or remove</span></p><p class="nm-chips">${n.staleRockOptions.map((o) => `<span class="chip">${esc(o.label)}</span>`).join(" ")}</p>` : ""}
    ${(n.bauTacticOptions ?? []).length ? `<p class="nm-head">Other TACTIC values in ClickUp <span class="meta">not in the standup: business-as-usual buckets, nothing to fix</span></p><p class="nm-chips">${n.bauTacticOptions.map((o) => `<span class="chip">${esc(o.label)}</span>`).join(" ")}</p>` : ""}
    ${n.staleTacticOptions.length ? `<p class="nm-head">Old TACTIC values in ClickUp <span class="meta">name no open tactic: rename or remove</span></p><p class="nm-chips">${n.staleTacticOptions.map((o) => `<span class="chip">${esc(o.label)}</span>`).join(" ")}</p>` : ""}
  </details>`;
}

document.addEventListener("click", async (event) => {
  if (event.target.id !== "nm-copy" || !state.rocks) return;
  try {
    await navigator.clipboard.writeText(namesChecklist(state.rocks));
    $("nm-note").textContent = "Copied.";
  } catch {
    $("nm-note").textContent = "The browser would not copy.";
  }
});

function renderRocks() {
  const data = state.rocks;
  if (!data) return;
  renderNames(data);
  const label = (id) => (data.statusLabels ?? {})[id] ?? id;
  const peopleById = new Map((data.people ?? []).map((p) => [p.id, p.name]));
  const cuById = new Map((data.clickupOptions?.options ?? []).map((o) => [o.id, o.label]));
  const swingById = new Map((data.bigSwingOptions?.options ?? []).map((o) => [o.id, o.label]));

  const q = ($("rock-filter")?.value ?? "").toLowerCase();
  const stateFilter = $("rock-state-filter")?.value ?? "";

  const rocks = (data.rocks ?? []).filter((r) => {
    if (stateFilter && r.state !== stateFilter) return false;
    if (!q) return true;
    return `${r.title} ${peopleById.get(r.owner) ?? ""} ${r.kpi ?? ""}`.toLowerCase().includes(q);
  });

  const gaps = (r) => {
    const out = [];
    if (!r.owner) out.push("no owner");
    if (!r.kpi) out.push("no KPI");
    if (!r.clickupBigSwingOptionId) out.push("no Big Swing");
    return out;
  };

  const card = (r) => `
    <button class="rock-row" data-open="${esc(r.id)}">
      <span class="sig ${esc(STATUS_TONE[r.status] ?? "")}">${esc(label(r.status))}</span>
      <span class="rock-row-main">
        <span class="rock-row-title">${esc(r.title)}</span>
        <span class="meta">
          ${esc(peopleById.get(r.owner) ?? "no owner")}
          · ${esc(r.state)}
          ${r.kpi ? `· KPI ${esc(r.kpi)}` : ""}
          ${r.checkInDate ? `· checked in ${esc(r.checkInDate)}` : "· never checked in"}
          ${r.clickupBigSwingOptionId ? `· swing: ${esc(swingById.get(r.clickupBigSwingOptionId) ?? "linked")}` : ""}
          ${r.readout?.headline ? `· <strong>${esc(r.readout.headline)}</strong>` : ""}
        </span>
        <span class="rock-links" data-stop>
          ${(r.experimentLinks ?? [])
            .map((l, i) => {
              const label = esc(l.label || `experiment ${i + 1}`);
              // Two destinations, because they answer different questions. The in-app
              // link goes to the readout this system has already built — the tree, the
              // segments, the projection — with that test expanded. The outward one
              // goes to Intelligems for everything this system does not hold. An
              // experiment link with no experience id parsed out of it can only do the
              // latter.
              const inApp = l.experienceId
                ? `<a href="${AB_TESTING}" target="_blank" rel="noreferrer" title="Open AB Testing in the Ecom Roadmap">${label} ↗</a>`
                : `<a href="${esc(l.url)}" target="_blank" rel="noreferrer">${label}</a>`;
              const out = l.experienceId
                ? `<a class="link-out" href="${esc(l.url)}" target="_blank" rel="noreferrer" title="Open ${label} in Intelligems">↗</a>`
                : "";
              return inApp + out;
            })
            .join("")}
          ${r.websiteUrl ? `<a href="${esc(r.websiteUrl)}" target="_blank" rel="noreferrer">site</a>` : ""}
          ${(r.reportLinks ?? []).map((l, i) => `<a href="${esc(l.url)}" target="_blank" rel="noreferrer">${esc(l.label || `report ${i + 1}`)}</a>`).join("")}
        </span>
      </span>
      <span class="rock-row-gaps">${gaps(r).map((g) => `<span class="chip warn">${esc(g)}</span>`).join("")}</span>
    </button>`;

  // Planning: what is already on the sprint and what is queued in the backlog under each
  // rock, joined through the Big Swing field, the same link the cross layer uses.
  const sprintOpen = (state.report?.detail?.clickup?.tasks ?? []).filter((t) => t.bucket !== "done");
  const backlogInfo = state.report?.detail?.backlog;
  const backlog = backlogInfo?.available ? backlogInfo.items.filter((t) => t.bucket !== "done") : [];
  const ticketsFor = (r) => {
    const mine = (t) => rockForTask(t)?.id === r.id;
    return { sprint: sprintOpen.filter(mine), backlog: backlog.filter(mine).sort((a, b) => Number(b.ready) - Number(a.ready)) };
  };
  const item = (r) => {
    const t = ticketsFor(r);
    const ready = t.backlog.filter((x) => x.ready).length;
    const planned = r.state === "shipped"
      ? ""
      : `<div class="rk-plan">
          <label class="meta rk-month">Target month <input type="month" data-rock-month="${esc(r.id)}" value="${esc(r.targetMonth ?? "")}"></label>
          <details>
            <summary class="meta">${esc(plural(t.sprint.length, "ticket", "tickets"))} on the sprint · ${esc(plural(t.backlog.length, "in the backlog", "in the backlog"))}${ready ? `, ${esc(ready)} Ready` : ""}${
              r.state === "active" && !t.sprint.length && !t.backlog.length ? ' · <span class="bad">nothing planned</span>' : ""
            }</summary>
            ${t.sprint.length ? `<p class="meta rk-head">On the sprint</p>${t.sprint.map((x) => ticketRow(x)).join("")}` : ""}
            ${t.backlog.length ? `<p class="meta rk-head">In the backlog</p><ul class="plain">${t.backlog.map(backlogLine).join("")}</ul>` : ""}
            ${!t.sprint.length && !t.backlog.length ? `<p class="sub">${r.clickupBigSwingOptionId ? "No open ticket on its Big Swing, in the sprint or the backlog." : "Not linked to a Big Swing, so no ticket can reach it. Set one in the editor."}</p>` : ""}
          </details>
        </div>`;
    return `<div class="rk-item">${card(r)}${planned}</div>`;
  };

  // Months, earliest first. A month already past with a rock still active is overdue.
  const thisMonth = todayKey().slice(0, 7);
  const monthName = (m) => new Date(`${m}-01T12:00:00`).toLocaleDateString(undefined, { month: "long", year: "numeric" });
  const live = rocks.filter((r) => r.state !== "shipped");
  const months = [...new Set(live.map((r) => r.targetMonth).filter(Boolean))].sort();
  const groups = [
    ...months.map((m) => ({ title: monthName(m), late: m < thisMonth, current: m === thisMonth, rocks: live.filter((r) => r.targetMonth === m) })),
    { title: "No month set", rocks: live.filter((r) => !r.targetMonth), unset: true },
  ].filter((g) => g.rocks.length);
  const shipped = rocks.filter((r) => r.state === "shipped");

  const sb = fromSupabase() ? supabaseRocksHtml(rocks, { ticketsFor, peopleById, swingById }) : null;

  $("rocks-list").innerHTML = `
    ${data.clickupOptions?.available === false ? `<div class="note"><strong>ClickUp link unavailable.</strong> ${esc(data.clickupOptions.reason ?? "")}</div>` : ""}
    ${backlogInfo && !backlogInfo.available ? `<div class="note"><strong>Backlog not loaded.</strong> ${esc(backlogInfo.reason ?? "")} Rocks show their sprint tickets only.</div>` : ""}
    ${sb ?? (groups
      .map(
        (g) => `<section class="rk-month-group">
          <div class="sp-group-head"><h3>${esc(g.title)}</h3><span class="meta">${esc(plural(g.rocks.length, "rock", "rocks"))}${g.current ? " · this month" : ""}${
            g.late ? ' · <span class="bad">past its month</span>' : ""
          }${g.unset ? " · set a target month on each to plan it" : ""}</span></div>
          ${g.rocks.map(item).join("")}
        </section>`,
      )
      .join("") || `<p class="sub">${(data.rocks ?? []).length ? "No rocks match that filter." : "No rocks yet. Use New rock to add the first."}</p>`)}
    ${!sb && shipped.length ? `<details class="section"><summary><h2>Shipped</h2><span class="sec-count">${esc(shipped.length)}</span></summary>${shipped.map(item).join("")}</details>` : ""}
    <p class="sub">${rocks.length} of ${(data.rocks ?? []).length} shown · version ${esc(data.version)}${data.updatedAt ? ` · last changed ${new Date(data.updatedAt).toLocaleString()}` : ""}</p>`;
}

const SB_COLOR = { green: ["on_track", "On Track"], amber: ["at_risk", "At Risk"], red: ["off_track", "Off Track"] };
const TACTIC_STATUS = { on_track: ["on_track", "On Track"], at_risk: ["at_risk", "At Risk"], overdue: ["off_track", "Check-in overdue"], done: ["done", "Done"] };

/** Whether the owner and Big Swing pickers are showing on the Rocks tab. Off by default. */
let editingLinks = false;

/**
 * The Supabase rocks, read top down: each rock, the tactics under it, and under each
 * tactic the tickets that reach it through its Big Swing. Read only by default; "Edit
 * links" swaps the owner and Big Swing text on each row for pickers.
 */
function supabaseRocksHtml(rocks, { ticketsFor, peopleById, swingById }) {
  const data = state.rocks;
  const meta = data.supabase ?? {};
  const thisMonth = todayKey().slice(0, 7);
  const people = data.people ?? [];
  const swings = data.bigSwingOptions?.options ?? [];
  const first = (id) => String(peopleById.get(id) ?? "").split(/\s+/)[0] || null;
  const monthName = (m) => new Date(`${m}-01T12:00:00`).toLocaleDateString(undefined, { month: "long" });
  const shortDate = (d) => new Date(`${d}T12:00:00`).toLocaleDateString(undefined, { month: "short", day: "numeric" });

  const picker = (id, field, current, list, blank) =>
    `<select class="sm" data-link-id="${esc(id)}" data-link-field="${esc(field)}" aria-label="${esc(blank)}">
      <option value="">${esc(blank)}</option>
      ${current && !list.some((o) => String(o.id) === String(current)) ? `<option value="${esc(current)}" selected>⚠ no longer in ClickUp</option>` : ""}
      ${list.map((o) => `<option value="${esc(o.id)}"${String(o.id) === String(current ?? "") ? " selected" : ""}>${esc(o.label ?? o.name)}</option>`).join("")}
    </select>`;

  // One ticket, on one line: name, status, who.
  const ticket = (t, where) => {
    const who = accountable(t).map(firstName).join(", ");
    return `<li>${t.url ? `<a href="${esc(t.url)}" target="_blank" rel="noreferrer">${esc(t.name)}</a>` : esc(t.name)}
      <span class="meta">${esc(where === "backlog" ? (t.ready ? "backlog · Ready" : "backlog") : t.status ?? "")}${who ? ` · ${esc(who)}` : ""}</span></li>`;
  };
  // Current sprint first, then the backlog (Alex, 2026-12-03), each under its own head.
  const ticketList = (list) => {
    if (!list.length) return "";
    const bucket = (where, label) => {
      const xs = list.filter((x) => x.where === where);
      return xs.length ? `<p class="meta sb-bucket sb-bucket-${where}">${label} <span class="sb-bucket-n">${esc(xs.length)}</span></p><ul class="plain sb-tickets">${xs.map(({ t }) => ticket(t, where)).join("")}</ul>` : "";
    };
    return `<div class="sb-buckets">${bucket("sprint", "Current sprint")}${bucket("backlog", "Backlog")}</div>`;
  };

  const tacticRow = (t, tickets) => {
    const [tone, label] = TACTIC_STATUS[t.status] ?? ["", t.status ?? ""];
    // Without the live options (ClickUp unreachable) a link is still a link; only with them
    // can it be told to be gone.
    const gone = data.bigSwingOptions?.available ? "a Big Swing no longer in ClickUp" : "linked";
    const swing = t.clickupBigSwingOptionId ? swingById.get(String(t.clickupBigSwingOptionId)) ?? gone : null;
    // Tickets reach a tactic through ECOM TACTIC, an option with the tactic's name.
    const reached = t.clickupTacticOptionId || swing;
    const links = editingLinks
      ? `<span class="sb-edit">${picker(t.id, "owner", t.owner, people, "Owner")}${picker(t.id, "clickupBigSwingOptionId", t.clickupBigSwingOptionId, swings, "ECOM ROCK")}</span>`
      : `<span class="meta">${esc(first(t.owner) ?? "no owner")} · ${
          t.clickupTacticOptionId ? "ECOM TACTIC option ✓" : swing ? `ECOM ROCK: ${esc(swing)}` : '<span class="bad">no ECOM TACTIC option with this name, so no tickets reach it</span>'
        }</span>`;
    return `<li class="sb-tactic">
      <div class="sb-tactic-head">
        <span class="sig ${esc(tone)}">${esc(label)}</span>
        <strong class="sb-tactic-title">${esc(t.title)}</strong>
        <span class="meta sb-count">${esc(reached ? plural(tickets.length, "ticket", "tickets") : "")}${t.checkInDate ? `${reached ? " · " : ""}check-in ${esc(shortDate(t.checkInDate))}` : ""}</span>
      </div>
      <div class="sb-tactic-sub">${links}</div>
      ${ticketList(tickets)}
    </li>`;
  };

  const card = (r) => {
    const [tone, label] = SB_COLOR[r.statusColor] ?? ["", "No status yet"];
    const open = (r.tactics ?? []).filter((t) => t.status !== "done");
    const done = (r.tactics ?? []).filter((t) => t.status === "done");
    const all = ticketsFor(r);
    const tagged = [...all.sprint.map((t) => ({ t, where: "sprint" })), ...all.backlog.map((t) => ({ t, where: "backlog" }))];
    // Each ticket on the first open tactic that holds it; the rest sit on the rock directly.
    const placed = new Map(tagged.map((x) => [x, open.find((tac) => onTacticOf(r, tac, x.t)) ?? null]));
    const forTactic = (tac) => tagged.filter((x) => placed.get(x) === tac);
    const onRock = tagged.filter((x) => !placed.get(x));

    // This month's milestones, as one line: how many are done, and what is blocked.
    const month = (r.milestones ?? []).filter((m) => m.month === thisMonth);
    const late = (r.milestones ?? []).filter((m) => m.month < thisMonth && !m.done);
    const blocked = month.filter((m) => m.blocker && !m.done);
    const msLine = month.length || late.length
      ? `<details class="sb-ms"><summary class="meta">${esc(monthName(thisMonth))} milestones: ${esc(month.filter((m) => m.done).length)} of ${esc(month.length)} done${
          late.length ? ` · <span class="bad">${esc(late.length)} from earlier not done</span>` : ""
        }${blocked.length ? ` · <span class="bad">${esc(blocked.length)} blocked</span>` : ""}</summary>
        <ul class="plain">${[...late, ...month]
          .map((m) => `<li class="${m.done ? "sb-done" : ""}">${m.done ? "✓" : "○"} ${esc(m.deliverable ?? "")}${m.month < thisMonth ? ` <span class="meta">(${esc(monthName(m.month))})</span>` : ""}${m.blocker ? ` <span class="chip warn">blocked: ${esc(m.blocker)}</span>` : ""}</li>`)
          .join("")}</ul></details>`
      : "";

    const ownerText = r.bau ? "business as usual" : first(r.owner) ? `owner ${first(r.owner)}` : '<span class="bad">no owner</span>';
    // Folded to one line to start (Alex, 2026-12-03): status, name, and what is under it.
    const nSprint = tagged.filter((x) => x.where === "sprint").length;
    const nBacklog = tagged.length - nSprint;
    const folded = `${esc(plural(open.length, "tactic", "tactics"))} · ${esc(nSprint)} on the sprint · ${esc(nBacklog)} in the backlog`;
    return `<details class="sb-rock" id="rock-${esc(r.id)}" data-sb-rock="${esc(r.id)}"${sbOpen.has(String(r.id)) ? " open" : ""}>
      <summary class="sb-rock-head">
        <span class="sig ${esc(tone)}">${esc(label)}</span>
        <h3>${esc(r.title)}</h3>
        <span class="meta sb-rock-sum">${folded}</span>
        <button type="button" class="ghost sm" data-open="${esc(r.id)}">Details</button>
      </summary>
      <p class="meta sb-rock-meta">${ownerText}${r.checkInDate ? ` · checked in ${esc(shortDate(r.checkInDate))}` : ""}${
        r.kpi ? ` · <span title="${esc(r.kpi)}">done when: ${esc(r.kpi.length > 90 ? `${r.kpi.slice(0, 90)}…` : r.kpi)}</span>` : ""
      }</p>
      ${r.statusReason || r.actionPlan ? `<p class="meta sb-rock-meta">${r.statusReason ? `Why: ${esc(r.statusReason)}` : ""}${r.statusReason && r.actionPlan ? " · " : ""}${r.actionPlan ? `Plan: ${esc(r.actionPlan)}` : ""}</p>` : ""}
      ${msLine}
      ${open.length ? `<ul class="plain sb-tactics">${open.map((t) => tacticRow(t, forTactic(t))).join("")}</ul>` : '<p class="meta sb-rock-meta">No open tactics under this rock.</p>'}
      ${onRock.length ? `<div class="sb-onrock"><p class="meta">On the rock directly (${esc(onRock.length)})</p>${ticketList(onRock)}</div>` : ""}
      ${done.length ? `<p class="meta sb-rock-meta">Done tactics: ${esc(done.map((x) => x.title).join(", "))}</p>` : ""}
    </details>`;
  };

  const ordered = [...rocks.filter((r) => !r.bau), ...rocks.filter((r) => r.bau)];
  return `
    <div class="sb-bar">
      <span class="meta">${esc(meta.team ?? "")} rocks, ${esc(meta.quarter ?? "")}, from Supabase${meta.takenAt ? ` · read ${esc(new Date(meta.takenAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }))}` : ""}. Edit rocks and tactics in the standup app.${
        state.report?.generatedAt
          ? ` Tickets as of ${esc(new Date(state.report.generatedAt).toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" }))}: changes made in ClickUp since then show after Refresh.`
          : ""
      }</span>
      <button type="button" class="${editingLinks ? "" : "ghost "}sm" data-toggle-links>${editingLinks ? "Done editing" : "Edit links"}</button>
    </div>
    ${editingLinks ? '<p class="meta">Set who owns each tactic and the ClickUp Big Swing its tickets use. Each change saves as you pick it.</p>' : ""}
    ${meta.stale ? `<div class="missing">Supabase could not be read (${esc(meta.stale.reason)}). Showing the copy from ${esc(new Date(meta.stale.takenAt).toLocaleString())}.</div>` : ""}
    ${swingLinksHtml(rocks, swings)}
    ${ordered.map(card).join("") || '<p class="sub">No rocks for this team and quarter in Supabase.</p>'}`;
}

/* ------------------------- Big Swings to link -------------------------
   A ClickUp Big Swing with tickets on it that no rock or tactic claims leaves those
   tickets on nothing. Each is paired with the open tactic, still without a Big Swing,
   whose title shares the most words with it ("1-Step Quiz Buy Box Funnel" and "New
   Problem Based Bundle Buy Box"), one swing per tactic, best pairs first. Nothing is
   linked until Link is pressed. A swing with no likely tactic gets a picker instead. */

const SWING_STOP = new Set(["a", "an", "and", "the", "to", "of", "on", "in", "for", "with", "new", "based", "out", "via"]);
// Numbers alone ("2.0", "90") say little about what a swing is, and paired "Bundles / Upsells 2.0" with any other 2.0.
const swingWords = (s) => new Set(String(s ?? "").toLowerCase().split(/[^a-z0-9]+/).filter((w) => w && !SWING_STOP.has(w) && !/^\d+$/.test(w)));

/** Sprint and backlog tickets per Big Swing option id, open ones only. */
function swingTicketCounts() {
  const counts = new Map();
  const d = state.report?.detail ?? {};
  for (const t of [...(d.clickup?.tasks ?? []), ...(d.backlog?.items ?? [])]) {
    const id = t.bigSwing?.optionId;
    if (!id || t.closed || t.bucket === "done") continue;
    counts.set(String(id), (counts.get(String(id)) ?? 0) + 1);
  }
  return counts;
}

function swingSuggestions(rocks, swings) {
  const counts = swingTicketCounts();
  const loose = swings.filter((o) => counts.get(String(o.id)) && !rocks.some((r) => ownsSwing(r, o.id)));
  const open = rocks.flatMap((r) => (r.tactics ?? []).filter((t) => t.status !== "done" && !t.clickupBigSwingOptionId).map((t) => ({ t, r })));
  const pairs = [];
  for (const o of loose) {
    const sw = swingWords(o.label);
    for (const x of open) {
      const shared = [...swingWords(x.t.title)].filter((w) => sw.has(w)).length;
      if (shared >= 2) pairs.push({ ...x, swing: o, shared });
    }
  }
  pairs.sort((a, b) => b.shared - a.shared);
  const usedSwing = new Set();
  const usedTactic = new Set();
  const suggested = [];
  for (const p of pairs) {
    if (usedSwing.has(p.swing.id) || usedTactic.has(p.t.id)) continue;
    usedSwing.add(p.swing.id);
    usedTactic.add(p.t.id);
    suggested.push(p);
  }
  return { counts, suggested, unplaced: loose.filter((o) => !usedSwing.has(o.id)) };
}

function swingLinksHtml(rocks, swings) {
  if (!swings.length) return "";
  const { counts, suggested, unplaced } = swingSuggestions(rocks, swings);
  if (!suggested.length && !unplaced.length) return "";
  const n = (id) => plural(counts.get(String(id)) ?? 0, "ticket", "tickets");
  const swingName = (id) => swings.find((o) => String(o.id) === String(id))?.label ?? null;
  const targets = rocks.flatMap((r) => [
    ...(r.tactics ?? []).filter((t) => t.status !== "done").map((t) => ({ id: t.id, label: `${r.title} › ${t.title}`, has: t.clickupBigSwingOptionId })),
    { id: r.id, label: `${r.title} (the rock itself)`, has: r.ownBigSwingOptionId },
  ]);
  const place = (o, prompt = "Put it on…") => `<select class="sm" data-place-swing="${esc(o.id)}" aria-label="Put ${esc(o.label)} on">
      <option value="">${esc(prompt)}</option>
      ${targets.map((x) => `<option value="${esc(x.id)}">${esc(x.label)}${x.has ? ` (replaces ${esc(swingName(x.has) ?? "its Big Swing")})` : ""}</option>`).join("")}
    </select>`;
  return `<div class="note sb-link-swings">
    <p><strong>${esc(plural(suggested.length + unplaced.length, "Big Swing has", "Big Swings have"))} tickets but no tactic</strong>, so those tickets reach no rock.${
      suggested.length > 1 ? ` <button type="button" class="sm" data-link-all>Link all ${esc(suggested.length)} suggested</button>` : ""
    }</p>
    <ul class="plain">
      ${suggested
        .map(
          (p) => `<li><strong>${esc(p.swing.label)}</strong> <span class="meta">${esc(n(p.swing.id))}</span> → ${esc(p.t.title)} <span class="meta">under ${esc(p.r.title)}</span>
          <button type="button" class="sm" data-link-swing="${esc(p.swing.id)}" data-link-to="${esc(p.t.id)}">Link</button> ${place(p.swing, "or put it elsewhere…")}</li>`,
        )
        .join("")}
      ${unplaced.map((o) => `<li><strong>${esc(o.label)}</strong> <span class="meta">${esc(n(o.id))} · no tactic with a matching name</span> ${place(o)}</li>`).join("")}
    </ul>
  </div>`;
}

async function linkSwings(list, control) {
  if (control) control.disabled = true;
  try {
    for (const { to, swing } of list) await saveLinks(to, { clickupBigSwingOptionId: swing });
  } catch (err) {
    rocksError(`Not linked: ${err.message}`);
    if (control) control.disabled = false;
  }
}

$("rocks-list").addEventListener("click", (event) => {
  const one = event.target.closest("[data-link-swing]");
  if (one) return linkSwings([{ to: one.dataset.linkTo, swing: one.dataset.linkSwing }], one);
  const all = event.target.closest("[data-link-all]");
  if (!all) return;
  const list = [...document.querySelectorAll("#rocks-list [data-link-swing]")].map((b) => ({ to: b.dataset.linkTo, swing: b.dataset.linkSwing }));
  linkSwings(list, all);
});

$("rocks-list").addEventListener("change", (event) => {
  const select = event.target.closest("[data-place-swing]");
  if (!select?.value) return;
  linkSwings([{ to: select.value, swing: select.dataset.placeSwing }], select);
});

$("rocks-list").addEventListener("click", (event) => {
  if (!event.target.closest("[data-toggle-links]")) return;
  editingLinks = !editingLinks;
  renderRocks();
});

/** An owner or Big Swing picked on a tactic or rock row saves straight away. */
$("rocks-list").addEventListener("change", async (event) => {
  const input = event.target.closest("[data-link-id]");
  if (!input) return;
  input.disabled = true;
  try {
    await saveLinks(input.dataset.linkId, { [input.dataset.linkField]: input.value || null });
  } catch (err) {
    rocksError(`Not saved: ${err.message}`);
    input.disabled = false;
  }
});

/** Sets a rock's target month straight from the Rocks view. */
$("rocks-list").addEventListener("change", async (event) => {
  const input = event.target.closest("[data-rock-month]");
  if (!input) return;
  input.disabled = true;
  try {
    const res = await fetch(`${FN}/rocks`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ rock: { id: input.dataset.rockMonth, targetMonth: input.value || null }, version: state.rocks?.version }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      if (res.status === 409) await loadRocks();
      throw new Error(body.error ?? `HTTP ${res.status}`);
    }
    state.rocks = { ...state.rocks, version: body.version, rocks: body.rocks };
    renderRocks();
  } catch (err) {
    rocksError(`Target month not saved: ${err.message}`);
    input.disabled = false;
  }
});

/* -------------------------------- my stand-up --------------------------------
   Alex's own Yesterday / Today / Blockers. Drafted by /mystandup (one Claude call) from
   facts gathered by code; each line lists the facts it came from, so it can be checked
   before it is pasted. The text box is Alex's to edit; Copy takes what is in it. */

const mine = { latest: null, status: null, loaded: false, polling: null, error: null, edited: null };
const FACT_KIND = { plan: "Your last stand-up", done: "ClickUp: done by you", todo: "ClickUp: yours to do", clickup: "ClickUp", slack: "Slack", note: "Your notes", waiting: "Waiting on", reply: "Replies owed", week: "Quarter plan", focus: "Today's rock moves" };

async function loadMine() {
  const res = await fetch(`${FN}/mystandup`).then((r) => r.json()).catch(() => null);
  mine.loaded = true;
  if (res) {
    mine.latest = res.latest;
    mine.status = res.status;
  }
  renderMine();
  if (mine.status?.running) pollMine();
}

function pollMine() {
  if (mine.polling) return;
  mine.polling = setInterval(async () => {
    const res = await fetch(`${FN}/mystandup`).then((r) => r.json()).catch(() => null);
    if (!res) return;
    const changed = res.latest?.generatedAt !== mine.latest?.generatedAt;
    mine.latest = res.latest;
    mine.status = res.status;
    if (changed) mine.edited = null;
    if (!res.status?.running) {
      clearInterval(mine.polling);
      mine.polling = null;
    }
    renderMine();
  }, 3000);
}

function renderMine() {
  const host = $("mystandup");
  const d = mine.latest;
  const running = mine.status?.running;
  const failed = mine.status?.state === "failed" && !running ? mine.status.error : null;
  const today = state.today ?? todayKey();
  const stale = d && d.dateKey !== today;
  const byId = new Map((d?.facts ?? []).map((f) => [f.id, f]));
  const factLi = (f) => `<li><span class="meta">${esc(FACT_KIND[f.kind] ?? f.kind)}</span> ${f.url ? `<a href="${esc(f.url)}" target="_blank" rel="noreferrer">${esc(f.text)} ↗</a>` : esc(f.text)}</li>`;
  const line = (k, label) => {
    const l = d[k];
    const cited = l.sources.map((id) => byId.get(id)).filter(Boolean);
    const unsupported = (d.unsupported ?? []).includes(k);
    return `<details class="ms-why"><summary><strong>${esc(label)}</strong> <span class="meta">${unsupported ? '<span class="bad">nothing cited; check this line before posting</span>' : `from ${esc(plural(cited.length, "fact", "facts"))}`}</span></summary>
      <ul class="plain">${cited.map(factLi).join("") || '<li class="meta">No source.</li>'}</ul></details>`;
  };
  const unused = d ? d.facts.filter((f) => !["yesterday", "today", "blockers"].some((k) => d[k].sources.includes(f.id))) : [];
  const read = d?.read ?? {};

  host.innerHTML = `
    <div class="ms-bar">
      <button type="button" data-mine="write"${running ? " disabled" : ""}>${running ? "Writing…" : d ? "Write a new one" : "Write it"}</button>
      ${d ? `<span class="meta">${d.trigger === "morning" ? "Written after the 8 AM readout" : "Written"} ${esc(new Date(d.generatedAt).toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" }))}${stale ? ' · <span class="bad">this is from an earlier day</span>' : ""}</span>` : ""}
    </div>
    ${failed ? `<div class="missing">Not written: ${esc(failed)}</div>` : ""}
    ${mine.error ? `<div class="missing">${esc(mine.error)}</div>` : ""}
    ${(d?.notes ?? []).map((n) => `<div class="note">${esc(n)}</div>`).join("")}
    ${d
      ? `<div class="ms-draft">
          <textarea id="ms-text" rows="4" spellcheck="true">${esc(mine.edited ?? d.text)}</textarea>
          <div class="ms-acts"><button type="button" class="sm" data-mine="copy">Copy</button>${mine.edited != null ? '<button type="button" class="ghost sm" data-mine="reset">Back to the draft</button>' : ""}<span class="meta" id="ms-copied"></span></div>
        </div>
        ${d.posted ? `<p class="meta">You already posted today: ${esc(`Yesterday: ${d.posted.yesterday ?? ""} · Today: ${d.posted.today ?? ""} · Blockers: ${d.posted.blockers ?? ""}`)}</p>` : ""}
        <h3>Where each line came from</h3>
        ${line("yesterday", "Yesterday")}${line("today", "Today")}${line("blockers", "Blockers")}
        ${unused.length ? `<details class="ms-why"><summary class="meta">${esc(plural(unused.length, "other fact was", "other facts were"))} read and not used</summary><ul class="plain">${unused.map(factLi).join("")}</ul></details>` : ""}
        <p class="meta">Read: ClickUp from the ${esc(read.readoutDate ?? "latest")} readout · Slack ${read.slack === "no token" ? "not connected" : `${esc(read.slack)} of your messages`} · ${esc(plural(read.notes ?? 0, "note", "notes"))} · ${esc(read.waiting ?? 0)} waiting on someone · your stand-ups ${read.standups ? "read" : "not read"}</p>`
      : running
        ? '<p class="sub">Reading your ClickUp, Slack and notes, then drafting. About half a minute.</p>'
        : '<p class="sub">No draft yet. One is written after each 8 AM readout, or press Write it.</p>'}`;
}

$("mystandup").addEventListener("input", (event) => {
  if (event.target.id === "ms-text") mine.edited = event.target.value;
});

$("mystandup").addEventListener("click", async (event) => {
  const b = event.target.closest("[data-mine]");
  if (!b) return;
  const act = b.dataset.mine;
  if (act === "copy") {
    try {
      await navigator.clipboard.writeText($("ms-text").value);
      $("ms-copied").textContent = "Copied. Paste it in #ecomm-team.";
    } catch {
      $("ms-copied").textContent = "The browser would not copy. Select the text and copy it by hand.";
    }
    return;
  }
  if (act === "reset") {
    mine.edited = null;
    return renderMine();
  }
  if (act === "write") {
    if (mine.edited != null && !confirm("Write a new one? Your edits to this one will be replaced.")) return;
    mine.error = null;
    b.disabled = true;
    const res = await fetch(`${FN}/mystandup`, { method: "POST" });
    const body = await res.json().catch(() => ({}));
    if (!res.ok && res.status !== 409) mine.error = `Could not start: ${body.reason ?? body.error ?? `HTTP ${res.status}`}`;
    mine.status = { state: "running", running: true, startedAt: body.startedAt };
    renderMine();
    pollMine();
  }
});

/* ------------------------------- quarter plan -------------------------------
   The quarter as months and weeks. Each rock, a line for its milestones, and a row per
   tactic (plus one for tickets on the rock itself); in each week, the work planned for it
   and the tickets that were done or are due then. Planned items are this app's: added
   with +, ticked off, removed. Rocks and tickets are as of the latest readout. */

const plan = { data: null, loading: false, adding: null, focus: null };
const QP_NAME_W = 250;
const QP_WEEK_W = 128;
const QP_UN_W = 90;
const COURSE_CHIP = { off: ["off_track", "Off course"], drift: ["at_risk", "Drifting"], on: ["on_track", "On course"] };
const SB_WORD = { green: "On Track", amber: "At Risk", red: "Off Track" };

async function loadPlan() {
  if (plan.loading) return;
  plan.loading = true;
  try {
    const res = await fetch(`${FN}/plan`);
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
    plan.data = body;
    planError(null);
    renderPlan();
  } catch (err) {
    planError(`Could not load the plan: ${err.message}`);
  } finally {
    plan.loading = false;
  }
}

function planError(message) {
  $("plan-error").classList.toggle("hidden", !message);
  $("plan-error").textContent = message ?? "";
}

async function planChange(change) {
  const d = plan.data;
  const res = await fetch(`${FN}/plan`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ quarter: d.quarter, version: d.plan.version, change }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 409) await loadPlan();
    throw new Error(body.error ?? `HTTP ${res.status}`);
  }
  plan.data = body;
  renderPlan();
}

function renderPlan() {
  const d = plan.data;
  if (!d) return;
  const thisWeek = qWeekStartOf(d.today);
  const thisMonth = d.today.slice(0, 7);
  $("plan-asof").textContent = d.readoutAt
    ? `Rocks and tickets as of ${new Date(d.readoutAt).toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" })}`
    : "No readout yet";

  /* ---- course: the rocks that need a decision, every reason listed ---- */
  const courseOf = new Map((d.course ?? []).map((c) => [c.id, c]));
  const trouble = (d.course ?? []).filter((c) => c.course !== "on").sort((a, b) => (a.course === "off" ? 0 : 1) - (b.course === "off" ? 0 : 1));
  const fine = (d.course ?? []).filter((c) => c.course === "on");
  const signalLi = (s) => `<li class="qp-sig ${esc(s.level)}"><span>${esc(s.text)}.</span> <span class="meta">Fix: ${esc(s.fix)}.</span></li>`;
  $("plan-course").innerHTML = `
    <div class="qp-course">
      ${trouble
        .map((c) => {
          const [tone, label] = COURSE_CHIP[c.course];
          const reasons = c.signals.filter((s) => s.level !== "gap");
          const gaps = c.signals.filter((s) => s.level === "gap");
          return `<div class="qp-course-rock ${esc(c.course)}">
            <div class="qp-course-head"><span class="sig ${esc(tone)}">${esc(label)}</span>
              <a href="#plan/${esc(c.id)}" data-plan-jump="${esc(c.id)}"><strong>${esc(c.title)}</strong></a>
              <span class="meta">${esc(c.owner ? firstName({ name: c.owner }) : "no owner")}${c.statusColor ? ` · standup says ${esc(SB_WORD[c.statusColor] ?? c.statusColor)}` : ""}</span></div>
            <ul class="plain">${reasons.map(signalLi).join("") || '<li class="meta">Its owner marked it At Risk in the standup.</li>'}</ul>
            ${gaps.length ? `<details><summary class="meta">${esc(plural(gaps.length, "thing", "things"))} the check cannot see</summary><ul class="plain">${gaps.map(signalLi).join("")}</ul></details>` : ""}
          </div>`;
        })
        .join("")}
      ${fine.length ? `<p class="meta qp-fine"><span class="sig on_track">On course</span> ${fine.map((c) => `<a href="#plan/${esc(c.id)}" data-plan-jump="${esc(c.id)}">${esc(c.title)}</a>`).join(" · ")}</p>` : ""}
      ${!(d.course ?? []).length ? '<p class="sub">No live rocks on the latest readout.</p>' : ""}
    </div>`;

  /* ---- the grid ---- */
  const weeks = d.weeks;
  const span = (m) => weeks.filter((w) => w.month === m).length;
  const head = `<thead>
      <tr><th class="qp-name" rowspan="2">${esc(d.quarter.replace("-", " "))}</th>${d.months
        .map((m) => `<th class="qp-month${m === thisMonth ? " now" : ""}" colspan="${span(m)}">${esc(qMonthName(m))}</th>`)
        .join("")}<th class="qp-un" rowspan="2" title="Open tickets with no due date">No date</th></tr>
      <tr>${weeks.map((w) => `<th class="qp-week${w.start === thisWeek ? " now" : w.start < thisWeek ? " past" : ""}" title="${esc(qShortDay(w.start))} to ${esc(qShortDay(w.end))}">${esc(qShortDay(w.start))}</th>`).join("")}</tr>
    </thead>`;

  const wkClass = (w) => (w.start === thisWeek ? " now" : w.start < thisWeek ? " past" : "");
  const weekOfKey = (key) => (key ? qWeekStartOf(key) : null);
  const ticketChip = (t) => {
    const done = Boolean(t.doneOn);
    return `<a class="qp-t${done ? " done" : ""}" href="${esc(t.url ?? "#")}" target="_blank" rel="noreferrer" title="${esc(`${t.name}${t.who ? ` · ${t.who}` : ""} · ${done ? `done ${t.doneOn}` : `${t.status ?? "open"}${t.dueOn ? `, due ${t.dueOn}` : ""}`}`)}">${done ? "✓" : "○"} ${esc(t.name)}</a>`;
  };
  const itemChip = (p, past) =>
    `<span class="qp-p${p.done ? " done" : past ? " slipped" : ""}" data-plan-item="${esc(p.id)}">
      <input type="checkbox" data-plan-done${p.done ? " checked" : ""} aria-label="Done">
      <span class="qp-p-text">${esc(p.text)}</span>
      <button type="button" class="qp-x" data-plan-remove title="Remove from the plan" aria-label="Remove">×</button>
    </span>`;

  const cell = (rock, tacticId, w, tickets, items) => {
    const here = (x) => (x.doneOn ? weekOfKey(x.doneOn) : weekOfKey(x.dueOn)) === w.start;
    const ts = tickets.filter(here);
    const ps = items.filter((p) => p.week === w.start);
    const past = w.start < thisWeek;
    const key = `${rock.id}|${tacticId ?? ""}|${w.start}`;
    const adding = plan.adding === key;
    const shown = ts.slice(0, 4);
    return `<td class="qp-cell${wkClass(w)}">
      ${ps.map((p) => itemChip(p, past)).join("")}
      ${shown.map(ticketChip).join("")}${ts.length > shown.length ? `<span class="meta qp-more" title="${esc(ts.slice(4).map((t) => t.name).join("\n"))}">+${ts.length - shown.length} more</span>` : ""}
      ${adding
        ? `<form class="qp-add" data-plan-add="${esc(key)}"><input type="text" maxlength="200" placeholder="What gets done this week" required><button type="submit" class="sm">Add</button></form>`
        : `<button type="button" class="qp-plus" data-plan-open="${esc(key)}" title="Plan work for the week of ${esc(qShortDay(w.start))}" aria-label="Plan work">+</button>`}
    </td>`;
  };

  const rockRows = (rock) => {
    const c = courseOf.get(rock.id);
    const [tone, label] = COURSE_CHIP[c?.course ?? "on"];
    const tickets = (d.tickets ?? []).filter((t) => t.rockId === rock.id);
    const items = (d.plan?.items ?? []).filter((p) => p.rockId === rock.id);
    const ms = rock.milestones ?? [];
    const msDone = ms.filter((m) => m.done).length;
    const elapsed = weeks.filter((w) => w.start <= thisWeek).length / weeks.length;
    const progress = ms.length ? msDone / ms.length : 0;

    // Done per week, planned and tickets together: the shape of progress across the quarter.
    const summaryCells = weeks
      .map((w) => {
        const ps = items.filter((p) => p.week === w.start);
        const doneT = tickets.filter((t) => t.doneOn && weekOfKey(t.doneOn) === w.start).length;
        const bits = [];
        if (ps.length) bits.push(`<span class="${ps.every((p) => p.done) ? "good" : w.start < thisWeek ? "bad" : ""}">${ps.filter((p) => p.done).length}/${ps.length}</span>`);
        if (doneT) bits.push(`<span class="qp-done-n" title="${esc(plural(doneT, "ticket", "tickets"))} done">✓${doneT}</span>`);
        return `<td class="qp-sum${wkClass(w)}">${bits.join(" ")}</td>`;
      })
      .join("");

    const msCells = d.months
      .map((m) => {
        const list = ms.filter((x) => x.month === m);
        return `<td class="qp-ms" colspan="${span(m)}">${list
          .map((x) => `<span class="qp-m${x.done ? " done" : m < thisMonth ? " late" : m === thisMonth ? " now" : ""}" title="${esc(x.deliverable ?? "")}${x.blocker ? `\nBlocked: ${esc(x.blocker)}` : ""}">${x.done ? "✓" : "◇"} ${esc(x.deliverable ?? "")}</span>`)
          .join("") || '<span class="meta">No milestone</span>'}</td>`;
      })
      .join("");

    const unscheduled = (forTactic) => {
      const list = tickets.filter((t) => !t.doneOn && !t.dueOn && forTactic(t));
      return `<td class="qp-un">${list.length ? `<details><summary class="meta">${esc(list.length)}</summary>${list.map(ticketChip).join("")}</details>` : ""}</td>`;
    };

    const tacticRow = (t) => {
      const [ttone, tlabel] = TACTIC_STATUS[t.status] ?? ["", t.status ?? ""];
      const mine = (x) => x.tacticId === t.id;
      return `<tr class="qp-tactic">
        <th class="qp-name"><span class="qp-tactic-title">${esc(t.title)}</span>
          <span class="meta">${tlabel ? `<span class="sig ${esc(ttone)}">${esc(tlabel)}</span> ` : ""}${t.owner ? esc(firstName({ name: t.owner })) : ""}${t.checkInDate ? ` · check-in ${esc(qShortDay(t.checkInDate))}` : ""}</span></th>
        ${weeks.map((w) => cell(rock, t.id, w, tickets.filter(mine), items.filter((p) => p.tacticId === t.id))).join("")}
        ${unscheduled(mine)}
      </tr>`;
    };
    const live = (rock.tactics ?? []).filter((t) => t.status !== "done");
    const direct = (x) => !x.tacticId || !live.some((t) => t.id === x.tacticId);

    return `<tbody class="qp-rock ${esc(c?.course ?? "on")}" id="qp-${esc(rock.id)}">
      <tr class="qp-rock-row">
        <th class="qp-name">
          <span class="sig ${esc(tone)}">${esc(label)}</span> <strong>${esc(rock.title)}</strong>
          <span class="meta">${esc(rock.owner ? firstName({ name: rock.owner }) : "no owner")} · milestones ${esc(msDone)} of ${esc(ms.length)} · planned ${esc(items.filter((p) => p.done).length)} of ${esc(items.length)} done</span>
          <span class="qp-bar" title="${esc(Math.round(elapsed * 100))}% of the quarter gone, ${esc(Math.round(progress * 100))}% of milestones done"><span class="qp-bar-time" style="width:${(elapsed * 100).toFixed(0)}%"></span><span class="qp-bar-done" style="width:${(progress * 100).toFixed(0)}%"></span></span>
        </th>
        ${summaryCells}<td class="qp-un"></td>
      </tr>
      <tr class="qp-ms-row"><th class="qp-name meta">Milestones</th>${msCells}<td class="qp-un"></td></tr>
      ${live.map(tacticRow).join("")}
      <tr class="qp-tactic qp-direct">
        <th class="qp-name"><span class="qp-tactic-title">On the rock itself</span><span class="meta">tickets not tied to one tactic</span></th>
        ${weeks.map((w) => cell(rock, null, w, tickets.filter(direct), items.filter((p) => !p.tacticId || !live.some((t) => t.id === p.tacticId)))).join("")}
        ${unscheduled(direct)}
      </tr>
    </tbody>`;
  };

  // A re-render (adding, ticking) keeps the grid where it was scrolled to.
  const keepLeft = $("plan-grid").querySelector(".qp-scroll")?.scrollLeft ?? null;
  const order = { off: 0, drift: 1, on: 2 };
  const rocks = [...(d.rocks ?? [])].sort((a, b) => order[courseOf.get(a.id)?.course ?? "on"] - order[courseOf.get(b.id)?.course ?? "on"]);
  $("plan-grid").innerHTML = rocks.length
    ? `<p class="meta qp-key"><span class="qp-m now">◇ milestone</span> <span class="qp-p">planned</span> <span class="qp-t done">✓ ticket done</span> <span class="qp-t">○ ticket due</span> · the bar under each rock: quarter gone, with milestones done over it.${d.backfilled ? "" : " Tickets from before today fill in after the next 8 AM readout."}</p>
       <div class="qp-scroll"><table class="qp" style="width:${QP_NAME_W + weeks.length * QP_WEEK_W + QP_UN_W}px"><colgroup><col style="width:${QP_NAME_W}px">${weeks.map(() => `<col style="width:${QP_WEEK_W}px">`).join("")}<col style="width:${QP_UN_W}px"></colgroup>${head}${rocks.map(rockRows).join("")}</table></div>`
    : '<p class="sub">No live rocks on the latest readout.</p>';

  if (plan.focus) {
    const el = $(`qp-${plan.focus}`);
    plan.focus = null;
    el?.scrollIntoView({ behavior: "smooth", block: "start" });
    el?.classList.add("qp-flash");
  }
  // Open on this week, with last week still in view.
  const scroller = $("plan-grid").querySelector(".qp-scroll");
  const now = scroller?.querySelector("th.qp-week.now");
  if (scroller && keepLeft != null && plan.scrolled) scroller.scrollLeft = keepLeft;
  else if (scroller && now) {
    const i = weeks.findIndex((w) => w.start === thisWeek);
    scroller.scrollLeft = Math.max(0, (i - 1) * QP_WEEK_W);
    plan.scrolled = true;
  }
  const input = $("plan-grid").querySelector(".qp-add input");
  input?.focus({ preventScroll: true });
}

$("plan-course").addEventListener("click", (event) => {
  const a = event.target.closest("[data-plan-jump]");
  if (!a) return;
  event.preventDefault();
  plan.focus = a.dataset.planJump;
  renderPlan();
});

$("plan-grid").addEventListener("click", async (event) => {
  const open = event.target.closest("[data-plan-open]");
  if (open) {
    plan.adding = open.dataset.planOpen;
    return renderPlan();
  }
  const remove = event.target.closest("[data-plan-remove]");
  if (remove) {
    const id = remove.closest("[data-plan-item]").dataset.planItem;
    remove.disabled = true;
    try {
      await planChange({ remove: id });
    } catch (err) {
      planError(`Not removed: ${err.message}`);
      remove.disabled = false;
    }
  }
});

$("plan-grid").addEventListener("change", async (event) => {
  const box = event.target.closest("[data-plan-done]");
  if (!box) return;
  box.disabled = true;
  try {
    await planChange({ update: { id: box.closest("[data-plan-item]").dataset.planItem, done: box.checked } });
  } catch (err) {
    planError(`Not saved: ${err.message}`);
    box.checked = !box.checked;
    box.disabled = false;
  }
});

$("plan-grid").addEventListener("submit", async (event) => {
  const form = event.target.closest("[data-plan-add]");
  if (!form) return;
  event.preventDefault();
  const [rockId, tacticId, week] = form.dataset.planAdd.split("|");
  const text = form.querySelector("input").value.trim();
  if (!text) return;
  form.querySelector("button").disabled = true;
  try {
    plan.adding = null;
    await planChange({ add: { rockId, tacticId: tacticId || null, week, text } });
  } catch (err) {
    plan.adding = form.dataset.planAdd;
    planError(`Not added: ${err.message}`);
    form.querySelector("button").disabled = false;
  }
});

$("plan-grid").addEventListener("keydown", (event) => {
  if (event.key === "Escape" && event.target.closest(".qp-add")) {
    plan.adding = null;
    renderPlan();
  }
});

/* ------------------------------- rock editor ------------------------------- */

let editingId = null;

function openRock(id) {
  const data = state.rocks;
  const r = id ? (data.rocks ?? []).find((x) => x.id === id) : null;
  editingId = r?.id ?? null;
  $("rock-modal-title").textContent = r ? "Edit rock" : "New rock";
  $("rock-delete").classList.toggle("hidden", !r);
  $("rock-form-error").classList.add("hidden");

  // A <select> can only select what it contains. If a rock points at an option that is
  // no longer on the ClickUp dropdown — deleted, or on a list we failed to refresh — the
  // browser silently falls back to the first entry, and merely opening the rock and
  // saving it would relink it to a different Big Swing without anyone touching that
  // field. So an unrecognised current value is kept as an option of its own, selected,
  // and labelled for what it is.
  const opts = (list, selected, blank) => {
    const has = list.some((o) => String(o.id) === String(selected ?? ""));
    const orphan =
      selected && !has
        ? [`<option value="${esc(selected)}" selected>⚠ linked to an option that is no longer on this field (${esc(String(selected).slice(0, 8))}…)</option>`]
        : [];
    return (blank == null ? [] : [`<option value=""${!selected ? " selected" : ""}>${esc(blank)}</option>`])
      .concat(orphan)
      .concat(list.map((o) => `<option value="${esc(o.id)}"${String(selected ?? "") === String(o.id) ? " selected" : ""}>${esc(o.label)}</option>`))
      .join("");
  };

  const statuses = (data.statuses ?? []).map((s) => ({ id: s, label: (data.statusLabels ?? {})[s] ?? s }));
  const states = (data.states ?? []).map((s) => ({ id: s, label: s }));
  const people = (data.people ?? []).map((p) => ({ id: p.id, label: p.name }));
  const cu = data.clickupOptions ?? { available: false, options: [] };
  const swings = data.bigSwingOptions ?? { available: false, options: [] };

  const linkRows = `
    <h4 class="form-head">Links</h4>
    <p class="meta">Up to three Intelligems experiments, the live page, and up to three reports. Paste an Intelligems URL and the experiment id is read out of it.</p>
    ${[0, 1, 2].map((i) => {
      const link = r?.experimentLinks?.[i];
      return `<div class="link-row">
        <input class="lk" data-lk="experiment" data-i="${i}" data-p="url" value="${esc(link?.url ?? "")}" placeholder="Intelligems experiment URL">
        <input class="lk narrow" data-lk="experiment" data-i="${i}" data-p="label" value="${esc(link?.label ?? "")}" placeholder="label">
        ${link?.experienceId ? `<span class="chip">id ${esc(link.experienceId.slice(0, 8))}</span>` : ""}
      </div>`;
    }).join("")}
    <label class="wide">Website URL<input class="rk" data-f="websiteUrl" value="${esc(r?.websiteUrl ?? "")}" placeholder="the page this rock changes"></label>
    ${[0, 1, 2].map((i) => {
      const link = r?.reportLinks?.[i];
      return `<div class="link-row">
        <input class="lk" data-lk="report" data-i="${i}" data-p="url" value="${esc(link?.url ?? "")}" placeholder="Report or doc URL">
        <input class="lk narrow" data-lk="report" data-i="${i}" data-p="label" value="${esc(link?.label ?? "")}" placeholder="label">
      </div>`;
    }).join("")}`;

  // A Supabase rock: what Supabase says, read only, and the fields this app keeps.
  if (fromSupabase() && r) {
    const [, statusText] = SB_COLOR[r.statusColor] ?? ["", "No status yet"];
    $("rock-modal-title").textContent = "Rock";
    $("rock-delete").classList.add("hidden");
    $("rock-form").innerHTML = `
      <div class="note"><strong>${esc(r.title)}</strong><br>
        ${esc(statusText)}${r.checkInDate ? ` · checked in ${esc(r.checkInDate)}` : ""} · ${esc(r.quarter ?? "")}
        ${r.kpi ? `<br><span class="meta">Done when: ${esc(r.kpi)}</span>` : ""}
        ${r.statusReason ? `<br><span class="meta">Why: ${esc(r.statusReason)}</span>` : ""}
        ${r.actionPlan ? `<br><span class="meta">Plan: ${esc(r.actionPlan)}</span>` : ""}
        <br><span class="meta">${esc(SB_NOTE)}</span></div>
      <div class="form-grid">
        <label>Owner <span class="meta">in ClickUp terms</span><select class="rk" data-f="owner">${opts(people, r.owner, "no owner")}</select></label>
        <label>Big Swing <span class="meta">for tickets on the rock itself</span>${
          swings.available
            ? `<select class="rk" data-f="clickupBigSwingOptionId">${opts(swings.options, r.ownBigSwingOptionId, "not linked")}</select>`
            : `<input class="rk" data-f="clickupBigSwingOptionId" value="" placeholder="option id">`
        }</label>
      </div>
      <p class="meta">Each tactic's own Big Swing and owner are set on its row on the Rocks tab.</p>
      ${linkRows}
      <label class="wide">Notes<textarea class="rk" data-f="notes" rows="3">${esc(r.notes ?? "")}</textarea></label>
      ${renderRockReadout(r.readout)}`;
    $("rock-modal").hidden = false;
    return;
  }

  $("rock-form").innerHTML = `
    <label class="wide">Title<input class="rk" data-f="title" value="${esc(r?.title ?? "")}" placeholder="What is the rock"></label>
    <div class="form-grid">
      <label>Status<select class="rk" data-f="status">${opts(statuses, r?.status ?? "on_track", null)}</select></label>
      <label>Queue<select class="rk" data-f="state">${opts(states, r?.state ?? "active", null)}</select></label>
      <label>Owner<select class="rk" data-f="owner">${opts(people, r?.owner, "no owner")}</select></label>
      <label>KPI<input class="rk" data-f="kpi" value="${esc(r?.kpi ?? "")}" placeholder="the number this moves"></label>
      <label>Start date<input class="rk" type="date" data-f="startDate" value="${esc(r?.startDate ?? "")}"></label>
      <label>Target month <span class="meta">when it is delivered</span><input class="rk" type="month" data-f="targetMonth" value="${esc(r?.targetMonth ?? "")}"></label>
      <label>Check-in date<input class="rk" type="date" data-f="checkInDate" value="${esc(r?.checkInDate ?? "")}"></label>
      <label>Shipped<input class="rk" type="date" data-f="shippedAt" value="${esc(r?.shippedAt ?? "")}"></label>
      <label>Big Swing <span class="meta">how tickets reach this rock</span>${
        swings.available
          ? `<select class="rk" data-f="clickupBigSwingOptionId">${opts(swings.options, r?.clickupBigSwingOptionId, "not linked")}</select>`
          : `<input class="rk" data-f="clickupBigSwingOptionId" value="${esc(r?.clickupBigSwingOptionId ?? "")}" placeholder="option id">`
      }</label>
      <label>Rock Reference${
        cu.available
          ? `<select class="rk" data-f="clickupOptionId">${opts(cu.options, r?.clickupOptionId, "not linked")}</select>`
          : `<input class="rk" data-f="clickupOptionId" value="${esc(r?.clickupOptionId ?? "")}" placeholder="option id">`
      }</label>
    </div>
    ${linkRows}

    <label class="wide">Notes / details<textarea class="rk" data-f="notes" rows="4" placeholder="context, what done looks like">${esc(r?.notes ?? "")}</textarea></label>

    ${r ? renderRockReadout(r.readout) : '<p class="meta">A new rock starts active and on track.</p>'}`;

  $("rock-modal").hidden = false;
}

function closeRock() {
  $("rock-modal").hidden = true;
  editingId = null;
  // Drop a deep-linked rock from the hash, or following the same link again would not
  // fire a hashchange and the editor would not reopen.
  if (parseHash(location.hash).name === "rocks" && parseHash(location.hash).target) history.replaceState(null, "", "#rocks");
}

function formPayload() {
  const out = editingId ? { id: editingId } : {};
  for (const el of $("rock-form").querySelectorAll(".rk")) out[el.dataset.f] = el.value.trim();

  // Collect the link rows, dropping any with no URL so an empty row is not an error.
  for (const kind of ["experiment", "report"]) {
    const rows = new Map();
    for (const el of $("rock-form").querySelectorAll(`.lk[data-lk="${kind}"]`)) {
      const row = rows.get(el.dataset.i) ?? {};
      row[el.dataset.p] = el.value.trim();
      rows.set(el.dataset.i, row);
    }
    out[kind === "experiment" ? "experimentLinks" : "reportLinks"] =
      [...rows.values()].filter((row) => row.url);
  }
  return out;
}

/** The rock's own readout, joined from the latest Intelligems snapshot. */
function renderRockReadout(readout) {
  if (!readout) return "";
  if (readout.state === "no_experiments") {
    return `<h4 class="form-head">Readout</h4><p class="meta">${esc(readout.message)}</p>`;
  }
  if (readout.state === "no_snapshot") {
    return `<h4 class="form-head">Readout</h4><div class="note">${esc(readout.message)}</div>`;
  }

  const pct = (v) => (v == null ? "—" : `${v > 0 ? "+" : ""}${Number(v).toFixed(1)}%`);
  const num = (v) => (v == null ? "not configured" : Number(v).toFixed(3));

  const test = (t) => {
    if (!t.found) {
      return `<div class="flag"><p class="msg">${esc(t.experienceId.slice(0, 8))}</p><p class="meta">${esc(t.message)}</p></div>`;
    }
    const rows = (t.metrics ?? []).flatMap((g) =>
      g.values.map((v) => `<tr>
        <td>${esc(g.group)}</td>
        <td>${esc(v.metric)}</td>
        <td>${esc(num(v.value))}</td>
        <td>${esc(num(v.control))}</td>
        <td>${v.confident ? "<strong>" + esc(pct(v.upliftPct)) + "</strong>" : esc(pct(v.upliftPct))}</td>
        <td>${v.probBeatControl == null ? "—" : esc((v.probBeatControl * 100).toFixed(0) + "%")}</td>
      </tr>`),
    ).join("");

    return `
      <div class="flag ${t.gateMet ? "" : "sev-prompt"}">
        <p class="msg"><strong>${esc(t.name ?? t.experienceId)}</strong> — ${esc(t.recommendation)}</p>
        <p class="meta">${esc(t.reason)}</p>
        <p class="meta">${esc(t.daysRunning ?? "?")} days · ${esc(t.ordersInSmallestGroup ?? "?")} orders in the smallest group${
          t.estMonthlyRevenueImpact != null ? ` · est. monthly impact ${esc(t.estMonthlyRevenueImpact)}` : ""
        }${t.stabilized === false ? " · still swinging" : ""}</p>
        ${rows ? `<div class="scroll"><table><thead><tr><th>Group</th><th>Metric</th><th>Value</th><th>Control</th><th>Uplift</th><th>Beat control</th></tr></thead><tbody>${rows}</tbody></table></div>` : ""}
      </div>`;
  };

  return `
    <h4 class="form-head">Readout${readout.headline ? ` — ${esc(readout.headline)}` : ""}</h4>
    <p class="meta">From the Intelligems snapshot${readout.takenAt ? ` taken ${new Date(readout.takenAt).toLocaleString()}` : ""}. Bold uplift means the interval does not span zero.</p>
    ${(readout.tests ?? []).map(test).join("")}`;
}

async function saveRock() {
  const errBox = $("rock-form-error");
  errBox.classList.add("hidden");
  if (fromSupabase()) {
    try {
      await saveLinks(editingId, formPayload());
      closeRock();
    } catch (err) {
      errBox.textContent = err.message;
      errBox.classList.remove("hidden");
    }
    return;
  }
  const res = await fetch(`${FN}/rocks`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ rock: formPayload(), version: state.rocks.version }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    errBox.textContent = body.error ?? `HTTP ${res.status}`;
    errBox.classList.remove("hidden");
    if (res.status === 409) await loadRocks();
    return;
  }
  closeRock();
  await loadRocks();
}

async function deleteRock() {
  if (!editingId) return;
  if (!confirm(`Remove "${editingId}"? The change is recorded, but it leaves the queue.`)) return;
  const res = await fetch(`${FN}/rocks?id=${encodeURIComponent(editingId)}&version=${state.rocks.version}`, { method: "DELETE" });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    $("rock-form-error").textContent = body.error ?? `HTTP ${res.status}`;
    $("rock-form-error").classList.remove("hidden");
    return;
  }
  closeRock();
  await loadRocks();
}

document.addEventListener("click", (event) => {
  // Clicking a link in a row opens the link, not the editor.
  if (event.target.closest("[data-stop]")) return;
  const open = event.target.closest("[data-open]");
  if (open && open.closest("summary")) event.preventDefault();
  if (open) return openRock(open.dataset.open);
});
// The info popover on a metric tile. Click rather than hover only, so it works on touch.
document.addEventListener("click", (event) => {
  const button = event.target.closest("button.info-btn");
  document.querySelectorAll(".info-pop").forEach((n) => n.remove());
  if (!button) return;
  event.stopPropagation();

  const pop = document.createElement("div");
  pop.className = "info-pop";
  pop.innerHTML = `<strong>${esc(button.dataset.title)}</strong><p>${esc(button.dataset.detail).replace(/\n\n/g, "</p><p>")}</p>`;
  button.closest(".metric").appendChild(pop);

  // The popover is wider than its tile on purpose, so on the right-hand tiles it would
  // hang off the screen. Measure once it is in the DOM and pull it back inside. Right
  // edge first, then left, so a popover wider than a narrow viewport ends up pinned to
  // the left rather than yanked off the other side.
  const margin = 12;
  const room = document.documentElement.clientWidth;
  const overflowRight = pop.getBoundingClientRect().right - (room - margin);
  if (overflowRight > 0) pop.style.left = `${-overflowRight}px`;
  const shortfallLeft = margin - pop.getBoundingClientRect().left;
  if (shortfallLeft > 0) pop.style.left = `${(parseFloat(pop.style.left) || 0) + shortfallLeft}px`;
});

$("new-rock-btn").addEventListener("click", () => openRock(null));
$("rock-close").addEventListener("click", closeRock);
$("rock-save").addEventListener("click", saveRock);
$("rock-delete").addEventListener("click", deleteRock);
$("rock-modal").addEventListener("click", (e) => { if (e.target.id === "rock-modal") closeRock(); });
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  if (!$("import-modal").hidden) closeImport();
  else if (!$("rock-modal").hidden) closeRock();
});
$("rock-filter").addEventListener("input", renderRocks);
$("rock-state-filter").addEventListener("change", renderRocks);

$("rocks-audit-wrap")?.addEventListener("toggle", async (event) => {
  if (!event.target.open) return;
  const res = await fetch(`${FN}/rocks?audit=true`).then((r) => r.json()).catch(() => null);
  const entries = res?.audit ?? [];
  $("rocks-audit").innerHTML = entries.length
    ? entries.map((e) => `
        <div class="flag">
          <p class="meta">${esc(new Date(e.at).toLocaleString())} · v${esc(e.version)} · ${esc(e.actor)}</p>
          <p class="msg">${esc(e.reason ?? "")}</p>
          ${e.changes.map((c) => `<p class="meta">${esc(c.change)} ${esc(c.title ?? c.id)}${
            c.diff ? " — " + Object.entries(c.diff).map(([f, d]) => `${esc(f)}: ${esc(d.from ?? "none")} to ${esc(d.to ?? "none")}`).join(", ") : ""
          }</p>`).join("")}
        </div>`).join("")
    : '<p class="sub">No changes recorded yet.</p>';
});

/* ------------------------------ standup import ------------------------------
   The standup names the rocks; this screen links them to ClickUp. A paste carries the
   names across. Preview shows every proposed rename, new rock and ClickUp link, each one
   changeable, and nothing is written until Apply. */

let importPlan = null;

const STANDUP_SNIPPET = 'copy(await api("get-rocks"))';

function openImport() {
  importPlan = null;
  $("import-error").classList.add("hidden");
  $("import-apply").classList.add("hidden");
  $("import-preview").classList.remove("hidden");
  $("import-body").innerHTML = `
    <p class="meta">Best: on the standup site, signed in, open the browser console (Cmd+Option+J) and run
      <code>${esc(STANDUP_SNIPPET)}</code>, then paste here. That carries each rock's standup id, so the next
      paste follows a rename instead of guessing. The page's own HTML also works (on the Submit update
      screen, Inspect → right-click &lt;html&gt; → Copy outerHTML), and so does one title per line.</p>
    <textarea id="import-text" rows="12" placeholder="Paste the get-rocks JSON, or one rock title per line"></textarea>`;
  $("import-modal").hidden = false;
  $("import-text").focus();
}

function closeImport() {
  $("import-modal").hidden = true;
  importPlan = null;
}

function importError(message) {
  const box = $("import-error");
  if (!message) return box.classList.add("hidden");
  box.textContent = message;
  box.classList.remove("hidden");
}

async function previewImport() {
  importError(null);
  const res = await fetch(`${FN}/rocks?import=preview`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: $("import-text").value }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) return importError(body.error ?? `HTTP ${res.status}`);
  importPlan = body;
  renderImportPlan();
}

function renderImportPlan() {
  const plan = importPlan;
  const cu = plan.clickupOptions ?? { available: false, options: [] };
  const swings = plan.bigSwingOptions ?? { available: false, options: [] };
  const labelOf = (list, id) => list.options.find((o) => String(o.id) === String(id))?.label;

  const select = (cls, i, list, selected, blank) =>
    `<select class="${cls}" data-i="${i}">
      <option value="">${esc(blank)}</option>
      ${list.map((o) => `<option value="${esc(o.id)}"${String(selected ?? "") === String(o.id) ? " selected" : ""}>${esc(o.label)}</option>`).join("")}
    </select>`;

  // A link that already exists is shown, not offered for change: a bulk paste is the
  // wrong place to relink a rock someone linked by hand. The rock editor is the right one.
  const linkCell = (cls, item, list, currentId, suggestion) => {
    if (currentId) return `<span class="meta">linked: ${esc(labelOf(list, currentId) ?? "an option no longer on the field")}</span>`;
    if (!list.available) return `<span class="meta">options unavailable</span>`;
    const hint = suggestion ? `<br><span class="meta">${suggestion.match === "exact" ? "same name" : "similar name"}</span>` : "";
    return select(cls, item.index, list.options, suggestion?.id, "not linked") + hint;
  };

  const actionText = (item) =>
    item.action === "create"
      ? `<span class="chip warn">new rock</span>`
      : item.action === "rename"
        ? `<span class="chip">rename</span><br><span class="meta">was "${esc(item.currentTitle)}" · ${esc(item.matchedBy)}${item.matchScore != null ? ` ${Math.round(item.matchScore * 100)}%` : ""}</span>`
        : `<span class="chip good">same name</span>`;

  const rows = plan.items.map((item) => `
    <tr data-row="${item.index}" class="${item.include ? "" : "skip"}">
      <td><input type="checkbox" class="im-include" data-i="${item.index}"${item.include ? " checked" : ""}></td>
      <td><strong>${esc(item.title)}</strong><br><span class="meta">${esc([item.team, item.quarter].filter(Boolean).join(" · "))}</span></td>
      <td>${select("im-rock", item.index, plan.rocks.map((r) => ({ id: r.id, label: `${r.title} (${r.state})` })), item.rockId, "create as a new rock")}
        <div class="im-action" data-i="${item.index}">${actionText(item)}</div></td>
      <td>${linkCell("im-ref", item, cu, item.currentRockReferenceId, item.suggestedRockReference)}</td>
      <td>${linkCell("im-swing", item, swings, item.currentBigSwingId, item.suggestedBigSwing)}</td>
    </tr>`).join("");

  $("import-body").innerHTML = `
    <p class="meta">${esc(plural(plan.items.length, "rock", "rocks"))} read from a ${({ json: "get-rocks paste", html: "standup page paste", lines: "list of titles" })[plan.format] ?? "paste"}${
      plan.latestQuarter ? ` · only ${esc(plan.latestQuarter)} is ticked by default` : ""
    }${plan.ownTeam ? ` · new rocks from teams other than ${esc(plan.ownTeam)} start unticked` : ""}${plan.skipped?.length ? ` · ${esc(plan.skipped.length)} skipped (business as usual or untitled)` : ""}. Check the matches, then Apply.</p>
    ${!cu.available ? `<div class="note"><strong>ClickUp options unavailable.</strong> ${esc(cu.reason ?? "")} Renames still work; link in the rock editor later.</div>` : ""}
    <div class="scroll"><table>
      <thead><tr><th></th><th>On the standup</th><th>Rock here</th><th>Rock Reference</th><th>Big Swing</th></tr></thead>
      <tbody>${rows}</tbody>
    </table></div>
    ${plan.notInPaste.length ? `
      <h4 class="form-head">Here but not in the paste</h4>
      <p class="meta">Left as they are. Remove or ship them from the rock editor if they are gone from the standup.</p>
      ${plan.notInPaste.map((r) => `<p class="meta">${esc(r.title)} · ${esc(r.state)}</p>`).join("")}` : ""}
    ${renderTacticCheck(plan.tactics)}`;

  $("import-preview").classList.add("hidden");
  $("import-apply").classList.remove("hidden");
}

/** The page paste's tactics against the sprint. Read only: nothing here is applied. */
function renderTacticCheck(t) {
  if (!t) return "";
  if (t.unavailable) return `<h4 class="form-head">Tactics vs the ClickUp sprint</h4><div class="note">${esc(t.unavailable)}</div>`;

  const ticket = (k) => `<a href="${esc(k.url)}" target="_blank" rel="noreferrer">${esc(k.name)}</a>`;
  const tacticMeta = (x) => esc([x.owner ?? "no owner", x.rockTitle, x.status?.replace("_", " ")].filter(Boolean).join(" · "));

  const matched = t.matched.map((m) => `
    <tr>
      <td><strong>${esc(m.tactic.title)}</strong><br><span class="meta">${tacticMeta(m.tactic)}</span></td>
      <td>${m.tickets.map((k) => `${ticket(k)} <span class="meta">${esc(k.status ?? "")} · ${Math.round(k.score * 100)}%${k.sameOwner ? " · same owner" : ""}</span>`).join("<br>")}</td>
    </tr>`).join("");

  return `
    <h4 class="form-head">Tactics vs the ClickUp sprint</h4>
    <p class="meta">${esc(plural(t.count, "tactic", "tactics"))} on the page, matched by name against the sprint snapshot${
      t.takenAt ? ` taken ${esc(new Date(t.takenAt).toLocaleString())}` : ""
    }. Nothing here is applied; it is a list to act on.</p>
    ${matched ? `<div class="scroll"><table><thead><tr><th>Tactic</th><th>Looks like these tickets</th></tr></thead><tbody>${matched}</tbody></table></div>` : ""}
    <h4 class="form-head">On the standup, not in the sprint (${esc(t.tacticsWithoutTicket.length)})</h4>
    ${t.tacticsWithoutTicket.map((x) => `<p class="meta"><strong>${esc(x.title)}</strong> · ${tacticMeta(x)}</p>`).join("") || '<p class="meta">None.</p>'}
    <h4 class="form-head">In the sprint, not on the standup (${esc(t.ticketsWithoutTactic.length)})</h4>
    ${t.ticketsWithoutTactic.map((k) => `<p class="meta">${ticket(k)} · ${esc(k.status ?? "")} · ${esc(k.owners.join(", ") || "no owner")}${
      k.bigSwing ? ` · swing: ${esc(k.bigSwing)}` : ""}${k.rockReference ? ` · rock: ${esc(k.rockReference)}` : ""}</p>`).join("") || '<p class="meta">None.</p>'}`;
}

function collectImport() {
  const body = $("import-body");
  const val = (cls, i) => body.querySelector(`.${cls}[data-i="${i}"]`)?.value || null;
  return importPlan.items
    .filter((item) => body.querySelector(`.im-include[data-i="${item.index}"]`)?.checked)
    .map((item) => ({
      rockId: val("im-rock", item.index),
      title: item.title,
      standupRockId: item.standupId,
      clickupOptionId: val("im-ref", item.index),
      clickupBigSwingOptionId: val("im-swing", item.index),
    }));
}

async function applyImport() {
  importError(null);
  const items = collectImport();
  if (!items.length) return importError("Nothing is ticked.");
  const res = await fetch(`${FN}/rocks?import=apply`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ items, version: importPlan.version }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) return importError(body.error ?? `HTTP ${res.status}`);
  closeImport();
  await loadRocks();
}

$("import-body").addEventListener("change", (event) => {
  const i = event.target.dataset.i;
  if (event.target.classList.contains("im-include")) {
    event.target.closest("tr").classList.toggle("skip", !event.target.checked);
  }
  // Re-pointing a row at a different rock changes what Apply does to it, so say so.
  if (event.target.classList.contains("im-rock")) {
    const item = importPlan.items.find((x) => String(x.index) === i);
    const rock = importPlan.rocks.find((r) => r.id === event.target.value);
    $("import-body").querySelector(`.im-action[data-i="${i}"]`).innerHTML = !rock
      ? `<span class="chip warn">new rock</span>`
      : rock.title === item.title
        ? `<span class="chip good">same name</span>`
        : `<span class="chip">rename</span><br><span class="meta">was "${esc(rock.title)}" · picked by hand</span>`;
  }
});
$("import-rocks-btn").addEventListener("click", openImport);
$("import-close").addEventListener("click", closeImport);
$("import-preview").addEventListener("click", previewImport);
/* --------------------------------- stand-up ---------------------------------
   The team's stand-ups from Slack, read live by /standup. One day at a time, blockers
   first, then who has not posted. */

/* -------------------------------- activity --------------------------------
   Activity by person over today, yesterday or the week to date (netlify/functions/activity.mjs).
   Each window is fetched once and kept; Reload fetches the open one again. */

const ACTIVITY_WINDOWS = [["today", "Today"], ["yesterday", "Yesterday"], ["wtd", "Week to date"]];
const activity = { window: "today", data: {}, error: null, loading: false };

async function loadActivity() {
  const window = activity.window;
  activity.loading = true;
  activity.error = null;
  renderActivity();
  const res = await fetch(`${FN}/activity?window=${encodeURIComponent(window)}`).catch(() => null);
  const body = res ? await res.json().catch(() => null) : null;
  activity.loading = false;
  if (res?.ok && body) activity.data[window] = body;
  else activity.error = body?.error ?? "Could not load activity.";
  renderActivity();
}

const ACTIVITY_LEVEL = { red: "Look first", orange: "Check in", green: "On track" };
const shortDay = (ms) => new Date(ms).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });

const ACTIVITY_COUNTS = [
  ["finished", "finished"],
  ["moved", "moved"],
  ["pickedUp", "picked up"],
  ["commented", "comments"],
];

/** "Mon" for a YYYY-MM-DD key, without a timezone shift. */
const weekdayOf = (key) => {
  const [y, m, d] = String(key).split("-").map(Number);
  return new Date(y, m - 1, d).toLocaleDateString(undefined, { weekday: "short" });
};

function activityEventText(e, showDay) {
  const day = showDay && e.dayKey ? `<span class="meta">${esc(weekdayOf(e.dayKey))}</span> ` : "";
  if (e.kind === "finished") return `${day}✅ finished (${esc(e.from ?? "?")} → ${esc(e.to ?? "?")})`;
  if (e.kind === "moved") return `${day}${esc(e.from ?? "?")} → ${esc(e.to ?? "?")}`;
  if (e.kind === "pickedUp") return `${day}picked up`;
  if (e.kind === "commented") {
    const n = e.count ?? 1;
    const what = e.byAuthor ? `commented${n > 1 ? ` (${n} new on the ticket)` : ""}` : `${plural(n, "new comment", "new comments")} on the ticket`;
    return `${day}💬 ${what}${e.text ? `: <span class="meta">“${esc(e.text)}”</span>` : ""}`;
  }
  return `${day}${esc(e.kind)}`;
}

function renderActivity() {
  const root = $("activity");
  if (!root) return;
  const data = activity.data[activity.window];
  const tabs = ACTIVITY_WINDOWS.map(
    ([id, label]) => `<button type="button" class="ghost dod-window${id === activity.window ? " on" : ""}" data-activity-window="${id}" aria-pressed="${id === activity.window}">${esc(label)}</button>`,
  ).join("");
  const bar = `<div class="bar up-bar"><div class="dod-windows" role="group" aria-label="Window">${tabs}</div><button type="button" class="ghost" id="activity-reload">${activity.loading ? "Reading…" : "Reload"}</button></div>`;

  if (activity.error) {
    root.innerHTML = `${bar}<div class="missing">${esc(activity.error)}</div>`;
    return;
  }
  if (!data) {
    root.innerHTML = `${bar}<p class="sub">${activity.loading ? "Reading the snapshots…" : ""}</p>`;
    return;
  }

  const showDay = data.window === "wtd";
  const time = (iso) => (iso ? new Date(iso).toLocaleString(undefined, { weekday: "short", hour: "numeric", minute: "2-digit" }) : "?");
  const firstDay = data.days?.[0];
  const lastDay = data.days?.[data.days.length - 1];
  const source = firstDay
    ? `Compared ${esc(time(firstDay.from))} to ${esc(time(lastDay?.to))}${data.days.length > 1 ? `, day by day (${data.days.length} days)` : ""}.`
    : "";
  const short = data.coversWindow
    ? ""
    : `<div class="missing">No snapshot is old enough to reach the start of this window, so this starts at the oldest one kept (${esc(time(firstDay?.from))}) and covers less than the window.</div>`;
  const gaps = (data.days ?? []).filter((d) => d.coversDay && (d.gapMinutes ?? 0) > 120);
  const gapNote = gaps.length
    ? ` The snapshot standing in for ${gaps.map((d) => `${esc(weekdayOf(d.dayKey))} midnight was ${esc(plural(Math.round(d.gapMinutes / 60), "hour", "hours"))} earlier`).join("; ")}, so a little of the day before may show.`
    : "";

  // Rated people, most concerning first (the server sorts), then anyone else with activity:
  // you, people outside the team who commented, and tickets nobody is assigned to.
  const shown = data.people.filter((p) => p.rating || p.tickets > 0);
  const tally = ["red", "orange", "green"].map((l) => [l, shown.filter((p) => p.rating?.level === l).length]).filter(([, n]) => n);

  const row = (p) => {
    const counts = ACTIVITY_COUNTS.filter(([k]) => p.counts[k]).map(([k, label]) => `<span class="chip">${esc(p.counts[k])} ${esc(label)}</span>`).join(" ");
    const items = p.items
      .map(
        (t) =>
          `<li>${t.url ? `<a href="${esc(t.url)}" target="_blank" rel="noopener">${esc(t.name)}</a>` : esc(t.name)} <span class="meta">· now ${esc(t.status ?? "?")}</span><ul>${t.events
            .map((e) => `<li>${activityEventText(e, showDay)}</li>`)
            .join("")}</ul></li>`,
      )
      .join("");
    const r = p.rating;
    const dot = r ? `<span class="act-dot act-${esc(r.level)}" title="${esc(ACTIVITY_LEVEL[r.level])}" aria-label="${esc(ACTIVITY_LEVEL[r.level])}"></span>` : "";
    const ask = r?.ask ? (r.ask.url ? `<a href="${esc(r.ask.url)}" target="_blank" rel="noopener">${esc(r.ask.name)}</a>` : esc(r.ask.name)) : "";
    const why = r
      ? `<p class="act-why">${esc(r.reason)}${r.fix ? ` <strong>${esc(r.fix)}</strong>` : ""}${ask && r.ask.dateUpdated ? ` <span class="meta">${ask} last touched ${esc(shortDay(r.ask.dateUpdated))}</span>` : ""}</p>`
      : "";
    const body = items ? `<ul class="act-list">${items}</ul>` : `<p class="meta">Nothing on their tickets.</p>`;
    return `<details class="act-person act-${esc(r?.level ?? "none")}"${r && r.level !== "green" ? " open" : ""}><summary>${dot}<strong>${esc(p.name)}</strong> <span class="meta">${esc(plural(p.tickets, "ticket", "tickets"))}</span> ${counts}</summary>${why}${body}</details>`;
  };

  root.innerHTML = `${bar}
    <p class="meta">${source}${gapNote}</p>
    ${short}
    ${tally.length ? `<p class="act-tally">${tally.map(([l, n]) => `<span class="act-dot act-${l}"></span> ${n} ${esc(ACTIVITY_LEVEL[l].toLowerCase())}`).join(" &nbsp; ")}</p>` : ""}
    ${shown.length ? shown.map(row).join("") : `<p class="sub">Nothing moved on the sprint's tickets in this window.</p>`}
    <p class="meta">Not counted, because you do them: tickets added to or leaving the sprint, and done (this sprint) → complete.</p>`;
}

document.addEventListener("click", (event) => {
  const w = event.target.closest("[data-activity-window]")?.dataset.activityWindow;
  if (w) {
    activity.window = w;
    activity.error = null;
    if (activity.data[w]) renderActivity();
    else loadActivity();
    return;
  }
  if (event.target.closest("#activity-reload") && !activity.loading) loadActivity();
});

const standup = { data: null, error: null, loading: false, day: null };

async function loadStandup() {
  standup.loading = true;
  renderStandup();
  const res = await fetch(`${FN}/standup`).catch(() => null);
  const body = res ? await res.json().catch(() => null) : null;
  standup.loading = false;
  if (res?.ok && body) {
    standup.data = body;
    standup.error = null;
    if (!standup.day || !body.days.some((d) => d.dateKey === standup.day)) standup.day = body.today;
  } else {
    standup.error = body?.error ?? "Could not reach Slack.";
  }
  renderStandup();
  renderUpsu();
}

/** "Tue Oct 28" for a YYYY-MM-DD key, without a timezone shift. */
function dayLabel(key, today) {
  if (key === today) return "Today";
  const [y, m, d] = key.split("-").map(Number);
  return new Date(y, m - 1, d).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
}

const standupList = (label, list, cls = "") =>
  `<div class="su-sec ${cls}"><span class="su-label">${esc(label)}</span>${
    list.length ? `<ul>${list.map((i) => `<li>${esc(i)}</li>`).join("")}</ul>` : `<span class="meta">nothing</span>`
  }</div>`;

function renderStandup() {
  const root = $("standup");
  if (!root) return;
  if (standup.loading && !standup.data) {
    root.innerHTML = `<p class="sub">Reading Slack…</p>`;
    return;
  }
  if (standup.error) {
    root.innerHTML = `<div class="missing">${esc(standup.error)}</div><div class="bar up-bar"><button type="button" id="standup-reload">Try again</button></div>`;
    return;
  }
  const data = standup.data;
  if (!data) return;
  const today = data.today;
  // Today always shows, posted to or not; then the days that have posts.
  const days = [today, ...data.days.map((d) => d.dateKey).filter((k) => k !== today)].slice(0, 6);
  const day = data.days.find((d) => d.dateKey === standup.day) ?? { dateKey: standup.day, posts: [] };
  const posted = new Set(day.posts.map((p) => p.name));
  const notPosted = data.expected.filter((n) => !posted.has(n));
  const blocked = day.posts.filter((p) => p.blockers.length);
  const first = (n) => String(n).split(/\s+/)[0];

  root.innerHTML = `
    <div class="bar up-bar">
      <div class="dod-windows" role="group" aria-label="Day">${days
        .map((k) => `<button type="button" class="ghost dod-window${k === standup.day ? " on" : ""}" data-standup-day="${esc(k)}" aria-pressed="${k === standup.day}">${esc(dayLabel(k, today))}</button>`)
        .join("")}</div>
      <button type="button" class="ghost" id="standup-reload">${standup.loading ? "Reading…" : "Reload"}</button>
    </div>
    ${data.namesNote ? `<div class="missing">${esc(data.namesNote)}</div>` : ""}
    <p class="meta">${esc(posted.size)} posted${data.expected.length ? ` of ${esc(data.expected.length)} who usually do` : ""}${
      notPosted.length ? `. Not posted${standup.day === today ? " yet" : ""}: <strong>${esc(notPosted.map(first).join(", "))}</strong>` : ""
    }. Read from Slack ${esc(new Date(data.fetchedAt).toLocaleTimeString())}.</p>
    ${
      blocked.length
        ? `<div class="su-blockers"><strong>Blockers</strong><ul>${blocked
            .map((p) => `<li><strong>${esc(first(p.name))}:</strong> ${esc(p.blockers.join("; "))}</li>`)
            .join("")}</ul></div>`
        : day.posts.length
          ? `<p class="meta">No blockers reported.</p>`
          : ""
    }
    ${
      day.posts.length
        ? `<div class="su-grid">${day.posts
            .map(
              (p) => `<article class="su-card${p.blockers.length ? " su-blocked" : ""}">
              <div class="su-head"><strong>${esc(p.name)}</strong><span class="meta">${esc(new Date(p.postedAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }))}${p.edited ? " · edited" : ""}</span></div>
              ${standupList("Yesterday", p.yesterday)}
              ${standupList("Today", p.today)}
              ${p.blockers.length ? standupList("Blockers", p.blockers, "su-bad") : ""}
            </article>`,
            )
            .join("")}</div>`
        : `<p class="sub">No stand-ups posted ${standup.day === today ? "yet today" : "that day"}.</p>`
    }`;
}

document.addEventListener("click", (event) => {
  const day = event.target.closest("[data-standup-day]")?.dataset.standupDay;
  if (day) {
    standup.day = day;
    renderStandup();
    return;
  }
  if (event.target.closest("#standup-reload")) loadStandup();
});

/* ----------------------------- update + stand-up -----------------------------
   The update with stand-up lines folded in, built in update-text.js from the report's
   tickets and the stand-ups /standup reads live. Shares the Stand-up tab's fetch. */

const upsu = { excluded: new Set(), built: null };
const upsuHandle = (u) => handleFor(u.id ? u : { username: u.username });

function renderUpsu() {
  const root = $("upsu");
  if (!root) return;
  const report = state.report;
  if (!report?.sections?.clickup?.present) {
    root.innerHTML = `<div class="missing">Missing. ${esc(report?.sections?.clickup?.reason ?? "not collected")}</div>`;
    return;
  }
  if (!standup.data) {
    root.innerHTML = standup.error
      ? `<div class="missing">Stand-ups could not be read. ${esc(standup.error)}</div><div class="bar up-bar"><button type="button" id="standup-reload">Try again</button></div>`
      : `<p class="sub">Reading Slack…</p>`;
    return;
  }
  const since = windowStart();
  const tasks = report.detail?.clickup?.tasks ?? [];
  const built = buildStandupUpdate(tasks, standup.data.days, { since, handleFor: upsuHandle });
  built.changes = buildChanges(report.detail?.changelog, { since });
  upsu.built = built;
  const text = upsuText(built);
  const sinceText = new Date(since).toLocaleDateString(undefined, { weekday: "long", month: "short", day: "numeric" });
  const posted = built.posts.map((p) => String(p.name).split(/\s+/)[0]);
  const noted = built.groups.reduce((n, g) => n + g.tasks.filter((x) => x.notes.length).length, 0);
  const check = (key) => `<input type="checkbox" data-upsu-key="${esc(key)}"${upsu.excluded.has(key) ? "" : " checked"}>`;

  root.innerHTML = `
    <p class="meta">Since ${esc(sinceText)}. Tickets from ClickUp as pulled ${esc(new Date(report.generatedAt).toLocaleString())}; stand-ups from Slack ${esc(new Date(standup.data.fetchedAt).toLocaleTimeString())} (${
      posted.length ? `${esc(posted.join(", "))}` : "nobody yet"
    }). <button type="button" class="ghost" id="standup-reload">Reload stand-ups</button></p>
    ${standup.data.namesNote ? `<div class="missing">${esc(standup.data.namesNote)}</div>` : ""}
    <div class="bar up-bar"><button type="button" data-copy-upsu>Copy all</button><span class="meta" data-copy-note="upsu">${esc(plural(noted, "ticket has", "tickets have"))} stand-up notes · ${esc(plural(built.extra.length, "other stand-up line", "other stand-up lines"))} · ${esc(plural(built.blockers.length, "blocker", "blockers"))}</span></div>
    <textarea class="up-text" data-upsu-text rows="${Math.min(28, text.split("\n").length + 1)}" readonly>${esc(text)}</textarea>
    ${built.groups
      .map(
        (g) => `<section class="up-group">
        <div class="sp-group-head"><h3>${esc(g.label)}</h3><span class="meta">${esc(plural(g.tasks.length, "ticket", "tickets"))}</span></div>
        ${g.tasks
          .map(
            (x) => `<label class="up-item">
            ${check(String(x.task.id))}
            <span>${esc(x.text)}${x.fromStandup ? ` <span class="chip">from stand-up</span>` : ""}${
              x.notes.length ? `<span class="su-notes">${x.notes.map((n) => `<span>↳ ${esc(n.section)}: ${esc(n.text)}</span>`).join("")}</span>` : ""
            }</span>
            ${x.task.url ? `<a class="meta" href="${esc(x.task.url)}" target="_blank" rel="noreferrer">open</a>` : ""}
          </label>`,
          )
          .join("")}
      </section>`,
      )
      .join("")}
    ${
      built.extra.length
        ? `<section class="up-group"><div class="sp-group-head"><h3>Also from stand-up</h3><span class="meta">matched no ticket</span></div>
        ${built.extra.map((e, i) => `<label class="up-item">${check(`extra:${i}`)}<span>@${esc(upsuHandle({ username: e.who }))} – ${esc(e.section)}: ${esc(e.text)}</span></label>`).join("")}</section>`
        : ""
    }
    ${
      built.blockers.length
        ? `<section class="up-group"><div class="sp-group-head"><h3>Blockers</h3></div>
        ${built.blockers.map((b, i) => `<label class="up-item su-bad">${check(`blocker:${i}`)}<span>@${esc(upsuHandle({ username: b.who }))} – ${esc(b.text)}</span></label>`).join("")}</section>`
        : ""
    }
    ${
      built.changes.length
        ? `<section class="up-group"><div class="sp-group-head"><h3>Changes to production</h3><span class="meta">from the changelog sheet</span></div>
        ${built.changes.map((e) => `<label class="up-item">${check(`change:${e.row}`)}<span>${esc(changeLine(e))}</span>${e.testLink ? `<a class="meta" href="${esc(e.testLink)}" target="_blank" rel="noreferrer">test</a>` : ""}</label>`).join("")}</section>`
        : ""
    }
    ${changelogNote(report.detail?.changelog)}`;
}

/** The Update + Stand-up text, then the production changes. */
function upsuText(built) {
  return [standupUpdateText(built, upsuHandle, upsu.excluded), changesText(built.changes ?? [], upsu.excluded)].filter(Boolean).join("\n\n");
}

document.addEventListener("change", (event) => {
  const key = event.target.dataset?.upsuKey;
  if (!key || !upsu.built) return;
  if (event.target.checked) upsu.excluded.delete(key);
  else upsu.excluded.add(key);
  document.querySelector("[data-upsu-text]").value = upsuText(upsu.built);
});

document.addEventListener("click", async (event) => {
  if (!event.target.closest("[data-copy-upsu]")) return;
  const note = document.querySelector('[data-copy-note="upsu"]');
  try {
    await navigator.clipboard.writeText(document.querySelector("[data-upsu-text]").value);
    note.textContent = "Copied.";
  } catch {
    note.textContent = "The browser would not copy. Select the text and copy it by hand.";
  }
});

/* --------------------------------- ideation ---------------------------------
   Each sprint ticket judged, with the root cause and three other approaches. Worked out
   by one Claude call on the server, only when the button is pressed; this draws the
   stored answer and polls while a new one runs. */

const IDEATION_VERDICTS = [
  { id: "unsuccessful", label: "Unsuccessful", tone: "bad" },
  { id: "successful", label: "Successful", tone: "good" },
  { id: "too_early", label: "Too early to call", tone: "" },
];
const ideation = { latest: null, status: null, loaded: false, polling: null, error: null };

async function loadIdeation() {
  const res = await fetch(`${FN}/ideation`).then((r) => r.json()).catch(() => null);
  ideation.loaded = true;
  if (res) {
    ideation.latest = res.latest;
    ideation.status = res.status;
  }
  renderIdeation();
  if (ideation.status?.running) pollIdeation();
}

function pollIdeation() {
  if (ideation.polling) return;
  ideation.polling = setInterval(async () => {
    const res = await fetch(`${FN}/ideation`).then((r) => r.json()).catch(() => null);
    if (!res) return;
    ideation.latest = res.latest;
    ideation.status = res.status;
    if (!res.status?.running) {
      clearInterval(ideation.polling);
      ideation.polling = null;
    }
    renderIdeation();
  }, 5000);
}

function ideationCard(t) {
  const verdict = IDEATION_VERDICTS.find((v) => v.id === t.verdict);
  const who = t.assignees?.length ? t.assignees : t.owner ?? [];
  return `<article class="ix-card ix-${esc(t.verdict)}">
    <div class="ix-head">
      ${t.url ? `<a class="ix-name" href="${esc(t.url)}" target="_blank" rel="noreferrer">${esc(t.name)}</a>` : `<span class="ix-name">${esc(t.name)}</span>`}
      <span class="chip ${verdict?.tone ?? ""}">${esc(verdict?.label ?? t.verdict)}</span>
      <span class="chip">${esc(t.status)}</span>
    </div>
    <p class="meta">${esc(t.bigSwing ?? "No Big Swing")}${who.length ? ` · ${esc(who.map((n) => String(n).split(/\s+/)[0]).join(", "))}` : ""}</p>
    <p><strong>Why.</strong> ${esc(t.rootCause)}</p>
    ${t.evidence ? `<p class="meta"><strong>Evidence.</strong> ${esc(t.evidence)}</p>` : ""}
    <ol class="ix-ideas">${t.ideas.map((i) => `<li><strong>${esc(i.title)}.</strong> ${esc(i.how)}</li>`).join("")}</ol>
  </article>`;
}

function renderIdeation() {
  const root = $("ideation");
  if (!root) return;
  if (!ideation.loaded) {
    root.innerHTML = `<p class="sub">Loading…</p>`;
    return;
  }
  const { latest, status } = ideation;
  const running = Boolean(status?.running);
  const failed = status?.state === "failed" && !running;
  const tickets = latest?.tickets ?? [];
  const counts = Object.fromEntries(IDEATION_VERDICTS.map((v) => [v.id, tickets.filter((t) => t.verdict === v.id).length]));

  root.innerHTML = `
    <div class="bar up-bar">
      <button type="button" id="ideation-run"${running ? " disabled" : ""}>${running ? "Analyzing…" : latest ? "Run again" : "Analyze the sprint"}</button>
      <span class="meta">${
        running
          ? `Started ${esc(new Date(status.startedAt).toLocaleTimeString())}. Reading every ticket and its comments, then one call to Claude; usually a few minutes.`
          : latest
            ? `Last run ${esc(new Date(latest.generatedAt).toLocaleString())}, on the readout pulled ${esc(latest.dateKey ?? "")}.`
            : "Not run yet."
      }</span>
    </div>
    ${failed ? `<div class="missing">The last run failed. ${esc(status.error ?? "")}</div>` : ""}
    ${ideation.error ? `<div class="missing">${esc(ideation.error)}</div>` : ""}
    ${latest && latest.readStandups === false ? `<p class="meta">Stand-ups could not be read from Slack at the time, so they were left out.</p>` : ""}
    ${latest && latest.readTicketDetail === false ? `<p class="meta">ClickUp could not be read at the time, so this used only the last comment on each ticket.</p>` : ""}
    ${
      tickets.length
        ? `<p class="meta">${IDEATION_VERDICTS.map((v) => `${esc(counts[v.id])} ${esc(v.label.toLowerCase())}`).join(" · ")}</p>
      ${IDEATION_VERDICTS.filter((v) => counts[v.id])
        .map(
          (v) => `<section class="up-group">
          <div class="sp-group-head"><h3>${esc(v.label)}</h3><span class="meta">${esc(plural(counts[v.id], "ticket", "tickets"))}</span></div>
          ${tickets.filter((t) => t.verdict === v.id).map(ideationCard).join("")}
        </section>`,
        )
        .join("")}`
        : ""
    }
    ${latest?.missing?.length ? `<p class="meta">No usable answer came back for: ${esc(latest.missing.map((m) => m.name).join(", "))}. Run again to retry.</p>` : ""}`;
}

document.addEventListener("click", async (event) => {
  const button = event.target.closest("#ideation-run");
  if (!button) return;
  button.disabled = true;
  ideation.error = null;
  const res = await fetch(`${FN}/ideation`, { method: "POST" }).catch((err) => ({ ok: false, json: async () => ({ reason: err.message }) }));
  const body = await res.json().catch(() => ({}));
  if (res.ok || res.status === 409) {
    ideation.status = { state: "running", startedAt: body.startedAt ?? body.status?.startedAt ?? new Date().toISOString(), running: true };
    pollIdeation();
  } else {
    ideation.error = `Could not start the analysis. ${body.reason ?? body.error ?? ""}`;
  }
  renderIdeation();
});

/* ------------------------------- daily speech -------------------------------
   The day's storyline for the team: a headline, three beats and a close. Written by one
   Claude call on the server, only when the button is pressed; every figure in it was
   checked against the data, and any it could not find is listed above the speech. */

const speech = { latest: null, status: null, celebrated: {}, loaded: false, polling: null, error: null, notes: [], notesFrom: null, notesError: null, draft: "" };

async function loadDayNotes() {
  const res = await fetch(`${FN}/day-notes`).then((r) => r.json()).catch(() => null);
  if (res?.notes) {
    speech.notes = res.notes;
    speech.notesFrom = res.from;
  }
}

/** The notes box: what came in today, from other teams or anywhere. The next speech reads all of it. */
function notesSection() {
  const { notes, latest } = speech;
  const newer = latest ? notes.filter((n) => n.at > latest.generatedAt).length : 0;
  const from = speech.notesFrom ? new Date(`${speech.notesFrom}T12:00:00`).toLocaleDateString(undefined, { weekday: "long" }) : "the previous working day";
  return `<section class="ds-notes">
    <div class="sp-group-head"><h3>Notes from the day</h3><span class="meta">${esc(plural(notes.length, "note", "notes"))} since ${esc(from)}, all read by the next speech</span></div>
    <textarea id="ds-note-text" rows="3" placeholder="Paste a Slack message, a meeting takeaway, an ask from another team…">${esc(speech.draft)}</textarea>
    <div class="bar"><button type="button" id="ds-note-add">Add note</button>${speech.notesError ? `<span class="meta bad">${esc(speech.notesError)}</span>` : ""}${newer ? `<span class="meta">${esc(plural(newer, "note", "notes"))} added since the speech below was written. Write a new one to use ${newer === 1 ? "it" : "them"}.</span>` : ""}</div>
    ${
      notes.length
        ? `<ul class="ds-note-list">${[...notes]
            .reverse()
            .map(
              (n) => `<li><span class="meta">${esc(new Date(n.at).toLocaleString(undefined, { weekday: "short", hour: "numeric", minute: "2-digit" }))}</span> ${n.source?.via?.startsWith("slack") ? `<span class="meta">· from Slack</span>` : ""}${n.source?.link ? ` <a href="${esc(n.source.link)}" target="_blank" rel="noreferrer">Open</a>` : ""} <button type="button" class="ghost ds-note-del" data-id="${esc(n.id)}" data-date="${esc(n.dateKey)}" aria-label="Remove note">Remove</button><div class="ds-xf-text">${esc(n.text)}</div></li>`,
            )
            .join("")}</ul>`
        : ""
    }
  </section>`;
}

async function loadSpeech() {
  const [res] = await Promise.all([fetch(`${FN}/speech`).then((r) => r.json()).catch(() => null), loadDayNotes()]);
  speech.loaded = true;
  if (res) {
    speech.latest = res.latest;
    speech.status = res.status;
    speech.celebrated = res.celebrated ?? speech.celebrated;
  }
  renderSpeech();
  if (speech.status?.running) pollSpeech();
}

function pollSpeech() {
  if (speech.polling) return;
  speech.polling = setInterval(async () => {
    const res = await fetch(`${FN}/speech`).then((r) => r.json()).catch(() => null);
    if (!res) return;
    speech.latest = res.latest;
    speech.status = res.status;
    speech.celebrated = res.celebrated ?? speech.celebrated;
    if (!res.status?.running) {
      clearInterval(speech.polling);
      speech.polling = null;
    }
    renderSpeech();
  }, 4000);
}

function renderSpeech() {
  if (summary.edited == null) renderSummary(); // the Daily summary reads the wins
  const root = $("speech");
  if (!root) return;
  if (!speech.loaded) {
    root.innerHTML = `<p class="sub">Loading…</p>`;
    return;
  }
  const { latest, status } = speech;
  const running = Boolean(status?.running);
  const failed = status?.state === "failed" && !running;
  const stale = latest?.dateKey && state.report?.dateKey && latest.dateKey !== state.report.dateKey;
  const missed = latest ? [!latest.readStandups && "stand-ups", !latest.readImpact && "the Impact record", !latest.readStore && "store numbers", latest.readChangelog === false && "the changelog sheet"].filter(Boolean) : [];

  root.innerHTML = `
    <div class="bar up-bar">
      <button type="button" id="speech-run"${running ? " disabled" : ""}>${running ? "Writing…" : latest ? "Write a new one" : "Write today's wins"}</button>
      ${latest ? `<button type="button" class="ghost" id="speech-copy">Copy</button>` : ""}
      <span class="tp-mode" role="group" aria-label="Layout">${SPEECH_MODES.map(([id, label]) => `<button type="button" class="sm${speechMode === id ? "" : " ghost"}" data-speech-mode="${id}" aria-pressed="${speechMode === id}">${esc(label)}</button>`).join("")}</span>
      <span class="meta" data-copy-note="speech">${
        running
          ? `Started ${esc(new Date(status.startedAt).toLocaleTimeString())}. Reading the sprint, stand-ups, notes and the changelog, then one call to Claude to rank the wins; usually under a minute.`
          : latest
            ? `Written ${latest.trigger === "morning" ? "automatically after the 8 AM readout, " : ""}${esc(new Date(latest.generatedAt).toLocaleString())}, from the readout pulled ${esc(latest.dateKey ?? "")}.${latest.trigger === "morning" ? " Add notes and write a new one to fold them in." : ""}`
            : "Not written yet."
      }</span>
    </div>
    ${failed ? `<div class="missing">The last run failed. ${esc(status.error ?? "")}</div>` : ""}
    ${speech.error ? `<div class="missing">${esc(speech.error)}</div>` : ""}
    ${stale ? `<p class="meta">This was written from the ${esc(latest.dateKey)} readout. Today's is ${esc(state.report.dateKey)}: write a new one.</p>` : ""}
    ${
      latest?.unverified?.length
        ? `<div class="missing"><strong>Check before you say it.</strong> ${esc(plural(latest.unverified.length, "figure", "figures"))} in this speech could not be found in the data: ${esc(latest.unverified.join(", "))}. Cut or correct ${latest.unverified.length === 1 ? "it" : "them"}, or write a new one.</div>`
        : ""
    }
    ${missed.length ? `<p class="meta">Not available when this was written: ${esc(missed.join(", "))}.</p>` : ""}
    ${(latest?.xf?.notes ?? []).map((n) => `<div class="missing">${esc(n)}</div>`).join("")}
    ${speechColumns(latest)}`;
}

/* Daily wins in three columns (Alex, 2026-11-20): the wins, the work in progress, then XF
   asks and requirements with ideas toward the bottom. On a narrow screen, tabs switch
   between the three. */
const SPEECH_TABS = [["wins", "Daily wins"], ["progress", "In progress"], ["xf", "XF asks + ideas"]];
let speechTab = (() => {
  try {
    return localStorage.getItem("speechTab") || "wins";
  } catch {
    return "wins";
  }
})();

function speechColumns(latest) {
  const tasks = (state.report?.detail?.clickup?.tasks ?? []).filter((t) => !t.archived && t.bucket === "inProgress");
  const xf = [...(latest?.xf?.items ?? []), ...(slackTodo.data?.lists ?? [])];
  const ideas = xf.filter((i) => isIdea(i.text)).length;
  const counts = { wins: latest?.wins ? latest.wins.filter((w) => !(speech.celebrated ?? {})[w.key]).length : null, progress: tasks.length, xf: xf.length };
  const col = (id, body) => `<div class="ds-col${speechTab === id ? " on" : ""}" data-speech-col="${id}" role="tabpanel">${body}</div>`;
  const tabs = `<div class="ds-tabs" role="tablist">${SPEECH_TABS.map(
    ([id, label]) => `<button type="button" role="tab" class="ds-tab${speechTab === id ? " on" : ""}" aria-selected="${speechTab === id}" data-speech-tab="${id}">${esc(label)}${counts[id] != null ? ` <span class="ds-count">${esc(counts[id])}</span>` : ""}</button>`,
  ).join("")}</div>`;
  if (speechMode === "points")
    return `${tabs}
    <div class="ds-cols tp">
      ${col("wins", pointsWins(latest))}
      ${col("progress", pointsProgress(tasks))}
      ${col("xf", pointsXf(latest?.xf))}
    </div>`;
  return `${tabs}
    <div class="ds-cols">
      ${col(
        "wins",
        `<h3 class="ds-col-head">Daily wins</h3>
        ${latest ? winsList(latest) : `<p class="meta">Not written yet. Press Write today's wins.</p>`}
        ${
          latest?.facts?.length
            ? `<details class="ds-facts"><summary>What it rests on (${esc(latest.facts.length)})</summary><ul>${latest.facts
                .map((f) => `<li>${esc(f.claim)} <span class="meta">· ${esc(f.source)}</span></li>`)
                .join("")}</ul></details>`
            : ""
        }`,
      )}
      ${col("progress", inProgressSection(tasks))}
      ${col("xf", `${xfSection(latest?.xf, ideas)}<article class="ds-speech dw ds-card">${notesSection()}</article>`)}
    </div>`;
}

document.addEventListener("click", (event) => {
  const b = event.target.closest("[data-speech-tab]");
  if (!b) return;
  speechTab = b.dataset.speechTab;
  try {
    localStorage.setItem("speechTab", speechTab);
  } catch {}
  document.querySelectorAll("[data-speech-tab]").forEach((t) => {
    t.classList.toggle("on", t === b);
    t.setAttribute("aria-selected", String(t === b));
  });
  document.querySelectorAll("[data-speech-col]").forEach((c) => c.classList.toggle("on", c.dataset.speechCol === speechTab));
});

/* ------------------------------- starred wins -------------------------------
   Alex grades a win A+, A or A- from the Daily wins list and it is kept for good under
   Kudos › Starred wins, by week or month of completion (src/store/starred-wins.js).
   Starring does not take a win off Daily wins; only Called out does. */

const STAR_GRADES = ["A+", "A", "A-"];
const starred = {
  items: {},
  loaded: false,
  error: null,
  by: (() => {
    try {
      return localStorage.getItem("starredBy") || "week";
    } catch {
      return "week";
    }
  })(),
};

async function loadStarred() {
  const res = await fetch(`${FN}/starred-wins`).then((r) => r.json()).catch(() => null);
  starred.loaded = true;
  if (res?.items) starred.items = res.items;
  else starred.error = res?.error ?? "Could not read the starred wins.";
  renderStarred();
  if (speech.loaded) renderSpeech();
}

/** A+ / A / A- on a win; the grade it has is filled in, pressing it again unstars. */
function starControl(w) {
  const now = starred.items[w.key]?.grade ?? null;
  return `<span class="st-ctl" title="Star this win for Kudos › Starred wins. It stays here until you tick Called out.">${now ? "★" : "☆"}${STAR_GRADES.map(
    (g) => `<button type="button" class="st-g${now === g ? " on" : ""}" data-star-key="${esc(w.key)}" data-star-grade="${esc(g)}" aria-pressed="${now === g}">${esc(g)}</button>`,
  ).join("")}</span>`;
}

async function postStar(body) {
  const res = await fetch(`${FN}/starred-wins`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).catch(() => null);
  const out = await res?.json().catch(() => ({}));
  if (!res?.ok) return alert(`Not saved: ${out?.error ?? "could not reach the server"}`);
  starred.items = out.items ?? starred.items;
  renderStarred();
  if (speech.loaded) renderSpeech();
}

document.addEventListener("click", async (event) => {
  const b = event.target.closest("[data-star-grade]");
  if (b) {
    const key = b.dataset.starKey;
    const grade = b.dataset.starGrade;
    b.disabled = true;
    if (starred.items[key]?.grade === grade) return postStar({ unstar: key });
    const win = speech.latest?.wins?.find((w) => w.key === key) ?? starred.items[key];
    if (!win) return alert("That win is no longer on the list.");
    return postStar({ win, grade });
  }
  const un = event.target.closest("[data-unstar]");
  if (un) return postStar({ unstar: un.dataset.unstar });
  const by = event.target.closest("[data-starred-by]");
  if (by) {
    starred.by = by.dataset.starredBy;
    try {
      localStorage.setItem("starredBy", starred.by);
    } catch {}
    renderStarred();
  }
});

function renderStarred() {
  const root = $("starred");
  if (!root) return;
  if (!starred.loaded) {
    root.innerHTML = `<p class="sub">Loading…</p>`;
    return;
  }
  const items = Object.values(starred.items);
  const groups = groupStarred(items, starred.by);
  const tally = (list) => STAR_GRADES.map((g) => [g, list.filter((i) => i.grade === g).length]).filter(([, n]) => n).map(([g, n]) => `${n} ${g}`).join(" · ");
  const row = (it, n) => {
    const done = it.completedAt ? new Date(it.completedAt).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" }) : "";
    return `<li class="tp-row">
      <span class="st-badge st-${esc(it.grade.replace("+", "p").replace("-", "m"))}">${esc(it.grade)}</span>
      <div class="tp-body">
        <div class="tp-title">${tpLink(it.title, it.url)}</div>
        ${it.why ? `<div class="tp-line">${esc(oneLine(it.why, 200))}</div>` : ""}
        <div class="tp-meta">${[it.kudos?.length ? `👏 ${esc(it.kudos.map((k) => k.name.split(/\s+/)[0]).join(", "))}` : it.who?.length ? esc(it.who.map((x) => x.split(/\s+/)[0]).join(", ")) : "", it.rock ? esc(it.rock) : "", done ? `completed ${esc(done)}` : ""].filter(Boolean).join(" · ")}${starControl(it)}</div>
      </div>
      <button type="button" class="sm ghost" data-unstar="${esc(it.key)}" title="Take it off Starred wins">Remove</button>
    </li>`;
  };
  root.innerHTML = `
    <div class="bar up-bar">
      <span class="tp-mode" role="group" aria-label="Group by">${[["week", "By week"], ["month", "By month"]].map(([id, label]) => `<button type="button" class="sm${starred.by === id ? "" : " ghost"}" data-starred-by="${id}" aria-pressed="${starred.by === id}">${esc(label)}</button>`).join("")}</span>
      <span class="meta">${esc(plural(items.length, "starred win", "starred wins"))}${items.length ? ` · ${esc(tally(items))}` : ""}</span>
    </div>
    ${starred.error ? `<div class="missing">${esc(starred.error)}</div>` : ""}
    ${
      groups.length
        ? groups
            .map(
              (g) => `<article class="ds-speech dw ds-card tp-card">
            <p class="ds-card-head">${esc(g.label)} <span class="meta">${esc(tally(g.items))}</span></p>
            <ol class="tp-list">${g.items.map((it, i) => row(it, i + 1)).join("")}</ol>
          </article>`,
            )
            .join("")
        : `<p class="meta">Nothing starred yet. On Post/Speak › 4. Speak, press A+, A or A- on a win to keep it here.</p>`
    }`;
}

/* Talking points (Alex, 2026-11-20: "formatted a different way... so its easier to just hit
   the top points in each section"). Each item is one line to say: the name, the one sentence
   that matters, who to thank or who owns it. The top five per section show; the rest fold.
   Full detail keeps the cards with every tag and quick action. */
const SPEECH_MODES = [["points", "Talking points"], ["full", "Full detail"]];
let speechMode = (() => {
  try {
    return localStorage.getItem("speechMode") || "points";
  } catch {
    return "points";
  }
})();
const TP_TOP = 5;

document.addEventListener("click", (event) => {
  const b = event.target.closest("[data-speech-mode]");
  if (!b) return;
  speechMode = b.dataset.speechMode;
  try {
    localStorage.setItem("speechMode", speechMode);
  } catch {}
  renderSpeech();
});

/** The first sentence, cut to a length you can say in one breath. */
function oneLine(text, max = 140) {
  const t = String(text ?? "").replace(/\s+/g, " ").trim();
  const first = t.match(/^.+?[.!?](?=\s|$)/)?.[0] ?? t;
  return first.length > max ? `${first.slice(0, max - 1).replace(/\s+\S*$/, "")}…` : first;
}

const tpLink = (text, url) => (url ? `<a href="${esc(url)}" target="_blank" rel="noreferrer">${esc(text)}</a>` : esc(text));

/** Top items, then the rest folded. */
function tpList(items, row, empty) {
  if (!items.length) return `<p class="meta tp-empty">${esc(empty)}</p>`;
  const top = items.slice(0, TP_TOP);
  const rest = items.slice(TP_TOP);
  return `<ol class="tp-list">${top.map((x, i) => row(x, i + 1)).join("")}</ol>${
    rest.length ? `<details class="tp-more"><summary>${esc(rest.length)} more</summary><ol class="tp-list" start="${TP_TOP + 1}">${rest.map((x, i) => row(x, TP_TOP + i + 1)).join("")}</ol></details>` : ""
  }`;
}

const tpRow = (n, title, line, meta, action = "") => `<li class="tp-row">
    <span class="dw-rank">${n}</span>
    <div class="tp-body"><div class="tp-title">${title}</div>${line ? `<div class="tp-line">${esc(line)}</div>` : ""}${meta ? `<div class="tp-meta">${meta}</div>` : ""}</div>
    ${action}
  </li>`;

const tpSection = (title, count, body) => `<article class="ds-speech dw ds-card tp-card"><p class="ds-card-head">${esc(title)}${count != null ? ` <span class="meta">${esc(count)}</span>` : ""}</p>${body}</article>`;

function pointsWins(latest) {
  if (!latest) return `<h3 class="ds-col-head">Daily wins</h3><p class="meta">Not written yet. Press Write today's wins.</p>`;
  if (!latest.wins) return `<h3 class="ds-col-head">Daily wins</h3>${winsList(latest)}`;
  const called = speech.celebrated ?? {};
  const open = latest.wins.filter((w) => !called[w.key]);
  const row = (w, n) =>
    tpRow(
      n,
      tpLink(w.title, w.url),
      oneLine(w.why),
      [w.kudos?.length ? `👏 ${esc(w.kudos.map((k) => k.name.split(/\s+/)[0]).join(", "))}` : "", w.rock ? esc(w.rock) : ""].filter(Boolean).join(" · ") + starControl(w),
      `<button type="button" class="sm ghost dw-check" data-win-call="${esc(w.key)}" title="Tick once you've said it">Called out</button>`,
    );
  return `<h3 class="ds-col-head">Daily wins</h3>
    <article class="ds-speech dw ds-card tp-card"><p class="ds-headline">${esc(latest.headline)}</p>${
      open.length ? tpList(open, row, "") : `<p class="sub mv-clear">✓ Every win so far has been called out.</p>`
    }</article>`;
}

function pointsProgress(tasks) {
  const rank = (t) => {
    const st = String(t.status ?? "").toLowerCase();
    return PROGRESS_ORDER.includes(st) ? PROGRESS_ORDER.indexOf(st) : PROGRESS_ORDER.length;
  };
  const sorted = [...tasks].sort((a, b) => rank(a) - rank(b));
  const row = (t, n) => {
    const who = (t.assignees ?? []).map((u) => String(u.username ?? "").split(/\s+/)[0]).filter(Boolean);
    return tpRow(n, tpLink(t.plainName ?? t.name, t.url), "", [`<span class="tp-status">${esc(t.status ?? "")}</span>`, esc(who.join(", ") || "no assignee"), t.bigSwing?.label ? esc(t.bigSwing.label) : ""].filter(Boolean).join(" · "));
  };
  return `<h3 class="ds-col-head">In progress</h3>
    ${tpSection("Furthest along first", tasks.length, tpList(sorted, row, state.report ? "Nothing in progress on the sprint." : "Loading the readout…"))}`;
}

function pointsXf(xf) {
  if (!slackTodo.data && !slackTodo.loading && !slackTodo.error) loadSlackTodos();
  const ecom = slackTodo.data?.lists ?? [];
  const items = xf?.items ?? [];
  const asks = items.filter((i) => !isIdea(i.text));
  const ideas = items.filter((i) => isIdea(i.text));
  const ecomRow = (i, n) => {
    const late = i.due && i.due < todayIso();
    return tpRow(
      n,
      tpLink(oneLine(i.text, 110), i.url),
      "",
      [esc(i.owner ? String(i.owner).split(/\s+/)[0] : "no assignee"), i.due ? `${late ? "was due" : "due"} ${esc(slDate(i.due))}` : "no due date"].join(" · "),
      `<button type="button" class="sm ghost dw-check" data-sl-complete="${esc(i.key)}" title="${i.source === "clickup" ? "Sets it to complete in ClickUp" : "Ticks it done in your Slack List"}. Full detail has the other actions.">Complete</button>`,
    );
  };
  const xfRow = (i, n) => tpRow(n, tpLink(i.from, i.url), oneLine(i.text), esc(i.where));
  return `<h3 class="ds-col-head">XF asks + requirements</h3>
    ${tpSection("ECOM list", slackTodo.data ? ecom.length : "…", slackTodo.error ? `<p class="meta">Slack could not be read: ${esc(slackTodo.error)}</p>` : !slackTodo.data ? `<p class="meta">Reading your ECOM list in Slack…</p>` : tpList(ecom, ecomRow, "Nothing open."))}
    ${tpSection("From other teams", asks.length, tpList(asks, xfRow, xf ? "No asks." : "Read when the wins are written."))}
    ${tpSection("Ideas", ideas.length, tpList(ideas, xfRow, "None."))}`;
}

const PROGRESS_ORDER = ["ready for deploy", "qa", "vqa", "in review", "in-progress", "in progress", "blocked"];

/** Sprint tickets in flight, from the latest readout: furthest along first. One card per
    status, in the same card design as Daily wins. */
function inProgressSection(tasks) {
  const byStatus = new Map();
  for (const t of tasks) {
    const st = String(t.status ?? "").toLowerCase();
    if (!byStatus.has(st)) byStatus.set(st, []);
    byStatus.get(st).push(t);
  }
  const rank = (st) => (PROGRESS_ORDER.includes(st) ? PROGRESS_ORDER.indexOf(st) : PROGRESS_ORDER.length);
  const groups = [...byStatus.entries()].sort((a, b) => rank(a[0]) - rank(b[0]) || a[0].localeCompare(b[0]));
  const when = state.report?.generatedAt ? new Date(state.report.generatedAt).toLocaleString(undefined, { weekday: "short", hour: "numeric", minute: "2-digit" }) : null;
  const row = (t, n) => {
    const who = (t.assignees ?? []).map((u) => String(u.username ?? "").split(/\s+/)[0]).filter(Boolean);
    return `<li class="dw-win">
      <span class="dw-rank">${n}</span>
      <div class="dw-body">
        <div class="dw-title">${t.url ? `<a href="${esc(t.url)}" target="_blank" rel="noreferrer">${esc(t.plainName ?? t.name)}</a>` : esc(t.plainName ?? t.name)}</div>
        <div class="dw-tags">${t.bigSwing?.label ? `<span class="dw-tag dw-rock">${esc(t.bigSwing.label)}</span>` : ""}${who.length ? `<span class="dw-tag">${esc(who.join(", "))}</span>` : `<span class="dw-tag dw-carry">no assignee</span>`}</div>
      </div>
      <span></span>
    </li>`;
  };
  return `<h3 class="ds-col-head">In progress</h3>
    <p class="meta">${esc(plural(tasks.length, "sprint ticket", "sprint tickets"))} in flight, furthest along first${when ? `, from ClickUp as pulled ${esc(when)}` : ""}.</p>
    ${
      tasks.length
        ? groups
            .map(([st, ts]) => `<article class="ds-speech dw ds-card">
              <p class="ds-card-head">${esc(st)} <span class="meta">${esc(ts.length)}</span></p>
              <ol class="dw-list">${ts.map((t, i) => row(t, i + 1)).join("")}</ol>
            </article>`)
            .join("")
        : `<article class="ds-speech dw ds-card"><p class="meta">${state.report ? "Nothing in progress on the sprint." : "Loading the readout…"}</p></article>`
    }`;
}

/** An ECOM list row as a Daily wins card item, with the same quick actions as Today's moves. */
function ecomCardRow(i, n) {
  const k = esc(i.key);
  const late = i.due && i.due < todayIso();
  const open = slackTodo.open?.key === i.key ? slackTodo.open.what : null;
  return `<li class="dw-win sl-card">
    <span class="dw-rank">${n}</span>
    <div class="dw-body">
      <div class="dw-title">${esc(i.text)}</div>
      <div class="dw-tags">
        ${i.owner ? `<span class="dw-tag">${esc(String(i.owner).split(/\s+/)[0])}</span>` : `<span class="dw-tag dw-carry">no assignee</span>`}
        ${i.checkIn ? `<span class="dw-tag">check in ${esc(slDate(i.checkIn))}</span>` : ""}
        ${i.due ? `<span class="dw-tag${late ? " dw-carry" : ""}">${late ? "was due" : "due"} ${esc(slDate(i.due))}</span>` : `<span class="dw-tag">no due date</span>`}
      </div>
      <div class="sl-mini">
        <button type="button" class="link-btn" data-sl-open="nudge" data-sl-key="${k}">Nudge</button>
        <button type="button" class="link-btn" data-sl-open="due" data-sl-key="${k}">Due date</button>
        <button type="button" class="link-btn" data-sl-open="checkIn" data-sl-key="${k}">Check-in</button>
        <button type="button" class="link-btn" data-sl-open="assignee" data-sl-key="${k}">Assignee</button>
        <button type="button" class="link-btn" data-sl-dismiss="${k}" title="Hide it here for today. Nothing changes in Slack.">Dismiss today</button>
      </div>
      ${open ? `<div class="sl-panel">${slackPanel(i, open)}</div>` : ""}
    </div>
    <button type="button" class="sm dw-check" data-sl-complete="${k}" title="Ticks it done in your Slack List, so it leaves the open list. The row is not deleted.">Complete</button>
  </li>`;
}

/** An XF item that floats an idea rather than asking for something: by its wording, nothing more. */
const IDEA = /\b(ideas?|what if|could we|we could|maybe we|how about|suggest(ion|ing)?|brainstorm|would be (cool|nice|great|fun)|wonder if|thinking about|thought:)/i;
const isIdea = (text) => IDEA.test(String(text ?? ""));

/** The wins not yet called out, as text to paste in Slack or send up; an old speech as it was. */
function winsCopyText(latest) {
  if (!latest?.wins) return latest?.text ?? "";
  const called = speech.celebrated ?? {};
  const lines = [latest.headline, ""];
  latest.wins.filter((w) => !called[w.key]).forEach((w, i) => {
    lines.push(`${i + 1}. ${w.title}${w.rock ? ` (${w.rock})` : ""}`);
    if (w.why) lines.push(`   ${w.why}`);
    if (w.kudos?.length) lines.push(`   Kudos: ${w.kudos.map((k) => `${k.name.split(/\s+/)[0]} for ${k.for}`).join("; ")}`);
  });
  if (latest.close) lines.push("", latest.close);
  return lines.join("\n");
}

/** "Tue" for a date, or "today". */
function winDay(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  return d.toDateString() === new Date().toDateString() ? "today" : d.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
}

/**
 * The sprint's wins, most important first: why each matters and who to thank for which
 * part. Tick "Called out" once said; anything not ticked carries over to tomorrow's list.
 */
function winsList(latest) {
  if (!latest.wins) return `<p class="meta">This was written in the old speech format. Press Write a new one for the ranked wins list.</p>`;
  const called = speech.celebrated ?? {};
  const open = latest.wins.filter((w) => !called[w.key]);
  const done = latest.wins.filter((w) => called[w.key]);
  const today = new Date().toDateString();
  const row = (w, n) => {
    const carried = w.carried || (w.firstSeen && new Date(w.firstSeen).toDateString() !== today);
    const isCalled = Boolean(called[w.key]);
    return `<li class="dw-win${isCalled ? " dw-called" : ""}">
      <span class="dw-rank">${n ?? "✓"}</span>
      <div class="dw-body">
        <div class="dw-title">${w.url ? `<a href="${esc(w.url)}" target="_blank" rel="noreferrer">${esc(w.title)}</a>` : esc(w.title)}</div>
        <div class="dw-tags">
          ${w.rock ? `<span class="dw-tag dw-rock">${esc(w.rock)}</span>` : ""}
          <span class="dw-tag">${esc(w.stage)}</span>
          ${carried && !isCalled ? `<span class="dw-tag dw-carry" title="Not called out yet">carried over since ${esc(winDay(w.firstSeen))}</span>` : ""}
        </div>
        ${w.why ? `<p class="dw-why">${esc(w.why)}</p>` : ""}
        ${w.kudos?.length ? `<div class="dw-kudos">${w.kudos.map((k) => `<span class="dw-kudo">👏 <strong>${esc(k.name.split(/\s+/)[0])}</strong> for ${esc(k.for.replace(/^for\s+/i, ""))}</span>`).join("")}</div>` : ""}
        ${starControl(w)}
      </div>
      <button type="button" class="${isCalled ? "ghost " : ""}sm dw-check" data-win-${isCalled ? "uncall" : "call"}="${esc(w.key)}">${isCalled ? "Undo" : "Called out"}</button>
    </li>`;
  };
  return `<article class="ds-speech dw">
      <p class="ds-headline">${esc(latest.headline)}</p>
      <p class="meta">${esc(plural(open.length, "win", "wins"))} to celebrate, most important first. Tick <strong>Called out</strong> once you've said it; anything not ticked carries over to tomorrow.</p>
      ${open.length ? `<ol class="dw-list">${open.map((w, i) => row(w, i + 1)).join("")}</ol>` : `<p class="sub mv-clear">✓ Every win so far has been called out.</p>`}
      ${latest.close ? `<p class="ds-close">${esc(latest.close)}</p>` : ""}
    </article>
    ${done.length ? `<details class="ds-facts"><summary>Called out (${esc(done.length)})</summary><ol class="dw-list">${done.map((w) => row(w, null)).join("")}</ol></details>` : ""}`;
}

document.addEventListener("click", async (event) => {
  const b = event.target.closest("[data-win-call], [data-win-uncall]");
  if (!b) return;
  const key = b.dataset.winCall ?? b.dataset.winUncall;
  const body = b.dataset.winCall ? { called: key } : { uncalled: key };
  b.disabled = true;
  const res = await fetch(`${FN}/speech`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const out = await res.json().catch(() => ({}));
  if (!res.ok) {
    b.disabled = false;
    return alert(`Not saved: ${out.error ?? `HTTP ${res.status}`}`);
  }
  speech.celebrated = out.celebrated ?? speech.celebrated;
  renderSpeech();
});

/** The cross-functional list the speech was written from, each item linked to where it was said. */
function xfSection(xf) {
  // Asks + requirements come from the ECOM Slack List (Alex, 2026-11-20); comments from
  // outside the team on sprint tickets follow, then ideas.
  if (!slackTodo.data && !slackTodo.loading && !slackTodo.error) loadSlackTodos();
  const ecom = slackTodo.data?.lists ?? [];
  const listNotes = (slackTodo.data?.notes ?? []).filter((n) => /list/i.test(n));
  const items = xf?.items ?? [];
  const since = xf?.since ? new Date(xf.since).toLocaleDateString(undefined, { weekday: "short", month: "numeric", day: "numeric" }) : "the previous working day";
  const asks = items.filter((i) => !isIdea(i.text));
  const ideas = items.filter((i) => isIdea(i.text));
  const xfRow = (i, n) => `<li class="dw-win">
      <span class="dw-rank">${n}</span>
      <div class="dw-body">
        <div class="dw-title">${i.url ? `<a href="${esc(i.url)}" target="_blank" rel="noreferrer">${esc(i.from)}</a>` : esc(i.from)}</div>
        <div class="dw-tags"><span class="dw-tag">${esc(i.how)} ${esc(i.to.map((x) => String(x).split(/\s+/)[0]).join(", "))}</span><span class="dw-tag">${esc(i.where)}</span><span class="dw-tag">${esc(new Date(i.at).toLocaleString(undefined, { weekday: "short", hour: "numeric", minute: "2-digit" }))}</span></div>
        <p class="dw-why">${esc(i.text)}</p>
      </div>
      <span></span>
    </li>`;
  const card = (title, count, body) => `<article class="ds-speech dw ds-card"><p class="ds-card-head">${esc(title)} <span class="meta">${esc(count)}</span></p>${body}</article>`;
  return `<h3 class="ds-col-head">XF asks + requirements</h3>
    ${card(
      "ECOM list",
      slackTodo.data ? ecom.length : "…",
      slackTodo.error
        ? `<p class="meta">Slack could not be read: ${esc(slackTodo.error)}</p>`
        : !slackTodo.data
          ? `<p class="meta">Reading your ECOM list in Slack…</p>`
          : `${ecom.length ? `<ol class="dw-list">${ecom.map((i, n) => ecomCardRow(i, n + 1)).join("")}</ol>` : `<p class="meta">Nothing open on the ECOM list.</p>`}${listNotes.map((n) => `<p class="meta bad">${esc(n)}</p>`).join("")}`,
    )}
    ${card("From other teams in ClickUp", asks.length, asks.length ? `<p class="meta">Comments on sprint tickets from outside the team since ${esc(since)}.</p><ol class="dw-list">${asks.map((i, n) => xfRow(i, n + 1)).join("")}</ol>` : `<p class="meta">${xf ? `No asks from outside the team since ${esc(since)}.` : "Read when the wins are written."}</p>`)}
    ${card("Ideas", ideas.length, ideas.length ? `<ol class="dw-list">${ideas.map((i, n) => xfRow(i, n + 1)).join("")}</ol>` : `<p class="meta">No ideas from outside the team in this window.</p>`)}`;
}

document.addEventListener("input", (event) => {
  if (event.target.id === "ds-note-text") speech.draft = event.target.value;
});

document.addEventListener("click", async (event) => {
  if (event.target.closest("#ds-note-add")) {
    const text = speech.draft.trim();
    if (!text) return;
    speech.notesError = null;
    const res = await fetch(`${FN}/day-notes`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text }) }).catch(() => null);
    const body = await res?.json().catch(() => ({}));
    if (res?.ok) speech.draft = "";
    else speech.notesError = `Not saved. ${body?.error ?? "Could not reach the server."}`;
    await loadDayNotes();
    renderSpeech();
    return;
  }
  const del = event.target.closest(".ds-note-del");
  if (del) {
    await fetch(`${FN}/day-notes`, { method: "DELETE", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: del.dataset.id, dateKey: del.dataset.date }) }).catch(() => null);
    await loadDayNotes();
    renderSpeech();
    return;
  }
  if (event.target.closest("#speech-copy")) {
    const note = document.querySelector('[data-copy-note="speech"]');
    try {
      await navigator.clipboard.writeText(winsCopyText(speech.latest));
      note.textContent = "Copied.";
    } catch {
      note.textContent = "The browser would not copy. Select the text and copy it by hand.";
    }
    return;
  }
  const button = event.target.closest("#speech-run");
  if (!button) return;
  button.disabled = true;
  speech.error = null;
  const res = await fetch(`${FN}/speech`, { method: "POST" }).catch((err) => ({ ok: false, json: async () => ({ reason: err.message }) }));
  const body = await res.json().catch(() => ({}));
  if (res.ok || res.status === 409) {
    speech.status = { state: "running", startedAt: body.startedAt ?? body.status?.startedAt ?? new Date().toISOString(), running: true };
    pollSpeech();
  } else {
    speech.error = `Could not start writing. ${body.reason ?? body.error ?? ""}`;
  }
  renderSpeech();
});

/* ---------------------------------- impact ----------------------------------
   Overall Impact (was Alex's Impact): the append-only record of what Alex and the team shipped, in themes.
   The server harvests and regroups it each working morning; this draws it and can start
   a pass on demand. */

const IMPACT_KIND = { ticket: "Ticket", test: "Test", rock: "Rock", build: "MOS build" };
// `open` holds the themes Alex has expanded. Everything starts collapsed, and the set
// survives the re-render every poll does, so an open theme stays open.
const impact = { ledger: null, status: null, loaded: false, polling: null, error: null, query: "", open: new Set() };

async function loadImpact() {
  const res = await fetch(`${FN}/impact`).then((r) => r.json()).catch(() => null);
  impact.loaded = true;
  if (res) {
    impact.ledger = res.ledger;
    impact.status = res.status;
  }
  renderImpact();
  if (impact.status?.running) pollImpact();
}

function pollImpact() {
  if (impact.polling) return;
  impact.polling = setInterval(async () => {
    const res = await fetch(`${FN}/impact`).then((r) => r.json()).catch(() => null);
    if (!res) return;
    impact.ledger = res.ledger;
    impact.status = res.status;
    if (!res.status?.running) {
      clearInterval(impact.polling);
      impact.polling = null;
    }
    renderImpact();
  }, 5000);
}

/** Every item id under a theme, at any depth. */
function impactIds(theme) {
  return [...(theme.itemIds ?? []), ...(theme.themes ?? []).flatMap(impactIds)];
}

/** Biggest themes first; "Not yet sorted" always last. */
function impactOrder(themes) {
  return [...(themes ?? [])].sort(
    (a, b) => (a.title === "Not yet sorted") - (b.title === "Not yet sorted") || impactIds(b).length - impactIds(a).length,
  );
}

/** Every theme id, at any depth, for expand all. */
function impactThemeIds(themes) {
  return (themes ?? []).flatMap((t) => [t.id, ...impactThemeIds(t.themes)]);
}

function impactItem(item) {
  const date = item.date ? new Date(item.date).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" }) : "";
  const who = (item.who ?? []).map((n) => String(n).split(/\s+/)[0]).join(", ");
  const facts = item.facts ?? {};
  const bits = [
    IMPACT_KIND[item.kind] ?? item.kind,
    item.kind === "test" ? (item.status === "concluded" ? "concluded" : "running") : null,
    facts.verdict && item.kind === "test" ? `verdict ${facts.verdict}` : null,
    facts.estMonthlyRevenueImpact != null ? `est. $${Number(facts.estMonthlyRevenueImpact).toLocaleString()}/mo (Intelligems)` : null,
    who || null,
    date || null,
  ].filter(Boolean);
  const name = item.url
    ? `<a href="${esc(item.url)}"${item.url.startsWith("#") ? "" : ` target="_blank" rel="noreferrer"`}>${esc(item.title)}</a>`
    : esc(item.title);
  const changes = item.kind === "build" && facts.changes?.length
    ? `<details class="im-changes"><summary class="meta">What changed</summary><ul>${facts.changes.map((c) => `<li>${esc(c)}</li>`).join("")}</ul></details>`
    : "";
  return `<li class="im-item"><span class="im-name">${name}</span> <span class="meta">${esc(bits.join(" · "))}</span>${changes}</li>`;
}

function impactMatches(item, q) {
  if (!q) return true;
  return [item.title, item.bigSwing, item.rock, ...(item.who ?? [])].some((v) => String(v ?? "").toLowerCase().includes(q));
}

function impactList(ids, items, q) {
  const rows = ids
    .map((id) => items[id])
    .filter((it) => it && impactMatches(it, q))
    .sort((a, b) => String(b.date ?? "").localeCompare(String(a.date ?? "")));
  return rows.length ? `<ul class="im-items">${rows.map(impactItem).join("")}</ul>` : "";
}

function impactTheme(theme, items, q, depth) {
  const ids = impactIds(theme);
  const shown = ids.filter((id) => items[id] && impactMatches(items[id], q));
  if (!shown.length) return "";
  const H = depth ? "h4" : "h3";
  const newest = Math.max(0, ...ids.map((id) => Date.parse(items[id]?.firstSeen ?? 0) || 0));
  const fresh = Date.now() - newest < 3 * 86_400_000;
  return `<details class="im-theme im-depth-${depth}" id="impact-${esc(theme.id)}" data-theme="${esc(theme.id)}"${q || impact.open.has(theme.id) ? " open" : ""}>
    <summary><${H}>${esc(theme.title)}</${H}><span class="meta">${esc(plural(ids.length, "item", "items"))}${fresh ? " · new this week" : ""}</span></summary>
    ${theme.summary ? `<p class="im-summary">${esc(theme.summary)}</p>` : ""}
    ${impactOrder(theme.themes).map((t) => impactTheme(t, items, q, depth + 1)).join("")}
    ${impactList(theme.itemIds ?? [], items, q)}
  </details>`;
}

function renderImpact() {
  const root = $("impact");
  if (!root) return;
  if (!impact.loaded) {
    root.innerHTML = `<p class="sub">Loading…</p>`;
    return;
  }
  const { ledger, status } = impact;
  const running = Boolean(status?.running);
  const items = ledger?.items ?? {};
  const themes = ledger?.themes ?? [];
  const all = Object.values(items);
  const count = (k) => all.filter((i) => i.kind === k).length;
  const lastRun = ledger?.runs?.[0];
  const q = impact.query.trim().toLowerCase();

  root.innerHTML = `
    <div class="bar up-bar">
      <button type="button" id="impact-run"${running ? " disabled" : ""}>${running ? "Working…" : ledger ? "Reorganize now" : "Build it now"}</button>
      ${themes.length ? `<button type="button" id="impact-expand" class="ghost">${impact.open.size ? "Collapse all" : "Expand all"}</button>` : ""}
      <input id="impact-filter" placeholder="Filter by title, person, rock or Big Swing" value="${esc(impact.query)}">
      <span class="meta">${
        running
          ? `Started ${esc(new Date(status.startedAt).toLocaleTimeString())}. Harvesting, then one call to Claude to regroup; usually a minute or two.`
          : ledger
            ? `Updated ${esc(new Date(ledger.updatedAt).toLocaleString())}${ledger.reorganizedAt ? `; last regrouped ${esc(new Date(ledger.reorganizedAt).toLocaleDateString())}` : ""}.`
            : "Not built yet. It builds itself each working morning at 9, or press the button."
      }</span>
    </div>
    ${status?.state === "failed" && !running ? `<div class="missing">The last pass failed. ${esc(status.error ?? "")}</div>` : ""}
    ${lastRun?.error ? `<p class="meta">Last pass: ${esc(lastRun.error)}</p>` : ""}
    ${impact.error ? `<div class="missing">${esc(impact.error)}</div>` : ""}
    ${
      all.length
        ? `<p class="meta">${esc(plural(all.length, "item", "items"))} in ${esc(plural(themes.length, "theme", "themes"))}: ${esc(
            [["ticket", "ticket", "tickets"], ["test", "test", "tests"], ["rock", "rock shipped", "rocks shipped"], ["build", "MOS build day", "MOS build days"]]
              .filter(([k]) => count(k))
              .map(([k, one, many]) => plural(count(k), one, many))
              .join(", "),
          )}. Recorded since ${esc(new Date(ledger.createdAt).toLocaleDateString())}.</p>
      ${ledger.changeNote ? `<p class="im-note"><strong>Latest change.</strong> ${esc(ledger.changeNote)}</p>` : ""}
      ${impactOrder(themes).map((t) => impactTheme(t, items, q, 0)).join("") || `<p class="sub">Nothing matches.</p>`}`
        : ledger
          ? `<p class="sub">Nothing recorded yet: the latest readout holds no done tickets, tests or shipped rocks.</p>`
          : ""
    }`;
}

// Remember what Alex opens or closes. While filtering every match is open, so the clicks
// then are not remembered.
document.addEventListener(
  "toggle",
  (event) => {
    const el = event.target;
    if (!el.matches?.(".im-theme") || impact.query.trim()) return;
    const id = el.dataset.theme;
    const before = impact.open.size;
    if (el.open) impact.open.add(id);
    else impact.open.delete(id);
    if (Boolean(before) !== Boolean(impact.open.size)) {
      const btn = $("impact-expand");
      if (btn) btn.textContent = impact.open.size ? "Collapse all" : "Expand all";
    }
  },
  true,
);

document.addEventListener("click", (event) => {
  if (!event.target.closest("#impact-expand")) return;
  impact.open = impact.open.size ? new Set() : new Set(impactThemeIds(impact.ledger?.themes));
  renderImpact();
});

document.addEventListener("input", (event) => {
  if (event.target.id !== "impact-filter") return;
  impact.query = event.target.value;
  const pos = event.target.selectionStart;
  renderImpact();
  const input = $("impact-filter");
  input.focus();
  input.setSelectionRange(pos, pos);
});

document.addEventListener("click", async (event) => {
  const button = event.target.closest("#impact-run");
  if (!button) return;
  button.disabled = true;
  impact.error = null;
  const res = await fetch(`${FN}/impact`, { method: "POST" }).catch((err) => ({ ok: false, json: async () => ({ reason: err.message }) }));
  const body = await res.json().catch(() => ({}));
  if (res.ok || res.status === 409) {
    impact.status = { state: "running", startedAt: body.startedAt ?? body.status?.startedAt ?? new Date().toISOString(), running: true };
    pollImpact();
  } else {
    impact.error = `Could not start the pass. ${body.reason ?? body.error ?? ""}`;
  }
  renderImpact();
});

$("import-apply").addEventListener("click", applyImport);
$("import-modal").addEventListener("click", (e) => { if (e.target.id === "import-modal") closeImport(); });

/* ----------------------------------- nav ----------------------------------- */

// Areas by what Alex logs in for (Alex, 2026-11-20: "i don't know when to go to what tabs"):
//   Team      keep the work moving        Kudos     celebrate the best work
//   Cleaning  housekeeping                Planning  sprint, rocks, tactics
//   Metrics   tests and store numbers     Post/Speak what is posted or said each day (Speak: the
//                                                   daily wins, in progress and XF asks as talking points)
// Setup is only in the menu, and names itself in the top bar when open.
const NAV_GROUPS = [
  { id: "team", pages: [["start", "Start here"], ["readout", "What needs you"], ["sprint", "Sprint Management"], ["scorecard", "Sprint scorecard"], ["donehygiene", "Ticket Hygiene"], ["standup", "Team stand-ups"], ["activity", "Activity"], ["people", "1:1"]] },
  // Meetings (Alex, 2026-12-08): prep for the next two working days, from Google Calendar.
  { id: "meetings", pages: [["meetings", "Next two days"]] },
  { id: "kudos", pages: [["thisweek", "This week's wins"], ["lastweek", "Last week's wins"], ["kudospages", "Kudos pages"], ["starred", "Starred wins"], ["impact", "Overall impact"]] },
  { id: "cleaning", pages: [["cleaning", "Tidy-ups"], ["reportcard", "Flag report card"]] },
  // Rocks, its own area (Alex, 2026-12-08: "all rocks should move to a top-level rocks tab
  // with badging in top level nav").
  { id: "rocks", pages: [["rockmoves", "Rock moves"], ["rockrisk", "Rocks at risk"], ["plan", "Quarter"], ["rocks", "Rocks"], ["ecomrocks", "Rock map"]] },
  { id: "planning", pages: [["backlog", "Backlog"], ["landingpages", "Landing pages"], ["workshop", "Workshop"], ["ideation", "Ideation"]] },
  { id: "metrics", pages: [["livetests", "Live tests"], ["roomtotest", "Room to test"], ["metrics", "Store metrics"]] },
  { id: "post", pages: [["mystandup", "1. My stand-up"], ["upsu", "2. Team update"], ["summary", "3. Daily summary"], ["speech", "4. Speak"]] },
];
// On a wide screen the drawer stays open beside the page and is the nav.
const drawerPinned = matchMedia("(min-width: 1280px)");
const groupOf = (view) => NAV_GROUPS.find((g) => g.pages.some(([v]) => v === view)) ?? null;
// The page last open in each area, so going back to an area lands where you were.
const lastInGroup = {};
const VIEW_TITLES = { setup: "Setup", ecomrocks: "Ecom Rocks" };
// Groups whose top tab badge adds up their pages' badges, not Start here's items.
const PAGE_BADGED_GROUPS = new Set(["rocks", "meetings"]);
// Groups whose top tab badge adds these pages' badges to Start here's items.
const EXTRA_BADGE_PAGES = { metrics: ["roomtotest"] };

function renderSubtabs(name) {
  const group = groupOf(name);
  $("subtabs").innerHTML = group
    ? group.pages
        .map(([v, label]) => `<button type="button" class="subtab${v === name ? " active" : ""}" data-view="${v}" aria-current="${v === name ? "page" : "false"}">${esc(label)}${subtabBadge(v)}</button>`)
        .join("")
    : "";
  $("subtabs").hidden = !group;
}

/* Page tab badges (Alex, 2026-11-22: "can we badge each submenu with alerts as well?"): how
   many things each page has to act on, red when one of them is urgent on Start here, grey
   otherwise; no badge when the page is clear. Worked out with Start here's items. */
let pageBadges = {};
function subtabBadge(view) {
  const b = pageBadges[view];
  if (!b?.n) return "";
  return ` <span class="tab-badge${b.urgent ? "" : " quiet"}" title="${esc(plural(b.n, "thing", "things"))} to act on${b.urgent ? ", some urgent" : ""}">${esc(b.n)}</span>`;
}

function pageCounts(items) {
  if (!state.report) return {};
  const urgent = (view) => items.some((x) => x.go.view === view && x.tone === "bad");
  const open = rankedFlags(state.report.flags ?? []);
  const kept = keptDrift();
  const openNoRock = noRockPeople().length;
  const hygiene = (drift.tickets ?? []).filter((t) => !kept.has(driftKey(t))).length + needsRock().length + needsTactic().length + openNoRock + dueFlags().length;
  const people = sprintPeopleAttention().filter((p) => p.attention.score >= 50).length;
  const offCourse = open.filter((f) => f.rule === "leadership.rock_off_course").length;
  const wins = items.some((x) => x.go.view === "thisweek");
  return {
    readout: { n: open.length, urgent: urgent("readout") },
    sprint: { n: people, urgent: urgent("sprint") },
    donehygiene: { n: hygiene, urgent: openNoRock > 0 },
    rockrisk: { n: rockRiskFlags().length, urgent: offCourse > 0 },
    reportcard: { n: reportCardSuggested(), urgent: false },
    roomtotest: { n: testRoomCount(roomResult()), urgent: false },
    rockmoves: rockMovesBadge(),
    meetings: meetingsBadge(),
    thisweek: { n: wins ? 1 : 0, urgent: false },
  };
}

/* --------------------------------- 1:1 prep ---------------------------------
   One person at a time, built entirely from what the dashboard already holds: the
   report, the live triage, the rocks and the test notes. Nothing is fetched for it and
   nothing about it leaves the page; the talking points are copied for Alex to use. */

const DAY_MS = 86_400_000;

// "Done this week" is the tickets in "done (this sprint)". "complete" is last sprint's work,
// moved there when the sprint rolled over, so it stays out however recently it closed.
function doneThisSprint(tasks) {
  return tasks.filter((t) => String(t.status ?? "").toLowerCase() === "done (this sprint)");
}

/** Whether a name as ClickUp or a rock spells it is this person: exact, or first name. */
function isPerson(name, person) {
  const a = String(name ?? "").trim().toLowerCase();
  const b = String(person?.name ?? "").trim().toLowerCase();
  if (!a || !b) return false;
  return a === b || a.split(/\s+/)[0] === b.split(/\s+/)[0];
}

function personData(person) {
  const report = state.report ?? {};
  const d = report.detail ?? {};
  const id = String(person.clickupUserId ?? "");
  const tasks = (d.clickup?.tasks ?? []).filter((t) =>
    (t.assignees ?? []).some((u) => String(u.id) === id || isPerson(u.username, person)),
  );
  const open = tasks.filter((t) => t.bucket !== "done");
  const doneThisWeek = doneThisSprint(tasks);
  const rocks = (state.rocks?.rocks ?? []).filter((r) => String(r.owner ?? "") === id);
  const cross = (d.crossLayer?.people ?? []).find((p) => String(p.id) === id) ?? null;
  const flags = (report.flags ?? []).filter((f) => !isContextFlag(f) && flagContext(f).owners.some((o) => isPerson(o, person)));
  const openFlags = flags.filter((f) => viewOf(f) === "open");
  const waiting = (report.flags ?? []).filter((f) => viewOf(f) === "waiting" && isPerson(triageOf(f)?.waitingOn, person));
  const tests = (d.intelligems?.tests ?? []).filter((t) => {
    const assignee = state.testNotes?.notes?.[t.id]?.assignee ?? t.owner?.clickupUserId;
    return assignee != null && String(assignee) === id;
  });
  const backlogInfo = d.backlog;
  const queued = (backlogInfo?.available ? backlogInfo.items : [])
    .filter((t) => t.bucket !== "done" && primaryAssignee(t).some((u) => u.id === id || isPerson(u.name, person)))
    .sort((a, b) => Number(b.ready) - Number(a.ready));
  return { tasks, open, doneThisWeek, rocks, cross, openFlags, waiting, tests, queued };
}

/** Deterministic talking points: what to raise, in the order it matters. */
function talkingPoints(person, data) {
  const points = [];
  const labels = state.rocks?.statusLabels ?? {};
  for (const r of data.rocks.filter((r) => r.state === "active")) {
    const since = r.checkInDate ? Math.floor((Date.now() - Date.parse(r.checkInDate)) / DAY_MS) : null;
    const checkIn = since == null ? ", never checked in" : since < 0 ? `, next check-in ${r.checkInDate}` : `, last check-in ${since} days ago`;
    points.push(`${r.title}: ${labels[r.status] ?? r.status}${checkIn}${r.targetMonth ? `, due ${r.targetMonth}` : ", no target month"}${r.kpi ? `. KPI ${r.kpi}` : ", no KPI set"}.`);
  }
  if (data.cross && data.cross.totalTickets > 0 && data.cross.distinctBigSwings === 0) points.push("No big swing in their sprint: none of their tickets is on a live rock.");
  const stalled = data.open.filter((t) => t.signal === "stalled");
  if (stalled.length) points.push(`${plural(stalled.length, "ticket has", "tickets have")} stalled: ${stalled.slice(0, 3).map((t) => `"${t.name}" (${t.idleDays}d)`).join(", ")}.`);
  const startOfToday = new Date().setHours(0, 0, 0, 0);
  for (const t of data.open.filter((t) => t.dueDate && t.dueDate < startOfToday)) {
    points.push(`"${t.name}" was due ${new Date(t.dueDate).toLocaleDateString()} and is still ${t.status}. New date, or cut it?`);
  }
  for (const t of data.open.filter((t) => ["review", "deploy", "blocked"].includes(stageOf(t).id))) points.push(`"${t.name}": ${waitingOn(t).text.toLowerCase()}, ${t.statusAge ? `${t.statusAge.exact ? "" : "at least "}${t.statusAge.days} days` : "time unknown"}.`);
  if (!data.queued.some((t) => t.ready) && data.rocks.some((r) => r.state === "active")) points.push("Nothing of theirs is marked Ready in the backlog for next sprint.");
  for (const f of data.waiting) points.push(`Waiting on them: ${f.message}`);
  for (const f of data.openFlags.filter((f) => f.severity === "p1").slice(0, 3)) points.push(`P1: ${f.message}`);
  for (const t of data.tests) points.push(`Test "${t.name}": ${t.recommendation?.recommendation ?? "running"}, ${t.daysRunning ?? "?"} days in.`);
  if (data.doneThisWeek.length) points.push(`Shipped this week: ${data.doneThisWeek.slice(0, 5).map((t) => `"${t.name}"`).join(", ")}.`);
  return points;
}

function renderPeople() {
  const people = (state.people ?? []).filter((p) => p.clickupUserId);
  const pick = $("people-pick");
  const host = $("people-view");
  if (!pick || !host) return;
  if (!state.report) {
    host.innerHTML = `<p class="sub">Loading the readout…</p>`;
    return;
  }
  if (!people.length) {
    pick.innerHTML = "";
    host.innerHTML = `<p class="sub">No team roster in config/people.json.</p>`;
    return;
  }
  const selected = people.find((p) => String(p.clickupUserId) === String(state.peopleSelected)) ?? people[0];
  state.peopleSelected = String(selected.clickupUserId);
  pick.innerHTML = people
    .map((p) => `<button type="button" class="ghost dod-window${p === selected ? " on" : ""}" data-person="${esc(p.clickupUserId)}" aria-pressed="${p === selected}">${esc(p.name.split(/\s+/)[0])}</button>`)
    .join("");

  const data = personData(selected);
  const points = talkingPoints(selected, data);
  const labels = state.rocks?.statusLabels ?? {};
  const chip = (n, one, many, bad = false) => `<span class="chip${bad && n ? " bad" : ""}">${esc(plural(n, one, many))}</span>`;

  host.innerHTML = `
    <div class="person-head">
      <h3>${esc(selected.name)}</h3>
      <span class="person-chips">${chip(data.rocks.filter((r) => r.state === "active").length, "active rock", "active rocks")} ${chip(data.open.length, "open ticket", "open tickets")} ${chip(data.cross?.distinctBigSwings ?? 0, "big swing", "big swings")} ${chip(data.openFlags.length, "open flag", "open flags", true)} ${chip(data.waiting.length, "item waiting on them", "items waiting on them", true)}</span>
    </div>

    <div class="person-points">
      <div class="bar" style="margin:0 0 6px"><strong>Talking points</strong><span class="grow"></span><button type="button" class="ghost sm" id="copy-points">Copy for my notes</button></div>
      ${points.length ? `<ul>${points.map((p) => `<li>${esc(p)}</li>`).join("")}</ul>` : `<p class="sub">Nothing to raise from the data. Ask what is in their way.</p>`}
      <p class="meta" id="copy-points-note"></p>
    </div>

    <h3>Rocks</h3>
    ${data.rocks.length
      ? `<div class="flag-links">${data.rocks.map((r) => `<a href="#rocks/${encodeURIComponent(r.id)}">${esc(r.title)} · ${esc(labels[r.status] ?? r.status)} · ${esc(r.state === "shipped" ? "shipped" : r.targetMonth ? `due ${r.targetMonth}` : "no month set")}</a>`).join("")}</div>`
      : `<p class="sub">No rocks.</p>`}

    <h3>This sprint, and what each is waiting on</h3>
    ${data.open.length
      ? [...data.open].sort((a, b) => stageRank(a) - stageRank(b)).map((t) => ticketRow(t)).join("")
      : `<p class="sub">Nothing open in the current sprint.</p>`}
    ${data.cross ? `<p class="meta">${esc(plural(data.cross.bauTickets?.length ?? 0, "BAU ticket", "BAU tickets"))}, ${esc(plural(data.cross.unrelatedTickets?.length ?? 0, "ticket", "tickets"))} on no rock.</p>` : ""}

    <h3>Queued for them in the backlog</h3>
    ${data.queued.length
      ? `<ul class="plain">${data.queued.map((t) => { const rock = rockForTask(t); return `<li>${t.ready ? '<span class="chip good">Ready</span> ' : ""}${t.url ? `<a href="${esc(t.url)}" target="_blank" rel="noreferrer">${esc(t.name)}</a>` : esc(t.name)} <span class="meta">${esc(rock ? rock.title : t.bigSwing?.label ?? "no Big Swing")}</span></li>`; }).join("")}</ul>`
      : `<p class="sub">${state.report?.detail?.backlog?.available ? "Nothing in the backlog with their name on it." : "The backlog was not loaded."}</p>`}

    ${data.doneThisWeek.length ? `<h3>Done this week</h3><ul class="plain">${data.doneThisWeek.map((t) => `<li>${t.url ? `<a href="${esc(t.url)}" target="_blank" rel="noreferrer">${esc(t.name)}</a>` : esc(t.name)}</li>`).join("")}</ul>` : ""}

    ${data.tests.length ? `<h3>Tests they own</h3><div class="flag-links">${data.tests.map((t) => `<a href="${AB_TESTING}" target="_blank" rel="noreferrer">${esc(t.name)} · ${esc(t.recommendation?.recommendation ?? "")} ↗</a>`).join("")}</div>` : ""}

    <h3>Open flags about them</h3>
    <div id="people-flags">${data.openFlags.length ? data.openFlags.map(flagCard).join("") : `<p class="sub">None.</p>`}</div>

    ${data.waiting.length ? `<h3>Waiting on them</h3>${data.waiting.map(flagCard).join("")}` : ""}`;
  state.peoplePoints = points;
}

$("people-pick")?.addEventListener("click", (event) => {
  const button = event.target.closest("[data-person]");
  if (!button) return;
  state.peopleSelected = button.dataset.person;
  history.replaceState(null, "", `#people/${encodeURIComponent(button.dataset.person)}`);
  renderPeople();
});
document.addEventListener("click", async (event) => {
  if (event.target.id !== "copy-points") return;
  const person = (state.people ?? []).find((p) => String(p.clickupUserId) === String(state.peopleSelected));
  const text = [`1:1 with ${person?.name ?? ""}`, ...(state.peoplePoints ?? []).map((p) => `- ${p}`)].join("\n");
  try {
    await navigator.clipboard.writeText(text);
    $("copy-points-note").textContent = "Copied.";
  } catch {
    $("copy-points-note").textContent = "The browser would not copy. Select the points and copy them by hand.";
  }
});

/* -------------------------------- settings -------------------------------- */

async function loadSettings() {
  try {
    const res = await fetch(`${FN}/settings`);
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error ?? `HTTP ${res.status}`);
    state.settings = await res.json();
    renderSettings();
  } catch (err) {
    settingsError(`Could not load settings: ${err.message}`);
  }
}

function settingsError(message) {
  const box = $("settings-error");
  if (!message) return box.classList.add("hidden");
  box.textContent = message;
  box.classList.remove("hidden");
}

function renderSettings() {
  const d = state.settings;
  if (!d) return;
  const fields = Object.entries(d.schema)
    .map(([key, spec]) => {
      const value = d.settings[key];
      const type = spec.type === "date" ? "date" : "number";
      const step = spec.type === "money" || spec.type === "probability" || spec.type === "multiplier" ? "0.01" : "1";
      const stepAttr = type === "number" ? `step="${step}"` : "";
      return `<label class="wide">${esc(spec.label)}
        <input class="st" data-k="${esc(key)}" type="${type}" ${stepAttr} value="${esc(value ?? "")}" placeholder="not set">
        <span class="meta">${esc(spec.help)}</span>
      </label>`;
    })
    .join("");
  $("settings-form").innerHTML = `<div class="form-grid">${fields}</div>`;
  $("settings-meta").textContent = `version ${d.version}${d.updatedAt ? ` · last changed ${new Date(d.updatedAt).toLocaleString()}` : " · never set"}`;
  if (d.settings._warning) settingsError(d.settings._warning);
}

$("settings-save").addEventListener("click", async () => {
  settingsError("");
  const payload = {};
  for (const el of document.querySelectorAll("#settings-form .st")) payload[el.dataset.k] = el.value.trim();

  const res = await fetch(`${FN}/settings`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ settings: payload, version: state.settings.version }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    settingsError(body.error ?? `HTTP ${res.status}`);
    if (res.status === 409) await loadSettings();
    return;
  }
  state.settings = body;
  renderSettings();

});


/* Measure the LTV references from Shopify's cohort analysis.
   Measuring and saving are separate on purpose: these two numbers are what every
   projection rests on, so you see what it found before it replaces them. */
$("measure-ltv").addEventListener("click", async () => {
  const button = $("measure-ltv");
  const out = $("ltv-result");
  button.disabled = true;
  button.textContent = "Measuring…";
  out.innerHTML = '<p class="meta">Running two cohort queries against Shopify. This takes a few seconds.</p>';

  try {
    const res = await fetch(`${FN}/measure-ltv`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ horizonMonths: state.settings?.settings?.ltvHorizonMonths ?? 6 }),
    });
    const r = await res.json();
    if (!res.ok) throw new Error(r.error ?? `HTTP ${res.status}`);

    const money = (v) => (v == null ? "—" : `$${Number(v).toFixed(2)}`);
    const block = (title, m) => `<tr>
        <td>${esc(title)}</td>
        <td><strong>${esc(money(m.value))}</strong></td>
        <td>${esc(m.cohorts)} cohorts</td>
        <td>${esc((m.customers ?? 0).toLocaleString())} customers</td>
        <td class="meta">${esc(m.firstCohort ?? "")}${m.lastCohort ? ` to ${esc(m.lastCohort)}` : ""}${m.reason ? esc(m.reason) : ""}</td>
      </tr>`;

    const excluded = r.subscription.excludedCohorts ?? [];
    out.innerHTML = `
      <div class="fv">
        <div class="scroll"><table>
          <thead><tr><th>First order</th><th>${esc(r.horizonMonths)} month LTV</th><th></th><th></th><th>Cohorts used</th></tr></thead>
          <tbody>
            ${block("Subscription", r.subscription)}
            ${block("One-time", r.oneTime)}
          </tbody>
        </table></div>
        <p class="meta">${r.ratio ? `A subscriber is worth <strong>${r.ratio.toFixed(2)}x</strong> a one-time buyer over ${esc(r.horizonMonths)} months.` : ""}
          ${excluded.length ? ` ${excluded.length} cohort(s) excluded for not having reached month ${esc(r.horizonMonths - 1)} yet: ${esc(excluded.join(", "))}. Including them would average incomplete lifetimes in and understate both figures.` : ""}</p>
        <div class="bar">
          <button id="apply-ltv" data-sub="${esc(r.subscription.value ?? "")}" data-one="${esc(r.oneTime.value ?? "")}">Use these values</button>
          <span class="meta">Saves them as the references, dated today.</span>
        </div>
      </div>`;
  } catch (err) {
    out.innerHTML = `<div class="missing">Could not measure: ${esc(err.message)}</div>`;
  } finally {
    button.disabled = false;
    button.textContent = "Measure from Shopify";
  }
});

document.addEventListener("click", async (event) => {
  const apply = event.target.closest("#apply-ltv");
  if (!apply) return;
  const sub = apply.dataset.sub;
  const one = apply.dataset.one;
  if (!sub || !one) return;

  for (const el of document.querySelectorAll("#settings-form .st")) {
    if (el.dataset.k === "subscriptionLtv6mo") el.value = Number(sub).toFixed(2);
    if (el.dataset.k === "oneTimeLtv6mo") el.value = Number(one).toFixed(2);
    if (el.dataset.k === "ltvAsOf") el.value = new Date().toISOString().slice(0, 10);
  }
  $("settings-save").click();
});

$("settings-audit-wrap")?.addEventListener("toggle", async (event) => {
  if (!event.target.open) return;
  const res = await fetch(`${FN}/settings?audit=true`).then((r) => r.json()).catch(() => null);
  const entries = res?.audit ?? [];
  $("settings-audit").innerHTML = entries.length
    ? entries
        .map((e) => {
          const changes = Object.entries(e.changes ?? {})
            .map(([k, v]) => `<p class="meta">${esc(k)}: ${esc(v.from ?? "unset")} → ${esc(v.to ?? "unset")}</p>`)
            .join("");
          return `<div class="flag"><p class="meta">${esc(new Date(e.at).toLocaleString())} · v${esc(e.version)} · ${esc(e.actor)}</p>${changes || '<p class="meta">no field changed</p>'}</div>`;
        })
        .join("")
    : '<p class="sub">No changes recorded yet.</p>';
});

/* ------------------------------ deep links ------------------------------ */

function parseHash(hash) {
  const [raw, ...rest] = (hash || "#start").slice(1).split("/");
  // Staleness folded into the Sprint view; an old link to it still lands somewhere useful.
  // A bare address opens Start here: the few things across the app that need Alex first.
  const name = raw === "staleness" ? "sprint" : raw || "start";
  return { name, target: rest.join("/") ? decodeURIComponent(rest.join("/")) : null };
}


/* ------------------------------ today's rock moves ------------------------------
   Top of What needs you: the few things that move a rock today, each with what it moves
   and why now, picked by Alex and ticked off. See src/focus/moves.js. */

const moves = { data: null, loading: false, busy: false, adding: false, more: false, error: null, just: null, copied: null, tab: null, open: new Set(), delegate: null };

/* Unblock others: the people waiting on Alex right now. Someone asked in ClickUp
   (reply owed), or a ticket sits in QA or ready for deploy waiting on Alex. Alex's own
   due tickets are not here: nobody else is blocked on them. */
const UNBLOCK_RULES = new Set(["nextstep.reply_owed", "nextstep.awaiting_you"]);
function unblockFlags() {
  const sev = { p1: 0, attention: 1, prompt: 2, info: 3 };
  return (state.report?.flags ?? [])
    .filter((f) => UNBLOCK_RULES.has(f.rule) && viewOf(f) === "open")
    .sort((a, b) => (sev[a.severity] ?? 9) - (sev[b.severity] ?? 9) || Boolean(b.isNew) - Boolean(a.isNew) || (b.openDays ?? 0) - (a.openDays ?? 0));
}
/* Tidy-ups in Today's moves (Alex, 2026-11-20: "where did my cleanup hygiene tasks go… as a
   tab in today's moves"): the open tidy-up flags (missing fields, hygiene rules), the same
   ones the queue's Tidy-ups filter shows, oldest first. */
function tidyFlags() {
  return (state.report?.flags ?? [])
    .filter((f) => viewOf(f) === "open" && !isContextFlag(f) && !UNBLOCK_RULES.has(f.rule) && !HYGIENE_RULES.has(f.rule) && (f.severity === "info" || nextActionOf(f) === "fix"))
    .sort((a, b) => (b.openDays ?? 0) - (a.openDays ?? 0));
}
function tidyList(list) {
  if (!list.length) return `<p class="sub mv-clear">✓ No tidy-ups open. Tickets have their fields filled in.</p>`;
  const row = (f) =>
    moves.open.has(f.id)
      ? `<div class="q-opened">${flagCard(f)}<button type="button" class="link-btn" data-mv-open="${esc(f.id)}">Close</button></div>`
      : queueRow(f).replace(`data-q-open="${esc(f.id)}"`, `data-mv-open="${esc(f.id)}"`);
  return `<p class="mv-unblock-sub">Ticket hygiene: missing fields and clean-up, oldest first. Nothing here is urgent; clear a few when there's time.</p>
    <div class="q-list">${list.map(row).join("")}</div>`;
}
const FOCUS_MIN = 25;
const COURSE_WORD = { off: "off course", drift: "drifting", on: "on course" };
const WEEKDAY = (key) => new Date(`${key}T12:00:00Z`).toLocaleDateString(undefined, { weekday: "short", timeZone: "UTC" });

/* --------------------------- Slack to-dos (Today's moves) ---------------------------
   Read live from Slack with Alex's user token (netlify/functions/slack-todos.mjs): only what
   Alex chose to come back to (reminders, Slack Lists, saved messages), under My work. */
const slackTodo = { data: null, error: null, loading: false, open: null, msg: null, who: "all" };
async function loadSlackTodos() {
  if (slackTodo.loading) return;
  slackTodo.loading = true;
  try {
    const res = await fetch(`${FN}/slack-todos`);
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
    slackTodo.data = body;
    slackTodo.error = null;
  } catch (err) {
    slackTodo.error = err.message;
  } finally {
    slackTodo.loading = false;
    slackRedraw();
  }
}
/** Slack rows show in Today's moves and in Daily wins' XF column: redraw both. */
function slackRedraw() {
  renderMoves();
  if (summary.edited == null) renderSummary();
  if (speech.loaded && !$("view-speech")?.classList.contains("hidden")) renderSpeech();
}
function slackWhen(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  const today = new Date().toDateString() === d.toDateString();
  return today ? d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : d.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
}
const slDate = (iso) => (iso ? new Date(`${iso}T12:00:00`).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" }) : "");
const todayIso = () => new Date().toLocaleDateString("en-CA");

/* A row from Slack, with what can be done to it. Alex, 2026-11-20: quick actions on the ECOM
   list (nudge, due date, check-in date, assignee), and "differentiate between remove from
   list and dismiss": Dismiss only hides it here for today; Complete ticks it off in Slack. */
function slackRow(i) {
  const label = i.source === "clickup" ? "clickup" : `slack:${i.kind}`;
  const meta = i.kind === "todo"
    ? [i.from, i.due ? `${Date.parse(i.due) < Date.now() ? "was due" : "due"} ${slackWhen(i.due)}` : ""].filter(Boolean).join(" · ") || "to-do"
    : i.kind === "reminder"
      ? `${i.at ? (Date.parse(i.at) < Date.now() ? `was due ${slackWhen(i.at)}` : `due ${slackWhen(i.at)}`) : "no time set"}${i.recurring ? " · repeats" : ""}`
      : i.source === "clickup"
        ? [i.checkIn ? `${i.checkIn < todayIso() ? "check-in was" : "check in"} ${slDate(i.checkIn)}` : "no check-in date", i.due ? `${i.due < todayIso() ? "was due" : "due"} ${slDate(i.due)}` : "", i.owner === state.alexName ? "yours" : i.owner, slackAge(i)].filter(Boolean).join(" · ")
      : i.kind === "list"
        ? [i.list, i.checkIn ? `check in ${slDate(i.checkIn)}` : "", i.due ? `${i.due < todayIso() ? "was due" : "due"} ${slDate(i.due)}` : "no due date", i.source === "clickup" && i.owner === state.alexName ? "yours" : i.owner ?? "no assignee", slackAge(i)].filter(Boolean).join(" · ")
        : `${i.from} · saved ${slackWhen(i.at)}`;
  const k = esc(i.key);
  const dismiss = `<button type="button" class="ghost sm" data-sl-dismiss="${k}" title="Hide it here for today. Nothing changes in Slack; it is back tomorrow.">Dismiss today</button>`;
  // One click to move the date, where a date most needs moving.
  const grp = slackGroupOf(i, { today: todayIso() });
  const cu = i.source === "clickup";
  const quickOn = cu ? ["overdue", "checkin", "today", "nodate"].includes(grp) : i.kind === "list" && ["overdue", "today", "nodate"].includes(grp);
  const quick = quickOn
    ? [["Tomorrow", nextWorkingDay(todayIso())], ["Mon", nextMonday(todayIso())]]
        .filter(([, d], n, all) => n === 0 || d !== all[0][1])
        .map(([l, d]) => `<button type="button" class="ghost sm sl-quick" data-sl-quick="${esc(d)}" data-sl-quick-action="${cu ? "checkIn" : "due"}" data-sl-key="${k}" title="${cu ? `Set the check-in date in ClickUp to ${esc(slDate(d))}` : `Set the due date in Slack to ${esc(slDate(d))}`}">→ ${esc(l)}</button>`)
        .join("")
    : "";
  const nudgeBtn = `<button type="button" class="ghost sm" data-sl-open="nudge" data-sl-key="${k}" title="Draft a nudge to copy, or a reminder in your own Slack DM">${grp === "checkin" ? "<b>Nudge</b>" : "Nudge"}</button>`;
  const acts = cu
    ? `${quick}${nudgeBtn}
       <button type="button" class="ghost sm" data-sl-open="checkIn" data-sl-key="${k}">Check-in</button>
       <button type="button" class="ghost sm" data-sl-open="due" data-sl-key="${k}">Due date</button>
       <button type="button" class="ghost sm" data-sl-open="assignee" data-sl-key="${k}" title="Who it is about: sets the initials in the title. Nobody is assigned or notified.">With</button>
       <button type="button" class="sm" data-sl-complete="${k}" title="Sets it to complete in ClickUp, so it leaves the open list.">Complete</button>`
    : i.kind === "list"
    ? `${quick}<button type="button" class="ghost sm" data-sl-open="nudge" data-sl-key="${k}">${grp === "checkin" ? "<b>Nudge</b>" : "Nudge"}</button>
       <button type="button" class="ghost sm" data-sl-open="due" data-sl-key="${k}">Due date</button>
       <button type="button" class="ghost sm" data-sl-open="checkIn" data-sl-key="${k}">Check-in</button>
       <button type="button" class="ghost sm" data-sl-open="assignee" data-sl-key="${k}"${cu ? ' title="Who it is about: sets the initials in the title. Nobody is assigned or notified."' : ""}>${cu ? "With" : "Assignee"}</button>
       ${dismiss}
       ${cu
         ? `<button type="button" class="sm" data-sl-complete="${k}" title="Sets it to complete in ClickUp, so it leaves the open list.">Complete</button>`
         : `<button type="button" class="sm" data-sl-complete="${k}" title="Ticks it done in your Slack List, so it leaves the open list. The row is not deleted.">Complete in Slack</button>`}`
    : i.kind === "reminder"
      ? `${dismiss}<button type="button" class="sm" data-sl-done="${k}"${i.reminderId ? ` data-sl-reminder="${esc(i.reminderId)}"` : ""} title="Marks the reminder complete in Slack">Complete in Slack</button>`
      : `${dismiss}<button type="button" class="ghost sm" data-sl-done="${k}" title="Hide it here for good. It stays saved in Slack.">Remove here</button>`;
  const open = slackTodo.open?.key === i.key ? slackTodo.open.what : null;
  return `<div class="sl-row sl-${i.kind}">
      <span class="sl-kind">${esc(label)}</span>
      <span class="sl-text">${slackTextHtml(i)}</span>
      <span class="sl-meta">${esc(meta)}</span>
      <span class="q-acts sl-acts">
        ${i.url ? `<a class="ql" href="${esc(i.url)}" target="_blank" rel="noreferrer">${cu ? "Open in ClickUp" : "Open in Slack"} ↗</a>` : ""}
        ${cu ? (i.links ?? []).map((l) => `<a class="ql" href="${esc(l.url)}" target="_blank" rel="noreferrer">${esc(l.label ?? "Link")} ↗</a>`).join("") : ""}
        ${acts}
      </span>
      ${open ? `<div class="sl-panel">${slackPanel(i, open)}</div>` : ""}
    </div>`;
}

/* A row's full text with its links clickable (Alex, 2026-12-08: "i can't read this full
   title"). A bare address in the text becomes a link showing its host and path; a link
   Slack shows by its label is kept as that label, linked. */
const URL_IN_TEXT = /https?:\/\/[^\s<>"]+/g;
function shortUrl(u) {
  try {
    const x = new URL(u);
    const path = x.pathname.length > 28 ? `${x.pathname.slice(0, 28)}…` : x.pathname;
    return `${x.host}${path === "/" ? "" : path}`;
  } catch {
    return u;
  }
}
function slackTextHtml(i) {
  const text = String(i.text ?? "");
  let html = "";
  let at = 0;
  for (const m of text.matchAll(URL_IN_TEXT)) {
    html += esc(text.slice(at, m.index)) + `<a href="${esc(m[0])}" target="_blank" rel="noreferrer">${esc(shortUrl(m[0]))}</a>`;
    at = m.index + m[0].length;
  }
  html += esc(text.slice(at));
  // Labelled links: the label is in the text, the address is not. Link each label once.
  for (const l of i.refLinks ? [] : i.links ?? []) {
    if (!l.label || text.includes(l.url)) continue;
    const label = esc(l.label);
    const idx = html.indexOf(label);
    if (idx >= 0 && !html.slice(0, idx).endsWith(">")) html = `${html.slice(0, idx)}<a href="${esc(l.url)}" target="_blank" rel="noreferrer">${label}</a>${html.slice(idx + label.length)}`;
    else html += ` <a class="sl-link" href="${esc(l.url)}" target="_blank" rel="noreferrer">${esc(shortUrl(l.url))} ↗</a>`;
  }
  return html;
}

/** The small editor under a list row for one quick action. */
function slackPanel(i, what) {
  const k = esc(i.key);
  const msg = `<span class="meta sl-msg">${esc(slackTodo.msg ?? "")}</span>`;
  if (what === "due" || what === "checkIn") {
    const cur = what === "due" ? i.due : i.checkIn;
    return `<label>${what === "due" ? "Due date" : "Check-in date"} <input type="date" class="sm" data-sl-date min="${esc(todayIso())}" value="${esc(cur && cur >= todayIso() ? cur : todayIso())}"></label>
      <button type="button" class="sm" data-sl-set="${what}" data-sl-key="${k}">${i.source === "clickup" ? "Set in ClickUp" : "Set in Slack"}</button>
      <button type="button" class="ghost sm" data-sl-close>Cancel</button>${msg}`;
  }
  if (what === "assignee") {
    const names = [...new Set((state.people ?? []).map((p) => p.name).filter(Boolean))];
    return `<label>${i.source === "clickup" ? "About (initials in the title; nobody is notified)" : "Assignee"} <select class="sm" data-sl-person>${names.map((n) => `<option${n === i.owner ? " selected" : ""}>${esc(n)}</option>`).join("")}</select></label>
      <button type="button" class="sm" data-sl-set="assignee" data-sl-key="${k}">${i.source === "clickup" ? "Set in ClickUp" : "Set in Slack"}</button>
      <button type="button" class="ghost sm" data-sl-close>Cancel</button>${msg}`;
  }
  // Nudge: a draft to the assignee, to copy, or to land in your own Slack DM at a set time.
  const who = i.source === "clickup" ? nudgeWho(i, state.alexName) : i.owner ?? "";
  const draft = `${who ? `@${who} ` : ""}quick check-in on "${i.text}"${i.due ? `, due ${slDate(i.due)}` : ""}. How is it going, and is there anything you need from me?`;
  return `<textarea class="sl-nudge" rows="3" data-sl-text>${esc(draft)}</textarea>
    <div class="bar">
      <button type="button" class="sm" data-sl-copy>Copy</button>
      ${who ? `<label>Remind me in Slack at <input type="datetime-local" class="sm" data-sl-at value="${esc(nextMorning())}"></label>
      <button type="button" class="ghost sm" data-sl-remind="${esc(who)}">Remind me</button>` : `<span class="meta">${i.source === "clickup" ? "No one else's initials in the title, so copy it and send it yourself." : "No assignee on this row, so copy it and send it yourself."}</span>`}
      <button type="button" class="ghost sm" data-sl-close>Close</button>${msg}
    </div>`;
}

function slackSection(kinds, title, sub) {
  if (slackTodo.error) return `<p class="meta sl-note">From Slack: ${esc(slackTodo.error)}</p>`;
  const d = slackTodo.data;
  if (!d) return `<p class="meta sl-note">Reading Slack…</p>`;
  const items = kinds.flatMap((k) => d[k] ?? []);
  const notes = d.notes ?? [];
  // Say so when Slack had nothing, so an empty read never looks like a missing section.
  if (!items.length && !notes.length) return `<div class="mv-sec"><span>${esc(title)}</span><span class="meta">Nothing open: no ClickUp reminders, Slack reminders or saved messages.</span></div>${reminderForm(d)}`;
  // By what needs doing when, with Yours / With others (Alex, 2026-12-08).
  const me = state.alexName;
  const head = `${reminderMoveBanner(d)}${reminderForm(d)}`;
  const counts = ownerCounts(items, me);
  if (!counts[slackTodo.who] && slackTodo.who !== "all") slackTodo.who = "all";
  const groups = groupSlackTodos(items, { today: todayIso(), me, who: slackTodo.who });
  const tabs = counts.others
    ? `<div class="dod-windows sl-who" role="group" aria-label="Whose">${[["all", "All"], ["mine", "Yours"], ["others", "With others"]]
        .map(([id, l]) => `<button type="button" class="ghost dod-window${slackTodo.who === id ? " on" : ""}" data-sl-who="${id}" aria-pressed="${slackTodo.who === id}">${esc(l)} <span class="meta">${esc(counts[id])}</span></button>`)
        .join("")}</div>`
    : "";
  const body = groups
    .map((g) => `<p class="sl-group sl-group-${g.id}"><b>${esc(g.label)}</b> <span class="mt-n">${esc(g.items.length)}</span>${g.hint ? ` <span class="meta">${esc(g.hint)}</span>` : ""}</p>
      <div class="mt-list">${g.items.map(slackRow).join("")}</div>`)
    .join("");
  return `<div class="mv-sec"><span>${esc(title)} ${items.length ? `<span class="mt-n">${items.length}</span>` : ""}</span><span class="meta">${esc(sub)}</span></div>
    ${head}${tabs}${body}
    ${notes.map((n) => `<p class="meta sl-note">${esc(n)}</p>`).join("")}`;
}

/* ClickUp reminders (Alex, 2026-12-08): add one here, and move the ECOM Slack List across. */
const reminderUi = { form: false, msg: null, moving: false, armed: false, moveMsg: null };

/** A small form for a new reminder: what, who it is about (initials in the title), dates. */
function reminderForm(d) {
  if (!d?.migration?.enabled) return "";
  if (!reminderUi.form) return `<p class="rm-add"><button type="button" class="ghost sm" data-rm-form>+ New reminder</button>${reminderUi.msg ? ` <span class="meta">${esc(reminderUi.msg)}</span>` : ""}</p>`;
  const names = [...new Set((state.people ?? []).map((p) => p.name).filter((n) => n && n !== state.alexName))];
  return `<div class="rm-form">
      <input type="text" class="sm rm-text" data-rm-text placeholder="What to remember" maxlength="400">
      <label>About <select class="sm" data-rm-who><option value="">Just me</option>${names.map((n) => `<option>${esc(n)}</option>`).join("")}</select></label>
      <label>Due <input type="date" class="sm" data-rm-due min="${esc(todayIso())}"></label>
      <label>Check in <input type="date" class="sm" data-rm-check min="${esc(todayIso())}"></label>
      <button type="button" class="sm" data-rm-create>Add to ClickUp</button>
      <button type="button" class="ghost sm" data-rm-form>Cancel</button>
      <span class="meta rm-msg">${esc(reminderUi.msg ?? "")}</span>
      <p class="meta rm-note">No one is assigned, so nobody is notified. Who it is about goes in the title as initials (BT: …).</p>
    </div>`;
}

/** While rows remain on the ECOM Slack List: move them to ClickUp, then tick them in Slack. */
function reminderMoveBanner(d) {
  const m = d?.migration;
  if (!m?.enabled || (!m.pending && !reminderUi.moveMsg)) return "";
  if (!m.pending) return `<p class="rm-move meta">${esc(reminderUi.moveMsg)}</p>`;
  return `<div class="rm-move">
      <span><b>${esc(plural(m.pending, "row is", "rows are"))} still on your ECOM Slack List.</b> Move ${m.pending === 1 ? "it" : "them"} to your ClickUp reminders: each is copied (who as initials, due, check-in, a link back), then ticked done in Slack.</span>
      <button type="button" class="sm" data-rm-move ${reminderUi.moving ? "disabled" : ""}>${reminderUi.moving ? "Moving…" : reminderUi.armed ? `Yes, move ${m.pending}` : "Move to ClickUp"}</button>
      ${reminderUi.moveMsg ? `<span class="meta">${esc(reminderUi.moveMsg)}</span>` : ""}
    </div>`;
}

document.addEventListener("click", async (event) => {
  const t = event.target;
  if (t.closest("[data-rm-form]")) {
    reminderUi.form = !reminderUi.form;
    reminderUi.msg = null;
    return slackRedraw();
  }
  const create = t.closest("[data-rm-create]");
  if (create) {
    const box = create.closest(".rm-form");
    const text = box.querySelector("[data-rm-text]").value.trim();
    if (!text) {
      box.querySelector(".rm-msg").textContent = "Write what to remember.";
      return;
    }
    create.disabled = true;
    try {
      await slackPost({ create: { text, who: box.querySelector("[data-rm-who]").value, due: box.querySelector("[data-rm-due]").value, checkIn: box.querySelector("[data-rm-check]").value } });
      reminderUi.form = false;
      reminderUi.msg = "Added to ClickUp.";
      await reloadSlackTodos();
    } catch (err) {
      create.disabled = false;
      box.querySelector(".rm-msg").textContent = `Not added: ${err.message}`;
    }
    return;
  }
  const move = t.closest("[data-rm-move]");
  if (!move) return;
  // Two clicks: it writes to ClickUp and ticks rows in Slack.
  if (!reminderUi.armed) {
    reminderUi.armed = true;
    return slackRedraw();
  }
  reminderUi.armed = false;
  reminderUi.moving = true;
  reminderUi.moveMsg = null;
  slackRedraw();
  let moved = 0;
  const errors = [];
  try {
    // A batch at a time, until nothing is pending or a batch gets nowhere.
    for (let round = 0; round < 20; round++) {
      const r = await slackPost({ migrate: true });
      moved += r.ticked ?? 0;
      errors.push(...(r.errors ?? []));
      reminderUi.moveMsg = `Moved ${moved} so far…`;
      slackRedraw();
      if (!r.pending || !r.ticked) break;
    }
    reminderUi.moveMsg = `Moved ${plural(moved, "row", "rows")} to ClickUp and ticked ${moved === 1 ? "it" : "them"} in Slack.${errors.length ? ` Not moved: ${errors.slice(0, 3).join("; ")}${errors.length > 3 ? ` and ${errors.length - 3} more` : ""}.` : ""}`;
  } catch (err) {
    reminderUi.moveMsg = `Stopped after ${moved}: ${err.message}. Press Move again to carry on; nothing is copied twice.`;
  } finally {
    reminderUi.moving = false;
    await reloadSlackTodos();
  }
});

/** Read the to-dos again, after a change made elsewhere than one row. */
async function reloadSlackTodos() {
  slackTodo.loading = false;
  await loadSlackTodos();
}

/** "added 12 days ago" on a list row older than a day: how long it has been open. */
function slackAge(i) {
  if (!i.at) return "";
  const days = isoDaysBetween(String(i.at).slice(0, 10), todayIso());
  return days >= 2 ? `added ${days} days ago` : "";
}

document.addEventListener("click", (event) => {
  const b = event.target.closest("[data-sl-who]");
  if (!b) return;
  slackTodo.who = b.dataset.slWho;
  slackRedraw();
});

// → Tomorrow / → Mon: one click moves a Slack row's due date, or a ClickUp reminder's check-in.
document.addEventListener("click", async (event) => {
  const b = event.target.closest("[data-sl-quick]");
  if (!b) return;
  const row = b.closest(".sl-row");
  b.disabled = true;
  try {
    const action = b.dataset.slQuickAction === "checkIn" ? "checkIn" : "due";
    await slackPost({ edit: { key: b.dataset.slKey, action, value: b.dataset.slQuick } });
    const item = (slackTodo.data?.lists ?? []).find((i) => i.key === b.dataset.slKey);
    if (item) item[action] = b.dataset.slQuick;
    slackRedraw();
  } catch (err) {
    b.disabled = false;
    const m = row?.querySelector(".sl-meta");
    if (m) m.textContent = `Not moved: ${err.message}`;
    else alert(`Not moved: ${err.message}`);
  }
});
document.addEventListener("click", async (event) => {
  const b = event.target.closest("[data-sl-done]");
  if (!b) return;
  b.disabled = true;
  const res = await fetch(`${FN}/slack-todos`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ done: b.dataset.slDone, reminderId: b.dataset.slReminder || undefined }) });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    b.disabled = false;
    return alert(`Not done: ${body.error ?? `HTTP ${res.status}`}`);
  }
  for (const k of ["todos", "reminders", "saved", "lists"]) if (slackTodo.data?.[k]) slackTodo.data[k] = slackTodo.data[k].filter((i) => i.key !== b.dataset.slDone);
  slackRedraw();
});

const dropSlackItem = (key) => {
  for (const k of ["todos", "reminders", "saved", "lists"]) if (slackTodo.data?.[k]) slackTodo.data[k] = slackTodo.data[k].filter((i) => i.key !== key);
};
const slackPost = async (payload) => {
  const res = await fetch(`${FN}/slack-todos`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
  return body;
};
document.addEventListener("click", async (event) => {
  const t = event.target;
  const openB = t.closest("[data-sl-open]");
  if (openB) {
    const same = slackTodo.open?.key === openB.dataset.slKey && slackTodo.open?.what === openB.dataset.slOpen;
    slackTodo.open = same ? null : { key: openB.dataset.slKey, what: openB.dataset.slOpen };
    slackTodo.msg = null;
    return slackRedraw();
  }
  if (t.closest("[data-sl-close]")) {
    slackTodo.open = null;
    return slackRedraw();
  }
  const dis = t.closest("[data-sl-dismiss]");
  const done = t.closest("[data-sl-complete]");
  const set = t.closest("[data-sl-set]");
  const copy = t.closest("[data-sl-copy]");
  const remind = t.closest("[data-sl-remind]");
  if (!dis && !done && !set && !copy && !remind) return;
  const b = dis ?? done ?? set ?? copy ?? remind;
  const panel = b.closest(".sl-row, .sl-card");
  const say = (text) => {
    slackTodo.msg = text;
    const m = panel?.querySelector(".sl-msg");
    if (m) m.textContent = text;
  };
  if (copy) {
    try {
      await navigator.clipboard.writeText(panel.querySelector("[data-sl-text]").value);
      say("Copied.");
    } catch {
      say("The browser would not copy. Select the text and copy it.");
    }
    return;
  }
  b.disabled = true;
  try {
    if (dis) {
      await slackPost({ dismiss: dis.dataset.slDismiss });
      dropSlackItem(dis.dataset.slDismiss);
    } else if (done) {
      const isCu = (slackTodo.data?.lists ?? []).some((i) => i.key === done.dataset.slComplete && i.source === "clickup");
      if (!confirm(isCu ? "Mark this reminder complete in ClickUp? It leaves the open list." : "Tick this off in your Slack List? It leaves the open list (the row is not deleted).")) return (b.disabled = false);
      await slackPost({ edit: { key: done.dataset.slComplete, action: "complete" } });
      dropSlackItem(done.dataset.slComplete);
    } else if (set) {
      const action = set.dataset.slSet;
      const value = action === "assignee" ? panel.querySelector("[data-sl-person]").value : panel.querySelector("[data-sl-date]").value;
      await slackPost({ edit: { key: set.dataset.slKey, action, value } });
      const row = (slackTodo.data?.lists ?? []).find((i) => i.key === set.dataset.slKey);
      if (row) row[action === "assignee" ? "owner" : action] = value;
      slackTodo.open = null;
    } else if (remind) {
      const at = panel.querySelector("[data-sl-at]")?.value;
      if (!at) return say("Pick a time.");
      const res = await fetch(`${FN}/slack-schedule`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ to: remind.dataset.slRemind, text: panel.querySelector("[data-sl-text]").value, postAt: new Date(at).toISOString() }) });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
      b.disabled = false;
      return say(`It will land in your own Slack DM ${new Date(body.postAt).toLocaleString(undefined, { weekday: "short", hour: "numeric", minute: "2-digit" })}. Nothing goes to ${remind.dataset.slRemind}.`);
    }
    slackRedraw();
  } catch (err) {
    b.disabled = false;
    if (panel?.querySelector(".sl-msg")) say(`Not done: ${err.message}`);
    else alert(`Not done: ${err.message}`);
  }
});

async function loadMoves() {
  if (moves.loading) return;
  moves.loading = true;
  if (!slackTodo.data && !slackTodo.loading) loadSlackTodos();
  try {
    const res = await fetch(`${FN}/focus`);
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
    moves.data = body;
    moves.error = null;
  } catch (err) {
    moves.error = `Could not load today's rock moves: ${err.message}`;
  } finally {
    moves.loading = false;
    slackRedraw();
    if (state.report) renderTopThree(state.report.flags ?? []);
  }
}

async function movesChange(change) {
  if (moves.busy) return;
  moves.busy = true;
  try {
    const res = await fetch(`${FN}/focus`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ change }) });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
    moves.data = body;
    moves.error = null;
  } catch (err) {
    moves.error = err.message;
  } finally {
    moves.busy = false;
    slackRedraw();
    if (state.report) renderTopThree(state.report.flags ?? []);
  }
}

const SOURCE_WORD = { course: "Rock check", plan: "Quarter plan", ticket: "Your ticket", own: "Your move" };

/**
 * A move's text split for display, so the rock is named once (in the label above) and the
 * how-to is secondary: "Bundles 2.0 — check in on each in the standup: mark it done, or set a
 * new date and say why (with Blake)" → title "Check in on each in the standup", with "Blake",
 * how "Mark it done, or set a new date and say why".
 */
function moveParts(m) {
  let t = String(m.text ?? "");
  const rock = m.impact?.rockTitle;
  if (rock && t.startsWith(`${rock} — `)) t = t.slice(rock.length + 3);
  let withWhom = null;
  const w = t.match(/\s\(with ([^)]+)\)$/);
  if (w) { withWhom = w[1]; t = t.slice(0, w.index); }
  let how = null;
  if (m.source === "course") {
    const i = t.indexOf(": ");
    if (i > 0) { how = t.slice(i + 2); t = t.slice(0, i); }
  }
  const cap = (x) => (x ? x[0].toUpperCase() + x.slice(1) : x);
  return { title: cap(t), how: cap(how), withWhom };
}

/** The label above a move: the rock it moves, its course, and where the move came from. */
function rockLabel(m) {
  const i = m.impact ?? {};
  const course = i.course ?? "on";
  return `<div class="mv-rock">
      <span class="mv-rock-name"><span class="mv-dot ${esc(course)}" aria-hidden="true"></span>${esc(i.rockTitle ?? "No rock")}</span>
      ${course !== "on" ? `<span class="mv-course ${esc(course)}">${esc(COURSE_WORD[course])}</span>` : ""}
      ${m.source ? `<span class="mv-src">${esc(SOURCE_WORD[m.source] ?? "")}</span>` : ""}
    </div>`;
}

function moveTitle(m, parts) {
  const text = m.url ? `<a href="${esc(m.url)}" target="_blank" rel="noreferrer">${esc(parts.title)}</a>` : esc(parts.title);
  return `<span class="mv-text">${text}${parts.withWhom ? ` <span class="mv-with">with ${esc(parts.withWhom)}</span>` : ""}</span>`;
}

/** What it moves, as short labelled rows. `full` adds the tactic and the definition of done. */
function impactFacts(i, { full }) {
  if (!i) return "";
  const rows = [
    i.milestone ? ["Milestone", `${esc(i.milestone.label)}: ${esc(i.milestone.deliverable)}`] : null,
    full && i.tactic ? ["Tactic", `${esc(i.tactic.title)}${i.tactic.kpi ? ` <span class="mv-kpi">KPI ${esc(i.tactic.kpi)}</span>` : ""}`] : null,
    full && i.definitionOfDone ? ["Done means", esc(i.definitionOfDone)] : null,
  ].filter(Boolean);
  if (!rows.length) return "";
  return `<dl class="mv-facts">${rows.map(([k, v]) => `<dt>${k}</dt><dd title="${esc(v.replace(/<[^>]+>/g, ""))}">${v}</dd>`).join("")}</dl>`;
}

/* Focus blocks: a 25-minute timer per move, kept in this browser only (a convenience; the
   start time itself is saved with the move). */
function focusTimers() {
  try { return JSON.parse(localStorage.getItem("mv-focus") ?? "{}") ?? {}; } catch { return {}; }
}
function setFocusTimer(id, endsAt) {
  const all = focusTimers();
  if (endsAt) all[id] = endsAt; else delete all[id];
  try { localStorage.setItem("mv-focus", JSON.stringify(all)); } catch { /* private window: the timer just is not kept */ }
}
const mins = (ms) => Math.max(0, Math.round(ms / 60000));
function tickMoves() {
  const now = Date.now();
  for (const el of document.querySelectorAll("[data-mv-since]")) {
    const m = mins(now - Date.parse(el.dataset.mvSince));
    el.textContent = m < 1 ? "just started" : m < 60 ? `${m} min in` : `${Math.floor(m / 60)} h ${m % 60} min in`;
  }
  for (const el of document.querySelectorAll("[data-mv-ends]")) {
    const left = Number(el.dataset.mvEnds) - now;
    if (left > 0) {
      const sec = Math.ceil(left / 1000);
      el.textContent = `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")} left`;
    } else if (!el.classList.contains("up")) {
      el.classList.add("up");
      el.textContent = "Time's up. Done, or another 25?";
    }
  }
}
setInterval(tickMoves, 1000);

/** What to copy to get it moving: a note to the rock owner, or the stand-up line. */
function kickoffNote(m, parts) {
  const i = m.impact ?? {};
  const lower = (x) => (x ? x[0].toLowerCase() + x.slice(1) : x);
  if (parts.withWhom) {
    return {
      label: `Copy note to ${parts.withWhom}`,
      text: `Hi ${parts.withWhom}, quick one on ${i.rockTitle}: ${lower(m.why ?? parts.title)}.${parts.how ? ` Can you ${lower(parts.how)}?` : ""} Thanks!`,
    };
  }
  return { label: "Copy stand-up line", text: `Today: ${parts.title} (moves ${i.rockTitle})` };
}

/** The started move: how long it has run, the first step, and one click to each place the work happens. */
function kickoff(m, parts) {
  const i = m.impact ?? {};
  const ends = focusTimers()[m.id];
  const note = kickoffNote(m, parts);
  const links = [
    m.url ? `<a class="mv-go primary" href="${esc(m.url)}" target="_blank" rel="noreferrer">Open in ClickUp ↗</a>` : "",
    i.rockId ? `<a class="mv-go" href="#rocks/${encodeURIComponent(i.rockId)}">Open rock</a>` : "",
    m.source === "plan" ? `<a class="mv-go" href="#plan">Quarter plan</a>` : "",
  ].join("");
  return `<div class="mv-kick">
      <div class="mv-live"><span class="mv-pulse" aria-hidden="true"></span>In progress · <span data-mv-since="${esc(m.startedAt)}"></span>
        ${ends ? `<span class="mv-timer" data-mv-ends="${esc(ends)}"></span>` : ""}</div>
      ${parts.how ? `<p class="mv-step"><span class="mv-k">First step</span> ${esc(parts.how)}.</p>` : ""}
      <div class="mv-kick-acts">
        ${links}
        <button type="button" class="mv-go" data-mv="copy" data-mv-id="${esc(m.id)}">${moves.copied === m.id ? "Copied ✓" : esc(note.label)}</button>
        <button type="button" class="mv-go" data-mv="focus" data-mv-id="${esc(m.id)}">${ends && Number(ends) > Date.now() ? "Stop timer" : `Focus ${FOCUS_MIN} min`}</button>
      </div>
    </div>`;
}

function moveCard(m) {
  const parts = moveParts(m);
  if (m.doneAt) {
    const at = new Date(m.doneAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    return `<div class="mv-card done${moves.just === m.id ? " just" : ""}">
        <span class="mv-check" aria-hidden="true">✓</span>
        <span class="mv-done-text"><span class="mv-text">${esc(parts.title)}</span>
          <span class="mv-ack">${esc(m.impact?.rockTitle ?? "The rock")} moved · ${esc(at)}</span></span>
        <button type="button" class="link-btn" data-mv="undo" data-mv-id="${esc(m.id)}">Undo</button>
      </div>`;
  }
  const started = Boolean(m.startedAt);
  return `<div class="mv-card${started ? " started" : ""}">
      ${rockLabel(m)}
      <div class="mv-head">
        ${moveTitle(m, parts)}
        <span class="mv-acts">
          ${started
            ? `<button type="button" class="sm" data-mv="done" data-mv-id="${esc(m.id)}">Done</button>`
            : `<button type="button" class="sm" data-mv="start" data-mv-id="${esc(m.id)}">Start</button>
               <button type="button" class="ghost sm" data-mv="done" data-mv-id="${esc(m.id)}">Done</button>`}
          <button type="button" class="link-btn" data-mv="remove" data-mv-id="${esc(m.id)}" title="Take it off today's list">Drop</button>
        </span>
      </div>
      ${started ? kickoff(m, parts) : parts.how ? `<p class="mv-how">${esc(parts.how)}.</p>` : ""}
      ${m.why && m.source !== "plan" ? `<p class="mv-why" title="${esc(m.why)}"><span class="mv-k">Why now</span> ${esc(m.why)}</p>` : ""}
      ${impactFacts(m.impact, { full: true })}
    </div>`;
}

function suggestionRow(m) {
  const parts = moveParts(m);
  return `<div class="mv-sug">
      ${rockLabel(m)}
      <div class="mv-head">
        ${moveTitle(m, parts)}
        <span class="mv-acts">
          <button type="button" class="sm" data-mv="start-new" data-mv-id="${esc(m.id)}" title="Add it to today and start now">Start now</button>
          <button type="button" class="ghost sm" data-mv="pick" data-mv-id="${esc(m.id)}" title="Add it to today's list to start later">Later today</button>
        </span>
      </div>
      ${m.why && m.source !== "plan" ? `<p class="mv-why" title="${esc(m.why)}">${esc(m.why)}</p>` : ""}
      ${impactFacts(m.impact, { full: false })}
    </div>`;
}

/** Monday to Friday of this week; days after today are shown empty. */
function weekDays(d) {
  const seen = new Map(d.week.days.map((x) => [x.dateKey, x]));
  const start = d.week.days[0]?.dateKey ?? d.today;
  const out = [];
  for (let n = 0; n < 5; n += 1) {
    const key = new Date(Date.parse(`${start}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
    out.push({ dateKey: key, ...(seen.get(key) ?? { picked: 0, done: 0 }), future: key > d.today });
  }
  return out;
}

function renderMoves() {
  renderOwnWork();
  renderRockMoves();
}

/* Your own work, on Start here: reviews waiting on you, to-dos and your tickets. Rock moves
   moved to their own page under Rocks (Alex, 2026-12-08: "all rocks should move to a top-level
   rocks tab ... move it out of start here"). */
function renderOwnWork() {
  const host = $("focus");
  if (!host) return;
  const reviews = myReviewTickets();
  const mySlack = (slackTodo.data?.todos ?? []).length + (slackTodo.data?.reminders ?? []).length + (slackTodo.data?.saved ?? []).length + (slackTodo.data?.lists ?? []).length;
  const mineOpen = myOpenTickets();
  const count = mineOpen.moving.length + mineOpen.todo.length + mySlack + reviews.length;
  const rockN = rockMovesBadge().n;
  host.innerHTML = `
    <div class="glass mv-glass">
      <header class="mv-header"><h2>Your own work</h2></header>
      <p class="mv-sub">${esc(count ? plural(count, "thing", "things") : "Reviews, to-dos and your tickets")}${rockN ? ` · <a href="#rockmoves">${esc(plural(rockN, "rock move", "rock moves"))} on Rocks →</a>` : ""}</p>
      ${reviews.length ? `<div class="mv-sec"><span>Waiting on your review <span class="mt-n">${reviews.length}</span></span><span class="meta">Your QA, VQA or review tickets someone is waiting on: clear these first</span></div><div class="mt-list">${reviews.map(myTicketRow).join("")}</div>` : ""}
      ${slackSection(["todos", "reminders", "lists", "saved"], "To-dos", "Your ClickUp reminders, Slack reminders and saved messages")}${myTicketsHtml()}
    </div>`;
}

/** The Rock moves page's badge: moves picked and not done, or, with none picked, the few
 * suggested (at most 3), so the tab says when there is a rock move to make today. */
function rockMovesBadge() {
  const d = moves.data;
  if (!d) return { n: 0, urgent: false };
  const open = d.picks.filter((p) => !p.doneAt).length;
  const suggested = d.picks.length ? 0 : Math.min(3, d.suggestions.filter((m) => m.source !== "ticket").length);
  return { n: open + suggested, urgent: false };
}

/* Rocks › Rock moves: the few things that move a rock today, picked and ticked off. */
function renderRockMoves() {
  const host = $("rockmoves");
  if (!host) return;
  const d = moves.data;
  if (!d) {
    host.innerHTML = `<div class="glass mv-glass">${moves.error ? `<p class="triage-error">${esc(moves.error)}</p>` : `<p class="meta">Loading today's rock moves…</p>`}</div>`;
    return;
  }
  const open = d.picks.filter((p) => !p.doneAt).sort((a, b) => Boolean(b.startedAt) - Boolean(a.startedAt));
  const done = d.picks.filter((p) => p.doneAt);
  const room = open.length < 3;
  const sugPool = d.suggestions.filter((m) => m.source !== "ticket");
  const sugs = room ? sugPool.slice(0, moves.more ? 6 : d.picks.length ? 2 : 3) : [];
  const hidden = sugPool.length - sugs.length;

  const meter = Array.from({ length: Math.max(3, d.picks.length) }, (_, n) =>
    `<span class="mv-seg${n < done.length ? " on" : n < d.picks.length ? " picked" : ""}"></span>`).join("");
  const days = weekDays(d)
    .map((day) => `<span class="mv-day${day.done ? " hit" : ""}${day.dateKey === d.today ? " today" : ""}${day.future ? " future" : ""}" title="${esc(day.dateKey)}: ${esc(day.done)} done of ${esc(day.picked)} picked">${esc(WEEKDAY(day.dateKey).slice(0, 2))}</span>`)
    .join("");
  const w = d.week;
  const shipped = d.shipped ?? [];
  const tally = [w.done ? plural(w.done, "move", "moves") : "", shipped.length ? `${plural(shipped.length, "ticket", "tickets")} shipped` : ""].filter(Boolean).join(" · ");
  const breakdown = w.rocks.length || shipped.length
    ? `<details class="mv-breakdown"><summary>${esc(tally)}</summary>
        ${w.rocks.length ? `<ul class="plain">${w.rocks.map((r) => `<li><span class="mv-n">${esc(r.n)}</span> ${esc(r.title)}</li>`).join("")}</ul>` : ""}
        ${shipped.length ? `<p class="mv-k">Shipped on rocks</p><ul class="plain">${shipped
          .map((t) => `<li>✓ ${t.url ? `<a href="${esc(t.url)}" target="_blank" rel="noreferrer">${esc(t.name)}</a>` : esc(t.name)} <span class="meta">${esc(t.rockTitle ?? "")}</span></li>`)
          .join("")}</ul>` : ""}
      </details>`
    : `<span class="meta">Nothing done yet this week</span>`;

  host.innerHTML = `
    <div class="glass mv-glass">
      <header class="mv-header">
        <h2>Today's rock moves</h2>
        ${d.picks.length ? `<div class="mv-meter" title="${esc(done.length)} of ${esc(d.picks.length)} rock moves done" aria-label="${esc(done.length)} of ${esc(d.picks.length)} done">${meter}</div>` : ""}
      </header>
      <p class="mv-sub">${esc(d.picks.length ? `${done.length}/${d.picks.length} rock moves done` : "Decisions and plan items that move a rock: pick up to three")}</p>
      ${moves.error ? `<p class="triage-error">${esc(moves.error)}</p>` : ""}
      ${open.length ? `<div class="mv-list">${open.map(moveCard).join("")}</div>` : ""}
      ${done.length ? `<div class="mv-list mv-done-list">${done.map(moveCard).join("")}</div>` : ""}
      ${sugs.length ? `${d.picks.length || hidden > 0 || moves.more ? `<div class="mv-sec"><span>${d.picks.length ? "More that would move a rock" : ""}</span>${hidden > 0 || moves.more ? `<button type="button" class="link-btn" data-mv="more">${moves.more ? "Fewer" : `${hidden} more`}</button>` : ""}</div>` : ""}
        <div class="mv-list">${sugs.map(suggestionRow).join("")}</div>` : ""}
      ${!d.suggestions.length && !d.picks.length ? `<p class="sub">Nothing suggested: every rock is on course and nothing on a rock is planned or yours this week. Add your own below.</p>` : ""}
      ${room ? (moves.adding
        ? `<form class="mv-add" data-mv-form>
            <input type="text" name="text" maxlength="200" placeholder="What will you do today?" required>
            <select name="rockId" required aria-label="Rock it moves"><option value="">Rock it moves…</option>${d.rocks.map((r) => `<option value="${esc(r.id)}">${esc(r.title)}</option>`).join("")}</select>
            <button type="submit" class="sm">Start now</button><button type="submit" class="ghost sm" data-later>Later today</button><button type="button" class="link-btn" data-mv="cancel">Cancel</button>
          </form>`
        : `<button type="button" class="link-btn mv-add-btn" data-mv="add">+ Add your own</button>`) : ""}
      <footer class="mv-week">
        <span class="mv-k">This week</span>
        <span class="mv-days">${days}</span>
        ${breakdown}
      </footer>
    </div>`;
  tickMoves();
  if (typeof renderTabBadgesOnly === "function") renderTabBadgesOnly();
}

/** Who is blocked: the person who asked, or whoever is doing the ticket. */
function waitingWho(f) {
  const v = f.values ?? {};
  if (f.rule === "nextstep.reply_owed" && v.who) return `${v.who} is waiting on your reply`;
  if (f.rule === "nextstep.awaiting_you") return v.doing ? `${v.doing} waiting on your review` : "Waiting on your review";
  return null;
}

/* ------------------------------ my open tickets ------------------------------
   First under My rock work: Alex's own open tickets, the ones already moving (anything
   past To Do) before the To Do ones, soonest due first. Each can be delegated: a drafted
   ask, in Alex's voice, for someone to take it on or help, to copy or schedule in Slack. */

function myOpenTickets() {
  const me = state.me != null ? String(state.me) : null;
  if (!me) return { moving: [], todo: [] };
  const mine = [...(state.flagCtx?.tasks?.values() ?? [])].filter(
    (t) => !t.archived && t.bucket !== "done" && (t.assignees ?? []).some((u) => String(u.id) === me),
  );
  const isTodo = (t) => stageOf(t).id === "start" || String(t.status ?? "").toLowerCase() === "to do";
  const byDue = (a, b) => (a.dueDate ?? Infinity) - (b.dueDate ?? Infinity) || (b.statusAge?.days ?? 0) - (a.statusAge?.days ?? 0);
  const reviewing = (t) => stageOf(t).id === "review";
  return {
    moving: mine.filter((t) => !isTodo(t) && !reviewing(t)).sort(byDue),
    todo: mine.filter(isTodo).sort(byDue),
    review: mine.filter(reviewing).sort(byDue),
  };
}

/**
 * Alex's tickets in QA, VQA or review with no "waiting on you" flag yet: someone's work
 * is waiting on Alex's check, so they count as unblocking others.
 */
function myReviewTickets() {
  const flagged = new Set(unblockFlags().map((f) => baseId(subjectOf(f).id)));
  return myOpenTickets().review.filter((t) => !flagged.has(String(t.id)));
}

/** "Robson is waiting on your QA", from the other people on the ticket. */
function reviewWaiting(t) {
  const others = (t.assignees ?? []).filter((u) => String(u.id) !== String(state.me)).map((u) => String(u.username ?? "").split(/\s+/)[0]).filter(Boolean);
  const what = String(t.status ?? "").toLowerCase() === "vqa" ? "VQA" : String(t.status ?? "").toLowerCase() === "qa" ? "QA" : "review";
  return others.length ? `${others.join(", ")} ${others.length === 1 ? "is" : "are"} waiting on your ${what}` : `Waiting on your ${what}`;
}

function dueText(t) {
  if (!t.dueDate) return "no due date";
  const midnight = (ms) => new Date(new Date(ms).toDateString()).getTime();
  const days = Math.round((midnight(t.dueDate) - midnight(Date.now())) / 86_400_000);
  const on = new Date(t.dueDate).toLocaleDateString(undefined, { month: "short", day: "numeric" });
  return days < 0 ? `overdue, due ${on}` : days === 0 ? "due today" : days === 1 ? "due tomorrow" : `due ${on}`;
}

function delegateText(task, to) {
  const f = ticketFacts(task);
  return [
    nudgeEmojis([task]),
    stageOf(task).id === "review"
      ? `${to ? `@${to} ` : ""}Could you do the ${reviewWaiting(task).replace(/^.* your /, "")} on "${task.name}" for me? ${f.where}${f.comment ? ` ${f.comment}` : ""}`
      : `${to ? `@${to} ` : ""}Could you take "${task.name}" on, or help me move it forward? ${f.where}${f.comment ? ` ${f.comment}` : ""}`,
    `Happy to walk you through where it is and what's left. Just want to make sure it keeps moving and doesn't wait on me. Feel free to adjust the approach however you think works best. Thanks!${task.url ? `\n${task.url}` : ""}`,
  ].filter(Boolean).join("\n\n");
}

function myTicketRow(t) {
  const stage = stageOf(t);
  const due = dueText(t);
  const late = /^overdue/.test(due) || due === "due today";
  const open = moves.delegate === String(t.id);
  // Whoever is already on the ticket (for a QA, the person waiting on it) goes last.
  const onIt = new Set((t.assignees ?? []).map((u) => String(u.id)));
  const people = (state.people ?? [])
    .filter((p) => String(p.clickupUserId) !== String(state.me))
    .sort((a, b) => onIt.has(String(a.clickupUserId)) - onIt.has(String(b.clickupUserId)))
    .map((p) => p.name);
  return `<div class="mt-row${open ? " open" : ""}">
      <div class="mt-line">
        <span class="mt-status st-${esc(stage.id)}">${esc(t.status ?? "open")}</span>
        <span class="mt-name">${t.url ? `<a href="${esc(t.url)}" target="_blank" rel="noreferrer">${esc(t.name)}</a>` : esc(t.name)}</span>
        <span class="mt-meta${late ? " late" : ""}">${stage.id === "review" ? `${esc(reviewWaiting(t))} · ` : ""}${esc(due)}${t.bigSwing?.label ? ` · ${esc(t.bigSwing.label)}` : ""}</span>
        <span class="mt-acts">
          ${t.url ? `<a class="ql" href="${esc(t.url)}" target="_blank" rel="noreferrer">ClickUp ↗</a>` : ""}
          <button type="button" class="ghost sm" data-mv-delegate="${esc(t.id)}">${open ? "Close" : "Delegate"}</button>
        </span>
      </div>
      ${open ? `<div class="delegate-panel">
          <label>To <select id="tp-person" class="sm" data-delegate-to="${esc(t.id)}">${people.map((n) => `<option value="${esc(n)}">${esc(n)}</option>`).join("")}</select></label>
          <label class="wide">Message <span class="meta">Copy it to send yourself, or schedule it below.</span>
            <textarea id="tp-text" rows="7">${esc(delegateText(t, people[0]))}</textarea></label>
          <div class="bar"><button type="button" class="sm" data-delegate-copy>Copy</button><span class="meta delegate-msg"></span></div>
          ${scheduleRow()}
        </div>` : ""}
    </div>`;
}

function myTicketsHtml() {
  const { moving, todo } = myOpenTickets();
  if (!moving.length && !todo.length) return "";
  const sec = (label, sub, list) => (list.length ? `<div class="mv-sec"><span>${esc(label)} <span class="mt-n">${list.length}</span></span><span class="meta">${esc(sub)}</span></div><div class="mt-list">${list.map(myTicketRow).join("")}</div>` : "");
  return sec("In flight", "Your tickets already moving. Finish these first.", moving) + sec("To do", "Yours, not started yet.", todo);
}

/** The people waiting on Alex, one row each; a row opens to the full card (reply, Done, ×). */
function unblockList(list, reviews = []) {
  if (!list.length && !reviews.length) return `<p class="sub mv-clear">✓ Nobody is waiting on you in ClickUp right now.</p>`;
  const row = (f) =>
    moves.open.has(f.id)
      ? `<div class="q-opened">${flagCard(f)}<button type="button" class="link-btn" data-mv-open="${esc(f.id)}">Close</button></div>`
      : queueRow(f, { who: waitingWho(f) }).replace(`data-q-open="${esc(f.id)}"`, `data-mv-open="${esc(f.id)}"`);
  return `<p class="mv-unblock-sub">Someone is waiting on your reply or review. Clear these first so their work keeps moving.</p>
    ${list.length ? `<div class="q-list">${list.map(row).join("")}</div>` : ""}
    ${reviews.length ? `<div class="mv-sec"><span>Your QA <span class="mt-n">${reviews.length}</span></span><span class="meta">Tickets waiting on your QA, VQA or review</span></div><div class="mt-list">${reviews.map(myTicketRow).join("")}</div>` : ""}`;
}

function onMovesClick(event) {
  const t = event.target.closest("[data-mv-tab]");
  if (t) { moves.tab = t.dataset.mvTab; return renderMoves(); }
  const dg = event.target.closest("[data-mv-delegate]");
  if (dg) {
    moves.delegate = moves.delegate === dg.dataset.mvDelegate ? null : dg.dataset.mvDelegate;
    return renderMoves();
  }
  const cp = event.target.closest("[data-delegate-copy]");
  if (cp) {
    const panel = cp.closest(".delegate-panel");
    const msg = panel.querySelector(".delegate-msg");
    navigator.clipboard?.writeText(panel.querySelector("#tp-text").value).then(
      () => { msg.textContent = "Copied."; },
      () => { msg.textContent = "The browser would not copy. Select the message and copy it by hand."; },
    );
    return;
  }
  const o = event.target.closest("[data-mv-open]");
  if (o) {
    const id = o.dataset.mvOpen;
    moves.open.has(id) ? moves.open.delete(id) : moves.open.add(id);
    return renderMoves();
  }
  const b = event.target.closest("[data-mv]");
  if (!b) return;
  const id = b.dataset.mvId;
  const act = b.dataset.mv;
  if (act === "more") { moves.more = !moves.more; return renderMoves(); }
  if (act === "add") { moves.adding = true; renderMoves(); return $("rockmoves")?.querySelector("[data-mv-form] input")?.focus(); }
  if (act === "cancel") { moves.adding = false; return renderMoves(); }
  if (act === "pick") return movesChange({ pick: { id } });
  if (act === "start-new") return movesChange({ pick: { id }, start: true });
  if (act === "start") return movesChange({ start: id });
  if (act === "focus") {
    const on = Number(focusTimers()[id] ?? 0) > Date.now();
    setFocusTimer(id, on ? null : Date.now() + FOCUS_MIN * 60000);
    return renderMoves();
  }
  if (act === "copy") {
    const m = moves.data?.picks.find((p) => p.id === id);
    if (!m) return;
    navigator.clipboard?.writeText(kickoffNote(m, moveParts(m)).text).then(() => {
      moves.copied = id;
      renderMoves();
      setTimeout(() => { moves.copied = null; renderMoves(); }, 2000);
    }).catch(() => { moves.error = "Could not copy: the browser blocked the clipboard."; renderMoves(); });
    return;
  }
  if (act === "done") { moves.just = id; setFocusTimer(id, null); return movesChange({ done: id }); }
  if (act === "undo") return movesChange({ undo: id });
  if (act === "remove") return movesChange({ remove: id });
}

function onMovesChange(event) {
  const id = event.target.dataset?.delegateTo;
  if (!id) return;
  const task = state.flagCtx?.tasks.get(String(id));
  const box = event.target.closest(".delegate-panel")?.querySelector("#tp-text");
  if (task && box) box.value = delegateText(task, event.target.value);
}

function onMovesSubmit(event) {
  const form = event.target.closest("[data-mv-form]");
  if (!form) return;
  event.preventDefault();
  const text = form.text.value.trim();
  const rockId = form.rockId.value;
  if (!text || !rockId) return;
  moves.adding = false;
  movesChange({ pick: { text, rockId }, start: !(event.submitter && "later" in event.submitter.dataset) });
}
// Your own work (Start here) and Rock moves (Rocks) share these handlers.
for (const id of ["focus", "rockmoves"]) {
  $(id)?.addEventListener("click", onMovesClick);
  $(id)?.addEventListener("change", onMovesChange);
  $(id)?.addEventListener("submit", onMovesSubmit);
}

// Pages that were folded into others: an old link or bookmark lands on the one that replaced it.
/* ------------------------- Cleaning, Metrics, Daily summary -------------------------
   Pages for the areas Alex named on 2026-11-20. Cleaning and Metrics list flags from the
   readout as queue rows (Dismiss / Never show again; click a row for the full card).
   The Daily summary is the short post: wins, in progress, asks, metrics. */

const pageOpen = new Set();
function flagRows(flags) {
  return `<div class="q-list">${flags
    .map((f) => (pageOpen.has(f.id) ? `<div class="q-opened">${flagCard(f)}<button type="button" class="link-btn" data-page-open="${esc(f.id)}">Close</button></div>` : queueRow(f).replaceAll(`data-q-open="${esc(f.id)}"`, `data-page-open="${esc(f.id)}"`)))
    .join("")}</div>`;
}
document.addEventListener("click", (event) => {
  const b = event.target.closest("[data-page-open]");
  if (!b) return;
  const id = b.dataset.pageOpen;
  pageOpen.has(id) ? pageOpen.delete(id) : pageOpen.add(id);
  renderCleaning();
  renderRockRisk();
  renderMetrics();
});

function renderCleaning() {
  const root = $("cleaning");
  if (!root || $("view-cleaning")?.classList.contains("hidden")) return;
  if (!state.report) return void (root.innerHTML = `<p class="sub">Loading the readout…</p>`);
  const list = tidyFlags();
  // Done tickets have their own tidying page under Team; one button gets there from here.
  const kept = keptDrift();
  const done = (drift.tickets ?? []).filter((t) => !kept.has(driftKey(t))).length + needsRock().length + needsTactic().length;
  const toDone = `<a class="start-step cl-done" href="#donehygiene"><b>Done tickets: assignees, rocks and tactics →</b><span class="meta">${done ? `${esc(plural(done, "done ticket", "done tickets"))} to tidy on Ticket Hygiene` : "Ticket Hygiene: nothing to tidy"}</span></a>`;
  root.innerHTML = toDone + (list.length ? `<p class="meta">${esc(plural(list.length, "tidy-up", "tidy-ups"))} open on open tickets.</p>${flagRows(list)}` : `<p class="sub mv-clear">✓ Nothing to tidy on open tickets. They have their fields filled in.</p>`);
}

/* Meetings (Alex, 2026-12-08: "a meetings top level tab that will integrate with my google
   calendar and help me prep ... all meeting 1 to 2 days out and i just check mark them").
   /meetings reads the calendar (read only); the marks are his. The words to send are
   copied, never sent. */
const meetingsUi = { data: null, at: 0, loading: null, copied: null };
async function loadMeetings(force = false) {
  if (!force && meetingsUi.data && Date.now() - meetingsUi.at < 5 * 60_000) return meetingsUi.data;
  if (meetingsUi.loading) return meetingsUi.loading;
  meetingsUi.loading = (async () => {
    try {
      const res = await fetch(`${FN}/meetings`, { headers: { accept: "application/json" } });
      const body = await res.json().catch(() => ({}));
      meetingsUi.data = res.ok ? body : { error: body.error ?? `The meetings could not load (${res.status}).` };
    } catch (err) {
      meetingsUi.data = { error: `The meetings could not load: ${err.message}` };
    }
    meetingsUi.at = Date.now();
    meetingsUi.loading = null;
    // Grey the top tab while the calendar cannot be read.
    const off = meetingsOff(meetingsUi.data);
    const tab = document.querySelector('#tabs .tab[data-group="meetings"]');
    tab?.classList.toggle("tab-off", Boolean(off));
    if (tab) tab.title = off ? `Not working: ${off}` : "Prep for the next two working days of meetings";
    renderTabBadgesOnly();
    return meetingsUi.data;
  })();
  return meetingsUi.loading;
}
function meetingsBadge() {
  const d = meetingsUi.data;
  const left = toPrep(d, d?.marks ?? {});
  return { n: left.length, urgent: left.some((m) => m.dayKey === d?.days?.next) };
}
function meetingPoints(teamId) {
  const person = (state.people ?? []).find((p) => String(p.clickupUserId) === String(teamId));
  if (!person || !state.report) return [];
  try {
    return talkingPoints(person, personData(person));
  } catch {
    return [];
  }
}
function renderMeetings() {
  const root = $("meetings");
  if (!root || $("view-meetings")?.classList.contains("hidden")) return;
  const d = meetingsUi.data;
  if (!d) return void (root.innerHTML = `<p class="sub">Reading your calendar…</p>`);
  if (d.configured === false) {
    return void (root.innerHTML = `<div class="note"><strong>Connect your calendar.</strong> Missing: ${esc(d.missing.join(" and "))}.<ol>${d.setup.map((s) => `<li>${esc(s)}</li>`).join("")}</ol></div>`);
  }
  if (d.error) return void (root.innerHTML = `<div class="note"><strong>Calendar not read.</strong> ${esc(d.error)}</div><button type="button" class="ghost sm" data-mt-reload>Try again</button>`);
  const tz = d.timeZone ?? "America/Chicago";
  const marks = d.marks ?? {};
  const ctx = { talkingPoints: meetingPoints, timeZone: tz };
  const time = (iso) => new Date(iso).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: tz });
  const card = (m) => {
    const mark = marks[m.id]?.status;
    const hints = prepHints(m, ctx);
    const people = m.people.map((p) => (p.teamId ? `<a href="#people/${encodeURIComponent(p.teamId)}">${esc(p.name)}</a>` : esc(p.name)) + (p.response === "declined" ? ' <span class="meta">(declined)</span>' : "")).join(", ");
    const more = m.peopleCount > m.people.length ? ` and ${m.peopleCount - m.people.length} more` : "";
    const copyBtn = (kind, label) => `<button type="button" class="ghost sm" data-mt-copy="${esc(kind)}" data-mt-id="${esc(m.id)}">${meetingsUi.copied === `${kind}:${m.id}` ? "Copied" : esc(label)}</button>`;
    const copies = [...new Set(hints.map((h) => h.copy).filter(Boolean))].map((k) => copyBtn(k, k === "ask" ? "Copy the ask" : "Copy an agenda")).join(" ");
    return `<div class="glass mt-card${mark ? " mt-done" : ""}">
      <div class="mt-head">
        <span class="mt-time">${esc(time(m.start))}${m.end ? `–${esc(time(m.end))}` : ""}</span>
        <strong class="mt-title">${m.htmlLink ? `<a href="${esc(m.htmlLink)}" target="_blank" rel="noreferrer">${esc(m.title)}</a>` : esc(m.title)}</strong>
        <span class="grow"></span>
        ${mark ? `<span class="chip ${mark === "prepped" ? "good" : ""}">${mark === "prepped" ? "✓ Prepped" : "Not needed"}</span> <button type="button" class="link-btn" data-mt-mark="" data-mt-id="${esc(m.id)}" data-mt-day="${esc(m.dayKey)}">Undo</button>`
          : `<button type="button" class="ghost sm" data-mt-mark="prepped" data-mt-id="${esc(m.id)}" data-mt-day="${esc(m.dayKey)}">✓ Prepped</button> <button type="button" class="ghost sm" data-mt-mark="notNeeded" data-mt-id="${esc(m.id)}" data-mt-day="${esc(m.dayKey)}">Not needed</button>`}
      </div>
      <p class="meta">${m.organizerIsMe ? "You organize" : `From ${esc(m.organizer)}`} · ${esc(m.peopleCount)} ${m.peopleCount === 1 ? "other" : "others"}${m.recurring ? " · recurring" : ""}${m.video ? "" : " · no video link"}</p>
      ${mark ? "" : `<p class="mt-people">${people}${esc(more)}</p>
      ${hints.length ? `<ul class="mt-hints">${hints.map((h) => `<li class="sc-${esc(h.tone || "plain")}">${esc(h.text)}</li>`).join("")}</ul>` : `<p class="meta">Agenda in the invite; nothing else flagged.</p>`}
      ${copies ? `<div class="bar">${copies}</div>` : ""}
      ${m.links.length ? `<p class="meta">Linked: ${m.links.map((l) => `<a href="${esc(l.url)}" target="_blank" rel="noreferrer">${esc(l.title)} ↗</a>`).join(" · ")}</p>` : ""}
      ${m.hasAgenda ? `<details class="sc-list"><summary>Agenda in the invite</summary><pre class="mt-agenda">${esc(m.agenda)}</pre></details>` : ""}`}
    </div>`;
  };
  const section = (key, label, open = true) => {
    const list = d.meetings.filter((m) => m.dayKey === key);
    const left = list.filter((m) => !marks[m.id]).length;
    return `<details class="section"${open ? " open" : ""}><summary><h2>${esc(label)}, ${esc(fmtDay(key))}</h2><span class="sec-count">${esc(left)}</span></summary>
      ${list.length ? list.map(card).join("") : `<p class="sub">No meetings.</p>`}</details>`;
  };
  const lo = d.leftOut ?? {};
  const outBits = [[lo.declined, "declined"], [lo.allDay, "all-day"], [lo.cancelled, "cancelled"], [lo.blocks, "focus or out-of-office"], [d.solo, "with only you"]].filter(([n]) => n).map(([n, w]) => `${n} ${w}`);
  const diagnosis = d.detailsHidden && d.detailsHidden * 2 >= (d.events ?? 0)
    ? `<div class="flag sev-attention"><p class="msg"><strong>Google is giving the app free/busy times only.</strong> ${esc(plural(d.detailsHidden, "event came", "events came"))} with no title and no guests, so each looks like a block with only you. In Google Calendar › Settings › your calendar › Share with specific people, set the service account to <b>See all event details</b>. If that option is greyed out, your Workspace only lets calendars be shared outside the company as free/busy: a Google Workspace admin would need to allow "Share all information" for external sharing.</p></div>`
    : !d.meetings.length && d.events
      ? `<div class="note">Read ${esc(plural(d.events, "event", "events"))} from your calendar, none of them a meeting with other people in the next two working days. Left out: ${esc(outBits.join(", ") || "none")}${lo.otherDays ? `; ${esc(lo.otherDays)} on other days` : ""}.</div>`
      : !d.events
        ? `<div class="note">Google returned no events at all for these days. If you do have meetings, check MEETINGS_CALENDAR_ID is your own address (the Calendar ID under Settings › Integrate calendar).</div>`
        : "";
  root.innerHTML = `${diagnosis}
    <div class="bar"><span class="meta">Read ${esc(new Date(d.readAt).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" }))}${d.solo ? ` · ${esc(plural(d.solo, "block", "blocks"))} with only you left out` : ""}</span><span class="grow"></span><button type="button" class="ghost sm" data-mt-reload>Refresh</button></div>
    ${section(d.days.next, "Next working day")}
    ${section(d.days.after, "The day after")}
    ${section(d.days.today, "Later today", false)}`;
}
document.addEventListener("click", async (event) => {
  if (event.target.closest("[data-mt-reload]")) {
    meetingsUi.data = null;
    renderMeetings();
    await loadMeetings(true);
    return renderMeetings();
  }
  const copy = event.target.closest("[data-mt-copy]");
  if (copy) {
    const m = meetingsUi.data?.meetings?.find((x) => x.id === copy.dataset.mtId);
    if (!m) return;
    const ctx = { talkingPoints: meetingPoints, timeZone: meetingsUi.data.timeZone };
    await navigator.clipboard?.writeText(copy.dataset.mtCopy === "ask" ? askDraft(m, ctx) : agendaDraft(m, ctx));
    meetingsUi.copied = `${copy.dataset.mtCopy}:${m.id}`;
    renderMeetings();
    setTimeout(() => { meetingsUi.copied = null; renderMeetings(); }, 2000);
    return;
  }
  const mark = event.target.closest("[data-mt-mark]");
  if (!mark || !meetingsUi.data) return;
  const id = mark.dataset.mtId;
  const status = mark.dataset.mtMark || null;
  const before = { ...(meetingsUi.data.marks ?? {}) };
  meetingsUi.data.marks = { ...before };
  if (status) meetingsUi.data.marks[id] = { status, dayKey: mark.dataset.mtDay };
  else delete meetingsUi.data.marks[id];
  renderMeetings();
  renderTabBadgesOnly();
  try {
    const res = await fetch(`${FN}/meetings`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id, dayKey: mark.dataset.mtDay, status }) });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
    meetingsUi.data.marks = body.marks;
  } catch (err) {
    meetingsUi.data.marks = before;
    alert(`The mark was not saved: ${err.message}`);
  }
  renderMeetings();
  renderTabBadgesOnly();
});

/* Team › Sprint scorecard (Alex, 2026-12-08: "lets do number 2"): each weekly sprint's
   committed vs done, added, dropped, carried and on a rock, trended, with a retro that
   writes itself. Built by the pipeline (src/delta/sprint-scorecard.js). */
const scorecardUi = { week: null, copied: false };
function renderScorecard() {
  const root = $("scorecard");
  if (!root || $("view-scorecard")?.classList.contains("hidden")) return;
  if (!state.report) return void (root.innerHTML = `<p class="sub">Loading the readout…</p>`);
  const weeks = state.report.detail?.sprintScorecard ?? [];
  if (!weeks.length) return void (root.innerHTML = `<p class="sub">The scorecard appears after the next refresh: it is built from the stored 8 AM readouts.</p>`);
  const finished = weeks.filter((w) => !w.partial);
  const pick = weeks.find((w) => w.week === scorecardUi.week) ?? finished.at(-1) ?? weeks.at(-1);
  const prev = weeks[weeks.indexOf(pick) - 1] ?? null;
  const label = (w) => `${fmtDay(w.week)}${w.partial ? " (so far)" : ""}`;
  const p = (n, of) => (of ? `${scPct(n, of)}%` : "–");
  const rows = [...weeks].reverse().map((w) => `<tr${w === pick ? ' class="sc-on"' : ""}>
      <td><button type="button" class="link-btn" data-sc-week="${esc(w.week)}">${esc(label(w))}</button></td>
      <td class="num"><b>${esc(p(w.committedDone, w.committed))}</b> <span class="meta">${esc(w.committedDone)}/${esc(w.committed)}</span></td>
      <td class="num">${esc(w.added)}</td>
      <td class="num">${esc(w.done)}</td>
      <td class="num">${w.carried == null ? `<span class="meta" title="Known at next Monday's readout">${esc(w.notDone)} open</span>` : esc(w.carried)}</td>
      <td class="num">${esc(w.dropped)}</td>
      <td class="num">${esc(p(w.onRock, w.total))}</td>
    </tr>`).join("");
  const lines = retroLines(pick, prev);
  const people = (pick.people ?? []).map((x) => `<tr><td>${esc(x.name)}</td><td class="num">${esc(x.committed)}</td><td class="num">${esc(x.committedDone)}${x.committed ? ` <span class="meta">${esc(p(x.committedDone, x.committed))}</span>` : ""}</td><td class="num">${esc(x.added)}</td><td class="num">${esc(x.done)}</td><td class="num">${esc(x.notDone)}</td><td class="num">${esc(x.dropped)}</td></tr>`).join("");
  const list = (title, items, extra = () => "") => items?.length
    ? `<details class="sc-list"><summary>${esc(title)} <span class="mt-n">${esc(items.length)}</span></summary><ul class="plain">${items.map((t) => `<li>${t.url ? `<a href="${esc(t.url)}" target="_blank" rel="noreferrer">${esc(t.name)}</a>` : esc(t.name)} <span class="meta">${esc([(t.who ?? []).join(", ") || "nobody assigned", t.status, extra(t)].filter(Boolean).join(" · "))}</span></li>`).join("")}</ul></details>`
    : "";
  root.innerHTML = `
    <div class="glass sc-retro">
      <header class="mv-header"><h2>Retro: week of ${esc(label(pick))}</h2>
        <button type="button" class="ghost sm" data-sc-copy>${scorecardUi.copied ? "Copied" : "Copy the retro"}</button></header>
      <p class="meta">${esc(plural(pick.readouts, "readout", "readouts"))}, ${esc(fmtDay(pick.from))} to ${esc(fmtDay(pick.to))}. Planned means on the sprint at the week's first readout; parked tickets are left out.</p>
      <ul class="sc-lines">${lines.map((l) => `<li class="sc-${esc(l.tone || "plain")}">${esc(l.text)}</li>`).join("")}</ul>
      ${people ? `<div class="scroll"><table class="sc-people"><thead><tr><th>Person</th><th class="num">Planned</th><th class="num">Planned done</th><th class="num">Added</th><th class="num">Done</th><th class="num">Not done</th><th class="num">Dropped</th></tr></thead><tbody>${people}</tbody></table></div>` : ""}
      ${list(pick.carried == null ? "Still open" : "Not done", pick.lists?.notDone, (t) => (t.carried ? "carried over" : ""))}
      ${list("Added after Monday", pick.lists?.added, (t) => (t.done ? "done" : ""))}
      ${list("Left the sprint", pick.lists?.dropped)}
    </div>
    <h3>Sprint over sprint</h3>
    <div class="scroll"><table class="sc-trend">
      <thead><tr><th>Week of</th><th class="num" title="Planned tickets done">Planned done</th><th class="num">Added mid-sprint</th><th class="num">Done</th><th class="num">Carried over</th><th class="num">Left the sprint</th><th class="num">On a rock</th></tr></thead>
      <tbody>${rows}</tbody>
    </table></div>`;
}
document.addEventListener("click", (event) => {
  const w = event.target.closest("[data-sc-week]");
  if (w) {
    scorecardUi.week = w.dataset.scWeek;
    return renderScorecard();
  }
  if (!event.target.closest("[data-sc-copy]")) return;
  const weeks = state.report?.detail?.sprintScorecard ?? [];
  const pick = weeks.find((x) => x.week === scorecardUi.week) ?? weeks.filter((x) => !x.partial).at(-1) ?? weeks.at(-1);
  if (!pick) return;
  const prev = weeks[weeks.indexOf(pick) - 1] ?? null;
  navigator.clipboard?.writeText(retroText(pick, prev, { weekLabel: fmtDay(pick.week) })).then(() => {
    scorecardUi.copied = true;
    renderScorecard();
    setTimeout(() => { scorecardUi.copied = false; renderScorecard(); }, 2000);
  });
});

/* Rocks › Rocks at risk (Alex, 2026-12-08): rocks in trouble, ranked, then the rock and
   tactic setup to tidy, folded. Moved here from What needs you, same rows and actions. */
const rockPageOpen = (f, kind) => viewOf(f) === "open" && !isContextFlag(f) && rockPageKind(f) === kind;
function rockRiskFlags() {
  return rankedFlags((state.report?.flags ?? []).filter((f) => rockPageOpen(f, "risk")));
}
function rockSetupFlags() {
  return rankedFlags((state.report?.flags ?? []).filter((f) => rockPageOpen(f, "setup")));
}
function renderRockRisk() {
  const root = $("rockrisk");
  if (!root || $("view-rockrisk")?.classList.contains("hidden")) return;
  if (!state.report) return void (root.innerHTML = `<p class="sub">Loading the readout…</p>`);
  const risk = rockRiskFlags();
  const setup = rockSetupFlags();
  root.innerHTML = `${risk.length ? `<p class="meta">${esc(plural(risk.length, "rock alert", "rock alerts"))} open, most urgent first.</p>${flagRows(risk)}` : `<p class="sub mv-clear">✓ No rock is at risk or off course.</p>`}
    ${setup.length ? `<details class="section rr-setup"><summary><h2>Rock &amp; tactic setup</h2><span class="sec-count">${esc(setup.length)}</span></summary>
      <p class="meta">Low priority: linking, fields and check-ins to tidy when there is time.</p>${flagRows(setup)}</details>` : ""}`;
}

/** Test and store flags: open ones, plus the store moves shown for context. Calls first. */
function metricFlags() {
  const sev = { p1: 0, attention: 1, prompt: 2, info: 3 };
  return (state.report?.flags ?? [])
    .filter((f) => (String(f.layer) === "3" || String(f.layer) === "0") && ["open", "context"].includes(viewOf(f)))
    .sort((a, b) => (sev[a.severity] ?? 9) - (sev[b.severity] ?? 9) || Boolean(b.isNew) - Boolean(a.isNew));
}
/* ------------------------------ landing pages ------------------------------
   Alex, 2026-12-03: a Task Category "Landing Page" for any LP, usually from an outside
   requestor, surfaced on its own tab. Rules in public/landing-pages.js. */

function renderLandingPages() {
  const box = $("landingpages");
  if (!box || !state.report) return;
  const d = state.report.detail ?? {};
  const cfg = d.landingPagesSettings ?? {};
  const label = cfg.categoryLabel ?? "Landing Page";
  const tickets = [
    ...(d.clickup?.tasks ?? []).map((t) => ({ ...t, where: "sprint" })),
    ...(d.backlog?.items ?? []).map((t) => ({ ...t, where: "backlog" })),
  ];
  const lp = landingPages(tickets, { categoryLabel: label, requestTags: d.backlogCleanupSettings?.requestTags ?? ["outside-request"] });
  const lpOption = (d.backlog?.options?.taskCategory ?? []).find((o) => o.label === label);

  const row = (t) => {
    const p = String(t.priority ?? "").toLowerCase();
    const who = toPeople(t.assignees).map((x) => x.name);
    const asked = (t.requestor ?? []).map((u) => u.username);
    return `<tr>
      <td class="wrap">${t.url ? `<a href="${esc(t.url)}" target="_blank" rel="noreferrer">${esc(t.name)}</a>` : esc(t.name)}${t.outside ? ' <span class="chip warn">outside request</span>' : ""}</td>
      <td>${asked.length ? esc(asked.join(", ")) : '<span class="meta">—</span>'}</td>
      <td>${who.length ? initialsHtml(who) : "nobody"}</td>
      <td>${p ? `<span class="chip${p === "urgent" ? " bad" : p === "high" ? " warn" : ""}">${esc(PRIO_LABEL[p] ?? p)}</span>` : "—"}</td>
      <td>${esc(t.status ?? "")}</td>
      <td>${t.dueDate ? esc(dueText(t)) : '<span class="meta">no date</span>'}</td>
    </tr>`;
  };
  const table = (list) =>
    `<div class="scroll"><table><thead><tr><th>Ticket</th><th>Requestor</th><th>Owner</th><th>Priority</th><th>Status</th><th>Due</th></tr></thead><tbody>${list.map(row).join("")}</tbody></table></div>`;
  const bucket = (title, list, empty) =>
    `<details class="section" open><summary><h2>${esc(title)}</h2><span class="sec-count">${esc(list.length)}</span></summary>${list.length ? table(list) : `<p class="sub">${esc(empty)}</p>`}</details>`;

  const suggest = lp.suggest.length
    ? `<details class="section"><summary><h2>Looks like a landing page</h2><span class="sec-count">${esc(lp.suggest.length)}</span></summary>
        <p class="sub">Open tickets whose name reads like an LP but whose Task Category is something else. Set it to ${esc(label)} if it is one${lpOption ? " (backlog tickets from here)" : ""}.</p>
        ${lp.suggest
          .map((t) => bfRow(t, t.where === "backlog" && lpOption ? `<button type="button" class="ghost sm" data-bf-set="category" data-value="${esc(lpOption.id)}" data-id="${esc(t.id)}">Make it ${esc(label)}</button>` : "", ` · ${esc(t.where)} · now ${esc(t.taskCategory?.label ?? "no category")}`))
          .join("")}
      </details>`
    : "";

  box.innerHTML = `
    <p class="meta">${esc(plural(lp.total, "open landing page ticket", "open landing page tickets"))} · ${esc(lp.outside)} from outside requests${
      lp.byRequestor.length ? ` · asked by ${lp.byRequestor.map((r) => `${esc(r.name)} ${esc(r.count)}`).join(", ")}` : ""
    }</p>
    ${bfNote.text ? `<p class="meta${bfNote.error ? " triage-error" : ""}">${esc(bfNote.text)}</p>` : ""}
    ${bucket("Current sprint", lp.sprint, "No landing page ticket on the sprint.")}
    ${bucket("Backlog", lp.backlog, "No landing page ticket in the backlog.")}
    ${suggest}`;
}

/* ------------------------------- live tests -------------------------------
   Alex, 2026-12-03: "what test are live at a glance across what pages and ... should we
   be launching another test or is our testing capacity basically maxed out". Rules in
   public/test-capacity.js. */

const PACE_STATE = {
  call: ["bad", "Ready for a call"],
  flat: ["bad", "Call it: no result"],
  "gate-met": ["warn", "Past the gate, no clear result"],
  reading: ["", "Heading to the gate"],
  slow: ["warn", "Too slow to read out"],
};

/** Open ClickUp tickets marked launch-ready, sprint and backlog, once each. */
function launchQueue(d, settings) {
  const labels = (settings.launchReadyLabels ?? ["Test is Launch Ready"]).map((l) => String(l).toLowerCase());
  const seen = new Set();
  return [
    ...(d.clickup?.tasks ?? []).map((t) => ({ ...t, where: "sprint" })),
    ...(d.backlog?.items ?? []).map((t) => ({ ...t, where: "backlog" })),
  ].filter((t) => t.bucket !== "done" && labels.includes(String(t.readyToStart?.label ?? "").toLowerCase()) && !seen.has(t.id) && seen.add(t.id));
}

function renderLiveTests() {
  const box = $("livetests");
  if (!box || !state.report) return;
  const d = state.report.detail ?? {};
  const ig = d.intelligems;
  const settings = { ...(d.testCapacitySettings ?? {}), pageCodes: liveCodes(d) };
  if (!ig?.tests) {
    box.innerHTML = `<div class="note"><strong>Tests not loaded.</strong> ${esc(state.report.sections?.intelligems?.reason ?? "The Intelligems pull did not run.")}</div>${pageCodesHtml(d)}`;
    return;
  }
  const queue = launchQueue(d, settings);
  const c = testCapacity(ig.tests, queue, { gate: settings.gate ?? undefined, maxDays: settings.maxDays, soonDays: settings.soonDays, codes: settings.pageCodes });

  const tone = { fix: "sev-p1", call: "sev-attention", hold: "sev-attention", go: "sev-info", idle: "sev-info" }[c.verdict.level];
  const head = { fix: "Fix first", call: "Call before you launch", hold: "Hold", go: "Yes, there is room", idle: "Room, but nothing queued" }[c.verdict.level];
  const where = (t) => {
    const dev = t.device ? ` <span class="chip">${esc(t.device)} only</span>` : "";
    if (t.scope === "checkout") return `<span class="chip warn">Checkout / shipping</span>${dev}`;
    if (t.scope === "sitewide") return `<span class="chip warn">Every page</span>${dev}`;
    const sends = (t.sends ?? []).length ? `<br><span class="meta">sends variant traffic to ${t.sends.map((p) => esc(pageLabel(p))).join(", ")}</span>` : "";
    const off = (t.excludes ?? []).length ? `<br><span class="meta">except ${t.excludes.map((p) => esc(pageLabel(p.path).replace(/^\//, ""))).join(", ")}</span>` : "";
    const named = t.fromName ? `<br><span class="meta">from its name: Intelligems has no page rule on it</span>` : "";
    return `${t.pages.map((p) => (p.match && p.match !== "equals" ? `${esc(pageLabel(p.path))} <span class="meta">(every page under it)</span>` : esc(pageLabel(p.path)))).join("<br>")}${off}${dev}${sends}${named}`;
  };
  const gateCell = (p) => {
    if (p.etaDays === 0) return "passed";
    if (p.etaDays == null) return "—";
    if (!Number.isFinite(p.etaDays)) return "no orders yet";
    return `~${esc(p.etaDays)} days <span class="meta">(${esc(new Date(p.gateDate).toLocaleDateString(undefined, { month: "short", day: "numeric", timeZone: "UTC" }))})</span>`;
  };
  const rows = c.tests
    .map((t) => {
      const [cls, label] = PACE_STATE[t.pace.state];
      const name = t.consoleUrl ? `<a href="${esc(t.consoleUrl)}" target="_blank" rel="noreferrer">${esc(t.name)}</a>` : esc(t.name);
      const paused = t.pace.paused.length ? `<br><span class="meta">paused at 0%: ${esc(t.pace.paused.join(", "))}</span>` : "";
      const rec = t.pace.state === "call" ? ` <strong>${esc(t.pace.recommendation)}</strong>` : "";
      return `<tr><td class="wrap">${name}${paused}</td><td class="wrap">${where(t)}</td><td>${esc(t.pace.days)}</td>
        <td>${esc(t.pace.minOrders ?? "—")} <span class="meta">${t.pace.ordersPerArmPerDay != null ? `(${esc(t.pace.ordersPerArmPerDay)}/day)` : ""}</span></td>
        <td>${gateCell(t.pace)}</td><td><span class="chip${cls ? ` ${cls}` : ""}">${esc(label)}</span>${rec}</td></tr>`;
    })
    .join("");

  const collisions = c.collisions.length
    ? `<div class="flag sev-p1"><p class="msg"><strong>Tests on the same page.</strong> Neither reads cleanly while both run.</p><ul class="plain">${c.collisions
        .map((x) => `<li>"${esc(x.a)}" and "${esc(x.b)}" both on ${esc(x.where)}</li>`)
        .join("")}</ul></div>`
    : "";

  const launch = c.launch.length
    ? `<ul class="plain">${c.launch
        .map((l) => `<li>${l.mayOverlap.length ? '<span class="chip warn">may overlap</span>' : '<span class="chip good">clear</span>'} ${l.url ? `<a href="${esc(l.url)}" target="_blank" rel="noreferrer">${esc(l.name)}</a>` : esc(l.name)} ${targetingChip(l.targeting, d, l.aim)} <span class="meta">${esc(l.where ?? "")}${l.mayOverlap.length ? ` · shares a page or tag with ${esc(l.mayOverlap.map((n) => `"${n}"`).join(", "))}` : ""}</span></li>`)
        .join("")}</ul>`
    : `<p class="sub">Nothing in ClickUp has Ready to Start set to ${esc((settings.launchReadyLabels ?? ["Test is Launch Ready"]).join(" or "))}.</p>`;

  const pages = c.pages.length
    ? `<div class="scroll"><table><thead><tr><th>Page</th><th>Test on it</th></tr></thead><tbody>${c.pages
        .map((p) => `<tr><td>${esc(p.label)}</td><td class="wrap">${p.tests.map((t) => `${esc(t.name)}${t.device ? ` <span class="meta">(${esc(t.device)})</span>` : ""}`).join("<br>")}</td></tr>`)
        .join("")}</tbody></table></div>${c.overlays.length ? `<p class="meta">On top of every page: ${c.overlays.map((o) => `"${esc(o.name)}" (${o.scope === "checkout" ? "checkout / shipping" : "site-wide"})`).join(", ")}.</p>` : ""}`
    : `<p class="sub">No page-targeted test is live.</p>`;

  box.innerHTML = `
    <div class="flag ${tone}"><p class="msg"><strong>${esc(head)}.</strong> ${esc(c.verdict.text)}</p>
      <p class="meta">${esc(plural(c.count, "live test", "live tests"))} · ${esc(plural(c.pages.length, "page", "pages"))} under test${c.overlays.length ? ` · ${esc(c.overlays.length)} on every page or checkout` : ""} · gate ${esc(c.gate.minDaysRunning)} days and ${esc(c.gate.minOrdersPerGroup)} orders per arm · call by day ${esc(c.maxDays)}</p></div>
    ${collisions}
    <details class="section" open><summary><h2>Live now</h2><span class="sec-count">${esc(c.count)}</span></summary>
      <div class="scroll"><table><thead><tr><th>Test</th><th>Where</th><th>Days</th><th>Orders, smallest arm</th><th>Gate</th><th>State</th></tr></thead><tbody>${rows}</tbody></table></div>
    </details>
    <details class="section" open><summary><h2>Launch queue</h2><span class="sec-count">${esc(c.launch.length)}</span></summary>
      <p class="sub">ClickUp tickets marked Test is Launch Ready, where each is meant to run (🧪 Test Targeting), and whether that lands on a page a live test already holds. Without Test Targeting the overlap is a guess from the ticket name: set it in ClickUp.</p>
      ${launch}
    </details>
    <p class="meta">Where there is room for another test is on its own tab: <a href="#roomtotest">Room to test →</a></p>
    ${pageCodesHtml(d)}
    <details class="section"><summary><h2>Pages under test</h2><span class="sec-count">${esc(c.pages.length)}</span></summary>${pages}</details>`;
}

/* Page codes: the lookup table, edited here and saved through /page-codes (Alex,
   2026-12-04: "a lookup table where I can edit it easily and add rows or change etc").
   pc.doc is what the server holds; pc.draft is the table being edited. */
const pc = { doc: null, draft: null, loading: false, failed: false, open: false, note: "", error: false, saving: false };

async function loadPageCodes() {
  if (pc.doc || pc.loading || pc.failed) return;
  pc.loading = true;
  try {
    const res = await fetch(`${FN}/page-codes`);
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
    pc.doc = body;
    pc.draft = body.rows.map((r) => ({ ...r, pages: [...(r.pages ?? [])] }));
  } catch (err) {
    pc.note = `Could not load the page codes: ${err.message}. Using the ones the readout carries; reload the page to try again.`;
    pc.error = true;
    pc.failed = true;
  } finally {
    pc.loading = false;
    renderLiveTests();
  }
}

/** The codes the Live tests page reads: the saved table once loaded, else the readout's. */
function liveCodes(d) {
  if (pc.doc) return codesFromRows(pc.doc.rows);
  loadPageCodes();
  return d.testCapacitySettings?.pageCodes ?? null;
}

const pcDirty = () => pc.doc && JSON.stringify(normalizedDraft()) !== JSON.stringify(pc.doc.rows.map((r) => ({ code: r.code, pages: r.pages, layer: r.layer ?? null, note: r.note ?? "" })));
const normalizedDraft = () =>
  (pc.draft ?? [])
    .map((r) => ({ code: String(r.code ?? "").trim().toUpperCase(), pages: (r.pages ?? []).map((x) => String(x).trim()).filter(Boolean), layer: r.layer || null, note: String(r.note ?? "").trim() }))
    .filter((r) => r.code || r.pages.length || r.note);

function pageCodesHtml(d) {
  if (!pc.doc) {
    return `<details class="section"><summary><h2>Page codes</h2></summary><p class="sub">${esc(pc.note || "Loading the page codes…")}</p></details>`;
  }
  const traffic = d.shopify?.pageTraffic?.rows ?? [];
  const have = new Set((pc.draft ?? []).map((r) => String(r.code).toUpperCase()));
  // BTS landing pages in traffic that no row names yet: one click to add.
  const suggest = traffic
    .map((r) => ({ m: r.path.match(/^\/pages\/([a-z0-9]+)-behind-the-science-lp$/), r }))
    .filter(({ m }) => m && !have.has(`${m[1].toUpperCase()}-BTS`))
    .map(({ m, r }) => ({ code: `${m[1].toUpperCase()}-BTS`, path: r.path, sessions: r.sessions }));
  const sessionsOf = new Map(traffic.map((r) => [r.path, r.sessions]));
  const rows = (pc.draft ?? [])
    .map((r, i) => {
      const unseen = (r.pages ?? []).filter((x) => x && !x.endsWith("*") && traffic.length && !sessionsOf.has(x));
      return `<tr data-pc-row="${i}">
        <td><input class="pc-in" data-pc-field="code" value="${esc(r.code ?? "")}" placeholder="e.g. TDK-PDP" size="14"></td>
        <td>${r.layer
          ? `<span class="meta">${r.layer === "checkout" ? "Checkout and shipping, which every order passes through." : "Every page (site-wide). No paths needed."}</span>`
          : `<textarea class="pc-in" data-pc-field="pages" rows="${Math.max(1, Math.min(6, (r.pages ?? []).length))}" placeholder="one path per line, e.g. /products/…">${esc((r.pages ?? []).join("\n"))}</textarea>`}
          ${unseen.length ? `<br><span class="meta">no traffic in ${esc(pc.days ?? 28)} days: ${esc(unseen.join(", "))}</span>` : ""}</td>
        <td><select class="pc-in" data-pc-field="layer"><option value=""${r.layer ? "" : " selected"}>the pages listed</option><option value="sitewide"${r.layer === "sitewide" ? " selected" : ""}>every page</option><option value="checkout"${r.layer === "checkout" ? " selected" : ""}>checkout</option></select></td>
        <td><input class="pc-in" data-pc-field="note" value="${esc(r.note ?? "")}" placeholder="what it is" size="28"></td>
        <td><button type="button" class="ghost sm" data-pc-del="${i}" title="Remove this row">Remove</button></td></tr>`;
    })
    .join("");
  const dirty = pcDirty();
  return `<details class="section" data-pc-box${pc.open ? " open" : ""}><summary><h2>Page codes</h2><span class="sec-count">${esc((pc.draft ?? []).length)}</span></summary>
    <p class="sub">The codes used in Intelligems test names ([TDK-PDP]) and ClickUp's 🧪 Test Targeting, and the pages each means. Name a row PRODUCT-PDP, -BTS or -SALE (TRMV-PDP) and codes combine: KDE-TDK-PDP is both product pages, TDK alone is all of TDK's. Pages one per line; end with * for every page under it (/products/*). Saved here, used straight away; no deploy. Built in, no row needed: [ALL], [All] or [*] is every page; [Checkout] or [Shipping] is checkout. A row with the same code wins.</p>
    ${pc.note ? `<div class="note${pc.error ? " warn" : ""}">${esc(pc.note)}</div>` : ""}
    <div class="scroll"><table class="pc-table"><thead><tr><th>Code</th><th>Pages</th><th>Covers</th><th>Note</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>
    <p><button type="button" class="ghost sm" data-pc-add>Add a code</button>
      <button type="button" class="sm" data-pc-save${dirty && !pc.saving ? "" : " disabled"}>${pc.saving ? "Saving…" : dirty ? "Save changes" : "Saved"}</button>
      ${dirty ? '<button type="button" class="ghost sm" data-pc-undo>Undo changes</button>' : ""}
      <span class="meta">version ${esc(pc.doc.version)}${pc.doc.updatedAt ? `, saved ${esc(new Date(pc.doc.updatedAt).toLocaleString())}` : ", from config until the first save"}</span></p>
    ${suggest.length ? `<p class="sub">Landing pages in traffic with no code yet:</p><ul class="plain">${suggest
      .map((x) => `<li><button type="button" class="ghost sm" data-pc-suggest="${esc(x.code)}" data-pc-path="${esc(x.path)}">Add ${esc(x.code)}</button> ${esc(pathLabel(x.path))} <span class="meta">${esc(Number(x.sessions).toLocaleString("en-US"))} sessions</span></li>`)
      .join("")}</ul>` : ""}
  </details>`;
}

document.addEventListener("input", (event) => {
  const el = event.target.closest(".pc-in");
  if (!el || !pc.draft) return;
  const i = Number(el.closest("[data-pc-row]")?.dataset.pcRow);
  const row = pc.draft[i];
  if (!row) return;
  const f = el.dataset.pcField;
  if (f === "pages") row.pages = el.value.split(/\n+/);
  else row[f] = el.value;
  // Only the buttons follow the typing; a full redraw would take the cursor away.
  const save = document.querySelector("[data-pc-save]");
  if (save) {
    const dirty = pcDirty();
    save.disabled = !dirty;
    save.textContent = dirty ? "Save changes" : "Saved";
  }
});

document.addEventListener("change", (event) => {
  const el = event.target.closest('select.pc-in[data-pc-field="layer"]');
  if (!el) return;
  renderLiveTests(); // the pages box enables or disables with the layer
});

document.addEventListener("toggle", (event) => {
  if (event.target.matches?.("[data-pc-box]")) pc.open = event.target.open;
}, true);

document.addEventListener("click", async (event) => {
  if (!pc.draft) return;
  const add = event.target.closest("[data-pc-add]");
  const del = event.target.closest("[data-pc-del]");
  const sug = event.target.closest("[data-pc-suggest]");
  const undo = event.target.closest("[data-pc-undo]");
  const save = event.target.closest("[data-pc-save]");
  if (!(add || del || sug || undo || save)) return;
  pc.open = true;
  pc.note = "";
  pc.error = false;
  if (add) pc.draft.push({ code: "", pages: [], layer: null, note: "" });
  if (del) pc.draft.splice(Number(del.dataset.pcDel), 1);
  if (sug) pc.draft.push({ code: sug.dataset.pcSuggest, pages: [sug.dataset.pcPath], layer: null, note: "from the page slug, in traffic" });
  if (undo) pc.draft = pc.doc.rows.map((r) => ({ ...r, pages: [...(r.pages ?? [])] }));
  if (save) {
    pc.saving = true;
    renderLiveTests();
    try {
      const res = await fetch(`${FN}/page-codes`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ rows: normalizedDraft(), version: pc.doc.version }) });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
      pc.doc = body;
      pc.draft = body.rows.map((r) => ({ ...r, pages: [...(r.pages ?? [])] }));
      pc.note = `Saved, version ${body.version}. The launch queue and Room to test below use it now.`;
    } catch (err) {
      pc.note = `Not saved: ${err.message}`;
      pc.error = true;
    } finally {
      pc.saving = false;
    }
  }
  renderLiveTests();
  if (add) document.querySelector(`[data-pc-row="${pc.draft.length - 1}"] [data-pc-field="code"]`)?.focus();
});

/** 🧪 Test Targeting on a launch-queue line, with the page it names in the traffic, or a nudge to set it. */
function targetingChip(targeting, d, aim = null) {
  const codes = liveCodes(d);
  const rows = d.shopify?.pageTraffic?.rows ?? [];
  const known = rows.map((r) => r.path);
  if (!targeting) {
    // A code in the ticket name the table knows still places it, but the field should carry it.
    const fromName = aim ? rows.filter((r) => targetMatches(aim, r.path, codes, known)).map((r) => pathLabel(r.path)) : [];
    return `<span class="chip warn">no Test Targeting</span>${fromName.length ? ` <span class="meta">name says ${esc(aim)} → ${esc(fromName.slice(0, 3).join(", "))}</span>` : ""}`;
  }
  const layer = resolveCode(targeting, codes, known)?.layer;
  if (layer) return `<span class="chip">🧪 ${esc(targeting)}</span> <span class="meta">→ every page (${esc(layer)})</span>`;
  const hits = rows.filter((r) => targetMatches(targeting, r.path, codes, known)).map((r) => pathLabel(r.path));
  return `<span class="chip">🧪 ${esc(targeting)}</span>${hits.length ? ` <span class="meta">→ ${esc(hits.slice(0, 3).join(", "))}${hits.length > 3 ? ` +${hits.length - 3}` : ""}</span>` : ' <span class="meta">names no page; use a page code (TDK-PDP, KDE-BTS, HP; add it under Page codes below) or a path</span>'}`;
}

/** The pages worth a test that carry none, ranked by checkouts; then big pages too thin to read on orders. */
function opportunitiesHtml(r, n, pc) {
  if (!r.testsLoaded) return "";
  const typeLabel = Object.fromEntries(r.types.map((t) => [t.key, t.label]));
  const queued = (p) => (p.queued.length ? p.queued.map((q) => (q.url ? `<a href="${esc(q.url)}" target="_blank" rel="noreferrer">${esc(q.name)}</a>` : esc(q.name))).join("<br>") : '<span class="meta">nothing queued</span>');
  const open = r.openPages.length
    ? `<div class="scroll"><table><thead><tr><th>Page</th><th>Type</th><th>Sessions</th><th>Checkouts</th><th>Checkout rate</th><th>Gate in</th><th>Queued for it</th></tr></thead><tbody>${r.openPages
        .map((p) => `<tr><td class="wrap">${esc(pathLabel(p.path))}</td><td>${esc(typeLabel[p.type] ?? p.type)}</td><td>${n(p.sessions)}</td><td>${n(p.checkouts)}</td><td>${p.checkoutRate == null ? "—" : `${(p.checkoutRate * 100).toFixed(1)}%`}</td><td>~${esc(p.daysToGate)} days</td><td class="wrap">${queued(p)}</td></tr>`)
        .join("")}</tbody></table></div>${r.openCount > r.openPages.length ? `<p class="meta">Top ${esc(r.openPages.length)} of ${esc(r.openCount)}.</p>` : ""}`
    : `<p class="sub">None: every page with enough orders carries a test.</p>`;
  const thin = r.bigButThin.length
    ? `<h3>Big traffic, too few orders: engagement and lead capture tests <span class="mt-n">${esc(r.bigButThinCount ?? r.bigButThin.length)}</span></h3><p class="sub">Over 10,000 sessions and no test, but under ${esc(r.need)} checkouts in ${esc(r.maxDays)} days, so a test cannot be read on orders in time. Good for tests judged on engagement or lead capture instead: add to cart, click-through, email or SMS sign-ups.</p>
      <div class="scroll"><table><thead><tr><th>Page</th><th>Type</th><th>Sessions</th><th>Checkouts</th><th>Checkout rate</th><th>Queued for it</th></tr></thead><tbody>${r.bigButThin
        .map((p) => `<tr><td class="wrap">${esc(pathLabel(p.path))}</td><td>${esc(typeLabel[p.type] ?? p.type)}</td><td>${n(p.sessions)}</td><td>${n(p.checkouts)}</td><td>${p.checkoutRate == null ? "—" : `${(p.checkoutRate * 100).toFixed(1)}%`}</td><td class="wrap">${queued(p)}</td></tr>`)
        .join("")}</tbody></table></div>`
    : "";
  return `<h3>Pages worth a test, carrying none</h3><p class="sub">Enough checkouts to read a test inside ${esc(r.maxDays)} days, biggest first, with any launch-ready ticket whose 🧪 Test Targeting names the page.</p>${open}${thin}`;
}

/* Metrics › Room to test (Alex, 2026-12-08: its own tab, badged with every page worth a
   test, the big-traffic few-order pages included). */
function roomSettings(d) {
  return { ...(d.testCapacitySettings ?? {}), pageCodes: liveCodes(d) };
}
function roomResult() {
  const d = state.report?.detail;
  if (!d) return null;
  const settings = roomSettings(d);
  return testRoom(d.shopify?.pageTraffic, d.intelligems?.tests ?? null, { gate: settings.gate ?? undefined, maxDays: settings.maxDays, queue: launchQueue(d, settings), codes: settings.pageCodes });
}
function renderRoomToTest() {
  const box = $("roomtotest");
  if (!box || $("view-roomtotest")?.classList.contains("hidden")) return;
  if (!state.report) return void (box.innerHTML = `<p class="sub">Loading the readout…</p>`);
  const d = state.report.detail ?? {};
  box.innerHTML = `${d.intelligems?.tests ? "" : `<div class="note"><strong>Tests not loaded.</strong> ${esc(state.report.sections?.intelligems?.reason ?? "The Intelligems pull did not run.")} Which pages are free cannot be told.</div>`}${testRoomHtml(d, d.intelligems?.tests ?? null, roomSettings(d))}`;
}

/** Room to test, by page type: where traffic lands against where tests are live. See test-room.js. */
function testRoomHtml(d, tests, settings) {
  const traffic = d.shopify?.pageTraffic;
  const r = testRoom(traffic, tests, { gate: settings.gate ?? undefined, maxDays: settings.maxDays, queue: launchQueue(d, settings), codes: settings.pageCodes });
  const n = (x) => Number(x ?? 0).toLocaleString("en-US");
  const pc = (x) => `${Math.round((x ?? 0) * 100)}%`;
  const tone = { room: "sev-info", full: "sev-attention", none: "" }[r.verdict.level] ?? "";
  const statusChip = {
    room: '<span class="chip good">room</span>',
    full: '<span class="chip">full</span>',
    thin: '<span class="chip">too little traffic</span>',
    skip: '<span class="meta">not tested</span>',
  };
  const rows = r.types
    .filter((t) => t.pages || t.key !== "other")
    .map((t) => {
      const open = t.open.length
        ? t.open.slice(0, 4).map((p) => `${esc(pathLabel(p.path))} <span class="meta">${n(p.checkouts)} checkouts · gate ~${esc(p.daysToGate)}d</span>${p.queued.length ? ' <span class="chip good">queued</span>' : ""}`).join("<br>") + (t.open.length > 4 ? `<br><span class="meta">+${t.open.length - 4} more</span>` : "")
        : "—";
      const liveNames = t.liveTests.length ? t.liveTests.map((x) => esc(x)).join("<br>") : '<span class="meta">none</span>';
      const note = t.key === "sale" ? '<br><span class="meta">swings with promotions</span>' : "";
      return `<tr><td>${esc(t.label)}${note}</td><td>${n(t.sessions)} <span class="meta">${pc(t.sessionShare)}</span></td><td>${n(t.checkouts)} <span class="meta">${pc(t.checkoutShare)}</span></td>
        <td>${r.testsLoaded ? `${esc(t.underTest)} of ${esc(t.pages)}` : "—"}<br><span class="meta">${esc(t.canCarry)} can carry a test</span></td>
        <td class="wrap">${r.testsLoaded ? liveNames : "—"}</td><td class="wrap">${r.testsLoaded ? open : "—"}</td><td>${r.testsLoaded ? statusChip[t.status] : "—"}</td></tr>`;
    })
    .join("");
  const layers = r.layers
    .map((l) => `<li>${l.free ? '<span class="chip good">free</span>' : l.tests.length ? '<span class="chip">taken</span>' : '<span class="chip">unknown</span>'} ${esc(l.label)}${l.tests.length ? `: ${l.tests.map((x) => `"${esc(x)}"`).join(", ")}` : ""}</li>`)
    .join("");
  const body = traffic?.rows?.length
    ? `<div class="scroll"><table><thead><tr><th>Page type</th><th>Sessions</th><th>Checkouts</th><th>Pages under test</th><th>Live there</th><th>Open, enough orders</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>
      ${opportunitiesHtml(r, n, pc)}
      <p class="sub">Layers over every page, one test each:</p><ul class="plain">${layers}</ul>
      <p class="meta">Shopify sessions by landing page, last ${esc(r.days)} days (top ${esc(traffic.rows.length)} pages). Checkouts are sessions that landed on the page and completed checkout. A page can carry a test when, at that pace, two arms reach ${esc(r.gate.minOrdersPerGroup)} orders each within ${esc(r.maxDays)} days. Pages reached mid-session (a PDP clicked from an LP) get more orders than this counts, so the bar is on the safe side.${r.testsLoaded ? ` Tests cover pages with ${pc(r.coveredShare)} of checkouts; ${pc(r.openShare)} land on open pages that could carry one.` : ""}</p>`
    : "";
  return `<details class="section" open><summary><h2>Room to test, by page type</h2><span class="sec-count">${esc(r.openPages.length)}</span></summary>
    <div class="flag ${tone}"><p class="msg"><strong>${r.verdict.level === "room" ? "Room to test more" : r.verdict.level === "full" ? "Covered" : "Not yet"}.</strong> ${esc(r.verdict.text)}</p></div>
    ${body}</details>`;
}

function renderMetrics() {
  const root = $("metrics");
  if (!root || $("view-metrics")?.classList.contains("hidden")) return;
  if (!state.report) return void (root.innerHTML = `<p class="sub">Loading the readout…</p>`);
  const store = metricFlags().filter((f) => String(f.layer) === "0");
  const links = `<div class="bar"><a class="ql" href="https://ecomreporting.netlify.app/" target="_blank" rel="noreferrer">Ecom Reporting Hub ↗</a><a class="ql" href="https://ecom-fd-roadmap.netlify.app/?view=tests" target="_blank" rel="noreferrer">AB Testing ↗</a></div>`;
  root.innerHTML = `${links}
    <h3 class="lw-head">Store numbers <span class="meta">${esc(store.length)}</span></h3>
    ${store.length ? flagRows(store) : `<p class="meta">No store-number moves flagged in this readout.</p>`}
    <p class="meta">From the readout pulled ${esc(new Date(state.report.generatedAt).toLocaleString())}.</p>`;
}

/** The short daily post, as plain text: every line from the data, nothing made up. */
function summaryText() {
  const lines = [];
  const called = speech.celebrated ?? {};
  const wins = (speech.latest?.wins ?? []).filter((w) => !called[w.key]).slice(0, 5);
  if (wins.length) {
    lines.push("🏆 Wins");
    for (const w of wins) lines.push(`• ${w.title}${w.kudos?.length ? ` (kudos ${w.kudos.map((k) => k.name.split(/\s+/)[0]).join(", ")})` : ""}`);
  }
  const tasks = (state.report?.detail?.clickup?.tasks ?? []).filter((t) => !t.archived && t.bucket === "inProgress");
  const rank = (t) => {
    const i = PROGRESS_ORDER.indexOf(String(t.status ?? "").toLowerCase());
    return i < 0 ? PROGRESS_ORDER.length : i;
  };
  if (tasks.length) {
    lines.push("", `🚧 In progress (${tasks.length})`);
    for (const t of [...tasks].sort((a, b) => rank(a) - rank(b)).slice(0, 6)) {
      const who = (t.assignees ?? []).map((u) => String(u.username ?? "").split(/\s+/)[0]).filter(Boolean).join(", ");
      lines.push(`• ${t.plainName ?? t.name} (${String(t.status ?? "").toLowerCase()}${who ? `, ${who}` : ""})`);
    }
    if (tasks.length > 6) lines.push(`• and ${tasks.length - 6} more`);
  }
  const ecom = slackTodo.data?.lists ?? [];
  const xfAsks = (speech.latest?.xf?.items ?? []).filter((i) => !isIdea(i.text));
  if (ecom.length || xfAsks.length) {
    lines.push("", "🙋 Asks of other teams");
    for (const i of ecom.slice(0, 6)) lines.push(`• ${i.text}${i.owner ? ` (${String(i.owner).split(/\s+/)[0]}` : ""}${i.due ? `${i.owner ? ", " : " ("}due ${slDate(i.due)})` : i.owner ? ")" : ""}`);
    for (const i of xfAsks.slice(0, 4)) lines.push(`• ${i.from}: ${String(i.text).slice(0, 140)}`);
  }
  const watch = metricFlags().filter((f) => f.severity === "p1" || f.severity === "attention" || isContextFlag(f)).slice(0, 5);
  if (watch.length) {
    lines.push("", "📊 Worth a look");
    for (const f of watch) lines.push(`• ${f.message}`);
  }
  return lines.join("\n");
}
const summary = { edited: null };
function renderSummary() {
  const root = $("summary");
  if (!root || $("view-summary")?.classList.contains("hidden")) return;
  const text = summary.edited ?? summaryText();
  const missing = [!speech.latest && "Daily wins (write them on Post/Speak › 4. Speak)", !state.report && "the readout", !slackTodo.data && !slackTodo.error && "your ECOM list (loading)", slackTodo.error && `your ECOM list (${slackTodo.error})`].filter(Boolean);
  root.innerHTML = `<div class="bar up-bar">
      <button type="button" data-summary-copy>Copy</button>
      ${summary.edited != null ? `<button type="button" class="ghost" data-summary-reset>Rebuild from the data</button>` : ""}
      <span class="meta" data-summary-note>${missing.length ? `Not in it yet: ${esc(missing.join("; "))}.` : ""}</span>
    </div>
    <textarea class="up-text" data-summary-text rows="${Math.min(28, text.split("\n").length + 2)}">${esc(text)}</textarea>`;
}
document.addEventListener("input", (event) => {
  if (event.target.matches?.("[data-summary-text]")) summary.edited = event.target.value;
});
document.addEventListener("click", async (event) => {
  if (event.target.closest("[data-summary-reset]")) {
    summary.edited = null;
    return renderSummary();
  }
  if (!event.target.closest("[data-summary-copy]")) return;
  const note = document.querySelector("[data-summary-note]");
  try {
    await navigator.clipboard.writeText(document.querySelector("[data-summary-text]").value);
    note.textContent = "Copied.";
  } catch {
    note.textContent = "The browser would not copy. Select the text and copy it.";
  }
});

const MOVED_VIEWS = { update: "upsu", wins: "impact", tests: "livetests" };

function showView(name) {
  name = MOVED_VIEWS[name] ?? name;
  if (name === "readout" && state.currentView !== "readout") {
    if (!queue.keepKind) {
      Object.assign(queue.f, { view: "open", kind: null, person: "", area: "", q: "" });
      if ($("q-search")) $("q-search").value = "";
      if (state.report) renderTopThree(state.report.flags ?? []);
    }
    queue.keepKind = false;
  }
  state.currentView = name;
  setTimeout(phoneTitle, 0);
  for (const section of document.querySelectorAll(".view")) {
    section.classList.toggle("hidden", section.id !== `view-${name}`);
  }
  const group = groupOf(name);
  if (group) lastInGroup[group.id] = name;
  for (const button of document.querySelectorAll(".nav")) button.classList.toggle("active", button.dataset.view === name);
  for (const button of document.querySelectorAll("#tabs .tab")) {
    button.classList.toggle("active", button.dataset.group === group?.id);
    button.setAttribute("aria-selected", String(button.dataset.group === group?.id));
  }
  renderSubtabs(name);
  $("kindtabs").hidden = name !== "readout";
  $("view-title").textContent = group ? "" : VIEW_TITLES[name] ?? name;
  $("view-title").hidden = Boolean(group);
  // Keep an existing deep-link target: showView is also called on boot from the hash,
  // and overwriting it there would drop the very test we were asked to open.
  if (parseHash(location.hash).name !== name) location.hash = name;
  closeDrawer();
  if ((name === "rocks" || name === "backlog") && !state.rocks) loadRocks();
  if (name === "setup" && !state.settings) loadSettings();
  if (name === "plan") loadPlan();
  if (name === "start" || name === "rockmoves") loadMoves();
  if (name === "rockmoves" && moves.data) renderRockMoves();
  if (name === "cleaning") renderCleaning();
  if (name === "rockrisk") renderRockRisk();
  if (name === "reportcard") renderRuleCheck();
  if (name === "scorecard") renderScorecard();
  if (name === "meetings") loadMeetings().then(renderMeetings);
  if (name === "metrics") renderMetrics();
  if (name === "livetests") renderLiveTests();
  if (name === "roomtotest") renderRoomToTest();
  if (name === "summary") {
    if (!speech.loaded) loadSpeech();
    if (!slackTodo.data && !slackTodo.loading) loadSlackTodos();
    renderSummary();
  }
  if (name === "people") renderPeople();
  if (name === "donehygiene") renderDoneHygiene();
  if (name === "start") renderStart();
  if (name === "ideation" && !ideation.loaded) loadIdeation();
  if (name === "impact" && !impact.loaded) loadImpact();
  if (name === "speech" && !speech.loaded) loadSpeech();
  if (name === "speech" && !starred.loaded) loadStarred();
  if (name === "starred") starred.loaded ? renderStarred() : loadStarred();
  if (name === "kudospages" || ((name === "thisweek" || name === "lastweek") && !kudosRepo.versions)) loadKudosRepo();
  if (name === "mystandup" && !mine.loaded) loadMine();
  if (name === "standup" && !standup.data && !standup.loading) loadStandup();
  if (name === "activity" && !activity.data[activity.window] && !activity.loading) loadActivity();
  if (name === "upsu") {
    if (!standup.data && !standup.loading) loadStandup();
    else renderUpsu();
  }
}

/* ------------------------------ page contents ------------------------------
   Jump links to the open page's sections, listed under its name in the drawer. Built
   each time the drawer opens, from the headings on the page as it is drawn right then,
   so it never lags a re-render. A section inside a closed <details> is opened before
   scrolling to it. */

const TOC_HEADINGS = "h2, h3, .su-head > strong, .test-name";
let tocTargets = [];

/* What needs you is long, so its contents are grouped by what you are there to do, with
   short names and a count where a count says something. Other pages list their headings. */
const TOC_GROUPS = {
  readout: [
    { label: "On this page", items: [["start-here", "Your queue", "Reply, decide, nudge, rocks and tests, with filters"]] },
  ],
};
/** The badge beside a contents entry: a number and whether it is urgent, or null. */
function tocBadge(id) {
  if (id === "focus") {
    const waiting = unblockFlags().length + myReviewTickets().length;
    if (waiting) return { text: String(waiting), cls: "urgent" };
    const p = moves.data?.picks ?? [];
    return p.length ? { text: `${p.filter((x) => x.doneAt).length}/${p.length}`, cls: p.every((x) => x.doneAt) ? "good" : "" } : null;
  }
  if (id === "start-here") return queue.lines ? { text: String(queue.lines), cls: queue.p1 ? "urgent" : "" } : null;
  return null;
}

function buildToc() {
  document.getElementById("drawer-toc")?.remove();
  const view = document.querySelector(".view:not(.hidden)");
  if (!view) return;
  const name = view.id.replace(/^view-/, "");
  const home = $("toc-home");
  if (TOC_GROUPS[name]) {
    tocTargets = [];
    const groups = TOC_GROUPS[name]
      .map((g) => {
        const rows = g.items
          .map(([id, label, hint]) => {
            const el = $(id);
            if (!el || !el.getClientRects().length) return "";
            const i = tocTargets.push(el) - 1;
            const b = tocBadge(id);
            return `<button type="button" class="toc-link toc-item" data-toc="${i}" title="${esc(hint ?? label)}"><span class="toc-text"><span>${esc(label)}</span>${hint ? `<span class="toc-hint">${esc(hint)}</span>` : ""}</span>${b ? `<span class="toc-badge ${b.cls}">${esc(b.text)}</span>` : ""}</button>`;
          })
          .join("");
        return rows ? `<div class="toc-group"><p class="toc-group-label">${esc(g.label)}</p>${rows}</div>` : "";
      })
      .join("");
    if (!groups) return;
    const list = document.createElement("div");
    list.id = "drawer-toc";
    list.className = "toc-grouped";
    list.innerHTML = groups;
    home.append(list);
    markTocCurrent();
    return;
  }
  const pageName = String(groupOf(name)?.pages.find(([v]) => v === name)?.[1] ?? VIEW_TITLES[name] ?? name).toLowerCase();
  tocTargets = [...view.querySelectorAll(TOC_HEADINGS)].filter((el) => {
    const text = el.textContent.trim();
    // The page's own title repeats the nav entry above it, and hidden parts are not there to jump to.
    return text && text.toLowerCase() !== pageName && el.getClientRects().length > 0;
  });
  if (!tocTargets.length) return;
  const list = document.createElement("div");
  list.id = "drawer-toc";
  list.innerHTML = tocTargets
    .map((el, i) => {
      const text = el.textContent.trim().replace(/\s+/g, " ");
      const sub = el.tagName !== "H2" ? " toc-sub" : "";
      return `<button type="button" class="toc-link${sub}" data-toc="${i}" title="${esc(text)}">${esc(text)}</button>`;
    })
    .join("");
  list.insertAdjacentHTML("afterbegin", `<p class="drawer-label">On this page</p>`);
  home.append(list);
  markTocCurrent();
}

/* On a wide screen the drawer stays open beside the page, so its contents follow the page:
   rebuilt when the page redraws, and the section you are reading is highlighted. */
let tocRebuild = null;
new MutationObserver(() => {
  if (!drawerPinned.matches) return;
  clearTimeout(tocRebuild);
  tocRebuild = setTimeout(buildToc, 150);
}).observe(document.querySelector("main"), { childList: true, subtree: true, attributes: true, attributeFilter: ["class", "open"] });
drawerPinned.addEventListener("change", () => {
  closeDrawer();
  if (drawerPinned.matches) buildToc();
});

function markTocCurrent() {
  let current = -1;
  tocTargets.forEach((el, i) => {
    if (el.isConnected && el.getBoundingClientRect().top < 90) current = i;
  });
  for (const link of document.querySelectorAll("#drawer-toc .toc-link")) {
    link.classList.toggle("current", Number(link.dataset.toc) === current);
  }
}
let tocScroll = false;
addEventListener("scroll", () => {
  if (tocScroll || !drawerPinned.matches) return;
  tocScroll = true;
  requestAnimationFrame(() => {
    tocScroll = false;
    markTocCurrent();
  });
}, { passive: true });

$("drawer").addEventListener("click", (event) => {
  const link = event.target.closest("[data-toc]");
  if (!link) return;
  const target = tocTargets[Number(link.dataset.toc)];
  if (!target?.isConnected) return;
  for (let node = target.parentElement; node; node = node.parentElement) {
    if (node.tagName === "DETAILS" && !target.closest("summary")) node.open = true;
  }
  closeDrawer();
  target.scrollIntoView({ behavior: "smooth", block: "start" });
});

/* Phones: the whole top nav is in the menu (Alex, 2026-11-22: "let's put the whole top nav
   in hamburger menu on mobile"): each area with its badge, its pages with theirs, the open
   page highlighted, then Resources. The top bar keeps the menu, the page's name and Refresh. */
const phoneNav = matchMedia("(max-width: 640px)");
function buildDrawerNav() {
  const box = $("drawer-nav");
  if (!box) return;
  if (!phoneNav.matches) return void (box.innerHTML = "");
  const current = state.currentView;
  const groups = NAV_GROUPS.map((g) => {
    const tab = document.querySelector(`#tabs .tab[data-group="${g.id}"]`);
    const label = tab ? [...tab.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join("").trim() : g.id;
    const badge = tab?.querySelector(".tab-badge")?.outerHTML ?? "";
    const pages = g.pages
      .map(([v, l]) => `<button type="button" class="nav dn-page${v === current ? " active" : ""}" data-dn-view="${esc(v)}">${esc(l)}${subtabBadge(v)}</button>`)
      .join("");
    return `<div class="dn-group${g.pages.some(([v]) => v === current) ? " open" : ""}"><p class="dn-label">${esc(label)}${badge}</p>${pages}</div>`;
  }).join("");
  const res = document.querySelector("#resources .res-list")?.innerHTML ?? "";
  box.innerHTML = `${groups}${res ? `<details class="dn-res"><summary class="dn-label">Resources</summary><div class="res-list dn-res-list">${res}</div></details>` : ""}`;
}
function phoneTitle() {
  const el = $("m-title");
  if (!el) return;
  const v = state.currentView;
  const page = NAV_GROUPS.flatMap((g) => g.pages).find(([id]) => id === v)?.[1] ?? VIEW_TITLES[v] ?? v ?? "";
  el.innerHTML = `${esc(page)}${v ? subtabBadge(v) : ""}<span class="m-title-caret" aria-hidden="true">▾</span>`;
}
$("m-title")?.addEventListener("click", () => openDrawer());
$("drawer-nav")?.addEventListener("click", (event) => {
  const b = event.target.closest("[data-dn-view]");
  if (b) {
    closeDrawer();
    location.hash = b.dataset.dnView;
    return;
  }
  if (event.target.closest(".dn-res-list a")) closeDrawer();
});
phoneNav.addEventListener("change", () => { buildDrawerNav(); phoneTitle(); });

function openDrawer() {
  buildDrawerNav();
  buildToc();
  $("drawer").classList.add("open");
  $("drawer").setAttribute("aria-hidden", "false");
  $("menu-toggle").setAttribute("aria-expanded", "true");
  $("scrim").hidden = false;
}
function closeDrawer() {
  $("drawer").classList.remove("open");
  // Pinned open on a wide screen, so still there for a screen reader.
  $("drawer").setAttribute("aria-hidden", String(!drawerPinned.matches));
  $("menu-toggle").setAttribute("aria-expanded", "false");
  $("scrim").hidden = true;
}

document.addEventListener("click", (event) => {
  const menu = $("resources");
  if (menu?.open && !event.target.closest("#resources")) menu.open = false;
});
$("resources")?.addEventListener("click", (event) => {
  if (event.target.closest("a")) $("resources").open = false;
});
$("menu-toggle").addEventListener("click", () =>
  $("drawer").classList.contains("open") ? closeDrawer() : openDrawer(),
);
$("scrim").addEventListener("click", closeDrawer);
for (const button of document.querySelectorAll(".nav")) {
  button.addEventListener("click", () => showView(button.dataset.view));
}
for (const button of document.querySelectorAll("#tabs .tab")) {
  button.addEventListener("click", () => {
    const group = NAV_GROUPS.find((g) => g.id === button.dataset.group);
    showView(lastInGroup[group.id] ?? group.pages[0][0]);
  });
}
$("subtabs").addEventListener("click", (event) => {
  const button = event.target.closest(".subtab");
  if (button) showView(button.dataset.view);
});
/**
 * `#rocks/<id>` opens that rock in the editor. Anything else after `#rocks/` is taken as
 * filter text, which is how a person's flag links to their rocks. Waits for the rocks to load.
 */
function focusRock(target, { attempt = 0 } = {}) {
  if (!state.rocks) {
    if (attempt < 40) setTimeout(() => focusRock(target, { attempt: attempt + 1 }), 150);
    return;
  }
  if ((state.rocks.rocks ?? []).some((r) => String(r.id) === target)) {
    openRock(target);
    return;
  }
  $("rock-filter").value = target;
  renderRocks();
}

function routeFromHash() {
  const { name, target } = parseHash(location.hash);
  showView(name);
  if (name === "rocks" && target) focusRock(target);
  if (name === "plan" && target) {
    plan.focus = target;
    renderPlan();
  }
  if (name === "people" && target) {
    state.peopleSelected = target;
    renderPeople();
  }
  if (name === "readout" && target) {
    // Sections start collapsed, so open the one holding the target before scrolling to it.
    const el = $(target);
    for (let node = el; node; node = node.parentElement) if (node.tagName === "DETAILS") node.open = true;
    el?.scrollIntoView({ behavior: "smooth", block: "start" });
    // Same reason as closeRock: a second click on the same link has to fire again.
    history.replaceState(null, "", "#readout");
  }
}

/* ------------------------------ newer version ------------------------------
   A tab left open keeps running the dashboard it loaded, so a change deployed since is
   invisible until a reload, and looks like the change did not work. When the tab comes
   back into view, compare the script on the server with the one this page loaded; if it
   changed, say so. Uses the ETag, or Last-Modified where there is none; with neither, it
   stays quiet rather than guess. */

const scriptVersion = async () => {
  try {
    const res = await nativeFetch("/app.js", { method: "HEAD", cache: "no-store" });
    return res.headers.get("etag") ?? res.headers.get("last-modified") ?? null;
  } catch {
    return null;
  }
};
let loadedVersion = null;
scriptVersion().then((v) => (loadedVersion = v));

document.addEventListener("visibilitychange", async () => {
  if (document.visibilityState !== "visible" || !loadedVersion || $("new-version")) return;
  const current = await scriptVersion();
  if (!current || current === loadedVersion) return;
  const bar = document.createElement("div");
  bar.id = "new-version";
  bar.className = "note";
  bar.innerHTML = `<strong>A newer version of the dashboard is live.</strong> <button type="button" class="sm">Reload</button>`;
  bar.querySelector("button").addEventListener("click", () => location.reload());
  document.querySelector("main")?.prepend(bar);
});

addEventListener("hashchange", routeFromHash);
routeFromHash();

/* Back, a floating action button bottom left (Alex, 2026-11-23: "add a back button as a
   floating action button in bottom left per material design guidelines"). Each page visit
   in this tab is numbered in history.state, so the button shows only when there is a page
   here to go back to, and the browser's own back keeps the count right. On What needs you
   with a kind open, back first returns to the chooser. */
const backFab = $("back-fab");
let navIdx = 0;
function stampHistory() {
  const idx = history.state?.navIdx;
  if (Number.isInteger(idx)) navIdx = idx;
  else {
    navIdx = navIdx + (stampHistory.started ? 1 : 0);
    try { history.replaceState({ ...(history.state ?? {}), navIdx }, ""); } catch { /* ignore */ }
  }
  stampHistory.started = true;
  setTimeout(updateBackFab, 0);
}
const kindOpen = () => state.currentView === "readout" && queue.f.kind != null;
function updateBackFab() {
  if (backFab) backFab.hidden = !(navIdx > 0 || kindOpen());
}
stampHistory();
addEventListener("hashchange", stampHistory);
backFab?.addEventListener("click", () => {
  if (kindOpen()) {
    Object.assign(queue.f, { kind: null, person: "", area: "", q: "" });
    renderTopThree(state.report?.flags ?? []);
    scrollTo({ top: 0, behavior: "smooth" });
    return updateBackFab();
  }
  if (navIdx > 0) history.back();
});
document.addEventListener("click", () => setTimeout(updateBackFab, 0));

/* Sideways menus: fade the edge with more to see, let a mouse wheel scroll them, and keep the
   selected item in view. Rows are redrawn often, so they are found again after each change. */
const HSCROLL = "#tabs, #subtabs, #kindtabs, .dod-windows, .q-seg, .flag.q-row > .q-acts";
function markScroll(el) {
  const more = el.scrollWidth - el.clientWidth > 2;
  el.classList.toggle("can-left", more && el.scrollLeft > 2);
  el.classList.toggle("can-right", more && el.scrollLeft < el.scrollWidth - el.clientWidth - 2);
}
const seenRows = new WeakSet();
function refreshScrollRows() {
  for (const el of document.querySelectorAll(HSCROLL)) {
    if (!seenRows.has(el)) {
      seenRows.add(el);
      el.addEventListener("scroll", () => markScroll(el), { passive: true });
      el.addEventListener("wheel", (e) => {
        if (Math.abs(e.deltaX) > Math.abs(e.deltaY) || el.scrollWidth <= el.clientWidth) return;
        el.scrollLeft += e.deltaY;
        e.preventDefault();
      }, { passive: false });
    }
    // Bring the selected item into view when the selection changes.
    const on = el.querySelector(".active, .on, [aria-current='page'], [aria-pressed='true']");
    const key = on?.textContent ?? "";
    if (on && el.dataset.onKey !== key) {
      el.dataset.onKey = key;
      const left = on.offsetLeft - el.offsetLeft;
      if (left < el.scrollLeft || left + on.offsetWidth > el.scrollLeft + el.clientWidth) el.scrollLeft = left - (el.clientWidth - on.offsetWidth) / 2;
    }
    markScroll(el);
  }
}
let scrollRowsQueued = false;
new MutationObserver(() => {
  if (scrollRowsQueued) return;
  scrollRowsQueued = true;
  requestAnimationFrame(() => { scrollRowsQueued = false; refreshScrollRows(); });
}).observe(document.body, { childList: true, subtree: true });
addEventListener("resize", refreshScrollRows);
refreshScrollRows();

/* Width debugger (Alex, 2026-11-22: "still something where width of child elements somewhere
   is more than 100% of the width"). Open the app with ?wide on the address: every element
   reaching past the right edge of the screen, outside a box that scrolls sideways on purpose,
   gets a red outline and is listed at the bottom, re-checked every 2 seconds. */
if (/[?&]wide\b/.test(location.search)) {
  const scrolls = (el) => {
    for (let a = el.parentElement; a && a !== document.body; a = a.parentElement) {
      const o = getComputedStyle(a).overflowX;
      if ((o === "auto" || o === "scroll") && a.scrollWidth > a.clientWidth) return true;
    }
    return false;
  };
  const label = (e) => {
    const cls = [...e.classList].filter((c) => c !== "wide-dbg").slice(0, 3).join(".");
    const box = e.getBoundingClientRect();
    return `${e.tagName.toLowerCase()}${e.id ? `#${e.id}` : ""}${cls ? `.${cls}` : ""} · w ${Math.round(box.width)} · right ${Math.round(box.right)}`;
  };
  const panel = document.createElement("pre");
  panel.id = "wide-dbg-panel";
  panel.style.cssText = "position:fixed;left:0;right:0;bottom:0;z-index:9999;max-height:40vh;overflow:auto;margin:0;padding:8px;background:#111;color:#0f0;font:11px/1.35 ui-monospace,monospace;white-space:pre-wrap";
  document.body.appendChild(panel);
  // An iPhone widens the whole layout to fit anything too wide, so measuring against the
  // page would find nothing: pin the page to the real screen width while debugging.
  const W0 = Math.round(Math.min(screen.width, window.visualViewport?.width ?? screen.width));
  document.documentElement.style.width = `${W0}px`;
  document.body.style.width = `${W0}px`;
  const check = () => {
    const W = W0;
    document.querySelectorAll(".wide-dbg").forEach((e) => { e.classList.remove("wide-dbg"); e.style.outline = ""; });
    const wide = [...document.querySelectorAll("body *")].filter((e) => {
      if (e === panel || panel.contains(e) || !e.getClientRects().length) return false;
      const b = e.getBoundingClientRect();
      return b.width > 0 && b.right > W + 1 && !scrolls(e);
    });
    // The outermost ones are the cause; their children just come along.
    const roots = wide.filter((e) => !wide.some((o) => o !== e && o.contains(e)));
    roots.forEach((e) => { e.classList.add("wide-dbg"); e.style.outline = "2px solid red"; });
    panel.textContent = `screen ${W}px · layout ${document.documentElement.clientWidth}px · page ${document.documentElement.scrollWidth}px · ${location.hash || "#"}\n` + (roots.length ? roots.slice(0, 15).map(label).join("\n") : "nothing wider than the screen");
  };
  setInterval(check, 2000);
  setTimeout(check, 800);
}

/* Search sits behind an icon so the filters keep the space (Alex, 2026-11-22: "hide search
   behind a search icon so we get that space back"). It stays open while it holds text. */
document.addEventListener("click", (event) => {
  const b = event.target.closest("#q-search-toggle");
  if (!b) return;
  const tools = b.closest(".q-tools");
  const open = !tools.classList.contains("searching");
  tools.classList.toggle("searching", open);
  if (open) $("q-search")?.focus();
  else if ($("q-search")?.value) {
    $("q-search").value = "";
    queue.f.q = "";
    renderTopThree(state.report?.flags ?? []);
  }
});
document.addEventListener("focusout", (event) => {
  if (event.target.id !== "q-search" || event.target.value.trim()) return;
  // Let a tap on the icon itself decide, rather than closing under it.
  setTimeout(() => { if (document.activeElement?.id !== "q-search-toggle") event.target.closest(".q-tools")?.classList.remove("searching"); }, 150);
});
