import * as vscode from "vscode";
import type { AuthService } from "./authService";
import { BusinessCentralApiClient } from "./bcApiClient";
import { BuildService } from "./buildService";
import { toAutomationSchemaSyncMode, type DeploymentConfiguration } from "./deployConfig";
import {
  formatTargetProgress,
  shouldRestoreVersion,
  summarizeDeployment,
  type TargetProgress
} from "./deployReport";
import { IndeterminateDeploymentError, UserCancelledError } from "./errors";
import type { TargetInfoService } from "./targetInfo";
import type { DeployTestController } from "./testController";
import {
  compareVersions,
  incrementVersion,
  updateAppManifest,
  type AppManifest,
  type IncrementKind,
  type VersionUpdate
} from "./versioning";
import { WorkspaceService, type ProjectContext } from "./workspaceService";
import { XliffService } from "./xliffService";

export type TargetSelectionMode = "single" | "multi" | "all";

export interface DeployRequest {
  /** Version increment to build; `undefined` deploys the already built package without building. */
  kind?: IncrementKind;
  selection: TargetSelectionMode | { project: ProjectContext; indices: number[] };
  /** Test run owned by the caller (gutter ▶); otherwise the runner creates and ends its own. */
  testRun?: vscode.TestRun;
  cancellationToken?: vscode.CancellationToken;
}

interface PlannedTarget extends TargetProgress {
  index: number;
  configuration: DeploymentConfiguration;
  item?: vscode.TestItem;
  accessToken?: string;
  companyId?: string;
  skip?: { reason: string; isError: boolean };
}

interface WorkflowState {
  appJson?: vscode.Uri;
  versionUpdate?: VersionUpdate;
  manifest?: AppManifest;
  version?: string;
  targets: PlannedTarget[];
  run?: vscode.TestRun;
  ownsRun: boolean;
}

type RollbackResult = "not-needed" | "restored" | "skipped";
type TimeoutSetting =
  | "buildTimeoutSeconds"
  | "xliffTimeoutSeconds"
  | "deploymentTimeoutSeconds";

const SHOW_LOG = "Show Log";
const SHOW_RESULTS = "Show Results";

export class QuickDeployWorkflow {
  private running = false;

  public constructor(
    private readonly output: vscode.OutputChannel,
    private readonly auth: AuthService,
    private readonly targetInfo: TargetInfoService,
    private readonly testing: DeployTestController,
    private readonly workspaceService = new WorkspaceService(),
    private readonly buildService = new BuildService(),
    private readonly xliffService = new XliffService()
  ) {}

