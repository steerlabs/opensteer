import type { PluginHostedRecord } from "./plugin-hosting-store.js";
import type {
  PluginPlacement,
  PluginServerDescriptor,
  PluginStagedServer,
} from "./plugin-server-store.js";
import { findPersonalSettings, requirePersonalOwner } from "./personal-settings-store.js";
import { AgentConnectionStore, type PluginBindingRequest } from "./agent-connection-store.js";
import { PluginRegistryStore } from "./plugin-registry-store.js";
import { isRecord } from "@opensteer/shared/isRecord";
import { outsideName } from "@opensteer/shared/outsideName";
import { LocalMcpLaunchSchema } from "@opensteer/integration-core";
import { localMcpLaunchDigest } from "@opensteer/integration-core/digest";
import { commitPersonalMutation } from "./personal-mutation.js";
import {
  administrationCommand,
  type AdministrationCommandIdentity,
  type CommandIdentity,
} from "./administration-command.js";
import { createHash } from "node:crypto";
import { sql, type Kysely, type Selectable, type Transaction } from "kysely";
import {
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
  readonly namespace: string | null;
  readonly description: string | null;
  readonly version: number;
  readonly activationGeneration: number;
  readonly sandbox: boolean;
  readonly pages: boolean;
  readonly server: boolean;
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
  readonly retiredServer: PluginPlacement | null;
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
      readonly expectedVersion: number | null;
    };

export type PluginAdmission = (tx: Transaction<DatabaseSchema>) => Promise<void>;

export interface PluginCommitInput extends PluginParts {
  readonly ownerId: UserId;
  readonly pluginId: string;
  readonly expectedVersion: number | null;
  readonly callerKey: string;
  readonly publishKey: string;
  readonly name: string;
  readonly description?: string | null;
  readonly source?: Readonly<Record<string, unknown>>;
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

export class PluginStore {
  readonly database: Kysely<DatabaseSchema>;

  constructor(database: Kysely<DatabaseSchema>) {
    this.database = database;
  }

  async reserve(_input: PluginReserveInput): Promise<PluginReservation> {
    throw new Error("Plugin store contract");
  }

  async commitVersion(
    _tx: Transaction<DatabaseSchema>,
    _input: PluginCommitInput,
  ): Promise<PluginCommitReceipt> {
    throw new Error("Plugin store contract");
  }

  async activateVersion(
    _tx: Transaction<DatabaseSchema>,
    _input: PluginActivateInput,
  ): Promise<PluginCommitReceipt> {
    throw new Error("Plugin store contract");
  }

  async inventoryPage(_owner: UserId, _input: PluginInventoryInput): Promise<PluginInventoryPage> {
    throw new Error("Plugin store contract");
  }

  async get(_owner: UserId, _pluginId: string, _version?: number): Promise<PluginRecord | null> {
    throw new Error("Plugin store contract");
  }

  async versions(_owner: UserId, _pluginId: string): Promise<PluginVersion[]> {
    throw new Error("Plugin store contract");
  }

  async rename(
    _owner: UserId,
    _pluginId: string,
    _name: string,
    _identity?: CommandIdentity,
  ): Promise<void> {
    throw new Error("Plugin store contract");
  }

  async markDeleting(_owner: UserId, _pluginId: string, _admit?: PluginAdmission): Promise<void> {
    throw new Error("Plugin store contract");
  }

  async remove(
    _owner: UserId,
    _pluginId: string,
    _options?: { readonly draft?: boolean; readonly identity?: CommandIdentity },
  ): Promise<boolean> {
    throw new Error("Plugin store contract");
  }

  async drafts(_owner: UserId): Promise<readonly string[]> {
    throw new Error("Plugin store contract");
  }

  async referencedDigests(): Promise<readonly string[]> {
    throw new Error("Plugin store contract");
  }
}
