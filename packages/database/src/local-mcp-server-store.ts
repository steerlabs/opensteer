import { requireSelfDeviceId } from "./device-inventory-store.js";
import { commitPersonalMutation } from "./personal-mutation.js";
import { requestSettlementActor } from "./request-settlement.js";

import {
  OpensteerError,
  RunnerIdSchema,
  type DeviceId,
  type RunnerId,
  type UserId,
} from "@opensteer/core";
import {
  IntegrationServerTransportSchema,
  type IntegrationToolMaterial,
} from "@opensteer/integration-core/models";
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
import type { Kysely, Transaction } from "kysely";
import {
  computerAppSetupRequestFromRow,
  insertComputerAppSetupRequestInTransaction,
} from "./computer-app-setup.js";
import { replaceServerToolsInTransaction } from "./integration-platform-stores.js";
import { machineOwnershipIn } from "./machine-ownership.js";
import type { DatabaseSchema } from "./schema.js";
import { jsonValue } from "./store-primitives.js";
import {
  confirmPluginServerStop,
  pluginServerAttempt,
  type PluginServerFence,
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

const waitingSentence = "Waiting for approval on the computer that runs it.";
const startingSentence = "Starting on the computer that runs it.";
const declinedSentence =
  "The computer's owner declined running it there. Register it again with local_server_add to ask again.";
const noOwnerSentence =
  "Nobody can approve it on that computer: it has no owner to ask. Register it again with local_server_add, choosing a Mac of yours.";
const removedSentence =
  "The computer that ran it was removed. Register it again with local_server_add, choosing another computer.";

/**
 * The MCP servers a computer runs for its Deployment, and the approval each
 * waits on.
 *
 * A server runs only once its computer's owner approved its exact launch on
 * that computer: the owner answers the same exact setup requests every
 * other approval on a Mac does, as `kind: "server"`, and pins the launch by
 * digest. The Host rechecks the current server, target Runner and approved
 * digest inside admission before relaying a launch to the Runner.
 */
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

  async requestState(
    owner: UserId,
    serverId: IntegrationServerId,
    running: boolean,
    command?: {
      readonly attemptId: () => string | null;
      readonly readmit: (tx: Transaction<DatabaseSchema>) => Promise<void>;
      readonly record: (tx: Transaction<DatabaseSchema>, generation: number) => Promise<void>;
    },
  ) {
    const named = await this.get(serverId);
    if (!named?.runnerId)
      throw new OpensteerError({ code: "not_found", message: "That item is unavailable." });
    const runnerId = named.runnerId;
    await commitPersonalMutation(this.#database, async (tx) => {
      await command?.readmit(tx);
      await lockComputer(tx, runnerId);
      await lockServer(tx, serverId);
      const current = (await records(tx, await serverRows(tx, serverId)))[0];
      if (
        current?.runnerId !== runnerId ||
        (await machineOwnershipIn(tx, runnerId))?.effectiveOwner !== owner
      )
        throw new OpensteerError({ code: "not_found", message: "That item is unavailable." });
      await tx
        .updateTable("integrationServers")
        .set((eb) => ({
          runtimeRequested: running,
          runtimeFailed: false,
          runtimeStartKey: null,
          runtimeOwnerAttemptId: command?.attemptId() ?? null,
          status: "needs-attention",
          statusDetail: running ? "Waiting to start on the computer that runs it." : "Stopped.",
          toolGeneration: eb("toolGeneration", "+", 1),
        }))
        .where("id", "=", serverId)
        .execute();
      await command?.record(tx, current.toolGeneration + 1);
    });
  }

  async fenceConnectionServer(serverId: IntegrationServerId, attemptId: string, unknown: boolean) {
    return commitPersonalMutation(this.#database, async (tx) => {
      const current = await tx
        .selectFrom("integrationServers")
        .select("runtimeOwnerAttemptId")
        .where("id", "=", serverId)
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (current?.runtimeOwnerAttemptId !== attemptId) return false;
      await tx
        .updateTable("integrationServers")
        .set((eb) => ({
          runtimeRequested: false,
          runtimeFailed: false,
          runtimeStartKey: null,
          runtimeOwnerAttemptId: null,
          status: "needs-attention",
          statusDetail: unknown ? "The previous server start is unconfirmed." : "Stopped.",
          toolGeneration: eb("toolGeneration", "+", 1),
        }))
        .where("id", "=", serverId)
        .execute();
      return true;
    });
  }

  async abandonServerStreams(current?: PluginServerFence, detached = false) {
    let query = this.#database
      .selectFrom("pluginServerAttempts")
      .select(["id", "resourceId"])
      .where("backend", "=", "mcp")
      .where("terminalEvidenceAt", "is", null);
    if (current)
      query = query
        .where("runnerId", "=", current.runnerId)
        .where("runnerConnectionId", detached ? "=" : "<>", current.runnerConnectionId);
    for (const attempt of await query.orderBy("id").execute()) {
      await this.fenceConnectionServer(attempt.resourceId as IntegrationServerId, attempt.id, true);
      const now = new Date();
      await this.#database
        .updateTable("pluginServerAttempts")
        .set({ terminalEvidenceAt: now, contactLostAt: now })
        .where("id", "=", attempt.id)
        .where("terminalEvidenceAt", "is", null)
        .execute();
    }
  }

  async connectionServerOwner(attemptId: string) {
    return pluginServerAttempt(this.#database, attemptId);
  }

  async confirmConnectionServerStop(attemptId: string) {
    const attempt = await this.connectionServerOwner(attemptId);
    if (attempt) await confirmPluginServerStop(this.#database, attempt, true);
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
        .selectFrom("integrationServers as server")
        .innerJoin("pluginRegistryIds as mapping", (join) =>
          join.on("mapping.kind", "=", "local-server").onRef("mapping.legacyId", "=", "server.id"),
        )
        .innerJoin("pluginServers as placement", "placement.pluginId", "mapping.pluginId")
        .select("server.id")
        .where("server.id", "=", serverId)
        .where("server.runtimeOwnerAttemptId", "=", attemptId)
        .where("placement.desiredState", "=", "running")
        .whereRef("placement.generation", "=", "server.toolGeneration")
        .forShare("server")
        .executeTakeFirst();
      if (!server) throw changedServer();
    });
  }

  async place(
    owner: UserId,
    serverId: IntegrationServerId,
    version: number,
    runnerId: RunnerId,
    readmit?: (tx: Transaction<DatabaseSchema>) => Promise<void>,
    activate?: number,
  ) {
    const named = await this.get(serverId);
    if (!named?.runnerId)
      throw new OpensteerError({ code: "not_found", message: "That item is unavailable." });
    const computers = [...new Set([named.runnerId, runnerId])].sort();
    await commitPersonalMutation(this.#database, async (tx) => {
      await readmit?.(tx);
      for (const computer of computers) await lockComputer(tx, computer);
      await lockServer(tx, serverId);
      const current = (await records(tx, await serverRows(tx, serverId)))[0];
      const placement = await tx
        .selectFrom("pluginRegistryIds as mapping")
        .innerJoin("pluginServers as placement", "placement.pluginId", "mapping.pluginId")
        .innerJoin("pluginRegistryPlugins as plugin", "plugin.id", "placement.pluginId")
        .select("placement.version")
        .where("mapping.kind", "=", "local-server")
        .where("mapping.legacyId", "=", serverId)
        .where("plugin.ownerId", "=", owner)
        .executeTakeFirst();
      if (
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
      const retained = await this.retainedVersion(owner, serverId, activate ?? version, tx);
      if (activate !== undefined && retained.runnerId !== runnerId) throw changedServer();
      const running = !readmit && activate === undefined;
      await tx
        .updateTable("integrationServers")
        .set((eb) => ({
          transport: jsonValue({ type: "runner", runnerId, launch: retained.launch }),
          runtimeVersion: retained.version,
          status: "needs-attention",
          statusDetail: running ? "Waiting to start on the computer that runs it." : "Stopped.",
          runtimeRequested: running,
          runtimeFailed: false,
          toolGeneration: eb("toolGeneration", "+", 1),
        }))
        .where("id", "=", serverId)
        .execute();
    });
  }

  async retainedVersion(
    owner: UserId,
    serverId: IntegrationServerId,
    version: number,
    db = this.#database,
  ) {
    const retained = await db
      .selectFrom("pluginRegistryIds as mapping")
      .innerJoin("pluginRegistryPlugins as plugin", "plugin.id", "mapping.pluginId")
      .innerJoin("pluginRegistryVersions as version", "version.pluginId", "plugin.id")
      .selectAll("version")
      .where("mapping.kind", "=", "local-server")
      .where("mapping.legacyId", "=", serverId)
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
    if (!named?.runnerId)
      throw new OpensteerError({ code: "not_found", message: "That item is unavailable." });
    const runnerId = named.runnerId;
    await commitPersonalMutation(this.#database, async (tx) => {
      await lockComputer(tx, runnerId);
      await lockServer(tx, serverId);
      const current = (await records(tx, await serverRows(tx, serverId)))[0];
      if (
        current?.runnerId !== runnerId ||
        (await machineOwnershipIn(tx, runnerId))?.effectiveOwner !== owner
      )
        throw new OpensteerError({ code: "not_found", message: "That item is unavailable." });
      if (current.runtimeRequested)
        throw new OpensteerError({
          code: "conflict",
          message: "The server was started while removal was pending.",
        });
      await tx.deleteFrom("integrationServers").where("id", "=", serverId).execute();
    });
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
        .updateTable("integrationServers")
        .set({ runtimeStartKey: key })
        .where("id", "=", server.id)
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
        .selectFrom("integrationServers")
        .select("id")
        .where("runtimeStartKey", "is not", null)
        .$if(runnerId !== undefined, (qb) =>
          qb.where((eb) => eb.ref("transport", "->>").key("runnerId"), "=", runnerId!),
        )
        .orderBy("id")
        // FOR NO KEY UPDATE: settle abandoned starts in server ID order.
        .forNoKeyUpdate()
        .execute();
      if (!pending.length) return;
      await tx
        .updateTable("integrationServers")
        .set({
          runtimeStartKey: null,
          runtimeRequested: false,
          runtimeFailed: false,
          status: "needs-attention",
          statusDetail: "The previous server start is unconfirmed.",
        })
        .where(
          "id",
          "in",
          pending.map(({ id }) => id),
        )
        .execute();
    });
  }

  /**
   * Asks each computer about every server pinned to it that it has not
   * approved as it now launches, unless its owner declined it: one waiting
   * approval per server, replaced when what it would show changed. Answers
   * with the computers whose approvals changed, which are sent them again.
   */
  async requestApprovals(now = new Date()): Promise<readonly RunnerId[]> {
    const changed = new Set<RunnerId>();
    for (const server of await this.list()) {
      if (server.runnerId === null || server.status === "disabled") continue;
      if (server.approvedLaunchDigest === server.launchDigest) continue;
      const runnerId = server.runnerId;
      const asked = await commitPersonalMutation(this.#database, async (transaction) => {
        // The computer, then the server, then the request: the order every
        // server approval takes them in, and the one computer apps use.
        await lockComputer(transaction, runnerId);
        await lockServer(transaction, server.id);
        const locked = (await records(transaction, await serverRows(transaction, server.id)))[0];
        if (
          !locked ||
          locked.runnerId !== runnerId ||
          locked.status === "disabled" ||
          locked.approvedLaunchDigest === locked.launchDigest
        ) {
          return false;
        }
        const ownership = await machineOwnershipIn(transaction, runnerId);
        const owner = ownership?.effectiveOwner ?? null;
        const setup = await transaction
          .selectFrom("integrationInstallations")
          .innerJoin("plugins", "plugins.id", "integrationInstallations.pluginId")
          .innerJoin("threads", "threads.id", "plugins.setupThreadId")
          .where("threads.createdBy", "=", owner)
          .select(["threads.id as threadId", "threads.title as threadTitle"])
          .where("integrationInstallations.id", "=", locked.installationId)
          .executeTakeFirst();
        const waiting = await transaction
          .selectFrom("computerAppSetupRequests")
          .selectAll()
          .where("kind", "=", "server")
          .where("runnerId", "=", await requireSelfDeviceId(transaction, runnerId))
          .where("definitionId", "=", locked.id)
          // FOR UPDATE: Delete an expired or superseded server setup request.
          .forUpdate()
          .executeTakeFirst();
        if (
          waiting &&
          waiting.definitionDigest === locked.launchDigest &&
          waiting.ownerUserId === owner &&
          // A task's generated title replaces its first line soon after it starts; a
          // retitle must not replace an approval someone may be reviewing.
          waiting.threadId === (setup?.threadId ?? null) &&
          waiting.expiresAt > now
        ) {
          return false;
        }
        if (waiting) {
          await transaction
            .deleteFrom("computerAppSetupRequests")
            .where("id", "=", waiting.id)
            .execute();
        }
        if (owner === null) {
          await setStatus(
            transaction,
            locked.id,
            "needs-attention",
            locked.runnerName === null ? removedSentence : noOwnerSentence,
            now,
          );
          return waiting !== undefined;
        }
        await insertComputerAppSetupRequestInTransaction(transaction, {
          access: "read-write",
          app: null,
          definitionDigest: locked.launchDigest,
          definitionId: locked.id,
          kind: "server",
          ...setup,
          now,
          ownerUserId: owner,
          deviceId: await requireSelfDeviceId(transaction, runnerId),
          server: {
            installationTitle: locked.installationTitle,
            launch: locked.launch,
            name: locked.name,
            serverId: locked.id,
          },
        });
        await setStatus(transaction, locked.id, "needs-attention", waitingSentence, now);
        return true;
      });
      if (asked) changed.add(runnerId);
    }
    return [...changed];
  }

  /**
   * The computer's owner allowed one server there. The answer counts only
   * for the current authenticated owner, over this exact request, and while the server still launches
   * as the request showed. Answers with what now may run.
   */
  async approve(input: {
    readonly actorUserId: UserId;
    readonly settlementSessionId?: string | undefined;
    readonly now?: Date;
    readonly runnerId: RunnerId;
    /** The secrets its launch declares, as the owner answered them. */
    readonly secrets: LocalMcpSecretsUpdate;
    readonly setupRequestId: string;
  }): Promise<{ readonly launchDigest: string; readonly serverId: IntegrationServerId }> {
    const now = input.now ?? new Date();
    return commitPersonalMutation(this.#database, async (transaction) => {
      const { request, server } = await answeredRequest(transaction, { ...input, now });
      await transaction
        .deleteFrom("computerAppSetupRequests")
        .where("id", "=", request.id)
        .execute();
      await transaction
        .updateTable("integrationServers")
        .set({
          approvedLaunchDigest: server.launchDigest,
          status: "needs-attention",
          statusDetail: startingSentence,
          updatedAt: now,
        })
        .where("id", "=", server.id)
        .execute();
      await replaceSecrets(transaction, server.id, input.runnerId, input.secrets, now);
      await requestSettlementActor(transaction, input.actorUserId, input.settlementSessionId);
      return { launchDigest: server.launchDigest, serverId: server.id };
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
      await lockServer(transaction, input.serverId);
      const server = (await records(transaction, await serverRows(transaction, input.serverId)))[0];
      if (!server || server.runnerId !== runnerId || server.status === "disabled") {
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
      await replaceSecrets(transaction, server.id, runnerId, input.secrets, now);
      // Corrected input can start the person's failed launch. An explicit stop or a lost
      // launch clears this eligibility, and a connected agent must ask for its own start.
      await transaction
        .updateTable("integrationServers")
        .set((eb) => ({
          runtimeRequested: true,
          runtimeFailed: false,
          toolGeneration: eb("toolGeneration", "+", 1),
        }))
        .where("id", "=", server.id)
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
      .selectFrom("integrationServerSecrets")
      .select("encryptedPayload")
      .where("serverId", "=", serverId)
      .where("runnerId", "=", runnerId)
      .executeTakeFirst();
    return row?.encryptedPayload ?? null;
  }

  /** The computer's owner declined one server there; it is not asked about again. */
  async decline(input: {
    readonly actorUserId: UserId;
    readonly settlementSessionId?: string | undefined;
    readonly now?: Date;
    readonly runnerId: RunnerId;
    readonly setupRequestId: string;
  }): Promise<void> {
    const now = input.now ?? new Date();
    await commitPersonalMutation(this.#database, async (transaction) => {
      const { request, server } = await answeredRequest(transaction, { ...input, now });
      await transaction
        .deleteFrom("computerAppSetupRequests")
        .where("id", "=", request.id)
        .execute();
      await setStatus(transaction, server.id, "disabled", declinedSentence, now);
      await requestSettlementActor(transaction, input.actorUserId, input.settlementSessionId);
    });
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
      await replaceServerToolsInTransaction(transaction, {
        now,
        serverId: input.serverId,
        catalog: { definitions: {}, tools: input.tools },
      });
      await transaction
        .updateTable("integrationServers")
        .set({
          status: "active",
          statusDetail: null,
          toolGeneration: server.toolGeneration + 1,
          updatedAt: now,
          runtimeStartKey: null,
        })
        .where("id", "=", input.serverId)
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
        .updateTable("integrationServers")
        .set({
          status: "needs-attention",
          statusDetail: input.detail.slice(0, 1_000),
          updatedAt: input.now ?? new Date(),
          runtimeStartKey: null,
          runtimeFailed: input.failedLaunch === true,
          ...(input.unknown || input.failedAttemptId || input.stop
            ? { runtimeRequested: false }
            : {}),
        })
        .where("id", "=", input.serverId)
        .execute();
      if (input.failedAttemptId) {
        const attempt = await pluginServerAttempt(transaction, input.failedAttemptId);
        if (attempt) await confirmPluginServerStop(transaction, attempt, true);
      }
    });
  }
}

