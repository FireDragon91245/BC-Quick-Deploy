import assert from "node:assert/strict";
import test from "node:test";
import { waitForStableReadWriteAccess } from "../src/fileReadiness";

test("waits through transient file locks and replacement windows", async () => {
  const failures = ["EBUSY", "ENOENT"];
  let openCount = 0;
  let closeCount = 0;

  const result = await waitForStableReadWriteAccess("translation.xlf", {
    timeoutMs: 100,
    stablePeriodMs: 0,
    pollIntervalMs: 1,
    isCancelled: () => false,
    openFile: async () => {
      const failure = failures[openCount];
      openCount += 1;
      if (failure) {
        throw Object.assign(new Error(failure), { code: failure });
      }
      return {
        close: async () => {
          closeCount += 1;
        }
      };
    }
  });

  assert.equal(result, "ready");
  assert.equal(openCount, 3);
  assert.equal(closeCount, 1);
});

test("requires read/write access to remain stable", async () => {
  let openCount = 0;

  const result = await waitForStableReadWriteAccess("translation.xlf", {
    timeoutMs: 100,
    stablePeriodMs: 10,
    pollIntervalMs: 2,
    isCancelled: () => false,
    openFile: async () => {
      openCount += 1;
      return { close: async () => undefined };
    }
  });

  assert.equal(result, "ready");
  assert.ok(openCount > 1);
});

test("reports cancellation while waiting for file access", async () => {
  const result = await waitForStableReadWriteAccess("translation.xlf", {
    timeoutMs: 100,
    stablePeriodMs: 10,
    pollIntervalMs: 1,
    isCancelled: () => true,
    openFile: async () => {
      throw new Error("The file should not be opened after cancellation.");
    }
  });

  assert.equal(result, "cancelled");
});

test("does not hide non-locking file errors", async () => {
  await assert.rejects(
    waitForStableReadWriteAccess("translation.xlf", {
      timeoutMs: 100,
      stablePeriodMs: 0,
      pollIntervalMs: 1,
      isCancelled: () => false,
      openFile: async () => {
        throw Object.assign(new Error("I/O failure"), { code: "EIO" });
      }
    }),
    /I\/O failure/
  );
});
