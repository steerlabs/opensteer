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
      .where(({ not, exists, selectFrom }) =>
        not(
          exists(
            selectFrom("pluginServerComponents as component")
              .select("component.pluginId")
              .whereRef("component.pluginId", "=", "plugin.id"),
          ),
        ),
      )
      .executeTakeFirst();
  }

  async reserveServerComponent(owner: UserId, backendId: string, kind: "app" | "local-server") {
    const result = await sql<{ pluginId: string }>`
      insert into plugin_server_components (owner_id, plugin_id)
      values (${owner}, ${kind === "app" ? sql`${backendId}` : sql`registry_local_id('package-server', ${backendId})`})
      on conflict (plugin_id) do update set owner_id = excluded.owner_id
        where plugin_server_components.owner_id = excluded.owner_id
      returning plugin_id as "pluginId"
    `.execute(this.database);
    if (!result.rows[0]) throw refused("not_found", commandNotFoundMessage);
    return result.rows[0].pluginId;
  }

  serverBackend(owner: UserId, pluginId: string) {
    return this.database
      .selectFrom("pluginActiveServerLinks as link")
      .innerJoin("pluginRegistryPlugins as plugin", "plugin.id", "link.pluginId")
      .innerJoin("pluginRegistryIds as mapping", "mapping.pluginId", "link.runtimePluginId")
      .select([
        "mapping.kind",
        "mapping.legacyId",
        "mapping.packageId",
        "link.version as activeVersion",
        "link.runtimeVersion",
      ])
      .where("plugin.ownerId", "=", owner)
      .where("plugin.id", "=", pluginId)
      .executeTakeFirst();
  }

  async componentProviders(owner: UserId) {
    return this.database
      .selectFrom("pluginServerComponents as component")
      .innerJoin("pluginRegistryIds as mapping", "mapping.pluginId", "component.pluginId")
      .leftJoin("pluginActiveServerLinks as link", "link.runtimePluginId", "component.pluginId")
      .leftJoin("pluginRegistryPlugins as plugin", "plugin.id", "link.pluginId")
      .leftJoin("pluginRegistryVersions as version", (join) =>
        join
          .onRef("version.pluginId", "=", "link.pluginId")
          .onRef("version.version", "=", "link.version"),
      )
      .select([
        "mapping.legacyId",
        "plugin.id",
        "plugin.name",
        "plugin.namespace",
        "version.serverComponentToolNames",
        "version.sandbox",
      ])
      .where("component.ownerId", "=", owner)
      .execute();
  }

  async serverPage(owner: UserId, pluginId: string) {
    const row = await this.database
      .selectFrom("pluginActiveServerLinks as link")
      .innerJoin("pluginRegistryPlugins as plugin", "plugin.id", "link.pluginId")
      .innerJoin("pluginRegistryVersions as version", (join) =>
        join
          .onRef("version.pluginId", "=", "link.pluginId")
          .onRef("version.version", "=", "link.version"),
      )
      .select("link.runtimePluginId")
      .where("plugin.ownerId", "=", owner)
      .where("link.pluginId", "=", pluginId)
      .where("version.serverComponentId", "is not", null)
      .where("version.pageSource", "=", "server")
      .executeTakeFirst();
    return row?.runtimePluginId;
  }

  componentBackend(owner: UserId, componentId: string) {
    return this.database
      .selectFrom("pluginServerComponents as component")
      .innerJoin("pluginRegistryIds as mapping", "mapping.pluginId", "component.pluginId")
      .select(["mapping.kind", "mapping.legacyId", "mapping.packageId"])
      .where("component.ownerId", "=", owner)
      .where("component.pluginId", "=", componentId)
      .executeTakeFirst();
  }

  async serverComponents(owner: UserId, pluginId: string) {
    return this.database
      .selectFrom("pluginRegistryVersions as version")
      .innerJoin("pluginRegistryPlugins as plugin", "plugin.id", "version.pluginId")
      .innerJoin("pluginRegistryIds as mapping", "mapping.pluginId", "version.serverComponentId")
      .select(["mapping.kind", "mapping.legacyId", "mapping.packageId", "mapping.pluginId"])
      .where("plugin.ownerId", "=", owner)
      .where("plugin.id", "=", pluginId)
      .orderBy("mapping.pluginId")
      .execute();
  }

  async serverToolNames(owner: UserId, componentId: string) {
    const rows = await this.database
      .selectFrom("pluginServerComponents as component")
      .innerJoin("pluginRegistryPlugins as plugin", "plugin.id", "component.pluginId")
      .innerJoin("pluginServerTools as tool", (join) =>
        join
          .onRef("tool.pluginId", "=", "plugin.id")
          .onRef("tool.version", "=", "plugin.activeVersion"),
      )
      .select("tool.name")
      .where("component.ownerId", "=", owner)
      .where("component.pluginId", "=", componentId)
      .where("tool.status", "=", "active")
      .orderBy("tool.name")
      .execute();
    return rows.map(({ name }) => name);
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

  sandboxPublication(owner: UserId, key: string) {
    return this.database
      .selectFrom("pluginRegistryVersions as version")
      .innerJoin("pluginRegistryPlugins as plugin", "plugin.id", "version.pluginId")
      .select(["version.pluginId", "version.version"])
      .where("plugin.ownerId", "=", owner)
      .where("version.publishKey", "=", key)
      .where("version.sandbox", "is not", null)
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
      .select(
        sql<boolean | null>`case when version.page_source in ('pages', 'server') then true
        else (version.sandbox->>'hasPage')::boolean end`.as("hasPage"),
      )
      .where("plugin.ownerId", "=", owner)
      .where("plugin.id", "=", id)
      .where("backend.legacyVersionId", "=", deployment)
      .executeTakeFirst();
    return row?.hasPage ?? undefined;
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
