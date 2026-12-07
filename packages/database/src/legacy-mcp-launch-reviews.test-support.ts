import { historicalPluginSchema } from "./migration-replay.test-support.js";
import { OpensteerError, type RunnerId, type UserId } from "@opensteer/core";
import type { IntegrationServerId } from "@opensteer/integration-core/ids";
import { IntegrationServerTransportSchema } from "@opensteer/integration-core/models";
import { localMcpLaunchDigest } from "@opensteer/integration-core/digest";
import { sql, type Kysely, type Transaction } from "kysely";
import { requireSelfDeviceId } from "./device-inventory-store.js";
import { commitPersonalMutation } from "./personal-mutation.js";
import { requestSettlementActor } from "./request-settlement.js";
import {
  computerAppSetupRequestFromRow,
  insertComputerAppSetupRequestInTransaction,
} from "./computer-app-setup.js";
import { machineOwnershipIn } from "./machine-ownership.js";
import type { LocalMcpSecretsUpdate } from "./local-mcp-server-store.js";
import type { DatabaseSchema } from "./schema.js";
import type { InstallIntegrationInput } from "./integration-platform-stores.js";
import { jsonValue } from "./store-primitives.js";

const waitingSentence = "Waiting for approval on the computer that runs it.";
const startingSentence = "Starting on the computer that runs it.";
const declinedSentence =
  "The computer's owner declined running it there. Register it again with local_server_add to ask again.";
const noOwnerSentence =
  "Nobody can approve it on that computer: it has no owner to ask. Register it again with local_server_add, choosing a Mac of yours.";
const removedSentence =
  "The computer that ran it was removed. Register it again with local_server_add, choosing another computer.";

/** Test writer for server launch reviews from before the plugin cutover. */
export class LegacyMcpLaunchReviews {
  readonly #database: Kysely<DatabaseSchema>;
  constructor(database: Kysely<DatabaseSchema>) {
    this.#database = database;
  }

