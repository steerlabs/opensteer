import {
  AgentGrantSchema,
  AppIdSchema,
  refused,
  type AgentGrant,
  type UserId,
} from "@opensteer/core";
import { sql, type Kysely } from "kysely";
import type { DatabaseSchema } from "./schema.js";
import {
  admitExecution,
  admitPluginHomeSource,
  assertCommandAdmitted,
  commandNotFoundMessage,
  type AuthoritySubject,
} from "./resource-access.js";
import type { Command } from "@opensteer/protocol/command-table";

export class PluginRegistryStore {
  private readonly database: Kysely<DatabaseSchema>;

  constructor(database: Kysely<DatabaseSchema>) {
    this.database = database;
  }

  async localServerId(serverId: string): Promise<string | undefined> {
    const row = await this.database
      .selectFrom("pluginRegistryIds")
      .select("pluginId")
      .where("kind", "=", "local-server")
      .where("legacyId", "=", serverId)
      .executeTakeFirst();
    return row?.pluginId;
  }

  backend(owner: UserId, pluginId: string) {
    return this.database
      .selectFrom("pluginRegistryPlugins as plugin")
      .innerJoin("pluginRegistryIds as mapping", "mapping.pluginId", "plugin.id")
      .select(["mapping.kind", "mapping.legacyId", "mapping.packageId", "plugin.activeVersion"])
      .where("plugin.ownerId", "=", owner)
      .where("plugin.id", "=", pluginId)
      .where("plugin.deleting", "=", false)
      .executeTakeFirst();
  }

  packageServer(owner: UserId, packageId: string) {
    return this.database
      .selectFrom("pluginRegistryIds as mapping")
      .innerJoin("pluginRegistryPlugins as plugin", "plugin.id", "mapping.pluginId")
      .select(["plugin.id", "plugin.activeVersion"])
      .where("mapping.kind", "=", "local-server")
      .where("mapping.packageId", "=", packageId)
      .where("plugin.ownerId", "=", owner)
      .where("plugin.deleting", "=", false)
      .orderBy("mapping.legacyId")
      .executeTakeFirst();
  }

  async engineVersion(owner: UserId, pluginId: string, version: number) {
    const row = await this.database
      .selectFrom("pluginRegistryVersionIds as backend")
      .innerJoin("pluginRegistryPlugins as plugin", "plugin.id", "backend.pluginId")
      .innerJoin("pluginRegistryIds as mapping", "mapping.pluginId", "plugin.id")
      .select("backend.legacyVersionId")
      .where("mapping.kind", "=", "engine")
      .where("plugin.ownerId", "=", owner)
      .where("plugin.id", "=", pluginId)
      .where("plugin.deleting", "=", false)
      .where("backend.version", "=", version)
      .executeTakeFirst();
    return row?.legacyVersionId;
  }

  async enginePublishedVersion(owner: UserId, pluginId: string, deployment: string) {
    return this.database
      .selectFrom("pluginRegistryVersionIds as version")
      .innerJoin("pluginRegistryPlugins as plugin", "plugin.id", "version.pluginId")
      .select("version.version")
      .where("plugin.ownerId", "=", owner)
      .where("plugin.id", "=", pluginId)
      .where("version.legacyVersionId", "=", deployment)
      .executeTakeFirst();
  }

  async admitPublication(ownerUserId: UserId, subject: AuthoritySubject, command: Command) {
    await assertCommandAdmitted(this.database, { ownerUserId, subject, command });
    if (subject.kind === "person") {
      const execution = await admitExecution(this.database, { ownerUserId, subject });
      if ((await admitPluginHomeSource(this.database, execution)).answer !== "now")
        throw refused("not_found", commandNotFoundMessage);
    }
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

  async enginePage(owner: UserId, id: string, deployment: string): Promise<boolean | undefined> {
    const row = await this.database
      .selectFrom("pluginRegistryVersionIds as backend")
      .innerJoin("pluginRegistryPlugins as plugin", "plugin.id", "backend.pluginId")
      .innerJoin("pluginRegistryVersions as version", (join) =>
        join
          .onRef("version.pluginId", "=", "backend.pluginId")
          .onRef("version.version", "=", "backend.version"),
      )
      .select(["version.sandbox", "version.pageSource"])
      .where("plugin.ownerId", "=", owner)
      .where("plugin.id", "=", id)
      .where("backend.legacyVersionId", "=", deployment)
      .executeTakeFirst();
    return row?.pageSource === "pages" ? true : (row?.sandbox?.hasPage ?? undefined);
  }

  async staticPage(owner: UserId, id: string) {
    const row = await this.database
      .selectFrom("pluginRegistryPlugins as plugin")
      .innerJoin("pluginRegistryVersions as version", (join) =>
        join
          .onRef("version.pluginId", "=", "plugin.id")
          .onRef("version.version", "=", "plugin.activeVersion"),
      )
      .select("version.pages")
      .where("plugin.ownerId", "=", owner)
      .where("plugin.id", "=", id)
      .where("plugin.deleting", "=", false)
      .where("version.pageSource", "=", "pages")
      .where((eb) =>
        eb.or([
          eb("version.sandbox", "is not", null),
          sql<boolean>`version.server->>'kind' in ('stdio', 'attach')`,
        ]),
      )
      .executeTakeFirst();
    return row?.pages;
  }

  /** Normalize grants submitted by clients that still name the legacy provider. */
  async canonicalGrant(grant: AgentGrant): Promise<AgentGrant> {
    if (
      grant.scope !== "selected" ||
      !grant.resources.some(
        (resource) => resource.kind === "plugin" && resource.target.kind === "local-server",
      )
    )
      return grant;
    const result = await sql<{ grant: unknown }>`
      select registry_canonical_grant(${JSON.stringify({
        ...grant,
        resources: grant.resources.map((resource) =>
          resource.kind === "plugin" &&
          resource.target.kind === "local-server" &&
          AppIdSchema.safeParse(resource.target.serverId).success
            ? { ...resource, target: { kind: "installed", pluginId: resource.target.serverId } }
            : resource,
        ),
      })}::jsonb) as "grant"
    `.execute(this.database);
    return AgentGrantSchema.parse(result.rows[0]?.grant);
  }
}
