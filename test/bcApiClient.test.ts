import assert from "node:assert/strict";
import test from "node:test";
import { BusinessCentralApiClient } from "../src/bcApiClient";
import {
  ConfirmedDeploymentError,
  IndeterminateDeploymentError,
  UserCancelledError
} from "../src/errors";

test("selects the first company of the environment", () => {
  const client = new BusinessCentralApiClient("token", async () => new Response());
  const companies = [
    { id: "1", name: "CRONUS", displayName: "CRONUS AG" },
    { id: "2", name: "TEST", displayName: "Test Lager" }
  ];

  assert.equal(client.selectCompany(companies).id, "1");
  assert.throws(() => client.selectCompany([]), /has no companies/);
});

test("uploads and monitors an extension in the documented order", async () => {
  const calls: Array<{ url: string; method: string }> = [];
  let statusRequest = 0;
  const fetchMock: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    calls.push({ url, method });
    if (url.endsWith("/extensionDeploymentStatus")) {
      statusRequest += 1;
      if (statusRequest === 1) {
        return jsonResponse({ value: [] });
      }
      return jsonResponse({
        value: [
          {
            operationID: "operation-id",
            name: "Demo",
            publisher: "CIT",
            operationType: "Upload",
            status: "Completed",
            schedule: "Current version",
            appVersion: "1.0.0.120",
            startedOn: new Date().toISOString()
          }
        ]
      });
    }
    if (url.endsWith("/extensionUpload") && method === "POST") {
      return jsonResponse({ systemId: "upload-id" });
    }
    if (url.endsWith("/extensionContent")) {
      return new Response(undefined, { status: 204 });
    }
    if (url.endsWith("/Microsoft.NAV.upload")) {
      return new Response(undefined, { status: 204 });
    }
    throw new Error(`Unexpected request: ${method} ${url}`);
  };
  const client = new BusinessCentralApiClient("token", fetchMock);

  const result = await client.deploy(
    {
      tenant: "tenant",
      environmentName: "Dev",
      companyId: "company-id",
      schemaSyncMode: "Force Sync"
    },
    { id: "app-id", name: "Demo", publisher: "CIT", version: "1.0.0.120" },
    new Uint8Array([1, 2, 3]),
    { timeoutMs: 100, pollIntervalMs: 1 }
  );

  assert.equal(result.operationId, "operation-id");
  assert.deepEqual(
    calls.map((call) => call.method),
    ["GET", "POST", "PATCH", "POST", "GET"]
  );
});

test("surfaces a confirmed failed deployment", async () => {
  let statusRequest = 0;
  const fetchMock: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    if (url.endsWith("/extensionDeploymentStatus")) {
      statusRequest += 1;
      if (statusRequest === 1) {
        return jsonResponse({ value: [] });
      }
      return jsonResponse({
        value: [
          {
            operationID: "operation-id",
            name: "Demo",
            publisher: "CIT",
            operationType: "Upload",
            status: "Failed",
            schedule: "Current version",
            appVersion: "1.0.0.120",
            startedOn: new Date().toISOString()
          }
        ]
      });
    }
    if (url.endsWith("/extensionUpload") && method === "POST") {
      return jsonResponse({ systemId: "upload-id" });
    }
    if (method === "PATCH" || url.endsWith("/Microsoft.NAV.upload")) {
      return new Response(undefined, { status: 204 });
    }
    throw new Error(`Unexpected request: ${method} ${url}`);
  };
  const client = new BusinessCentralApiClient("token", fetchMock);

  await assert.rejects(
    client.deploy(
      {
        tenant: "tenant",
        environmentName: "Dev",
        companyId: "company-id",
        schemaSyncMode: "Add"
      },
      { id: "app-id", name: "Demo", publisher: "CIT", version: "1.0.0.120" },
      new Uint8Array([1]),
      { timeoutMs: 100, pollIntervalMs: 1 }
    ),
    ConfirmedDeploymentError
  );
});

test("honors cancellation before changing remote state", async () => {
  const controller = new AbortController();
  controller.abort();
  const client = new BusinessCentralApiClient("token", async () => {
    throw new Error("fetch must not be called");
  });

  await assert.rejects(
    client.deploy(
      {
        tenant: "tenant",
        environmentName: "Dev",
        companyId: "company-id",
        schemaSyncMode: "Add"
      },
      { id: "app-id", name: "Demo", publisher: "CIT", version: "1.0.0.120" },
      new Uint8Array([1]),
      { timeoutMs: 100, signal: controller.signal }
    ),
    UserCancelledError
  );
});

test("keeps remote state indeterminate when the upload action loses its response", async () => {
  const fetchMock: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    if (url.endsWith("/extensionDeploymentStatus")) {
      return jsonResponse({ value: [] });
    }
    if (url.endsWith("/extensionUpload") && method === "POST") {
      return jsonResponse({ systemId: "upload-id" });
    }
    if (method === "PATCH") {
      return new Response(undefined, { status: 204 });
    }
    if (url.endsWith("/Microsoft.NAV.upload")) {
      throw new Error("connection closed");
    }
    throw new Error(`Unexpected request: ${method} ${url}`);
  };
  const client = new BusinessCentralApiClient("token", fetchMock);

  await assert.rejects(
    client.deploy(
      {
        tenant: "tenant",
        environmentName: "Dev",
        companyId: "company-id",
        schemaSyncMode: "Add"
      },
      { id: "app-id", name: "Demo", publisher: "CIT", version: "1.0.0.120" },
      new Uint8Array([1]),
      { timeoutMs: 100 }
    ),
    IndeterminateDeploymentError
  );
});

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" }
  });
}

test("reads the installed app version from the automation extensions list", async () => {
  const urls: string[] = [];
  const fetchMock: typeof fetch = async (input) => {
    urls.push(String(input));
    return jsonResponse({
      value: [
        extension({ id: "OTHER", isInstalled: true, versionMajor: 9 }),
        extension({ isInstalled: false, versionRevision: 200 }),
        extension({ id: "{APP-ID}", isInstalled: true, versionRevision: 119 })
      ]
    });
  };
  const client = new BusinessCentralApiClient("token", fetchMock);
  const target = { tenant: "tenant", environmentName: "Dev", companyId: "company-id" };

  const installed = await client.getInstalledApp(target, "app-id");

  assert.equal(installed?.version, "1.0.0.119");
  assert.equal(installed?.packageId, "package-id");
  assert.match(urls[0] ?? "", /\/api\/microsoft\/automation\/v2\.0\/companies\(company-id\)\/extensions$/);
});

test("reports an app that is only published as not installed", async () => {
  const client = new BusinessCentralApiClient("token", async () =>
    jsonResponse({ value: [extension({ isInstalled: false })] })
  );

  assert.equal(
    await client.getInstalledApp({ tenant: "t", environmentName: "Dev", companyId: "c" }, "app-id"),
    undefined
  );
});

test("rejects a matching extension without version fields", async () => {
  const client = new BusinessCentralApiClient("token", async () =>
    jsonResponse({ value: [{ id: "app-id", packageId: "p", isInstalled: true }] })
  );

  await assert.rejects(
    client.getInstalledApp({ tenant: "t", environmentName: "Dev", companyId: "c" }, "app-id"),
    /missing or invalid version fields/
  );
});

function extension(overrides: Record<string, unknown>): Record<string, unknown> {
  return {
    id: "app-id",
    packageId: "package-id",
    displayName: "Demo",
    publisher: "CIT",
    versionMajor: 1,
    versionMinor: 0,
    versionBuild: 0,
    versionRevision: 0,
    isInstalled: true,
    publishedAs: " PTE",
    ...overrides
  };
}
