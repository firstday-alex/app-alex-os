# Turnpups Management Operating System

A daily assist system that watches the work so Alex can decide instead of chase.

It surfaces what needs attention across three layers, cuts the time spent routing,
tracking and remembering to check on things, and protects the readout as a required step
rather than an optional one.

**Guiding principle.** The system makes Alex a better watcher and decider. It does not
replace the team closing their own loops.

---

## The three layers

| Layer | What it watches | Source |
|---|---|---|
| **1. Leadership priorities** | the P1s leadership actually cares about. Checked first, every day. | `config/leadership-queue.json` |
| **2. ClickUp** | the sprint. Not Started, In Progress, and what changed since yesterday. | ClickUp API |
| **3. Active tests** | running experiments, compared on results rather than ticket activity. | Intelligems API |
| **Cross layer** | does every person's sprint ladder up to a leadership priority. | both 1 and 2 |

The **daily readout** goes out at 8:00 AM Central, Monday to Friday. It compares the
previous working day's 8 AM snapshot against a fresh snapshot taken that morning and
reports the delta. The **dashboard** reads the same storage and can re-pull on demand.

---

## The one design decision everything else follows from

**Deterministic vs agentic.** No model touches the daily readout.

| | Runs as | Why |
|---|---|---|
| Every API pull, snapshot, delta, cross layer check, readiness gate, P1 band, the report, the dashboard, the 8 AM send | **plain code** | The readout has to be trustworthy and cheap. A model summarizing numbers can drift, hallucinate a metric, or phrase the same fact three ways on three days. Code cannot. |
| The **Strategic Advisor**, when Alex clicks the button on a flagged item | **one Anthropic call** | Judgement is the product. |
| The **Learning Skill**, when Alex replies with feedback in Slack | **one Anthropic call** | Same. |
| **Ideation**, when Alex presses the button on the Ideation tab | **one Anthropic call** over the whole sprint | Same. |
| **Daily wins** (was Daily Speech), written by itself straight after the 8 AM readout, and again whenever Alex presses the button | **one Anthropic call** (effort medium), then a plain-code check of every figure in it | The story is judgement. Whether its numbers are real is not: code flags any figure it cannot find in the data. |
| **Overall Impact**, each working morning at 9 Central (and on "Reorganize now") | plain-code harvest, then **one Anthropic call** (effort medium) to regroup the themes | Grouping work into outcomes is judgement. What gets recorded is not: the harvest is code, and code enforces that no item is ever dropped. |

**Expected token spend on a normal day: one Daily Speech after the 8 AM readout, and one
regrouping call for Overall Impact.** Every other token is spent only when Alex asks a question or gives feedback. The readout itself
still spends none.

### Overall Impact

An append-only record of what Alex and the team shipped, grouped into themes and
sub-themes that get regrouped as it grows. `src/impact/ledger.js` harvests from the latest
report: done tickets (ClickUp), tests launched and concluded (Intelligems), shipped rocks,
and one item per day of commits to this repo (needs `GITHUB_TOKEN`). Every item links to
the work. `src/agents/impact.js` runs the daily pass; `skills/impact-curator/SKILL.md` is
the brief. Items are never deleted: anything a regrouping leaves out goes back under its
old theme or into "Not yet sorted". The model sees items under short aliases (`n1`,
`n2`, ...) so writing every id back fits in one answer. Until a regrouping succeeds, new
items are placed by rock and Big Swing, then by keywords in the title (`KEYWORD_THEMES`).
Each day's themes are kept at `impact/history/<date>.json`. On the tab every theme starts
collapsed; biggest first, "Not yet sorted" last.

### Site changelog

What changed on firstday.com in production, from the team's changelog sheet.
`src/collectors/changelog.js` reads it at every pipeline run into `detail.changelog` (the
last `lookbackDays`, default 14), and live when the Daily Speech is written. It reads
each tab in `system.changelog.tabs` from its **public CSV export link**, no credentials,
because the sheet is shared as "anyone with the link can view": **Web Changelog Flow**
(the current log the Slack workflow appends to) and **site_changelog** (the older
day-by-day log). Tabs are merged, and the same change on the same day in both counts once.
Columns are found by their headers, so adding or moving a column changes nothing.
Screenshot links are never read (they carry Slack ids). If the sheet stops being public,
the Update says so; set `GOOGLE_SERVICE_ACCOUNT_EMAIL` and `GOOGLE_PRIVATE_KEY` and the
Sheets API is used instead (`docs/DEPLOY.md`). It raises no flags and has no baseline;
if it cannot be read, everything else goes out as normal.

The rule of thumb, for anyone extending this: if you can write the logic as an `if`
statement, it is deterministic. If the answer depends on business context that lives in a
skill file, it is agentic.

---

## Layout

```
config/            single source of truth. every threshold, list, field id and rule.
skills/            the skill files. plain-language specs the code implements.
src/
  config.js        loads and validates config, and collects the open questions
  lib/             time and baseline rules, logger with redaction, HTTP with retries, storage, auth
  collectors/      one per source. each returns a snapshot.
  delta/           the rules. snapshots in, flags out.
  render/           flags plus snapshots in, a report out.
  send/            Slack, and inbound signature verification
  agents/          the only places an Anthropic call happens: advisor, learning, ideation
  pipeline.js      collector -> delta -> render -> send
netlify/functions/ the 8 AM trigger, the pipeline, the dashboard API, the Slack endpoints
public/            the dashboard
test/              532 tests, no network, no API keys needed
scripts/           run the pipeline locally, and a syntax check
```

Each stage is a separate function with a clear input and output. Collector returns a
snapshot, delta returns flags, renderer returns a report. That separation is what makes it
testable, and it is why the tests need no network and no credentials.

---

## Run it locally

```bash
npm install
npm test                    # 532 tests. no network, no keys.
npm run check               # parses every source and config file

cp .env.example .env        # then fill in the tokens you have
npm run readout:dry         # full pipeline against the real APIs, no Slack post
npm run dev                 # netlify dev: the dashboard plus all functions
```

`npm run readout:dry` writes snapshots to `.data/` instead of Netlify Blobs, prints the
readout, and lists every decision still open. It works with partial credentials: whichever
collector has no token reports as a missing section rather than failing the run.

Useful flags: `--date=2026-09-11` to pretend it is another day, `--force` to run despite
fatal config problems, `--storage=memory` to leave no trace.

---

## Build order, and where this build stands

The spec's build order, with what is done:

| # | Step | State |
|---|---|---|
| 1 | ClickUp collector and snapshot | built, tested against fixtures |
| 2 | Delta on two snapshots | built, tested |
| 3 | Renderer to plain text, posted to Slack | built, tested |
| 4 | Scheduler | built. **Needs three mornings of watching.** |
| 5 | Intelligems collector | built and **verified against a real payload** |
| 6 | Cross layer checks and the leadership layer | built, tested |
| 7 | Dashboard | built |
| 8 | Strategic Advisor button | built |
| 9 | Learning skill | built last, as specified, since it edits everything else |

Everything is implemented, and both integrations have been checked against the live First
Day accounts rather than against the spec's description of them — which caught a set of
wrong field names that would have left Layer 3 silently reporting nothing. The corrections
are recorded in `docs/INTEGRATIONS.md`; deploy steps are in `docs/DEPLOY.md`.

What has **not** happened is a run against the real APIs with real tokens, since the
pipeline needs credentials this environment does not hold.

---

## What is still owed, and by whom

Most of the original list has been answered by reading the live accounts. What is left is
genuinely a decision or an action, not a lookup.

### To run a dry run against real data

Two secrets, in a `.env` file at the project root:

```bash
cp .env.example .env
```

```bash
# .env  (gitignored, local only)
CLICKUP_TOKEN=pk_...        # ClickUp > avatar > Settings > Apps > API Token
INTELLIGEMS_TOKEN=...       # Intelligems > Integrations > External API > Enable
```

