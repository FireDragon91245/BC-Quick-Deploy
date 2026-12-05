import assert from "node:assert/strict";
import test from "node:test";
import { compareVersions, incrementVersion, readAppManifest, updateAppManifest } from "../src/versioning";

test("increments every Business Central version component", () => {
  assert.equal(incrementVersion("1.0.0.119", "build"), "1.0.0.120");
  assert.equal(incrementVersion("1.0.0.119", "patch"), "1.0.1.0");
  assert.equal(incrementVersion("1.0.0.119", "minor"), "1.1.0.0");
  assert.equal(incrementVersion("1.0.0.119", "major"), "2.0.0.0");
});

test("rejects versions that do not contain four numeric parts", () => {
  assert.throws(() => incrementVersion("1.2.3", "build"), /four numeric parts/);
});

test("rejects increments that exceed the safe integer range", () => {
  assert.throws(
    () => incrementVersion(`${Number.MAX_SAFE_INTEGER}.0.0.0`, "major"),
    /safe integer range/
  );
});

test("updates only the version value in app.json", () => {
  const source = '{\r\n    "id": "app-id",\r\n    "name": "Demo",\r\n    "publisher": "CIT",\r\n    "version": "1.0.0.119"\r\n}\r\n';
  const update = updateAppManifest(source, "patch");

  assert.equal(update.newVersion, "1.0.1.0");
  assert.equal(update.manifest.id, "app-id");
  assert.equal(
    update.updatedText,
    '{\r\n    "id": "app-id",\r\n    "name": "Demo",\r\n    "publisher": "CIT",\r\n    "version": "1.0.1.0"\r\n}\r\n'
  );
});

test("reads the app manifest including its ID", () => {
  assert.deepEqual(
    readAppManifest('{ "id": "app-id", "name": "Demo", "publisher": "CIT", "version": "1.0.0.1" }'),
    { id: "app-id", name: "Demo", publisher: "CIT", version: "1.0.0.1" }
  );
  assert.throws(() => readAppManifest('{ "name": "Demo", "publisher": "CIT", "version": "1.0.0.1" }'), /"id"/);
});

test("compares versions numerically", () => {
  assert.equal(compareVersions("1.0.0.10", "1.0.0.9"), 1);
  assert.equal(compareVersions("1.0.0.9", "1.0.1.0"), -1);
  assert.equal(compareVersions("2.0.0.0", "2.0.0.0"), 0);
  assert.equal(compareVersions("2.0", "2.0.0.0"), 0);
  assert.throws(() => compareVersions("1.x", "1.0"), /not a valid version/);
});
