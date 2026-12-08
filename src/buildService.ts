import * as path from "node:path";
import * as vscode from "vscode";
import { getAlPackageFailure, isSaveFailure } from "./alCommandResult";
import { UserCancelledError } from "./errors";
import type { AppManifest } from "./versioning";

/** Another extension or auto save may be writing an editor at the same time, so saving is retried. */
const SAVE_RETRY_DELAYS_MS = [500, 1_000, 2_000];

interface PackageFile {
  uri: vscode.Uri;
  name: string;
}

export class BuildService {
  public async build(
    folder: vscode.WorkspaceFolder,
    manifest: AppManifest,
    cancellationToken: vscode.CancellationToken,
    timeoutMs: number
  ): Promise<vscode.Uri> {
    await this.ensureCommandAvailable();

    for (const retryDelayMs of [...SAVE_RETRY_DELAYS_MS, undefined]) {
      const failure = await this.runPackageCommand(cancellationToken, timeoutMs);
      if (!failure) {
        break;
      }
      if (failure.toLocaleLowerCase().includes("cancel")) {
        throw new UserCancelledError("The AL build was cancelled.");
      }
      if (!isSaveFailure(failure)) {
        throw this.toBuildError(folder, failure);
      }
      if (retryDelayMs === undefined) {
        // Nothing was compiled, so existing diagnostics are unrelated to this failure.
        throw new Error(describeSaveFailure(failure));
      }
      await delay(retryDelayMs);
      if (cancellationToken.isCancellationRequested) {
        throw new UserCancelledError("BC Quick Deploy was cancelled during the AL build.");
      }
    }

    return this.waitForPackage(folder, manifest, cancellationToken);
  }

  /** Runs the AL build and returns its failure message, if any. */
  private async runPackageCommand(
    cancellationToken: vscode.CancellationToken,
    timeoutMs: number
  ): Promise<string | undefined> {
    try {
      return getAlPackageFailure(
        await waitForThenable(
          vscode.commands.executeCommand<unknown>("al.package"),
          cancellationToken,
          timeoutMs,
          `The AL build did not finish within ${Math.round(timeoutMs / 1000)} seconds.`
        )
      );
    } catch (error) {
      if (error instanceof UserCancelledError) {
        throw error;
      }
      return errorMessage(error) || "The AL build failed.";
    }
  }

  /** Finds the already built package of the manifest's current version, if any. */
  public findExistingPackage(
    folder: vscode.WorkspaceFolder,
    manifest: AppManifest
  ): Promise<vscode.Uri | undefined> {
    return this.findPackage(folder, manifest);
  }

  private async ensureCommandAvailable(): Promise<void> {
    const commands = await vscode.commands.getCommands(true);
    if (!commands.includes("al.package")) {
      throw new Error(
        'The AL build command "al.package" is unavailable. ' +
          "Ensure the Microsoft AL extension is installed and enabled."
      );
    }
  }

  private async waitForPackage(
    folder: vscode.WorkspaceFolder,
    manifest: AppManifest,
    cancellationToken: vscode.CancellationToken
  ): Promise<vscode.Uri> {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      if (cancellationToken.isCancellationRequested) {
        throw new UserCancelledError(
          "BC Quick Deploy was cancelled while waiting for the AL package."
        );
      }

      const packageUri = await this.findPackage(folder, manifest);
      if (packageUri) {
        return packageUri;
      }
      await delay(100);
    }