Then `npm run readout:dry`. For the deployed site these same names go in Netlify's
environment variables instead; the `.env` file is never deployed. The sprint list id, the status names, the workspace id, the
Intelligems org and every endpoint are already in `config/` and verified. A missing token
degrades that layer to a labelled missing section rather than failing the run, so either
token alone still produces a readout.

### Blocking, for the system to do what the spec describes

1. ~~Create the `Task Owner` field.~~ Retired 2026-11-17: rock owners are the source of
   truth for ownership, and a ticket's assignees are who it belongs to.
2. **Link each rock to its Big Swing.** Tickets reach rocks through the ClickUp **Big
   Swing** field (decided 2026-10-19), so every active rock needs its Big Swing option set.
   A rock without one is flagged, with a quick fix on the flag. The Leadership Priority
   (`Rock Reference`) field is now read only for its BAU marker.
3. **Confirm the team roster** in `config/people.json`. It is pre-filled with the five
   people currently holding open sprint work, inferred rather than told.

### Decisions only Alex can make

4. ~~The verdict mapping~~ and ~~the mini readout window~~: decided 2026-10-22 (strong
   win Ship, strong loss Kill, directional and mixed Iterate, only past the gate with a
   clear result; shipped rocks 14 days, active rocks 7). LTV references decided 2026-10-26:
   12 month multipliers of first-order revenue, 3.95 subscription and 1.78 one-time, in
   Settings. Still open on the Setup page: the metric lists.
6. **The real leadership queue**, replacing the example item.
7. **Central or Pacific.** The store reports in Pacific; the readout is specified for 8 AM
   Central. Two hours apart, so "yesterday" differs between them.
8. **Business context** for `skills/strategic-advisor/SKILL.md`. The advisor now reads
   every rock as the quarter's goals on each call (decided 2026-10-26), so priorities stay
   current on their own. Still to add: what is deliberately not a priority, constraints,
   past decisions, and risk appetite on a test call.
9. **A Netlify plan check** for Background Functions.

### Answered by reading the accounts, no longer owed

Sprint list id · status names · whether a separate backlog list exists (yes) · whether
300 orders is per group (yes) · whether COGS is configured (no) · the real metric names ·
the full verdict set · Intelligems rate limits · the store's currency and timezone · every
REST endpoint and response field name.

## One thing in the spec that needs a decision, not code

The requirements document lists **Skill 2a, Test Analysis Skill** — and then, under
Skill 2, says "One skill. Pulls the reports, runs the analysis, stores what it learns. **No
separate analysis skill.**" It also says "Five skills", and numbers Learning as 4 and
Strategic Advisor as 5, leaving no slot for a sixth.

This build reads 2a as an earlier draft that Skill 2 supersedes: there are five skills and
the analysis lives inside the Intelligems Manager. Every requirement listed under 2a is
implemented — the per-test metric map, the trade off analysis, the projected
recommendation, the readiness gate — just not as a separate skill.

**If that reading is wrong, it is the one structural thing to correct before building
further.** Splitting it later is a small change; assuming wrong for a month is not.

---

## Reading the readout

Layer 2's whole point is telling **"stalled, needs a question"** apart from **"picked up,
just waiting"**, so that is an explicit per-task signal rather than something the reader
has to infer:

| Signal | Means |
|---|---|
| `moving` | the status changed since the baseline |
| `waiting` | a comment, an assignee change or an update landed, but the status held. Someone has it in hand. |
| `stalled` | In Progress, and untouched for `stalledAfterDays`. **This is where a clarifying question goes.** |
| `idle` | Not Started and untouched. Expected early in a sprint, worth noticing late in one. |

Severities: **p1** (Layer 1 items and material test movement), **attention**,
**prompt** (a test ready for a call with no decision recorded), **info** (hygiene).
Store moves and control-group moves are **context**: shown with the store numbers, never
in a list to act on.

## Using the dashboard

Three tabs across the top. Sprint opens by default.

