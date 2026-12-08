import assert from "node:assert/strict";
import test from "node:test";
import { getAlPackageFailure, isSaveFailure } from "../src/alCommandResult";

test("accepts successful and legacy void AL command results", () => {
  assert.equal(getAlPackageFailure({ success: true }), undefined);
  assert.equal(getAlPackageFailure(undefined), undefined);
});

test("returns explicit AL command failures", () => {
  assert.equal(getAlPackageFailure({ success: false, error: "Build failed" }), "Build failed");
  assert.equal(
    getAlPackageFailure({ success: false }),
    "The AL extension reported that the build failed."
  );
});

test("rejects malformed AL command results", () => {
  assert.throws(() => getAlPackageFailure({ error: "missing success" }), /invalid result/);
  assert.throws(() => getAlPackageFailure("success"), /invalid result/);
});

test("recognizes interrupted saves", () => {
  assert.equal(isSaveFailure("Not all files could be saved"), true);
  assert.equal(isSaveFailure("Build failed"), false);
});
