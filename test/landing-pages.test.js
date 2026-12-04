// Landing pages tab (Alex, 2026-12-03): open tickets with Task Category = Landing Page,
// sprint first then backlog, plus tickets that read like an LP but are not marked one.

import { test } from "node:test";
import assert from "node:assert/strict";
import { landingPages, looksLikeLandingPage } from "../public/landing-pages.js";
import { usersOn } from "../src/collectors/clickup.js";

const lp = { optionId: "lp", label: "Landing Page" };
const t = (id, where, extra = {}) => ({ id, name: `T${id}`, where, bucket: "notStarted", taskCategory: lp, ...extra });

test("splits sprint and backlog, urgent first, counts outside requests and requestors, once each", () => {
  const out = landingPages([
    t("a", "backlog", { priority: "normal", requestor: [{ username: "Kyle" }] }),
    t("b", "backlog", { priority: "urgent", tags: ["outside-request"], requestor: [{ username: "Kyle" }] }),
    t("c", "sprint", { priority: "high" }),
    t("d", "backlog", { bucket: "done" }),
    t("e", "backlog", { taskCategory: { label: "Design" }, name: "[LP] Teens" }),
    t("c", "backlog", { priority: "high" }),
  ]);
  assert.deepEqual(out.sprint.map((x) => x.id), ["c"]);
  assert.deepEqual(out.backlog.map((x) => x.id), ["b", "a"]);
  assert.equal(out.outside, 1);
  assert.deepEqual(out.byRequestor, [{ name: "Kyle", count: 2 }, { name: "No requestor", count: 1 }]);
  assert.deepEqual(out.suggest.map((x) => x.id), ["e"]);
});

test("what reads like a landing page", () => {
  for (const n of ["[LP] Men's Multi", "[NEW LPs] Partnership Pages", "New coupon code + LP update", "kde landers", "School landing page", "/pages/all-in-1-bundle"]) assert.equal(looksLikeLandingPage(n), true, n);
  for (const n of ["Help with promo code", "Alpine fix", "Clip art"]) assert.equal(looksLikeLandingPage(n), false, n);
});

test("the Requestor people field is read as names", () => {
  const task = { custom_fields: [{ id: "R", value: [{ id: 7, username: "Kyle T" }] }] };
  assert.deepEqual(usersOn(task, "R"), [{ id: "7", username: "Kyle T" }]);
  assert.deepEqual(usersOn({ custom_fields: [{ id: "R", value: null }] }, "R"), []);
});

test("tests that mention an LP are not suggested", () => {
  const out = landingPages([{ id: "x", where: "backlog", bucket: "notStarted", name: "[TEST LAUNCH] /pages/all-in-1-bundle", taskCategory: { label: "AB Test Launch" } }]);
  assert.equal(out.suggest.length, 0);
});

test("TACTIC = Landing Page Intake under another category is suggested", () => {
  const out = landingPages([{ id: "y", where: "backlog", bucket: "notStarted", name: "Partner page for Acme", taskCategory: { label: "Design" }, leadershipPriority: { label: "Landing Page Intake" } }]);
  assert.deepEqual(out.suggest.map((x) => x.id), ["y"]);
});
