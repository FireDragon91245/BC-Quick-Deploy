import * as path from "node:path";
import * as vscode from "vscode";
import { UserCancelledError } from "./errors";

export class XliffService {
  public async synchronize(
    folder: vscode.WorkspaceFolder,
    cancellationToken: vscode.CancellationToken,
    timeoutMs: number
  ): Promise<void> {
    const commands = await vscode.commands.getCommands(true);
    if (!commands.includes("xliffSync.synchronizeFile")) {
      throw new Error(
        'The XLIFF Sync command "xliffSync.synchronizeFile" is unavailable. Ensure XLIFF Sync is installed and enabled.'
      );
    }

    let timeout: NodeJS.Timeout | undefined;
    let disposable: vscode.Disposable | undefined;
    let cancellationDisposable: vscode.Disposable | undefined;
    const cleanup = (): void => {
      if (timeout) {
        clearTimeout(timeout);
      }
      disposable?.dispose();
      cancellationDisposable?.dispose();
    };
    const saved = new Promise<void>((resolve, reject) => {
      disposable = vscode.workspace.onDidSaveTextDocument((document) => {
        if (
          isWithinFolder(document.uri, folder) &&
          [".xlf", ".xlf2"].some((extension) => document.uri.fsPath.toLocaleLowerCase().endsWith(extension))
        ) {
          cleanup();
          resolve();
        }
      });
      cancellationDisposable = cancellationToken.onCancellationRequested(() => {
        cleanup();
        reject(new UserCancelledError("BC Quick Deploy was cancelled during XLIFF synchronization."));
      });
      timeout = setTimeout(() => {
        cleanup();
        reject(
          new Error(
            `XLIFF Sync did not save a translation file within ${Math.round(timeoutMs / 1000)} seconds. ` +
              "Select a target file when prompted and check the XLIFF Sync output."
          )
        );
      }, timeoutMs);
    });

    try {
      // XLIFF Sync 1.6.1 returns before its internal async work finishes, so the
      // file-save event is the completion signal while the command promise still
      // captures immediate command invocation failures.
      await Promise.all([
        Promise.resolve(vscode.commands.executeCommand("xliffSync.synchronizeFile")),
        saved
      ]);
    } finally {
      cleanup();
    }
  }
}

function isWithinFolder(uri: vscode.Uri, folder: vscode.WorkspaceFolder): boolean {
  if (uri.scheme !== "file") {
    return false;
  }
  const relativePath = path.relative(folder.uri.fsPath, uri.fsPath);
  return relativePath === "" || (!relativePath.startsWith("..") && !path.isAbsolute(relativePath));
}