  async get(id: IntegrationServerId) {
    return (await legacyServers(this.#database, id))[0] ?? null;
  }

  async approvals(owner: UserId) {
    const rows = await this.#database
      .selectFrom("computerAppSetupRequests")
      .selectAll()
      .where("ownerUserId", "=", owner)
      .where("kind", "=", "server")
      .orderBy("createdAt")
      .execute();
    return rows.map(computerAppSetupRequestFromRow);
  }

  async secrets(id: IntegrationServerId, runner: RunnerId) {
    const row = await historicalPluginSchema(this.#database)
      .selectFrom("integrationServerSecrets")
      .select("encryptedPayload")
      .where("serverId", "=", id)
      .where("runnerId", "=", runner)
      .executeTakeFirst();
    return row?.encryptedPayload ?? null;
  }

  async install(input: InstallIntegrationInput) {
    return commitPersonalMutation(this.#database, async (tx) => {
      const installation = input.installation;
      await tx
        .insertInto("integrationInstallations")
        .values({
          id: installation.id,
          name: installation.name,
          title: installation.title,
          description: installation.description,
          sourceKind: installation.sourceKind,
          status: installation.status,
          trust: installation.trust,
          version: installation.version,
          manifest: jsonValue(installation.manifest),
          provenance: jsonValue(installation.provenance),
          createdBy: input.actorUserId,
          revision: 1,
        })
        .onConflict((conflict) => conflict.column("id").doNothing())
        .execute();
      for (const server of input.servers) {
        const previous = (await legacyServers(tx, server.id))[0];
        const values = {
          transport: jsonValue(server.transport),
          name: server.name,
          status: server.status,
          statusDetail: server.statusDetail,
          connectionRequirement: jsonValue(server.connectionRequirement),
          toolGeneration: (previous?.toolGeneration ?? 0) + 1,
          approvedLaunchDigest:
            previous &&
            previous.status !== "disabled" &&
            server.transport.type === "runner" &&
            previous.runnerId === server.transport.runnerId
              ? previous.approvedLaunchDigest
              : null,
        };
        await historicalPluginSchema(tx)
          .insertInto("integrationServers")
          .values({ ...values, id: server.id, installationId: installation.id })
          .onConflict((conflict) => conflict.column("id").doUpdateSet(values))
          .execute();
      }
    });
  }

  async setSecrets(input: {
    readonly actorUserId: UserId;
    readonly serverId: IntegrationServerId;
    readonly launchDigest: string;
    readonly secrets: LocalMcpSecretsUpdate;
  }) {
    const named = await this.get(input.serverId);
    if (!named?.runnerId)
      throw new OpensteerError({ code: "not_found", message: "Server not found." });
    const runnerId = named.runnerId;
    return commitPersonalMutation(this.#database, async (tx) => {
      await lockComputer(tx, runnerId);
      await lockServer(tx, input.serverId);
      const current = (await legacyServers(tx, input.serverId))[0];
      if (!current || current.runnerId !== runnerId || current.status === "disabled")
        throw new OpensteerError({ code: "not_found", message: "Server not found." });
      if ((await machineOwnershipIn(tx, runnerId))?.effectiveOwner !== input.actorUserId)
        throw new OpensteerError({
          code: "forbidden",
          message: "Only its computer owner can change secrets.",
        });
      if (current.launchDigest !== input.launchDigest)
        throw new OpensteerError({ code: "conflict", message: "The launch changed." });
      await replaceLegacySecrets(tx, input.serverId, runnerId, input.secrets, new Date());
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
    for (const server of await legacyServers(this.#database)) {
      if (server.runnerId === null || server.status === "disabled") continue;
      if (server.approvedLaunchDigest === server.launchDigest) continue;
      const runnerId = server.runnerId;
      const asked = await commitPersonalMutation(this.#database, async (transaction) => {
        // The computer, then the server, then the request: the order every
        // server approval takes them in, and the one computer apps use.
        await lockComputer(transaction, runnerId);
        await lockServer(transaction, server.id);
        const [locked] = await legacyServers(transaction, server.id);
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
        const setup = await historicalPluginSchema(transaction)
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
      await historicalPluginSchema(transaction)
        .updateTable("integrationServers")
        .set({
          approvedLaunchDigest: server.launchDigest,
          status: "needs-attention",
          statusDetail: startingSentence,
          updatedAt: now,
        })
        .where("id", "=", server.id)
        .execute();
      await replaceLegacySecrets(transaction, server.id, input.runnerId, input.secrets, now);
      await requestSettlementActor(transaction, input.actorUserId, input.settlementSessionId);
      return { launchDigest: server.launchDigest, serverId: server.id };
    });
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
  const [server] = await legacyServers(transaction, request.definitionId as IntegrationServerId);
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

async function legacyServers(database: Kysely<DatabaseSchema>, id?: IntegrationServerId) {
  const rows = await historicalPluginSchema(database)
    .selectFrom("integrationServers as server")
    .innerJoin(
      "integrationInstallations as installation",
      "installation.id",
      "server.installationId",
    )
    .leftJoin("runners as runner", (join) =>
      join.on(sql<boolean>`runner.id = server.transport->>'runnerId'`),
    )
    .selectAll("server")
    .select(["installation.title as installationTitle", "runner.name as runnerName"])
    .where(sql<boolean>`server.transport->>'type' = 'runner'`)
    .$if(id !== undefined, (query) => query.where("server.id", "=", id!))
    .execute();
  return rows.flatMap(({ transport, ...row }) => {
    const value = IntegrationServerTransportSchema.parse(transport);
    return value.type === "runner"
      ? [
          {
            ...row,
            runnerId: value.runnerId,
            launch: value.launch,
            launchDigest: localMcpLaunchDigest(value.launch),
          },
        ]
      : [];
  });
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
  await historicalPluginSchema(transaction)
    .selectFrom("integrationServers")
    .select("id")
    .where("id", "=", serverId)
    .forNoKeyUpdate()
    .executeTakeFirst();
}

async function setStatus(
  transaction: Transaction<DatabaseSchema>,
  serverId: IntegrationServerId,
  status: "disabled" | "needs-attention",
  detail: string,
  now: Date,
): Promise<void> {
  await historicalPluginSchema(transaction)
    .updateTable("integrationServers")
    .set({ status, statusDetail: detail, updatedAt: now })
    .where("id", "=", serverId)
    .execute();
}

/** What was entered for another computer is not kept for this one. */
async function replaceLegacySecrets(
  transaction: Transaction<DatabaseSchema>,
  serverId: IntegrationServerId,
  runnerId: RunnerId,
  update: LocalMcpSecretsUpdate,
  now: Date,
): Promise<void> {
  const current = await historicalPluginSchema(transaction)
    .selectFrom("integrationServerSecrets")
    .select(["encryptedPayload", "runnerId"])
    .where("serverId", "=", serverId)
    .executeTakeFirst();
  const next = await update(current?.runnerId === runnerId ? current.encryptedPayload : null);
  if (next === null) {
    if (current) {
      await historicalPluginSchema(transaction)
        .deleteFrom("integrationServerSecrets")
        .where("serverId", "=", serverId)
        .execute();
    }
    return;
  }
  await historicalPluginSchema(transaction)
    .insertInto("integrationServerSecrets")
    .values({ encryptedPayload: next, runnerId, serverId, updatedAt: now })
    .onConflict((conflict) =>
      conflict.column("serverId").doUpdateSet({ encryptedPayload: next, runnerId, updatedAt: now }),
    )
    .execute();
}
