import type { RunToolCapabilities } from "@opensteer/agent-tools";
import { agentGrantToolFamilies, type AgentGrant, type ThreadAccessMode } from "@opensteer/core";
import { integrationAccessCeilingForRun } from "@opensteer/integration-core/effective-grants";

export function runHasBrowserPages(driverKind: string, accessMode: ThreadAccessMode): boolean {
  return (
    (driverKind !== "codex" || accessMode === "full-access") &&
    integrationAccessCeilingForRun(accessMode) === "read-write"
  );
}

/**
 * Capability flags embedded in a Run's MCP tool token (and mirrored in its dispatch plan).
 * Shared by initial dispatch and credential refresh so refreshed tokens never widen tool access.
 */
export function runToolCapabilitiesFor(input: {
  readonly driverKind: string | undefined;
  readonly accessMode: ThreadAccessMode;
  readonly personalContext: boolean;
  readonly computerTool: boolean;
  readonly selectedGrant?: AgentGrant;
}): RunToolCapabilities {
  const grantFamilies = input.selectedGrant ? agentGrantToolFamilies(input.selectedGrant) : null;
  const browserGranted = !grantFamilies || grantFamilies.has("browser");
  return {
    tabs: input.personalContext && (browserGranted || grantFamilies!.has("tasks")),
    pages:
      input.personalContext &&
      browserGranted &&
      Boolean(input.driverKind) &&
      runHasBrowserPages(input.driverKind!, input.accessMode),
    computerUse:
      input.personalContext &&
      input.computerTool &&
      (!grantFamilies || grantFamilies.has("computer")),
    apps: input.personalContext && !input.selectedGrant,
  };
}
