import { lockPluginChannels, endPluginChannels } from "./channel-deliveries.js";
import { getSelfDeviceId } from "./device-inventory-store.js";
import { lockGrantHolders, endGrantResource } from "./grant-end.js";
import { createHash, randomInt, randomUUID } from "node:crypto";
import {
  OpensteerError,
  ThreadAccessModeSchema,
  threadAccessModeAtMost,
  type AppServerSpec,
  type DeviceId,
  type RunnerId,
  type ThreadAccessMode,
  type ThreadId,
  type UserId,
} from "@opensteer/core";
import type {
  IntegrationToolCatalog,
  IntegrationToolMaterial,
  LocalMcpLaunch,
  LocalMcpTool,
} from "@opensteer/integration-core";
import { sql, type Kysely, type Selectable, type Transaction } from "kysely";
import { machineOwnershipIn } from "./machine-ownership.js";
import { commitPersonalMutation } from "./personal-mutation.js";
import { arrivingRule, ruledTools } from "./plugin-rule-store.js";
import { prepareToolCatalog, toolIdentity } from "./plugin-tool-catalog.js";
import { lockPlugin, pluginMissing, type PluginAdmission } from "./plugin-store.js";
import {
  confirmPluginServerStop,
  type admitPluginServerCommand,
  type PluginServerHandoff,
} from "./plugin-server-attempts.js";
import type { DatabaseSchema } from "./schema.js";
import { jsonValue } from "./store-primitives.js";

export type PluginServerDescriptor = {
  readonly platforms?: readonly ("macos" | "windows" | "linux")[];
  readonly transportId?: string;
  readonly dataKey?: string | null;
} & (
  | {
      readonly kind: "app";
      readonly platforms: readonly ["macos"];
      readonly launch: Extract<LocalMcpLaunch, { type: "mac-app" }>;
      /** Its document's tools: nothing is started to ask, on another Mac or for a rollback. */
      readonly tools: readonly LocalMcpTool[];
      /** The macOS permissions its document says this version asks for, by name. */
      readonly permissions: readonly string[];
    }
  | {
      readonly kind: "start";
      /** Agent home sources are relative. A program on a specific computer keeps its own folder. */
      readonly spec: Omit<AppServerSpec, "folder"> & {
        readonly folder: string | AppServerSpec["folder"];
      };
    }
  | {
      readonly kind: "launch";
      readonly launch: Extract<LocalMcpLaunch, { type: "stdio" }>;
      readonly snapshotDigest?: string | null;
    }
  | {
      readonly kind: "attach";
      readonly launch: Extract<LocalMcpLaunch, { type: "streamable-http" }>;
    }
);

export type PluginPlacement = Pick<
  Selectable<DatabaseSchema["pluginServers"]>,
  | "installationId"
  | "pluginId"
  | "computerId"
  | "version"
  | "port"
  | "generation"
  | "desiredState"
  | "lastError"
  | "retired"
  | "launchPending"
  | "launchDigest"
>;

export type PluginInstallation = PluginPlacement &
  Pick<
    Selectable<DatabaseSchema["pluginServers"]>,
    "accessRule" | "accessLevel" | "accessTools"
  > & {
    readonly deviceId: DeviceId | null;
    readonly deviceName: string | null;
    readonly accessPolicy: import("@opensteer/protocol").StoredDevicePolicy | null;
  };

export interface PluginServerStage {
  /** A move onto a retained installation retires its source only on promotion. */
  readonly replaces?: Pick<PluginPlacement, "installationId" | "generation">;
  /**
   * The target keeps its generation, its version and starter: it is offline, or it is a Mac whose
   * app takes the version over once that Mac has it.
   */
  readonly deferred?: true;
  readonly computerId: RunnerId;
  readonly generation: number;
  readonly port: number | null;
  readonly version: number;
  readonly descriptor: PluginServerDescriptor;
  readonly fenced?: true;
}

export interface PluginPlacedServer extends PluginPlacement {
  readonly activeVersion?: number | null;
  readonly staged: PluginServerStage | null;
  readonly ownerId: UserId;
  readonly descriptor: PluginServerDescriptor | null;
}

export interface PluginStagedServer {
  readonly installationId?: string;
  readonly computerId: RunnerId;
  readonly generation: number;
  readonly tools: readonly IntegrationToolMaterial[];
  readonly desiredState?: "running" | "stopped";
}

export interface PluginPlacementInput {
  readonly deferred?: true;
  readonly ownerId: UserId;
  readonly pluginId: string;
  readonly installationId?: string;
  readonly computerId: RunnerId;
  readonly descriptor: PluginServerDescriptor;
  readonly expectedGeneration?: number | null;
  readonly version?: number;
  readonly admit?: PluginAdmission;
  readonly handoff?: (tx: Transaction<DatabaseSchema>, placement: PluginPlacement) => Promise<void>;
}

export interface PluginServerTransition {
  readonly ownerId: UserId;
  readonly pluginId: string;
  readonly installationId?: string;
  readonly expectedGeneration: number;
  readonly desiredState: PluginPlacement["desiredState"];
  readonly activeVersion?: number;
  readonly sourceDigest?: string | null;
  /** Reconcile may withdraw a running intent under the same authority and placement fence. */
  readonly admit?: (tx: Transaction<DatabaseSchema>) => Promise<"stopped" | void>;
  readonly handoff?: (tx: Transaction<DatabaseSchema>, placement: PluginPlacement) => Promise<void>;
}

export type PluginServerAttempt = Selectable<DatabaseSchema["pluginServerAttempts"]>;
type Execution = Awaited<ReturnType<typeof admitPluginServerCommand>>;
const placementConflict = () =>
  new OpensteerError({ code: "conflict", message: "The server placement changed." });

export function serverSnapshotDigest(descriptor: PluginServerDescriptor): string | null {
  if (descriptor.kind === "start") return descriptor.spec.snapshotDigest ?? null;
  if (descriptor.kind !== "launch") return null;
  return descriptor.snapshotDigest ?? descriptor.launch.packageDigest ?? null;
}

/** What a removal names on the computer: a program's data folder, or the Mac app itself. */
export function serverDataKey(descriptor: PluginServerDescriptor | null, pluginId: string) {
  if (descriptor?.kind === "app") return descriptor.launch.bundleId;
  return descriptor?.kind === "launch" ? (descriptor.dataKey ?? pluginId) : null;
}

const placementColumns = [
  "installationId",
  "pluginId",
  "computerId",
  "version",
  "port",
  "generation",
  "desiredState",
  "lastError",
  "retired",
  "launchPending",
  "launchDigest",
] as const satisfies readonly (keyof PluginPlacement)[];