| Tab | What it is for |
|---|---|
| **Sprint** | The week's commitment: every open ticket, grouped by person or by what it waits on, worst first. Each shows its status, how long it has sat there, its rock, what it is waiting on, and the last ClickUp comment with who said it and when. "Waiting on" is worked out in order: someone you marked waiting on, then someone the last comment @mentions, then a stall, then the status read as a stage (QA, deploy, to start). Done this week (tickets in "done (this sprint)", never "complete", now named "dont use") and what changed sit collapsed below. |
| **Rocks** | The Web team's rocks for this quarter, **read only from the marketing standup's Supabase project** (`system.supabase`, key `SUPABASE_SERVICE_KEY`; the app only ever sends GET there, and `test/supabase-rocks.test.js` fails otherwise). Each rock shows its latest green / amber / red status and why, its milestones, its tactics, and the sprint and backlog tickets that reach it through the Big Swings on it and its tactics. The owner and Big Swing on each rock and tactic are this app's own (`rocks/links.json`), set right on the row. If Supabase cannot be read, the last good copy is shown, labelled. Remove `system.supabase` to go back to the dashboard's own rocks store, planned by month. `#rocks/<id>` opens one. |
| **My stand-up** (Write-ups) | Your own Yesterday / Today / Blockers for #ecomm-team, in your format ("Yesterday: sesame street feedback + planning"). Code gathers numbered facts: your last stand-up in the channel (its Today is what you meant to do) and your recent posts as the style; from ClickUp, **done by you** since the start of the previous working day (tickets closed, with ClickUp's own close time; tickets moved to a new status, from the status ledger, since ClickUp's time-in-status history is empty on this plan; new tickets; your comments) and **yours to do**, every open ticket ranked with why it is yours now (QA or review someone is waiting on, overdue, due today, in progress, ready to ship, not started). The sprint list is read again live when the draft is written, so a ticket you closed or moved after 8 AM counts; replies you owe; this week's Quarter plan items; your notes; flags you marked Waiting on (the blockers); and your own Slack messages since the previous working day. One Claude call (`skills/my-standup/SKILL.md`, low effort) writes the three lines citing the facts behind each; code drops any citation that does not exist and marks a line that cites nothing. Written after the 8 AM readout (`system.myStandup.writeAfterReadout: false` turns that off) and on Write a new one; edit in place and Copy. Nothing is posted. Slack needs a user token, `SLACK_USER_TOKEN` with the `search:read` user scope, because the bot cannot be in every channel or see DMs; only messages from you are searched, mentions become names and no Slack id is stored. Without it the draft works from the rest and says so. |
| **Add ECOM reminder** (Slack: message shortcut and `/ecom-reminder-alex`) | Alex, 2026-12-08: add a ClickUp reminder from Slack with a link to the message, in a thread or not (`src/send/reminder-command.js`). **⋯ → Add ECOM reminder** on any message (callback `ecom_reminder`) opens a form filled with its text: About (initials in the title), Due, Check-in; saved with the Slack Ref Link to that exact message (a reply keeps its `thread_ts`). **`/ecom-reminder-alex BT: check the 90 day test <message link> due:fri check:mon`** does the same in one line (dates: today, tomorrow, mon..sun, 12/15, 2026-12-15; any command with "reminder" in its name lands here, since Slack does not tell a command which thread it was typed in). Both go through `createReminder`: no assignees, nobody notified. Alex only; anyone else gets no reply. Replies say they are from Claude. |
| **Create ClickUp ticket** (Slack message shortcut) | On any message in Slack, ⋯ → **Create ClickUp ticket** turns its whole thread into one ticket in **Site Backlog** (`clickup.backlogListId`), status backlog (`src/send/clickup-ticket.js`, `netlify/functions/slack-ticket-background.mjs`, `skills/ticket-from-thread/SKILL.md`). It reads every message in the thread as Alex (`SLACK_USER_TOKEN`, else the bot), downloads every file posted in the original message and the replies, and makes one Claude call with the thread and its images. Claude drafts the name, the description (Request, Why, Scope, Context, Open questions) and the fields; code checks each against the list's live fields, so an option, person or tag that does not exist, or a link that is not in the thread, is dropped and reported. Filled when the thread supports it: Type of Request, Task Category, ROCK, TACTIC, Experiment Type and Hypothesis, Test Targeting, Testing Requirements, Deployment Notes, Design Reference URL, Requestor, Other Task Collaborators, tags (existing ones only), priority and due date. **Ready to Start? is always New Request.** Nobody is assigned. Every file is attached, images shown in the description, with a "Created by Claude" line and a link to the thread. Alex gets an ephemeral reply with the link, what was filled, what was left empty and why; nothing is posted in the thread, and anyone else using the shortcut gets no reply. The same thread twice gives the link to the ticket already made. Only ever creates a task; each one is recorded in `clickup/writes/`. Or type **`/ticket <message link>`** anywhere (⋯ → Copy link on any message in the thread): Slack does not tell a command which thread it was typed in, so it takes the link; any command with "ticket" in its name works. Setup: in the Slack app, Interactivity & Shortcuts → Create New Shortcut → On messages, callback ID `clickup_ticket`; for the command, Slash Commands → Create New Command `/ticket`, Request URL `https://app-alex-os.netlify.app/.netlify/functions/slack-command`; `SLACK_USER_TOKEN` needs the user scopes `channels:history`, `groups:history`, `im:history`, `mpim:history`, `files:read` and `users:read`. |
| **🐛 Bug from a reaction** (#web-issues-and-requests) | Alex, 2026-12-11. Anyone adding 🐛 (`:bug:`) to a message in #web-issues-and-requests (`clickup.bugFromReaction`, channel `C0CS19CJTNG`) makes one ticket in **Site Backlog**, once per message: a second 🐛 or a Slack retry does nothing (`src/send/bug-reaction.js`). It runs the Create ClickUp ticket flow on the whole thread the message is in, files included, with that message as the bug report and the replies after it as the details. **The same person's messages next to it join it** (Alex, 2026-12-11): walking out both ways from the 🐛 message, in its thread or, for a top-level message, in the channel (`conversations.history`), each message by the same author within 2 minutes of the one before it in the chain, at most 10 each way, stopping at the first break (someone else, a bot, a longer gap, or a message already in another bug ticket); their text and files go in the ticket, and they are marked as in it, so a 🐛 on one of them later makes no second ticket or reply (`sameAuthorChain`); Claude writes what is broken, where, on which device and the steps (it gets the page-code table, so "kde pdp" or KDE-TDK-TRMV-PDP, the three core multivitamin PDPs, becomes the real page URLs; an unlisted code is asked about, never spelled out), and lists what is missing to recreate it as open questions. Code sets Type of Request **Bug**, ECOM TACTIC **Bug**, ECOM ROCK Business as usual unless the thread ties it to a rock, Task Category Development unless it says otherwise, the `bug` tag, Ready to Start? New Request, and **Requestor = the message's author** (only when they are a member of the list in ClickUp; otherwise left empty and reported). Straight away (once it has read the thread) the bot says in the thread: "🐛 Got it! Our little minions are working on creating your ticket…", explaining that the person's messages within 2 minutes are pulled in so they need no 🐛 of their own; once per message. If the ticket then fails, it says so in the thread ("Something went wrong… the team has been told"). When the ticket is made, the bot replies at the end of the thread, opening with "Posted by Claude, the Ecom OS bot.", with the ticket link and: "Please add any additional details to help the team recreate the issue you found. Issues will be fixed in priority order using impact and level of effort to inform when. Feel free to fill more details in the ticket if helpful. Thanks!", under a *What's next* heading as bullets, then a :bulb: Pro tip: "click the bell 🔔 at the top of the Comments panel" (how ClickUp shows following a task now) (ClickUp's API cannot add a watcher for them) Nobody is @mentioned. The bot then adds ✅ to the 🐛 message and every chained one, so the team can see which messages are already in a ticket and need no 🐛 (bot scope `reactions:write`; a refused ✅ is skipped, the ticket and reply stand). **A thread that already has a ticket gets a comment, not a second ticket** (Alex, 2026-12-15): a 🐛 or 🆕 on a message whose thread already has one (from a reaction on any of its messages, a chained message, or the Create ClickUp ticket shortcut) posts that message and the same person's messages next to it on that ticket as a comment ("Added by Claude after a 🐛 reaction…", who, when, text, file names, Slack link; `notify_all` off), attaches their files to the ticket, and audits it in `clickup/writes/`. No ack, no Claude draft; the bot replies at the end of the thread "This thread already has a ticket, so I added this to it as a comment instead of making a new one" with the link and the bell Pro tip, and adds ✅ (`commentOnThreadTicket`). If it fails, Alex gets a DM from the bot with why and nothing is posted; take the 🐛 off and add it again to retry. Setup: Slack app → Event Subscriptions → bot event `reaction_added` (scope `reactions:read`, reinstall), Request URL `https://app-alex-os.netlify.app/.netlify/functions/slack-events`; invite the bot to #web-issues-and-requests (`chat:write`, `channels:history`, `reactions:write`). |
| **🆕 Feature request from a reaction** (#web-issues-and-requests) | Alex, 2026-12-14. 🆕 (`:new:`, `clickup.bugFromReaction.featureReaction`) on a message in the same channel runs the 🐛 flow above but makes a **New Feature Request**: Type of Request New Feature Request, Requestor = the message's author, ECOM ROCK Business as usual unless the thread ties it to a rock, ECOM TACTIC only if the thread ties it to one (never Bug; there is no feature tactic), Task Category Development unless it says otherwise, no `bug` tag. Claude writes what should be built or changed, where, for whom and why, and lists what is missing to build it as open questions. The thread gets "🆕 Got it! Our little minions are working on creating your ticket…", then the link with *What's next*: "Please add any details that help the team build it: what it should do, where on the site, and why it matters. Requests are picked up in priority order using impact and level of effort to inform when. Feel free to fill more details in the ticket if helpful.", the same bell Pro tip, and ✅ on the message and its chain. It shares the 🐛 per-message record, so a message is one ticket whichever reaction comes first. Same setup as 🐛; nothing new to configure in Slack. Set `featureReaction: null` to turn 🆕 off alone. |
| **🐛 in #mktg-web: channel-update reply** | Alex, 2026-12-16. A 🐛 (`:bug:`) on a message in #mktg-web (`clickup.bugRedirect`, channel `C06TEAU77MF`) makes no ticket; the bot replies in that message's thread, opening with "Posted by Claude, the Ecom OS bot.", with Alex's :mega: *Channel update* message: bugs, issues and requests go to #web-issues-and-requests (a live channel link; read the pinned message, make a backlog ticket if you can, or post it there to talk it through), and #mktg-web is for new ideas, analysis, insights and wins (`src/send/channel-redirect.js`). Once per thread: a Slack retry, a second 🐛, or a 🐛 on another message in the same thread posts nothing more. Nobody is @mentioned. If Slack refuses the reply, Alex gets a DM from the bot and nothing is kept, so taking the 🐛 off and adding it again retries. Setup: invite the bot to #mktg-web (it needs to be a member to receive `reaction_added` there; `chat:write`, `channels:history`). `enabled: false` turns it off. |
| **Rock course check** | Whether each rock is on course by the evidence, not by its status in the standup (`src/delta/rock-course.js`). Per rock: an earlier month's milestone not done; this month's milestone blocked, open with nothing moving a quarter into the month, or open in the last week of the month; tactics more than 2 days past their check-in (half or more is off course); open tickets none of which moved in a week; no open ticket at all with milestones left; planned items from earlier weeks not done. Tactics with no ClickUp link are listed as "cannot see", never a reason on their own. Off course is a P1 that leads Your queue (`leadership.rock_off_course`), drifting a P2 that escalates after a working week; each names every reason, its fix, and who to decide with, and links to the Quarter plan. It stands in for that rock's At Risk, stalled-work and due-not-moving flags. Thresholds in `system.rockCourse`. |
| **Quarter plan** (Team) | The quarter as months and their weeks (a week belongs to the month its Thursday is in, `public/quarter.js`). The course check up top, then a grid: each rock with its progress bar (quarter gone, milestones done), a milestones line per month, a row per tactic and one for tickets on the rock itself. In each week: the work you planned (+ to add, tick when done, × to remove; a past week's unticked item turns red and counts toward the course check) and the ClickUp tickets done that week or due in it; tickets with no due date sit in the last column. Planned items are this app's (`plan/<quarter>.json`, audited in `plan/audit/`); finished tickets are kept per quarter in `plan/<quarter>-tickets.json` from each 8 AM readout, backfilled once from the stored readouts, so earlier weeks keep their work after a sprint closes. `#plan/<rock id>` jumps to a rock. |
| **Live tests** (Metrics) | Alex, 2026-12-03. Every live Intelligems test with where it runs (page targeting rules and split-test origins, read from the experience detail already fetched; a split test's destination counted as in use; device rules shown; shipping and checkout tests as Checkout, tests with no page rule as Every page, unless a page code in the name places them: [KDE-TDK-TRMV-PDP] is the three core multivitamin PDPs, each still its own page in Room to test, marked "from its name"), days, orders in the smallest live arm and per day, when it passes the readiness gate (`intelligems.readinessGate`) and its state: ready for a call, past the gate with no clear result, heading to the gate, or too slow to read out by `intelligems.testCapacity.maxDays` (28). Capacity is pages: one test per page, one site-wide and one checkout test on top. The call at the top: fix collisions, call finished tests first, room to launch, or hold until the next page frees. The launch queue is ClickUp tickets with Ready to Start = Test is Launch Ready, each marked clear or may-overlap (by page path, bracket tag, or page words). Rules in `public/test-capacity.js`. |
| **Room to test, by page type** (Metrics › Room to test; was on Live tests until 2026-12-08) | Alex, 2026-12-04. Shopify sessions and completed checkouts by landing page, last 28 days (`shopify.pageTraffic`), set against where live tests run. Per type (home, product, landing, sale and shop, collections): traffic share, pages under test, and the open pages with enough checkouts for two arms to reach the readiness gate within `testCapacity.maxDays`. Plus the site-wide and checkout layers, one slot each. Below that, every page worth a test that carries none, ranked by checkouts, and pages with 10,000+ sessions but too few orders to read on orders. Launch-ready tickets are placed on pages by their 🧪 Test Targeting field (`clickup.customFields.testTargeting`; shorthand like TDK-BTS is spelled out against paths), which also drives the launch queue's overlap check; a ticket without it is flagged. Rules in `public/test-room.js`. |
| **Page codes** (Live tests) | Alex, 2026-12-04. Editable lookup table of the codes used in Intelligems test names and ClickUp 🧪 Test Targeting: one row per code (TDK-PDP, KDE-BTS, TRMV-PDP, HP, Probiotic PDP, CART...) with its pages, or the site-wide / checkout layer. Rows named PRODUCT-PDP/-BTS/-SALE combine (KDE-TDK-PDP; TDK alone is all of its pages); a page ending in * covers every page under it. Built in with no row: [ALL] / [All] / [*] / Sitewide = every page, [Checkout] / [Shipping] = checkout; a live Intelligems test with no page rules named "[Checkout] ..." counts as a checkout test. Add, change and remove rows on the page and Save: stored in Blobs at `intelligems/page-codes.json` (seeded from `intelligems.pageCodes`), versioned so a stale save is refused, each save audited under `intelligems/page-codes-audit/`, used at once with no deploy. BTS landing pages in traffic with no code are offered for one-click adding. Store `src/store/page-codes.js`, API `netlify/functions/page-codes.mjs`, resolver `public/test-room.js`. |
| **Landing pages** (Planning) | Alex, 2026-12-03. Every open ticket with Task Category = Landing Page (`clickup.landingPages.categoryLabel`), usually from an outside requestor: Current sprint, then Backlog, urgent first then soonest due, with requestor (the Requestor people field), owner, priority, status, due date and an outside-request chip; a count by requestor at the top. Tickets whose name reads like an LP but carry another category (not AB Test Launch or Testing) are suggested, with Make it Landing Page on backlog rows. Rules in `public/landing-pages.js`. |
| **Backlog clean-up** (Backlog, top) | Alex, 2026-12-03. Urgent is for dated work; about 3 High and 3 Normal per person on the backlog (`clickup.backlogCleanup`), the rest Low; every ticket carries ECOM ROCK, an assignee, Ready to Start and Task Category. Lists, in order: requests to triage (Ready to Start = New Request, or tagged outside-request, and still missing a priority or an assignee; once both are set a request is triaged, and a leftover New Request shows as Ready to Start to set), Urgent with no Ecom Begin Date (Alex, 2026-12-03: Urgent needs at least that, not a due date; set it or move to High), Urgent/High/Normal tickets that ladder up to no rock or tactic (no ECOM ROCK and no ECOM TACTIC: set one, or Move to Low; Business as usual counts as BAU, not as nothing), each person over a target with the least-ready tickets suggested to move down, no priority, missing fields, and Low tickets untouched 60+ days (Close sets the backlog's `completed` status). Each row fixes one field in ClickUp (`netlify/functions/backlog-fix.mjs`, `src/send/clickup-backlog.js`: only open backlog tickets in the latest readout, only options the field has, only roster people, assignees only added, each write in `clickup/writes/`). Below it, **Old and stale**: every open sprint and backlog ticket untouched 30+ days or created 90+ days ago (`clickup.backlogCleanup.oldStale`), any priority, with what each ladders up to (TACTIC, rock, BAU or nothing), untouched longest first, filtered All / Backlog / Sprint / Ladders up to nothing; backlog rows can be closed or re-prioritised there. Rules in `public/backlog-cleanup.js`. |
| **Rocks: ClickUp ROCK and TACTIC vs the standup** | ClickUp's ROCK field (formerly Big Swing) should carry each rock's name and TACTIC (formerly Rock Reference) each open tactic's name, 1:1 with the standup. Tickets link by those names every run (`src/collectors/clickup-names.js`), on top of links set by hand; a ticket with only a TACTIC reaches the tactic's rock. A checklist at the top of Rocks shows what matches, what is close (rename to match), and the old values that name nothing, with Copy as a checklist. |
| **Next steps** | At the top of the Sprint tab: every ticket check that ends in something you do, under four actions. **Reply**: someone @mentioned you; you are assigned with others and it sits in QA or ready for deploy; you are on a stalled or stuck ticket. **Nudge**: a question to someone else unanswered 2+ days; sent back from QA or deploy in the last 3 days; due within 2 days and not started; stalled or stuck in its status. **Decide**: overdue; Wednesday onward and still not started (per person); carried over from before this sprint (per person); 3+ in progress at once; a rock due this month with nothing in progress; a rock with no sprint ticket. **Fix**: no assignee; no owner; no Big Swing; in progress with no due date (once 3+ open tickets have one). Same buttons as the readout. Rules live in `src/delta/next-steps.js`; thresholds can be set under `clickup.nextSteps` in `config/clickup.json`. |
| **Who to ask** | Every sprint ticket names who to reach out to. A ticket belongs to its assignees (the Project Owner field was retired 2026-11-17; ownership above the ticket is the rocks'). In order: someone the ticket is waiting on (marked by you, or @mentioned in the last comment); "Reply to" whoever @mentioned you; then the assignees. The Sprint tab groups by person or by what it waits on. |
| **1:1** | One person: talking points to copy, their rocks and target months, each sprint ticket with what it waits on, what is queued for them in the backlog, done this week, tests they own, and open flags. `#people/<clickup id>` links to a person. |
| **Update + Stand-up** | The daily update (every sprint ticket touched since the start of the previous working day, grouped by ROCK, untick and copy), with each person's latest #ecomm-team stand-up folded in. A stand-up line sits under a ticket when it clearly names one of that person's tickets (or a ticket nobody is on): shared words, a word on three or more tickets counting half, or an acronym of the name such as FBB; lines joined with " + " are matched piece by piece. A ticket named in stand-up is added even if ClickUp was not touched. Unmatched lines go under "Also from stand-up", then blockers. Built in `public/update-text.js`, no model. |
| **This week's wins** (Write-ups) | The same write-up as Last week's wins, from tickets in "done (this sprint)": by ROCK, then kudos by person, untick and copy (`buildThisWeekWins` in `public/update-text.js`). |
| **Last week's wins** (Write-ups) | Every finished ticket on the **Last Sprint** list (`clickup.lastSprintListId`; at rollover last sprint's done tickets move there, status "complete", so Current Sprint holds only this sprint; the collector reads it and merges it in, finished tickets only, a ticket on both lists keeping its Current Sprint copy) summed up by the ClickUp ROCK field (formerly Big Swing), one plain-text line per ROCK value, then kudos by person with their wins and rocks. No counts or markdown, so it pastes cleanly anywhere. Untick to leave a ticket out of both; Copy all for the paste. **Kudos page** (on both wins views) fills Alex's kudos page design (`public/kudos/template.html`, image `public/kudos/monster.png`) with the ticked wins, one column block per ROCK and each ticket's ClickUp link on its ↗ and the newest image attached to the ticket as its hover screenshot (`public/kudos.js`; images read server side by `netlify/functions/kudos-image.mjs`, ClickUp hosts only, 4 MB each, falling back to ClickUp's large thumbnail); it opens a preview and downloads one self-contained .html. Published as a Claude page it also keeps screenshots, links and past weeks. |
| **Stand-up** | What each person posted in #ecomm-team (Yesterday, Today, Blockers), one day at a time with the last two weeks to flip through. Blockers are pulled to the top, and anyone who usually posts but has not yet is named. Read live from Slack (`conversations.history`, read only) each time the tab opens, since most people post after the 8 AM run; nothing is stored, and posters are matched to the roster by name, not Slack id. The bot must be a member of the channel. |
| **Activity** (Team) | Alex, 2026-12-07. Activity by person over **Today**, **Yesterday** or **Week to date** (Monday on): per person, sprint tickets finished, moved and picked up, and comments, each opening to the tickets with what happened and (week to date) on which day. `GET /activity?window=today|yesterday|wtd` (`netlify/functions/activity.mjs`) cuts the window at each local midnight, takes the newest stored ClickUp snapshot at or before each cut, and compares them day by day (`src/delta/activity.js`). A move is credited to the people on the ticket (ClickUp does not say who moved it); a comment to its author when the latest comment falls in the period, else to the ticket's people. Not counted, because Alex does them (2026-12-07): a ticket joining or leaving the sprint, and done (this sprint) → complete. Each person is rated (`rate` in `src/delta/activity.js`) and sorted most concerning first: **red** has open sprint tickets and nothing on them moved, finished or got a comment; **orange** had comments only, or left half or more of their In Progress untouched, or has no open sprint tickets; **green** moved or finished something with most In Progress touched. Red and orange name the ticket to ask about (the In Progress one quiet longest). Alex is not rated; the page says which snapshots it compared and when no snapshot reaches the window's start. Sprint tickets only (the snapshot's items), and two moves on one day show as one. Read only. |
| **Workshop** (Team) | The rock workshop agenda (`public/workshop.js`). One item per rock × tactic, plus a **Rock update** for work on a rock with no tactic (or a rock with no tactics). Each reads its tickets (placed the way the rock board places them) over two weekly sprints, from Monday of last week: done this sprint, done last sprint (complete), and open tickets updated or commented on (a backlog ticket that was only edited does not count). Anything with none of that is **grayed** under Not worth going over, saying why (no tickets on it, N open none touched, tactic done). The rest is ranked: Workshop Priority tactics first, then a tactic or rock off track, overdue or at risk, a rock off course or drifting, then activity (capped, so a big pile of tickets does not outrank a priority); Business as usual rock updates go last. Each shows the tactic's latest notes and the tickets done and moving, linked. **Skip** and **Discuss anyway** move items (kept in this browser for the week); **Copy agenda** pastes the numbered list and what is skipped. |
| **Daily wins** (was Daily Speech) | The sprint's wins so far, most important first, to celebrate with the team and send up: each with why it matters and who to thank for which part (👏 Akansha: QA on the BYOB gridwall), under a headline and a closing line. **Code picks the wins** (`winCandidates`): every sprint ticket done or ready for deploy, every change that went live on the site in the last 7 days, and any win from an earlier list not yet ticked (carried over up to 14 days). **Claude ranks them** (rock off course or a result with a number, then any rock, then what unblocks others, shipped over ready) and writes the why and the kudos. Code then keeps only wins it handed over, with its own titles, kudos only for that ticket's assignees, adds back any the model skipped, and checks every figure. **Called out** ticks a win (`speech/celebrated.json`, POST `/speech {called}` / `{uncalled}`); ticked ones leave the list and later lists, anything unticked carries over to tomorrow marked "carried over since Tue". Copy pastes the unticked list. On a button press it reads the latest readout (rocks, store numbers, tests, sprint, week in review), the last three days of stand-ups, what Overall Impact recorded as shipped in the last 7 days, the last 7 days of **changes to production** from the site changelog sheet (read live at the press, else the readout's copy), and the **cross-functional (XF)** list, and makes one Claude call (`skills/daily-speech/SKILL.md`). Every figure in the speech is then checked in code against that data, allowing for spoken rounding (12% matches 11.8), and any it cannot find is flagged above the speech with "Check before you say it". "What it rests on" lists each claim and its source. **Notes from the day** sit at the top of the tab: paste or type anything as it comes in (a Slack ask from another team, a meeting takeaway). From Slack, Alex can save to it with **Save to daily notes** (⋯ on any message, in any channel Alex can see; saves who said it, where, and a link) or `/tpnote <text>` (`src/send/slack-notes.js`; Alex only, private reply from Claude). Stored per Central date at `notes/<date>.json` (`src/store/day-notes.js`). Every speech reads all notes and ClickUp comments from people off the roster from local midnight of the previous working day up to the moment the button is pressed, so Monday's reaches back to Friday; the tab says when notes were added after the speech shown. The "Across the business" beat draws on the notes first and is left out when there is nothing from other teams. Reading Slack channels directly (`src/collectors/xf.js`) is built but off (`system.slack.xf.enabled: false`), since it needs the bot in every channel. Stored at `speech/latest.json`, with a copy per day under `speech/history/`. **Ready each morning:** after the official 8 AM run, `run-pipeline-background` calls `morningSpeech` (`src/agents/daily-speech.js`), so the speech is waiting when the tab opens, marked "written automatically". It skips a readout that already has a speech (a retry, or Alex was first), never fails the readout, and is turned off with `system.dailySpeech.writeAfterReadout: false`. Press the button after adding notes to fold them in. |
| **Ideation** | Every sprint ticket except complete: successful, unsuccessful or too early to call, the root cause of why with the evidence it rests on, and three other ways to approach it. On a button press it reads each ticket's description and comment thread from ClickUp (read only), the last week of stand-ups, the Intelligems tests and the rocks, and makes one Claude call (`skills/ideation/SKILL.md`). The answer is stored and shown until the next run. |

The menu (☰) holds the rest:

| Where | What it is for |
|---|---|
| **Today's moves** (top of What needs you) | Two tabs, each with a count badge, and Slack folded in (read live with `SLACK_USER_TOKEN`, `netlify/functions/slack-todos.mjs`, `src/collectors/slack-todos.js`), only what Alex chose to come back to, never @mentions or missed conversations: his open Slack reminders, the open rows of the Slack Lists named in `system.slack.todoLists` (Alex's ECOM list; `slackLists.items.list`, `lists:read`; first text cell is the title, the Due and Check-In columns by name, a ticked row means done) and his saved messages open **My work** as **From Slack**, each tagged `slack:reminder`, `slack:list` or `slack:saved`. Slack's To-dos tab is not read: Slack refuses app tokens. **Dismiss today** hides any row here until tomorrow and changes nothing in Slack; **Complete in Slack** completes a reminder (`reminders:write`) or ticks a list row done (`lists:write`), so it leaves the open list; **Remove here** hides a saved message for good (only a hash is kept, 30 days). An ECOM list row also has **Nudge** (a draft to its assignee to copy, or to land in Alex's own Slack DM at a set time), **Due date**, **Check-in** and **Assignee** (a roster person), each written to that one cell in Slack (`src/send/slack-list-edit.js`; the row is found again by its hashed key, and each write is recorded under `slack/list-writes/` with no Slack id). Needs the user scopes `reminders:read`, `reminders:write`, `stars:read` and `lists:read`; a missing one empties only its list, with a note. No Slack id is stored. **Unblock others** (the default while anyone is waiting) lists the people waiting on Alex: a reply owed in ClickUp, or a ticket waiting on Alex's review; one row each saying who is waiting, opening to the full card. These leave Your queue so nothing shows twice. Alex's tickets in QA, VQA or review are someone's work waiting on Alex, so they sit under Unblock others as **Your QA** ("Akansha is waiting on your QA"), with Delegate asking someone to do the check. **My work** (was My rock work) starts with Alex's other open tickets: **In flight** (past To Do, not in review, soonest due first), then **To do**, each with **Delegate**, a drafted ask in Alex's voice for a teammate to take it on or help, to copy or schedule in Slack as Alex. Then the rock moves: | Up to 3 things a day that move a rock, picked before the queue (`src/focus/moves.js`, `netlify/functions/focus.mjs`). Suggested from the decision each off-course or drifting rock is waiting on, this week's Quarter plan items, and your own open tickets on a rock; each says why now and what it moves: the rock and its course, this month's milestone, the tactic and its KPI, and the rock's definition of done, all copied from the rocks and ClickUp. Or add your own on a rock. **Start now** adds it and starts it (or **Later today** just adds it); a started move shows how long it has run, the first step, one click to the ClickUp ticket, the rock or the Quarter plan, a note to copy (to the rock owner, or your stand-up line; nothing is sent) and a 25-minute focus timer kept in the browser. The queue below leaves out the rock decisions already offered here. Done ticks it off with the time; the week strip counts rock moves per day and per rock, with the tickets on rocks you shipped. Stored as `focus/<day>.json`; My stand-up reads yesterday's done moves and today's picks. |
| **Test exclusions** (Live tests, Room to test) | Alex, 2026-12-08: "[Broad-PDP] [Exclude-KDE-PDP] Retest Auto Apply Discount". A negative Intelligems page rule ("URL does not contain kids-enrichment-vitamin") is read as a page the test stays off (`excludes` from `testPages`), not one it runs on. Without such a rule, an `[Exclude-<code>]` tag in the name fills it in from the page code table; such a tag never counts as a page to run on. A test does not clash with a test on a page it excludes, a launch-ready ticket aimed only at that page does not overlap it, and Room to test counts that page as free. Live tests shows "except …" under the test's pages. |
| **Room to test** (Metrics) | Alex, 2026-12-08: moved off Live tests to its own tab (`renderRoomToTest`, logic in `public/test-room.js`). By page type: where traffic lands against where tests are live; then **Pages worth a test, carrying none** (enough checkouts to read a test inside the gate window) and **Big traffic, too few orders: engagement and lead capture tests** (over 10,000 sessions, no test, too few checkouts to read on orders: judge them on add to cart, click-through or sign-ups). The tab's badge counts both lists (`testRoomCount`), and the Metrics tab's badge adds it to Start here's metrics items. Page codes stay on Live tests. |
| **Meetings** (top tab) | Alex, 2026-12-08: prep for the next two working days of meetings, from his Google Calendar, read only (`src/collectors/calendar.js`, scope `calendar.events.readonly`, through the app's Google service account; `MEETINGS_CALENDAR_ID` set in Netlify, the calendar shared with the service account as "See all event details"). Leaves out cancelled, all-day, declined, focus and out-of-office events, and blocks with only Alex (counted). Each meeting: time, title, organizer, who is in it (teammates link to their 1:1 page), linked docs, the invite's agenda with dial-in text, addresses and numbers removed. Prep lines (`public/meetings.js`): no agenda on one he set up (copy an agenda outline), no agenda from the organizer on a one-off (copy the ask), not replied or maybe, people from outside the company, who declined (half or more: move or cancel), and for a 1:1 the top talking points from the 1:1 page (copy a 1:1 agenda). Nothing is sent: he copies the words. **✓ Prepped** / **Not needed** marks are kept in `meetings/prep.json` (id, day, mark only; three weeks). The tab badge counts the next two working days' unmarked meetings; red when one is tomorrow. Attendee addresses stay in memory and never reach the page or storage. |
| **Sprint scorecard** (Team) | Alex, 2026-12-08: a retro that writes itself. Each weekly sprint (Monday to Friday) is read from its official readouts (`src/delta/sprint-scorecard.js`): **planned** (on the sprint at the first readout and not already done), **added** after Monday, **done**, **not done**, **left the sprint**, **carried** (still on it at next Monday's readout; unknown until then) and **on a rock** (ECOM ROCK set); parked tickets and the Last Sprint list are left out. Per person too. Kept for eight weeks in `sprints/scorecards.json`: a week is final once next week's first readout exists, and the current week is rebuilt each run. The page shows the retro for the last finished week (lines in `public/scorecard.js`, each against the week before and with what to do; **Copy the retro** for Slack), the people table, the not done / added / left lists, and the trend table; pick any week. |
| **Flag report card** (Cleaning; was Noisy rules in Setup) | Alex, 2026-12-08. For each kind of flag over the last four weeks of readouts (`ruleHealthLookbackDays`, default 28): raised, **Fixed %**, fixed, waiting on someone, put away for good (Never show again), not a problem, hidden for later (Dismiss today or a snooze, never decided), cleared without you, and sat a working week untouched, with totals on top. Each decision is logged as it is made (`flags/decisions.json`, 90 days, `src/store/flag-decisions.js`, written by `FlagLedger.setTriage`, so the dashboard and Slack both count), which catches what the 8 AM readouts miss. Verdicts (`src/delta/rule-health.js`): **Noise** (never acted on, mostly untouched or put away) and **Put off** (never acted on, mostly hidden for later) are suggested for Tidy-ups with one click and counted on the page's badge; **Clears itself**, **Useful** and **Mixed** are shown with what to do. |
| **Navigation** | Six areas by what Alex logs in to do (2026-11-20): **Team** (keep the work moving: What needs you, Sprint, Team stand-ups, 1:1), **Kudos** (This week's wins, Last week's wins, Kudos pages, Starred wins, Overall impact), **Cleaning** (Tidy-ups: missing fields, ROCK values with no rock, fixes that did not take), **Planning** (Backlog, Workshop, Rocks, Rock map, Quarter, Ideation), **Metrics** (Tests & metrics: every AB test and store-number flag from the readout, with links to the Reporting Hub and AB Testing) and **Post/Speak** (the three daily posts: 1. My stand-up, 2. Team update, 3. Daily summary: the top wins with kudos, what is in progress, asks of other teams from the ECOM list and ClickUp comments, and metrics worth a look, as text to edit and copy; 4. Speak: Daily wins, In progress and XF asks as **talking points**, one line per point, top five per section with the rest folded, Called out and Complete in place; **Full detail** switches back to the cards with every tag and quick action, remembered per browser). **Starred wins** (Kudos): on any win in 4. Speak, A+ / A / A- stars it (pressing the same grade again unstars); starring does not take it off the wins list, only Called out does. Each starred win is kept for good as a copy (title, link, ROCK, why, kudos, completion date) at `kudos/starred.json` (`src/store/starred-wins.js`, `/starred-wins`), and the page groups them by week or month of completion, newest first, A+ first within each (`public/starred.js`). **Kudos photos and saved versions** (2026-11-21): on This week's and Last week's wins every win has 📷 Add photo; the photo is shrunk in the browser (longest side 1400px, JPEG), stored at `kudos/photos/<id>.json` and put on that win for that week (`kudos/week-photos/<week>.json`), and on the kudos page it replaces the ClickUp ticket's image. **Save version** asks for a name and keeps the page (its wins, and a copy of every image, ClickUp ones included) at `kudos/versions/<id>.json`; **Kudos › Kudos pages** lists them by week with Open, Download (`ecom-kudos-<week>-<name>.html`), Rename and Remove (`src/store/kudos-repo.js`, `/kudos`). **Rocks** is its own area since 2026-12-08 (Alex: "all rocks should move to a top-level rocks tab with badging in top level nav ... move it out of start here"): **Rock moves** (today's picks, suggestions, + Add your own and the week strip, moved off the bottom of Start here's Your own work), **Quarter**, **Rocks** and **Rock map**; Planning keeps Backlog, Landing pages, Workshop and Ideation. The Rocks tab's badge adds up its pages: rocks off course (red) and rock moves to make (picked and not done, or up to 3 suggested when none is picked). Your queue's "N rock decisions" link goes to Rock moves. **Rocks at risk** (Rocks, 2026-12-08, Alex: "yes do all 3"): the rock alerts (`leadership.rock_at_risk`, `rock_off_course`, `over_capacity`, `crosslayer.rock_work_stalled`) ranked, with the same rows and actions as Your queue, then **Rock & tactic setup** folded (the low-priority setup rules); both left What needs you, whose Rocks at risk and Rock setup tabs are gone (`rockPageKind` in `public/flag-groups.js`). Its badge counts the rock alerts, red when a rock is off course; Start here's "rocks off course" opens it. The Resources menu's Ecom Rocks link went too: it is Rocks › Rock map. |
| **What needs you** (Team) | The landing page. Pages are in the top bar; the ☰ menu (pinned open on wide screens) lists the open page's sections and Setup (on What needs you: Today's moves and Your queue, each with a one-line what-it-is and a live count), where **Send a test readout** now lives. Resources is grouped: Reporting (Ecom Reporting Hub), Planning (Ecom Roadmap, and **Ecom Rocks**, a page in this app: one board on one screen, a column per active rock: the rock's circle with its owner, ringed by its course, and its tactics hanging below with their owners and open-ticket count (status shown when it is not on track). Click a tactic for its tickets, placed the way the rock check places them; click a rock to fold its tactics, or Fold all) and Testing (AB Testing, the roadmap's tests view: tests ready for a call live there, not here). Each person's rock vs business-as-usual split is raised as a flag when someone has no rock work; there is no separate table. Your queue: every flag in one place, tidy-ups included, with filters: the pile (Open, Waiting, Handled), the kind (P1, P2, Decisions, Tidy-ups, each with a count), person, area and search. Unfiltered, it is ranked with the top 3 in full and the rest one line each; any filter turns it into a flat list to work down. × hides for today and Handled brings anything back (Undo for 8 seconds too). **Noisy rules** and the plain-text Slack readout are on the Setup page. Within a priority, alerts of the same kind sit together, and a run of two or more carries a thin vertical label ("No due date", "Overdue", "Carried over"). A test's updates (metrics that moved, probabilities crossed, verdict, ready for a call) fold into one line per test, e.g. "[TDK-BTS] vs Preorder LP" · 6 updates: 3 metrics moved (…) · crossed 95% ×3, with AB Testing ↗, Open and Done all. Routine sprint checks at P2 (overdue, not started, carried over, nobody assigned, stuck) fold into one line per person (`public/flag-groups.js`, shared with the Slack readout), with one drafted nudge for all of that person's tickets, Done all, and Hide all for today. P1s, tests and replies owed stay on their own. At the bottom, the **Rule check** (`src/delta/rule-health.js`): for each rule over the last two weeks of readouts, how many flags it raised and how many were acted on, cleared on their own, or sat ignored. A rule you never act on whose flags sit untouched is suggested for Hygiene, and one click moves it there (or back) from the next run; P1 rules cannot be moved. Nothing else sits on the page (store numbers, month to date and the conversion funnel are not shown here: they live in the Ecom Reporting Hub, linked under Resources in the top bar): Done, Snooze, Waiting on, Not a problem, Draft a nudge, and quick fixes on rock flags. A ticket with nobody assigned has a picker on its card (and one for all of them on the grouped line): Assign in ClickUp adds that person as an assignee (`netlify/functions/ticket-assignee.mjs`: only adding an assignee, only roster people, only on tickets the latest readout shows with nobody assigned, each write recorded in `clickup/writes/`) and marks the card Done. A card about tickets with no ROCK (one ticket, or a person with none) lists each such ticket with a rock picker: **Set ROCK** writes the ClickUp ROCK field (`netlify/functions/ticket-rock.mjs`, `src/send/clickup-rock.js`: only that field, only to an active rock with a ClickUp option, only on tickets in the latest readout, each write recorded in `clickup/writes/`) and marks the card Done once none is left. Every queue and Next steps row about someone else's work has a **Nudge** quick action next to Done: it opens the card with the drafted nudge ready to copy or schedule. **Nudge drafts** are written the way Alex writes them: topic emojis from the ticket and its rock (:test_tube:, :package:…), @ the person, the ask, what Alex can see (status and days in it, the due date, the last comment and who left it), why (keep it moving, same page), room to adjust, and thanks; every fact from ClickUp. **Set due date:** a card about a ticket's due date (none, overdue, due and not started) has a date picker (Friday by default) and Set in ClickUp; any ticket card has Set due date… under Take action (`netlify/functions/ticket-due.mjs`, `src/send/clickup-due.js`: only the due date, only on an open ticket in the latest readout, today to a year out, each write recorded in `clickup/writes/`); a due-date card is then marked Done. **Schedule a nudge:** under any drafted nudge (one ticket, or one person's sprint items), Schedule in Slack puts the draft in Alex's own DM with himself at the time picked, 9 AM the next working day by default, headed "Nudge for <name>, to send yourself", for Alex to send on (`netlify/functions/slack-schedule.mjs`, `src/send/slack-schedule.js`; Alex, 2026-11-20: "i want these to instead send to me"). Nothing goes to the teammate and the @name stays plain text. Only for someone on the roster, with "_Drafted with Claude_" added at the end; the card then waits on them, and the toast offers Cancel. Slack does not list API-scheduled messages in its own Scheduled view. The queue's **Waiting** pile lists everything scheduled in Slack right now (read from Slack each time, with Cancel). A bot token (`xoxb-`) in `SLACK_USER_TOKEN` is refused, since it would send from the bot instead of from Alex. Nothing is stored but the name, time and text (`slack/scheduled/`). Needs `SLACK_USER_TOKEN` to carry the user scopes `users:read`, `im:write` and `chat:write` as well as `search:read`. The app sends nothing to a teammate. |
| **Stuck tickets** (What needs you, a kind tab; was No movement) | Alex, 2026-12-08. One card per ticket, whether `clickup.stale_in_status` (past its status's day limit), `clickup.stalled` (nothing touched it) or both caught it (`public/stuck.js`). Each card leads with big numbers: days in its current status (red when past the limit, ≥ when only a bound), days in sprint and days untouched; then the ticket, who has it and why it is here. Days in sprint count from when the ticket was added to Current Sprint and went into To Do (Alex, 2026-12-08): the status ledger's `firstObserved`, kept across status changes (`sprintAge` in `src/store/status-ledger.js`); a ticket already there when the ledger began shows ≥ (the ledger's `startedAt`). Ranked worst first: days in status, then untouched, then days in sprint. Its buttons act on both flags. The tab counts tickets, not flags. Whichever kind tab is open is named in the Your queue heading (Your queue › Stuck tickets), with its one-line hint and count under it. **All counts are working days** (Mon–Fri in Alex's zone; Alex, 2026-12-08: "lets make it working days"): days in status, in sprint and untouched, and so the status limits (`clickup.staleness`) and `stalledAfterDays` are working days too (`workingDayCounter` in `src/lib/time.js`). |
| **Other, broken out** (What needs you, kind tabs) | Alex, 2026-12-08. What was one Other tab is four, by what it is about (`otherKindOf` in `public/flag-groups.js`): **Rocks at risk** (rock at risk, off course, over capacity, rock work stalled), **Tests** (every Intelligems alert that is a result: ready for a call, verdict changed, out of band...), **Left the sprint** (tickets that left Current Sprint), **Data problems** (a source that could not be read or is not set up). A rule in none of them stays under Other, so nothing is dropped; like every kind tab, an empty one is hidden. |
| **Set ROCK on the row** (Tidy-ups, Your queue) | Alex, 2026-12-08. A "has no ROCK set in ClickUp" card carries a ROCK dropdown and **Set ROCK** on its compact row, so it is set without opening the card (`inlineRockFix` in `public/app.js`, through the audited `/ticket-rock`). A card about several tickets opens to the full picker; when no live rock has a ClickUp ROCK option the row says so. Once set, the card is marked done. |
| **Slack to-dos: open and read** (Start here, Speak) | Alex, 2026-12-08. Each ECOM Slack List row has **Open in Slack ↗**, the row's own link as Slack's Copy link gives it (`https://<workspace>.slack.com/lists/<team>/<list>?record_id=<row>`, from `auth.test`'s `url` and `team_id`; none when those are missing, rather than a guessed address; `listRowUrl` in `src/collectors/slack-todos.js`). A row's full text shows, no longer clipped to two lines, and the links in it are clickable: a bare address shows its host and path, a labelled one ("read for your testing") is linked on its label (`linksOf`). On Speak the ECOM row's text links to the row. |
| **Slack to-dos: by when, whose, and one-click dates** (Start here › From Slack) | Alex, 2026-12-08. Grouped by what needs doing when (`public/slack-todo-groups.js`), each item once, in its most urgent group: **Overdue** (a reminder whose time has passed counts), **Check in today** (an ECOM row whose check-in date has come: its Nudge is bold), **Due today**, **This week**, **Later**, **No due date**, **Saved messages**; oldest date first in each. **All / Yours / With others** splits on who holds a list row (nobody on it counts as yours), shown when anything is with someone else. Overdue, due-today and undated list rows carry **→ Tomorrow** (next working day) and **→ Mon** (the coming Monday), each one click to set the due date in Slack through the existing edit. List rows open two days or more say "added N days ago". |
| **ClickUp reminders** (Start here › To-dos) | Alex, 2026-12-08: the to-do list moves from the ECOM Slack List to the ClickUp space **Alex Turney Reminders** (`clickup.reminders` in `config/clickup.json`). **No assignees, ever**, so nobody is notified: who a reminder is about is the title's initials (`BT: Next Steps 90 Day` = Blake Tucker, matched to `config/people.json`; no initials = yours; initials nobody or two people have are shown as such, never guessed; `src/collectors/clickup-reminders.js`). Read live with the other to-dos and drawn the same way (groups, Yours / With others), labelled `clickup`, with **Open in ClickUp ↗** and its Slack / ClickUp Ref Links. Dated by the **Ecom Check-in Date** field first (Alex, 2026-12-08: "it should be checking the check-in custom field"), the due date only when there is no check-in: a reached check-in lands in Check in today, a future one in This week or Later, and No date means neither is set. Quick actions write to ClickUp: **→ Tomorrow / → Mon** move the check-in, **Check-in**, **Due date**, **With** (rewrites the initials, never the assignees field), **Complete**, and **Nudge** (to whoever the initials name; none for your own). **+ New reminder** adds one (what, about whom, due, check-in). While rows remain on the ECOM Slack List, **Move to ClickUp** (two clicks) copies each (initials, due and check-in as they were, a description saying it was moved, the Slack Ref Link back to the row) and then ticks it done in Slack, a batch at a time; each copy is recorded (`clickup/reminders-migration.json`) so a re-run never copies twice (`src/send/reminders-migrate.js`). Slack reminders and saved messages stay as they were. |
| **Tests** | Not in this dashboard: Resources › AB Testing opens the Ecom Roadmap's tests view, and every test link here goes there. An old `#tests` link lands on What needs you. Test flags still come in with the readout (and the Slack readout still carries test results). |
| **Setup** | The LTV multipliers and the decisions still open. |

The system only ever communicates with Alex. Nudges are drafts to copy; nothing is sent
to the team, and the team roster holds no contact details.

---

## Things that are true and worth knowing

- **The baseline never floats.** It is always the previous *working* day's 8 AM snapshot.
  Monday's baseline is Friday's. A refresh at 2 PM uses the same baseline the 8 AM run
  used, which is what makes a mid-day dashboard view a preview of tomorrow's readout.
- **A partial readout beats no readout.** Collectors fail independently. If Intelligems is
  down, the ClickUp readout still goes out with an explicit line naming the missing section
  and why.
- **A failed collector never overwrites a good snapshot.** An empty snapshot is refused, so
  yesterday's baseline survives an outage.
- **Running twice is safe.** The Slack post is keyed on the run date and checked before
  sending, so Netlify's free background-function retry cannot double post.
- **The daily alert can be tested by hand, without touching tomorrow.** *Send a test
  readout* in the hamburger menu posts through the same sender the 8 AM run uses, so it
  proves the parts a dry run cannot reach: channel membership, a scope lost to a
  reinstall, blocks Slack will accept. It runs as mode `test`, which matters twice — only
  an `official` snapshot enters the baseline index, and only an `official` report claims
  the per-date Slack key. A test send therefore cannot leave tomorrow comparing against
  this afternoon, and cannot suppress the real readout. It arms on the first click and
  posts on the second, because it goes to a channel other people read.
- **Time in status is measured, and says when it is only a bound.** ClickUp's
  `time_in_status` endpoint returns an empty history on this plan (verified live), so the
  clock is kept from this system's own daily snapshots and the ledger is rebuilt from
  them if it is ever lost. A ticket already in flight when tracking started shows
  **≥ N days**, floored at its last activity — a true lower bound, since any activity
  including a status change moves that date. Once a transition is witnessed between two
  snapshots the number is exact and the ≥ goes away. Limits are per status, not per
  bucket: a week in progress is work, a week in QA is a queue. Not Started has no limit,
  because a backlog is supposed to sit.
- **Nothing is compared against a value that was not returned.** A missing confidence
  interval skips its band check and says so. A null profit metric renders as "not
  configured", never as zero. Unknown days or orders is unknown, not zero.
- **Dropdowns are matched by option id, not label.** Renaming an option in ClickUp does not
  produce a phantom "priority changed" line, and a rock stores only the option id, so a
  rename never breaks the link. The one thing a rename does affect is the *name shown*,
  which comes from a cached field map — cached for an hour, and always re-fetched for the
  8 AM official run, so the readout never announces a project by a title nobody uses. A
  rock that has no Big Swing set is joined to ClickUp by title match instead, which
  a rename *would* break silently; that is reported as hygiene before it breaks, not
  after.
- **Tokens never reach a log line.** Redaction happens inside the logger, by header name
  and by scrubbing registered secret values out of every string — including error messages,
  which is where a token usually escapes. There is a test for it.
- **The dashboard is not public.** It shows sprint and test data, so it sits behind a shared
  password and a signed, HttpOnly session cookie. Netlify Identity is a drop-in alternative;
  `isAuthorized` in `src/lib/dashboard-auth.js` is the only place that would change.
- **Tests link both ways.** Each test card links out to Intelligems, and the Tests view
  answers deep links: `#tests/<experienceId>` opens with that test expanded and scrolled
  to. A rock's experiment link uses it, so following a big swing lands on the readout for
  the test meant to prove it rather than on a list of nine cards. The console path comes
  from the Intelligems app's own link builder — `/experiment/<id>`, or
  `/personalization/<id>` — and never carries its `?action=edit`, because these are links
  to look at a test, not to change one.
- **Every Slack message identifies itself as Claude.** Not configurable.
- **This system never writes to any platform.** It reads ClickUp and Intelligems and posts
  to Slack. Dropdown drift and field gaps are *flagged*, never auto-corrected. The only
  thing it writes is a pull request against its own repo, and only with Alex's approval.
# app-alex-os
