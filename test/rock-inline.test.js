// "has no ROCK set in ClickUp ... Set one from this card" has to carry the control it
// promises on the compact row too (Alex, 2026-12-08: "there is no set rock dropdown").
// app.js renders in the browser only, so this guards the wiring in its source.

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { repoRoot } from "../src/config.js";

const app = fs.readFileSync(path.join(repoRoot, "public", "app.js"), "utf8");

test("the compact row carries the ROCK dropdown and Set ROCK, posting to the audited endpoint", () => {
  const row = app.slice(app.indexOf("function queueRow("), app.indexOf("// Latest comment: show or hide"));
  assert.match(row, /\$\{inlineRockFix\(flag\)\}/);
  const fix = app.slice(app.indexOf("function inlineRockFix("), app.indexOf("document.addEventListener", app.indexOf("function inlineRockFix(")));
  assert.match(fix, /data-rock-fix=/);
  assert.match(fix, /data-rock-pick=/);
  assert.match(fix, /data-rock-set/);
  // When nothing can be picked it says why, rather than drawing an empty control.
  assert.match(fix, /No live rock has a ClickUp ROCK option/);
  assert.match(app, /fetch\(`\$\{FN\}\/ticket-rock`/);
});

test("Tidy-ups opens its own cards from every open button on a row", () => {
  assert.match(app, /queueRow\(f\)\.replaceAll\(`data-q-open=/);
});
