import { useSyncExternalStore } from "react";
import type { EnvironmentSummary, HarnessSummary, HostClient } from "../host/client.js";
import { mcpServersOf, mcpServersSummary, offersMcpServers } from "../host/mcp-servers.js";

/**
 * The person's own MCP servers of one account, shared by the web and native settings; null where
 * its engine doesn't report them. Nothing is asked of the engine until the list is looked at.
 */
export function useMcpServers(
  client: HostClient,
  environment: Pick<EnvironmentSummary, "connected" | "harnessDrivers" | "id"> | undefined,
  account: Pick<HarnessSummary, "driverKind" | "enabled" | "id" | "stateKind">,
) {
  const offered = environment !== undefined && offersMcpServers(environment, account);
  const list = mcpServersOf(client, {
    environmentId: environment?.id ?? "",
    harnessInstanceId: account.id,
  });
  const view = useSyncExternalStore(list.subscribe, list.getSnapshot, list.getSnapshot);
  return offered ? { ...view, list, summary: mcpServersSummary(view.servers) } : null;
}
export type McpServersSettingsView = NonNullable<ReturnType<typeof useMcpServers>>;
