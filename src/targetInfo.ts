import * as vscode from "vscode";
import type { AuthService } from "./authService";
import { BusinessCentralApiClient } from "./bcApiClient";
import type { DeploymentConfiguration } from "./deployConfig";

export type TargetInfoState =
  | { kind: "loading" }
  | { kind: "signed-out" }
  | { kind: "loaded"; installedVersion?: string; checkedAt: number }
  | { kind: "error"; message: string; checkedAt: number };

const LOADED_TTL_MS = 5 * 60_000;
const ERROR_TTL_MS = 60_000;

/**
 * Caches the installed app version per deploy target for the CodeLens and the Test Explorer, and the
 * live deployment activity of targets that are currently being deployed.
 */
export class TargetInfoService implements vscode.Disposable {
  private readonly states = new Map<string, TargetInfoState>();
  private readonly activities = new Map<string, string>();
  private readonly inFlight = new Map<string, Promise<void>>();
  private readonly companies = new Map<string, string>();
  private readonly changeEmitter = new vscode.EventEmitter<void>();
  private readonly authSubscription: vscode.Disposable;

  public readonly onDidChange = this.changeEmitter.event;

  public constructor(
    private readonly auth: AuthService,
    private readonly log: (message: string) => void
  ) {
    this.authSubscription = auth.onDidChange(() => this.invalidate());
  }

  public dispose(): void {
    this.authSubscription.dispose();
    this.changeEmitter.dispose();
  }

  public get(appId: string, target: DeploymentConfiguration): TargetInfoState | undefined {
    return this.states.get(infoKey(appId, target));
  }

  public getActivity(appId: string, target: DeploymentConfiguration): string | undefined {
    return this.activities.get(infoKey(appId, target));
  }

  public setActivity(appId: string, target: DeploymentConfiguration, activity: string | undefined): void {
    const key = infoKey(appId, target);
    if (activity) {
      this.activities.set(key, activity);
    } else {
      this.activities.delete(key);
    }
    this.changeEmitter.fire();
  }

  public setInstalledVersion(appId: string, target: DeploymentConfiguration, version: string | undefined): void {
    this.states.set(infoKey(appId, target), { kind: "loaded", installedVersion: version, checkedAt: Date.now() });
    this.changeEmitter.fire();
  }

  /** Starts a silent background refresh when nothing (fresh) is cached. */
  public ensure(appId: string, target: DeploymentConfiguration): void {
    const state = this.get(appId, target);
    const stale =
      !state ||
      (state.kind === "loaded" && Date.now() - state.checkedAt > LOADED_TTL_MS) ||
      (state.kind === "error" && Date.now() - state.checkedAt > ERROR_TTL_MS);
    if (stale) {
      void this.refresh(appId, target);
    }
  }

  public refresh(appId: string, target: DeploymentConfiguration): Promise<void> {
    const key = infoKey(appId, target);
    const running = this.inFlight.get(key);
    if (running) {
      return running;
    }

    const previous = this.states.get(key);
    if (previous?.kind !== "loaded") {
      this.states.set(key, { kind: "loading" });
      this.changeEmitter.fire();
    }
    const refresh = this.load(appId, target)
      .then((state) => {
        this.states.set(key, state);
      })
      .finally(() => {
        this.inFlight.delete(key);
        this.changeEmitter.fire();
      });
    this.inFlight.set(key, refresh);
    return refresh;
  }

  /** Resolves the company used as the Automation API entry point (any company works). */
  public async resolveCompanyId(
    client: BusinessCentralApiClient,
    target: DeploymentConfiguration,
    signal?: AbortSignal
  ): Promise<string> {
    const key = `${target.tenant}|${target.environmentName}`.toLocaleLowerCase();
    const cached = this.companies.get(key);
    if (cached) {
      return cached;
    }
    const company = client.selectCompany(
      await client.listCompanies(target.tenant, target.environmentName, signal)
    );
    this.companies.set(key, company.id);
    return company.id;
  }

  /** Marks everything stale; loaded versions stay visible until the refresh replaces them. */
  private invalidate(): void {
    for (const [key, state] of this.states) {
      if (state.kind === "loaded") {
        this.states.set(key, { ...state, checkedAt: 0 });
      } else if (state.kind !== "loading") {
        this.states.delete(key);
      }
    }
    this.changeEmitter.fire();
  }

  private async load(appId: string, target: DeploymentConfiguration): Promise<TargetInfoState> {
    const accessToken = await this.auth.getAccessTokenSilently(target.tenant, target.clientID);
    if (!accessToken) {
      return { kind: "signed-out" };
    }
    try {
      const client = new BusinessCentralApiClient(accessToken);
      const companyId = await this.resolveCompanyId(client, target);
      const installed = await client.getInstalledApp(
        { tenant: target.tenant, environmentName: target.environmentName, companyId },
        appId
      );
      return { kind: "loaded", installedVersion: installed?.version, checkedAt: Date.now() };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.log(`Version check for ${target.name} failed: ${message}`);
      return { kind: "error", message, checkedAt: Date.now() };
    }
  }
}

function infoKey(appId: string, target: DeploymentConfiguration): string {
  return `${appId}|${target.tenant}|${target.environmentName}`.toLocaleLowerCase();
}