  public async run(request: DeployRequest): Promise<void> {
    if (this.running) {
      void vscode.window.showWarningMessage("BC Quick Deploy is already running.");
      return;
    }

    this.running = true;
    const state: WorkflowState = { targets: [], run: request.testRun, ownsRun: false };
    const cancellation = new vscode.CancellationTokenSource();
    const externalCancellation = request.cancellationToken?.onCancellationRequested(() => cancellation.cancel());
    try {
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: title(request), cancellable: true },
        async (progress, token) => {
          const subscription = token.onCancellationRequested(() => cancellation.cancel());
          try {
            await this.execute(request, state, new ProgressBoard(progress), cancellation.token);
          } finally {
            subscription.dispose();
          }
        }
      );
      await this.reportResult(state);
    } catch (error) {
      await this.handleFailure(normalizeError(error), state);
    } finally {
      externalCancellation?.dispose();
      cancellation.dispose();
      if (state.manifest) {
        for (const target of state.targets) {
          this.targetInfo.setActivity(state.manifest.id, target.configuration, undefined);
        }
      }
      if (state.ownsRun) {
        state.run?.end();
      }
      this.running = false;
    }
  }

  private async execute(
    request: DeployRequest,
    state: WorkflowState,
    board: ProgressBoard,
    cancellationToken: vscode.CancellationToken
  ): Promise<void> {
    const abortController = new AbortController();
    const abortSubscription = cancellationToken.onCancellationRequested(() => abortController.abort());
    try {
      // 1. Project, manifest and targets.
      board.phase("Selecting project and deployment targets...");
      const project =
        typeof request.selection === "object"
          ? request.selection.project
          : await this.workspaceService.selectProject(cancellationToken);
      state.appJson = project.appJson;
      const manifest = await this.workspaceService.readManifest(project);
      state.manifest = manifest;
      const version = request.kind ? incrementVersion(manifest.version, request.kind) : manifest.version;
      state.version = version;
      const configurations = await this.workspaceService.readDeployConfigurations(project);
      const indices = await this.selectTargets(request, configurations, manifest, version, cancellationToken);
      state.targets = indices.map((index) => {
        const configuration = configurations[index];
        if (!configuration) {
          throw new Error(`deploy.json no longer contains configuration ${index + 1}.`);
        }
        return {
          index,
          configuration,
          name: configuration.name,
          phase: "queued",
          item: this.testing.getItem(project.deployJson, index)
        };
      });
      this.startTestRun(state, request);

      let packageUri: vscode.Uri | undefined;
      if (!request.kind) {
        packageUri = await this.buildService.findExistingPackage(project.folder, manifest);
        if (!packageUri) {
          throw new Error(
            `No built package for ${manifest.name} ${manifest.version} was found. ` +
              'Build it first (Ctrl+Shift+B) or use "BC Quick Deploy: Build".'
          );
        }
      }
      board.advance(5);

      // 2. Sign in once per tenant, sequentially so prompts never overlap.
      await this.signIn(state, board, cancellationToken);

      // 3. Check the installed versions on all targets in parallel before building.
      this.setActivity(state, "Checking installed version…");
      board.phase(`Checking installed versions on ${plural(this.activeTargets(state).length, "target")}...`);
      await this.preflight(state, version, abortController.signal);
      throwIfCancelled(cancellationToken);
      await this.confirmSkippedTargets(state, version);
      board.advance(request.kind ? 10 : 20);

      // 4. Build once.
      if (request.kind) {
        packageUri = await this.incrementAndBuild(project, request.kind, state, board, cancellationToken);
      }
      const packageBytes = await vscode.workspace.fs.readFile(packageUri as vscode.Uri);
      this.log(`Package: ${(packageUri as vscode.Uri).fsPath}`);

      // 5. Deploy to every remaining target in parallel; one failure never stops the others.
      const active = this.activeTargets(state);
      const deployStart = request.kind ? 50 : 20;
      const share = (100 - deployStart) / active.length;
      board.advance(deployStart);
      const render = (): void => board.phase(`${version} → ${formatTargetProgress(active)}`);
      render();
      const deploymentTimeoutMs = readTimeout(
        vscode.workspace.getConfiguration("bcQuickDeploy"),
        "deploymentTimeoutSeconds",
        600
      );
      await Promise.all(
        active.map(async (target) => {
          await this.deployTarget(target, state, packageBytes, deploymentTimeoutMs, abortController.signal, render);
          board.step(share);
          render();
        })
      );
    } finally {
      abortSubscription.dispose();
    }
  }

  private async selectTargets(
    request: DeployRequest,
    configurations: DeploymentConfiguration[],
    manifest: AppManifest,
    version: string,
    cancellationToken: vscode.CancellationToken
  ): Promise<number[]> {
    const selection = request.selection;
    if (typeof selection === "object") {
      return selection.indices;
    }
    if (selection === "all" || configurations.length === 1) {
      return configurations.map((_, index) => index);
    }

    const items = configurations.map((configuration, index) => ({
      label: configuration.name,
      description: `${configuration.environmentType} · ${configuration.environmentName}`,
      detail: this.describeTarget(manifest, configuration),
      index
    }));
    const options = {
      title: `Deploy ${manifest.name} ${version}`,
      placeHolder:
        selection === "multi"
          ? "Select the Business Central deployment targets"
          : "Select the Business Central deployment target"
    };
    if (selection === "multi") {
      const selected = await vscode.window.showQuickPick(items, { ...options, canPickMany: true }, cancellationToken);
      if (!selected || selected.length === 0) {
        throw new UserCancelledError();
      }
      return selected.map((item) => item.index);
    }
    const selected = await vscode.window.showQuickPick(items, options, cancellationToken);
    if (!selected) {
      throw new UserCancelledError();
    }
    return [selected.index];
  }

  private describeTarget(manifest: AppManifest, configuration: DeploymentConfiguration): string {
    const parts: string[] = [];
    const info = this.targetInfo.get(manifest.id, configuration);
    if (info?.kind === "loaded") {
      parts.push(info.installedVersion ? `Installed ${info.installedVersion}` : "Not installed");
    }
    parts.push(this.auth.getAccount(configuration.tenant)?.label ?? `Tenant ${configuration.tenant}`);
    return parts.join(" · ");
  }

  private async signIn(
    state: WorkflowState,
    board: ProgressBoard,
    cancellationToken: vscode.CancellationToken
  ): Promise<void> {
    const groups = new Map<string, PlannedTarget[]>();
    for (const target of state.targets) {
      const key = `${target.configuration.tenant}|${target.configuration.clientID}`.toLocaleLowerCase();
      groups.set(key, [...(groups.get(key) ?? []), target]);
    }

    for (const targets of groups.values()) {
      const { tenant, clientID } = (targets[0] as PlannedTarget).configuration;
      const account = this.auth.getAccount(tenant);
      board.phase(`Signing in to ${tenant}${account ? ` as ${account.label}` : ""}...`);
      try {
        const accessToken = await this.auth.getAccessToken(tenant, clientID, cancellationToken);
        for (const target of targets) {
          target.accessToken = accessToken;
        }
      } catch (error) {
        if (error instanceof UserCancelledError) {
          throw error;
        }
        for (const target of targets) {
          target.skip = { reason: `Sign-in failed: ${errorMessage(error)}`, isError: true };
        }
      }
      throwIfCancelled(cancellationToken);
    }
  }

  private async preflight(state: WorkflowState, version: string, signal: AbortSignal): Promise<void> {
    const manifest = state.manifest as AppManifest;
    await Promise.all(
      this.activeTargets(state).map(async (target) => {
        const { configuration } = target;
        try {
          const client = new BusinessCentralApiClient(target.accessToken as string);
          target.companyId = await this.targetInfo.resolveCompanyId(client, configuration, signal);
          const installed = await client.getInstalledApp(
            { tenant: configuration.tenant, environmentName: configuration.environmentName, companyId: target.companyId },
            manifest.id,
            signal
          );
          this.targetInfo.setInstalledVersion(manifest.id, configuration, installed?.version);
          this.logTarget(target, `Installed: ${installed?.version ?? "none"}`);
          if (installed && compareVersions(installed.version, version) >= 0) {
            target.skip = {
              reason: `Installed version ${installed.version} is not older than ${version}.`,
              isError: false
            };
          }
        } catch (error) {
          if (!(error instanceof UserCancelledError)) {
            target.skip = { reason: `Version check failed: ${errorMessage(error)}`, isError: true };
          }
        }
      })
    );
  }

  private async confirmSkippedTargets(state: WorkflowState, version: string): Promise<void> {
    const skipped = state.targets.filter((target) => target.skip);
    if (skipped.length === 0) {
      return;
    }

    for (const target of skipped) {
      const skip = target.skip as { reason: string; isError: boolean };
      target.phase = "skipped";
      target.detail = skip.reason;
      this.targetInfo.setActivity((state.manifest as AppManifest).id, target.configuration, undefined);
      this.logTarget(target, `Skipped: ${skip.reason}`);
      this.reportTarget(state, target, skip.reason, skip.isError ? "errored" : "skipped");
    }

    const remaining = this.activeTargets(state);
    if (remaining.length === 0) {
      throw new Error(
        state.targets.length === 1
          ? `Cannot deploy ${version} to ${skipped[0]?.name}: ${skipped[0]?.skip?.reason}`
          : `None of the targets can receive ${version}:\n` +
              skipped.map((target) => `${target.name}: ${target.skip?.reason}`).join("\n")
      );
    }

    const proceed = `Deploy to ${plural(remaining.length, "Target")}`;
    const choice = await vscode.window.showWarningMessage(
      `${skipped.length} of ${state.targets.length} targets cannot receive ${version}.`,
      {
        modal: true,
        detail:
          skipped.map((target) => `• ${target.name}: ${target.skip?.reason}`).join("\n") +
          `\n\nContinue with ${remaining.map((target) => target.name).join(", ")}?`
      },
      proceed
    );
    if (choice !== proceed) {
      throw new UserCancelledError("BC Quick Deploy was cancelled.");
    }
  }

  private async incrementAndBuild(
    project: ProjectContext,
    kind: IncrementKind,
    state: WorkflowState,
    board: ProgressBoard,
    cancellationToken: vscode.CancellationToken
  ): Promise<vscode.Uri> {
    board.phase("Incrementing app.json version...");
    const appJsonBytes = await vscode.workspace.fs.readFile(project.appJson);
    state.versionUpdate = updateAppManifest(Buffer.from(appJsonBytes).toString("utf8"), kind);
    if (state.versionUpdate.newVersion !== state.version) {
      throw new Error(
        `app.json changed while preparing the deployment (expected ${state.version}, now ${state.versionUpdate.newVersion}).`
      );
    }
    await vscode.workspace.fs.writeFile(project.appJson, Buffer.from(state.versionUpdate.updatedText, "utf8"));
    const { manifest, newVersion, originalVersion } = state.versionUpdate;
    this.log(`${manifest.name}: ${originalVersion} -> ${newVersion}`);
    this.setActivity(state, `Waiting for build of ${newVersion}…`);

    const configuration = vscode.workspace.getConfiguration("bcQuickDeploy");
    const buildTimeoutMs = readTimeout(configuration, "buildTimeoutSeconds", 180);
    const xliffTimeoutMs = readTimeout(configuration, "xliffTimeoutSeconds", 120);

    board.phase(`Building ${newVersion} (1/2)...`);
    await this.buildService.build(project.folder, manifest, cancellationToken, buildTimeoutMs);
    board.advance(25);

    board.phase("Synchronizing XLIFF translations...");
    await this.xliffService.synchronize(project.folder, cancellationToken, xliffTimeoutMs);
    board.advance(30);

    board.phase(`Building ${newVersion} (2/2)...`);
    return this.buildService.build(project.folder, manifest, cancellationToken, buildTimeoutMs);
  }

  private async deployTarget(
    target: PlannedTarget,
    state: WorkflowState,
    packageBytes: Uint8Array,
    timeoutMs: number,
    signal: AbortSignal,
    render: () => void
  ): Promise<void> {
    const manifest = { ...(state.manifest as AppManifest), version: state.version as string };
    const { configuration } = target;
    const started = Date.now();
    target.phase = "deploying";
    target.detail = undefined;
    if (target.item) {
      state.run?.started(target.item);
    }
    this.targetInfo.setActivity(manifest.id, configuration, `Deploying ${manifest.version}…`);

    try {
      const result = await new BusinessCentralApiClient(target.accessToken as string).deploy(
        {
          tenant: configuration.tenant,
          environmentName: configuration.environmentName,
          companyId: target.companyId as string,
          schemaSyncMode: toAutomationSchemaSyncMode(configuration.schemaUpdateMode)
        },
        manifest,
        packageBytes,
        {
          timeoutMs,
          signal,
          onStatus: (status) => {
            target.detail = status;
            this.logTarget(target, `Status: ${status}`);
            this.targetInfo.setActivity(manifest.id, configuration, `Deploying ${manifest.version}: ${status}`);
            render();
          }
        }
      );
      target.phase = "succeeded";
      target.detail = undefined;
      this.logTarget(target, `Deployment ${result.operationId}: ${result.status}`);
      this.targetInfo.setInstalledVersion(manifest.id, configuration, manifest.version);
      if (target.item) {
        state.run?.passed(target.item, Date.now() - started);
      }
      this.appendRunOutput(state, target, `Deployed ${manifest.name} ${manifest.version}.`);
    } catch (error) {
      const normalized = normalizeError(error);
      target.detail = normalized.message;
      this.logTarget(target, `${normalized.name}: ${normalized.message}`);
      if (normalized instanceof IndeterminateDeploymentError) {
        target.phase = "indeterminate";
        this.reportTarget(state, target, normalized.message, "errored");
      } else if (normalized instanceof UserCancelledError) {
        target.phase = "cancelled";
        this.reportTarget(state, target, normalized.message, "skipped");
      } else {
        target.phase = "failed";
        this.reportTarget(state, target, normalized.message, "failed");
      }
      void this.targetInfo.refresh(manifest.id, configuration);
    } finally {
      this.targetInfo.setActivity(manifest.id, configuration, undefined);
    }
  }

  private async reportResult(state: WorkflowState): Promise<void> {
    const attempted = state.targets.filter((target) => target.phase !== "skipped");
    const skipped = state.targets.filter((target) => target.phase === "skipped");
    const manifest = state.manifest as AppManifest;

    let rollback: RollbackResult = "not-needed";
    if (shouldRestoreVersion(attempted.map((target) => target.phase))) {
      try {
        rollback = await this.rollbackVersion(state);
      } catch (error) {
        this.log(`RollbackError: ${errorMessage(error)}`);
        rollback = "skipped";
      }
    }

    const summary = summarizeDeployment(manifest.name, state.version as string, attempted);
    let message = summary.message;
    if (skipped.length > 0) {
      message += ` Skipped: ${skipped.map((target) => target.name).join(", ")}.`;
    }
    if (attempted.some((target) => target.phase === "indeterminate")) {
      message += " The incremented version was kept because a remote deployment state is uncertain.";
    } else {
      message += describeRollback(rollback);
    }

    if (summary.severity === "info") {
      void vscode.window.showInformationMessage(message);
      return;
    }
    if (attempted.every((target) => target.phase === "cancelled")) {
      void vscode.window.showInformationMessage(`BC Quick Deploy cancelled.${describeRollback(rollback)}`);
      return;
    }
    this.output.show(true);
    const shown =
      summary.severity === "warning"
        ? vscode.window.showWarningMessage(message, SHOW_RESULTS, SHOW_LOG)
        : vscode.window.showErrorMessage(message, SHOW_RESULTS, SHOW_LOG);
    void shown.then((choice) => this.handleNotificationChoice(choice));
  }

  private async handleFailure(error: Error, state: WorkflowState): Promise<void> {
    this.log(`${error.name}: ${error.message}`);
    for (const target of state.targets) {
      if (target.phase === "queued") {
        target.phase = "cancelled";
        this.reportTarget(
          state,
          target,
          error.message,
          error instanceof UserCancelledError ? "skipped" : "errored"
        );
      }
    }

    let rollbackResult: RollbackResult;
    try {
      rollbackResult =
        error instanceof IndeterminateDeploymentError
          ? "not-needed"
          : await this.rollbackVersion(state);
    } catch (rollbackError) {
      const normalizedRollbackError = normalizeError(rollbackError);
      this.log(
        `RollbackError: ${normalizedRollbackError.message}. Original error: ${error.message}`
      );
      this.output.show(true);
      void vscode.window.showErrorMessage(
        `BC Quick Deploy failed: ${error.message} ` +
          `Additionally, app.json rollback failed: ${normalizedRollbackError.message}`
      );
      return;
    }

    if (error instanceof UserCancelledError) {
      void vscode.window.showInformationMessage(
        `BC Quick Deploy cancelled.${describeRollback(rollbackResult)}`
      );
      return;
    }

    const rollbackDescription =
      error instanceof IndeterminateDeploymentError
        ? " The incremented version was kept because the remote deployment state is uncertain."
        : describeRollback(rollbackResult);

    this.output.show(true);
    if (error instanceof IndeterminateDeploymentError) {
      void vscode.window.showWarningMessage(
        `BC Quick Deploy could not determine the deployment result: ` +
          `${error.message}${rollbackDescription}`
      );
      return;
    }

    void vscode.window
      .showErrorMessage(`BC Quick Deploy failed: ${error.message}${rollbackDescription}`, SHOW_LOG)
      .then((choice) => this.handleNotificationChoice(choice));
  }

  private handleNotificationChoice(choice: string | undefined): void {
    if (choice === SHOW_LOG) {
      this.output.show();
    } else if (choice === SHOW_RESULTS) {
      void vscode.commands.executeCommand("testing.showMostRecentOutput");
    }
  }

  private async rollbackVersion(state: WorkflowState): Promise<RollbackResult> {
    if (!state.appJson || !state.versionUpdate) {
      return "not-needed";
    }

    const current = Buffer.from(await vscode.workspace.fs.readFile(state.appJson)).toString("utf8");
    if (current !== state.versionUpdate.updatedText) {
      this.log("app.json was changed during deployment; automatic version rollback was skipped.");
      return "skipped";
    }

    await vscode.workspace.fs.writeFile(
      state.appJson,
      Buffer.from(state.versionUpdate.originalText, "utf8")
    );
    this.log(`Restored app.json version ${state.versionUpdate.originalVersion}.`);
    return "restored";
  }

  private startTestRun(state: WorkflowState, request: DeployRequest): void {
    if (!state.run) {
      const items = state.targets.flatMap((target) => (target.item ? [target.item] : []));
      if (items.length > 0) {
        state.run = this.testing.createRun(items, title(request));
        state.ownsRun = true;
      }
    }
    for (const target of state.targets) {
      if (target.item) {
        state.run?.enqueued(target.item);
      }
    }
  }

  private reportTarget(
    state: WorkflowState,
    target: PlannedTarget,
    message: string,
    outcome: "failed" | "errored" | "skipped"
  ): void {
    this.appendRunOutput(state, target, message);
    if (!target.item || !state.run) {
      return;
    }
    if (outcome === "skipped") {
      state.run.skipped(target.item);
      return;
    }
    const testMessage = new vscode.TestMessage(message);
    if (target.item.uri && target.item.range) {
      testMessage.location = new vscode.Location(target.item.uri, target.item.range);
    }
    if (outcome === "failed") {
      state.run.failed(target.item, testMessage);
    } else {
      state.run.errored(target.item, testMessage);
    }
  }

  private appendRunOutput(state: WorkflowState, target: PlannedTarget, message: string): void {
    state.run?.appendOutput(`[${target.name}] ${message.replace(/\r?\n/g, "\r\n")}\r\n`, undefined, target.item);
  }

  private setActivity(state: WorkflowState, activity: string): void {
    const manifest = state.manifest;
    if (!manifest) {
      return;
    }
    for (const target of this.activeTargets(state)) {
      this.targetInfo.setActivity(manifest.id, target.configuration, activity);
    }
  }

  private activeTargets(state: WorkflowState): PlannedTarget[] {
    return state.targets.filter((target) => !target.skip);
  }

  private logTarget(target: PlannedTarget, message: string): void {
    this.log(`[${target.name}] ${message}`);
  }

  private log(message: string): void {
    this.output.appendLine(`[${new Date().toISOString()}] ${message}`);
  }
}

