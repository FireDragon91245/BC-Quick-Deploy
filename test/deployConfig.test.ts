import assert from "node:assert/strict";
import test from "node:test";
import { parseDeployFile, parseDeployTargets, toAutomationSchemaSyncMode } from "../src/deployConfig";

const validConfiguration = {
  name: "Referenz",
  environmentType: "Sandbox",
  environmentName: "Referenz",
  tenant: "45ed66af-87e0-4fef-93b4-7cb90da02d19",
  clientID: "3b77b565-6489-42a7-ba4f-6e31d062aefc",
  schemaUpdateMode: "ForceSync"
};

function deployFile(configuration: Record<string, unknown>): string {
  return JSON.stringify({ configurations: [configuration] }, undefined, 2);
}

function issuesOf(configuration: Record<string, unknown>): Array<{ message: string; text: string }> {
  const text = deployFile(configuration);
  const target = parseDeployTargets(text).targets[0];
  return (target?.issues ?? []).map((issue) => ({
    message: issue.message,
    text: text.slice(issue.offset, issue.offset + issue.length)
  }));
}

test("parses JSONC deployment configurations", () => {
  const configurations = parseDeployFile(`{
    // comment
    "configurations": [
      {
        "name": "Referenz",
        "environmentType": "Sandbox",
        "environmentName": "Referenz",
        "tenant": "45ed66af-87e0-4fef-93b4-7cb90da02d19",
        "clientID": "3b77b565-6489-42a7-ba4f-6e31d062aefc",
        "schemaUpdateMode": "ForceSync",
      },
    ],
  }`);

  assert.deepEqual(configurations, [validConfiguration]);
  assert.equal(toAutomationSchemaSyncMode(configurations[0]!.schemaUpdateMode), "Force Sync");
  assert.equal(toAutomationSchemaSyncMode("Synchronize"), "Add");
});

test("reports all missing properties in one issue at the target", () => {
  const configuration: Record<string, unknown> = { ...validConfiguration };
  delete configuration.tenant;
  delete configuration.clientID;

  assert.deepEqual(issuesOf(configuration), [
    { message: 'Missing required properties: "tenant", "clientID".', text: "{" }
  ]);
});

test("suggests the exact casing for a misspelled property and marks the key", () => {
  const { clientID, ...configuration } = validConfiguration;

  assert.deepEqual(issuesOf({ ...configuration, clientId: clientID }), [
    { message: 'Missing required property "clientID".', text: "{" },
    {
      message: 'Unknown property "clientId". Did you mean "clientID"? Property names are case-sensitive.',
      text: '"clientId"'
    }
  ]);
});

test("lists the allowed properties for an unknown property", () => {
  const [issue] = issuesOf({ ...validConfiguration, startupCompany: "CRONUS" });

  assert.match(issue?.message ?? "", /Unknown property "startupCompany"\. Allowed: "name", .*"schemaUpdateMode"\./);
  assert.equal(issue?.text, '"startupCompany"');
});

test("marks invalid values", () => {
  assert.deepEqual(issuesOf({ ...validConfiguration, environmentType: "sandbox" }), [
    {
      message: 'Invalid environmentType "sandbox". Did you mean "Sandbox"? Values are case-sensitive.',
      text: '"sandbox"'
    }
  ]);
  assert.match(issuesOf({ ...validConfiguration, environmentType: "OnPrem" })[0]?.message ?? "", /SaaS only/);
  assert.match(
    issuesOf({ ...validConfiguration, schemaUpdateMode: "Recreate" })[0]?.message ?? "",
    /not supported by the Business Central SaaS Automation API/
  );
  assert.match(
    issuesOf({ ...validConfiguration, schemaUpdateMode: "Unknown" })[0]?.message ?? "",
    /Invalid schemaUpdateMode "Unknown"\. Use "Synchronize" or "ForceSync"\./
  );
  assert.match(issuesOf({ ...validConfiguration, clientID: "my-app" })[0]?.message ?? "", /must be the Application \(client\) ID/);
  assert.deepEqual(issuesOf({ ...validConfiguration, tenant: 5 }), [
    { message: '"tenant" must be a non-empty string.', text: "5" }
  ]);
});

test("rejects duplicate properties", () => {
  const text = deployFile(validConfiguration).replace('"name": "Referenz",', '"name": "Referenz",\n    "name": "Other",');

  assert.equal(parseDeployTargets(text).targets[0]?.issues[0]?.message, 'Duplicate property "name".');
});

test("throws a readable error with line numbers for deployments", () => {
  const { clientID, ...configuration } = validConfiguration;

  assert.throws(
    () => parseDeployFile(deployFile({ ...configuration, clientId: clientID })),
    /deploy target 1 is invalid:\nline 3: Missing required property "clientID"\.\nline 9: Unknown property "clientId"\. Did you mean "clientID"\?/
  );
});

test("locates targets and keeps valid ones next to invalid ones", () => {
  const text = JSON.stringify(
    { configurations: [validConfiguration, { ...validConfiguration, environmentType: "OnPrem" }] },
    undefined,
    2
  );
  const document = parseDeployTargets(text);

  assert.deepEqual(document.issues, []);
  assert.deepEqual(document.targets[0]?.configuration, validConfiguration);
  assert.equal(text.charAt(document.targets[0]!.offset), "{");
  assert.match(document.targets[1]?.error ?? "", /SaaS only/);
  assert.equal(document.targets[1]?.configuration, undefined);
});

test("reports file-level problems with locations", () => {
  assert.match(parseDeployTargets('{ "configurations": [ } ').issues[0]?.message ?? "", /^JSON syntax error: /);
  assert.match(parseDeployTargets("{}").error ?? "", /Missing required property "configurations"/);
  assert.match(parseDeployTargets('{ "configurations": [] }').error ?? "", /at least one deploy target/);
  assert.throws(() => parseDeployFile('{ "configurations": {} }'), /line 1: "configurations" must be an array/);
});
