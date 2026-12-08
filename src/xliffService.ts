import * as path from "node:path";
import * as vscode from "vscode";
import { UserCancelledError } from "./errors";
import { waitForStableReadWriteAccess } from "./fileReadiness";
import { waitForQuietPeriod } from "./quietPeriod";

const FILE_READY_POLL_INTERVAL_MS = 50;
const FILE_READY_STABLE_PERIOD_MS = 250;
const EDITOR_QUIET_PERIOD_MS = 1_000;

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
    const saved = new Promise<vscode.Uri>((resolve, reject) => {
      disposable = vscode.workspace.onDidSaveTextDocument((document) => {
        if (isXliffFile(document.uri, folder)) {
          cleanup();
          resolve(document.uri);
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

    let editorActivity = false;
    const trackActivity = (document: vscode.TextDocument): void => {
      editorActivity ||= isXliffFile(document.uri, folder);
    };
    const activityListeners = vscode.Disposable.from(
      vscode.workspace.onDidChangeTextDocument((event) => trackActivity(event.document)),
      vscode.workspace.onDidSaveTextDocument(trackActivity)
    );

    try {
      // XLIFF Sync 1.6.1 returns before its internal async work finishes, so the
      // file-save event identifies the updated file while the command promise still
      // captures immediate command invocation failures.
      const [, savedUri] = await Promise.all([
        Promise.resolve(vscode.commands.executeCommand("xliffSync.synchronizeFile")),
        saved
      ]);

      // Its translation checks (xliffSync.autoCheck*) then rewrite and save the file a second
      // time. The final AL build saves all editors, which fails while that is in progress.
      const editors = await waitForQuietPeriod({
        timeoutMs,
        quietPeriodMs: EDITOR_QUIET_PERIOD_MS,
        pollIntervalMs: FILE_READY_POLL_INTERVAL_MS,
        isBusy: () => {
          const busy =
            editorActivity ||
            vscode.workspace.textDocuments.some(
              (document) => document.isDirty && isXliffFile(document.uri, folder)
            );
          editorActivity = false;
          return busy;
        },
        isCancelled: () => cancellationToken.isCancellationRequested
      });
      if (editors === "cancelled") {
        throw new UserCancelledError(
          "BC Quick Deploy was cancelled while waiting for XLIFF Sync to finish."
        );
      }
      if (editors === "timeout") {
        throw new Error(
          `XLIFF Sync did not finish updating the translation files within ${Math.round(timeoutMs / 1000)} seconds.`
        );
      }

      const readiness = await waitForStableReadWriteAccess(savedUri.fsPath, {
        timeoutMs,
        stablePeriodMs: FILE_READY_STABLE_PERIOD_MS,
        pollIntervalMs: FILE_READY_POLL_INTERVAL_MS,
        isCancelled: () => cancellationToken.isCancellationRequested
      });
      if (readiness === "cancelled") {
        throw new UserCancelledError(
          "BC Quick Deploy was cancelled while waiting for the synchronized XLIFF file."
        );
      }
      if (readiness === "timeout") {
        throw new Error(
          `The synchronized XLIFF file did not become available for the final AL build within ` +
            `${Math.round(timeoutMs / 1000)} seconds: ${savedUri.fsPath}`
        );
      }
    } finally {
      activityListeners.dispose();
      cleanup();
    }
  }
}

function isXliffFile(uri: vscode.Uri, folder: vscode.WorkspaceFolder): boolean {
  const filePath = uri.fsPath.toLocaleLowerCase();
  return isWithinFolder(uri, folder) && [".xlf", ".xlf2"].some((extension) => filePath.endsWith(extension));
}

function isWithinFolder(uri: vscode.Uri, folder: vscode.WorkspaceFolder): boolean {
  if (uri.scheme !== "file") {
    return false;
  }
  const relativePath = path.relative(folder.uri.fsPath, uri.fsPath);
  return relativePath === "" || (!relativePath.startsWith("..") && !path.isAbsolute(relativePath));
}
