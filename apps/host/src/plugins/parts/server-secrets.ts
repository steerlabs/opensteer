import type { UserId } from "@opensteer/core";
import type { LocalMcpSecret } from "@opensteer/integration-core/local-mcp";
import type { ServerCommandContext, ServerGeneration } from "./server-part.js";

export interface ServerSecrets {
  list(owner: UserId, pluginId: string): Promise<readonly (LocalMcpSecret & { saved: boolean })[]>;
  set(input: ServerCommandContext & {
    readonly pluginId: string;
    readonly secrets: Readonly<Record<string, string>>;
  }): Promise<void>;
  values(server: ServerGeneration): Promise<Readonly<Record<string, string>>>;
}
