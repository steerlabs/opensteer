import { isDeepStrictEqual } from "node:util";
import { commandNotFoundMessage } from "./resource-access.js";
import { lockPersonalSyncState, withPersonalReadTransaction } from "./personal-transaction.js";
import { publishThreadCard } from "./message-visibility.js";
import { transcriptPreview } from "./transcript-store.js";
import { TabStore } from "./tab-store.js";
import {
  PluginHostingStore,
  isShareablePage,
  revokePluginAccess,
  type PluginHostedRecord,
} from "./plugin-hosting-store.js";
import {
  PluginServerStore,
  carryPluginServerCatalogue,
  pluginPlacement,
  type PluginPlacedServer,
  type PluginPlacement,
  type PluginServerDescriptor,
  type PluginStagedServer,
} from "./plugin-server-store.js";
import { findPersonalSettings, requirePersonalOwner } from "./personal-settings-store.js";
import { AgentConnectionStore, type PluginBindingRequest } from "./agent-connection-store.js";
import { PluginRegistryStore, renamePluginRecord } from "./plugin-registry-store.js";
import { isRecord } from "@opensteer/shared/isRecord";
import { outsideName } from "@opensteer/shared/outsideName";
import { LocalMcpLaunchSchema } from "@opensteer/integration-core";
import { localMcpLaunchDigest } from "@opensteer/integration-core/digest";
import {
  activePersonalMutation,
  commitPersonalMutation,
  type PersonalMutation,
} from "./personal-mutation.js";
import {
  administrationCommand,
  type AdministrationCommandIdentity,
  type CommandIdentity,
} from "./administration-command.js";
import { createHash, randomUUID } from "node:crypto";
import { sql, type Kysely, type NotNull, type Selectable, type Transaction } from "kysely";
import {
  AppNameSchema,
  AppBundleManifestSchema,
  appBundleMaxBytes,
  appBundleMaxFiles,
  appMaxBytes,
  OpensteerError,
  type UserId,
  type RunnerId,
  type RunId,
  type ThreadId,
} from "@opensteer/core";
import type { DatabaseSchema, PluginStaticPages } from "./schema.js";
import { jsonValue } from "./store-primitives.js";
import { placedRunnerPlugins } from "./local-mcp-server-store.js";
import { topLevelThread } from "./thread-lineage.js";

/** Keep a manifest's display label clean without changing its package or server keys. */
export function cleanPluginDeviceName(manifest: Readonly<Record<string, unknown>>) {
  const extensions = manifest.extensions;
  if (!isRecord(extensions)) return manifest;
  const opensteer = extensions["com.opensteer"];
  if (!isRecord(opensteer)) return manifest;
  const device = opensteer.device;
  if (!isRecord(device) || typeof device.name !== "string") return manifest;
  return {
    ...manifest,
    extensions: {
      ...extensions,
      "com.opensteer": {
        ...opensteer,
        device: { ...device, name: outsideName(device.name, 80) || "Device" },
      },
    },
  };
}

