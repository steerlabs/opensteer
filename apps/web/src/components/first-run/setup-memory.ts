/**
 * Where setup stands on this computer, so quitting in the middle (or macOS
 * asking to reopen after a permission) brings the person back to the same
 * step instead of a finished-looking app. It is a navigation memory, not a
 * record of what was set up: every step reads its own state live.
 */
export type SetupStepId = "ai" | "permissions" | "phone";

const steps: readonly SetupStepId[] = ["ai", "permissions", "phone"];

function key(deploymentId: string): string {
  return `opensteer.setup.v1:${deploymentId}`;
}

export function pendingSetupStep(deploymentId: string): SetupStepId | null {
  try {
    const value = localStorage.getItem(key(deploymentId));
    return steps.find((step) => step === value) ?? null;
  } catch {
    return null;
  }
}

export function rememberSetupStep(deploymentId: string, step: SetupStepId): void {
  try {
    localStorage.setItem(key(deploymentId), step);
  } catch {
    // Without storage the step is simply not resumed; setup still works.
  }
}

export function forgetSetup(deploymentId: string): void {
  try {
    localStorage.removeItem(key(deploymentId));
  } catch {
    // Nothing to forget.
  }
}

function telemetryCompletedKey(deploymentId: string): string {
  return `opensteer.setup.telemetry-completed.v1:${deploymentId}`;
}

export function hasCompletedSetupTelemetry(deploymentId: string): boolean {
  try {
    return localStorage.getItem(telemetryCompletedKey(deploymentId)) === "1";
  } catch {
    return false;
  }
}

export function markSetupTelemetryCompleted(deploymentId: string): void {
  try {
    localStorage.setItem(telemetryCompletedKey(deploymentId), "1");
  } catch {
    // Without storage setup still works.
  }
}

/**
 * The computer the agents run on chooses what they may use before AI, whatever its system: a
 * Windows or Linux computer is set up as a Mac is.
 */
export function setupSteps(input: {
  readonly onThisComputer: boolean;
  readonly accessRules?: boolean;
}): readonly SetupStepId[] {
  return input.onThisComputer && input.accessRules ? ["permissions", "ai"] : ["ai"];
}

export function resumeStep(
  applicable: readonly SetupStepId[],
  remembered: SetupStepId | null,
): SetupStepId {
  return remembered && applicable.includes(remembered) ? remembered : applicable[0]!;
}