/** Drives the notification progress bar: phases move it forward, finished targets add their share. */
class ProgressBoard {
  private reported = 0;
  private message = "";

  public constructor(
    private readonly progress: vscode.Progress<{ message?: string; increment?: number }>
  ) {}

  public phase(message: string): void {
    this.message = message;
    this.progress.report({ message });
  }

  public advance(percent: number): void {
    if (percent > this.reported) {
      this.step(percent - this.reported);
    }
  }

  public step(increment: number): void {
    const bounded = Math.min(increment, 100 - this.reported);
    if (bounded > 0) {
      this.reported += bounded;
      this.progress.report({ message: this.message, increment: bounded });
    }
  }
}

function title(request: DeployRequest): string {
  if (!request.kind) {
    return "BC Quick Deploy: Deploy";
  }
  const suffix =
    request.selection === "multi" ? " (Multi)" : request.selection === "all" ? " (All)" : "";
  return `BC Quick Deploy: ${capitalize(request.kind)}${suffix}`;
}

function throwIfCancelled(cancellationToken: vscode.CancellationToken): void {
  if (cancellationToken.isCancellationRequested) {
    throw new UserCancelledError("BC Quick Deploy was cancelled.");
  }
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

function normalizeError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

function errorMessage(error: unknown): string {
  return normalizeError(error).message;
}

function capitalize(value: string): string {
  return value.charAt(0).toLocaleUpperCase() + value.slice(1);
}

function describeRollback(result: RollbackResult): string {
  switch (result) {
    case "restored":
      return " The original app.json version was restored.";
    case "skipped":
      return " app.json was changed independently, so automatic rollback was skipped.";
    case "not-needed":
      return "";
  }
}

function readTimeout(
  configuration: vscode.WorkspaceConfiguration,
  setting: TimeoutSetting,
  defaultSeconds: number
): number {
  const seconds = configuration.get<unknown>(setting, defaultSeconds);
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 1) {
    throw new Error(`bcQuickDeploy.${setting} must be a positive number.`);
  }
  return seconds * 1000;
}
