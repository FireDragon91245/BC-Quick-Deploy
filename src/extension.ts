import * as vscode from "vscode";
import { AuthService } from "./authService";
import {
  DeployCodeLensProvider,
  DeployDiagnostics,
  REFRESH_TARGET_COMMAND,
  SELECT_ACCOUNT_COMMAND,
  SHOW_OUTPUT_COMMAND,
  SIGN_IN_COMMAND
} from "./codeLens";
import type { DeploymentConfiguration } from "./deployConfig";
import { DeployTargetRegistry } from "./deployTargets";
import { UserCancelledError } from "./errors";
import { TargetInfoService } from "./targetInfo";
import { DeployTestController } from "./testController";
import type { IncrementKind } from "./versioning";
import { QuickDeployWorkflow, type TargetSelectionMode } from "./workflow";

const INCREMENT_KINDS: readonly IncrementKind[] = ["build", "patch", "minor", "major"];
const SELECTION_MODES: ReadonlyArray<readonly [TargetSelectionMode, string]> = [
  ["single", ""],
  ["multi", "Multi"],
  ["all", "All"]
];

export function activate(context: vscode.ExtensionContext): void {
  const output = vscode.window.createOutputChannel("BC Quick Deploy");
  const log = (message: string): void => output.appendLine(`[${new Date().toISOString()}] ${message}`);
  const auth = new AuthService(context.globalState);
  const targetInfo = new TargetInfoService(auth, log);
  const registry = new DeployTargetRegistry();
  const testing = new DeployTestController(registry, targetInfo, auth);
  const codeLens = new DeployCodeLensProvider(registry, targetInfo, auth);
  const workflow = new QuickDeployWorkflow(output, auth, targetInfo, testing);
  testing.setDeployHandler((project, indices, testRun, cancellationToken) =>
    workflow.run({ selection: { project, indices }, testRun, cancellationToken })
  );
  context.subscriptions.push(
    output,
    auth,
    targetInfo,
    registry,
    testing,
    codeLens,
    new DeployDiagnostics(registry),
    vscode.languages.registerCodeLensProvider({ pattern: "**/.vscode/deploy.json" }, codeLens)
  );

  // bcQuickDeploy.patch, bcQuickDeploy.patchMulti, bcQuickDeploy.patchAll, ...
  for (const [mode, suffix] of SELECTION_MODES) {
    for (const kind of INCREMENT_KINDS) {
      context.subscriptions.push(
        vscode.commands.registerCommand(`bcQuickDeploy.${kind}${suffix}`, async () => {
          await workflow.run({ kind, selection: mode });
        })
      );
    }
  }

  context.subscriptions.push(
    vscode.commands.registerCommand(
      SELECT_ACCOUNT_COMMAND,
      async (tenant?: string, clientId?: string) => {
        try {
          const target = tenant && clientId ? { tenant, clientId } : await pickTenant(registry);
          if (target) {
            const account = await auth.selectAccount(target.tenant, target.clientId);
            void vscode.window.showInformationMessage(
              `BC Quick Deploy uses ${account.label} for tenant ${target.tenant}.`
            );
          }
        } catch (error) {
          if (!(error instanceof UserCancelledError)) {
            void vscode.window.showErrorMessage(
              `Microsoft account selection failed: ${error instanceof Error ? error.message : String(error)}`
            );
          }
        }
      }
    ),
    vscode.commands.registerCommand(
      REFRESH_TARGET_COMMAND,
      async (appId: string, configuration: DeploymentConfiguration) => {
        await targetInfo.refresh(appId, configuration);
      }
    ),
    vscode.commands.registerCommand(
      SIGN_IN_COMMAND,
      async (appId: string, configuration: DeploymentConfiguration) => {
        const cancellation = new vscode.CancellationTokenSource();
        try {
          await auth.getAccessToken(configuration.tenant, configuration.clientID, cancellation.token);
          await targetInfo.refresh(appId, configuration);
        } catch (error) {
          if (!(error instanceof UserCancelledError)) {
            void vscode.window.showErrorMessage(
              `Microsoft sign-in failed: ${error instanceof Error ? error.message : String(error)}`
            );
          }
        } finally {
          cancellation.dispose();
        }
      }
    ),
    vscode.commands.registerCommand(SHOW_OUTPUT_COMMAND, () => output.show())
  );

  void registry.reloadAll();
}

export function deactivate(): void {}

async function pickTenant(
  registry: DeployTargetRegistry
): Promise<{ tenant: string; clientId: string } | undefined> {
  const tenants = new Map<string, { tenant: string; clientId: string; targets: string[] }>();
  for (const project of registry.getProjects()) {
    for (const target of project.targets) {
      const configuration = target.configuration;
      if (!configuration) {
        continue;
      }
      const key = configuration.tenant.toLocaleLowerCase();
      const entry = tenants.get(key) ?? { tenant: configuration.tenant, clientId: configuration.clientID, targets: [] };
      entry.targets.push(configuration.name);
      tenants.set(key, entry);
    }
  }
  if (tenants.size === 0) {
    void vscode.window.showWarningMessage(
      "No valid deploy targets were found in .vscode/deploy.json. Check the Problems panel for errors."
    );
    return undefined;
  }

  const selected = await vscode.window.showQuickPick(
    [...tenants.values()].map((entry) => ({
      label: entry.tenant,
      description: entry.targets.join(", "),
      entry
    })),
    { placeHolder: "Select the tenant whose Microsoft account should change" }
  );
  return selected?.entry;
}