type ServerRow = Awaited<ReturnType<typeof serverRows>>[number];

async function serverRows(
  database: Kysely<DatabaseSchema> | Transaction<DatabaseSchema>,
  serverId?: IntegrationServerId,
  installationId?: IntegrationInstallationId,
) {
  let query = database
    .selectFrom("integrationServers")
    .innerJoin(
      "integrationInstallations",
      "integrationInstallations.id",
      "integrationServers.installationId",
    )
    .leftJoin("plugins", "plugins.id", "integrationInstallations.pluginId")
    .leftJoin("pluginRegistryIds as mapping", (join) =>
      join
        .on("mapping.kind", "=", "local-server")
        .onRef("mapping.legacyId", "=", "integrationServers.id"),
    )
    .leftJoin("pluginServers as placement", "placement.pluginId", "mapping.pluginId")
    .select([
      "integrationInstallations.title as installationTitle",
      "plugins.name as pluginName",
      "integrationServers.approvedLaunchDigest",
      "integrationServers.id",
      "integrationServers.installationId",
      "integrationServers.name",
      "integrationServers.status",
      "integrationServers.statusDetail",
      "integrationServers.toolGeneration",
      "integrationServers.runtimeStartKey",
      "integrationServers.runtimeOwnerAttemptId",
      "integrationServers.transport",
      "placement.desiredState",
      "placement.computerId as placementRunnerId",
      "placement.generation as placementGeneration",
    ])
    .where(({ ref }) => ref("integrationServers.transport", "->>").key("type"), "=", "runner")
    .orderBy("integrationServers.id", "asc");
  if (serverId !== undefined) query = query.where("integrationServers.id", "=", serverId);
  if (installationId !== undefined)
    query = query.where("integrationServers.installationId", "=", installationId);
  return query.execute();
}

