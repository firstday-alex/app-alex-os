# Turnpups MOS

Daily management readout and dashboard: ECOM ROCK/TACTIC priorities, ClickUp sprint and backlog, Intelligems tests, Shopify traffic. Netlify site (static `public/` + functions in `netlify/functions/`), state in Netlify Blobs (`turnpups-mos`). Plain ESM, no build step.

## Workflow: build locally, push in batches

- Work and verify locally. Run the app with `npm run dev` (Netlify CLI) when a change needs seeing in the page.
- Before each commit: `npm run check` and `npm test`. All tests must pass.
- Commit each finished change to `main` locally, plain-English subject. End messages with the `Co-Authored-By` trailer.
- **Do not push by default.** Pushing to `main` deploys to production via Netlify. Let changes stack up locally and push only when Alex says so ("push", "ship it"). At the end of a piece of work, say how many commits are waiting and offer to push.
- When pushing: `timeout 60 git push origin main` (a plain push once hung for minutes).
- Env var changes on Netlify need a redeploy to take effect.

## Layout

- `public/*.js`: front end, vanilla ESM, also imported by node tests. Pure logic lives here (e.g. `test-room.js`, `test-capacity.js`, `backlog-cleanup.js`); `app.js` renders.
- `src/collectors/`: ClickUp, Intelligems, Shopify readers. `src/store/`: Blob-backed stores. `src/delta/`: builds the readout.
- `netlify/functions/*.mjs`: API endpoints; auth via `src/lib/dashboard-auth.js`.
- `config/*.json`: field ids, thresholds, page codes seed.
- `test/*.test.js`: `node:test`. Add a test with every behavior change.
- `README.md` has a row per dashboard section; update it when a section changes.

## Conventions

- Say ECOM ROCK / ECOM TACTIC (code keys are still `bigSwing` / `leadershipPriority`).
- Every flag must be actionable: name the thing, show the numbers, carry the fix. Remove noise.
- Communicate only with Alex; never message team members or store their contact details. One exception Alex asked for (2026-12-11): the 🐛 bug-reaction reply in the #web-issues-and-requests thread (`src/send/bug-reaction.js`), as the bot, saying it is Claude, no @mentions. And (2026-12-16) the 🐛 channel-update reply in #mktg-web threads (`src/send/channel-redirect.js`), same rules.
- Never edit or delete data on business platforms (Shopify, Klaviyo, BigQuery, etc.) beyond what the org rules allow. ClickUp writes go only through the narrow, audited endpoints (e.g. `/backlog-fix`).
- No guessing: unknown codes, products or ids are left out and called out, not invented.
