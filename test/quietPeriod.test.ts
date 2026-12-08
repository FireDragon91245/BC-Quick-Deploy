import assert from "node:assert/strict";
import test from "node:test";
import { waitForQuietPeriod } from "../src/quietPeriod";

const defaults = { timeoutMs: 1000, quietPeriodMs: 5, pollIntervalMs: 1, isCancelled: () => false };

test("restarts the quiet period after every activity", async () => {
  // Two idle polls, then a second write, like the XLIFF Sync translation checks.
  const activity = [true, false, false, true];
  let polls = 0;

  const result = await waitForQuietPeriod({ ...defaults, isBusy: () => activity[polls++] ?? false });

  assert.equal(result, "quiet");
  assert.equal(polls, activity.length + 6);
});

test("does not count a blocked event loop as quiet time", async () => {
  let polls = 0;

  const result = await waitForQuietPeriod({
    ...defaults,
    isBusy: () => {
      polls += 1;
      if (polls === 2) {
        const end = Date.now() + 30;
        while (Date.now() < end) {
          // Block the event loop for longer than the quiet period.
        }
      }
      return false;
    }
  });

  assert.equal(result, "quiet");
  assert.equal(polls, 6);
});

test("reports timeout and cancellation", async () => {
  assert.equal(await waitForQuietPeriod({ ...defaults, timeoutMs: 20, isBusy: () => true }), "timeout");
  assert.equal(
    await waitForQuietPeriod({ ...defaults, isBusy: () => false, isCancelled: () => true }),
    "cancelled"
  );
});