export function pluginPlacement(
  row: Pick<Selectable<DatabaseSchema["pluginServers"]>, keyof PluginPlacement>,
): PluginPlacement {
  const {
    installationId,
    pluginId,
    computerId,
    version,
    port,
    generation,
    desiredState,
    lastError,
    retired,
    launchPending,
    launchDigest,
  } = row;
  return {
    installationId,
    pluginId,
    computerId,
    version,
    port,
    generation: Number(generation),
    desiredState,
    lastError,
    retired,
    launchPending,
    launchDigest,
  };
}

function placedServers(database: Kysely<DatabaseSchema>) {
  return database
    .selectFrom("pluginServers as placement")
    .innerJoin("plugins as plugin", "plugin.id", "placement.pluginId")
    .leftJoin("pluginVersions as version", (join) =>
      join
        .onRef("version.pluginId", "=", "placement.pluginId")
        .onRef("version.version", "=", "placement.version"),
    )
    .select(placementColumns.map((column) => `placement.${column}` as const))
    .select([
      "plugin.ownerId",
      "placement.staged",
      "placement.suspended",
      "plugin.activeVersion",
      "placement.accessRule",
      "placement.accessLevel",
      "placement.accessTools",
    ])
    .select(
      sql<DeviceId | null>`(select device_id from device_drivers where runner_id = placement.computer_id and role = 'self' and detached_at is null)`.as(
        "deviceId",
      ),
    )
    .select(
      sql<
        string | null
      >`(select d.name from devices d join device_drivers driver on driver.device_id=d.id where driver.runner_id=placement.computer_id and driver.role='self' and driver.detached_at is null)`.as(
        "deviceName",
      ),
    )
    .select(
      sql<
        import("@opensteer/protocol").StoredDevicePolicy | null
      >`(select d.access_policy from devices d join device_drivers driver on driver.device_id=d.id where driver.runner_id=placement.computer_id and driver.role='self' and driver.detached_at is null and d.removed_at is null)`.as(
        "accessPolicy",
      ),
    )
    .select("version.server as descriptor");
}

function exactAttempt(db: Kysely<DatabaseSchema>, handoff: PluginServerHandoff) {
  return db
    .selectFrom("pluginServerAttempts")
    .where("resourceId", "=", handoff.resourceId)
    .where("backend", "=", handoff.backend)
    .where("generation", "=", handoff.generation)
    .where("runnerId", "=", handoff.runnerId)
    .where("runnerBootId", "=", handoff.runnerBootId)
    .where("runnerConnectionId", "=", handoff.runnerConnectionId)
    .where("terminalEvidenceAt", "is", null);
}

function sameTransport(attempt: PluginServerAttempt, handoff: PluginServerHandoff) {
  return (
    (attempt.transportResourceId ?? attempt.resourceId) ===
    (handoff.transportResourceId ?? handoff.resourceId)
  );
}

const portCount = 16_384;

/** The first port from `start` that no plugin server on the computer holds or has staged. */
async function allocatePort(
  tx: Transaction<DatabaseSchema>,
  pluginId: string,
  computerId: RunnerId,
  start = createHash("md5").update(pluginId).digest().readUInt32BE(0) % portCount,
) {
  const reservations = await tx
    .selectFrom("pluginServers")
    .select(["computerId", "port", "staged"])
    .where((eb) =>
      eb.or([
        eb("computerId", "=", computerId),
        sql<boolean>`staged->>'computerId' = ${computerId}`,
      ]),
    )
    .execute();
  const used = new Set<number>();
  for (const { computerId: active, port, staged } of reservations) {
    if (active === computerId && port !== null) used.add(port);
    if (staged?.computerId === computerId && staged.port !== null) used.add(staged.port);
  }
  for (let offset = 0; offset < portCount; offset++) {
    const port = 49_152 + ((start + offset) % portCount);
    if (!used.has(port)) return port;
  }
  throw new OpensteerError({
    code: "resource_exhausted",
    message: "This computer has no free plugin server ports.",
  });
}

async function lockedPlacement(tx: Transaction<DatabaseSchema>, installationId: string) {
  return tx
    .selectFrom("pluginServers")
    .selectAll()
    .where("installationId", "=", installationId)
    .forNoKeyUpdate()
    .executeTakeFirst();
}

/** A transport fence keeps the last discovery visible while the server waits for a start. */
export async function carryPluginServerCatalogue(
  tx: Transaction<DatabaseSchema>,
  prior: Pick<PluginPlacement, "pluginId" | "installationId" | "version" | "generation">,
  next: { readonly version: number; readonly generation: number },
): Promise<void> {
  if (prior.version === null) return;
  const scope = {
    pluginId: prior.pluginId,
    installationId: prior.installationId,
    version: prior.version,
    generation: prior.generation,
  };
  const tools = await tx
    .selectFrom("pluginServerTools")
    .select("id")
    .where((eb) => eb.and(scope))
    .where("status", "=", "active")
    .orderBy("id")
    .forNoKeyUpdate()
    .execute();
  if (!tools.length) return;
  await tx
    .updateTable("pluginServerTools")
    .set(next)
    .where(
      "id",
      "in",
      tools.map(({ id }) => id),
    )
    .execute();
  const catalogue = await tx
    .selectFrom("pluginServerToolDefinitions")
    .select(["definitions", "updatedAt"])
    .where((eb) => eb.and(scope))
    .executeTakeFirst();
  if (!catalogue) return;
  const values = { ...catalogue, definitions: jsonValue(catalogue.definitions) };
  await tx
    .insertInto("pluginServerToolDefinitions")
    .values({ pluginId: prior.pluginId, installationId: prior.installationId, ...next, ...values })
    .onConflict((conflict) =>
      conflict.columns(["installationId", "version", "generation"]).doUpdateSet(values),
    )
    .execute();
}

export class PluginServerStore {
  readonly database: Kysely<DatabaseSchema>;

  constructor(database: Kysely<DatabaseSchema>) {
    this.database = database;
  }

  async installations(ownerId: UserId, pluginId: string) {
    const rows = await placedServers(this.database)
      .where("plugin.ownerId", "=", ownerId)
      .where("placement.pluginId", "=", pluginId)
      .where("placement.retired", "=", false)
      .orderBy(sql`placement.installation_id = placement.plugin_id desc`)
      .orderBy("placement.installationId")
      .execute();
    return rows.map((row) => ({ ...row, generation: Number(row.generation) }));
  }

