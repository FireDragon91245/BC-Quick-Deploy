import {
  ConfirmedDeploymentError,
  IndeterminateDeploymentError,
  UserCancelledError
} from "./errors";
import { compareVersions, type AppManifest } from "./versioning";

export interface Company {
  id: string;
  name: string;
  displayName: string;
}

interface ODataCollection<T> {
  value: T[];
}

interface ExtensionUpload {
  systemId: string;
}

interface ExtensionDeploymentStatus {
  operationID: string;
  name: string;
  publisher: string;
  operationType: string;
  status: string;
  schedule: string;
  appVersion: string;
  startedOn: string;
}

export interface AutomationTarget {
  tenant: string;
  environmentName: string;
  companyId: string;
}

export interface DeploymentTarget extends AutomationTarget {
  schemaSyncMode: "Add" | "Force Sync";
}

export interface InstalledApp {
  version: string;
  packageId: string;
  publishedAs?: string;
}

interface AutomationExtension {
  id: string;
  packageId: string;
  versionMajor: number;
  versionMinor: number;
  versionBuild: number;
  versionRevision: number;
  isInstalled: boolean;
  publishedAs?: string;
}

export interface DeploymentResult {
  operationId: string;
  status: string;
}

export interface DeployOptions {
  timeoutMs: number;
  pollIntervalMs?: number;
  signal?: AbortSignal;
  onStatus?: (status: string) => void;
}

type Fetch = typeof fetch;

class ApiHttpError extends Error {}

class ApiTransportError extends Error {}

export class BusinessCentralApiClient {
  public constructor(
    private readonly accessToken: string,
    private readonly fetchImpl: Fetch = fetch
  ) {}

  public async listCompanies(
    tenant: string,
    environmentName: string,
    signal?: AbortSignal
  ): Promise<Company[]> {
    throwIfCancelled(signal, false);
    const url = `${this.environmentBase(tenant, environmentName)}/api/v2.0/companies?$select=id,name,displayName`;
    const response = await this.requestJson<ODataCollection<Company>>(url, {
      method: "GET",
      signal
    });
    if (!Array.isArray(response.value)) {
      throw new Error("Business Central returned an invalid companies response.");
    }
    if (!response.value.every(isCompany)) {
      throw new Error("Business Central returned a company with missing or invalid fields.");
    }
    return response.value;
  }

  public async deploy(
    target: DeploymentTarget,
    manifest: AppManifest,
    packageBytes: Uint8Array,
    options: DeployOptions
  ): Promise<DeploymentResult> {
    throwIfCancelled(options.signal, false);
    if (packageBytes.byteLength === 0) {
      throw new Error("The generated .app package is empty.");
    }
    const automationBase = this.automationBase(target);
    const existingStatuses = await this.getDeploymentStatuses(automationBase, options.signal);
    const existingOperationIds = new Set(existingStatuses.map((status) => status.operationID));
    const extensionUpload = await this.requestJson<ExtensionUpload>(`${automationBase}/extensionUpload`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: options.signal,
      body: JSON.stringify({
        schedule: "Current version",
        schemaSyncMode: target.schemaSyncMode
      })
    });

    if (!extensionUpload.systemId) {
      throw new Error("Business Central did not return an extensionUpload ID.");
    }

