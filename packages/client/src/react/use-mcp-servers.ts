import { useSyncExternalStore } from "react";
import type { EnvironmentSummary, HarnessSummary, HostClient } from "../host/client.js";
import { companyRefuses } from "../host/from-company.js";
import { mcpServersOf, mcpServersSummary, offersMcpServers } from "../host/mcp-servers.js";
import { useCompany } from "./use-host-snapshot.js";

/**
 * The person's own MCP servers of one account, shared by the web and native settings; null where
 * its engine doesn't report them. Nothing is asked of the engine until the list is looked at.
 */
export function useMcpServers(
  client: HostClient,
  environment: Pick<EnvironmentSummary, "connected" | "harnessDrivers" | "id"> | undefined,
  account: Pick<
    HarnessSummary,
    "company" | "driverKind" | "enabled" | "id" | "refused" | "stateKind"
  >,
) {
  const offered = environment !== undefined && offersMcpServers(environment, account);
  const list = mcpServersOf(client, {
    environmentId: environment?.id ?? "",
    harnessInstanceId: account.id,
  });
  const view = useSyncExternalStore(list.subscribe, list.getSnapshot, list.getSnapshot);
  /** Why nobody may sign in to or turn on another one here. Turning one off is always theirs. */
  const refused = companyRefuses(useCompany(client), "plugins");
  return offered ? { ...view, list, refused, summary: mcpServersSummary(view.servers) } : null;
}
export type McpServersSettingsView = NonNullable<ReturnType<typeof useMcpServers>>;