  async forComputer(ownerId: UserId, pluginId: string, computerId: RunnerId) {
    const row = await placedServers(this.database)
      .where("plugin.ownerId", "=", ownerId)
      .where("placement.pluginId", "=", pluginId)
      .where("placement.computerId", "=", computerId)
      .executeTakeFirst();
    return row ? { ...row, generation: Number(row.generation) } : null;
  }

  async get(ownerId: UserId, installationId: string) {
    const row = await placedServers(this.database)
      .where("plugin.ownerId", "=", ownerId)
      .where("placement.installationId", "=", installationId)
      .executeTakeFirst();
    return row ? { ...row, generation: Number(row.generation) } : null;
  }

  async list(computerId?: RunnerId): Promise<PluginPlacedServer[]> {
    let query = placedServers(this.database);
    if (computerId)
      query = query.where((eb) =>
        eb.or([
          eb("placement.computerId", "=", computerId),
          sql<boolean>`placement.staged->>'computerId' = ${computerId}`,
        ]),
      );
    return (await query.orderBy("placement.pluginId").execute()).map((row) => ({
      ...row,
      generation: Number(row.generation),
    }));
  }

  async stage(input: PluginPlacementInput): Promise<PluginPlacement> {
    return commitPersonalMutation(this.database, async (tx) => {
      await input.admit?.(tx);
      await tx
        .selectFrom("runners")
        .select("id")
        .where("id", "=", input.computerId)
        .forShare()
        .executeTakeFirst();
      if ((await machineOwnershipIn(tx, input.computerId))?.effectiveOwner !== input.ownerId)
        throw pluginMissing();

      const plugin = await lockPlugin(tx, input.ownerId, input.pluginId, { draft: true });
      const requested = input.installationId ?? input.pluginId;
      // Lock the source and any retained destination in the same order in both directions.
      const rows = await tx
        .selectFrom("pluginServers")
        .selectAll()
        .where((eb) =>
          eb.or([
            eb("installationId", "=", requested),
            eb.and([eb("pluginId", "=", input.pluginId), eb("computerId", "=", input.computerId)]),
          ]),
        )
        .orderBy("installationId")
        .forNoKeyUpdate()
        .execute();
      const source = rows.find((row) => row.installationId === requested);
      const target = rows.find((row) => row.computerId === input.computerId);
      if (
        (source && source.pluginId !== input.pluginId) ||
        source?.staged ||
        target?.staged ||
        (target && target !== source && (!target.retired || !source || source.retired)) ||
        (input.expectedGeneration !== undefined &&
          input.expectedGeneration !== (source ? Number(source.generation) : null))
      )
        throw placementConflict();
      const previous = target ?? source;
      const installationId = previous?.installationId ?? requested;
      if (
        (input.descriptor.kind === "launch" || input.descriptor.kind === "app") &&
        (await tx
          .selectFrom("runnerPluginDataRemovals")
          .select("pluginId")
          .where("runnerId", "=", input.computerId)
          .where(
            "pluginId",
            "=",
            input.descriptor.kind === "app"
              ? input.descriptor.launch.bundleId
              : (input.descriptor.dataKey ?? input.pluginId),
          )
          .executeTakeFirst())
      )
        throw new OpensteerError({
          code: "conflict",
          message:
            "This computer is still removing the previous installation's data. Retry when it reconnects.",
        });
      const generation =
        Math.max(Number(previous?.generation ?? 0), Number(previous?.generationFloor ?? 0)) + 1;
      const port =
        input.descriptor.kind === "start"
          ? ((previous?.computerId === input.computerId ? previous.port : null) ??
            (await allocatePort(tx, input.pluginId, input.computerId)))
          : null;
      const staged: PluginServerStage = {
        ...(source && source !== previous
          ? {
              replaces: {
                installationId: source.installationId,
                generation: Number(source.generation),
              },
            }
          : {}),
        ...(input.deferred ? { deferred: true as const } : {}),
        computerId: input.computerId,
        generation,
        port,
        version: input.version ?? plugin.latestVersion + 1,
        descriptor: input.descriptor,
      };
      await tx
        .insertInto("pluginServers")
        .values({
          pluginId: input.pluginId,
          installationId,
          computerId: input.computerId,
          port: null,
          generation: 0,
          generationFloor: generation,
          retired: true,
          desiredState: "stopped",
          lastError: null,
          staged: jsonValue(staged),
        })
        .onConflict((conflict) =>
          conflict.column("installationId").doUpdateSet({
            generationFloor: generation,
            staged: jsonValue(staged),
          }),
        )
        .execute();
      const placement: PluginPlacement = {
        pluginId: input.pluginId,
        installationId,
        computerId: staged.computerId,
        generation,
        port,
        version: staged.version,
        retired: false,
        desiredState: "running",
        lastError: null,
        launchPending: true,
        launchDigest: serverSnapshotDigest(staged.descriptor),
      };
      await input.handoff?.(tx, placement);
      return placement;
    });
  }

  async setDesiredState(input: PluginServerTransition): Promise<PluginPlacement> {
    return commitPersonalMutation(this.database, async (tx) => {
      const desiredState = (await input.admit?.(tx)) ?? input.desiredState;
      const plugin = await lockPlugin(tx, input.ownerId, input.pluginId, {
        deleting: desiredState === "stopped",
      });
      const placement = await lockedPlacement(tx, input.installationId ?? input.pluginId);
      if (
        !placement ||
        placement.pluginId !== input.pluginId ||
        placement.version === null ||
        (placement.retired && desiredState === "running")
      )
        throw pluginMissing();
      if (Number(placement.generation) !== input.expectedGeneration || placement.staged)
        throw placementConflict();
      const generation =
        Math.max(Number(placement.generation), Number(placement.generationFloor)) + 1;
      if (input.activeVersion !== undefined && plugin.activeVersion !== input.activeVersion)
        throw placementConflict();
      const next = {
        version: input.activeVersion ?? placement.version,
        generation,
        generationFloor: generation,
        desiredState,
        lastError: null,
        launchPending: desiredState === "running" && Boolean(input.handoff),
        launchDigest: desiredState === "running" ? (input.sourceDigest ?? null) : null,
      };
      await tx
        .updateTable("pluginServers")
        .set({ ...next, updatedAt: new Date() })
        .where("installationId", "=", input.installationId ?? input.pluginId)
        .execute();
      if (placement.version === next.version)
        await carryPluginServerCatalogue(tx, placement, { version: placement.version, generation });
      const result = pluginPlacement({ ...placement, ...next });
      if (desiredState === "running") await input.handoff?.(tx, result);
      return result;
    });
  }

