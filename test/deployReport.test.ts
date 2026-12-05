import assert from "node:assert/strict";
import test from "node:test";
import { formatTargetProgress, shouldRestoreVersion, summarizeDeployment } from "../src/deployReport";

test("lists up to four targets with their live state", () => {
  assert.equal(
    formatTargetProgress([
      { name: "Dev", phase: "succeeded" },
      { name: "Test", phase: "deploying", detail: "InProgress" },
      { name: "Prod", phase: "failed", detail: "boom" }
    ]),
    "✓ Dev · ↻ Test (InProgress) · ✗ Prod"
  );
});

test("condenses larger runs to counts", () => {
  assert.equal(
    formatTargetProgress([
      { name: "A", phase: "succeeded" },
      { name: "B", phase: "succeeded" },
      { name: "C", phase: "failed" },
      { name: "D", phase: "deploying" },
      { name: "E", phase: "queued" }
    ]),
    "✓ 2 · ✗ 1 · ↻ 1 · ◦ 1 — running: D"
  );
});

test("restores the version only when no target may have received it", () => {
  assert.equal(shouldRestoreVersion(["failed", "cancelled", "skipped"]), true);
  assert.equal(shouldRestoreVersion(["failed", "succeeded"]), false);
  assert.equal(shouldRestoreVersion(["indeterminate"]), false);
});

test("summarizes mixed results as a warning", () => {
  const summary = summarizeDeployment("Demo", "1.0.0.2", [
    { name: "Dev", phase: "succeeded" },
    { name: "Prod", phase: "failed", detail: "boom" }
  ]);

  assert.equal(summary.severity, "warning");
  assert.equal(summary.message, "Demo 1.0.0.2 deployed to Dev; failed on Prod (boom).");
});

test("summarizes a single failed target as an error", () => {
  const summary = summarizeDeployment("Demo", "1.0.0.2", [
    { name: "Dev", phase: "failed", detail: "boom" }
  ]);

  assert.equal(summary.severity, "error");
  assert.equal(summary.message, "Demo 1.0.0.2 failed: boom.");
});
