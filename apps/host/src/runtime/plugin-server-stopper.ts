import { hostedAttempt, pluginServerAttempt, type DatabaseSchema } from "@opensteer/database";
import type { Kysely } from "kysely";
import type { ServerPart } from "../plugins/parts/server-part.js";
import type { PluginHosting } from "../plugins/plugin-hosting.js";

/**
 * Disconnect's stopper for one plugin attempt charged to a connection: a cloud publish, cancelled
 * by its exact operation ID, or a server on a computer. `undefined` asks again on a later pass.
 */
export async function stopPluginServerAttempt(
  database: Kysely<DatabaseSchema>,
  attemptId: string,
  hosting: Pick<PluginHosting, "stopAttempt">,
  servers: Pick<ServerPart, "stopConnectionServer">,
): Promise<"ended" | "contact-lost" | undefined> {
  const hosted = await hostedAttempt(database, attemptId);
  if (hosted) return hosted.terminalEvidenceAt ? undefined : hosting.stopAttempt(hosted.id);
  const server = await pluginServerAttempt(database, attemptId);
  if (!server || server.terminalEvidenceAt) return;
  return servers.stopConnectionServer(server);
}
