import * as vscode from "vscode";
import type { AuthService } from "./authService";
import type { DeploymentConfiguration } from "./deployConfig";
import type { DeployTargetRegistry } from "./deployTargets";
import type { TargetInfoService } from "./targetInfo";
import { compareVersions, type AppManifest } from "./versioning";

export const SELECT_ACCOUNT_COMMAND = "bcQuickDeploy.selectAccount";
export const REFRESH_TARGET_COMMAND = "bcQuickDeploy.refreshTargetInfo";
export const SHOW_OUTPUT_COMMAND = "bcQuickDeploy.showOutput";
export const SIGN_IN_COMMAND = "bcQuickDeploy.signIn";

/** Shows the installed version and the tenant's Microsoft account above each deploy target. */
export class DeployCodeLensProvider implements vscode.CodeLensProvider, vscode.Disposable {
  private readonly changeEmitter = new vscode.EventEmitter<void>();
  private readonly disposables: vscode.Disposable[];

  public readonly onDidChangeCodeLenses = this.changeEmitter.event;

  public constructor(
    private readonly registry: DeployTargetRegistry,
    private readonly targetInfo: TargetInfoService,
    private readonly auth: AuthService
  ) {
    const fire = (): void => this.changeEmitter.fire();
    this.disposables = [
      registry.onDidChange(fire),
      targetInfo.onDidChange(fire),
      auth.onDidChange(fire),
      this.changeEmitter
    ];
  }

  public dispose(): void {
    for (const disposable of this.disposables) {
      disposable.dispose();
    }
  }

  public provideCodeLenses(document: vscode.TextDocument): vscode.CodeLens[] {
    const discovered = this.registry.getProject(document.uri);
    if (!discovered) {
      return [];
    }

    const lenses: vscode.CodeLens[] = [];
    if (discovered.deployError) {
      lenses.push(errorLens(new vscode.Range(0, 0, 0, 0), discovered.deployError.split("\n")));
    }
    for (const target of discovered.targets) {
      const configuration = target.configuration;
      const range = new vscode.Range(target.range.start, target.range.start);
      if (!configuration) {
        lenses.push(errorLens(range, target.issues.map((issue) => issue.message)));
        continue;
      }
      lenses.push(
        new vscode.CodeLens(range, this.versionCommand(discovered.manifest, discovered.manifestError, configuration)),
        new vscode.CodeLens(range, this.accountCommand(configuration))
      );
    }
    return lenses;
  }

  private versionCommand(
    manifest: AppManifest | undefined,
    manifestError: string | undefined,
    configuration: DeploymentConfiguration
  ): vscode.Command {
    if (!manifest) {
      return {
        title: "$(warning) app.json is invalid",
        tooltip: manifestError,
        command: SHOW_OUTPUT_COMMAND
      };
    }

    const activity = this.targetInfo.getActivity(manifest.id, configuration);
    if (activity) {
      return { title: `$(sync~spin) ${activity}`, command: SHOW_OUTPUT_COMMAND };
    }

    this.targetInfo.ensure(manifest.id, configuration);
    const refresh = {
      command: REFRESH_TARGET_COMMAND,
      arguments: [manifest.id, configuration]
    };
    const info = this.targetInfo.get(manifest.id, configuration);
    switch (info?.kind) {
      case undefined:
      case "loading":
        return { title: "$(sync~spin) Checking installed version…", ...refresh };
      case "signed-out":
        return {
          title: "$(cloud) Sign in to see the installed version",
          command: SIGN_IN_COMMAND,
          arguments: [manifest.id, configuration]
        };
      case "error":
        return {
          title: "$(warning) Installed version unavailable",
          tooltip: `${info.message}\n\nClick to retry.`,
          ...refresh
        };
      case "loaded":
        return {
          title: formatInstalled(info.installedVersion, manifest.version),
          tooltip: `${configuration.environmentName} (${configuration.environmentType}) · tenant ${configuration.tenant}\n` +
            `▶ in the gutter deploys the built package ${manifest.version} without building.\nClick to refresh.`,
          ...refresh
        };
    }
  }

  private accountCommand(configuration: DeploymentConfiguration): vscode.Command {
    const account = this.auth.getAccount(configuration.tenant);
    return {
      title: account ? `$(account) ${account.label}` : "$(account) Select account",
      tooltip: `Microsoft account for tenant ${configuration.tenant} (shared by all targets of this tenant). Click to change.`,
      command: SELECT_ACCOUNT_COMMAND,
      arguments: [configuration.tenant, configuration.clientID]
    };
  }
}

function errorLens(range: vscode.Range, messages: readonly string[]): vscode.CodeLens {
  const [first = "Invalid deploy target."] = messages;
  return new vscode.CodeLens(range, {
    title:
      messages.length > 1
        ? `$(error) ${messages.length} problems: ${first} …`
        : `$(error) ${first}`,
    tooltip: messages.join("\n"),
    command: "workbench.actions.view.problems"
  });
}

/** Mirrors deploy.json errors as diagnostics so they show as squiggles and in the Problems panel. */
export class DeployDiagnostics implements vscode.Disposable {
  private readonly collection = vscode.languages.createDiagnosticCollection("BC Quick Deploy");
  private readonly subscription: vscode.Disposable;

  public constructor(private readonly registry: DeployTargetRegistry) {
    this.subscription = registry.onDidChange(() => this.update());
    this.update();
  }

  public dispose(): void {
    this.subscription.dispose();
    this.collection.dispose();
  }

  private update(): void {
    this.collection.clear();
    for (const discovered of this.registry.getProjects()) {
      const diagnostics = discovered.problems.map((problem) => diagnostic(problem.range, problem.message));
      if (discovered.problems.length === 0 && discovered.deployError) {
        // Unexpected failures (e.g. the file could not be read) have no location.
        diagnostics.push(diagnostic(new vscode.Range(0, 0, 0, 1), discovered.deployError));
      }
      if (discovered.manifestError) {
        diagnostics.push(diagnostic(new vscode.Range(0, 0, 0, 1), `app.json: ${discovered.manifestError}`));
      }
      this.collection.set(discovered.project.deployJson, diagnostics);
    }
  }
}

function diagnostic(range: vscode.Range, message: string): vscode.Diagnostic {
  const result = new vscode.Diagnostic(range, message, vscode.DiagnosticSeverity.Error);
  result.source = "BC Quick Deploy";
  return result;
}

function formatInstalled(installedVersion: string | undefined, localVersion: string): string {
  if (!installedVersion) {
    return `$(cloud) Not installed · app.json ${localVersion}`;
  }
  const comparison = safeCompare(installedVersion, localVersion);
  if (comparison === 0) {
    return `$(pass) Installed ${installedVersion} · up to date`;
  }
  if (comparison !== undefined && comparison > 0) {
    return `$(warning) Installed ${installedVersion} · newer than app.json ${localVersion}`;
  }
  return `$(cloud) Installed ${installedVersion} · app.json ${localVersion}`;
}

function safeCompare(left: string, right: string): number | undefined {
  try {
    return compareVersions(left, right);
  } catch {
    return undefined;
  }
}
