import type { AgentGrant, UserId } from "@opensteer/core";
import type { Kysely } from "kysely";
import type { DatabaseSchema } from "./schema.js";

export class PluginRegistryStore {
  private readonly database: Kysely<DatabaseSchema>;

  constructor(database: Kysely<DatabaseSchema>) {
    this.database = database;
  }

  get(owner: UserId, id: string) {
    return this.database
      .selectFrom("pluginRegistryPlugins")
      .selectAll()
      .where("ownerId", "=", owner)
      .where("id", "=", id)
      .where("deleting", "=", false)
      .executeTakeFirst();
  }

  versions(owner: UserId, id: string) {
    return this.database
      .selectFrom("pluginRegistryVersions as version")
      .innerJoin("pluginRegistryPlugins as plugin", "plugin.id", "version.pluginId")
      .selectAll("version")
      .where("plugin.ownerId", "=", owner)
      .where("plugin.id", "=", id)
      .where("plugin.deleting", "=", false)
      .orderBy("version.version", "desc")
      .execute();
  }

  async enginePage(owner: UserId, id: string, deployment: string): Promise<boolean | undefined> {
    const row = await this.database
      .selectFrom("pluginRegistryVersionIds as backend")
      .innerJoin("pluginRegistryPlugins as plugin", "plugin.id", "backend.pluginId")
      .innerJoin("pluginRegistryVersions as version", (join) =>
        join
          .onRef("version.pluginId", "=", "backend.pluginId")
          .onRef("version.version", "=", "backend.version"),
      )
      .select("version.sandbox")
      .where("plugin.ownerId", "=", owner)
      .where("plugin.id", "=", id)
      .where("backend.legacyVersionId", "=", deployment)
      .executeTakeFirst();
    return row?.sandbox?.hasPage ?? undefined;
  }

  /** Stage 2 changes stored grants and coverage together. Stage 5 removes the old selector. */
  async canonicalGrant(grant: AgentGrant): Promise<AgentGrant> {
    if (grant.scope !== "selected") return grant;
    const ids = grant.resources.flatMap((resource) =>
      resource.kind === "plugin" && resource.target.kind === "local-server"
        ? [resource.target.serverId]
        : [],
    );
    if (ids.length === 0) return grant;
    const rows = await this.database
      .selectFrom("pluginRegistryIds")
      .select(["legacyId", "pluginId"])
      .where("kind", "=", "local-server")
      .where("legacyId", "in", ids)
      .execute();
    const canonical = new Map(rows.map((row) => [row.legacyId, row.pluginId]));
    return {
      ...grant,
      resources: grant.resources.map((resource) => {
        if (resource.kind !== "plugin" || resource.target.kind !== "local-server") return resource;
        const pluginId = canonical.get(resource.target.serverId);
        return pluginId ? { ...resource, target: { kind: "installed", pluginId } } : resource;
      }),
    };
  }
}