  /**
   * Moves a start generation, staged or active, to another free port after its computer refused
   * the one it had as in use. That refusal precedes any launch, so the generation and its open
   * attempt stay. Null once the placement no longer holds the generation.
   */
  async movePort(installationId: string, generation: number): Promise<number | null> {
    return commitPersonalMutation(this.database, async (tx) => {
      const row = await lockedPlacement(tx, installationId);
      const staged = row?.staged;
      if (staged?.generation === generation && !staged.fenced && staged.port !== null) {
        const port = await allocatePort(
          tx,
          installationId,
          staged.computerId,
          randomInt(portCount),
        );
        await tx
          .updateTable("pluginServers")
          .set({ staged: jsonValue({ ...staged, port }) })
          .where("installationId", "=", installationId)
          .execute();
        return port;
      }
      if (!row || Number(row.generation) !== generation || row.retired || row.port === null)
        return null;
      const port = await allocatePort(tx, installationId, row.computerId, randomInt(portCount));
      await tx
        .updateTable("pluginServers")
        .set({ port, updatedAt: new Date() })
        .where("installationId", "=", installationId)
        .execute();
      return port;
    });
  }

  async promoteStage(
    tx: Transaction<DatabaseSchema>,
    installationId: string,
    version: number,
    staged: PluginStagedServer,
  ): Promise<PluginPlacement> {
    // Every copy, in one order: what they hold decides what this one starts with.
    const rows = await tx
      .selectFrom("pluginServers")
      .selectAll()
      .where("pluginId", "=", (eb) =>
        eb
          .selectFrom("pluginServers")
          .select("pluginId")
          .where("installationId", "=", installationId),
      )
      .orderBy("installationId")
      .forNoKeyUpdate()
      .execute();
    const row = rows.find((placement) => placement.installationId === installationId);
    const stage = row?.staged;
    if (
      !stage ||
      stage.fenced ||
      stage.generation !== staged.generation ||
      stage.computerId !== staged.computerId ||
      stage.version !== version
    )
      throw placementConflict();
    if (!row.retired && row.computerId !== stage.computerId) await endInstallationGrants(tx, row);
    const { replaces } = stage;
    const source =
      replaces && rows.find((other) => other.installationId === replaces.installationId);
    if (replaces) {
      if (
        !source ||
        source.retired ||
        source.staged ||
        Number(source.generation) !== replaces.generation
      )
        throw placementConflict();
      await this.#uninstall(tx, source);
    }
    // Recheck under the plugin lock. An install may have landed while a sandbox built.
    const sibling = await tx
      .selectFrom("pluginVersions as version")
      .innerJoin("pluginServers as other", "other.pluginId", "version.pluginId")
      .select("other.installationId")
      .where("version.pluginId", "=", row.pluginId)
      .where("version.version", "=", version)
      .where((eb) =>
        eb.or([
          sql<boolean>`version.server->>'kind' = 'start'`,
          sql<boolean>`version.sandbox is not null and version.server->>'kind' <> 'app'`,
        ]),
      )
      .where("other.retired", "=", false)
      .where("other.installationId", "!=", installationId)
      .executeTakeFirst();
    if (sibling) throw placementConflict();
    if (stage.deferred) {
      if (row.retired || row.computerId !== stage.computerId || row.version === null)
        throw placementConflict();
      await tx
        .updateTable("pluginServers")
        .set({ staged: null, updatedAt: new Date() })
        .where("installationId", "=", installationId)
        .execute();
      return pluginPlacement(row);
    }
    const arrives = row.retired || row.computerId !== stage.computerId;
    const changed = await tx
      .updateTable("pluginServers")
      .set({
        ...(arrives
          ? await arrivingRule(tx, {
              copies: rows.filter((copy) => !copy.retired || copy.suspended),
              from: source ?? row,
              computerId: stage.computerId,
              tools: ruledTools(staged.tools),
            })
          : {}),
        computerId: stage.computerId,
        port: stage.port,
        generation: stage.generation,
        version,
        staged: null,
        retired: false,
        suspended: false,
        desiredState: staged.desiredState ?? "running",
        launchPending: false,
        launchDigest: serverSnapshotDigest(stage.descriptor),
        lastError: null,
        updatedAt: new Date(),
      })
      .where("installationId", "=", installationId)
      .returning(placementColumns)
      .executeTakeFirstOrThrow();
    return pluginPlacement(changed);
  }

  async activatePlacement(
    tx: Transaction<DatabaseSchema>,
    prior: Pick<PluginPlacement, "installationId">,
    version: number,
    descriptor: PluginServerDescriptor,
  ): Promise<void> {
    const current = await lockedPlacement(tx, prior.installationId);
    if (!current || current.staged) throw placementConflict();
    const generation = Math.max(Number(current.generation), Number(current.generationFloor)) + 1;
    const port =
      descriptor.kind === "start"
        ? (current.port ?? (await allocatePort(tx, current.pluginId, current.computerId)))
        : null;
    await tx
      .updateTable("pluginServers")
      .set({
        version,
        generation,
        generationFloor: generation,
        port,
        desiredState: current.desiredState,
        lastError: null,
        launchPending: false,
        launchDigest: serverSnapshotDigest(descriptor),
        retired: false,
        suspended: false,
        updatedAt: new Date(),
      })
      .where("installationId", "=", current.installationId)
      .execute();
  }

  async commitPlacement(
    tx: Transaction<DatabaseSchema>,
    input: {
      readonly ownerId: UserId;
      readonly pluginId: string;
      readonly installationId?: string;
      readonly version: number;
      readonly stagedServer: PluginStagedServer;
      readonly admit?: PluginAdmission;
    },
  ): Promise<PluginPlacement> {
    await input.admit?.(tx);
    const plugin = await lockPlugin(tx, input.ownerId, input.pluginId);
    if (plugin.activeVersion !== input.version) throw placementConflict();
    const prior = await this.#placedDescriptor(tx, input.installationId ?? input.pluginId);
    const staged = prior?.staged;
    if (
      !staged ||
      prior?.pluginId !== input.pluginId ||
      (prior.descriptor &&
        (staged.descriptor.transportId ?? input.pluginId) !==
          (prior.descriptor.transportId ?? input.pluginId))
    )
      throw placementConflict();
    const placement = await this.promoteStage(
      tx,
      input.installationId ?? input.pluginId,
      input.version,
      input.stagedServer,
    );
    await this.replaceTools(tx, placement, staged.descriptor.transportId ?? input.pluginId, {
      tools: input.stagedServer.tools,
      definitions: {},
    });
    return placement;
  }

