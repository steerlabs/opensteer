import { clientScopeKey } from "../connections/connection-controller.js";
import type { EnvironmentSummary, HostClient } from "../host/client.js";
import { toExecutionComputer } from "../host/execution-computers.js";
import { cloudAiAsleep, cloudAiOffline } from "../host/setup-ai.js";
import { useClientConnection } from "./use-client-connection.js";
import { useWorkspaceWake } from "./use-workspace-wake.js";

/**
 * What the screens that sign in to an AI say while a Cloud Computer's own computer is away, and
 * the way to wake it where it only sleeps. Null while it is there, and for any other computer.
 */
export function useCloudAiAway(
  client: HostClient,
  environment: EnvironmentSummary | null,
): { readonly text: string; readonly action?: { label: string; run: () => void } } | null {
  const { scope } = useClientConnection(client.connection);
  const away =
    environment?.kind === "main" && environment.managedWorkspace && !environment.connected
      ? environment
      : null;
  const wake = useWorkspaceWake(
    client,
    away && toExecutionComputer(away, undefined, null, new Date()),
    null,
    clientScopeKey(scope),
  );
  if (!away) return null;
  if (!wake) return { text: cloudAiOffline };
  const text = wake.resting ? cloudAiAsleep : wake.message;
  if (!text) return null;
  return {
    text,
    ...(wake.action ? { action: wake.action } : {}),
  };
}
