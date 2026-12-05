import assert from "node:assert/strict";
import test from "node:test";
import { parseDeployFile, toAutomationSchemaSyncMode } from "../src/deployConfig";

const validConfiguration = {
  name: "Referenz",
  environmentType: "Sandbox",
  environmentName: "Referenz",
  tenant: "tenant-id",
  clientID: "client-id",
  schemaUpdateMode: "ForceSync"
};

function deployFile(configuration: Record<string, unknown>): string {
  return JSON.stringify({ configurations: [configuration] });
}

test("parses JSONC deployment configurations", () => {
  const configurations = parseDeployFile(`{
    // comment
    "configurations": [
      {
        "name": "Referenz",
        "environmentType": "Sandbox",
        "environmentName": "Referenz",
        "tenant": "tenant-id",
        "clientID": "client-id",
        "schemaUpdateMode": "ForceSync",
      },
    ],
  }`);

  assert.deepEqual(configurations, [validConfiguration]);
  assert.equal(toAutomationSchemaSyncMode(configurations[0]!.schemaUpdateMode), "Force Sync");
});

test("requires all six properties", () => {
  for (const property of Object.keys(validConfiguration)) {
    const configuration: Record<string, unknown> = { ...validConfiguration };
    delete configuration[property];
    assert.throws(
      () => parseDeployFile(deployFile(configuration)),
      new RegExp(`requires a non-empty "${property}"`)
    );
  }
});

test("rejects unsupported properties", () => {
  assert.throws(
    () => parseDeployFile(deployFile({ ...validConfiguration, startupCompany: "CRONUS" })),
    /unsupported properties: "startupCompany"/
  );
});

test("rejects on-premises configurations", () => {
  assert.throws(
    () => parseDeployFile(deployFile({ ...validConfiguration, environmentType: "OnPrem" })),
    /supports SaaS only/
  );
});

test("maps Synchronize to Add and rejects Recreate", () => {
  assert.equal(toAutomationSchemaSyncMode("Synchronize"), "Add");
  assert.throws(
    () => parseDeployFile(deployFile({ ...validConfiguration, schemaUpdateMode: "Recreate" })),
    /not supported/
  );
  assert.throws(
    () => parseDeployFile(deployFile({ ...validConfiguration, schemaUpdateMode: "Unknown" })),
    /unsupported schemaUpdateMode/
  );
});
