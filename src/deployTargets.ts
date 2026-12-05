import * as vscode from "vscode";
import { parseDeployTargets, type DeployTargetEntry } from "./deployConfig";
import { readAppManifest, type AppManifest } from "./versioning";
import {
  exists,
  projectForFolder,
  readText,
  type ProjectContext
} from "./workspaceService";

export interface DiscoveredTarget extends DeployTargetEntry {
  range: vscode.Range;
}

export interface DeployProblem {
  range: vscode.Range;
  message: string;
}

export interface DiscoveredProject {
  project: ProjectContext;
  manifest?: AppManifest;
  manifestError?: string;
  deployError?: string;
  /** Every deploy.json problem with its exact location. */
  problems: DeployProblem[];
  targets: DiscoveredTarget[];
}

const RELOAD_DELAY_MS = 300;

/** Keeps the deploy targets of every workspace AL project (and their editor ranges) up to date. */
export class DeployTargetRegistry implements vscode.Disposable {
  private readonly projects = new Map<string, DiscoveredProject>();
  private readonly changeEmitter = new vscode.EventEmitter<void>();
  private readonly disposables: vscode.Disposable[] = [];
  private readonly pendingReloads = new Map<string, NodeJS.Timeout>();

  public readonly onDidChange = this.changeEmitter.event;

  public constructor() {
    for (const pattern of ["**/.vscode/deploy.json", "**/app.json"]) {
      const watcher = vscode.workspace.createFileSystemWatcher(pattern);
      const reload = (uri: vscode.Uri): void => this.scheduleReload(uri);
      this.disposables.push(
        watcher,
        watcher.onDidCreate(reload),
        watcher.onDidChange(reload),
        watcher.onDidDelete(reload)
      );
    }
    this.disposables.push(
      vscode.workspace.onDidChangeTextDocument((event) => {
        if (isProjectFile(event.document.uri)) {
          this.scheduleReload(event.document.uri);
        }
      }),
      vscode.workspace.onDidCloseTextDocument((document) => {
        if (isProjectFile(document.uri)) {
          this.scheduleReload(document.uri);
        }
      }),
      vscode.workspace.onDidChangeWorkspaceFolders(() => void this.reloadAll())
    );
  }

  public dispose(): void {
    for (const timer of this.pendingReloads.values()) {
      clearTimeout(timer);
    }
    for (const disposable of this.disposables) {
      disposable.dispose();
    }
    this.changeEmitter.dispose();
  }

  public getProjects(): DiscoveredProject[] {
    return [...this.projects.values()];
  }

  public getProject(deployJson: vscode.Uri): DiscoveredProject | undefined {
    const exact = this.projects.get(deployJson.toString());
    if (exact) {
      return exact;
    }
    // Paths can differ only in case on Windows (e.g. the drive letter).
    const fsPath = deployJson.fsPath.toLocaleLowerCase();
    return this.getProjects().find(
      (discovered) => discovered.project.deployJson.fsPath.toLocaleLowerCase() === fsPath
    );
  }

  public async reloadAll(): Promise<void> {
    const folders = vscode.workspace.workspaceFolders ?? [];
    const keep = new Set(folders.map((folder) => projectForFolder(folder).deployJson.toString()));
    for (const key of [...this.projects.keys()]) {
      if (!keep.has(key)) {
        this.projects.delete(key);
      }
    }
    await Promise.all(folders.map((folder) => this.loadFolder(folder)));
    this.changeEmitter.fire();
  }

  private scheduleReload(uri: vscode.Uri): void {
    const folder = vscode.workspace.getWorkspaceFolder(uri);
    if (!folder) {
      return;
    }
    const key = folder.uri.toString();
    const pending = this.pendingReloads.get(key);
    if (pending) {
      clearTimeout(pending);
    }
    this.pendingReloads.set(
      key,
      setTimeout(() => {
        this.pendingReloads.delete(key);
        void this.loadFolder(folder).then(() => this.changeEmitter.fire());
      }, RELOAD_DELAY_MS)
    );
  }

  private async loadFolder(folder: vscode.WorkspaceFolder): Promise<void> {
    const project = projectForFolder(folder);
    const key = project.deployJson.toString();
    try {
      if (!(await exists(project.deployJson)) || !(await exists(project.appJson))) {
        this.projects.delete(key);
        return;
      }

      const discovered: DiscoveredProject = { project, problems: [], targets: [] };
      try {
        discovered.manifest = readAppManifest(await readText(project.appJson));
      } catch (error) {
        discovered.manifestError = errorMessage(error);
      }

      const text = await readText(project.deployJson);
      const document = parseDeployTargets(text);
      discovered.deployError = document.error;
      const lineStarts = computeLineStarts(text);
      const rangeOf = (offset: number, length: number): vscode.Range =>
        new vscode.Range(positionAt(lineStarts, offset), positionAt(lineStarts, offset + length));
      discovered.targets = document.targets.map((target) => ({
        ...target,
        range: rangeOf(target.offset, target.length)
      }));
      discovered.problems = [...document.issues, ...document.targets.flatMap((target) => target.issues)].map(
        (issue) => ({ range: rangeOf(issue.offset, issue.length), message: issue.message })
      );
      this.projects.set(key, discovered);
    } catch (error) {
      this.projects.set(key, { project, deployError: errorMessage(error), problems: [], targets: [] });
    }
  }
}

function isProjectFile(uri: vscode.Uri): boolean {
  const path = uri.path.toLocaleLowerCase();
  return path.endsWith("/.vscode/deploy.json") || path.endsWith("/app.json");
}

function computeLineStarts(text: string): number[] {
  const starts = [0];
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) === 10) {
      starts.push(index + 1);
    }
  }
  return starts;
}

function positionAt(lineStarts: readonly number[], offset: number): vscode.Position {
  let low = 0;
  let high = lineStarts.length - 1;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if ((lineStarts[middle] ?? 0) <= offset) {
      low = middle;
    } else {
      high = middle - 1;
    }
  }
  return new vscode.Position(low, offset - (lineStarts[low] ?? 0));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