async function records(
  database: Kysely<DatabaseSchema> | Transaction<DatabaseSchema>,
  rows: readonly ServerRow[],
): Promise<readonly LocalMcpServerRecord[]> {
  const servers = rows.flatMap((row) => {
    const transport = IntegrationServerTransportSchema.parse(row.transport);
    return transport.type === "runner" ? [{ row, transport }] : [];
  });
  const runnerIds = [
    ...new Set(
      servers.flatMap(({ transport }) => (transport.runnerId ? [transport.runnerId] : [])),
    ),
  ];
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
  return servers.map(({ row, transport }) => {
    const running =
      row.desiredState === "running" &&
      row.placementRunnerId === transport.runnerId &&
      Number(row.placementGeneration) === row.toolGeneration;
    return {
      approvedLaunchDigest: row.approvedLaunchDigest,
      id: row.id,
      installationId: row.installationId,
      installationTitle: row.installationTitle,
      launch: transport.launch,
      launchDigest: localMcpLaunchDigest(transport.launch),
      runtimeRequested: running,
      runtimeStartKey: row.runtimeStartKey,
      runtimeOwnerAttemptId: row.runtimeOwnerAttemptId,
      toolGeneration: row.toolGeneration,
      running,
      name: row.name,
      pluginName: row.pluginName,
      runnerId: transport.runnerId,
      deviceId: transport.runnerId ? (computers.get(transport.runnerId)?.deviceId ?? null) : null,
      runnerName: transport.runnerId ? (computers.get(transport.runnerId)?.name ?? null) : null,
      status: row.status,
      statusDetail: row.statusDetail,
      declined: row.status === "disabled" && row.statusDetail === declinedSentence,
    };
  });
}

