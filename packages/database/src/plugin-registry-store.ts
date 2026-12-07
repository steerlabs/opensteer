import {
  AgentGrantSchema,
  AppIdSchema,
  refused,
  type AgentGrant,
  type UserId,
  type RunnerId,
} from "@opensteer/core";
import { sql, type Kysely } from "kysely";
import type { DatabaseSchema } from "./schema.js";
import {
  admitExecution,
  admitPluginHomeSource,
  commandNotFoundMessage,
  type AuthoritySubject,
  type ServerComputerActivity,
} from "./resource-access.js";
import { admitPluginServerCommand } from "./plugin-server-attempts.js";
import type { Command } from "@opensteer/protocol/command-table";

export class PluginRegistryStore {
  private readonly database: Kysely<DatabaseSchema>;
  private readonly activity: ((runnerId: RunnerId) => ServerComputerActivity) | undefined;

  constructor(
    database: Kysely<DatabaseSchema>,
    activity?: (runnerId: RunnerId) => ServerComputerActivity,
  ) {
    this.database = database;
    this.activity = activity;
  }

  async localServerId(serverId: string): Promise<string | undefined> {
    const row = await this.database
      .selectFrom("pluginRegistryIds")
      .select("pluginId")
      .where("kind", "in", ["local-server", "app"])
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
      .where(({ exists, selectFrom }) =>
        exists(
          selectFrom("pluginRegistryVersions as version")
            .select("version.version")
            .whereRef("version.pluginId", "=", "plugin.id")
            .whereRef("version.version", "=", "plugin.activeVersion")
            .where("version.prunedAt", "is", null),
        ),
      )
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

  async reserveServerComponent(
    owner: UserId,
    parentId: string | undefined,
    backendId: string,
    kind: "app" | "local-server",
    key: string,
  ) {
    const existing =
      parentId &&
      (await this.database
        .selectFrom("pluginServerComponents")
        .selectAll()
        .where("parentPluginId", "=", parentId)
        .where("ownerId", "=", owner)
        .executeTakeFirst());
    if (existing) {
      if (existing.kind !== kind)
        throw refused(
          "bad_request",
          "Keep the server's execution kind when publishing a new version.",
        );
      const reserved = await this.database
        .updateTable("pluginServerComponents")
        .set({
          pendingKey: key,
          restoreVersion: sql<number | null>`(select active_version from plugin_registry_plugins
            where id = ${existing.pluginId})`,
        })
        .where("pluginId", "=", existing.pluginId)
        .where("pendingKey", "is", null)
        .returningAll()
        .executeTakeFirst();
      if (!reserved)
        throw refused("conflict", "The previous server publication is still being settled.");
      return reserved;
    }
    return this.database
      .insertInto("pluginServerComponents")
      .values({
        ownerId: owner,
        parentPluginId: parentId ?? null,
        pluginId:
          kind === "app"
            ? backendId
            : sql<string>`registry_local_id('package-server', ${backendId})`,
        backendId,
        kind,
        pendingKey: key,
        restoreVersion: null,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
  }

  pendingServerComponents() {
    return this.database
      .selectFrom("pluginServerComponents")
      .selectAll()
      .where("pendingKey", "is not", null)
      .execute();
  }

  async abandonServerComponent(
    component: Awaited<ReturnType<PluginRegistryStore["reserveServerComponent"]>>,
  ) {
    const current = { id: component.pluginId, key: component.pendingKey };
    if (component.restoreVersion === null) {
      await this.database
        .deleteFrom("pluginServerComponents")
        .where("pluginId", "=", current.id)
        .where("pendingKey", "is not distinct from", current.key)
        .execute();
    } else {
      await this.database
        .updateTable("pluginServerComponents")
        .set({ pendingKey: null, restoreVersion: null })
        .where("pluginId", "=", current.id)
        .where("pendingKey", "is not distinct from", current.key)
        .execute();
    }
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
        "link.runtimePluginId",
        "link.version as activeVersion",
        "link.runtimeVersion",
      ])
      .where("plugin.ownerId", "=", owner)
      .where("plugin.id", "=", pluginId)
      .executeTakeFirst();
  }

  async componentProviders(owner: UserId, plugin?: string) {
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
      .$if(plugin !== undefined, (query) =>
        plugin!.startsWith("app_server_")
          ? query.where("mapping.legacyId", "=", plugin!.slice("app_server_".length))
          : query.where("link.pluginId", "=", plugin!),
      )
      .execute();
  }

  async serverPage(owner: UserId, pluginId: string, pinnedVersion?: number) {
    const row = await this.database
      .selectFrom("pluginActiveServerLinks as link")
      .innerJoin("pluginRegistryPlugins as plugin", "plugin.id", "link.pluginId")
      .innerJoin("pluginRegistryVersions as version", (join) =>
        join
          .onRef("version.pluginId", "=", "link.pluginId")
          .onRef("version.version", "=", "link.version"),
      )
      .select(["link.runtimePluginId", "link.runtimeVersion"])
      .where("plugin.ownerId", "=", owner)
      .where("link.pluginId", "=", pluginId)
      .$if(pinnedVersion !== undefined, (query) => query.where("link.version", "=", pinnedVersion!))
      .where("version.serverComponentId", "is not", null)
      .where("version.pageSource", "=", "server")
      .executeTakeFirst();
    return row;
  }

  componentBackend(owner: UserId, componentId: string) {
    return this.database
      .selectFrom("pluginServerComponents as component")
      .innerJoin("pluginRegistryIds as mapping", "mapping.pluginId", "component.pluginId")
      .innerJoin("pluginRegistryPlugins as runtime", "runtime.id", "component.pluginId")
      .select(["mapping.kind", "mapping.legacyId", "mapping.packageId", "runtime.activeVersion"])
      .where("component.ownerId", "=", owner)
      .where("component.pluginId", "=", componentId)
      .executeTakeFirst();
  }

  async serverComponents(owner: UserId, pluginId: string) {
    return this.database
      .selectFrom("pluginServerComponents as component")
      .innerJoin("pluginRegistryIds as mapping", "mapping.pluginId", "component.pluginId")
      .innerJoin("pluginRegistryPlugins as runtime", "runtime.id", "component.pluginId")
      .select(["mapping.kind", "mapping.legacyId", "mapping.packageId", "mapping.pluginId"])
      .where("component.ownerId", "=", owner)
      .where("component.parentPluginId", "=", pluginId)
      .execute();
  }

  retainedServerBackend(owner: UserId, pluginId: string, deployment: string) {
    return this.database
      .selectFrom("pluginRegistryVersionIds as id")
      .innerJoin("pluginRegistryVersions as version", (join) =>
        join
          .onRef("version.pluginId", "=", "id.pluginId")
          .onRef("version.version", "=", "id.version"),
      )
      .innerJoin("pluginRegistryPlugins as plugin", "plugin.id", "id.pluginId")
      .innerJoin("pluginRegistryIds as mapping", "mapping.pluginId", "version.serverComponentId")
      .innerJoin("pluginRegistryPlugins as runtime", "runtime.id", "mapping.pluginId")
      .select([
        "mapping.kind",
        "mapping.legacyId",
        "version.serverComponentVersion as runtimeVersion",
        "runtime.activeVersion as currentRuntimeVersion",
      ])
      .where("plugin.ownerId", "=", owner)
      .where("plugin.id", "=", pluginId)
      .where("id.legacyVersionId", "=", deployment)
      .executeTakeFirst();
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
    const execution =
      subject.kind === "person"
        ? await admitExecution(this.database, { ownerUserId, subject })
        : await admitPluginServerCommand(this.database, ownerUserId, subject, command);
    if ((await admitPluginHomeSource(this.database, execution, this.activity)).answer !== "now")
      throw refused("not_found", commandNotFoundMessage);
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

  /**
   * The one page check every page path reads, issuing a view and serving it alike: the plugin's
   * active version and activation generation while that version has a page and the person has
   * not turned the plugin Off. Anything else has no page.
   */
  async pageActivation(owner: UserId, pluginId: string) {
    const row = await this.database
      .selectFrom("pluginRegistryPlugins as plugin")
      .select(["plugin.activeVersion as version", "plugin.activationGeneration as generation"])
      .where("plugin.ownerId", "=", owner)
      .where("plugin.id", "=", pluginId)
      .where("plugin.deleting", "=", false)
      .where(({ exists, selectFrom }) =>
        exists(
          selectFrom("pluginRegistryVersions as version")
            .select("version.version")
            .whereRef("version.pluginId", "=", "plugin.id")
            .whereRef("version.version", "=", "plugin.activeVersion")
            .where("version.prunedAt", "is", null)
            .where(
              sql<boolean>`version.page_source is not null or coalesce((version.sandbox->>'hasPage')::boolean, false)`,
            ),
        ),
      )
      .where(({ not, exists, selectFrom }) =>
        not(
          exists(
            selectFrom("pluginAgentSettings as settings")
              .select("settings.pluginId")
              .whereRef("settings.pluginId", "=", "plugin.id")
              .whereRef("settings.ownerUserId", "=", "plugin.ownerId")
              .where("settings.access", "=", "off"),
          ),
        ),
      )
      .executeTakeFirst();
    return row?.version ? { version: row.version, generation: row.generation } : undefined;
  }

  activeVersion(owner: UserId, id: string) {
    return this.database
      .selectFrom("pluginRegistryPlugins as plugin")
      .innerJoin("pluginRegistryVersions as version", (join) =>
        join
          .onRef("version.pluginId", "=", "plugin.id")
          .onRef("version.version", "=", "plugin.activeVersion"),
      )
      .leftJoin("pluginActiveServerLinks as link", (join) =>
        join.onRef("link.pluginId", "=", "plugin.id").onRef("link.version", "=", "version.version"),
      )
      .select([
        "plugin.originConnectionId",
        "plugin.name",
        "plugin.namespace",
        "version.version",
        "version.sandbox",
        "link.runtimePluginId",
        "link.runtimeVersion",
      ])
      .where("plugin.ownerId", "=", owner)
      .where("plugin.id", "=", id)
      .where("plugin.deleting", "=", false)
      .where("version.prunedAt", "is", null)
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

  async staticPage(owner: UserId, id: string, pinnedVersion?: number, includeApp = false) {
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
      .$if(pinnedVersion !== undefined, (query) =>
        query.where("version.version", "=", pinnedVersion!),
      )
      .where("plugin.deleting", "=", false)
      .where("version.pageSource", "=", "pages")
      .$if(!includeApp, (query) =>
        query.where((eb) =>
          eb.or([
            eb("version.sandbox", "is not", null),
            sql<boolean>`version.server->>'kind' in ('stdio', 'attach')`,
          ]),
        ),
      )
      .executeTakeFirst();
    return row?.pages;
  }

  /**
   * Every plugin the owner has, with what its active version holds: the one inventory the plugin
   * lists read. A plugin whose active version is pruned or missing lists with no version.
   */
  inventory(owner: UserId, pluginId?: string) {
    return (
      this.database
        .selectFrom("pluginRegistryPlugins as plugin")
        .leftJoin("pluginRegistryVersions as version", (join) =>
          join
            .onRef("version.pluginId", "=", "plugin.id")
            .onRef("version.version", "=", "plugin.activeVersion")
            .on("version.prunedAt", "is", null),
        )
        .select([
          "plugin.id",
          "plugin.name",
          "plugin.namespace",
          "plugin.threadId",
          "plugin.updatedAt",
          "version.version",
          sql<boolean>`coalesce(version.sandbox is not null, false)`.as("sandbox"),
          sql<"http" | "stdio" | "attach" | null>`version.server->>'kind'`.as("server"),
          sql<boolean>`coalesce(version.page_source is not null
          or (version.sandbox->>'hasPage')::boolean, false)`.as("hasPage"),
        ])
        .where("plugin.ownerId", "=", owner)
        .where("plugin.deleting", "=", false)
        .$if(pluginId !== undefined, (query) => query.where("plugin.id", "=", pluginId!))
        // A composite plugin's server component is part of its parent, never a plugin of its own.
        .where(({ not, exists, selectFrom }) =>
          not(
            exists(
              selectFrom("pluginServerComponents as component")
                .select("component.pluginId")
                .whereRef("component.pluginId", "=", "plugin.id"),
            ),
          ),
        )
        .orderBy("plugin.id")
        .execute()
    );
  }

  /** One plugin's kept versions, newest first, whatever parts each holds. */
  versions(owner: UserId, pluginId: string) {
    return this.database
      .selectFrom("pluginRegistryVersions as version")
      .innerJoin("pluginRegistryPlugins as plugin", "plugin.id", "version.pluginId")
      .select([
        "version.version",
        "version.createdAt",
        "version.createdByRun",
        sql<string | null>`version.sandbox->>'deploymentId'`.as("deploymentId"),
        sql<boolean>`version.version is not distinct from plugin.active_version`.as("active"),
      ])
      .where("plugin.ownerId", "=", owner)
      .where("plugin.id", "=", pluginId)
      .where("plugin.deleting", "=", false)
      .where("version.prunedAt", "is", null)
      .orderBy("version.version", "desc")
      .execute();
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
