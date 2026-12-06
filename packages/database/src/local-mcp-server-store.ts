import { commitPersonalMutation } from "./personal-mutation.js";
import { AgentConnectionStore } from "./agent-connection-store.js";
import { PluginRegistryStore } from "./plugin-registry-store.js";

import {
  OpensteerError,
  RunnerIdSchema,
  type DeviceId,
  type RunnerId,
  type UserId,
} from "@opensteer/core";
import { type IntegrationToolMaterial } from "@opensteer/integration-core/models";
import {
  localMcpLaunchSecrets,
  LocalMcpLaunchSchema,
  type LocalMcpLaunch,
} from "@opensteer/integration-core/local-mcp";
import {
  type IntegrationInstallationId,
  type IntegrationServerId,
} from "@opensteer/integration-core/ids";
import { localMcpLaunchDigest } from "@opensteer/integration-core/digest";
import { sql, type Kysely, type Transaction } from "kysely";
import { replaceRunnerPluginTools } from "./integration-platform-stores.js";
import { machineOwnershipIn } from "./machine-ownership.js";
import type { DatabaseSchema } from "./schema.js";
import { jsonValue } from "./store-primitives.js";
import {
  confirmPluginServerStop,
  pluginServerAttempt,
  type PluginServerFence,
  type RunnerServerAttempt,
} from "./plugin-server-attempts.js";
import { admitExecution, admitServerPlacement } from "./resource-access.js";

function changedServer() {
  return new OpensteerError({ code: "conflict", message: "The server placement changed." });
}

/** An installed MCP server that one computer runs, as the Host tracks it. */
export interface LocalMcpServerRecord {
  /** Historical approval retained for legacy views. */
  readonly approvedLaunchDigest: string | null;
  readonly id: IntegrationServerId;
  readonly installationId: IntegrationInstallationId;
  readonly installationTitle: string;
  readonly launch: LocalMcpLaunch;
  readonly launchDigest: string;
  readonly runtimeRequested: boolean;
  readonly runtimeStartKey: string | null;
  readonly runtimeOwnerAttemptId: string | null;
  readonly toolGeneration: number;
  readonly running: boolean;
  readonly name: string;
  /**
   * The registered plugin's name: what the person and agents call this server by, unique per
   * person. Null for a server no plugin registered.
   */
  readonly pluginName: string | null;
  readonly runnerId: RunnerId | null;
  readonly deviceId: DeviceId | null;
  /** What the computer is called, or null when none runs it or it was removed. */
  readonly runnerName: string | null;
  readonly status: "active" | "disabled" | "needs-attention";
  readonly statusDetail: string | null;
  readonly declined: boolean;
}

/**
 * Replaces one server's sealed secrets given what is stored, or null when
 * nothing is: the caller opens, merges and seals while the server stays
 * locked. Null removes them.
 */
export type LocalMcpSecretsUpdate = (current: Buffer | null) => Promise<Buffer | null>;

const declinedSentence =
  "The computer's owner declined running it there. Register it again with local_server_add to ask again.";

/** The MCP servers a computer runs for its Deployment. */
export class LocalMcpServerStore {
  readonly #database: Kysely<DatabaseSchema>;

  constructor(database: Kysely<DatabaseSchema>) {
    this.#database = database;
  }

