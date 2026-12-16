import type { HarnessObservedConnection, HarnessWorkerEligibility } from "./types.js";

/**
 * A subscription is eligible only for an engine whose worker runs are given
 * nothing that renews: the computer stays the only place it is renewed, and
 * the engine Opensteer starts on a worker is pointed away from the sign-in
 * files in the shared home.
 */
export function workerEligibility(
  kind: HarnessObservedConnection["authKind"],
  options?: { readonly subscription: true },
): HarnessWorkerEligibility {
  if (
    kind === "api-key" ||
    kind === "cloud-identity" ||
    (kind === "subscription" && options?.subscription)
  ) {
    return { allowed: true };
  }
  return {
    allowed: false,
    reason: "This sign-in cannot be used on a worker. Use an account with an API key.",
  };
}
