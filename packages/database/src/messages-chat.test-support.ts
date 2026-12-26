import type { IntegrationConnectionId } from "@opensteer/channel-core";
import type { RunnerId, UserId } from "@opensteer/core";
import { sql, type Kysely } from "kysely";
import { publishTestPlugin } from "./plugin-publication.test-support.js";
import type { DatabaseSchema } from "./schema.js";

/** Puts a chat's transport on the person's Mac, through its Messages app at read and send. */
export async function runOnMessages(
  database: Kysely<DatabaseSchema>,
  { runnerId, userId }: { readonly runnerId: RunnerId; readonly userId: UserId },
  connectionId: IntegrationConnectionId,
): Promise<void> {
  const digest = "a".repeat(64);
  const { pluginId } = await publishTestPlugin(database, {
    ownerId: userId,
    computerId: runnerId,
    name: "Messages",
    publishKey: "messages",
    pageSource: null,
    server: {
      kind: "app",
      platforms: ["macos"],
      permissions: [],
      tools: [],
      launch: {
        type: "mac-app",
        bundleId: "com.opensteer.plugin.apple-messages",
        name: "Messages",
        build: 1,
        sha256: digest,
        size: 100,
        url: `https://catalog.opensteer.com/blobs/${digest}.zip`,
      },
    },
  });
  await sql`update plugins set source = jsonb_build_object('origin', 'catalog',
    'id', 'apple-messages', 'installed', jsonb_build_object('version', 1, 'digest', 'fixture'))
    where id = ${pluginId}`.execute(database);
  await database
    .updateTable("channelConnections")
    .set({ transportKind: "computer", runnerId, pluginInstallationId: pluginId })
    .where("id", "=", connectionId)
    .execute();
}
