import * as path from "node:path";
import * as vscode from "vscode";
import {
  deploymentDescription,
  deploymentLabel,
  parseDeployFile,
  type DeploymentConfiguration
} from "./deployConfig";
import { UserCancelledError } from "./errors";

export interface ProjectContext {
  folder: vscode.WorkspaceFolder;
  appJson: vscode.Uri;
  deployJson: vscode.Uri;
}

export class WorkspaceService {
  public async selectProject(
    cancellationToken?: vscode.CancellationToken
  ): Promise<ProjectContext> {
    const folders = vscode.workspace.workspaceFolders ?? [];
    const eligible: ProjectContext[] = [];
    for (const folder of folders) {
      const appJson = vscode.Uri.joinPath(folder.uri, "app.json");
      if (await exists(appJson)) {
        eligible.push({
          folder,
          appJson,
          deployJson: vscode.Uri.joinPath(folder.uri, ".vscode", "deploy.json")
        });
      }
    }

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

  public async selectDeployment(
    project: ProjectContext,
    cancellationToken?: vscode.CancellationToken
  ): Promise<DeploymentConfiguration> {
    let bytes: Uint8Array;
    try {
      bytes = await vscode.workspace.fs.readFile(project.deployJson);
    } catch (error) {
      if (isFileNotFound(error)) {
        throw new Error(`Deployment configuration not found: ${project.deployJson.fsPath}`);
      }
      throw new Error(
        `Cannot read deployment configuration ${project.deployJson.fsPath}: ${errorMessage(error)}`
      );
    }

    const configurations = parseDeployFile(Buffer.from(bytes).toString("utf8"));
    if (configurations.length === 1) {
      return configurations[0] as DeploymentConfiguration;
    }

    const selected = await vscode.window.showQuickPick(
      configurations.map((configuration) => ({
        label: deploymentLabel(configuration),
        description: deploymentDescription(configuration),
        configuration
      })),
      { placeHolder: "Select the Business Central deployment target" },
      cancellationToken
    );
    if (!selected) {
      throw new UserCancelledError();
    }
    return selected.configuration;
  }
}

async function exists(uri: vscode.Uri): Promise<boolean> {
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

function isFileNotFound(error: unknown): boolean {
  return error instanceof vscode.FileSystemError && error.code === "FileNotFound";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
