import * as vscode from "vscode";
import type { AuthService } from "./authService";
import type { DeployTargetRegistry, DiscoveredProject } from "./deployTargets";
import type { TargetInfoService } from "./targetInfo";
import type { ProjectContext } from "./workspaceService";

export type DeployPackageHandler = (
  project: ProjectContext,
  targetIndices: number[],
  run: vscode.TestRun,
  cancellationToken: vscode.CancellationToken
) => Promise<void>;


/**
 * Exposes deploy targets through the Testing API so VS Code draws its green ▶ in the gutter of each
 * target in deploy.json. Running a target deploys the already built package (no build).
 */
export class DeployTestController implements vscode.Disposable {
  private readonly controller = vscode.tests.createTestController("bcQuickDeploy", "BC Quick Deploy");
  private readonly disposables: vscode.Disposable[] = [];
  private deployHandler?: DeployPackageHandler;

  public constructor(
    private readonly registry: DeployTargetRegistry,
    private readonly targetInfo: TargetInfoService,
    private readonly auth: AuthService
  ) {
    this.controller.refreshHandler = async () => {
      await this.registry.reloadAll();
    };
    this.controller.createRunProfile(
      "Deploy",
      vscode.TestRunProfileKind.Run,
      (request, token) => this.handleRun(request, token),
      true
    );
    this.disposables.push(
      this.controller,
      registry.onDidChange(() => this.sync()),
      targetInfo.onDidChange(() => this.updateDescriptions()),
      auth.onDidChange(() => this.updateDescriptions())
    );
    this.sync();
  }

  public dispose(): void {
    for (const disposable of this.disposables) {
      disposable.dispose();
    }
  }

  public setDeployHandler(handler: DeployPackageHandler): void {
    this.deployHandler = handler;
  }

  public getItem(deployJson: vscode.Uri, index: number): vscode.TestItem | undefined {
    return this.controller.items.get(deployJson.toString())?.children.get(targetId(deployJson.toString(), index));
  }

  /** Creates a run that mirrors a command-started deployment in the gutter and Test Results. */
  public createRun(items: readonly vscode.TestItem[], name: string): vscode.TestRun {
    return this.controller.createTestRun(new vscode.TestRunRequest(items), name, true);
  }

  private sync(): void {
    const roots: vscode.TestItem[] = [];
    for (const discovered of this.registry.getProjects()) {
      const deployJson = discovered.project.deployJson;
      const root = this.controller.createTestItem(
        deployJson.toString(),
        discovered.project.folder.name,
        deployJson
      );
      root.description = discovered.manifest
        ? `${discovered.manifest.name} ${discovered.manifest.version}`
        : undefined;
      const rootError = discovered.deployError ?? discovered.manifestError;
      root.error = rootError ? new vscode.MarkdownString().appendText(rootError) : undefined;

      root.children.replace(
        discovered.targets.map((target) => {
          const label = target.configuration?.name ?? `Configuration ${target.index + 1}`;
          const item = this.controller.createTestItem(targetId(deployJson.toString(), target.index), label, deployJson);
          item.range = target.range;
          item.error = target.error ? new vscode.MarkdownString().appendText(target.error) : undefined;
          return item;
        })
      );
      roots.push(root);
    }
    this.controller.items.replace(roots);
    this.updateDescriptions();
  }

  private updateDescriptions(): void {
    for (const discovered of this.registry.getProjects()) {
      const root = this.controller.items.get(discovered.project.deployJson.toString());
      for (const target of discovered.targets) {
        const item = root?.children.get(targetId(discovered.project.deployJson.toString(), target.index));
        const configuration = target.configuration;
        if (!item || !configuration) {
          continue;
        }
        const parts = [configuration.environmentName];
        const info = discovered.manifest ? this.targetInfo.get(discovered.manifest.id, configuration) : undefined;
        if (info?.kind === "loaded") {
          parts.push(info.installedVersion ? `installed ${info.installedVersion}` : "not installed");
        }
        const account = this.auth.getAccount(configuration.tenant);
        if (account) {
          parts.push(account.label);
        }
        item.description = parts.join(" · ");
      }
    }
  }

  private async handleRun(request: vscode.TestRunRequest, token: vscode.CancellationToken): Promise<void> {
    const excluded = new Set(request.exclude ?? []);
    const included = request.include?.filter((item) => !excluded.has(item));
    const leaves = included?.filter((item) => parseTargetId(item.id) !== undefined) ?? [];
    if (!included || included.length === 0 || leaves.length !== included.length) {
      // "Run All Tests" or running a whole project must never deploy to every target by accident.
      void vscode.window.showWarningMessage(
        "BC Quick Deploy deploys only explicitly chosen targets. Use the ▶ next to a target in deploy.json, " +
          'or "BC Quick Deploy: … (All)" to deploy to every target.'
      );
      return;
    }
    if (!this.deployHandler) {
      return;
    }

    const groups = new Map<string, { discovered: DiscoveredProject; indices: number[] }>();
    for (const item of leaves) {
      const data = parseTargetId(item.id) as { deployJson: string; index: number };
      const discovered = this.registry.getProject(vscode.Uri.parse(data.deployJson));
      if (!discovered) {
        continue;
      }
      const group = groups.get(data.deployJson) ?? { discovered, indices: [] };
      group.indices.push(data.index);
      groups.set(data.deployJson, group);
    }

    const run = this.controller.createTestRun(request, "Deploy", true);
    try {
      for (const { discovered, indices } of groups.values()) {
        if (token.isCancellationRequested) {
          break;
        }
        await this.deployHandler(discovered.project, indices, run, token);
      }
    } finally {
      run.end();
    }
  }
}

function targetId(deployJson: string, index: number): string {
  return `${deployJson}#${index}`;
}

/** Target IDs are `<deploy.json URI>#<index>`; URIs encode their own `#`, so the last one separates. */
function parseTargetId(id: string): { deployJson: string; index: number } | undefined {
  const separator = id.lastIndexOf("#");
  if (separator < 0) {
    return undefined;
  }
  const index = Number(id.slice(separator + 1));
  return Number.isSafeInteger(index) && index >= 0
    ? { deployJson: id.slice(0, separator), index }
    : undefined;
}
