export function getAlPackageFailure(result: unknown): string | undefined {
  if (result === undefined) {
    return undefined;
  }
  if (!isRecord(result) || typeof result.success !== "boolean") {
    throw new Error("The AL extension returned an invalid result for the al.package command.");
  }
  if (result.success) {
    return undefined;
  }
  return typeof result.error === "string" && result.error.trim().length > 0
    ? result.error
    : "The AL extension reported that the build failed.";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The AL extension saves all editors before compiling and gives up when a save was interrupted. */
export function isSaveFailure(message: string): boolean {
  return message.includes("Not all files could be saved");
}
