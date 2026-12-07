import {
  AppNameSchema,
  OpensteerError,
  refused,
  type UserId,
  type RunnerId,
} from "@opensteer/core";
import { outsideName } from "@opensteer/shared/outsideName";
import { sql, type Kysely, type Transaction } from "kysely";
import { commitPersonalMutation, type PersonalMutation } from "./personal-mutation.js";
import { itemView } from "./personal-sync-store.js";
import { transcriptPreview } from "./transcript-store.js";
import { jsonValue } from "./store-primitives.js";
import { packagePluginId } from "./plugin-store.js";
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

/**
 * A plugin's name is its canonical record's name, whatever backs it. Its thread cards follow, and
 * so does a local server's installation title, which a later publication would otherwise restore.
 */
export async function renamePluginRecord(
  tx: Transaction<DatabaseSchema>,
  mutation: PersonalMutation,
  pluginId: string,
  name: string,
): Promise<void> {
  const cleanName = outsideName(AppNameSchema.parse(name), 160) || "Plugin";
  await tx
    .updateTable("pluginRegistryPlugins")
    .set({
      name: cleanName,
      source: sql`case when source ? 'installation'
        then jsonb_set(source, '{installation,title}', to_jsonb(${cleanName}::text))
        else source end`,
      updatedAt: mutation.state.now,
    })
    .where("id", "=", pluginId)
    .execute();
  await tx
    .selectFrom("transcriptItems")
    .select("id")
    .where("pluginId", "=", pluginId)
    .where("visible", "=", true)
    .orderBy("id")
    .forNoKeyUpdate()
    .execute();
  const cards = await tx
    .updateTable("transcriptItems")
    .set({ view: transcriptPreview({ title: cleanName }), revision: mutation.sequence })
    .where("pluginId", "=", pluginId)
    .where("visible", "=", true)
    .returningAll()
    .execute();
  for (const card of cards)
    mutation.change(
      {
        scopeKey: `thread:${card.threadId}`,
        entityKind: "item",
        entityId: card.id,
        operation: "upsert",
      },
      () => itemView(card),
    );
  mutation.bumpResource("tab");
}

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

  placements(owner: UserId) {
    return this.database
      .selectFrom("pluginRegistryPlugins as plugin")
      .leftJoin("pluginServers as placement", "placement.pluginId", "plugin.id")
      .innerJoin("personalSettings as home", "home.ownerId", "plugin.ownerId")
      .select([
        "plugin.id",
        "plugin.name",
        "plugin.deleting",
        "plugin.activeVersion",
        "placement.generation",
      ])
      .select(
        sql<RunnerId>`coalesce(placement.computer_id, plugin.source->>'computerId',
        home.agent_home_computer_id)`.as("computerId"),
      )
      .where("plugin.ownerId", "=", owner)
      .where("home.singletonKey", "=", "personal");
  }

  async localServerId(serverId: string): Promise<string | undefined> {
    const row = await this.database
      .selectFrom("pluginRegistryPlugins as plugin")
      .innerJoin("pluginRegistryVersions as version", (join) =>
        join
          .onRef("version.pluginId", "=", "plugin.id")
          .onRef("version.version", "=", "plugin.activeVersion"),
      )
      .select("plugin.id")
      .where(
        sql<boolean>`(version.server->>'backendServerId' = ${serverId}
        or (version.server->>'kind' = 'http' and plugin.id = ${serverId}))`,
      )
      .executeTakeFirst();
    return row?.id;
  }

  /** Renames any of the owner's published plugins; one outside them reads as not found. */
  async rename(owner: UserId, pluginId: string, name: string): Promise<void> {
    await commitPersonalMutation(this.database, async (tx, mutation) => {
      const plugin = await tx
        .selectFrom("pluginRegistryPlugins")
        .select("id")
        .where("id", "=", pluginId)
        .where("ownerId", "=", owner)
        .where("deleting", "=", false)
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (!plugin) throw refused("not_found", commandNotFoundMessage);
      await renamePluginRecord(tx, mutation, plugin.id, name);
    });
  }

  backend(owner: UserId, pluginId: string) {
    return this.backends(owner)
      .where("plugin.id", "=", pluginId)
      .where(sql<boolean>`not plugin.source ? 'serverPreparation'`)
      .executeTakeFirst();
  }

  private backends(owner: UserId, part = false) {
    return this.database
      .selectFrom("pluginRegistryPlugins as plugin")
      .innerJoin("pluginRegistryVersions as version", (join) =>
        join
          .onRef("version.pluginId", "=", "plugin.id")
          .onRef("version.version", "=", "plugin.activeVersion"),
      )
      .select("plugin.activeVersion")
      .select([
        sql<"engine" | "app" | "local-server" | "package">`case
          when version.sandbox is not null and not ${part} then 'engine'
          when version.server->>'kind' = 'http' or plugin.source->>'kind' = 'app' then 'app'
          when version.server->>'kind' in ('stdio', 'attach') then 'local-server'
          else 'package' end`.as("kind"),
        sql<string>`case when version.sandbox is not null and not ${part} then plugin.id
          else coalesce(version.server->>'backendServerId', plugin.id) end`.as("legacyId"),
        sql<string | null>`coalesce(plugin.source->>'packageId', version.server->>'dataKey')`.as(
          "packageId",
        ),
      ])
      .where("plugin.ownerId", "=", owner)
      .where("plugin.deleting", "=", false)
      .where("version.prunedAt", "is", null);
  }

  async reserveServerComponent(
    owner: UserId,
    parentId: string | undefined,
    backendId: string,
    kind: "app" | "local-server",
    key: string,
  ) {
    const reservation = {
      ownerId: owner,
      parentPluginId: parentId ?? null,
      backendId,
      kind,
      pendingKey: key,
      restoreVersion: null,
    };
    const pluginId = kind === "app" ? backendId : packagePluginId(backendId);
    const now = new Date();
    const created = await this.database
      .insertInto("pluginRegistryPlugins")
      .values({
        id: pluginId,
        ownerId: owner,
        name: "Server publication",
        source: jsonValue({
          kind: kind === "app" ? "app" : "package",
          serverPreparation: { ...reservation, key },
        }),
        namespace: null,
        description: null,
        threadId: null,
        runId: null,
        creationKey: null,
        originConnectionId: null,
        activeVersion: null,
        activeVersionBase: null,
        createdAt: now,
        updatedAt: now,
      })
      .onConflict((conflict) => conflict.column("id").doNothing())
      .returning("id")
      .executeTakeFirst();
    if (!created)
      throw refused("conflict", "The previous server publication is still being settled.");
    return { ...reservation, pluginId };
  }

  pendingServerComponents() {
    return this.database
      .selectFrom("pluginRegistryPlugins as plugin")
      .select("plugin.id as pluginId")
      .select([
        sql<UserId>`plugin.owner_id`.as("ownerId"),
        sql<string | null>`plugin.source->'serverPreparation'->>'parentPluginId'`.as(
          "parentPluginId",
        ),
        sql<string>`plugin.source->'serverPreparation'->>'backendId'`.as("backendId"),
        sql<"app" | "local-server">`plugin.source->'serverPreparation'->>'kind'`.as("kind"),
        sql<string>`plugin.source->'serverPreparation'->>'key'`.as("pendingKey"),
        sql<null>`null`.as("restoreVersion"),
      ])
      .where(sql<boolean>`plugin.source ? 'serverPreparation'`)
      .execute();
  }

  async abandonServerComponent(
    component: Pick<
      Awaited<ReturnType<PluginRegistryStore["reserveServerComponent"]>>,
      "pluginId" | "pendingKey"
    >,
  ) {
    await this.database
      .deleteFrom("pluginRegistryPlugins")
      .where("id", "=", component.pluginId)
      .where(sql<boolean>`source->'serverPreparation'->>'key' = ${component.pendingKey}`)
      .execute();
  }

  serverBackend(owner: UserId, pluginId: string) {
    return this.backends(owner, true)
      .innerJoin("pluginServers as placement", "placement.pluginId", "plugin.id")
      .select([
        "plugin.id as runtimePluginId",
        "placement.version as runtimeVersion",
        "placement.retired",
      ])
      .select(sql<boolean>`version.sandbox is not null`.as("hasSandbox"))
      .where("plugin.id", "=", pluginId)
      .where("version.server", "is not", null)
      .executeTakeFirst();
  }

  async componentProviders(owner: UserId, plugin?: string) {
    return this.database
      .selectFrom("pluginRegistryPlugins as plugin")
      .innerJoin("pluginRegistryVersions as version", (join) =>
        join
          .onRef("version.pluginId", "=", "plugin.id")
          .onRef("version.version", "=", "plugin.activeVersion"),
      )
      .innerJoin("pluginServers as placement", (join) =>
        join
          .onRef("placement.pluginId", "=", "plugin.id")
          .onRef("placement.version", "=", "version.version"),
      )
      .select(["plugin.id", "plugin.name", "plugin.namespace", "version.sandbox"])
      .select([
        sql<string>`coalesce(version.server->>'backendServerId', plugin.id)`.as("legacyId"),
        sql<
          string[]
        >`array(select tool.name from plugin_server_tools tool where tool.plugin_id = plugin.id
          and tool.version = version.version
          and (version.server->>'kind' = 'http' or tool.generation = placement.generation)
          and tool.status = 'active' order by tool.name)`.as("serverComponentToolNames"),
      ])
      .where("plugin.ownerId", "=", owner)
      .where("plugin.deleting", "=", false)
      .where("version.server", "is not", null)
      .$if(plugin !== undefined, (query) =>
        plugin!.startsWith("app_server_")
          ? query.where(
              sql<boolean>`coalesce(version.server->>'backendServerId', plugin.id) = ${plugin!.slice("app_server_".length)}`,
            )
          : query.where("plugin.id", "=", plugin!),
      )
      .execute();
  }

  serverPage(owner: UserId, pluginId: string, pinnedVersion?: number) {
    return this.backends(owner, true)
      .innerJoin("pluginServers as placement", (join) =>
        join
          .onRef("placement.pluginId", "=", "plugin.id")
          .onRef("placement.version", "=", "version.version"),
      )
      .select(["plugin.id as runtimePluginId", "version.version as runtimeVersion"])
      .where("plugin.id", "=", pluginId)
      .$if(pinnedVersion !== undefined, (query) =>
        query.where("version.version", "=", pinnedVersion!),
      )
      .where("version.pageSource", "=", "server")
      .where("version.server", "is not", null)
      .executeTakeFirst();
  }

  componentBackend(owner: UserId, componentId: string) {
    return this.backends(owner, true).where("plugin.id", "=", componentId).executeTakeFirst();
  }

  async serverToolNames(owner: UserId, pluginId: string) {
    const rows = await this.database
      .selectFrom("pluginServerTools as tool")
      .innerJoin("pluginRegistryPlugins as plugin", "plugin.id", "tool.pluginId")
      .select("tool.name")
      .where("plugin.ownerId", "=", owner)
      .where("plugin.id", "=", pluginId)
      .whereRef("tool.version", "=", "plugin.activeVersion")
      .where("tool.status", "=", "active")
      .orderBy("tool.name")
      .execute();
    return rows.map(({ name }) => name);
  }

  packageServer(owner: UserId, packageId: string) {
    return this.database
      .selectFrom("pluginRegistryPlugins as plugin")
      .select(["plugin.id", "plugin.activeVersion"])
      .where(
        sql<boolean>`plugin.source->>'packageId' = ${packageId}
        and plugin.source->>'kind' is distinct from 'engine'`,
      )
      .where("plugin.ownerId", "=", owner)
      .where("plugin.deleting", "=", false)
      .orderBy("plugin.id")
      .executeTakeFirst();
  }

  async engineVersion(owner: UserId, pluginId: string, version: number) {
    const row = await this.database
      .selectFrom("pluginRegistryVersions as version")
      .innerJoin("pluginRegistryPlugins as plugin", "plugin.id", "version.pluginId")
      .select("version.sandbox")
      .where("plugin.ownerId", "=", owner)
      .where("plugin.id", "=", pluginId)
      .where("plugin.deleting", "=", false)
      .where("version.version", "=", version)
      .where("version.prunedAt", "is", null)
      .executeTakeFirst();
    return row?.sandbox?.deploymentId;
  }

  async enginePublishedVersion(owner: UserId, pluginId: string, deployment: string) {
    return this.database
      .selectFrom("pluginRegistryVersions as version")
      .innerJoin("pluginRegistryPlugins as plugin", "plugin.id", "version.pluginId")
      .select("version.version")
      .where("plugin.ownerId", "=", owner)
      .where("plugin.id", "=", pluginId)
      .where(
        sql<boolean>`version.sandbox is not null and version.sandbox->>'deploymentId' = ${deployment}`,
      )
      .executeTakeFirst();
  }

  async sandboxPublication(owner: UserId, key: string) {
    const receipt = await this.database
      .selectFrom("pluginRegistryVersions as version")
      .innerJoin("pluginRegistryPlugins as plugin", "plugin.id", "version.pluginId")
      .select(["version.pluginId", "version.version", "version.sandbox"])
      .where("plugin.ownerId", "=", owner)
      .where("version.publishKey", "=", key)
      .executeTakeFirst();
    if (!receipt) return;
    if (!receipt.sandbox)
      throw new OpensteerError({
        code: "conflict",
        message: "The previous publication has an unconfirmed outcome.",
        reason: "outcome_unknown",
      });
    return { pluginId: receipt.pluginId, version: receipt.version };
  }

  async recordInterruptedSandboxPublication(owner: UserId, pluginId: string, key: string) {
    await this.database.transaction().execute(async (tx) => {
      const plugin = await tx
        .selectFrom("pluginRegistryPlugins")
        .select("latestVersion")
        .where("id", "=", pluginId)
        .where("ownerId", "=", owner)
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (!plugin) return;
      const receipt = await tx
        .selectFrom("pluginRegistryVersions")
        .select("version")
        .where("pluginId", "=", pluginId)
        .where("publishKey", "=", key)
        .executeTakeFirst();
      if (receipt) return;
      const version = plugin.latestVersion + 1;
      const now = new Date();
      await tx
        .updateTable("pluginRegistryPlugins")
        .set({ latestVersion: version })
        .where("id", "=", pluginId)
        .execute();
      await tx
        .insertInto("pluginRegistryVersions")
        .values({
          pluginId,
          version,
          publishKey: key,
          publishCallerKey: owner,
          createdAt: now,
          prunedAt: now,
          sandbox: null,
          pages: null,
          server: null,
          pageSource: null,
          packageDigest: null,
          packageFormat: null,
          packageManifest: null,
          createdByRun: null,
        })
        .execute();
    });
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
              sql<boolean>`case when version.page_source in ('pages', 'server') then true
              else coalesce((version.sandbox->>'hasPage')::boolean, false) end`,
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
      .leftJoin("pluginServers as placement", (join) =>
        join
          .onRef("placement.pluginId", "=", "plugin.id")
          .onRef("placement.version", "=", "version.version"),
      )
      .select([
        "plugin.originConnectionId",
        "plugin.name",
        "plugin.namespace",
        "version.version",
        "version.sandbox",
        "version.server",
        "plugin.activationGeneration",
        "placement.pluginId as runtimePluginId",
        "placement.version as runtimeVersion",
      ])
      .where("plugin.ownerId", "=", owner)
      .where("plugin.id", "=", id)
      .where("plugin.deleting", "=", false)
      .where("version.prunedAt", "is", null)
      .executeTakeFirst();
  }

  async enginePage(owner: UserId, id: string, deployment: string): Promise<boolean | undefined> {
    const row = await this.database
      .selectFrom("pluginRegistryVersions as version")
      .innerJoin("pluginRegistryPlugins as plugin", "plugin.id", "version.pluginId")
      .select(
        sql<boolean | null>`case when version.page_source in ('pages', 'server') then true
        else (version.sandbox->>'hasPage')::boolean end`.as("hasPage"),
      )
      .where("plugin.ownerId", "=", owner)
      .where("plugin.id", "=", id)
      .where(
        sql<boolean>`version.sandbox is not null and version.sandbox->>'deploymentId' = ${deployment}`,
      )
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
    return this.database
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
        "version.pageSource",
        sql<boolean>`coalesce(version.sandbox is not null, false)`.as("sandbox"),
        sql<"http" | "stdio" | "attach" | null>`version.server->>'kind'`.as("server"),
        sql<boolean>`case when version.page_source in ('pages', 'server') then true
          else coalesce((version.sandbox->>'hasPage')::boolean, false) end`.as("hasPage"),
      ])
      .where("plugin.ownerId", "=", owner)
      .where("plugin.deleting", "=", false)
      .$if(pluginId !== undefined, (query) => query.where("plugin.id", "=", pluginId!))
      .orderBy("plugin.id")
      .execute();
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
}
