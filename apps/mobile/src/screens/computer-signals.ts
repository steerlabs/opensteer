import type { DeploymentStatus } from "../client/deployment-rows.js";

/** Names the main computer only when that says more than the row's own name. */
export function homeLine(home: string | null | undefined, deploymentName: string): string | null {
  return home && home !== deploymentName ? home : null;
}

/** A computer that can't answer for itself. */
const unanswerable: ReadonlySet<DeploymentStatus> = new Set<DeploymentStatus>([
  "needs-sign-in",
  "unavailable",
  "unverified",
  "update-required",
]);

/**
 * The computers read once when the list opens: every other row that holds a
 * credential, never the one on screen, whose live snapshot already says.
 */
export function homeNameReads(
  rows: readonly { readonly deploymentId: string; readonly status: DeploymentStatus }[],
  shown: string | null,
): readonly string[] {
  return rows
    .filter((row) => row.deploymentId !== shown && !unanswerable.has(row.status))
    .map((row) => row.deploymentId);
}
