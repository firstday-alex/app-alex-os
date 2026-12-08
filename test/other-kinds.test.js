// Your queue's Other tab, broken out by what each flag is about. What matters: each known
// rule lands in its tab, every other test alert is a test, and an unknown rule is never
// dropped but stays in Other.

import { test } from "node:test";
import assert from "node:assert/strict";
import { otherKindOf } from "../public/flag-groups.js";

test("rocks, tests, left the sprint and data problems each get their tab", () => {
  const k = (rule) => otherKindOf({ rule });
  assert.equal(k("leadership.rock_at_risk"), "o-rocks");
  assert.equal(k("leadership.rock_off_course"), "o-rocks");
  assert.equal(k("crosslayer.rock_work_stalled"), "o-rocks");
  assert.equal(k("clickup.task_disappeared"), "o-left");
  assert.equal(k("intelligems.ready_for_call"), "o-tests");
  assert.equal(k("intelligems.verdict_changed"), "o-tests");
  assert.equal(k("intelligems.test_fetch_failed"), "o-data");
  assert.equal(k("shopify.metric_unavailable"), "o-data");
  assert.equal(k("something.new"), "other");
});