    const packageBuffer = new ArrayBuffer(packageBytes.byteLength);
    new Uint8Array(packageBuffer).set(packageBytes);
    const uploadUrl = `${automationBase}/extensionUpload(${extensionUpload.systemId})`;
    await this.request(`${uploadUrl}/extensionContent`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/octet-stream",
        "If-Match": "*"
      },
      signal: options.signal,
      body: packageBuffer
    });
    throwIfCancelled(options.signal, false);
    try {
      await this.request(`${uploadUrl}/Microsoft.NAV.upload`, {
        method: "POST",
        signal: options.signal
      });
    } catch (error) {
      if (error instanceof ApiHttpError) {
        throw error;
      }
      throw new IndeterminateDeploymentError(
        "The upload request was sent, but its outcome could not be confirmed. " +
          `Check Business Central before retrying. ${errorMessage(error)}`
      );
    }

    return this.waitForDeployment(automationBase, manifest, existingOperationIds, options);
  }

  /** Returns the installed version of the app, or `undefined` when the app is not installed. */
  public async getInstalledApp(
    target: AutomationTarget,
    appId: string,
    signal?: AbortSignal
  ): Promise<InstalledApp | undefined> {
    throwIfCancelled(signal, false);
    const response = await this.requestJson<ODataCollection<unknown>>(
      `${this.automationBase(target)}/extensions`,
      { method: "GET", signal }
    );
    if (!Array.isArray(response.value)) {
      throw new Error("Business Central returned an invalid extensions response.");
    }

    const normalizedAppId = normalizeGuid(appId);
    const installed: InstalledApp[] = [];
    for (const value of response.value) {
      if (!isRecord(value) || typeof value.id !== "string" || normalizeGuid(value.id) !== normalizedAppId) {
        continue;
      }
      if (!isAutomationExtension(value)) {
        throw new Error("Business Central returned an extension with missing or invalid version fields.");
      }
      if (value.isInstalled) {
        installed.push({
          version: [value.versionMajor, value.versionMinor, value.versionBuild, value.versionRevision].join("."),
          packageId: value.packageId,
          publishedAs: value.publishedAs?.trim()
        });
      }
    }

    // Only one version of an app can be installed; prefer the highest one if the API ever reports more.
    return installed.sort((left, right) => compareVersions(right.version, left.version))[0];
  }

  public selectCompany(companies: Company[]): Company {
    // App deployment is environment-wide; any company works as the Automation API entry point.
    const first = companies[0];
    if (!first) {
      throw new Error("The selected Business Central environment has no companies.");
    }
    return first;
  }

  private async waitForDeployment(
    automationBase: string,
    manifest: AppManifest,
    existingOperationIds: ReadonlySet<string>,
    options: DeployOptions
  ): Promise<DeploymentResult> {
    const deadline = Date.now() + options.timeoutMs;
    const pollIntervalMs = options.pollIntervalMs ?? 2000;

    while (Date.now() < deadline) {
      throwIfCancelled(options.signal, true);
      let statuses: ExtensionDeploymentStatus[];
      try {
        statuses = await this.getDeploymentStatuses(automationBase, options.signal);
      } catch (error) {
        if (options.signal?.aborted) {
          throw new IndeterminateDeploymentError(
            "Deployment monitoring was cancelled after Business Central accepted the upload."
          );
        }
        options.onStatus?.(`Status check failed; retrying: ${errorMessage(error)}`);
        await delay(pollIntervalMs, options.signal, true);
        continue;
      }
      const matchingStatuses = statuses.filter(
        (status) =>
          !existingOperationIds.has(status.operationID) &&
          this.matchesDeployment(status, manifest)
      );
      if (matchingStatuses.length > 1) {
        throw new IndeterminateDeploymentError(
          `Business Central reported multiple new deployment operations for ` +
            `${manifest.name} ${manifest.version}; the correct operation cannot be identified safely.`
        );
      }
      const matchingStatus = matchingStatuses[0];

      if (matchingStatus) {
        options.onStatus?.(matchingStatus.status);
        if (isSuccessfulStatus(matchingStatus.status)) {
          return {
            operationId: matchingStatus.operationID,
            status: matchingStatus.status
          };
        }
        if (isFailedStatus(matchingStatus.status)) {
          throw new ConfirmedDeploymentError(
            `Business Central deployment failed with status "${matchingStatus.status}" ` +
              `(operation ${matchingStatus.operationID}).`
          );
        }
      }

      await delay(pollIntervalMs, options.signal, true);
    }

    throw new IndeterminateDeploymentError(
      `Business Central accepted ${manifest.name} ${manifest.version}, but its final deployment status was not available before the timeout.`
    );
  }

  private async getDeploymentStatuses(
    automationBase: string,
    signal: AbortSignal | undefined
  ): Promise<ExtensionDeploymentStatus[]> {
    const statuses = await this.requestJson<ODataCollection<ExtensionDeploymentStatus>>(
      `${automationBase}/extensionDeploymentStatus`,
      { method: "GET", signal }
    );
    if (!Array.isArray(statuses.value)) {
      throw new Error("Business Central returned an invalid extensionDeploymentStatus response.");
    }
    if (!statuses.value.every(isExtensionDeploymentStatus)) {
      throw new Error(
        "Business Central returned an extension deployment status with missing or invalid fields."
      );
    }
    return statuses.value;
  }

  private matchesDeployment(
    status: ExtensionDeploymentStatus,
    manifest: AppManifest
  ): boolean {
    return (
      status.name.toLocaleLowerCase() === manifest.name.toLocaleLowerCase() &&
      status.publisher.toLocaleLowerCase() === manifest.publisher.toLocaleLowerCase() &&
      status.appVersion === manifest.version
    );
  }

  private automationBase(target: AutomationTarget): string {
    return (
      `${this.environmentBase(target.tenant, target.environmentName)}` +
      `/api/microsoft/automation/v2.0/companies(${target.companyId})`
    );
  }

  private environmentBase(tenant: string, environmentName: string): string {
    return (
      "https://api.businesscentral.dynamics.com/v2.0/" +
      `${encodeURIComponent(tenant)}/${encodeURIComponent(environmentName)}`
    );
  }

  private async requestJson<T>(url: string, init: RequestInit): Promise<T> {
    const response = await this.request(url, init);
    if (response.status === 204) {
      throw new Error(`Business Central returned no JSON content for ${init.method ?? "GET"} ${url}.`);
    }
    try {
      return (await response.json()) as T;
    } catch (error) {
      throw new Error(
        `Business Central returned invalid JSON for ${init.method ?? "GET"} ${url}: ${errorMessage(error)}`
      );
    }
  }

  private async request(url: string, init: RequestInit): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${this.accessToken}`);
    headers.set("Accept", "application/json");

    let response: Response;
    try {
      response = await this.fetchImpl(url, { ...init, headers });
    } catch (error) {
      if (init.signal?.aborted || isAbortError(error)) {
        throw new UserCancelledError("The Business Central request was cancelled.");
      }
      throw new ApiTransportError(
        `Business Central API ${init.method ?? "GET"} ${url} did not return a response: ${errorMessage(error)}`
      );
    }
    if (!response.ok) {
      throw new ApiHttpError(await formatApiError(response, init.method ?? "GET", url));
    }
    return response;
  }
}

async function formatApiError(response: Response, method: string, url: string): Promise<string> {
  let body = "";
  try {
    body = await response.text();
  } catch (error) {
    body = `Unable to read response body: ${errorMessage(error)}`;
  }
  let detail = body;
  try {
    const parsed = JSON.parse(body) as { error?: { code?: string; message?: string } };
    if (parsed.error?.message) {
      detail = parsed.error.code ? `${parsed.error.code}: ${parsed.error.message}` : parsed.error.message;
    }
  } catch {
    // Keep the raw response body when Business Central does not return OData JSON.
  }
  return `Business Central API ${method} ${url} failed with ${response.status} ${response.statusText}: ${detail}`;
}

function delay(
  milliseconds: number,
  signal: AbortSignal | undefined,
  remoteStateIndeterminate: boolean
): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(cancellationError(remoteStateIndeterminate));
  }

  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      reject(cancellationError(remoteStateIndeterminate));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, milliseconds);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function throwIfCancelled(
  signal: AbortSignal | undefined,
  remoteStateIndeterminate: boolean
): void {
  if (signal?.aborted) {
    throw cancellationError(remoteStateIndeterminate);
  }
}

function cancellationError(remoteStateIndeterminate: boolean): Error {
  return remoteStateIndeterminate
    ? new IndeterminateDeploymentError(
        "Deployment monitoring was cancelled after Business Central accepted the upload."
      )
    : new UserCancelledError("Business Central deployment was cancelled.");
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isSuccessfulStatus(status: string): boolean {
  return ["completed", "succeeded", "success"].includes(normalizeStatus(status));
}

function isFailedStatus(status: string): boolean {
  return ["failed", "error"].includes(normalizeStatus(status));
}

function normalizeStatus(status: string): string {
  return status.toLocaleLowerCase().replace(/[\s_-]/g, "");
}

function isCompany(value: unknown): value is Company {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.name === "string" &&
    typeof value.displayName === "string"
  );
}

function isAutomationExtension(value: Record<string, unknown>): value is Record<string, unknown> & AutomationExtension {
  return (
    typeof value.id === "string" &&
    typeof value.packageId === "string" &&
    typeof value.isInstalled === "boolean" &&
    [value.versionMajor, value.versionMinor, value.versionBuild, value.versionRevision].every(
      (part) => typeof part === "number" && Number.isSafeInteger(part) && part >= 0
    ) &&
    (value.publishedAs === undefined || typeof value.publishedAs === "string")
  );
}

function normalizeGuid(value: string): string {
  return value.trim().replace(/^\{|\}$/g, "").toLocaleLowerCase();
}

function isExtensionDeploymentStatus(value: unknown): value is ExtensionDeploymentStatus {
  return (
    isRecord(value) &&
    typeof value.operationID === "string" &&
    typeof value.name === "string" &&
    typeof value.publisher === "string" &&
    typeof value.operationType === "string" &&
    typeof value.status === "string" &&
    typeof value.schedule === "string" &&
    typeof value.appVersion === "string" &&
    typeof value.startedOn === "string"
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
