// The top nav (Alex, 2026-12-08: "all rocks should move to a top-level rocks tab with badging
// in top level nav ... move it out of start here"). Read from the page's own files: every area
// in NAV_GROUPS has its top tab, every page has its view, and the rock pages live under Rocks.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const app = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
const groupsSrc = app.slice(app.indexOf("const NAV_GROUPS = ["), app.indexOf("];", app.indexOf("const NAV_GROUPS = [")) + 2);
const groups = [...groupsSrc.matchAll(/\{ id: "([a-z]+)", pages: (\[.*?\]) \}/g)].map((m) => ({ id: m[1], pages: [...m[2].matchAll(/\["([a-z0-9]+)", "([^"]+)"\]/g)].map((p) => p[1]) }));

test("every area has a top tab and every page a view", () => {
  assert.ok(groups.length >= 7);
  for (const g of groups) {
    assert.match(html, new RegExp(`data-group="${g.id}"`), `top tab for ${g.id}`);
    for (const v of g.pages) assert.match(html, new RegExp(`id="view-${v}"`), `view for ${v}`);
  }
});

test("Rocks is its own area holding every rock page; Start here keeps no rock moves", () => {
  const rocks = groups.find((g) => g.id === "rocks");
  assert.deepEqual(rocks.pages, ["rockmoves", "rockrisk", "plan", "rocks", "ecomrocks"]);
  const others = groups.filter((g) => g.id !== "rocks").flatMap((g) => g.pages);
  for (const v of rocks.pages) assert.ok(!others.includes(v), `${v} only under Rocks`);
  const start = html.slice(html.indexOf('id="view-start"'), html.indexOf("</section>", html.indexOf('id="focus"')));
  assert.ok(!start.includes('id="rockmoves"'));
  assert.match(html, /id="view-rockmoves"[\s\S]*?id="rockmoves"/);
  const own = app.slice(app.indexOf("function renderOwnWork()"), app.indexOf("function rockMovesBadge()"));
  assert.ok(!/moveCard|suggestionRow|mv-add/.test(own), "Your own work draws no rock moves");
});

test("rock alerts and rock setup leave What needs you for Rocks › Rocks at risk", async () => {
  const { rockPageKind } = await import("../public/flag-groups.js");
  assert.equal(rockPageKind({ rule: "leadership.rock_off_course" }), "risk");
  assert.equal(rockPageKind({ rule: "crosslayer.rock_work_stalled" }), "risk");
  assert.equal(rockPageKind({ rule: "leadership.check_in_overdue" }), "setup");
  assert.equal(rockPageKind({ rule: "clickup.stalled" }), null);
  assert.match(app, /Boolean\(rockPageKind\(f\)\)/, "the queue's open pool leaves them out");
  const kinds = app.slice(app.indexOf("const QUEUE_KINDS"), app.indexOf("];", app.indexOf("const QUEUE_KINDS")));
  assert.ok(!/"o-rocks"|"org"/.test(kinds), "no Rocks at risk or Rock setup tab in What needs you");
  assert.ok(groups.find((g) => g.id === "rocks").pages.includes("rockrisk"));
  assert.ok(!/href="#ecomrocks"/.test(html), "the Resources duplicate of Rock map is gone");
});

test("Room to test is its own Metrics tab, badged, and off Live tests", () => {
  assert.deepEqual(groups.find((g) => g.id === "metrics").pages, ["livetests", "roomtotest", "metrics"]);
  const live = app.slice(app.indexOf("function renderLiveTests()"), app.indexOf("function renderLiveTests()") + 4000);
  assert.ok(!live.includes("testRoomHtml("), "Live tests no longer draws it");
  assert.match(app, /roomtotest: \{ n: testRoomCount\(roomResult\(\)\)/);
  assert.match(app, /EXTRA_BADGE_PAGES = \{ metrics: \["roomtotest"\] \}/);
});