  #placedDescriptor(tx: Kysely<DatabaseSchema>, installationId: string) {
    return placedServers(tx)
      .where("placement.installationId", "=", installationId)
      .executeTakeFirst();
  }

  async finishStart(
    installationId: string,
    generation: number,
    result: {
      readonly attemptId?: string;
      readonly error?: string;
      readonly tools?: readonly IntegrationToolMaterial[];
    },
  ): Promise<boolean> {
    return commitPersonalMutation(this.database, async (tx) => {
      const row = await this.#placedDescriptor(tx, installationId);
      if (!row || Number(row.generation) !== generation || row.retired || !row.descriptor)
        return false;
      if (
        result.attemptId &&
        !(await tx
          .selectFrom("pluginServerAttempts")
          .select("id")
          .where("id", "=", result.attemptId)
          .where("resourceId", "=", installationId)
          .where("generation", "=", generation)
          .where("contactLostAt", "is", null)
          .where("terminalEvidenceAt", "is", null)
          .executeTakeFirst())
      )
        return false;
      // A refused start keeps its running intent: with its error it reads failed, and reconcile
      // leaves it until the next Start.
      const changed = await this.setLastErrorIn(
        tx,
        installationId,
        generation,
        result.error ?? null,
      );
      if (changed && result.tools)
        await this.replaceTools(
          tx,
          pluginPlacement(row),
          row.descriptor.transportId ?? installationId,
          {
            tools: result.tools,
            definitions: {},
          },
        );
      return changed;
    });
  }

  /** Closes a staged generation to its commit. False once the placement stages another, or none. */
  async fenceStage(installationId: string, generation: number): Promise<boolean> {
    const fenced = await this.database
      .updateTable("pluginServers")
      .set({ staged: sql`staged || '{"fenced":true}'::jsonb` })
      .where("installationId", "=", installationId)
      .where(sql<boolean>`(staged->>'generation')::bigint = ${generation}`)
      .executeTakeFirst();
    return fenced.numUpdatedRows > 0n;
  }

  async fenceAttempt(handoff: PluginServerHandoff, intent: "preserve" | "stop"): Promise<boolean> {
    return commitPersonalMutation(this.database, async (tx) => {
      const row = await lockedPlacement(tx, handoff.resourceId);
      const attempt = await exactAttempt(tx, handoff).select("id").executeTakeFirst();
      if (!row || !attempt) return false;
      if (intent === "preserve") await new PluginServerStore(tx).recordContactLost(attempt.id);
      if (
        row.staged?.generation === handoff.generation &&
        row.staged.computerId === handoff.runnerId
      ) {
        await tx
          .updateTable("pluginServers")
          .set({ staged: jsonValue({ ...row.staged, fenced: true as const }) })
          .where("installationId", "=", handoff.resourceId)
          .execute();
        return true;
      }
      // Contact loss fences handoff through contactLostAt. Keep the intent's generation
      // until reconciliation so Disconnect can still withdraw it and find its authority.
      const generation = Math.max(Number(row.generationFloor), Number(row.generation)) + 1;
      const changed = await tx
        .updateTable("pluginServers")
        .set({
          ...(intent === "stop"
            ? {
                generation,
                generationFloor: generation,
                desiredState: "stopped" as const,
                launchDigest: null,
              }
            : {}),
          launchPending: false,
        })
        .where("installationId", "=", handoff.resourceId)
        .where("generation", "=", handoff.generation)
        .where("computerId", "=", handoff.runnerId)
        .executeTakeFirst();
      if (!changed.numUpdatedRows) return false;
      if (intent === "stop" && row.version !== null)
        await carryPluginServerCatalogue(tx, row, { version: row.version, generation });
      return true;
    });
  }

  async queueDataRemoval(
    tx: Transaction<DatabaseSchema>,
    runnerId: RunnerId,
    dataKey: string,
  ): Promise<void> {
    await tx
      .insertInto("runnerPluginDataRemovals")
      .values({ runnerId, pluginId: dataKey, createdAt: new Date() })
      .onConflict((conflict) => conflict.columns(["runnerId", "pluginId"]).doNothing())
      .execute();
  }

  /**
   * Lets go of a removed plugin's copy whose server is confirmed stopped, so its data needn't wait
   * for the plugin's other computers. True when that data is still to be queued: an uninstall and
   * an earlier removal queued theirs, a publish that left the copy behind (suspended) did not.
   */
  async releaseRemoved(tx: Transaction<DatabaseSchema>, installationId: string): Promise<boolean> {
    const placement = await lockedPlacement(tx, installationId);
    if (!placement || (placement.retired && !placement.suspended)) return false;
    await tx
      .updateTable("pluginServers")
      .set({ retired: true, suspended: false, updatedAt: new Date() })
      .where("installationId", "=", installationId)
      .execute();
    return true;
  }

  async uninstall(prior: PluginPlacedServer, admit: PluginAdmission) {
    await commitPersonalMutation(this.database, async (tx) => {
      await lockGrantHolders(tx, prior.ownerId);
      await admit(tx);
      await lockPluginChannels(tx, prior.pluginId);
      await lockPlugin(tx, prior.ownerId, prior.pluginId);
      const id = prior.installationId;
      const row = await lockedPlacement(tx, id);
      if (
        !row ||
        row.staged ||
        row.retired ||
        Number(row.generation) !== prior.generation ||
        row.computerId !== prior.computerId
      )
        throw placementConflict();
      await this.#uninstall(tx, row);
    });
  }

  async #uninstall(tx: Transaction<DatabaseSchema>, prior: PluginPlacement) {
    const id = prior.installationId;
    await endInstallationGrants(tx, prior);
    // Keep the generation floor and pending stop evidence across a reinstall.
    await tx
      .updateTable("pluginServers")
      .set({
        retired: true,
        desiredState: "stopped",
        lastError: null,
        launchPending: false,
        accessRule: null,
        accessLevel: null,
        accessTools: null,
        updatedAt: new Date(),
      })
      .where("installationId", "=", id)
      .execute();
    // A restart can leave definitions for several generations. Lock each set in key order
    // before deleting it, including installations with multiple tools or sealed records.
    await tx
      .selectFrom("pluginServerSecrets")
      .select("sealedRecordId")
      .where("installationId", "=", id)
      .orderBy("computerId")
      .orderBy("sealedRecordId")
      // FOR UPDATE: Deletes this installation's sealed secrets.
      .forUpdate()
      .execute();
    await tx.deleteFrom("pluginServerSecrets").where("installationId", "=", id).execute();
    await tx
      .selectFrom("pluginServerTools")
      .select("id")
      .where("installationId", "=", id)
      .orderBy("id")
      // FOR UPDATE: Deletes this installation's tools.
      .forUpdate()
      .execute();
    await tx.deleteFrom("pluginServerTools").where("installationId", "=", id).execute();
    await tx
      .selectFrom("pluginServerToolDefinitions")
      .select("generation")
      .where("installationId", "=", id)
      .orderBy("version")
      .orderBy("generation")
      // FOR UPDATE: Deletes this installation's tool definitions.
      .forUpdate()
      .execute();
    await tx.deleteFrom("pluginServerToolDefinitions").where("installationId", "=", id).execute();
    const versions = await tx
      .selectFrom("pluginVersions")
      .select("server")
      .where("pluginId", "=", prior.pluginId)
      .execute();
    const dataKeys = new Set(versions.map(({ server }) => serverDataKey(server, prior.pluginId)));
    for (const key of dataKeys) if (key) await this.queueDataRemoval(tx, prior.computerId, key);
  }

  async pendingDataRemovals(runnerId?: RunnerId) {
    let query = this.database
      .selectFrom("runnerPluginDataRemovals as removal")
      .select(["removal.runnerId", "removal.pluginId"])
      .where(({ not, exists, selectFrom }) =>
        not(
          exists(
            selectFrom("pluginServers as placement")
              .innerJoin("pluginVersions as version", (join) =>
                join
                  .onRef("version.pluginId", "=", "placement.pluginId")
                  .onRef("version.version", "=", "placement.version"),
              )
              .select("placement.pluginId")
              .whereRef("placement.computerId", "=", "removal.runnerId")
              .where("placement.retired", "=", false)
              .where(
                sql<boolean>`coalesce(version.server->'launch'->>'bundleId', version.server->>'dataKey', placement.plugin_id) = removal.plugin_id`,
              ),
          ),
        ),
      );
    if (runnerId) query = query.where("removal.runnerId", "=", runnerId);
    return query.orderBy("removal.pluginId").execute();
  }

  /** Whether an app has ever said, on this Mac, what macOS allows it. */
  async permissionsSaid(runnerId: RunnerId, bundleId: string): Promise<boolean> {
    const device = await this.database
      .selectFrom("devices as device")
      .innerJoin("deviceDrivers as driver", "driver.deviceId", "device.id")
      .select(
        sql<boolean>`coalesce(device.facts->'plugins'->${bundleId}::text, '{}'::jsonb) <> '{}'::jsonb`.as(
          "said",
        ),
      )
      .where("driver.runnerId", "=", runnerId)
      .where("driver.role", "=", "self")
      .where("driver.detachedAt", "is", null)
      .executeTakeFirst();
    return device?.said ?? false;
  }

  /** The computer deleted it. What macOS allowed a Mac app went with it, so nobody goes by that. */
  async confirmDataRemoval(runnerId: RunnerId, pluginId: string): Promise<void> {
    await this.database
      .updateTable("devices")
      .set({ facts: sql`facts #- array['plugins', ${pluginId}::text]` })
      .where("id", "in", (eb) =>
        eb
          .selectFrom("deviceDrivers")
          .select("deviceId")
          .where("runnerId", "=", runnerId)
          .where("role", "=", "self")
          .where("detachedAt", "is", null),
      )
      .where(sql<boolean>`facts->'plugins' ? ${pluginId}::text`)
      .execute();
    await this.database
      .deleteFrom("runnerPluginDataRemovals")
      .where("runnerId", "=", runnerId)
      .where("pluginId", "=", pluginId)
      .execute();
  }

  async finishStage(
    installationId: string,
    generation: number,
    result: { readonly confirmed: boolean; readonly error?: string },
  ): Promise<boolean> {
    if (!result.confirmed) return false;
    const updated = await this.database
      .updateTable("pluginServers")
      .set({ staged: null, updatedAt: new Date() })
      .where("installationId", "=", installationId)
      .where(sql<boolean>`(staged->>'generation')::bigint = ${generation}`)
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom("pluginServerAttempts")
              .select("id")
              .where("resourceId", "=", installationId)
              .where("generation", "=", generation)
              .where("backend", "<>", "hosted")
              .where("terminalEvidenceAt", "is", null),
          ),
        ),
      )
      .executeTakeFirst();
    return updated.numUpdatedRows > 0n;
  }

  async setLastError(
    installationId: string,
    generation: number,
    error: string | null,
  ): Promise<boolean> {
    return this.setLastErrorIn(this.database, installationId, generation, error);
  }

  private async setLastErrorIn(
    db: Kysely<DatabaseSchema>,
    installationId: string,
    generation: number,
    error: string | null,
  ) {
    const updated = await db
      .updateTable("pluginServers")
      .set({ lastError: error, launchPending: false, updatedAt: new Date() })
      .where("installationId", "=", installationId)
      .where("generation", "=", generation)
      .executeTakeFirst();
    return updated.numUpdatedRows > 0n;
  }

  async attempts(filter: {
    readonly pluginId?: string;
    readonly computerId?: RunnerId;
    readonly generation?: number;
    readonly connectionId?: string;
  }): Promise<PluginServerAttempt[]> {
    let query = this.database
      .selectFrom("pluginServerAttempts")
      .selectAll()
      .where("backend", "<>", "hosted")
      .where("terminalEvidenceAt", "is", null);
    if (filter.pluginId !== undefined) query = query.where("resourceId", "=", filter.pluginId);
    if (filter.computerId !== undefined) query = query.where("runnerId", "=", filter.computerId);
    if (filter.generation !== undefined) query = query.where("generation", "=", filter.generation);
    if (filter.connectionId !== undefined)
      query = query.where("connectionId", "=", filter.connectionId);
    return query.orderBy("id").execute();
  }

  async startAuthority(installationId: string, generation: number) {
    return this.database
      .selectFrom("pluginServerAttempts")
      .select(["connectionId", "threadId", "admittedAccessMode"])
      .where("resourceId", "=", installationId)
      .where("generation", "=", generation)
      .where("backend", "in", ["http", "mcp"])
      .executeTakeFirst();
  }

  async taskStartsAboveMode(threadId: ThreadId, mode: ThreadAccessMode) {
    const above = ThreadAccessModeSchema.options.filter(
      (admitted) => !threadAccessModeAtMost(admitted, mode),
    );
    if (!above.length) return [];
    return this.database
      .selectFrom("pluginServerAttempts")
      .selectAll()
      .where("threadId", "=", threadId)
      .where("admittedAccessMode", "in", above)
      .where("backend", "in", ["http", "mcp"])
      .where("terminalEvidenceAt", "is", null)
      .orderBy("id")
      .execute();
  }

  /** Until this transaction ends, no other version is staged here: whichever is first is seen. */
  async holdPlacement(tx: Transaction<DatabaseSchema>, installationId: string): Promise<void> {
    await lockedPlacement(tx, installationId);
  }

  /** The caller admits the command under its connection row lock before staging or starting. */
  async recordHandoff(
    tx: Transaction<DatabaseSchema>,
    handoff: PluginServerHandoff,
    execution?: Execution | null,
    attemptId = randomUUID(),
  ): Promise<string> {
    const connection = execution?.agentConnection;
    const actor = execution?.actor === "person" ? undefined : execution;
    await tx
      .insertInto("pluginServerAttempts")
      .values({
        ...handoff,
        id: attemptId,
        connectionId: connection?.agentConnectionId ?? null,
        admittedGrantRevision: connection?.grantRevision ?? null,
        admittedAccessMode: actor?.mode ?? null,
        threadId: actor?.threadId ?? null,
        createdAt: new Date(),
      })
      .execute();
    return attemptId;
  }

  async validateHandoff(
    handoff: PluginServerHandoff,
    attemptId: string,
    database = this.database,
  ): Promise<boolean> {
    const [attempt, placed] = await Promise.all([
      exactAttempt(database, handoff)
        .selectAll()
        .where("id", "=", attemptId)
        .where("contactLostAt", "is", null)
        .executeTakeFirst(),
      this.#handoffPlacement(handoff, database),
    ]);
    return Boolean(attempt && placed && sameTransport(attempt, handoff));
  }

  async #handoffPlacement(handoff: PluginServerHandoff, database = this.database) {
    const placement = await placedServers(database)
      .where("placement.installationId", "=", handoff.resourceId)
      .where("plugin.deleting", "=", false)
      .executeTakeFirst();
    if (!placement) return;
    const stage = placement.staged;
    const descriptor =
      stage?.generation === handoff.generation &&
      stage.computerId === handoff.runnerId &&
      !stage.fenced
        ? stage.descriptor
        : Number(placement.generation) === handoff.generation &&
            placement.computerId === handoff.runnerId &&
            !placement.retired &&
            placement.desiredState === "running"
          ? placement.descriptor
          : null;
    if (
      descriptor &&
      (descriptor.transportId ?? placement.pluginId) ===
        (handoff.transportResourceId ?? handoff.resourceId)
    )
      return descriptor;
    return undefined;
  }

  async canFetchSnapshot(handoff: PluginServerHandoff, digest: string): Promise<boolean> {
    const descriptor = await this.#handoffPlacement(handoff);
    if (!descriptor || serverSnapshotDigest(descriptor) !== digest) return false;
    return Boolean(
      await exactAttempt(this.database, handoff)
        .select("id")
        .where("contactLostAt", "is", null)
        .executeTakeFirst(),
    );
  }

  async recordContactLost(attemptId: string): Promise<boolean> {
    const result = await this.database
      .updateTable("pluginServerAttempts")
      .set({ contactLostAt: new Date() })
      .where("id", "=", attemptId)
      .where("backend", "<>", "hosted")
      .where("terminalEvidenceAt", "is", null)
      .where("contactLostAt", "is", null)
      .executeTakeFirst();
    return result.numUpdatedRows > 0n;
  }

  async confirmAttempt(attemptId: string): Promise<boolean> {
    const result = await this.database
      .updateTable("pluginServerAttempts")
      .set({ terminalEvidenceAt: new Date() })
      .where("id", "=", attemptId)
      .where("backend", "<>", "hosted")
      .where("terminalEvidenceAt", "is", null)
      .executeTakeFirst();
    return result.numUpdatedRows > 0n;
  }

  async confirmStop(handoff: PluginServerHandoff, exact = false): Promise<void> {
    await confirmPluginServerStop(this.database, handoff, exact);
  }

  async readSecrets(
    ownerId: UserId,
    installationId: string,
    computerId: RunnerId,
    transportId: string,
  ): Promise<Buffer | null> {
    const row = await this.database
      .selectFrom("pluginServerSecrets as secret")
      .innerJoin("plugins as plugin", "plugin.id", "secret.pluginId")
      .select("secret.encryptedPayload")
      .where("plugin.ownerId", "=", ownerId)
      .where("plugin.deleting", "=", false)
      .where("secret.installationId", "=", installationId)
      .where("secret.computerId", "=", computerId)
      .where("secret.sealedRecordId", "=", transportId)
      .executeTakeFirst();
    return row?.encryptedPayload ?? null;
  }

  async writeSecrets(input: {
    readonly ownerId: UserId;
    readonly pluginId: string;
    readonly installationId?: string;
    readonly computerId: RunnerId;
    readonly transportId: string;
    readonly generation: number;
    readonly admit?: PluginAdmission;
    readonly update: (current: Buffer | null) => Promise<Buffer | null>;
  }): Promise<void> {
    await commitPersonalMutation(this.database, async (tx) => {
      await input.admit?.(tx);
      await lockPlugin(tx, input.ownerId, input.pluginId, { draft: true });
      const placement = await lockedPlacement(tx, input.installationId ?? input.pluginId);
      if (placement?.pluginId !== input.pluginId) throw placementConflict();
      const stage = placement?.staged;
      if (!(
        stage?.generation === input.generation &&
        stage.computerId === input.computerId &&
        (stage.descriptor.transportId ?? input.pluginId) === input.transportId
      )) {
        const active = await placedServers(tx)
          .where("placement.installationId", "=", input.installationId ?? input.pluginId)
          .executeTakeFirst();
        if (
          !active?.descriptor ||
          active.retired ||
          Number(active.generation) !== input.generation ||
          active.computerId !== input.computerId ||
          (active.descriptor.transportId ?? input.pluginId) !== input.transportId
        )
          throw placementConflict();
      }
      const isRecord = {
        installationId: placement.installationId,
        pluginId: input.pluginId,
        computerId: input.computerId,
        sealedRecordId: input.transportId,
      };
      const current = await tx
        .selectFrom("pluginServerSecrets")
        .select("encryptedPayload")
        .where((eb) => eb.and(isRecord))
        .executeTakeFirst();
      const next = await input.update(current?.encryptedPayload ?? null);
      if (next === null) {
        if (current)
          await tx
            .deleteFrom("pluginServerSecrets")
            .where((eb) => eb.and(isRecord))
            .execute();
        return;
      }
      const value = { encryptedPayload: next, updatedAt: new Date() };
      await tx
        .insertInto("pluginServerSecrets")
        .values({ ...isRecord, ...value })
        .onConflict((conflict) =>
          conflict.columns(["installationId", "computerId", "sealedRecordId"]).doUpdateSet(value),
        )
        .execute();
    });
  }

  /** Tools of what answers: the active version, and a Mac's app at the version that Mac has. */
  #visibleTools() {
    return this.database
      .selectFrom("pluginServers as placement")
      .innerJoin("plugins as plugin", "plugin.id", "placement.pluginId")
      .where("plugin.deleting", "=", false)
      .where("placement.retired", "=", false)
      .where(
        sql<boolean>`(placement.version = plugin.active_version or exists (
          select 1 from plugin_versions placed where placed.plugin_id = placement.plugin_id
            and placed.version = placement.version and placed.server->>'kind' = 'app'))`,
      );
  }

  async tools(ownerId: UserId, installationId?: string): Promise<PluginServerTool[]> {
    let query = this.#visibleTools()
      .innerJoin("pluginServerTools as tool", (join) =>
        join
          .onRef("tool.installationId", "=", "placement.installationId")
          .onRef("tool.version", "=", "placement.version")
          .onRef("tool.generation", "=", "placement.generation"),
      )
      .selectAll("tool")
      .where("plugin.ownerId", "=", ownerId)
      .where("tool.status", "=", "active");
    if (installationId !== undefined)
      query = query.where("placement.installationId", "=", installationId);
    return (await query.orderBy("tool.pluginId").orderBy("tool.name").execute()).map((row) => ({
      ...row,
      generation: Number(row.generation),
    }));
  }

  async toolDefinitions(
    ownerId: UserId,
    installationId: string,
    version: number,
    generation: number,
  ) {
    const row = await this.#visibleTools()
      .innerJoin("pluginServerToolDefinitions as document", (join) =>
        join
          .onRef("document.installationId", "=", "placement.installationId")
          .onRef("document.version", "=", "placement.version")
          .onRef("document.generation", "=", "placement.generation"),
      )
      .select("document.definitions")
      .where("plugin.ownerId", "=", ownerId)
      .where("placement.installationId", "=", installationId)
      .where("placement.version", "=", version)
      .where("placement.generation", "=", generation)
      .executeTakeFirst();
    return row?.definitions ?? null;
  }

  async replaceTools(
    tx: Transaction<DatabaseSchema>,
    placement: PluginPlacement,
    transportId: string,
    catalog: IntegrationToolCatalog,
  ): Promise<void> {
    const current = await lockedPlacement(tx, placement.installationId);
    if (
      !current ||
      current.retired ||
      current.version === null ||
      current.version !== placement.version ||
      Number(current.generation) !== Number(placement.generation) ||
      current.computerId !== placement.computerId
    )
      throw placementConflict();
    await replaceRunnerPluginTools(tx, {
      installationId: current.installationId,
      pluginId: current.pluginId,
      version: current.version,
      generation: Number(current.generation),
      serverId: transportId,
      catalog,
      now: new Date(),
    });
  }
}