  async list(installationId?: IntegrationInstallationId): Promise<readonly LocalMcpServerRecord[]> {
    return records(this.#database, await serverRows(this.#database, undefined, installationId));
  }

  /** Where a plugin's servers run when its installer names no computer: the Main one. */
  async mainComputer(): Promise<RunnerId | null> {
    const main = await this.#database
      .selectFrom("runners")
      .select("id")
      .where("kind", "=", "main")
      .where("revokedAt", "is", null)
      .orderBy("enrolledAt", "asc")
      .executeTakeFirst();
    return main?.id ?? null;
  }

  /** A computer of this Deployment by name, or null when it is not one (any longer). */
  async computerName(runnerId: RunnerId): Promise<string | null> {
    const runner = await this.#database
      .selectFrom("runners")
      .select("name")
      .where("id", "=", runnerId)
      .where("revokedAt", "is", null)
      .executeTakeFirst();
    return runner?.name ?? null;
  }

  async get(serverId: IntegrationServerId): Promise<LocalMcpServerRecord | null> {
    return (await records(this.#database, await serverRows(this.#database, serverId)))[0] ?? null;
  }

  async isStaged(serverId: IntegrationServerId): Promise<boolean> {
    const row = await this.#database
      .selectFrom(placedRunnerPlugins(this.#database).as("server"))
      .select("server.pluginId")
      .where("server.id", "=", serverId)
      .where("server.preparing", "=", true)
      .executeTakeFirst();
    return row !== undefined;
  }

  async requestState(
    owner: UserId,
    serverId: IntegrationServerId,
    running: boolean,
    command?: {
      readonly attemptId: () => string | null;
      readonly readmit: (tx: Transaction<DatabaseSchema>) => Promise<void>;
      readonly record: (tx: Transaction<DatabaseSchema>, generation: number) => Promise<void>;
    },
    removing = false,
  ) {
    const named = await this.get(serverId);
    if (!named || (!named.runnerId && (!removing || running)))
      throw new OpensteerError({ code: "not_found", message: "That item is unavailable." });
    const runnerId = named.runnerId;
    await commitPersonalMutation(this.#database, async (tx) => {
      await command?.readmit(tx);
      if (runnerId) await lockComputer(tx, runnerId);
      const placementId = await lockServer(tx, serverId);
      const current = (await records(tx, await serverRows(tx, serverId)))[0];
      if (
        !placementId ||
        !current ||
        current.runnerId !== runnerId ||
        (removing
          ? !(await this.#ownsServer(tx, owner, serverId))
          : !runnerId || (await machineOwnershipIn(tx, runnerId))?.effectiveOwner !== owner)
      )
        throw new OpensteerError({ code: "not_found", message: "That item is unavailable." });
      await tx
        .updateTable("pluginServers")
        .set((eb) => ({
          desiredState: running ? "running" : "stopped",
          retired: false,
          runtimeRequested: running,
          runtimeFailed: false,
          runtimeStartKey: null,
          runtimeOwnerAttemptId: running ? (command?.attemptId() ?? null) : null,
          status: "needs-attention",
          lastError: running ? "Waiting to start on the computer that runs it." : "Stopped.",
          generation: eb("generation", "+", 1),
        }))
        .where("pluginId", "=", placementId)
        .execute();
      await command?.record(tx, current.toolGeneration + 1);
    });
  }

  async fenceConnectionServer(serverId: IntegrationServerId, attemptId: string, unknown: boolean) {
    return commitPersonalMutation(this.#database, async (tx) => {
      const current = await tx
        .selectFrom("pluginServers")
        .select(["pluginId", "runtimeOwnerAttemptId"])
        .where("pluginId", "=", (await lockServer(tx, serverId)) ?? "")
        .executeTakeFirst();
      if (current?.runtimeOwnerAttemptId !== attemptId) return false;
      await tx
        .updateTable("pluginServers")
        .set((eb) => ({
          desiredState: "stopped",
          runtimeRequested: false,
          runtimeFailed: false,
          runtimeStartKey: null,
          runtimeOwnerAttemptId: null,
          status: "needs-attention",
          lastError: unknown ? "The previous server start is unconfirmed." : "Stopped.",
          generation: eb("generation", "+", 1),
        }))
        .where("pluginId", "=", current.pluginId)
        .execute();
      return true;
    });
  }

  async abandonServerStreams(current?: PluginServerFence, detached = false) {
    let query = this.#database
      .selectFrom("pluginServerAttempts")
      .select(["id", "resourceId", "transportResourceId"])
      .where("backend", "=", "mcp")
      .where("terminalEvidenceAt", "is", null);
    if (current)
      query = query
        .where("runnerId", "=", current.runnerId)
        .where("runnerConnectionId", detached ? "=" : "<>", current.runnerConnectionId);
    for (const attempt of await query.orderBy("id").execute()) {
      await this.fenceConnectionServer(
        (attempt.transportResourceId ?? attempt.resourceId) as IntegrationServerId,
        attempt.id,
        true,
      );
      await this.recordConnectionServerContactLost(attempt.id);
    }
  }

  /** A local MCP server's attempts still open, through a generation: always Runner-placed. */
  async unsettledServerAttempts(
    serverId: IntegrationServerId,
    throughGeneration: number,
  ): Promise<RunnerServerAttempt[]> {
    const rows = await this.#database
      .selectFrom("pluginServerAttempts")
      .selectAll()
      .where("backend", "=", "mcp")
      .where("transportResourceId", "=", serverId)
      .where("generation", "<=", throughGeneration)
      .where("terminalEvidenceAt", "is", null)
      .orderBy("id")
      .execute();
    return rows as RunnerServerAttempt[];
  }

  async connectionServerOwner(attemptId: string) {
    return pluginServerAttempt(this.#database, attemptId);
  }

  async confirmConnectionServerStop(attemptId: string) {
    const attempt = await this.connectionServerOwner(attemptId);
    if (attempt) await confirmPluginServerStop(this.#database, attempt, true);
  }

  async recordConnectionServerContactLost(id: string) {
    const now = new Date();
    await this.#database
      .updateTable("pluginServerAttempts")
      .set({ terminalEvidenceAt: now, contactLostAt: now })
      .where("id", "=", id)
      .where("terminalEvidenceAt", "is", null)
      .execute();
  }

  async admitConnectionServerOpen(serverId: IntegrationServerId, attemptId: string) {
    await commitPersonalMutation(this.#database, async (tx) => {
      const attempt = await pluginServerAttempt(tx, attemptId);
      if (!attempt || attempt.terminalEvidenceAt) throw changedServer();
      const connection = await tx
        .selectFrom("agentConnections")
        .select("userId")
        .where("id", "=", attempt.connectionId)
        .forShare()
        .executeTakeFirst();
      if (!connection) throw changedServer();
      const execution = await admitExecution(tx, {
        ownerUserId: connection.userId,
        subject: { kind: "connection", agentConnectionId: attempt.connectionId },
      });
      if ((await admitServerPlacement(tx, execution, attempt.runnerId)).answer !== "now")
        throw changedServer();
      const server = await tx
        .selectFrom("pluginServers")
        .select("pluginId")
        .where("pluginId", "=", (await lockServer(tx, serverId)) ?? "")
        .where("runtimeOwnerAttemptId", "=", attemptId)
        .where("desiredState", "=", "running")
        .executeTakeFirst();
      if (!server) throw changedServer();
    });
  }

  async place(
    owner: UserId,
    serverId: IntegrationServerId,
    version: number,
    runnerId: RunnerId,
    options: {
      readonly readmit?: (tx: Transaction<DatabaseSchema>) => Promise<unknown>;
      readonly activate?: number;
      readonly running?: boolean;
      readonly start?: {
        readonly attemptId: () => string | null;
        readonly record: (tx: Transaction<DatabaseSchema>, generation: number) => Promise<unknown>;
      };
    } = {},
  ) {
    const named = await this.get(serverId);
    if (!named?.runnerId)
      throw new OpensteerError({ code: "not_found", message: "That item is unavailable." });
    const computers = [...new Set([named.runnerId, runnerId])].sort();
    await commitPersonalMutation(this.#database, async (tx) => {
      const registry = new PluginRegistryStore(tx);
      const pluginId = await registry.localServerId(serverId);
      const bind = pluginId
        ? await new AgentConnectionStore(tx).preparePluginBindingCommit(tx, {
            userId: owner,
            pluginId,
            originConnectionId: null,
            subject: { kind: "person" },
          })
        : undefined;
      await options.readmit?.(tx);
      for (const computer of computers) await lockComputer(tx, computer);
      const placementId = await lockServer(tx, serverId);
      const current = (await records(tx, await serverRows(tx, serverId)))[0];
      const placement = await tx
        .selectFrom("pluginServers")
        .select("version")
        .where("pluginId", "=", placementId ?? "")
        .executeTakeFirst();
      if (
        !placementId ||
        current?.runnerId !== named.runnerId ||
        current.runtimeRequested ||
        placement?.version !== version
      )
        throw new OpensteerError({
          code: "conflict",
          message: "The server placement changed. Read its current version before moving it.",
        });
      if ((await machineOwnershipIn(tx, runnerId))?.effectiveOwner !== owner)
        throw new OpensteerError({ code: "not_found", message: "That item is unavailable." });
      const retained = await this.retainedVersion(owner, serverId, options.activate ?? version, tx);
      if (options.activate !== undefined && retained.runnerId !== runnerId) throw changedServer();
      const running = options.running === true;
      let selectedVersion = retained.version;
      if (retained.runnerId !== runnerId && !retained.sandbox) {
        const plugin = await registry.get(owner, placementId);
        if (!plugin) throw changedServer();
        selectedVersion = plugin.latestVersion + 1;
        await tx
          .insertInto("pluginRegistryVersions")
          .values({
            pluginId: placementId,
            version: selectedVersion,
            createdAt: new Date(),
            pages: retained.pages ? jsonValue(retained.pages) : null,
            pageSource: retained.pageSource,
            sandbox: null,
            server: jsonValue({ ...retained.server, computerId: runnerId }),
            packageDigest: retained.packageDigest,
            packageFormat: retained.packageFormat,
            packageManifest: retained.packageManifest ? jsonValue(retained.packageManifest) : null,
            createdByRun: retained.createdByRun,
            publishCallerKey: null,
            publishKey: null,
            prunedAt: null,
          })
          .execute();
        await tx
          .updateTable("pluginRegistryPlugins")
          .set({ latestVersion: selectedVersion })
          .where("id", "=", placementId)
          .execute();
      }
      await tx
        .updateTable("pluginRegistryPlugins")
        .set({ activeVersion: selectedVersion })
        .where("id", "=", placementId)
        .execute();
      await tx
        .updateTable("pluginServers")
        .set((eb) => ({
          computerId: runnerId,
          version: selectedVersion,
          status: "needs-attention",
          lastError: running ? "Waiting to start on the computer that runs it." : "Stopped.",
          desiredState: running ? "running" : "stopped",
          retired: false,
          runtimeRequested: running,
          runtimeStartKey: null,
          runtimeOwnerAttemptId: options.start?.attemptId() ?? null,
          runtimeFailed: false,
          generation: eb("generation", "+", 1),
        }))
        .where("pluginId", "=", placementId)
        .execute();
      await options.start?.record(tx, current.toolGeneration + 1);
      if (bind && pluginId) await bind(pluginId, selectedVersion);
    });
  }

  async retainedVersion(
    owner: UserId,
    serverId: IntegrationServerId,
    version: number,
    db = this.#database,
  ) {
    const retained = await db
      .selectFrom("pluginRegistryPlugins as plugin")
      .innerJoin("pluginRegistryVersions as version", "version.pluginId", "plugin.id")
      .selectAll("version")
      .where(sql<boolean>`version.server->>'backendServerId' = ${serverId}`)
      .where("plugin.ownerId", "=", owner)
      .where("plugin.deleting", "=", false)
      .where("version.version", "=", version)
      .where("version.prunedAt", "is", null)
      .executeTakeFirst();
    if (!retained)
      throw new OpensteerError({ code: "not_found", message: "That item is unavailable." });
    const server = retained.server?.kind === "http" ? null : retained.server;
    const runner = RunnerIdSchema.safeParse(server?.computerId);
    const launch = LocalMcpLaunchSchema.safeParse(server?.launch);
    if (!server || !runner.success || !launch.success)
      throw new OpensteerError({
        code: "conflict",
        reason: "source-required",
        message: "This version has no retained server placement.",
      });
    return { ...retained, server, runnerId: runner.data, launch: launch.data };
  }

  async removeStoppedServer(owner: UserId, serverId: IntegrationServerId) {
    const named = await this.get(serverId);
    if (!named)
      throw new OpensteerError({ code: "not_found", message: "That item is unavailable." });
    const runnerId = named.runnerId;
    await commitPersonalMutation(this.#database, async (tx) => {
      if (runnerId) await lockComputer(tx, runnerId);
      const placementId = await lockServer(tx, serverId);
      const current = (await records(tx, await serverRows(tx, serverId)))[0];
      if (
        !placementId ||
        !current ||
        current.runnerId !== runnerId ||
        !(await this.#ownsServer(tx, owner, serverId))
      )
        throw new OpensteerError({ code: "not_found", message: "That item is unavailable." });
      if (current.runtimeRequested)
        throw new OpensteerError({
          code: "conflict",
          message: "The server was started while removal was pending.",
        });
      await tx.deleteFrom("pluginServers").where("pluginId", "=", placementId).execute();
      await tx
        .deleteFrom("pluginRegistryPlugins")
        .where("id", "=", placementId)
        .where(sql<boolean>`source->>'kind' is distinct from 'engine'`)
        .execute();
    });
  }

  async #ownsServer(tx: Transaction<DatabaseSchema>, owner: UserId, id: IntegrationServerId) {
    return Boolean(
      await tx
        .selectFrom(placedRunnerPlugins(tx).as("server"))
        .select("server.pluginId")
        .where("server.id", "=", id)
        .where("server.ownerId", "=", owner)
        .executeTakeFirst(),
    );
  }

  async beginDiscovery(server: LocalMcpServerRecord, key: string) {
    return commitPersonalMutation(this.#database, async (tx) => {
      const current = await lockedRunning(tx, server.id, server.launchDigest);
      if (!current || current.toolGeneration !== server.toolGeneration)
        throw new OpensteerError({
          code: "conflict",
          message: "The server placement changed before opening.",
        });
      const result = await tx
        .updateTable("pluginServers")
        .set({ runtimeStartKey: key })
        .where("pluginId", "=", current.pluginId)
        .where("runtimeStartKey", "is", null)
        .executeTakeFirst();
      if (result.numUpdatedRows === 0n)
        throw new OpensteerError({
          code: "conflict",
          reason: "outcome_unknown",
          message: "The previous server start is unconfirmed.",
        });
    });
  }

  async fenceUnconfirmedStarts(runnerId?: RunnerId) {
    await commitPersonalMutation(this.#database, async (tx) => {
      const pending = await tx
        .selectFrom("pluginServers")
        .select("pluginId")
        .where("runtimeStartKey", "is not", null)
        .$if(runnerId !== undefined, (qb) => qb.where("computerId", "=", runnerId!))
        .orderBy("pluginId")
        .forNoKeyUpdate()
        .execute();
      if (!pending.length) return;
      await tx
        .updateTable("pluginServers")
        .set({
          runtimeStartKey: null,
          runtimeOwnerAttemptId: null,
          desiredState: "stopped",
          runtimeRequested: false,
          runtimeFailed: false,
          status: "needs-attention",
          lastError: "The previous server start is unconfirmed.",
        })
        .where(
          "pluginId",
          "in",
          pending.map(({ pluginId }) => pluginId),
        )
        .execute();
    });
  }

  /**
   * The owner of the computer that runs an approved server changed what it
   * was given for its secrets. Only while it still launches as approved: a
   * new launch takes its secrets with its approval.
   */
  async setSecrets(input: {
    readonly actorUserId: UserId;
    /** The launch `secrets` was checked against. */
    readonly launchDigest: string;
    readonly now?: Date;
    readonly secrets: LocalMcpSecretsUpdate;
    readonly serverId: IntegrationServerId;
  }): Promise<{ readonly runnerId: RunnerId }> {
    const now = input.now ?? new Date();
    const named = await this.get(input.serverId);
    if (!named?.runnerId) {
      throw new OpensteerError({ code: "not_found", message: "That server isn't installed." });
    }
    const runnerId = named.runnerId;
    return commitPersonalMutation(this.#database, async (transaction) => {
      await lockComputer(transaction, runnerId);
      const placementId = await lockServer(transaction, input.serverId);
      const server = (await records(transaction, await serverRows(transaction, input.serverId)))[0];
      if (!placementId || !server || server.runnerId !== runnerId || server.status === "disabled") {
        throw new OpensteerError({ code: "not_found", message: "That server isn't installed." });
      }
      const ownership = await machineOwnershipIn(transaction, runnerId);
      if (ownership?.effectiveOwner !== input.actorUserId) {
        throw new OpensteerError({
          code: "forbidden",
          message: "Only the owner of the computer that runs it can change its secrets.",
        });
      }
      if (server.launchDigest !== input.launchDigest) {
        throw new OpensteerError({
          code: "conflict",
          message: "Its plugin changed just now. Try again.",
        });
      }
      await replaceRunnerSecrets(transaction, placementId, server.id, runnerId, input.secrets, now);
      // Corrected input can start the person's failed launch. An explicit stop or a lost
      // launch clears this eligibility, and a connected agent must ask for its own start.
      await transaction
        .updateTable("pluginServers")
        .set((eb) => ({
          desiredState: "running",
          retired: false,
          runtimeRequested: true,
          runtimeFailed: false,
          generation: eb("generation", "+", 1),
        }))
        .where("pluginId", "=", placementId)
        .where("runtimeFailed", "=", true)
        .where("runtimeOwnerAttemptId", "is", null)
        .execute();
      return { runnerId };
    });
  }

