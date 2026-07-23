import * as vscode from "vscode";
import { AuthService } from "./authService";
import { BusinessCentralApiClient } from "./bcApiClient";
import { BuildService } from "./buildService";
import { toAutomationSchemaSyncMode } from "./deployConfig";
import { IndeterminateDeploymentError, UserCancelledError } from "./errors";
import { updateAppManifest, type IncrementKind, type VersionUpdate } from "./versioning";
import { WorkspaceService } from "./workspaceService";
import { XliffService } from "./xliffService";

interface WorkflowState {
  appJson?: vscode.Uri;
  versionUpdate?: VersionUpdate;
}

interface WorkflowResult {
  appName: string;
  version: string;
  environment: string;
  company: string;
}

type RollbackResult = "not-needed" | "restored" | "skipped";
type TimeoutSetting =
  | "buildTimeoutSeconds"
  | "xliffTimeoutSeconds"
  | "deploymentTimeoutSeconds";

export class QuickDeployWorkflow {
  private running = false;

  public constructor(
    private readonly output: vscode.OutputChannel,
    private readonly workspaceService = new WorkspaceService(),
    private readonly buildService = new BuildService(),
    private readonly xliffService = new XliffService()
  ) {}

  public async run(kind: IncrementKind): Promise<void> {
    if (this.running) {
      await vscode.window.showWarningMessage("BC Quick Deploy is already running.");
      return;
    }

    this.running = true;
    const state: WorkflowState = {};
    try {
      const result = await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: `BC Quick Deploy: ${capitalize(kind)}`,
          cancellable: true
        },
        (progress, cancellationToken) =>
          this.execute(kind, state, progress, cancellationToken)
      );

      await vscode.window.showInformationMessage(
        `${result.appName} ${result.version} deployed to ${result.environment} / ${result.company}.`
      );
    } catch (error) {
      await this.handleFailure(normalizeError(error), state);
    } finally {
      this.running = false;
    }
  }

  private async execute(
    kind: IncrementKind,
    state: WorkflowState,
    progress: vscode.Progress<{ message?: string; increment?: number }>,
    cancellationToken: vscode.CancellationToken
  ): Promise<WorkflowResult> {
    const abortController = new AbortController();
    const cancellationSubscription = cancellationToken.onCancellationRequested(() => {
      abortController.abort();
    });

    try {
      progress.report({ message: "Selecting project and deployment target..." });
      this.throwIfCancelled(cancellationToken);
      const project = await this.workspaceService.selectProject(cancellationToken);
      const deployment = await this.workspaceService.selectDeployment(
        project,
        cancellationToken
      );
      state.appJson = project.appJson;

      progress.report({ message: "Signing in to Business Central..." });
      const accessToken = await new AuthService().getAccessToken(
        deployment.tenant,
        cancellationToken
      );
      this.throwIfCancelled(cancellationToken);

      const apiClient = new BusinessCentralApiClient(accessToken);
      const companies = await apiClient.listCompanies(
        deployment.tenant,
        deployment.environmentName,
        abortController.signal
      );
      const company = apiClient.resolveCompany(companies, deployment.startupCompany);

      progress.report({ message: "Incrementing app.json version..." });
      const appJsonBytes = await vscode.workspace.fs.readFile(project.appJson);
      state.versionUpdate = updateAppManifest(Buffer.from(appJsonBytes).toString("utf8"), kind);
      await vscode.workspace.fs.writeFile(
        project.appJson,
        Buffer.from(state.versionUpdate.updatedText, "utf8")
      );
      this.log(
        `${state.versionUpdate.manifest.name}: ` +
          `${state.versionUpdate.originalVersion} -> ${state.versionUpdate.newVersion}`
      );

      const configuration = vscode.workspace.getConfiguration("bcQuickDeploy");
      const buildTimeoutMs = readTimeout(configuration, "buildTimeoutSeconds", 180);
      const xliffTimeoutMs = readTimeout(configuration, "xliffTimeoutSeconds", 120);

      progress.report({ message: "Running first AL build..." });
      await this.buildService.build(
        project.folder,
        state.versionUpdate.manifest,
        cancellationToken,
        buildTimeoutMs
      );

      progress.report({ message: "Synchronizing XLIFF translations..." });
      await this.xliffService.synchronize(
        project.folder,
        cancellationToken,
        xliffTimeoutMs
      );

      progress.report({ message: "Running final AL build..." });
      const packageUri = await this.buildService.build(
        project.folder,
        state.versionUpdate.manifest,
        cancellationToken,
        buildTimeoutMs
      );
      const packageBytes = await vscode.workspace.fs.readFile(packageUri);
      this.log(`Package: ${packageUri.fsPath}`);

      progress.report({ message: `Deploying to ${deployment.environmentName}...` });
      const deploymentTimeoutMs = readTimeout(
        configuration,
        "deploymentTimeoutSeconds",
        600
      );
      const deploymentResult = await apiClient.deploy(
        {
          tenant: deployment.tenant,
          environmentName: deployment.environmentName,
          companyId: company.id,
          schemaSyncMode: toAutomationSchemaSyncMode(deployment.schemaUpdateMode)
        },
        state.versionUpdate.manifest,
        packageBytes,
        {
          timeoutMs: deploymentTimeoutMs,
          signal: abortController.signal,
          onStatus: (status) => {
            progress.report({
              message: `Deploying to ${deployment.environmentName}: ${status}`
            });
          }
        }
      );
      this.log(`Deployment ${deploymentResult.operationId}: ${deploymentResult.status}`);

      return {
        appName: state.versionUpdate.manifest.name,
        version: state.versionUpdate.newVersion,
        environment: deployment.environmentName,
        company: company.displayName
      };
    } finally {
      cancellationSubscription.dispose();
    }
  }

  private async handleFailure(error: Error, state: WorkflowState): Promise<void> {
    this.log(`${error.name}: ${error.message}`);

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
      await vscode.window.showErrorMessage(
        `BC Quick Deploy failed: ${error.message} ` +
          `Additionally, app.json rollback failed: ${normalizedRollbackError.message}`
      );
      return;
    }

    if (error instanceof UserCancelledError) {
      await vscode.window.showInformationMessage(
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
      await vscode.window.showWarningMessage(
        `BC Quick Deploy could not determine the deployment result: ` +
          `${error.message}${rollbackDescription}`
      );
      return;
    }

    await vscode.window.showErrorMessage(
      `BC Quick Deploy failed: ${error.message}${rollbackDescription}`
    );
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

  private throwIfCancelled(cancellationToken: vscode.CancellationToken): void {
    if (cancellationToken.isCancellationRequested) {
      throw new UserCancelledError("BC Quick Deploy was cancelled.");
    }
  }

  private log(message: string): void {
    this.output.appendLine(`[${new Date().toISOString()}] ${message}`);
  }
}

function normalizeError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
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
