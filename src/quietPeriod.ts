export type QuietPeriodResult = "quiet" | "cancelled" | "timeout";

interface QuietPeriodOptions {
  timeoutMs: number;
  quietPeriodMs: number;
  pollIntervalMs: number;
  /** Reports whether there was activity since the previous call. */
  isBusy(): boolean;
  isCancelled(): boolean;
}

/**
 * Waits until no activity was observed for the quiet period. Idle polls are counted instead of
 * elapsed time, so a blocked extension host is never mistaken for inactivity.
 */
export async function waitForQuietPeriod(options: QuietPeriodOptions): Promise<QuietPeriodResult> {
  const deadline = Date.now() + options.timeoutMs;
  const requiredIdlePolls = Math.max(1, Math.ceil(options.quietPeriodMs / options.pollIntervalMs));
  let idlePolls = 0;

  while (Date.now() < deadline) {
    if (options.isCancelled()) {
      return "cancelled";
    }
    idlePolls = options.isBusy() ? 0 : idlePolls + 1;
    if (idlePolls > requiredIdlePolls) {
      return "quiet";
    }
    await new Promise((resolve) => setTimeout(resolve, options.pollIntervalMs));
  }

  return options.isCancelled() ? "cancelled" : "timeout";
}