export function packagePluginId(packageId: string, domain: "package" | "server" = "package") {
  const hash = createHash("sha256").update(`opensteer:plugin:${domain}:${packageId}`).digest("hex");
  return `app_${hash.slice(0, 8)}-${hash.slice(8, 12)}-8${hash.slice(13, 16)}-a${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

/** Package provenance is retained for existing Runner data keys and manifest discovery. */
export function packagePlugins(database: Kysely<DatabaseSchema>, packageId?: string) {
  return database
    .selectFrom("plugins as plugin")
    .where(sql<boolean>`plugin.source ? 'packageId'`)
    .where(sql<boolean>`plugin.source->>'kind' is distinct from 'engine'`)
    .where("plugin.deleting", "=", false)
    .$if(packageId !== undefined, (query) =>
      query.where(sql<boolean>`plugin.source->>'packageId' = ${packageId!}`),
    );
}

export class PluginPackageStore {
  private readonly database: Kysely<DatabaseSchema>;
  constructor(database: Kysely<DatabaseSchema>) {
    this.database = database;
  }

  async assertCanRemove(pluginId: string, actor: { readonly userId: UserId }) {
    await requirePersonalOwner(this.database, actor.userId);
    const plugin = await packagePlugins(this.database, pluginId)
      .select("id")
      .where("ownerId", "=", actor.userId)
      .executeTakeFirst();
    if (!plugin) throw new OpensteerError({ code: "not_found", message: "Plugin not found" });
  }

  async setupThread(threadId: ThreadId): Promise<ThreadId | null> {
    return (await topLevelThread(this.database, threadId))?.threadId ?? null;
  }

  async recordSetupThread(pluginId: string, setupThreadId: ThreadId | null) {
    await this.database
      .updateTable("plugins")
      .set({ threadId: setupThreadId })
      .where(sql<boolean>`source->>'packageId' = ${pluginId}`)
      .execute();
  }

  async list() {
    const plugins = await packagePlugins(this.database)
      .selectAll("plugin")
      .select(sql<string>`plugin.source->>'packageId'`.as("packageId"))
      .orderBy("plugin.id")
      .execute();
    if (!plugins.length) return [];
    const ids = plugins.map((row) => row.id);
    const [versions, servers] = await Promise.all([
      this.database
        .selectFrom("pluginVersions")
        .selectAll()
        .where("pluginId", "in", ids)
        .where("packageDigest", "is not", null)
        .where("packageManifest", "is not", null)
        .where("prunedAt", "is", null)
        .orderBy("version")
        .execute(),
      this.database
        .selectFrom(placedRunnerPlugins(this.database).as("server"))
        .selectAll()
        .where("pluginId", "in", ids)
        .execute(),
    ]);
    const byPackage = new Map(plugins.map((plugin) => [plugin.packageId, plugin]));
    return [...byPackage.values()].map((plugin) => ({
      id: plugin.packageId,
      name: typeof plugin.source.packageName === "string" ? plugin.source.packageName : plugin.name,
      scope: "deployment" as const,
      source: plugin.source,
      installedBy: plugin.ownerId,
      originConnectionId: plugin.originConnectionId,
      setupThreadId: plugin.threadId,
      currentVersionId: plugin.activeVersion === null ? null : String(plugin.activeVersion),
      createdAt: plugin.createdAt,
      updatedAt: plugin.updatedAt,
      versions: versions
        .filter((row) => row.pluginId === plugin.id)
        .map((row) => ({
          id: String(row.version),
          pluginId: plugin.packageId,
          digest: row.packageDigest!,
          manifest: row.packageManifest!,
          pages: row.pages,
          packageFormat: row.packageFormat,
          createdAt: row.createdAt,
        })),
      servers: servers
        .filter((server) =>
          plugins.some(
            ({ id, packageId }) => id === server.pluginId && packageId === plugin.packageId,
          ),
        )
        .map((server) => ({
          ...server,
          transport: { type: "runner" as const, runnerId: server.runnerId, launch: server.launch },
        })),
    }));
  }

  async listForUser(actorUserId: UserId) {
    await requirePersonalOwner(this.database, actorUserId);
    return this.list();
  }

  async current(ownerUserId: UserId) {
    await requirePersonalOwner(this.database, ownerUserId);
    const [rows, settings] = await Promise.all([
      packagePlugins(this.database)
        .innerJoin("pluginVersions as version", (join) =>
          join
            .onRef("version.pluginId", "=", "plugin.id")
            .onRef("version.version", "=", "plugin.activeVersion"),
        )
        .select([
          "plugin.id as canonicalId",
          "plugin.name",
          "version.packageDigest as digest",
          "version.packageManifest as manifest",
        ])
        .select(sql<string>`plugin.source->>'packageId'`.as("id"))
        .where("plugin.ownerId", "=", ownerUserId)
        .where("version.packageDigest", "is not", null)
        .where("version.packageManifest", "is not", null)
        .where("version.prunedAt", "is", null)
        .orderBy("plugin.id")
        .execute(),
      this.database
        .selectFrom("pluginOwnerSettings")
        .selectAll()
        .where("ownerUserId", "=", ownerUserId)
        .execute(),
    ]);
    const denied = new Set(
      settings.flatMap((setting) =>
        setting.target.kind === "plugin" && !setting.enabled ? [setting.target.pluginId] : [],
      ),
    );
    return [
      ...new Map(
        rows
          .filter(({ canonicalId, id }) => !denied.has(id) && !denied.has(canonicalId))
          .map(({ id, name, digest, manifest }) => [
            id,
            { id, name, digest: digest!, manifest: manifest! },
          ]),
      ).values(),
    ];
  }

  async install(
    input: {
      id: string;
      name: string;
      source: Readonly<Record<string, unknown>>;
      actorUserId: UserId;
      digest: string;
      packageFormat: string;
      manifest: Readonly<Record<string, unknown>>;
      pages?: PluginStaticPages | undefined;
      setupThreadId?: ThreadId | null;
      originConnectionId?: string | undefined;
    },
    transaction?: Transaction<DatabaseSchema>,
  ) {
    if (input.name === "opensteer")
      throw new OpensteerError({
        code: "bad_request",
        message: "The plugin name opensteer is reserved",
      });
    const persist = async (tx: Transaction<DatabaseSchema>) => {
      await requirePersonalOwner(tx, input.actorUserId);
      const existing = await packagePlugins(tx)
        .select("id")
        .where("ownerId", "=", input.actorUserId)
        .where(sql<boolean>`coalesce(plugin.source->>'packageName', plugin.name) = ${input.name}`)
        .executeTakeFirst();
      if (existing)
        throw new OpensteerError({
          code: "conflict",
          message: `${input.name} was registered by another call at the same time.`,
          next: "Register it again to update that one.",
        });
      const pluginId = packagePluginId(input.id);
      const now = new Date();
      await tx
        .insertInto("plugins")
        .values({
          id: pluginId,
          ownerId: input.actorUserId,
          name: input.name,
          namespace: null,
          description:
            typeof input.manifest.description === "string" ? input.manifest.description : null,
          source: jsonValue({
            ...input.source,
            kind: "package",
            packageId: input.id,
            packageName: input.name,
          }),
          threadId: input.setupThreadId ?? null,
          runId: null,
          creationKey: null,
          originConnectionId: input.originConnectionId ?? null,
          activeVersion: 1,
          activeVersionBase: null,
          latestVersion: 1,
          createdAt: now,
          updatedAt: now,
        })
        .onConflict((conflict) =>
          conflict.column("id").doUpdateSet(({ ref }) => ({
            ownerId: ref("excluded.ownerId"),
            name: ref("excluded.name"),
            description: ref("excluded.description"),
            source: sql`plugins.source || excluded.source`,
            threadId: ref("excluded.threadId"),
            originConnectionId: ref("excluded.originConnectionId"),
            latestVersion: 1,
            activeVersion: 1,
          })),
        )
        .execute();
      await insertPackageVersion(tx, pluginId, 1, input, null, now);
    };
    return transaction ? persist(transaction) : commitPersonalMutation(this.database, persist);
  }

  async update(
    input: {
      pluginId: string;
      source?: Readonly<Record<string, unknown>>;
      digest: string;
      packageFormat: string;
      manifest: Readonly<Record<string, unknown>>;
      pages?: PluginStaticPages | undefined;
      setupThreadId?: ThreadId | null;
    },
    transaction?: Transaction<DatabaseSchema>,
  ) {
    const persist = async (tx: Transaction<DatabaseSchema>) => {
      const owner = transaction ? undefined : (await findPersonalSettings(tx))?.ownerId;
      const found = owner
        ? await new PluginRegistryStore(tx).packageServer(owner, input.pluginId)
        : undefined;
      const bind =
        found && owner
          ? await new AgentConnectionStore(tx).preparePluginBindingCommit(tx, {
              userId: owner,
              pluginId: found.id,
              originConnectionId: null,
              subject: { kind: "person" },
            })
          : undefined;
      const plugins = await packagePlugins(tx, input.pluginId)
        .selectAll("plugin")
        .orderBy("plugin.id")
        .forNoKeyUpdate("plugin")
        .execute();
      if (!plugins.length)
        throw new OpensteerError({ code: "not_found", message: "Plugin not found" });
      for (const plugin of plugins) {
        const packageName = plugin.source.packageName ?? plugin.name;
        if (input.manifest.name !== packageName)
          throw new OpensteerError({
            code: "bad_request",
            message: "A plugin update must keep its name",
          });
        const now = new Date();
        const active =
          plugin.activeVersion === null
            ? undefined
            : await tx
                .selectFrom("pluginVersions")
                .selectAll()
                .where("pluginId", "=", plugin.id)
                .where("version", "=", plugin.activeVersion)
                .executeTakeFirst();
        const version = plugin.latestVersion + 1;
        await insertPackageVersion(tx, plugin.id, version, input, active?.server ?? null, now);
        await tx
          .updateTable("plugins")
          .set({
            latestVersion: version,
            activeVersion: version,
            ...(input.setupThreadId !== undefined ? { threadId: input.setupThreadId } : {}),
            ...(input.source ? { source: jsonValue({ ...plugin.source, ...input.source }) } : {}),
            updatedAt: now,
          })
          .where("id", "=", plugin.id)
          .execute();
        if (!transaction && active?.server) {
          await tx
            .updateTable("pluginServers")
            .set({ version })
            .where("pluginId", "=", plugin.id)
            .where("version", "=", active.version)
            .execute();
          if (bind && found?.id === plugin.id) await bind(plugin.id, version);
        }
      }
    };
    return transaction ? persist(transaction) : commitPersonalMutation(this.database, persist);
  }

  async upgradePackage(input: {
    readonly pluginId: string;
    readonly fromVersionId: string;
    readonly digest: string;
    readonly packageFormat: string;
  }) {
    await commitPersonalMutation(this.database, async (tx, mutation) => {
      const owner = (await findPersonalSettings(tx))?.ownerId;
      if (!owner) return;
      const prior = await new PluginRegistryStore(tx).packageServer(owner, input.pluginId);
      const bind = prior
        ? await new AgentConnectionStore(tx).preparePluginBindingCommit(tx, {
            userId: owner,
            pluginId: prior.id,
            originConnectionId: null,
            subject: { kind: "person" },
          })
        : undefined;
      const plugins = await packagePlugins(tx, input.pluginId)
        .innerJoin("pluginVersions as version", (join) =>
          join
            .onRef("version.pluginId", "=", "plugin.id")
            .onRef("version.version", "=", "plugin.activeVersion"),
        )
        .selectAll("version")
        .select("plugin.latestVersion")
        .where("plugin.ownerId", "=", owner)
        .orderBy("plugin.id")
        .forNoKeyUpdate("plugin")
        .execute();
      if (!plugins.some(({ version }) => String(version) === input.fromVersionId)) return;
      const versions: {
        pluginId: string;
        before: number;
        after: number;
        launch?: { before: string; after: string };
      }[] = [];
      const placements: { pluginId: string; before: number; after: number; generation: number }[] =
        [];
      for (const active of plugins) {
        if (!active.packageManifest || !active.packageDigest) continue;
        const server =
          active.server &&
          active.server.kind !== "http" &&
          active.server.launch.type === "stdio" &&
          active.server.launch.packageDigest === active.packageDigest
            ? {
                ...active.server,
                snapshotDigest: input.digest,
                launch: { ...active.server.launch, packageDigest: input.digest },
              }
            : active.server;
        const version = active.latestVersion + 1;
        const now = new Date();
        await insertPackageVersion(
          tx,
          active.pluginId,
          version,
          {
            ...input,
            manifest: active.packageManifest,
            ...(active.pages ? { pages: active.pages } : {}),
          },
          server,
          now,
        );
        await tx
          .updateTable("plugins")
          .set({
            activeVersion: version,
            latestVersion: version,
            updatedAt: now,
          })
          .where("id", "=", active.pluginId)
          .execute();
        const updatedLaunch =
          server &&
          server !== active.server &&
          active.server &&
          server.kind === "stdio" &&
          active.server.kind === "stdio"
            ? {
                before: localMcpLaunchDigest(LocalMcpLaunchSchema.parse(active.server.launch)),
                after: localMcpLaunchDigest(LocalMcpLaunchSchema.parse(server.launch)),
              }
            : undefined;
        if (active.pluginId === prior?.id) await bind?.(active.pluginId, version);
        versions.push({
          pluginId: active.pluginId,
          before: active.version,
          after: version,
          ...(updatedLaunch ? { launch: updatedLaunch } : {}),
        });
      }
      for (const { pluginId, before, after, launch } of versions) {
        const placement = await tx
          .updateTable("pluginServers")
          .set((eb) => ({
            version: after,
            ...(launch
              ? {
                  approvedLaunchDigest: eb
                    .case()
                    .when("approvedLaunchDigest", "=", launch.before)
                    .then(launch.after)
                    .else(eb.ref("approvedLaunchDigest"))
                    .end(),
                }
              : {}),
          }))
          .where("pluginId", "=", pluginId)
          .where("version", "=", before)
          .returning(sql<number>`generation::integer`.as("generation"))
          .executeTakeFirst();
        if (placement)
          placements.push({ pluginId, before, after, generation: placement.generation });
      }
      // Both digests name the same verified files, so the running catalog survives the rehash.
      if (placements.length) {
        const tools = await tx
          .selectFrom("pluginServerTools")
          .select(["id", "pluginId"])
          .where((eb) =>
            eb.or(
              placements.map(({ pluginId, before, generation }) =>
                eb.and([
                  eb("pluginId", "=", pluginId),
                  eb("version", "=", before),
                  eb("generation", "=", generation),
                ]),
              ),
            ),
          )
          .orderBy("id")
          .forNoKeyUpdate()
          .execute();
        for (const { pluginId, after } of placements) {
          const ids = tools.filter((tool) => tool.pluginId === pluginId).map(({ id }) => id);
          if (ids.length)
            await tx
              .updateTable("pluginServerTools")
              .set({ version: after })
              .where("id", "in", ids)
              .execute();
        }
      }
      for (const { pluginId, before, after, generation } of placements) {
        await tx
          .updateTable("pluginServerToolDefinitions")
          .set({ version: after })
          .where("pluginId", "=", pluginId)
          .where("version", "=", before)
          .where("generation", "=", generation)
          .execute();
      }
      mutation.bumpResource("plugin");
    });
  }

  async pendingDataRemovals(runnerId?: RunnerId) {
    let query = this.database
      .selectFrom("runnerPluginDataRemovals as removal")
      .select(["removal.runnerId", "removal.pluginId"])
      .where(({ not, exists, selectFrom }) =>
        not(
          exists(
            selectFrom("plugins as plugin")
              .select("plugin.id")
              .where(sql<boolean>`plugin.source->>'packageId' = removal.plugin_id`),
          ),
        ),
      );
    if (runnerId) query = query.where("removal.runnerId", "=", runnerId);
    return query.execute();
  }

  async confirmDataRemoval(runnerId: RunnerId, pluginId: string) {
    await this.database
      .deleteFrom("runnerPluginDataRemovals")
      .where("runnerId", "=", runnerId)
      .where("pluginId", "=", pluginId)
      .execute();
  }

  async remove(pluginId: string, administration?: AdministrationCommandIdentity | undefined) {
    await commitPersonalMutation(this.database, async (tx) =>
      administrationCommand(tx, administration, async () => {
        const rows = await tx
          .selectFrom("plugins")
          .select("id")
          .where(sql<boolean>`source->>'packageId' = ${pluginId}`)
          .where(sql<boolean>`source->>'kind' is distinct from 'engine'`)
          .orderBy("id")
          // FOR UPDATE: The package's registry rows are about to be deleted.
          .forUpdate()
          .execute();
        if (!rows.length) return;
        await tx
          .deleteFrom("plugins")
          .where(
            "id",
            "in",
            rows.map(({ id }) => id),
          )
          .execute();
      }),
    );
  }
}

async function insertPackageVersion(
  tx: Transaction<DatabaseSchema>,
  pluginId: string,
  version: number,
  input: {
    digest: string;
    packageFormat: string;
    manifest: Readonly<Record<string, unknown>>;
    pages?: PluginStaticPages | undefined;
  },
  server: import("kysely").Selectable<DatabaseSchema["pluginVersions"]>["server"],
  createdAt: Date,
) {
  await tx
    .insertInto("pluginVersions")
    .values({
      pluginId,
      version,
      createdAt,
      sandbox: null,
      server: server ? jsonValue(server) : null,
      pages: input.pages ? jsonValue(input.pages) : null,
      pageSource: input.pages ? "pages" : null,
      packageDigest: input.digest,
      packageFormat: input.packageFormat,
      packageManifest: jsonValue(cleanPluginDeviceName(input.manifest)),
      createdByRun: null,
      publishCallerKey: null,
      publishKey: null,
      prunedAt: null,
    })
    .execute();
}

export const pluginListLimit = 500;
const pluginVersionRetentionLimit = 20;

export type PluginSandbox = NonNullable<Selectable<DatabaseSchema["pluginVersions"]>["sandbox"]>;
export type PluginPageSource = Selectable<DatabaseSchema["pluginVersions"]>["pageSource"];

export interface PluginParts {
  readonly sandbox?: PluginSandbox | null;
  readonly pages?: PluginStaticPages | null;
  readonly server?: PluginServerDescriptor | null;
  readonly pageSource: PluginPageSource;
}

export type PluginVersion = Omit<Selectable<DatabaseSchema["pluginVersions"]>, "server"> & {
  readonly server: PluginServerDescriptor | null;
  readonly author: "catalog" | "agent";
};

export interface PluginRecord extends Selectable<DatabaseSchema["plugins"]> {
  readonly version: PluginVersion | null;
  readonly placement: PluginPlacement | null;
  readonly hosted: PluginHostedRecord | null;
  readonly shared: boolean;
  readonly access: "all" | "off";
  readonly author: "catalog" | "agent";
}

export interface PluginInventoryItem {
  readonly id: string;
  readonly name: string;
  readonly threadId: ThreadId | null;
  readonly namespace: string | null;
  readonly description: string | null;
  readonly version: number;
  readonly activationGeneration: number;
  readonly sandbox: boolean;
  readonly pages: boolean;
  readonly server: boolean;
  readonly transportId: string | null;
  readonly pageSource: PluginPageSource;
  readonly placement: PluginPlacement | null;
  readonly hosted: Pick<PluginHostedRecord, "status" | "kind"> | null;
  readonly shared: boolean;
  readonly access: "all" | "off";
  readonly author: "catalog" | "agent";
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface PluginInventoryCursor {
  readonly name: string;
  readonly id: string;
}

export interface PluginInventoryInput {
  readonly hasPage?: boolean;
  readonly query?: string;
  readonly cursor?: PluginInventoryCursor;
  readonly limit: number;
  readonly pluginIds?: readonly string[];
}

export interface PluginInventoryPage {
  readonly items: readonly PluginInventoryItem[];
  readonly nextCursor: PluginInventoryCursor | null;
}

export interface PluginCommitReceipt {
  readonly pluginId: string;
  readonly version: number;
  readonly activationGeneration: number;
  readonly retiredServer: PluginPlacedServer | null;
  readonly revokedAccess: readonly string[];
}

export interface PluginReserveInput {
  readonly ownerId: UserId;
  readonly pluginId?: string;
  readonly name: string;
  readonly callerKey: string;
  readonly publishKey: string;
  readonly source: Readonly<Record<string, unknown>>;
  readonly namespace?: string | null;
  readonly description?: string | null;
  readonly threadId?: ThreadId | null;
  readonly runId?: RunId | null;
  readonly originConnectionId?: string | null;
  readonly admit?: PluginAdmission;
}

export type PluginReservation =
  | { readonly kind: "replay"; readonly receipt: PluginCommitReceipt }
  | {
      readonly kind: "reserved";
      readonly pluginId: string;
      readonly nextVersion: number;
    };

export type PluginAdmission = (tx: Transaction<DatabaseSchema>) => Promise<void>;

export interface PluginCommitInput extends PluginParts {
  readonly ownerId: UserId;
  readonly pluginId: string;
  readonly nextVersion: number;
  readonly callerKey: string;
  readonly publishKey: string;
  readonly name: string;
  readonly namespace?: string | null;
  readonly description?: string | null;
  readonly source?: Readonly<Record<string, unknown>>;
  readonly threadId?: ThreadId | null;
  readonly runId?: RunId | null;
  readonly author?: "catalog" | "agent";
  readonly stagedServer?: PluginStagedServer;
  readonly binding?: Omit<PluginBindingRequest, "userId" | "pluginId">;
  readonly identity?: CommandIdentity;
  readonly admit?: PluginAdmission;
}

export interface PluginActivateInput {
  readonly ownerId: UserId;
  readonly pluginId: string;
  readonly version: number;
  readonly expectedVersion: number;
  readonly binding?: Omit<PluginBindingRequest, "userId" | "pluginId">;
  readonly identity?: CommandIdentity;
  readonly admit?: PluginAdmission;
}

export function pluginMissing() {
  return new OpensteerError({ code: "not_found", message: commandNotFoundMessage });
}

const versionChanged = () =>
  new OpensteerError({
    code: "conflict",
    message: "The plugin version changed.",
  });

export async function lockPlugin(
  tx: Transaction<DatabaseSchema>,
  owner: UserId,
  pluginId: string,
  options?: { readonly draft?: boolean; readonly deleting?: boolean },
) {
  const plugin = await tx
    .selectFrom("plugins")
    .selectAll()
    .where("ownerId", "=", owner)
    .where("id", "=", pluginId)
    .forNoKeyUpdate()
    .executeTakeFirst();
  if (
    !plugin ||
    (!options?.deleting && plugin.deleting) ||
    (!options?.draft && plugin.activeVersion === null)
  )
    throw pluginMissing();
  return plugin;
}

function versionsQuery(db: Kysely<DatabaseSchema>) {
  return db
    .selectFrom("pluginVersions as version")
    .innerJoin("plugins as plugin", "plugin.id", "version.pluginId")
    .leftJoin("pluginAgentSettings as settings", (join) =>
      join
        .onRef("settings.ownerUserId", "=", "plugin.ownerId")
        .onRef("settings.pluginId", "=", "plugin.id"),
    )

    .select([
      "version.pluginId",
      "version.version",
      "version.sandbox",
      "version.pages",
      "version.pageSource",
      "version.packageDigest",
      "version.packageFormat",
      "version.packageManifest",
      "version.createdByRun",
      "version.publishCallerKey",
      "version.publishKey",
      "version.publishReceipt",
      "version.prunedAt",
      "version.createdAt",
    ])
    .select([
      sql<PluginServerDescriptor | null>`version.server`.as("server"),
      sql<PluginVersion["author"]>`coalesce(settings.version_authors->>version.version::text,
        case when version.version = plugin.active_version then settings.author end, 'agent')`.as(
        "author",
      ),
    ]);
}

function activeEnabledVersions(db: Kysely<DatabaseSchema>, owner: UserId) {
  return db
    .selectFrom("plugins as plugin")
    .innerJoin("pluginVersions as version", (join) =>
      join
        .onRef("version.pluginId", "=", "plugin.id")
        .onRef("version.version", "=", "plugin.activeVersion"),
    )
    .leftJoin("pluginAgentSettings as settings", (join) =>
      join
        .onRef("settings.ownerUserId", "=", "plugin.ownerId")
        .onRef("settings.pluginId", "=", "plugin.id"),
    )
    .where("plugin.ownerId", "=", owner)
    .where("plugin.deleting", "=", false)
    .where("version.prunedAt", "is", null)
    .where("settings.access", "is distinct from", "off");
}

const shared = sql<boolean>`exists (
  select 1 from plugin_access access where access.plugin_id = plugin.id
    and access.revoked_at is null and (access.expires_at is null or access.expires_at > now())
)`.as("shared");

function pluginName(name: string) {
  return outsideName(AppNameSchema.parse(name), 160) || "Plugin";
}

function validateParts(parts: PluginParts) {
  if (!parts.sandbox && !parts.pages && !parts.server)
    throw new OpensteerError({ code: "bad_request", message: "Publish at least one plugin part." });
  if (
    (parts.pageSource === "pages" && !parts.pages) ||
    (parts.pageSource === "sandbox" && !parts.sandbox?.hasPage) ||
    (parts.pageSource === "server" &&
      (parts.server?.kind !== "start" || parts.server.spec.page === false))
  )
    throw new OpensteerError({
      code: "bad_request",
      message: "The plugin's page source is unavailable.",
    });
  if (parts.pages) {
    const { sha256, bundle, sizeBytes } = parts.pages;
    if (
      Boolean(sha256) === Boolean(bundle) ||
      !Number.isSafeInteger(sizeBytes) ||
      sizeBytes < 1 ||
      sizeBytes > (bundle ? appBundleMaxBytes : appMaxBytes) ||
      (sha256 && !/^[a-f0-9]{64}$/u.test(sha256)) ||
      (bundle &&
        (!AppBundleManifestSchema.safeParse(bundle).success ||
          !bundle["index.html"] ||
          Object.keys(bundle).length > appBundleMaxFiles))
    )
      throw new OpensteerError({
        code: "bad_request",
        message: "The plugin's static pages are invalid.",
      });
  }
}

async function lockCardThreads(
  tx: Transaction<DatabaseSchema>,
  pluginId: string,
  threadId?: ThreadId | null,
) {
  await tx
    .selectFrom("threads")
    .select("id")
    .where((eb) =>
      eb.or([
        eb(
          "id",
          "in",
          eb.selectFrom("transcriptItems").select("threadId").where("pluginId", "=", pluginId),
        ),
        ...(threadId ? [eb("id", "=", threadId)] : []),
      ]),
    )
    .orderBy("id")
    .forNoKeyUpdate()
    .execute();
}

async function pruneInactivePayloads(
  tx: Transaction<DatabaseSchema>,
  pluginId: string,
  latest: number,
) {
  const floor = latest - pluginVersionRetentionLimit + 1;
  if (floor <= 1) return;
  const rows = await tx
    .selectFrom("pluginVersions as version")
    .select("version.version")
    .where("version.pluginId", "=", pluginId)
    .where("version.version", "<", floor)
    .where("version.prunedAt", "is", null)
    .where("version.sandbox", "is", null)
    .where("version.packageDigest", "is", null)
    .where(
      sql<boolean>`
      version.version is distinct from (
        select max(server.version) from plugin_versions server
        where server.plugin_id = version.plugin_id and server.server is not null
      ) and not exists (
        select 1 from plugin_servers placement where placement.plugin_id = version.plugin_id
          and placement.version = version.version
      ) and not exists (
        select 1 from plugin_hosted_deployments hosted where hosted.plugin_id = version.plugin_id
          and version.version in (hosted.live_version, hosted.operation_version, hosted.failure_version)
      ) and not exists (
        select 1 from plugin_server_attempts attempt where attempt.resource_id = version.plugin_id
          and attempt.backend = 'hosted' and attempt.generation = version.version
          and attempt.terminal_evidence_at is null
      )
    `,
    )
    .orderBy("version.version")
    .forNoKeyUpdate()
    .execute();
  if (rows.length)
    await tx
      .updateTable("pluginVersions")
      .set({
        pages: null,
        server: null,
        pageSource: null,
        prunedAt: new Date(),
      })
      .where("pluginId", "=", pluginId)
      .where(
        "version",
        "in",
        rows.map(({ version }) => version),
      )
      .execute();
}

/** Records who wrote a version, under the plugin's version number: the one key authors have. */
export async function setPluginAuthor(
  tx: Transaction<DatabaseSchema>,
  ownerId: UserId,
  pluginId: string,
  version: number,
  author?: "catalog" | "agent",
) {
  const previous = await tx
    .selectFrom("pluginAgentSettings")
    .select("versionAuthors")
    .where("ownerUserId", "=", ownerId)
    .where("pluginId", "=", pluginId)
    .executeTakeFirst();
  const chosen = author ?? previous?.versionAuthors[version] ?? "agent";
  const versionAuthors = jsonValue({ ...previous?.versionAuthors, [version]: chosen });
  await tx
    .insertInto("pluginAgentSettings")
    .values({
      ownerUserId: ownerId,
      pluginId,
      access: "all",
      author: chosen,
      versionAuthors,
    })
    .onConflict((conflict) =>
      conflict.columns(["ownerUserId", "pluginId"]).doUpdateSet({ author: chosen, versionAuthors }),
    )
    .execute();
}

async function updateCards(
  tx: Transaction<DatabaseSchema>,
  mutation: PersonalMutation,
  pluginId: string,
  name: string,
  version: number,
  threadId?: ThreadId | null,
  runId?: RunId | null,
) {
  const cards = await tx
    .selectFrom("transcriptItems")
    .select(["id", "threadId", "runId", "createdAt"])
    .where("pluginId", "=", pluginId)
    .where("visible", "=", true)
    .orderBy("id")
    .execute();
  const view = transcriptPreview({ title: name, version });
  for (const card of cards)
    await publishThreadCard(tx, mutation, { ...card, kind: "plugin", pluginId, view });
  if (threadId && !cards.some((card) => card.threadId === threadId)) {
    const prior = await tx
      .selectFrom("transcriptItems")
      .select("id")
      .where("pluginId", "=", pluginId)
      .where("threadId", "=", threadId)
      .executeTakeFirst();
    await publishThreadCard(tx, mutation, {
      id: prior?.id ?? (cards.length ? `app:${threadId}:${pluginId}` : `app:${pluginId}`),
      threadId,
      runId: runId ?? null,
      kind: "plugin",
      pluginId,
      createdAt: mutation.state.now,
      view,
    });
  }
  mutation.bumpResource("tab");
}

export class PluginStore {
  readonly database: Kysely<DatabaseSchema>;

  constructor(database: Kysely<DatabaseSchema>) {
    this.database = database;
  }

  async #replay(
    tx: Transaction<DatabaseSchema>,
    input: Pick<PluginReserveInput, "ownerId" | "pluginId" | "callerKey" | "publishKey">,
  ) {
    const receipt = await tx
      .selectFrom("pluginVersions as version")
      .innerJoin("plugins as plugin", "plugin.id", "version.pluginId")
      .select([
        "version.publishReceipt",
        "version.version",
        "plugin.id",
        "plugin.activationGeneration",
      ])
      .where("plugin.ownerId", "=", input.ownerId)
      .where("plugin.deleting", "=", false)
      .where("version.publishCallerKey", "=", input.callerKey)
      .where("version.publishKey", "=", input.publishKey)
      .executeTakeFirst();
    if (!receipt) return;
    if (input.pluginId && receipt.id !== input.pluginId) throw versionChanged();
    return (
      receipt.publishReceipt ?? {
        pluginId: receipt.id,
        version: receipt.version,
        activationGeneration: Number(receipt.activationGeneration),
        retiredServer: null,
        revokedAccess: [],
      }
    );
  }

  async reserve(input: PluginReserveInput): Promise<PluginReservation> {
    // The Personal transaction orders reservations across all plugin parts, including drafts.
    return commitPersonalMutation(this.database, async (tx, mutation) => {
      await input.admit?.(tx);
      await requirePersonalOwner(tx, input.ownerId);
      const receipt = await this.#replay(tx, input);
      if (receipt) return { kind: "replay", receipt };
      if (input.pluginId) {
        const plugin = await lockPlugin(tx, input.ownerId, input.pluginId);
        return { kind: "reserved", pluginId: plugin.id, nextVersion: plugin.latestVersion + 1 };
      }
      const creationKey = JSON.stringify([input.callerKey, input.publishKey]);
      const draft = await tx
        .selectFrom("plugins")
        .select("id")
        .where("ownerId", "=", input.ownerId)
        .where("creationKey", "=", creationKey)
        .where("activeVersion", "is", null)
        .where("deleting", "=", false)
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (draft) return { kind: "reserved", pluginId: draft.id, nextVersion: 1 };
      const { count } = await tx
        .selectFrom("plugins")
        .select((eb) => eb.fn.countAll<string>().as("count"))
        .where("ownerId", "=", input.ownerId)
        .executeTakeFirstOrThrow();
      if (Number(count) >= pluginListLimit)
        throw new OpensteerError({
          code: "resource_exhausted",
          message: `You can store at most ${pluginListLimit} plugins.`,
        });
      const pluginId = `app_${randomUUID()}`;
      await tx
        .insertInto("plugins")
        .values({
          id: pluginId,
          ownerId: input.ownerId,
          name: pluginName(input.name),
          namespace: input.namespace ?? null,
          description: input.description ?? null,
          source: jsonValue(input.source),
          threadId: input.threadId ?? null,
          runId: input.runId ?? null,
          originConnectionId: input.originConnectionId ?? null,
          creationKey,
          latestVersion: 0,
          activeVersion: null,
          activeVersionBase: null,
          createdAt: mutation.state.now,
          updatedAt: mutation.state.now,
        })
        .execute();
      return { kind: "reserved", pluginId, nextVersion: 1 };
    });
  }

  async commitVersion(
    tx: Transaction<DatabaseSchema>,
    input: PluginCommitInput,
  ): Promise<PluginCommitReceipt> {
    await lockPersonalSyncState(tx);
    return administrationCommand(tx, input.identity, async () => {
      await input.admit?.(tx);
      const replay = await this.#replay(tx, input);
      if (replay) return replay;
      validateParts(input);
      if (Boolean(input.server) !== Boolean(input.stagedServer))
        throw new OpensteerError({
          code: "conflict",
          message: "The plugin's server generation is not staged.",
        });
      const bind = await this.#prepareBinding(tx, input);
      const before = await tx
        .selectFrom("plugins")
        .select("threadId")
        .where("id", "=", input.pluginId)
        .where("ownerId", "=", input.ownerId)
        .executeTakeFirst();
      await lockCardThreads(tx, input.pluginId, input.threadId ?? before?.threadId);
      const plugin = await lockPlugin(tx, input.ownerId, input.pluginId, { draft: true });
      if (plugin.latestVersion + 1 !== input.nextVersion) throw versionChanged();
      if (
        !plugin.activeVersion &&
        plugin.creationKey !== JSON.stringify([input.callerKey, input.publishKey])
      )
        throw versionChanged();
      const version = plugin.latestVersion + 1;
      const name = pluginName(input.name);
      const priorPlacement = await new PluginServerStore(tx).get(input.ownerId, input.pluginId);
      if (
        input.stagedServer &&
        !isDeepStrictEqual(priorPlacement?.staged?.descriptor, input.server)
      )
        throw new OpensteerError({
          code: "conflict",
          message: "The staged server descriptor changed.",
        });
      const previousServer =
        priorPlacement?.descriptor ??
        (
          await versionsQuery(tx)
            .where("plugin.id", "=", input.pluginId)
            .where(sql<boolean>`version.server is not null`)
            .orderBy("version.version", "desc")
            .limit(1)
            .executeTakeFirst()
        )?.server;
      if (
        input.server &&
        ((input.server.transportId ?? null) !== (previousServer?.transportId ?? null) ||
          (input.server.dataKey ?? null) !== (previousServer?.dataKey ?? null))
      )
        throw new OpensteerError({
          code: "conflict",
          message: "The plugin's server transport or data identity changed.",
        });
      await tx
        .insertInto("pluginVersions")
        .values({
          pluginId: plugin.id,
          version,
          sandbox: input.sandbox ? jsonValue(input.sandbox) : null,
          pages: input.pages ? jsonValue(input.pages) : null,
          server: input.server
            ? sql<
                Selectable<DatabaseSchema["pluginVersions"]>["server"]
              >`${JSON.stringify(input.server)}::jsonb`
            : null,
          pageSource: input.pageSource,
          packageDigest: null,
          packageFormat: null,
          packageManifest: null,
          createdByRun: input.runId ?? plugin.runId,
          publishCallerKey: input.callerKey,
          publishKey: input.publishKey,
          prunedAt: null,
          createdAt: new Date(),
        })
        .execute();
      const activationGeneration = Number(plugin.activationGeneration) + 1;
      await tx
        .updateTable("plugins")
        .set({
          name,
          latestVersion: version,
          activeVersion: version,
          activeVersionBase: version,
          activationGeneration,
          updatedAt: new Date(),
          ...(input.description === undefined ? {} : { description: input.description }),
          ...(input.namespace === undefined ? {} : { namespace: input.namespace }),
          ...(input.source === undefined ? {} : { source: jsonValue(input.source) }),
        })
        .where("id", "=", plugin.id)
        .execute();
      await pruneInactivePayloads(tx, plugin.id, version);
      const servers = new PluginServerStore(tx);
      const placement = input.stagedServer
        ? await servers.promoteStage(tx, plugin.id, version, input.stagedServer)
        : null;
      const retiredServer = placement ? null : await this.#retire(tx, plugin.id, priorPlacement);
      const revokedAccess = isShareablePage(input.pageSource)
        ? []
        : await revokePluginAccess(tx, plugin.id);
      if (placement && input.stagedServer)
        await servers.replaceTools(tx, placement, input.server?.transportId ?? plugin.id, {
          tools: input.stagedServer.tools,
          definitions: {},
        });
      await setPluginAuthor(tx, input.ownerId, plugin.id, version, input.author);
      await bind?.(plugin.id, version);
      const mutation = activePersonalMutation(tx);
      if (mutation)
        await updateCards(
          tx,
          mutation,
          plugin.id,
          name,
          version,
          input.threadId ?? plugin.threadId,
          input.runId ?? plugin.runId,
        );
      const receipt = {
        pluginId: plugin.id,
        version,
        activationGeneration,
        retiredServer,
        revokedAccess,
      };
      await tx
        .updateTable("pluginVersions")
        .set({ publishReceipt: jsonValue(receipt) })
        .where("pluginId", "=", plugin.id)
        .where("version", "=", version)
        .execute();
      return receipt;
    });
  }

  async activateVersion(
    tx: Transaction<DatabaseSchema>,
    input: PluginActivateInput,
  ): Promise<PluginCommitReceipt> {
    await lockPersonalSyncState(tx);
    return administrationCommand(tx, input.identity, async () => {
      await input.admit?.(tx);
      const bind = await this.#prepareBinding(tx, input);
      await lockCardThreads(tx, input.pluginId);
      const plugin = await lockPlugin(tx, input.ownerId, input.pluginId);
      if (plugin.activeVersion !== input.expectedVersion) throw versionChanged();
      const version = await versionsQuery(tx)
        .where("plugin.id", "=", plugin.id)
        .where("version.version", "=", input.version)
        .where("version.prunedAt", "is", null)
        .executeTakeFirst();
      if (!version) throw pluginMissing();
      if (version.version === plugin.activeVersion)
        return {
          pluginId: plugin.id,
          version: version.version,
          activationGeneration: Number(plugin.activationGeneration),
          retiredServer: null,
          revokedAccess: [],
        };
      const prior = await new PluginServerStore(tx).get(input.ownerId, plugin.id);
      if (prior?.staged) throw versionChanged();
      const activationGeneration = Number(plugin.activationGeneration) + 1;
      await tx
        .updateTable("plugins")
        .set({
          activeVersion: version.version,
          activationGeneration,
          updatedAt: new Date(),
        })
        .where("id", "=", plugin.id)
        .execute();
      const sameServer = Boolean(
        version.server &&
        prior &&
        !prior.retired &&
        isDeepStrictEqual(prior.descriptor, version.server),
      );
      let retiredServer: PluginPlacedServer | null = null;
      if (!version.server) {
        retiredServer = await this.#retire(tx, plugin.id, prior);
      } else if (prior && !sameServer) {
        await new PluginServerStore(tx).activatePlacement(
          tx,
          prior,
          version.version,
          version.server,
        );
      } else if (prior) {
        await tx
          .updateTable("pluginServers")
          .set({ version: version.version, updatedAt: new Date() })
          .where("pluginId", "=", plugin.id)
          .execute();
      }
      const revokedAccess = isShareablePage(version.pageSource)
        ? []
        : await revokePluginAccess(tx, plugin.id);
      if (prior && sameServer)
        await carryPluginServerCatalogue(tx, prior, {
          version: version.version,
          generation: prior.generation,
        });
      await setPluginAuthor(tx, input.ownerId, plugin.id, version.version);
      await bind?.(plugin.id, version.version);
      const mutation = activePersonalMutation(tx);
      if (mutation) await updateCards(tx, mutation, plugin.id, plugin.name, version.version);
      return {
        pluginId: plugin.id,
        version: version.version,
        activationGeneration,
        retiredServer,
        revokedAccess,
      };
    });
  }

  async #prepareBinding(
    tx: Transaction<DatabaseSchema>,
    input: Pick<PluginActivateInput, "ownerId" | "pluginId" | "binding">,
  ) {
    return new AgentConnectionStore(tx).preparePluginBindingCommit(tx, {
      originConnectionId: null,
      subject: { kind: "person" },
      ...input.binding,
      userId: input.ownerId,
      pluginId: input.pluginId,
    });
  }

  async #retire(
    tx: Transaction<DatabaseSchema>,
    pluginId: string,
    prior?: PluginPlacedServer | null,
  ) {
    if (!prior || prior.retired) return null;
    await tx
      .updateTable("pluginServers")
      .set({
        retired: true,
        desiredState: "stopped",
        launchPending: false,
        launchDigest: null,
        updatedAt: new Date(),
      })
      .where("pluginId", "=", pluginId)
      .execute();
    return prior;
  }

  async inventoryPage(owner: UserId, input: PluginInventoryInput): Promise<PluginInventoryPage> {
    const limit = Math.max(1, Math.min(pluginListLimit, Math.trunc(input.limit)));
    let query = this.database
      .selectFrom("plugins as plugin")
      .leftJoin("pluginVersions as version", (join) =>
        join
          .onRef("version.pluginId", "=", "plugin.id")
          .onRef("version.version", "=", "plugin.activeVersion"),
      )
      .leftJoin("pluginServers as placement", (join) =>
        join
          .onRef("placement.pluginId", "=", "plugin.id")
          .onRef("placement.version", "=", "plugin.activeVersion")
          .on("placement.retired", "=", false),
      )
      .leftJoin("pluginAgentSettings as settings", (join) =>
        join
          .onRef("settings.pluginId", "=", "plugin.id")
          .onRef("settings.ownerUserId", "=", "plugin.ownerId"),
      )
      .leftJoin("pluginHostedDeployments as hosted", "hosted.pluginId", "plugin.id")
      .select([
        "plugin.id",
        "plugin.name",
        "plugin.threadId",
        "plugin.namespace",
        "plugin.description",
        "plugin.activeVersion as version",
        "plugin.activationGeneration",
        "plugin.createdAt",
        "plugin.updatedAt",
        "version.pageSource",
      ])
      .select([
        sql<boolean>`version.sandbox is not null`.as("sandbox"),
        sql<boolean>`version.pages is not null`.as("pages"),
        sql<boolean>`version.server is not null`.as("server"),
        sql<string | null>`version.server->>'transportId'`.as("transportId"),
        sql<
          PluginInventoryItem["access"]
        >`case when settings.access = 'off' then 'off' else 'all' end`.as("access"),
        sql<PluginInventoryItem["author"]>`coalesce(settings.author, 'agent')`.as("author"),
        sql<PluginInventoryItem["hosted"]>`case when hosted.plugin_id is not null then
          json_build_object('kind', hosted.kind, 'status', hosted.status) end`.as("hosted"),
        sql<PluginPlacement | null>`case when placement.plugin_id is not null then json_build_object(
          'pluginId', placement.plugin_id, 'computerId', placement.computer_id, 'version', placement.version,
          'port', placement.port, 'generation', placement.generation, 'desiredState', placement.desired_state,
          'retired', placement.retired, 'lastError', placement.last_error, 'launchPending', placement.launch_pending,
          'launchDigest', placement.launch_digest) end`.as("placement"),
        sql<string>`lower(plugin.name)`.as("sortName"),
        shared,
      ])
      .where("plugin.ownerId", "=", owner)
      .where("plugin.deleting", "=", false)
      .where("plugin.activeVersion", "is not", null)
      .$narrowType<{ version: NotNull }>();
    if (input.hasPage !== undefined)
      query = query.where("version.pageSource", input.hasPage ? "is not" : "is", null);
    if (input.query) {
      const pattern = input.query.replace(/[\\%_]/gu, (char) => `\\${char}`);
      query = query.where("plugin.name", "ilike", `%${pattern}%`);
    }
    if (input.cursor)
      query = query.where(
        sql<boolean>`(lower(plugin.name), plugin.id) > (${input.cursor.name}, ${input.cursor.id})`,
      );
    if (input.pluginIds)
      query = query.where(sql<boolean>`plugin.id = any(${input.pluginIds}::text[])`);
    const rows = await query
      .orderBy(sql`lower(plugin.name)`)
      .orderBy("plugin.id")
      .limit(limit + 1)
      .execute();
    const last = rows.length > limit ? rows[limit - 1] : undefined;
    const items = rows
      .slice(0, limit)
      .map(({ sortName: _sortName, activationGeneration, ...row }) => ({
        ...row,
        activationGeneration: Number(activationGeneration),
      }));
    return { items, nextCursor: last ? { name: last.sortName, id: last.id } : null };
  }

  async get(owner: UserId, pluginId: string, version?: number): Promise<PluginRecord | null> {
    return withPersonalReadTransaction(this.database, async (tx) => {
      const plugin = await tx
        .selectFrom("plugins as plugin")
        .selectAll("plugin")
        .select(shared)
        .where("plugin.ownerId", "=", owner)
        .where("plugin.id", "=", pluginId)
        .where("plugin.deleting", "=", false)
        .where("plugin.activeVersion", "is not", null)
        .$narrowType<{ activeVersion: NotNull }>()
        .executeTakeFirst();
      if (!plugin) return null;
      const stored = await versionsQuery(tx)
        .where("version.pluginId", "=", pluginId)
        .where("version.version", "=", version ?? plugin.activeVersion)
        .where("version.prunedAt", "is", null)
        .executeTakeFirst();
      if (!stored) return null;
      const settings = await tx
        .selectFrom("pluginAgentSettings")
        .select("access")
        .where("ownerUserId", "=", owner)
        .where("pluginId", "=", pluginId)
        .executeTakeFirst();
      const placed = await new PluginServerStore(tx).get(owner, pluginId);
      const hosted = await new PluginHostingStore(tx).get(owner, pluginId);
      return {
        ...plugin,
        activationGeneration: Number(plugin.activationGeneration),
        version: stored,
        placement:
          placed && placed.version === stored.version && !placed.retired
            ? pluginPlacement(placed)
            : null,
        hosted,
        access: settings?.access === "off" ? "off" : "all",
        author: stored.author,
      };
    });
  }

  async versions(
    owner: UserId,
    pluginId: string,
    includeDeleting = false,
  ): Promise<PluginVersion[]> {
    return versionsQuery(this.database)
      .where("plugin.ownerId", "=", owner)
      .where("plugin.id", "=", pluginId)
      .$if(!includeDeleting, (query) => query.where("plugin.deleting", "=", false))
      .where("plugin.activeVersion", "is not", null)
      .orderBy("version.version", "desc")
      .execute();
  }

  async packages(owner: UserId): Promise<readonly { id: string; name: string; digest: string }[]> {
    return activeEnabledVersions(this.database, owner)
      .select(["plugin.id", "plugin.name", "version.packageDigest as digest"])
      .where("version.packageDigest", "is not", null)
      .where("version.packageManifest", "is not", null)
      .orderBy("plugin.id")
      .$narrowType<{ digest: NotNull }>()
      .execute();
  }

  async activeSandbox(
    owner: UserId,
    pluginId: string,
  ): Promise<{ version: number; deploymentId: string; activationGeneration: number } | null> {
    const deploymentId = sql<string | null>`version.sandbox->>'deploymentId'`;
    const sandbox = await activeEnabledVersions(this.database, owner)
      .select(["version.version", "plugin.activationGeneration", deploymentId.as("deploymentId")])
      .where("plugin.id", "=", pluginId)
      .where(deploymentId, "is not", null)
      .$narrowType<{ deploymentId: NotNull }>()
      .executeTakeFirst();
    return sandbox
      ? { ...sandbox, activationGeneration: Number(sandbox.activationGeneration) }
      : null;
  }

  async rename(
    owner: UserId,
    pluginId: string,
    name: string,
    identity?: CommandIdentity,
  ): Promise<void> {
    await commitPersonalMutation(this.database, (tx, mutation) =>
      administrationCommand(tx, identity, async () => {
        await lockCardThreads(tx, pluginId);
        await lockPlugin(tx, owner, pluginId);
        await renamePluginRecord(tx, mutation, pluginId, name);
      }),
    );
  }

  async markDeleting(owner: UserId, pluginId: string, admit?: PluginAdmission): Promise<void> {
    await commitPersonalMutation(this.database, async (tx, mutation) => {
      await admit?.(tx);
      const owned = await tx
        .selectFrom("plugins")
        .select("id")
        .where("id", "=", pluginId)
        .where("ownerId", "=", owner)
        .executeTakeFirst();
      if (!owned) throw pluginMissing();
      await new TabStore(tx).removeTabs(tx, pluginId);
      await lockCardThreads(tx, pluginId);
      const plugin = await lockPlugin(tx, owner, pluginId, { deleting: true });
      if (plugin.deleting) return;
      await tx.updateTable("plugins").set({ deleting: true }).where("id", "=", pluginId).execute();
      await tx
        .updateTable("pluginServers")
        .set({ desiredState: "stopped" })
        .where("pluginId", "=", pluginId)
        .execute();
      const hosted = await tx
        .selectFrom("pluginHostedDeployments")
        .select("deploymentId")
        .where("pluginId", "=", pluginId)
        .executeTakeFirst();
      const inFlight = await tx
        .selectFrom("pluginServerAttempts")
        .select("id")
        .where("resourceId", "=", pluginId)
        .where("backend", "=", "hosted")
        .where("terminalEvidenceAt", "is", null)
        .executeTakeFirst();
      if (hosted || inFlight)
        await tx
          .insertInto("pluginHostedCleanupQueue")
          .values({ pluginId, deploymentId: hosted?.deploymentId ?? null, createdAt: new Date() })
          .onConflict((conflict) => conflict.column("pluginId").doNothing())
          .execute();
      const cards = tx
        .selectFrom("transcriptItems")
        .select("id")
        .where("pluginId", "=", pluginId)
        .where("visible", "=", true);
      await cards.orderBy("id").forNoKeyUpdate().execute();
      const removed = await tx
        .updateTable("transcriptItems")
        .set({ visible: false, position: null, revision: mutation.sequence })
        .where("id", "in", cards)
        .returning(["id", "threadId"])
        .execute();
      for (const card of removed)
        mutation.change({
          scopeKey: `thread:${card.threadId}`,
          entityKind: "item",
          entityId: card.id,
          operation: "remove",
        });
      mutation.bumpResource("tab");
      mutation.bumpResource("tab-layout");
    });
  }

  async remove(
    owner: UserId,
    pluginId: string,
    options?: {
      readonly draft?: boolean;
      readonly identity?: CommandIdentity;
    },
  ): Promise<boolean> {
    return commitPersonalMutation(this.database, (tx) =>
      administrationCommand(tx, options?.identity, async () => {
        const plugin = await tx
          .selectFrom("plugins")
          .select(["deleting", "activeVersion"])
          .where("ownerId", "=", owner)
          .where("id", "=", pluginId)
          .forNoKeyUpdate()
          .executeTakeFirst();
        if (!plugin || (options?.draft ? plugin.activeVersion !== null : !plugin.deleting))
          return false;
        const open = await tx
          .selectFrom("pluginServerAttempts")
          .select("id")
          .where("resourceId", "=", pluginId)
          .where("terminalEvidenceAt", "is", null)
          .$if(!options?.draft, (query) => query.where("backend", "<>", "hosted"))
          .executeTakeFirst();
        const placement = await tx
          .selectFrom("pluginServers")
          .select(["staged", "launchPending"])
          .where("pluginId", "=", pluginId)
          .executeTakeFirst();
        if (open || placement?.staged || placement?.launchPending) return false;
        await tx.deleteFrom("plugins").where("id", "=", pluginId).execute();
        return true;
      }),
    );
  }

  async drafts(owner: UserId): Promise<readonly string[]> {
    const rows = await this.database
      .selectFrom("plugins")
      .select("id")
      .where("ownerId", "=", owner)
      .where("activeVersion", "is", null)
      .where("deleting", "=", false)
      .orderBy("id")
      .execute();
    return rows.map((row) => row.id);
  }

  async deleting(owner: UserId): Promise<readonly string[]> {
    const rows = await this.database
      .selectFrom("plugins")
      .select("id")
      .where("ownerId", "=", owner)
      .where("deleting", "=", true)
      .orderBy("id")
      .execute();
    return rows.map(({ id }) => id);
  }

  async owner(pluginId: string): Promise<UserId | null> {
    const plugin = await this.database
      .selectFrom("plugins")
      .select("ownerId")
      .where("id", "=", pluginId)
      .where("deleting", "=", false)
      .executeTakeFirst();
    return plugin?.ownerId ?? null;
  }

  async versionForDeployment(
    tx: Transaction<DatabaseSchema>,
    pluginId: string,
    deploymentId: string,
  ): Promise<number | null> {
    const version = await tx
      .selectFrom("pluginVersions")
      .select("version")
      .where("pluginId", "=", pluginId)
      .where("prunedAt", "is", null)
      .where(sql<boolean>`sandbox->>'deploymentId' = ${deploymentId}`)
      .executeTakeFirst();
    return version?.version ?? null;
  }

  async referencedDigests(): Promise<{
    readonly html: readonly string[];
    readonly blobs: readonly string[];
  }> {
    const rows = await sql<{ kind: "html" | "blobs"; digest: string }>`
      select 'html' as kind, pages->>'sha256' as digest from plugin_versions where pages ? 'sha256'
      union select 'blobs', file->>'sha256' from plugin_versions
        cross join lateral jsonb_each(pages->'bundle') entry(path, file)
    `.execute(this.database);
    const html: string[] = [];
    const blobs: string[] = [];
    for (const { kind, digest } of rows.rows)
      if (digest) (kind === "html" ? html : blobs).push(digest);
    return { html, blobs };
  }
}
