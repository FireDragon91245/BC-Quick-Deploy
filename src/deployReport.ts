export type TargetPhase =
  | "queued"
  | "deploying"
  | "succeeded"
  | "failed"
  | "indeterminate"
  | "cancelled"
  | "skipped";

export interface TargetProgress {
  name: string;
  phase: TargetPhase;
  /** Latest remote status or failure reason. */
  detail?: string;
}

const PHASE_SYMBOLS: Record<TargetPhase, string> = {
  queued: "◦",
  deploying: "↻",
  succeeded: "✓",
  failed: "✗",
  indeterminate: "?",
  cancelled: "–",
  skipped: "–"
};

const MAX_LISTED_TARGETS = 4;

/**
 * One-line live state of a parallel deployment for the progress notification, e.g.
 * `✓ Dev · ↻ Test (InProgress) · ✗ Prod`. Larger runs are condensed to counts.
 */
export function formatTargetProgress(targets: readonly TargetProgress[]): string {
  if (targets.length <= MAX_LISTED_TARGETS) {
    return targets
      .map((target) => {
        const detail = target.phase === "deploying" && target.detail ? ` (${target.detail})` : "";
        return `${PHASE_SYMBOLS[target.phase]} ${target.name}${detail}`;
      })
      .join(" · ");
  }

  const order: TargetPhase[] = ["succeeded", "failed", "indeterminate", "deploying", "queued", "cancelled"];
  const counts = order
    .map((phase) => [phase, targets.filter((target) => target.phase === phase).length] as const)
    .filter(([, count]) => count > 0)
    .map(([phase, count]) => `${PHASE_SYMBOLS[phase]} ${count}`);
  const running = targets.filter((target) => target.phase === "deploying").map((target) => target.name);
  const runningText = running.length > 0 ? ` — running: ${running.slice(0, 3).join(", ")}${running.length > 3 ? ", …" : ""}` : "";
  return `${counts.join(" · ")}${runningText}`;
}

/**
 * The incremented app.json version is restored only when no target may have received it:
 * a successful or indeterminate deployment keeps it to avoid deploying the same version twice.
 */
export function shouldRestoreVersion(phases: readonly TargetPhase[]): boolean {
  return !phases.some((phase) => phase === "succeeded" || phase === "indeterminate" || phase === "deploying");
}

export interface DeploymentSummary {
  severity: "info" | "warning" | "error";
  message: string;
}

export function summarizeDeployment(
  appName: string,
  version: string,
  targets: readonly TargetProgress[]
): DeploymentSummary {
  const names = (phase: TargetPhase): string[] =>
    targets.filter((target) => target.phase === phase).map((target) => target.name);
  const succeeded = names("succeeded");
  const indeterminate = names("indeterminate");
  const failed = targets.filter((target) => target.phase === "failed");
  const cancelled = names("cancelled");

  const parts: string[] = [];
  if (succeeded.length > 0) {
    parts.push(`deployed to ${succeeded.join(", ")}`);
  }
  if (failed.length > 0) {
    if (targets.length === 1) {
      parts.push(`failed: ${failed[0]?.detail ?? "unknown error"}`);
    } else {
      parts.push(
        `failed on ${failed.map((target) => (target.detail ? `${target.name} (${target.detail})` : target.name)).join(", ")}`
      );
    }
  }
  if (indeterminate.length > 0) {
    parts.push(`result unknown on ${indeterminate.join(", ")}`);
  }
  if (cancelled.length > 0) {
    parts.push(`cancelled on ${cancelled.join(", ")}`);
  }

  const severity =
    failed.length === 0 && indeterminate.length === 0 && cancelled.length === 0
      ? "info"
      : succeeded.length > 0 || indeterminate.length > 0
        ? "warning"
        : "error";
  return { severity, message: `${appName} ${version} ${parts.join("; ")}.` };
}