export type PluginServerTool = Selectable<DatabaseSchema["pluginServerTools"]>;

async function replaceRunnerPluginTools(
  transaction: Transaction<DatabaseSchema>,
  input: {
    pluginId: string;
    installationId: string;
    version: number;
    generation: number;
    serverId: string;
    catalog: IntegrationToolCatalog;
    now: Date;
  },
) {
  const material = await prepareToolCatalog(transaction, input.catalog, input.serverId, null);
  const existing = await transaction
    .selectFrom("pluginServerTools")
    .select(["id", "name", "target"])
    .where("installationId", "=", input.installationId ?? input.pluginId)
    .orderBy("id", "asc")
    .forNoKeyUpdate()
    .execute();
  const byIdentity = new Map(
    existing.map((tool) => [toolIdentity({ ...tool, connectionId: null }), tool.id]),
  );
  await transaction
    .updateTable("pluginServerTools")
    .set({ status: "disabled", updatedAt: input.now })
    .where("installationId", "=", input.installationId ?? input.pluginId)
    .where("status", "=", "active")
    .execute();
  for (const tool of material.tools) {
    const values = {
      pluginId: input.pluginId,
      installationId: input.installationId,
      version: input.version,
      generation: input.generation,
      name: tool.name,
      title: tool.title,
      description: tool.description,
      inputSchema: jsonValue(tool.inputSchema),
      outputSchema: tool.outputSchema && jsonValue(tool.outputSchema),
      annotations: jsonValue(tool.annotations),
      schemaDigest: tool.schemaDigest,
      definitionNames: [...tool.definitionNames],
      target: tool.target ? jsonValue(tool.target) : null,
      status: tool.status,
      updatedAt: input.now,
    };
    const id = byIdentity.get(toolIdentity(tool));
    if (id) {
      await transaction.updateTable("pluginServerTools").set(values).where("id", "=", id).execute();
    } else {
      await transaction
        .insertInto("pluginServerTools")
        .values({ ...values, id: tool.id, createdAt: input.now })
        .execute();
    }
  }
  await transaction
    .insertInto("pluginServerToolDefinitions")
    .values({
      pluginId: input.pluginId,
      installationId: input.installationId,
      version: input.version,
      generation: input.generation,
      definitions: jsonValue(material.definitions),
      updatedAt: input.now,
    })
    .onConflict((conflict) =>
      conflict
        .columns(["installationId", "version", "generation"])
        .doUpdateSet({ definitions: jsonValue(material.definitions), updatedAt: input.now }),
    )
    .execute();
}

export async function endInstallationGrants(
  tx: Transaction<DatabaseSchema>,
  prior: PluginPlacement,
) {
  await endPluginChannels(tx, prior.pluginId, prior.installationId);
  const deviceId = await getSelfDeviceId(tx, prior.computerId);
  if (!deviceId) return;
  const { ownerId } = await tx
    .selectFrom("plugins")
    .select("ownerId")
    .where("id", "=", prior.pluginId)
    .executeTakeFirstOrThrow();
  await endGrantResource(tx, ownerId, { kind: "plugin", pluginId: prior.pluginId, deviceId });
}