  /** The approved servers that take secrets on computers this person owns, whose secrets they set. */
  async withSecretsOwnedBy(ownerUserId: UserId): Promise<readonly LocalMcpServerRecord[]> {
    const owned: LocalMcpServerRecord[] = [];
    for (const server of await this.list()) {
      if (
        server.runnerId === null ||
        server.status === "disabled" ||
        localMcpLaunchSecrets(server.launch).length === 0
      )
        continue;
      const ownership = await machineOwnershipIn(this.#database, server.runnerId);
      if (ownership?.effectiveOwner === ownerUserId) owned.push(server);
    }
    return owned;
  }

  /** One server's sealed secrets for the computer that runs it, or null when it has none there. */
  async secrets(serverId: IntegrationServerId, runnerId: RunnerId): Promise<Buffer | null> {
    const row = await this.#database
      .selectFrom(placedRunnerPlugins(this.#database).as("server"))
      .innerJoin("pluginServerSecrets as secrets", "secrets.pluginId", "server.pluginId")
      .select("secrets.encryptedPayload")
      .where("server.id", "=", serverId)
      .where("secrets.computerId", "=", runnerId)
      .where("secrets.sealedRecordId", "=", serverId)
      .executeTakeFirst();
    return row?.encryptedPayload ?? null;
  }

  /**
   * What the server listed once its computer started it. False when the
   * approval it ran under is no longer the one on record, so nothing changed.
   */
  async recordTools(input: {
    readonly launchDigest: string;
    readonly now?: Date;
    readonly serverId: IntegrationServerId;
    readonly startKey?: string;
    readonly tools: readonly IntegrationToolMaterial[];
  }): Promise<boolean> {
    const now = input.now ?? new Date();
    return commitPersonalMutation(this.#database, async (transaction) => {
      const server = await lockedRunning(transaction, input.serverId, input.launchDigest);
      if (!server || (input.startKey !== undefined && server.runtimeStartKey !== input.startKey))
        return false;
      await replaceRunnerPluginTools(transaction, {
        now,
        pluginId: server.pluginId,
        version: server.version,
        generation: server.toolGeneration + 1,
        serverId: input.serverId,
        catalog: { definitions: {}, tools: input.tools },
      });
      await transaction
        .updateTable("pluginServers")
        .set({
          status: "active",
          lastError: null,
          generation: server.toolGeneration + 1,
          updatedAt: now,
          runtimeStartKey: null,
        })
        .where("pluginId", "=", server.pluginId)
        .execute();
      return true;
    });
  }

  /** Records why discovery could not list the requested launch. */
  async recordFailure(input: {
    readonly detail: string;
    readonly launchDigest: string;
    readonly now?: Date;
    readonly serverId: IntegrationServerId;
    readonly startKey?: string;
    readonly unknown?: boolean;
    readonly stop?: boolean;
    readonly failedLaunch?: boolean;
    readonly failedAttemptId?: string;
  }): Promise<void> {
    await commitPersonalMutation(this.#database, async (transaction) => {
      const server = await lockedRunning(transaction, input.serverId, input.launchDigest);
      if (!server || (input.startKey !== undefined && server.runtimeStartKey !== input.startKey))
        return;
      if (input.failedAttemptId && server.runtimeOwnerAttemptId !== input.failedAttemptId) return;
      await transaction
        .updateTable("pluginServers")
        .set({
          status: "needs-attention",
          lastError: input.detail.slice(0, 1_000),
          updatedAt: input.now ?? new Date(),
          runtimeStartKey: null,
          runtimeFailed: input.failedLaunch === true && server.runtimeOwnerAttemptId === null,
          ...(input.unknown || input.failedAttemptId || input.stop
            ? { desiredState: "stopped", runtimeRequested: false, runtimeOwnerAttemptId: null }
            : {}),
        })
        .where("pluginId", "=", server.pluginId)
        .execute();
      if (input.failedAttemptId) {
        const attempt = await pluginServerAttempt(transaction, input.failedAttemptId);
        if (attempt) await confirmPluginServerStop(transaction, attempt, true);
      }
    });
  }
}

type ServerRow = Awaited<ReturnType<typeof serverRows>>[number];

/** The current Runner server part, joined to its durable placement and generation. */
export function placedRunnerPlugins(database: Kysely<DatabaseSchema>) {
  return database
    .selectFrom("pluginServers as placement")
    .innerJoin("pluginRegistryPlugins as plugin", "plugin.id", "placement.pluginId")
    .innerJoin("pluginRegistryVersions as version", (join) =>
      join
        .onRef("version.pluginId", "=", "placement.pluginId")
        .onRef("version.version", "=", "placement.version"),
    )
    .select([
      "plugin.ownerId",
      "plugin.name as pluginName",
      "plugin.name as installationTitle",
      "placement.pluginId",
      "placement.status",
      "placement.lastError as statusDetail",
      "placement.desiredState",
      "placement.runtimeStartKey",
      "placement.runtimeOwnerAttemptId",
      "placement.approvedLaunchDigest",
      "placement.computerId as runnerId",
      "version.version",
      "plugin.source",
      "plugin.createdAt",
      "placement.updatedAt",
    ])
    .select([
      sql<IntegrationServerId>`version.server->>'backendServerId'`.as("id"),
      sql<IntegrationInstallationId>`version.server->>'installationId'`.as("installationId"),
      sql<string>`version.server->>'serverName'`.as("name"),
      sql<LocalMcpLaunch>`version.server->'launch'`.as("launch"),
      sql<
        Readonly<Record<string, unknown>>
      >`coalesce(version.server->'connectionRequirement', '{"kind":"none"}'::jsonb)`.as(
        "connectionRequirement",
      ),
      sql<number>`placement.generation::integer`.as("toolGeneration"),
      sql<boolean>`plugin.source ? 'serverPreparation'`.as("preparing"),
    ])
    .where(sql<boolean>`version.server->>'kind' in ('stdio', 'attach')`);
}

function serverRows(
  database: Kysely<DatabaseSchema>,
  serverId?: IntegrationServerId,
  installationId?: IntegrationInstallationId,
) {
  let query = database
    .selectFrom(placedRunnerPlugins(database).as("server"))
    .selectAll()
    .orderBy("server.id");
  if (serverId !== undefined) query = query.where("server.id", "=", serverId);
  if (installationId !== undefined)
    query = query.where("server.installationId", "=", installationId);
  return query.execute();
}

async function records(
  database: Kysely<DatabaseSchema>,
  rows: readonly ServerRow[],
): Promise<readonly LocalMcpServerRecord[]> {
  const servers = rows.map((row) => ({ row, launch: LocalMcpLaunchSchema.parse(row.launch) }));
  const runnerIds = [...new Set(servers.map(({ row }) => row.runnerId))];
  const computers = new Map(
    runnerIds.length === 0
      ? []
      : (
          await database
            .selectFrom("runners")
            .innerJoin("deviceDrivers", "deviceDrivers.runnerId", "runners.id")
            .innerJoin("devices", "devices.id", "deviceDrivers.deviceId")
            .select(["runners.id", "devices.id as deviceId", "devices.name"])
            .where("runners.id", "in", runnerIds)
            .where("runners.revokedAt", "is", null)
            .where("deviceDrivers.role", "=", "self")
            .where("deviceDrivers.detachedAt", "is", null)
            .where("devices.removedAt", "is", null)
            .execute()
        ).map((row) => [row.id, row] as const),
  );
  return servers.map(({ row, launch }) => {
    const running = row.desiredState === "running";
    return {
      approvedLaunchDigest: row.approvedLaunchDigest,
      id: row.id,
      installationId: row.installationId,
      installationTitle: row.installationTitle,
      launch,
      launchDigest: localMcpLaunchDigest(launch),
      runtimeRequested: running,
      runtimeStartKey: running ? row.runtimeStartKey : null,
      runtimeOwnerAttemptId: running ? row.runtimeOwnerAttemptId : null,
      toolGeneration: row.toolGeneration,
      running,
      name: row.name,
      pluginName: row.pluginName,
      runnerId: row.runnerId,
      deviceId: row.runnerId ? (computers.get(row.runnerId)?.deviceId ?? null) : null,
      runnerName: row.runnerId ? (computers.get(row.runnerId)?.name ?? null) : null,
      status: row.status,
      statusDetail: row.statusDetail,
      declined: row.status === "disabled" && row.statusDetail === declinedSentence,
    };
  });
}

async function lockComputer(
  transaction: Transaction<DatabaseSchema>,
  runnerId: RunnerId,
): Promise<void> {
  await transaction
    .selectFrom("runners")
    .select("id")
    .where("id", "=", runnerId)
    .forNoKeyUpdate()
    .executeTakeFirst();
}

async function lockServer(transaction: Transaction<DatabaseSchema>, serverId: IntegrationServerId) {
  const placement = await transaction
    .selectFrom("pluginServers as placement")
    .innerJoin("pluginRegistryVersions as version", (join) =>
      join
        .onRef("version.pluginId", "=", "placement.pluginId")
        .onRef("version.version", "=", "placement.version"),
    )
    .select("placement.pluginId")
    .where(sql<boolean>`version.server->>'backendServerId' = ${serverId}`)
    .forNoKeyUpdate("placement")
    .executeTakeFirst();
  return placement?.pluginId;
}

async function lockedRunning(
  transaction: Transaction<DatabaseSchema>,
  serverId: IntegrationServerId,
  launchDigest: string,
) {
  const pluginId = await lockServer(transaction, serverId);
  if (!pluginId) return null;
  const server = await transaction
    .selectFrom(placedRunnerPlugins(transaction).as("server"))
    .selectAll()
    .where("server.pluginId", "=", pluginId)
    .where("server.desiredState", "=", "running")
    .where("server.status", "!=", "disabled")
    .executeTakeFirst();
  return server && localMcpLaunchDigest(LocalMcpLaunchSchema.parse(server.launch)) === launchDigest
    ? server
    : null;
}

export async function replaceRunnerSecrets(
  transaction: Transaction<DatabaseSchema>,
  pluginId: string,
  sealedRecordId: IntegrationServerId,
  computerId: RunnerId,
  update: LocalMcpSecretsUpdate,
  now: Date,
): Promise<void> {
  const current = await transaction
    .selectFrom("pluginServerSecrets")
    .select(["encryptedPayload", "sealedRecordId"])
    .where("pluginId", "=", pluginId)
    .where("computerId", "=", computerId)
    .executeTakeFirst();
  const next = await update(
    current?.sealedRecordId === sealedRecordId ? current.encryptedPayload : null,
  );
  if (next === null) {
    if (current)
      await transaction
        .deleteFrom("pluginServerSecrets")
        .where("pluginId", "=", pluginId)
        .where("computerId", "=", computerId)
        .execute();
    return;
  }
  await transaction
    .insertInto("pluginServerSecrets")
    .values({ pluginId, computerId, sealedRecordId, encryptedPayload: next, updatedAt: now })
    .onConflict((conflict) =>
      conflict.columns(["pluginId", "computerId"]).doUpdateSet({
        sealedRecordId,
        encryptedPayload: next,
        updatedAt: now,
      }),
    )
    .execute();
}

/** What was entered for another computer is not kept for this one. */
export async function replaceSecrets(
  transaction: Transaction<DatabaseSchema>,
  serverId: IntegrationServerId,
  runnerId: RunnerId,
  update: LocalMcpSecretsUpdate,
  now: Date,
): Promise<void> {
  const current = await transaction
    .selectFrom("integrationServerSecrets")
    .select(["encryptedPayload", "runnerId"])
    .where("serverId", "=", serverId)
    .executeTakeFirst();
  const next = await update(current?.runnerId === runnerId ? current.encryptedPayload : null);
  if (next === null) {
    if (current) {
      await transaction
        .deleteFrom("integrationServerSecrets")
        .where("serverId", "=", serverId)
        .execute();
    }
    return;
  }
  await transaction
    .insertInto("integrationServerSecrets")
    .values({ encryptedPayload: next, runnerId, serverId, updatedAt: now })
    .onConflict((conflict) =>
      conflict.column("serverId").doUpdateSet({ encryptedPayload: next, runnerId, updatedAt: now }),
    )
    .execute();
}
