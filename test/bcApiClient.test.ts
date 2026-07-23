import assert from "node:assert/strict";
import test from "node:test";
import { BusinessCentralApiClient } from "../src/bcApiClient";
import {
  ConfirmedDeploymentError,
  IndeterminateDeploymentError,
  UserCancelledError
} from "../src/errors";

test("resolves a company by name or display name", () => {
  const client = new BusinessCentralApiClient("token", async () => new Response());
  const companies = [
    { id: "1", name: "CRONUS", displayName: "CRONUS AG" },
    { id: "2", name: "TEST", displayName: "Test Lager" }
  ];

  assert.equal(client.resolveCompany(companies, "test lager").id, "2");
  assert.throws(() => client.resolveCompany(companies, "missing"), /was not found/);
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
    { name: "Demo", publisher: "CIT", version: "1.0.0.120" },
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
      { name: "Demo", publisher: "CIT", version: "1.0.0.120" },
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
      { name: "Demo", publisher: "CIT", version: "1.0.0.120" },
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
      { name: "Demo", publisher: "CIT", version: "1.0.0.120" },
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