/** The answered request, verified as that Mac's owner's, and the server it names. */
async function answeredRequest(
  transaction: Transaction<DatabaseSchema>,
  input: {
    readonly actorUserId: UserId;
    readonly settlementSessionId?: string | undefined;
    readonly now: Date;
    readonly runnerId: RunnerId;
    readonly setupRequestId: string;
  },
) {
  const named = await transaction
    .selectFrom("computerAppSetupRequests")
    .select("definitionId")
    .where("id", "=", input.setupRequestId)
    .where("kind", "=", "server")
    .where("withdrawnAt", "is", null)
    .executeTakeFirst();
  if (!named) {
    throw new OpensteerError({ code: "conflict", message: "This approval is no longer waiting." });
  }
  // The computer, then the server, then the request: the order every server
  // approval takes them in, and the one computer apps use.
  await lockComputer(transaction, input.runnerId);
  await lockServer(transaction, named.definitionId as IntegrationServerId);
  const row = await transaction
    .selectFrom("computerAppSetupRequests")
    .selectAll()
    .where("id", "=", input.setupRequestId)
    .where("runnerId", "=", await requireSelfDeviceId(transaction, input.runnerId))
    .where("kind", "=", "server")
    .where("withdrawnAt", "is", null)
    // FOR UPDATE: Approval and denial delete this server setup request.
    .forUpdate()
    .executeTakeFirst();
  if (!row || row.expiresAt <= input.now) {
    throw new OpensteerError({ code: "conflict", message: "This approval is no longer waiting." });
  }
  const ownership = await machineOwnershipIn(transaction, input.runnerId);
  if (ownership?.effectiveOwner !== input.actorUserId || row.ownerUserId !== input.actorUserId) {
    throw new OpensteerError({
      code: "forbidden",
      message: "Only this computer’s owner can approve its servers.",
    });
  }
  const request = computerAppSetupRequestFromRow(row);
  const server = (
    await records(
      transaction,
      await serverRows(transaction, request.definitionId as IntegrationServerId),
    )
  ).at(0);
  if (
    !server ||
    server.runnerId !== input.runnerId ||
    server.launchDigest !== request.definitionDigest
  ) {
    throw new OpensteerError({
      code: "conflict",
      message: "This server changed since the computer was asked about it; it will be asked again.",
    });
  }
  return { request, server };
}

