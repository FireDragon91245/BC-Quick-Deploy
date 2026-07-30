import { open, type FileHandle } from "node:fs/promises";

export type FileReadinessResult = "ready" | "cancelled" | "timeout";

interface ClosableFile {
  close(): Promise<void>;
}

interface FileReadinessOptions {
  timeoutMs: number;
  stablePeriodMs: number;
  pollIntervalMs: number;
  isCancelled(): boolean;
  openFile?: (filePath: string) => Promise<ClosableFile>;
}

export async function waitForStableReadWriteAccess(
  filePath: string,
  options: FileReadinessOptions
): Promise<FileReadinessResult> {
  const deadline = Date.now() + options.timeoutMs;
  const openFile = options.openFile ?? openReadWrite;
  let accessibleSince: number | undefined;

  while (Date.now() < deadline) {
    if (options.isCancelled()) {
      return "cancelled";
    }

    try {
      const handle = await openFile(filePath);
      await handle.close();
      const now = Date.now();
      accessibleSince ??= now;
      if (now - accessibleSince >= options.stablePeriodMs) {
        return "ready";
      }
    } catch (error) {
      if (!isRetriableFileAccessError(error)) {
        throw error;
      }
      accessibleSince = undefined;
    }

    await delay(Math.min(options.pollIntervalMs, Math.max(0, deadline - Date.now())));
  }

  return options.isCancelled() ? "cancelled" : "timeout";
}

async function openReadWrite(filePath: string): Promise<FileHandle> {
  return open(filePath, "r+");
}

function isRetriableFileAccessError(error: unknown): boolean {
  if (!error || typeof error !== "object" || !("code" in error)) {
    return false;
  }
  const code = (error as { code?: unknown }).code;
  return code === "EBUSY" || code === "EACCES" || code === "EPERM" || code === "ENOENT";
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
