import type { RunnerDescriptor } from "@opensteer/protocol";
import type { LocalBrowserRuntimeBridge } from "@opensteer/runner-client";

/** Browser module descriptor reported by a standalone browser runtime. */
export function relayedBrowserModule(input: {
  readonly capabilities: Awaited<ReturnType<LocalBrowserRuntimeBridge["capabilities"]>>;
  readonly headless: boolean;
  readonly passkeys: 1 | undefined;
  readonly runtimeId: string;
}): NonNullable<RunnerDescriptor["modules"]["browser"]> {
  return {
    runtimeId: input.runtimeId,
    ...input.capabilities,
    stateImport: true,
    stateExport: true,
    siteStorage: true,
    fileStaging: true,
    cdpBoundary: 1,
    ...(input.headless ? { editing: 2 as const, clipboard: true } : {}),
    sharedControl: 1,
    navigationVersion: 1,
    navigationAttributionVersion: 1,
    tabRestoreVersion: 1,
    surfaceState: 1,
    popupFollowVersion: 1,
    actorClaim: 1,
    ownPages: 1,
    ...(input.passkeys ? { passkeys: input.passkeys } : {}),
  };
}
