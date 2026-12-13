import assert from "node:assert/strict";
import { test } from "node:test";

import { jobs, pool } from "./pool.ts";

test("the pool runs at most `limit` at once and keeps the results in order", async () => {
  let running = 0;
  let peak = 0;
  const results = await pool([1, 2, 3, 4, 5], 2, async (n) => {
    peak = Math.max(peak, ++running);
    await new Promise((r) => setTimeout(r, 5));
    running--;
    if (n === 3) throw new Error("three");
    return n * 10;
  });
  assert.equal(peak, 2);
  assert.deepEqual(results.map((r) => (r.ok ? r.value : "failed")), [10, 20, "failed", 40, 50]);
});

test("VM_JOBS sets the count, otherwise there is at least one", () => {
  assert.equal(jobs("3"), 3);
  assert.ok(jobs("") >= 1);
  assert.ok(jobs("zero") >= 1);
});
