import * as path from "node:path";
import * as vscode from "vscode";
import { parseDeployFile, type DeploymentConfiguration } from "./deployConfig";
import { UserCancelledError } from "./errors";
import { readAppManifest, type AppManifest } from "./versioning";

export interface ProjectContext {
  folder: vscode.WorkspaceFolder;
  appJson: vscode.Uri;
  deployJson: vscode.Uri;
}

export function projectForFolder(folder: vscode.WorkspaceFolder): ProjectContext {
  return {
    folder,
    appJson: vscode.Uri.joinPath(folder.uri, "app.json"),
    deployJson: vscode.Uri.joinPath(folder.uri, ".vscode", "deploy.json")
  };
}

export class WorkspaceService {
  public async findProjects(): Promise<ProjectContext[]> {
    const eligible: ProjectContext[] = [];
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      const project = projectForFolder(folder);
      if (await exists(project.appJson)) {
        eligible.push(project);
      }
    }
    return eligible;
  }

  public async selectProject(
    cancellationToken?: vscode.CancellationToken
  ): Promise<ProjectContext> {
    const eligible = await this.findProjects();
    if (eligible.length === 0) {
      throw new Error("No workspace folder containing app.json is open.");
    }

    const activeUri = vscode.window.activeTextEditor?.document.uri;
    const activeProject = activeUri
      ? eligible.find((project) => isWithinFolder(activeUri, project.folder))
      : undefined;
    if (activeProject) {
      return activeProject;
    }
    if (eligible.length === 1) {
      return eligible[0] as ProjectContext;
    }

    const selected = await vscode.window.showQuickPick(
      eligible.map((project) => ({
        label: project.folder.name,
        description: project.folder.uri.fsPath,
        project
      })),
      { placeHolder: "Select the AL project to deploy" },
      cancellationToken
    );
    if (!selected) {
      throw new UserCancelledError();
    }
    return selected.project;
  }

  /** Reads app.json from disk, which is what the AL build packages. */
  public async readManifest(project: ProjectContext): Promise<AppManifest> {
    return readAppManifest(Buffer.from(await vscode.workspace.fs.readFile(project.appJson)).toString("utf8"));
  }

  public async readDeployConfigurations(project: ProjectContext): Promise<DeploymentConfiguration[]> {
    let text: string;
    try {
      text = await readText(project.deployJson);
    } catch (error) {
      if (isFileNotFound(error)) {
        throw new Error(`Deployment configuration not found: ${project.deployJson.fsPath}`);
      }
      throw new Error(
        `Cannot read deployment configuration ${project.deployJson.fsPath}: ${errorMessage(error)}`
      );
    }
    return parseDeployFile(text);
  }
}

/** Reads a file, preferring the (possibly unsaved) editor contents when it is open. */
export async function readText(uri: vscode.Uri): Promise<string> {
  const document = vscode.workspace.textDocuments.find(
    (candidate) => candidate.uri.toString() === uri.toString()
  );
  if (document) {
    return document.getText();
  }
  return Buffer.from(await vscode.workspace.fs.readFile(uri)).toString("utf8");
}

export async function exists(uri: vscode.Uri): Promise<boolean> {
  try {
    await vscode.workspace.fs.stat(uri);
    return true;
  } catch (error) {
    if (isFileNotFound(error)) {
      return false;
    }
    throw error;
  }
}

function isWithinFolder(uri: vscode.Uri, folder: vscode.WorkspaceFolder): boolean {
  if (uri.scheme !== "file") {
    return false;
  }
  const relativePath = path.relative(folder.uri.fsPath, uri.fsPath);
  return relativePath === "" || (!relativePath.startsWith("..") && !path.isAbsolute(relativePath));
}

export function isFileNotFound(error: unknown): boolean {
  return error instanceof vscode.FileSystemError && error.code === "FileNotFound";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
