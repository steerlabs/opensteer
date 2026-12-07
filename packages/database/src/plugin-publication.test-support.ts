import type { Kysely } from "kysely";
import type { RunnerId, UserId } from "@opensteer/core";
import { commitPersonalMutation } from "./personal-mutation.js";
import { PluginServerStore } from "./plugin-server-store.js";
import { PluginStore, type PluginParts, type PluginReserveInput } from "./plugin-store.js";
import type { DatabaseSchema } from "./schema.js";
import { jsonValue } from "./store-primitives.js";

export async function publishTestPlugin(
  database: Kysely<DatabaseSchema>,
  input: Omit<PluginReserveInput, "callerKey" | "source"> & PluginParts & { computerId?: RunnerId },
) {
  const store = new PluginStore(database);
  const selection = { ...input, callerKey: input.runId ?? "person", source: { origin: "files" } };
  const reserved = await store.reserve(selection);
  if (reserved.kind === "replay") return reserved.receipt;
  const placement =
    selection.server && selection.computerId
      ? await new PluginServerStore(database).stage({
          ownerId: input.ownerId,
          pluginId: reserved.pluginId,
          computerId: selection.computerId,
          descriptor: selection.server,
          version: reserved.nextVersion,
        })
      : undefined;
  return commitPersonalMutation(database, (tx) =>
    store.commitVersion(tx, {
      ...selection,
      ...reserved,
      ...(placement
        ? {
            stagedServer: {
              computerId: placement.computerId,
              generation: placement.generation,
              tools: [],
            },
          }
        : {}),
    }),
  );
}

/** The migration retains skill packages and their metadata without a live package writer. */
export async function seedRetainedPackage(
  database: Kysely<DatabaseSchema>,
  input: {
    ownerId: UserId;
    id: string;
    name: string;
    digest: string;
    manifest?: Record<string, unknown>;
  },
) {
  const now = new Date();
  await database.transaction().execute(async (tx) => {
    await tx
      .insertInto("plugins")
      .values({
        id: input.id,
        ownerId: input.ownerId,
        name: input.name,
        namespace: null,
        description: null,
        source: { origin: "package", directory: "/private/plugin" },
        originConnectionId: null,
        creationKey: null,
        runId: null,
        threadId: null,
        activeVersion: 1,
        activeVersionBase: 1,
        latestVersion: 1,
        createdAt: now,
        updatedAt: now,
      })
      .execute();
    await tx
      .insertInto("pluginVersions")
      .values({
        pluginId: input.id,
        version: 1,
        createdAt: now,
        prunedAt: null,
        createdByRun: null,
        publishCallerKey: null,
        publishKey: null,
        packageDigest: input.digest,
        packageFormat: "test",
        packageManifest: jsonValue(input.manifest ?? { name: input.name }),
        sandbox: null,
        server: null,
        pages: null,
        pageSource: null,
      })
      .execute();
  });
}
