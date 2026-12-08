// The pipeline. Each stage is a separate function with a clear input and output:
// collector returns a snapshot, delta returns flags, renderer returns a report, sender
// posts it. That separation is what makes the whole thing testable.
//
// Every stage in here is deterministic code. No model runs in the daily readout. The two
// agentic surfaces (Strategic Advisor, Learning Skill) live in src/agents/ and only run
// when Alex clicks a button or replies with feedback.

import { loadConfig, validateConfig } from "./config.js";
import { createLogger, newRunId } from "./lib/logger.js";
import { Store } from "./lib/storage.js";
import { RocksStore } from "./store/rocks.js";
import { RockLinksStore } from "./store/rock-links.js";
import { SettingsStore } from "./store/settings.js";
import { StatusLedger } from "./store/status-ledger.js";
import { FlagLedger, annotateFlags } from "./store/flag-ledger.js";
import { TestNotesStore, ASSIGNEE_FIELD } from "./store/test-notes.js";
import { STATUS_LABELS } from "./store/rocks.js";
import { buildWeekly, weeklyLines } from "./delta/weekly.js";
import { dateKey as toDateKey, zonedParts, baselineCandidateKeys, shiftDateKey } from "./lib/time.js";
import { collectClickUp } from "./collectors/clickup.js";
import { collectIntelligems } from "./collectors/intelligems.js";
import { collectLeadership } from "./collectors/leadership.js";
import { collectShopify } from "./collectors/shopify.js";
import { collectChangelog, changelogConfigured, CHANGELOG_SETUP } from "./collectors/changelog.js";
import { computeFlags } from "./delta/index.js";
import { QuarterPlanStore } from "./store/quarter-plan.js";
import { quarterOfKey } from "../public/quarter.js";
import { ruleHealth, applyQuietRules, RULE_HEALTH_DEFAULTS } from "./delta/rule-health.js";
import { readDecisions } from "./store/flag-decisions.js";
import { updateScorecards } from "./delta/sprint-scorecard.js";
import { sortFlags } from "./delta/flags.js";
import { buildReport } from "./render/report.js";
import { sendReadout } from "./send/slack.js";

/**
 * @param {object} opts
 * @param {'official'|'refresh'|'test'} opts.mode
 *   official - the scheduled 8 AM send. Writes the day's baseline snapshot, posts to Slack.
 *   refresh  - the dashboard's on demand re-pull. Same pinned baseline, no Slack post.
 *   test     - a by-hand send, to prove the Slack path works. Posts, labelled as a test.
 *
 * Why `test` is its own mode rather than `official` with a flag. Two things in this
 * system key off the exact string "official", and getting either wrong breaks tomorrow
 * morning rather than today's test:
 *   1. Only an official snapshot enters `officialByDate`, which is what the pinned
 *      baseline reads. A test run at 3 PM writing an official snapshot would leave
 *      tomorrow comparing against this afternoon instead of this morning's 8 AM.
 *   2. Only an official report claims the per-date Slack idempotence key. A test send
 *      claiming today's key would silently suppress the real readout.
 * @param {Date} [opts.now]
 * @param {boolean} [opts.dryRun] run everything, skip the Slack post
 */
const MODES = new Set(["official", "refresh", "test"]);