    throw this.toBuildError(
      folder,
      `The AL extension completed without creating an .app package for version ${manifest.version}.`
    );
  }

  private async findPackage(
    folder: vscode.WorkspaceFolder,
    manifest: AppManifest
  ): Promise<vscode.Uri | undefined> {
    const normalizedName = normalizeFileToken(manifest.name);
    const normalizedPublisher = normalizeFileToken(manifest.publisher);
    const matches = (await this.readPackageFiles(folder)).filter((packageFile) => {
      const fileName = normalizeFileToken(packageFile.name);
      return (
        packageFile.name.includes(manifest.version) &&
        fileName.includes(normalizedName) &&
        fileName.includes(normalizedPublisher)
      );
    });

    if (matches.length === 0) {
      return undefined;
    }
    if (matches.length > 1) {
      throw new Error(
        `AL build produced multiple matching .app packages for version ${manifest.version}:\n` +
          matches.map(({ uri }) => uri.fsPath).join("\n")
      );
    }
    return (matches[0] as PackageFile).uri;
  }

  private async readPackageFiles(folder: vscode.WorkspaceFolder): Promise<PackageFile[]> {
    const files: PackageFile[] = [];
    for (const packageFolder of this.getPackageFolders(folder)) {
      let entries: [string, vscode.FileType][];
      try {
        entries = await vscode.workspace.fs.readDirectory(packageFolder);
      } catch (error) {
        if (isFileNotFound(error)) {
          continue;
        }
        throw error;
      }

      for (const [name, type] of entries) {
        if (type === vscode.FileType.File && name.toLocaleLowerCase().endsWith(".app")) {
          files.push({
            uri: vscode.Uri.joinPath(packageFolder, name),
            name
          });
        }
      }
    }
    return files;
  }

  private getPackageFolders(folder: vscode.WorkspaceFolder): vscode.Uri[] {
    const folders = new Map<string, vscode.Uri>([[folder.uri.fsPath, folder.uri]]);
    const compilationOptions = vscode.workspace
      .getConfiguration("al", folder.uri)
      .get<{ outFolder?: unknown }>("compilationOptions");
    const outFolder = compilationOptions?.outFolder;
    if (typeof outFolder === "string" && outFolder.trim().length > 0) {
      const outUri = path.isAbsolute(outFolder)
        ? vscode.Uri.file(outFolder)
        : vscode.Uri.joinPath(folder.uri, outFolder);
      folders.set(outUri.fsPath, outUri);
    }
    return [...folders.values()];
  }

  private getAlErrors(
    folder: vscode.WorkspaceFolder
  ): Array<{ file: string; line: number; message: string }> {
    const errors: Array<{ file: string; line: number; message: string }> = [];
    for (const [uri, diagnostics] of vscode.languages.getDiagnostics()) {
      if (!isWithinFolder(uri, folder)) {
        continue;
      }
      for (const diagnostic of diagnostics) {
        if (diagnostic.severity === vscode.DiagnosticSeverity.Error) {
          errors.push({
            file: path.relative(folder.uri.fsPath, uri.fsPath),
            line: diagnostic.range.start.line + 1,
            message: diagnostic.message
          });
        }
      }
    }
    return errors;
  }

  private toBuildError(folder: vscode.WorkspaceFolder, message: string): Error {
    const diagnostics = this.getAlErrors(folder);
    return new Error(diagnostics.length > 0 ? `${message}\n${formatDiagnostics(diagnostics)}` : message);
  }
}

function waitForThenable<T>(
  thenable: Thenable<T>,
  cancellationToken: vscode.CancellationToken,
  timeoutMs: number,
  timeoutMessage: string
): Promise<T> {
  if (cancellationToken.isCancellationRequested) {
    return Promise.reject(
      new UserCancelledError("BC Quick Deploy was cancelled during the AL build.")
    );
  }

  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const resources: {
      timeout?: NodeJS.Timeout;
      cancellation?: vscode.Disposable;
    } = {};
    const finish = (callback: () => void): void => {
      if (settled) {
        return;
      }
      settled = true;
      if (resources.timeout) {
        clearTimeout(resources.timeout);
      }
      resources.cancellation?.dispose();
      callback();
    };
    resources.timeout = setTimeout(() => {
      finish(() => reject(new Error(timeoutMessage)));
    }, timeoutMs);
    resources.cancellation = cancellationToken.onCancellationRequested(() => {
      finish(() => reject(new UserCancelledError("BC Quick Deploy was cancelled during the AL build.")));
    });

    Promise.resolve(thenable).then(
      (value) => finish(() => resolve(value)),
      (error: unknown) => finish(() => reject(normalizeError(error)))
    );
  });
}

function describeSaveFailure(message: string): string {
  const unsaved = vscode.workspace.textDocuments
    .filter((document) => document.isDirty)
    .map((document) => vscode.workspace.asRelativePath(document.uri));
  return unsaved.length > 0 ? `${message}: ${unsaved.join(", ")}.` : `${message}.`;
}

function normalizeFileToken(value: string): string {
  return value.toLocaleLowerCase().replace(/[^a-z0-9]/g, "");
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function isWithinFolder(uri: vscode.Uri, folder: vscode.WorkspaceFolder): boolean {
  if (uri.scheme !== "file") {
    return false;
  }
  const relativePath = path.relative(folder.uri.fsPath, uri.fsPath);
  return relativePath === "" || (!relativePath.startsWith("..") && !path.isAbsolute(relativePath));
}

function formatDiagnostics(
  diagnostics: ReadonlyArray<{ file: string; line: number; message: string }>
): string {
  return diagnostics
    .slice(0, 5)
    .map((diagnostic) => `${diagnostic.file}:${diagnostic.line} ${diagnostic.message}`)
    .join("\n");
}

function isFileNotFound(error: unknown): boolean {
  return error instanceof vscode.FileSystemError && error.code === "FileNotFound";
}

function normalizeError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

function errorMessage(error: unknown): string {
  return normalizeError(error).message;
}