/**
 * The computer's own row only. A server approval settles no task's Request,
 * so it takes none of the Runs a computer app approval does.
 */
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

async function lockServer(
  transaction: Transaction<DatabaseSchema>,
  serverId: IntegrationServerId,
): Promise<void> {
  await transaction
    .selectFrom("integrationServers")
    .select("id")
    .where("id", "=", serverId)
    .forNoKeyUpdate()
    .executeTakeFirst();
}

/**
 * The server, locked, while it is still enabled, launched as `launchDigest`
 * says and approved so; null once a reinstall, a decline or a new approval
 * moved on from what its computer ran.
 */
async function lockedRunning(
  transaction: Transaction<DatabaseSchema>,
  serverId: IntegrationServerId,
  launchDigest: string,
) {
  const server = await transaction
    .selectFrom("integrationServers as server")
    .innerJoin("pluginRegistryIds as mapping", (join) =>
      join.on("mapping.kind", "=", "local-server").onRef("mapping.legacyId", "=", "server.id"),
    )
    .innerJoin("pluginServers as placement", "placement.pluginId", "mapping.pluginId")
    .select([
      "server.status",
      "server.toolGeneration",
      "server.transport",
      "server.runtimeStartKey",
      "server.runtimeOwnerAttemptId",
    ])
    .where("server.id", "=", serverId)
    .where("placement.desiredState", "=", "running")
    .whereRef("placement.generation", "=", "server.toolGeneration")
    .forNoKeyUpdate("server")
    .executeTakeFirst();
  if (!server || server.status === "disabled") {
    return null;
  }
  const transport = IntegrationServerTransportSchema.parse(server.transport);
  return transport.type === "runner" && localMcpLaunchDigest(transport.launch) === launchDigest
    ? server
    : null;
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

async function setStatus(
  transaction: Transaction<DatabaseSchema>,
  serverId: IntegrationServerId,
  status: "disabled" | "needs-attention",
  detail: string,
  now: Date,
): Promise<void> {
  await transaction
    .updateTable("integrationServers")
    .set({ status, statusDetail: detail, updatedAt: now })
    .where("id", "=", serverId)
    .execute();
}