export async function runPipeline(opts = {}) {
  const config = opts.config ?? loadConfig();
  const now = opts.now ?? new Date();
  const mode = MODES.has(opts.mode) ? opts.mode : "refresh";
  const env = opts.env ?? process.env;
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  // Injectable so tests do not sit through the real retry backoff.
  const sleep = opts.sleep;

  const runId = opts.runId ?? newRunId(now);
  const logger = opts.logger ?? createLogger({ runId, level: config.system.logging?.level });
  const startedAt = Date.now();

  const tz = config.system.timezone;
  const parts = zonedParts(now, tz);
  const dateKey = parts.dateKey;
  const timeKey = parts.timeKey;

  logger.info("run.start", { mode, dateKey, timeKey, tz, centralHour: parts.hour });

  const problems = validateConfig(config);
  for (const problem of problems) {
    logger[problem.level === "fatal" ? "error" : "warn"]("config.problem", problem);
  }
  const fatal = problems.filter((p) => p.level === "fatal");

  const store = opts.store ?? (await Store.open({ config, logger, mode: opts.storageMode }));

  // The baseline is pinned: the previous WORKING day's official 8 AM snapshot. It is the
  // same answer at 8 AM and at 2 PM, so a mid-day refresh is a live preview of what
  // tomorrow's 8 AM readout would say if nothing else changed.
  const { candidates } = baselineCandidateKeys(now, config);

  const baselines = {};
  for (const source of ["clickup", "intelligems", "leadership", "shopify"]) {
    baselines[source] = await store.getBaseline(source, candidates);
  }

  /* ------------------------------- collectors -------------------------------
     Collectors fail independently. If Intelligems is down, the ClickUp readout still
     goes out with a clear line saying that section is missing and why. A partial
     readout beats no readout. A failed collector never overwrites a good snapshot, so
     the baseline stays intact. */

  const snapshots = { errors: {} };

  const runCollector = async (name, fn) => {
    const t0 = Date.now();
    try {
      if (fatal.length && name === "clickup") {
        throw new Error(fatal.map((f) => f.message).join(" "));
      }
      const snapshot = await fn();
      snapshots[name] = snapshot;
      logger.info("collector.ok", { collector: name, durationMs: Date.now() - t0, items: snapshot.items?.length ?? null });
      const stored = await store.putSnapshot(name, snapshot, { dateKey, timeKey, mode, runId });
      if (!stored.stored) {
        logger.warn("collector.snapshot_not_stored", { collector: name, reason: stored.reason });
      }
    } catch (err) {
      snapshots.errors[name] = err.message;
      logger.error("collector.failed", { collector: name, durationMs: Date.now() - t0, err });
    }
  };

  await Promise.all([
    runCollector("clickup", () =>
      collectClickUp({
        config,
        token: env.CLICKUP_TOKEN,
        store,
        logger: logger.child({ collector: "clickup" }),
        fetchImpl,
        sleep,
        baseline: baselines.clickup.snapshot,
        now,
        mode,
      }),
    ),
    runCollector("shopify", () =>
      collectShopify({
        config,
        env,
        store,
        logger: logger.child({ collector: "shopify" }),
        fetchImpl,
        sleep,
        now,
      }),
    ),
    runCollector("intelligems", () =>
      collectIntelligems({
        config,
        token: env.INTELLIGEMS_TOKEN,
        store,
        logger: logger.child({ collector: "intelligems" }),
        fetchImpl,
        sleep,
        now,
      }),
    ),
  ]);

  // Layer 1 reads the ClickUp dropdown options out of the snapshot we just took, so it
  // runs after the other two rather than alongside them. No extra API call.
  const rocksStore = opts.rocksStore ?? new RocksStore(store.backend, logger);
  const rockLinksStore = opts.rockLinksStore ?? new RockLinksStore(store.backend, logger);

  await runCollector("leadership", () =>
    collectLeadership({
      config,
      rocksStore,
      rockLinksStore,
      env,
      fetchImpl,
      clickupSnapshot: snapshots.clickup ?? baselines.clickup.snapshot,
      logger: logger.child({ collector: "leadership" }),
      now,
    }),
  );

  /* ------------------------------- changelog -------------------------------
     What changed on the site in production, from the team's changelog sheet. Context for
     the Update and the Daily Speech, not a layer: it raises no flags, has no baseline, and
     a failure here never costs the readout. Read after the others so it adds no wait. */
  let changelog = null;
  if (config.system.changelog?.spreadsheetId) {
    if (!changelogConfigured(config, env)) {
      changelog = { error: `Not connected. ${CHANGELOG_SETUP}` };
    } else {
      try {
        changelog = await collectChangelog({ config, env, fetchImpl, sleep, logger: logger.child({ collector: "changelog" }), now });
      } catch (err) {
        logger.warn("changelog.unavailable", { err });
        changelog = { error: err.message };
      }
    }
  }

  /* --------------------------------- delta --------------------------------- */

  // How long each open ticket has been in its status. Folded from this run's snapshot
  // into a running ledger, because ClickUp will not tell us: its time_in_status endpoint
  // returns an empty history on this plan.
  //
  // Only folded when the ClickUp pull actually succeeded. A failed collector must not
  // teach the ledger that every ticket just changed status, which is what an empty item
  // list would do — the same rule that stops a failed pull overwriting a good snapshot.
  let statusLedger = null;
  if (snapshots.clickup) {
    try {
      const ledger = new StatusLedger(store.backend, logger);

      // An empty ledger is either the first ever run or a lost document. Either way the
      // snapshots already in storage are a real record of where every ticket was on
      // each past day, so rebuild from them rather than restarting every clock at zero.
      if (!Object.keys((await ledger.read()).entries).length) {
        await ledger.backfill(store, now);
      }

      statusLedger = await ledger.update(snapshots.clickup.items, now, {
        // A refresh observes but does not record. Otherwise a mid-day refresh would
        // restamp a transition the 8 AM run had already dated, and every ticket that
        // moved overnight would read as having moved this afternoon.
        persist: mode === "official",
      });
    } catch (err) {
      logger.warn("status_ledger.unavailable", { err, note: "staleness renders as unknown, never as zero" });
    }
  }

  // App-level settings: the LTV references and significance thresholds the Layer 3 tree
  // and the future-value projection read.
  let settings = null;
  try {
    settings = (await new SettingsStore(store.backend, logger).read()).settings;
  } catch (err) {
    logger.warn("settings.unavailable", { err, note: "falling back to defaults" });
  }

  // The test notes: who owns each test, and what has been decided. Read before the flags,
  // because a test with a decision recorded is not asked for one.
  let testNotes = {};
  try {
    testNotes = (await new TestNotesStore(store.backend, logger).readAll()).notes ?? {};
  } catch (err) {
    logger.warn("test_notes.unavailable", { err, note: "test flags render without owners, and decided tests may be prompted" });
  }

  // The Quarter plan, and the quarter's record of tickets per rock: what the course check
  // reads for slipped plans and work finished this week. The record is only written on an
  // official run, like the status ledger. A failure costs those two signals, nothing else.
  let plan = null;
  let planTickets = null;
  try {
    const planStore = new QuarterPlanStore(store.backend, logger);
    plan = await planStore.read(quarterOfKey(dateKey));
    if (snapshots.clickup && snapshots.leadership) {
      planTickets = await planStore.observeTickets({
        store,
        tasks: [...(snapshots.clickup.items ?? []), ...(Array.isArray(snapshots.clickup.backlog) ? snapshots.clickup.backlog : [])],
        rocks: snapshots.leadership.queue ?? [],
        dayKey: dateKey,
        timeZone: config.system.timezone,
        persist: mode === "official",
        reportPrefix: config.system.storage?.reportPrefix ?? "reports",
      });
    }
  } catch (err) {
    logger.warn("quarter_plan.unavailable", { err, note: "the course check runs without the plan" });
  }

  const computed = computeFlags({
    snapshots,
    baselines,
    config,
    settings,
    statusLedger,
    testNotes,
    plan,
    planTickets,
    dateKey,
    nowIso: now.toISOString(),
    logger,
  });
  const { sections, detail } = computed;
  if (changelog) detail.changelog = changelog;

  // Who owns each test. Chosen on the Tests view and kept in the test notes, which the
  // flags themselves know nothing about. Put on the test so a test's flags have an owner
  // to filter and group by, the way a ticket's and a rock's already do.
  if (detail.intelligems?.tests?.length) {
    const roster = [...(config.people?.team ?? []), ...(config.people?.alex ? [config.people.alex] : [])];
    for (const test of detail.intelligems.tests) {
      const id = testNotes[String(test.id)]?.[ASSIGNEE_FIELD];
      if (!id) continue;
      const person = roster.find((p) => String(p.clickupUserId) === String(id));
      test.owner = { clickupUserId: String(id), name: person?.name ?? null };
    }
  }

  /* ------------------------------ flag ledger ------------------------------
     How long each flag has been open, and whether Alex has already dealt with it. A flag
     left at Attention for a working week is escalated to P1 here, before the report is
     rendered, so the readout and the dashboard agree on its severity. If the ledger
     cannot be read the flags go out as they are: a readout without ages beats none. */
  let flags = computed.flags;
  let quietRules = [];
  try {
    const flagLedger = new FlagLedger(store.backend, logger);
    const flagRules = config.system.flags ?? {};
    const workingWeekdays = config.system.schedule?.workingWeekdays;
    // Rules Alex moved to Hygiene from the rule check: their P2s go there before ages are
    // worked out, so they never escalate.
    quietRules = Object.keys((await flagLedger.readQuiet()).rules);
    flags = applyQuietRules(flags, quietRules);
    let { entries } = await flagLedger.read();
    if (!Object.keys(entries).length) {
      entries = await flagLedger.backfillFirstSeen(store, flags, { dateKey, workingWeekdays });
    }
    const annotated = annotateFlags(flags, entries, {
      dateKey,
      sections,
      escalateAfterWorkingDays: flagRules.escalateAfterWorkingDays ?? 5,
      workingWeekdays,
    });
    // Re-sorted, because an escalation changes a severity and severity is the sort key.
    flags = sortFlags(annotated.flags);
    await flagLedger.saveObservations(annotated.entries);
  } catch (err) {
    logger.warn("flag_ledger.unavailable", { err, note: "flags render without age or triage" });
  }

  /* ------------------------------- rule check -------------------------------
     Which kinds of flag get acted on and which sit ignored, over the last two weeks of
     official readouts. Suggestions only; a failure here costs the check, never the readout. */
  try {
    const prefix = config.system.storage?.reportPrefix ?? "reports";
    const lookback = config.system.flags?.ruleHealthLookbackDays ?? RULE_HEALTH_DEFAULTS.lookbackDays;
    const floor = shiftDateKey(dateKey, -lookback);
    const latestPerDay = new Map();
    for (const k of await store.backend.keys(`${prefix}/`)) {
      const m = k.match(/\/(\d{4}-\d{2}-\d{2})-official-/);
      if (!m || m[1] < floor || m[1] >= dateKey) continue;
      if (!latestPerDay.has(m[1]) || k > latestPerDay.get(m[1])) latestPerDay.set(m[1], k);
    }
    const history = (
      await Promise.all(
        [...latestPerDay.values()].map((k) =>
          store.backend.get(k).then((r) => (r ? { dateKey: r.dateKey, flags: r.flags ?? [] } : null)).catch(() => null),
        ),
      )
    ).filter(Boolean);
    const decisions = await readDecisions(store.backend).catch(() => []);
    detail.ruleHealth = ruleHealth({ history, today: flags, dateKey, quiet: quietRules, decisions });
  } catch (err) {
    logger.warn("rule_health.unavailable", { err });
  }

  /* --------------------------- sprint scorecard ---------------------------
     Committed vs done, added, dropped, carried and on a rock, per weekly sprint, from the
     official readouts (src/delta/sprint-scorecard.js). A failure costs the card only. */
  try {
    detail.sprintScorecard = await updateScorecards({
      store,
      config,
      dateKey,
      todayTasks: detail.clickup?.tasks ?? [],
      prefix: config.system.storage?.reportPrefix ?? "reports",
    });
  } catch (err) {
    logger.warn("sprint_scorecard.unavailable", { err });
  }

  /* ------------------------------- the week -------------------------------
     The Friday roll-up, built every run so the dashboard can show it any day. From what
     is already stored: the rocks audit trail, this run's tickets, last week's official
     report and the flag ledger. A failure here costs the roll-up, never the readout. */
  try {
    const prefix = config.system.storage?.reportPrefix ?? "reports";
    let lastWeek = null;
    const reportKeys = await store.backend.keys(`${prefix}/`);
    for (const back of [7, 8, 6, 9, 5, 10]) {
      const day = shiftDateKey(dateKey, -back);
      const key = reportKeys.filter((k) => k.startsWith(`${prefix}/${day}-official-`)).sort().at(-1);
      if (!key) continue;
      const old = await store.backend.get(key);
      if (old) {
        lastWeek = { dateKey: day, crossSummary: old.detail?.crossLayer?.summary ?? old.sections?.crossLayer?.summary ?? null };
        break;
      }
    }
    detail.weekly = buildWeekly({
      now,
      audit: await rocksStore.auditTrail({ limit: 200 }),
      rocks: [...(detail.leadership?.queue ?? []), ...(detail.leadership?.backlog ?? []).map((r) => ({ ...r, state: r.state ?? "backlog" }))],
      tasks: snapshots.clickup?.items ?? [],
      cross: detail.crossLayer?.summary ?? null,
      lastWeek,
      ledgerEntries: (await new FlagLedger(store.backend, logger).read()).entries,
      flags,
      tests: detail.intelligems?.tests ?? [],
      preSprint: detail.preSprint ?? null,
      statusLabels: STATUS_LABELS,
    });
    // The same lines Friday's readout uses, so the dashboard says it identically.
    detail.weekly.lines = weeklyLines(detail.weekly);
  } catch (err) {
    logger.warn("weekly.unavailable", { err });
  }

  /* -------------------------------- render -------------------------------- */

  const baselineDescribe = (() => {
    const dates = [...new Set(Object.values(baselines).map((b) => b.dateKey).filter(Boolean))];
    if (dates.length === 0) return "none. This is the first run.";
    const stale = Object.entries(baselines).filter(([, b]) => b.stale).map(([name]) => name);
    const base = `${dates.join(", ")} 8 AM Central`;
    return stale.length ? `${base} (${stale.join(", ")} baseline is older than the previous working day)` : base;
  })();

  const report = buildReport({
    runId,
    mode,
    dateKey,
    nowIso: now.toISOString(),
    flags,
    sections,
    detail,
    baseline: {
      describe: baselineDescribe,
      bySource: Object.fromEntries(
        Object.entries(baselines).map(([name, b]) => [name, { dateKey: b.dateKey, key: b.key, stale: b.stale }]),
      ),
      candidatesConsidered: candidates,
    },
    config,
  });

  report.configProblems = problems;
  const reportKey = await store.putReport(report);

  /* --------------------------------- send --------------------------------- */

  let delivery = { sent: false, reason: "not attempted" };
  if (opts.dryRun) {
    delivery = { sent: false, reason: "dry run" };
  } else if (mode === "official" || mode === "test") {
    // A test send posts through exactly the same path, so it proves the real thing:
    // token, channel membership, scopes, block rendering. It differs only in that
    // sendReadout neither checks nor claims the per-date key for a non-official mode,
    // so it can be run twice and cannot suppress the 8 AM send.
    delivery = await sendReadout({
      report,
      store,
      config,
      token: env.SLACK_BOT_TOKEN,
      channel: env.SLACK_READOUT_CHANNEL,
      logger,
      fetchImpl,
      sleep,
    });
  } else {
    delivery = { sent: false, reason: "refresh runs do not post to Slack. The 8 AM send is the official readout." };
  }

  const outcome = snapshots.errors && Object.keys(snapshots.errors).length
    ? Object.keys(snapshots.errors).length === 3
      ? "failed"
      : "partial"
    : "success";

  logger.info("run.end", {
    outcome,
    durationMs: Date.now() - startedAt,
    flags: flags.length,
    reportKey,
    delivered: delivery.sent,
    missing: report.missing.map((m) => m.section),
  });

  if (config.system.logging?.persistRunLogToStorage) {
    await store.putRunLog(runId, dateKey, {
      runId,
      mode,
      dateKey,
      startedAt: new Date(startedAt).toISOString(),
      endedAt: new Date().toISOString(),
      outcome,
      records: logger.records(),
    });
  }

  return { runId, mode, dateKey, outcome, report, reportKey, delivery, baselines, logger };
}
