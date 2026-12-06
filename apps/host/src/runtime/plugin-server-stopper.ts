import { hostedAttempt, pluginServerAttempt, type DatabaseSchema } from "@opensteer/database";
import type { Kysely } from "kysely";
import type { AppService } from "../apps/app-service.js";
import type { LocalServerService } from "../local-servers/local-server-service.js";

/**
 * Disconnect's stopper for one plugin attempt charged to a connection: a cloud publish, cancelled
 * by its exact operation ID, or a server on a computer. `undefined` asks again on a later pass.
 */
export async function stopPluginServerAttempt(
  database: Kysely<DatabaseSchema>,
  attemptId: string,
  apps: Pick<AppService, "stopHostedAttempt" | "stopConnectionServer"> | undefined,
  localServers: Pick<LocalServerService, "stopConnectionServer">,
): Promise<"ended" | "contact-lost" | undefined> {
  const hosted = await hostedAttempt(database, attemptId);
  if (hosted) {
    if (hosted.terminalEvidenceAt) return;
    // No hosted service to ask: nothing can confirm the cancel. Not settled yet: ask again.
    return apps ? apps.stopHostedAttempt(hosted.id) : "contact-lost";
  }
  const server = await pluginServerAttempt(database, attemptId);
  if (!server || server.terminalEvidenceAt) return;
  if (server.backend === "http" || server.backend === "http-mcp")
    return (await apps?.stopConnectionServer(server)) ?? "contact-lost";
  return localServers.stopConnectionServer(server);
}
