import assert from "node:assert/strict";
import test from "node:test";
import { parseDeployFile, toAutomationSchemaSyncMode } from "../src/deployConfig";

test("parses launch-compatible JSONC deployment configurations", () => {
  const configurations = parseDeployFile(`{
    "version": "0.2.0",
    "configurations": [
      {
        "name": "Dev",
        "environmentType": "Sandbox",
        "environmentName": "Dev-2",
        "tenant": "tenant-id",
        "startupCompany": "Test Lager",
        "schemaUpdateMode": "ForceSync",
      },
    ],
  }`);

  assert.equal(configurations.length, 1);
  assert.equal(configurations[0]?.environmentName, "Dev-2");
  assert.equal(toAutomationSchemaSyncMode(configurations[0]?.schemaUpdateMode), "Force Sync");
});

test("rejects on-premises configurations", () => {
  assert.throws(
    () =>
      parseDeployFile(`{
        "configurations": [{
          "environmentType": "OnPrem",
          "environmentName": "BC",
          "tenant": "tenant-id",
          "startupCompany": "CRONUS"
        }]
      }`),
    /supports SaaS only/
  );
});

test("maps safe synchronization to Add and rejects Recreate", () => {
  assert.equal(toAutomationSchemaSyncMode("Synchronize"), "Add");
  assert.equal(toAutomationSchemaSyncMode(undefined), "Add");
  assert.throws(() => toAutomationSchemaSyncMode("Recreate"), /not supported/);
  assert.throws(() => toAutomationSchemaSyncMode("Unknown"), /Unsupported schemaUpdateMode/);
});
