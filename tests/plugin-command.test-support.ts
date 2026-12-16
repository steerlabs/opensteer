import { CommandTools } from "../apps/host/src/mcp/handlers/commands.js";
import type { AdministrationToolHandlers } from "../apps/host/src/mcp/handlers/administration.js";
import { pluginCommandHandler, type CommandRegistry } from "../apps/host/src/commands/registry.js";
import { commandTable, type CommandType } from "../packages/protocol/src/command-table.js";
import type { PluginToolHandlers } from "../apps/host/src/mcp/handlers/plugins.js";
import type { PluginOwnerApi } from "../apps/host/src/plugins/plugin-owner-api.js";
import { CommandRequestService } from "../apps/host/src/commands/requests.js";
import { CommandRequestStore, type OpensteerStore } from "../packages/database/src/index.js";

/** The command door: the plugin commands an agent sends, as the person's own. */
export function pluginCommands(
  store: OpensteerStore,
  handlers: () => PluginToolHandlers,
  api?: PluginOwnerApi,
) {
  const database = store.database;
  const requests = new CommandRequestService({
    database,
    requests: store.requests,
    store: new CommandRequestStore(database, store.requests),
    pluginLinks: (owner, pluginId) => handlers().accountLinks(owner, pluginId),
    pluginWebhooks: (owner, pluginId) => handlers().webhookStatuses(owner, pluginId),
  });
  const tools = new CommandTools({
    database,
    // Every plugin command reaches the owner's plugin code after the door, as the Host wires it.
    registry: Object.fromEntries(
      (Object.keys(commandTable) as CommandType[]).flatMap((type) => {
        const handler = pluginCommandHandler(type, api);
        return handler ? [[type, handler]] : [];
      }),
    ) as unknown as CommandRegistry,
    requests: () => requests,
    reads: () => ({
      requests: async (userId) =>
        (await store.requests.waitingOnUserPage({ userId, limit: 100 })).requests,
    }),
    administration: {} as AdministrationToolHandlers,
    secretDigestKey: Buffer.alloc(32, 0x33),
  });
  return { tools, requests };
}
