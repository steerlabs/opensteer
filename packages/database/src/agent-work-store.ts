import {
  requestFormAnswersProblem,
  AgentConnectionIdSchema,
  AgentOperationTargetSchema,
  agentWorkIdleMs,
  OpensteerError,
  createId,
  formatRequestOperationDetail,
  threadAccessModeAtMost,
  type AgentConnectionId,
  type AgentOperationDecision,
  type AgentOperationEnding,
  type AgentOperationId,
  type AgentOperationOutcome,
  type AgentOperationState,
  type AgentOperationTarget,
  type AgentGrantTarget,
  type AgentOperationView,
  type RequestId,
  type RequestPresentation,
  type RequestResponse,
  type ThreadAccessMode,
  type UserId,
  consentAllowsDirectWork,
  signInCopyConsentVersion,
} from "@opensteer/core";
import { randomUUID } from "node:crypto";
import { sql, type Kysely, type Selectable, type Transaction } from "kysely";
import { agentOperationView } from "./agent-operation-view.js";
export { signInChangeTool, signInCopyTool } from "./agent-operation-view.js";
import type { RequestStore } from "./request-store.js";
import { lockConnectionFamily, settleLineageRequests } from "./connection-disconnect.js";
import { connectionEnded } from "./connection-liveness.js";
import { cancelAgentInputs } from "./thread-inbox.js";
import { refreshAgentQueues } from "./thread-store.js";
import { connectionAutomationsChanged } from "./trigger-store.js";
import { commitPersonalMutation } from "./personal-mutation.js";
import { cancelPending } from "./request-cancellation.js";
import { requirePersonalOwner } from "./personal-settings-store.js";
import {
  assertRequestRevision,
  refreshRequestState,
  requestFromRow,
} from "./request-persistence.js";
import { readRequestSettlementProvenance, requestSettlementActor } from "./request-settlement.js";
import {
  assertHomeTakesChanges,
  assertRequestOriginMayContinue,
  lineageEndedMessage,
  meetsConnectionFloor,
  readLiveAgentConnectionRow,
  type ExecutionGrantTarget,
} from "./resource-access.js";
import type { AgentOperationTable, DatabaseSchema } from "./schema.js";
import { jsonValue } from "./store-primitives.js";

type Tx = Transaction<DatabaseSchema>;
export type AgentOperationRow = Selectable<AgentOperationTable>;

/**
 * The binding a connected agent's open work holds its live resources by (tabs, attachments, raw
 * browser connections, a script's state, computer work, plugin runs): one per generation, so a
 * late frame on closed work never lands in the next.
 */
export type AgentWorkBinding = `agent:${AgentConnectionId}:${number}`;

export function agentWorkBinding(
  connectionId: AgentConnectionId,
  generation: number,
): AgentWorkBinding {
  return `agent:${connectionId}:${generation}`;
}

/** The one test for a connected agent's work binding; no other code reads the prefix. */
export function isAgentWorkBinding(bindingId: string): bindingId is AgentWorkBinding {
  return parseAgentWorkBinding(bindingId) !== null;
}

/** The connection and generation an agent work binding names, or null for any other binding. */
export function parseAgentWorkBinding(
  bindingId: string,
): { readonly connectionId: AgentConnectionId; readonly generation: number } | null {
  const match = /^agent:(mcn_[^:]+):(0|[1-9]\d{0,9})$/u.exec(bindingId);
  const connectionId = AgentConnectionIdSchema.safeParse(match?.[1]);
  if (!match || !connectionId.success) return null;
  const generation = Number(match[2]);
  return Number.isSafeInteger(generation) && generation <= 2 ** 31 - 1
    ? { connectionId: connectionId.data, generation }
    : null;
}

export const directWorkUnavailableMessage =
  "This connected agent was approved before direct work. The person can reconnect it to allow it.";
const workClosedMessage = "This work ended. Send the call again.";

function refused(message: string, reason?: string): OpensteerError {
  return new OpensteerError({ code: "forbidden", message, ...(reason ? { reason } : {}) });
}

/**
 * The connection as a direct call needs it, held `FOR SHARE` against Disconnect, edits and the
 * person's Stop: refused while the person has it stopped.
 */
async function lockLiveConnection(
  tx: Tx,
  userId: UserId,
  agentConnectionId: string,
  grantTarget?: ExecutionGrantTarget,
) {
  const row = await readLiveAgentConnectionRow(tx, userId, agentConnectionId, true, {
    grantTarget,
    acting: true,
  });
  if (!row) throw refused(lineageEndedMessage);
  if (!consentAllowsDirectWork(row.consentVersion)) throw refused(directWorkUnavailableMessage);
  return row;
}

/**
 * Whether the connection's work at `generation` is still open, held `FOR SHARE` against its
 * close when it is.
 */
async function holdOpenWork(
  tx: Tx,
  connectionId: AgentConnectionId,
  generation: number,
): Promise<boolean> {
  const open = await tx
    .selectFrom("agentWork")
    .select("generation")
    .where("connectionId", "=", connectionId)
    .where("generation", "=", generation)
    .where("activeAt", "is not", null)
    .forShare()
    .executeTakeFirst();
  return open !== undefined;
}

/** The open work of a connection at `generation`, held against its close; refused once closed. */
async function lockOpenWork(tx: Tx, connectionId: AgentConnectionId, generation: number) {
  if (!(await holdOpenWork(tx, connectionId, generation)))
    throw refused(workClosedMessage, "agent-work-closed");
}

/** Reserve the exact device hold before its first frame, under the Disconnect and Stop fences. */
export function reserveAgentDeviceHold(
  database: Kysely<DatabaseSchema>,
  input: {
    readonly id: string;
    readonly userId: UserId;
    readonly connectionId: AgentConnectionId;
    readonly generation: number;
    readonly deviceName: string;
    readonly homeProcessId: string;
  },
): Promise<void> {
  return commitPersonalMutation(database, async (tx) => {
    await lockLiveConnection(tx, input.userId, input.connectionId);
    await lockOpenWork(tx, input.connectionId, input.generation);
    await tx
      .insertInto("agentDeviceHolds")
      .values({
        id: input.id,
        connectionId: input.connectionId,
        generation: input.generation,
        deviceName: input.deviceName,
        homeProcessId: input.homeProcessId,
        unconfirmedAt: null,
      })
      .execute();
  });
}

export async function settleAgentDeviceHold(
  database: Kysely<DatabaseSchema>,
  id: string,
  outcome: "ended" | "unknown",
): Promise<void> {
  if (outcome === "ended") {
    await database
      .deleteFrom("agentDeviceHolds")
      .where("id", "=", id)
      .where("unconfirmedAt", "is", null)
      .execute();
  } else {
    await database
      .updateTable("agentDeviceHolds")
      .set({ unconfirmedAt: new Date() })
      .where("id", "=", id)
      .where("unconfirmedAt", "is", null)
      .execute();
  }
}

/** Only the Home process that opened a hold can still reach its exact route. */
export async function settleOrphanedAgentDeviceHolds(
  database: Kysely<DatabaseSchema>,
  connectionId: AgentConnectionId,
  homeProcessId: string,
): Promise<void> {
  await database
    .updateTable("agentDeviceHolds")
    .set({ unconfirmedAt: new Date() })
    .where("connectionId", "=", connectionId)
    .where("homeProcessId", "!=", homeProcessId)
    .where("unconfirmedAt", "is", null)
    .execute();
}

/** A connected agent's work as a direct call found it: open, at this generation. */
export interface OpenedAgentWork {
  readonly connectionId: AgentConnectionId;
  readonly generation: number;
  readonly bindingId: AgentWorkBinding;
  /** This call opened it: it was closed (or never opened) before. */
  readonly opened: boolean;
}

/**
 * Continue the connection's open work, or open its next generation, in one statement: concurrent
 * calls of one agent serialize on its one work row and share one generation. Refused while the
 * person has the agent stopped, and while the Home is sealed for a move.
 */
export function openAgentWork(
  database: Kysely<DatabaseSchema>,
  input: {
    readonly userId: UserId;
    readonly connectionId: AgentConnectionId;
    readonly grantTarget?: ExecutionGrantTarget | undefined;
  },
): Promise<OpenedAgentWork> {
  return commitPersonalMutation(database, async (tx) => {
    // Work is portable state: none is opened, nor continued, while sealed for a move.
    await assertHomeTakesChanges(tx);
    await requirePersonalOwner(tx, input.userId);
    await lockLiveConnection(tx, input.userId, input.connectionId, input.grantTarget);
    // PostgreSQL 17 has no "returning old.": the row as it was is read first, locked so no
    // simultaneous call opens it in between (the connection is only held FOR SHARE).
    const before = await tx
      .selectFrom("agentWork")
      .select("activeAt")
      .where("connectionId", "=", input.connectionId)
      .forNoKeyUpdate()
      .executeTakeFirst();
    const work = await tx
      .insertInto("agentWork")
      .values({
        connectionId: input.connectionId,
        userId: input.userId,
        generation: 1,
        activeAt: sql<Date>`now()`,
      })
      .onConflict((conflict) =>
        conflict.column("connectionId").doUpdateSet({
          generation: sql<number>`case when agent_work.active_at is null
            then agent_work.generation + 1 else agent_work.generation end`,
          activeAt: sql<Date>`now()`,
        }),
      )
      // xmax = 0: this statement inserted the row (a simultaneous first call updates it instead).
      .returning(["generation", sql<boolean>`xmax = 0`.as("inserted")])
      .executeTakeFirstOrThrow();
    return {
      connectionId: input.connectionId,
      generation: work.generation,
      bindingId: agentWorkBinding(input.connectionId, work.generation),
      // Inserted, or found closed: this call opened it.
      opened: work.inserted || before?.activeAt === null,
    };
  });
}

/**
 * The work was busy until now outside any operation (a raw browser connection just closed): its
 * quiet limit counts from here. Closed work, or a later generation, is left as it is.
 */
export async function touchAgentWork(
  database: Kysely<DatabaseSchema>,
  connectionId: AgentConnectionId,
  generation: number,
): Promise<void> {
  await database
    .updateTable("agentWork")
    .set({ activeAt: new Date() })
    .where("connectionId", "=", connectionId)
    .where("generation", "=", generation)
    .where("activeAt", "is not", null)
    .execute();
}

/**
 * Why a connected agent's work closed: the person's Stop, going quiet, its access narrowed under
 * it, or its access ending (Disconnect, expiry).
 */
export type AgentWorkCloseReason = "stopped" | "idle" | "narrowed" | "revoked" | "expired";

/** One generation of work a close ended: the Home lets go of what its binding holds. */
export interface ClosedAgentWork {
  readonly connectionId: AgentConnectionId;
  readonly generation: number;
  readonly bindingId: AgentWorkBinding;
}

/** What a close did: the work it ended, and every agent whose history or asks it changed. */
export interface AgentWorkClosing {
  readonly closed: readonly ClosedAgentWork[];
  readonly changed: readonly AgentConnectionId[];
}

/** What an operation is told when the person left its ask unanswered past its lifetime. */
const askExpiredMessage = "The Request expired before the person answered.";

/**
 * How a close words the operations it refuses, and the cause each keeps (`ending`): the person's
 * activity reads a withdrawn ask's operation as stopped, narrowed or ended by it.
 */
const closeWords: Readonly<
  Record<
    AgentWorkCloseReason,
    {
      readonly message: string;
      readonly reason: "stopped" | "authority";
      readonly ending: AgentOperationEnding | null;
    }
  >
> = {
  stopped: { message: "The person stopped this work.", reason: "stopped", ending: "stopped" },
  idle: { message: "The work ended after it went quiet.", reason: "authority", ending: null },
  narrowed: {
    message: "The connected agent's access changed or ended.",
    reason: "authority",
    ending: "narrowed",
  },
  revoked: {
    message: "The connected agent's access changed or ended.",
    reason: "authority",
    ending: "disconnected",
  },
  expired: {
    message: "The connected agent's access changed or ended.",
    reason: "authority",
    ending: "expired",
  },
};

/**
 * Closes these connections' open work with one reason, and settles what the agents still hold
 * at the Home: their operations that never left are refused and their pending Requests cancelled.
 * A command an agent proposed belongs to its connection, which still stands, so it waits for the
 * person after work that ended otherwise (went quiet, narrowed); the person's Stop closes it too.
 * Disconnect and a narrowed grant close their command asks where they happen.
 *
 * An idle close, given `idleAt`, closes only work still quiet at that moment (`idleAgentWork`),
 * with `homeStartedAt` as there.
 */
export function closeAgentWork(
  database: Kysely<DatabaseSchema> | Tx,
  input: {
    readonly connectionIds: readonly AgentConnectionId[];
    readonly reason: AgentWorkCloseReason;
    readonly idleAt?: Date;
    readonly homeStartedAt?: Date;
  },
): Promise<AgentWorkClosing> {
  if (!input.connectionIds.length) return Promise.resolve({ closed: [], changed: [] });
  return commitPersonalMutation(database, async (tx) => {
    const connectionIds = [...new Set(input.connectionIds)].sort();
    const now = new Date();
    // Every close takes the work rows in one order (a quiet sweep and a Disconnect may close
    // the same agents at once), before any operation or Request.
    await tx
      .selectFrom("agentWork")
      .select("connectionId")
      .where("connectionId", "in", connectionIds)
      .orderBy("connectionId")
      .forNoKeyUpdate()
      .execute();
    const rows = await tx
      .updateTable("agentWork")
      .set({ activeAt: null })
      .where("connectionId", "in", connectionIds)
      .where("activeAt", "is not", null)
      .$if(input.reason === "idle", (query) =>
        query.where(
          "connectionId",
          "in",
          idleWorkQuery(
            tx,
            input.idleAt ?? now,
            quietSinceAt(input.idleAt ?? now, input.homeStartedAt),
          ).select("agentWork.connectionId"),
        ),
      )
      .returning(["connectionId", "generation"])
      .execute();
    const closed = rows
      .map(({ connectionId, generation }) => ({
        connectionId,
        generation,
        bindingId: agentWorkBinding(connectionId, generation),
      }))
      .sort((a, b) => a.connectionId.localeCompare(b.connectionId));
    // Going quiet settles only the agents whose work it closed; every other reason settles each
    // agent named, whether or not its work was open (a stopped agent's proposals still close).
    const settling =
      input.reason === "idle" ? closed.map((work) => work.connectionId) : connectionIds;
    const changed = new Set<AgentConnectionId>(closed.map((work) => work.connectionId));
    if (!settling.length) return { closed, changed: [...changed] };
    const words = closeWords[input.reason];
    const operations = await tx
      .selectFrom("agentOperations")
      .select("id")
      .where("connectionId", "in", settling)
      .where("outcome", "is", null)
      .where("state", "in", ["admitted", "pending", "approved"])
      .orderBy("id")
      .forNoKeyUpdate()
      .execute();
    if (operations.length) {
      const refuse = (message: string) =>
        tx
          .updateTable("agentOperations")
          .set({
            state: "refused",
            outcome: "refused",
            completedAt: now,
            terminalEvidenceAt: now,
            updatedAt: now,
            ending: words.ending,
            decision: jsonValue({
              by: "refused",
              reason: words.reason,
              message,
            } satisfies AgentOperationDecision),
          })
          .where(
            "id",
            "in",
            operations.map(({ id }) => id),
          )
          .where("outcome", "is", null)
          .returning("connectionId");
      // Work closes quiet only once no ask of its own is younger than its lifetime
      // (`idleWorkQuery`): an operation still waiting on the person's answer ends as its ask
      // does, expired, and the rest as the quiet work.
      const refusedOperations = [
        ...(input.reason === "idle"
          ? await refuse(askExpiredMessage).where("state", "=", "pending").execute()
          : []),
        ...(await refuse(words.message).execute()),
      ];
      for (const { connectionId } of refusedOperations) changed.add(connectionId);
    }
    if (input.reason === "stopped") await connectionAutomationsChanged(tx, settling, "stop");
    const open = await tx
      .selectFrom("requests")
      .select(["id", "originatingConnectionId"])
      .where("originatingConnectionId", "in", settling)
      .where("status", "=", "pending")
      .$if(input.reason !== "stopped", (query) => query.where("command", "is", null))
      .orderBy("id")
      .execute();
    if (open.length) {
      await cancelPending(tx, {
        reason: input.reason === "stopped" ? "run-ended" : "authority-revoked",
        resolvedAt: now,
        requestIds: open.map(({ id }) => id),
        expireAgentOperation: input.reason === "idle",
      });
      for (const { originatingConnectionId } of open)
        if (originatingConnectionId) changed.add(originatingConnectionId);
    }
    return { closed, changed: [...changed].sort() };
  });
}

/**
 * The person's Stop: from its commit every call the agent makes is refused until they resume it
 * (`AgentStopped`). In the same transaction its work closes, its operations that never left are
 * refused, and every pending Request it opened, a proposed command's too, is cancelled; the Home
 * then aborts what is in flight and lets go of what its binding holds. Stopping a stopped (or
 * disconnected) agent changes nothing. A plugin it published works through a connection made for
 * the agent, which is the agent's work too: it stops in the same moment, so Resume finds it by
 * that. Tasks the agent started are ended by the caller.
 */
export async function stopAgent(
  database: Kysely<DatabaseSchema>,
  input: { readonly userId: UserId; readonly connectionId: AgentConnectionId },
): Promise<
  {
    readonly stopped: boolean;
    readonly stoppedAt: Date | null;
    /**
     * The agent's connection and every one made for it, ended ones too. Also when it was stopped
     * already: what the caller ends with it may not have ended then.
     */
    readonly connectionIds: readonly AgentConnectionId[];
  } & AgentWorkClosing
> {
  const stop = await commitPersonalMutation(database, async (tx) => {
    const { held, connectionIds } = await lockOwnedFamily(tx, input);
    if (held.revokedAt || held.stoppedAt)
      return {
        stopped: false,
        stoppedAt: held.revokedAt ? null : held.stoppedAt,
        connectionIds,
        closed: [],
        changed: [],
      };
    const stoppedAt = new Date();
    await tx
      .updateTable("agentConnections")
      .set({ stoppedAt })
      .where("id", "in", connectionIds)
      .where("stoppedAt", "is", null)
      .where("revokedAt", "is", null)
      .execute();
    const closing = await closeAgentWork(tx, {
      connectionIds,
      reason: "stopped",
    });
    return { stopped: true, stoppedAt, connectionIds, ...closing };
  });
  if (stop.stoppedAt) await cancelAgentInputs(database, stop.connectionIds, stop.stoppedAt);
  return stop;
}

/** Resume releases the agent, its automations and messages the person wrote.
 * An independent Stop on a plugin or task still holds. */
export async function resumeAgent(
  database: Kysely<DatabaseSchema>,
  input: { readonly userId: UserId; readonly connectionId: AgentConnectionId },
): Promise<{ readonly resumed: boolean }> {
  const resumed = await commitPersonalMutation(database, async (tx) => {
    const { held, connectionIds } = await lockOwnedFamily(tx, input);
    if (!held.stoppedAt) return null;
    await tx
      .updateTable("agentConnections")
      .set({ stoppedAt: null })
      .where("id", "in", connectionIds)
      .where("stoppedAt", "=", held.stoppedAt)
      .execute();
    await connectionAutomationsChanged(tx, [input.connectionId], "resume");
    return connectionIds;
  });
  if (resumed) await refreshAgentQueues(database, resumed);
  return { resumed: resumed !== null };
}

async function lockOwnedFamily(tx: Tx, input: { userId: UserId; connectionId: AgentConnectionId }) {
  const family = await lockConnectionFamily(tx, input.connectionId);
  if (family[0]?.userId !== input.userId)
    throw new OpensteerError({ code: "not_found", message: "Agent not found" });
  return {
    held: family[0],
    connectionIds: family.map(({ id }) => AgentConnectionIdSchema.parse(id)),
  };
}

/** How long a person's open answer keeps quiet work open. */
export const agentOperationRequestLifetimeMs = 24 * 60 * 60_000;

function pendingDirectRequests(database: Kysely<DatabaseSchema>) {
  return database
    .selectFrom("agentOperations")
    .innerJoin("requests", "requests.id", "agentOperations.requestId")
    .select(["agentOperations.id as id", "requests.id as requestId"])
    .where("agentOperations.outcome", "is", null)
    .where("agentOperations.state", "=", "pending")
    .where("requests.status", "=", "pending");
}

type PendingDirectRequest = Awaited<
  ReturnType<ReturnType<typeof pendingDirectRequests>["execute"]>
>[number];

async function closeDirectRequests(
  tx: Tx,
  pending: readonly PendingDirectRequest[],
  now: Date,
  expired: boolean,
  beforeCancel?: () => Promise<void>,
) {
  if (!pending.length) {
    await beforeCancel?.();
    return [];
  }
  await tx
    .selectFrom("agentOperations")
    .select("id")
    .where(
      "id",
      "in",
      pending.map(({ id }) => id),
    )
    .orderBy("id")
    .forNoKeyUpdate()
    .execute();
  const operations = await tx
    .updateTable("agentOperations")
    .set({
      state: "refused",
      outcome: "refused",
      terminalEvidenceAt: now,
      completedAt: now,
      updatedAt: now,
      decision: jsonValue({
        by: "refused",
        reason: "authority",
        message: expired ? askExpiredMessage : "The connected agent's access changed or ended.",
      } satisfies AgentOperationDecision),
    })
    .where(
      "id",
      "in",
      pending.map(({ id }) => id),
    )
    .where("state", "=", "pending")
    .returningAll()
    .execute();
  await beforeCancel?.();
  await cancelPending(tx, {
    reason: "authority-revoked",
    resolvedAt: now,
    requestIds: pending.map(({ requestId }) => requestId),
    expireAgentOperation: expired,
  });
  return operations;
}

/** Operation asks reviewed under a grant the connection has since changed: none still holds. */
export async function closeObsoleteAgentOperationRequests(
  tx: Tx,
  connectionIds: readonly string[],
  now: Date,
  // Browser placement locks follow operations and precede the Requests themselves.
  beforeCancel?: () => Promise<void>,
): Promise<readonly AgentOperationRow[]> {
  if (!connectionIds.length) return [];
  return closeDirectRequests(
    tx,
    await pendingDirectRequests(tx)
      .innerJoin("agentConnections", "agentConnections.id", "agentOperations.connectionId")
      .where("agentConnections.id", "in", connectionIds)
      .whereRef("agentOperations.grantRevision", "<", "agentConnections.grantRevision")
      .execute(),
    now,
    false,
    beforeCancel,
  );
}

/** Operation asks the person left unanswered past their lifetime: refused, their Requests closed. */
export function expireAgentOperationRequests(
  database: Kysely<DatabaseSchema>,
  now: Date,
): Promise<readonly AgentOperationRow[]> {
  return commitPersonalMutation(database, async (tx) =>
    closeDirectRequests(
      tx,
      await pendingDirectRequests(tx)
        .where(
          "requests.createdAt",
          "<=",
          new Date(now.getTime() - agentOperationRequestLifetimeMs),
        )
        .execute(),
      now,
      true,
    ),
  );
}

/**
 * Work last active before this is quiet as of `now`: `agentWorkIdleMs` before it, or when this
 * Home started if that is later, since nothing that held work open outlives the Home.
 */
function quietSinceAt(now: Date, homeStartedAt?: Date): Date {
  const idle = new Date(now.getTime() - agentWorkIdleMs);
  return homeStartedAt && homeStartedAt > idle ? homeStartedAt : idle;
}

/**
 * Open work quiet since before `quietSince`, with no operation handed off and no open Request of
 * its own (a command it proposed aside) still in its lifetime at `now`. Driven by `agent_work_open`; each test is one index
 * probe on the connection (`agent_operations_unsettled`, `requests_connection_pending`).
 */
function idleWorkQuery(database: Kysely<DatabaseSchema>, now: Date, quietSince: Date) {
  return database
    .selectFrom("agentWork")
    .where("agentWork.activeAt", "<", quietSince)
    .where(({ not, exists, selectFrom }) =>
      not(
        exists(
          selectFrom("agentOperations")
            .select("agentOperations.id")
            .whereRef("agentOperations.connectionId", "=", "agentWork.connectionId")
            .where("agentOperations.outcome", "is", null)
            .where("agentOperations.state", "=", "handed-off"),
        ),
      ),
    )
    .where(({ not, exists, selectFrom }) =>
      not(
        exists(
          selectFrom("requests")
            .select("requests.id")
            .whereRef("requests.originatingConnectionId", "=", "agentWork.connectionId")
            .where("requests.status", "=", "pending")
            // A command it proposed waits on the connection, not on its work (`closeAgentWork`).
            .where("requests.command", "is", null)
            .where(
              "requests.createdAt",
              ">",
              new Date(now.getTime() - agentOperationRequestLifetimeMs),
            ),
        ),
      ),
    );
}

/**
 * The agents whose open work went quiet, for `closeAgentWork(..., "idle")`: given
 * `homeStartedAt`, work no call reached since this Home started is quiet too.
 */
export function idleAgentWork(
  database: Kysely<DatabaseSchema>,
  now: Date,
  homeStartedAt?: Date,
): Promise<
  readonly {
    readonly connectionId: AgentConnectionId;
    readonly userId: UserId;
    readonly generation: number;
  }[]
> {
  return idleWorkQuery(database, now, quietSinceAt(now, homeStartedAt))
    .select(["agentWork.connectionId", "agentWork.userId", "agentWork.generation"])
    .orderBy("agentWork.connectionId")
    .execute();
}

/** Whether any connected agent has work open: the quiet sweep sleeps while none has. */
export async function anyAgentWorkOpen(database: Kysely<DatabaseSchema>): Promise<boolean> {
  const open = await database
    .selectFrom("agentWork")
    .select("connectionId")
    .where("activeAt", "is not", null)
    .limit(1)
    .executeTakeFirst();
  return open !== undefined;
}

/** Whether one generation of an agent's work is still the open one (its key, a point read). */
export async function agentWorkOpen(
  database: Kysely<DatabaseSchema>,
  work: { readonly connectionId: AgentConnectionId; readonly generation: number },
): Promise<boolean> {
  const open = await database
    .selectFrom("agentWork")
    .select("connectionId")
    .where("connectionId", "=", work.connectionId)
    .where("generation", "=", work.generation)
    .where("activeAt", "is not", null)
    .executeTakeFirst();
  return open !== undefined;
}

/** An access proposal precedes target admission and review. It can never run an effect. */
export function waitingForAccess(row: AgentOperationRow) {
  return row.state === "admitted" && row.requestId !== null && row.target.grant.kind === "device";
}

export interface AdmitOperationInput {
  readonly accessRequestId?: RequestId;
  readonly userId: UserId;
  readonly agentConnectionId: AgentConnectionId;
  /** The generation of open work the call runs in (`openAgentWork`). */
  readonly generation: number;
  readonly operationKey: string;
  readonly tool: string;
  readonly argumentDigest: string;
  readonly target: AgentOperationTarget;
  readonly grantTarget?: ExecutionGrantTarget | undefined;
  readonly targetGeneration: string | null;
  readonly grantRevision: number;
  readonly mode: ThreadAccessMode;
  readonly effect: "read" | "write";
  readonly calls: string;
  readonly agentReason: string | null;
}

/**
 * Persists the operation before any review or effect, unique on (connection, operation key). A
 * repeat with the same digest returns the recorded operation; a different digest is refused.
 */
export async function admitAgentOperation(
  database: Kysely<DatabaseSchema>,
  input: AdmitOperationInput,
): Promise<{ readonly operation: AgentOperationRow; readonly replay: boolean }> {
  return commitPersonalMutation(database, async (tx) => {
    // An operation is portable, a read's included: none is recorded while sealed for a move.
    await assertHomeTakesChanges(tx);
    const connection = await lockLiveConnection(
      tx,
      input.userId,
      input.agentConnectionId,
      input.grantTarget,
    );
    const existing = await tx
      .selectFrom("agentOperations")
      .selectAll()
      .where("connectionId", "=", input.agentConnectionId)
      .where("operationKey", "=", input.operationKey)
      .executeTakeFirst();
    if (existing) {
      if (existing.argumentDigest !== input.argumentDigest)
        throw new OpensteerError({
          code: "conflict",
          reason: "operation-key-reused",
          message: "This operationKey already names a different call.",
        });
      if (waitingForAccess(existing) && !input.accessRequestId) {
        // Another task can open access after this operation was declined. Its rule
        // is sufficient for new calls, but never revives this operation.
        const answer = await tx
          .selectFrom("requests")
          .select("status")
          .where("id", "=", existing.requestId!)
          .executeTakeFirst();
        if (answer?.status === "declined")
          throw refused("The person declined access. Continue without it.");
        if (answer?.status !== "fulfilled") throw refused(lineageEndedMessage);
        await lockOpenWork(tx, input.agentConnectionId, existing.generation);
        if (
          connection.grantRevision !== input.grantRevision ||
          existing.grantRevision !== input.grantRevision
        )
          throw refused(lineageEndedMessage);
        const bound = await reviewedOperationUpdate(tx, existing, "admitted")
          .set({
            requestId: null,
            target: jsonValue(AgentOperationTargetSchema.parse(input.target)),
            targetGeneration: input.targetGeneration,
            calls: input.calls,
            mode: input.mode,
            effect: input.effect,
          })
          .returningAll()
          .executeTakeFirst();
        if (!bound) throw refused(lineageEndedMessage);
        return { operation: bound, replay: false };
      }
      return { operation: existing, replay: true };
    }
    await lockOpenWork(tx, input.agentConnectionId, input.generation);
    if (connection.grantRevision !== input.grantRevision) throw refused(lineageEndedMessage);
    const operation = await tx
      .insertInto("agentOperations")
      .values({
        id: createId("agentOperation"),
        connectionId: input.agentConnectionId,
        generation: input.generation,
        userId: input.userId,
        operationKey: input.operationKey,
        tool: input.tool,
        argumentDigest: input.argumentDigest,
        target: jsonValue(AgentOperationTargetSchema.parse(input.target)),
        targetGeneration: input.targetGeneration,
        grantRevision: input.grantRevision,
        mode: input.mode,
        effect: input.effect,
        state: "admitted",
        decision: null,
        requestId: input.accessRequestId ?? null,
        calls: input.calls,
        agentReason: input.agentReason,
        handedOffAt: null,
        completedAt: null,
        outcome: null,
        resultSummary: null,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    return { operation, replay: false };
  });
}

/**
 * A decision this Home can still record. A past `reviewer` decision, from a
 * Home that once had a review model configured, stays readable as recorded;
 * nothing writes one any more.
 */
export type AgentOperationWrittenDecision = Exclude<AgentOperationDecision, { by: "reviewer" }>;

/** Records who allowed an operation, or why it is refused; only from `admitted`. */
export async function decideAgentOperation(
  database: Kysely<DatabaseSchema>,
  reviewed: ReviewedOperation,
  decision: AgentOperationWrittenDecision,
): Promise<AgentOperationRow> {
  const refusedDecision = decision.by === "refused";
  const row = await reviewedOperationUpdate(database, reviewed, "admitted")
    .set({
      decision: jsonValue(decision),
      state: refusedDecision ? "refused" : "approved",
      ...(refusedDecision
        ? { outcome: "refused", completedAt: new Date(), terminalEvidenceAt: new Date() }
        : {}),
      updatedAt: new Date(),
    })
    .returningAll()
    .executeTakeFirst();
  return row ?? (await readAgentOperation(database, reviewed.id));
}

/** An agent's question whether it may copy sign-ins. */
export const signInQuestionTool = "browser_sign_ins";

/**
 * The question that stands for this agent: the one open for it now, whichever browser it names,
 * or the person's no for this browser session (`browserSession`, as an argument digest).
 */
export function findSignInQuestion(
  database: Kysely<DatabaseSchema>,
  connectionId: AgentConnectionId,
  browserSession: string,
): Promise<AgentOperationRow | undefined> {
  return database
    .selectFrom("agentOperations")
    .selectAll()
    .where("connectionId", "=", connectionId)
    .where("tool", "=", signInQuestionTool)
    .where((eb) =>
      eb.or([
        eb("state", "=", "pending"),
        eb.and([
          eb("argumentDigest", "=", browserSession),
          eb(sql`decision->>'reason'`, "=", "person"),
        ]),
      ]),
    )
    .orderBy(sql`state = 'pending'`, "desc")
    .limit(1)
    .executeTakeFirst();
}

export async function readAgentOperation(
  database: Kysely<DatabaseSchema>,
  id: AgentOperationId,
): Promise<AgentOperationRow> {
  return database
    .selectFrom("agentOperations")
    .selectAll()
    .where("id", "=", id)
    .executeTakeFirstOrThrow();
}

/** One of a connection's operations, by id or by the agent's operation key. */
export function findAgentOperation(
  database: Kysely<DatabaseSchema>,
  input: {
    readonly userId: UserId;
    readonly agentConnectionId: AgentConnectionId;
    readonly identity: { readonly id: AgentOperationId } | { readonly key: string };
  },
): Promise<AgentOperationRow | undefined> {
  const query = database
    .selectFrom("agentOperations")
    .selectAll()
    .where("userId", "=", input.userId)
    .where("connectionId", "=", input.agentConnectionId);
  return (
    "id" in input.identity
      ? query.where("id", "=", input.identity.id)
      : query.where("operationKey", "=", input.identity.key)
  ).executeTakeFirst();
}

// Task scripts also reach Windows and Linux apps. Keep those private grant identities out
// of the connected-agent receipt, whose schema is part of the personal wire.
export type OperationReviewTarget = Omit<AgentOperationTarget, "grant"> & {
  grant: AgentGrantTarget;
};

/** The same allow-once form for a task and for a connected agent acting directly. */
export function operationReviewForm(
  operation: Pick<AgentOperationRow, "agentReason" | "calls"> & {
    target: OperationReviewTarget;
    tool?: string;
  },
  { title, summary }: { title: string; summary: string },
) {
  const reason = operation.agentReason
    ? `\n\nThe agent's own reason (its words, not checked): ${operation.agentReason}`
    : "";
  const { untrustedTitle: suppliedTitle, ...target } = operation.target;
  const titleLabel =
    target.grant.kind === "device-thing" && target.grant.app ? "The app calls itself" : null;
  const untrustedTitle = suppliedTitle
    ?.replace(/[\r\n\t\u0085\p{Zl}\p{Zp}]+/gu, " ")
    .replace(/[\p{Cc}\p{Cf}]/gu, "")
    .trim()
    .replace(/[!-/:-@\x5b-\x60{-~]/gu, (character) =>
      String.fromCharCode(character.charCodeAt(0) + 0xfee0),
    );
  const titleLine =
    titleLabel && untrustedTitle
      ? `\n\n${titleLabel}: "${Array.from(untrustedTitle).slice(0, 160).join("")}"`
      : "";
  const detail = formatRequestOperationDetail({
    summary,
    titleLine,
    calls: operation.calls,
    reason,
  });
  const presentation: Extract<RequestPresentation, { kind: "form" }> = {
    kind: "form",
    title: title.slice(0, 200),
    detail,
    detailFormat: "plain",
    fields: [
      {
        id: operationDecisionFieldId,
        prompt: operation.tool === "browser_connect" ? "Allow for 10 minutes?" : "Allow this once?",
        choices: [
          {
            label: operation.tool === "browser_connect" ? "Allow for 10 minutes" : "Allow once",
            value: operationAllow,
          },
          { label: "Don't allow", value: operationDeny },
        ],
        custom: false,
        multiSelect: false,
        secret: false,
      },
    ],
  };
  return { presentation, target, summary };
}

export const operationDecisionFieldId = "decision";
export const operationAllow = "allow";
export const operationDeny = "deny";

/**
 * Opens the person's Request for one operation, in the transaction that marks it pending. The
 * summary is the Home's; the agent's own reason is kept apart and labelled as its words. The
 * Request is the connection's: it has no task.
 */
export async function askForAgentOperation(
  database: Kysely<DatabaseSchema>,
  requests: Pick<RequestStore, "create">,
  input: {
    readonly operation: AgentOperationRow;
    /** The generation of open work the call runs in: the ask is refused once it closed. */
    readonly generation: number;
    readonly grantTarget?: ExecutionGrantTarget | undefined;
    readonly copy: (agent: string) => { readonly title: string; readonly summary: string };
    readonly presentation?: Extract<RequestPresentation, { kind: "form" }>;
  },
): Promise<AgentOperationRow> {
  return commitPersonalMutation(database, async (tx) => {
    const connectionId = input.operation.connectionId;
    const connection = await lockLiveConnection(
      tx,
      input.operation.userId,
      connectionId,
      input.grantTarget,
    );
    if (connection.grantRevision !== input.operation.grantRevision)
      throw refused(lineageEndedMessage);
    await lockOpenWork(tx, connectionId, input.generation);
    const operation = await tx
      .selectFrom("agentOperations")
      .selectAll()
      .where("id", "=", input.operation.id)
      .forNoKeyUpdate()
      .executeTakeFirstOrThrow();
    if (operation.state !== "admitted" || !sameReview(operation, input.operation)) return operation;
    if (!threadAccessModeAtMost(operation.mode, connection.accessMode)) {
      await refuseUnsentAgentOperation(tx, operation.id, operation.grantRevision);
      return readAgentOperation(tx, operation.id);
    }
    const { presentation, target, summary } = operationReviewForm(
      operation,
      input.copy(connection.label),
    );
    const created = await requests.create(
      {
        // One Request per review round: a fresh review after a grant change asks again.
        callId: `operation:${operation.id}:${randomUUID()}`,
        kind: "person.question",
        mode: "durable",
        originatingConnectionId: connectionId,
        originatingThreadId: null,
        payload: { kind: "person.question" },
        presentation: input.presentation ?? presentation,
        requestedBy: operation.userId,
        requiredActor: "requester",
      },
      tx,
    );
    if (!input.presentation) {
      // The Request carries the operation in its parts, so clients never parse the detail text.
      await tx
        .updateTable("requests")
        .set({
          agentOperation: jsonValue({
            operationId: operation.id,
            connectionId: operation.connectionId,
            summary: summary.slice(0, 20_000),
            calls: operation.calls,
            agentReason: operation.agentReason,
            target,
            decisionFieldId: operationDecisionFieldId,
            ...(operation.tool === "browser_connect" ? { browserConnection: true } : {}),
          }),
        })
        .where("id", "=", created.request.id)
        .execute();
      await refreshRequestState(tx, created.request.id);
    }
    return tx
      .updateTable("agentOperations")
      .set({ state: "pending", requestId: created.request.id, updatedAt: new Date() })
      .where("id", "=", operation.id)
      .returningAll()
      .executeTakeFirstOrThrow();
  });
}

/**
 * The person's answer to an operation's Request: settles the Request and marks the operation
 * approved or refused in one transaction. No Runner continuation is involved.
 */
export async function respondToAgentOperation(
  database: Kysely<DatabaseSchema>,
  input: {
    readonly requestId: RequestId;
    readonly expectedRevision: string;
    readonly resolvedBy: UserId;
    readonly settlementSessionId?: string;
    readonly response: RequestResponse;
  },
): Promise<{ operation: AgentOperationRow; expired: boolean }> {
  return commitPersonalMutation(database, async (tx) => {
    const linked = await tx
      .selectFrom("agentOperations")
      .select(["id", "connectionId", "grantRevision", "tool"])
      .where("requestId", "=", input.requestId)
      .executeTakeFirst();
    if (!linked) throw new OpensteerError({ code: "not_found", message: "Request not found" });
    const asksToCopy = linked.tool === signInQuestionTool;
    // A yes to it is kept on the connection: held for that write from the start.
    if (asksToCopy)
      await tx
        .selectFrom("agentConnections")
        .select("id")
        .where("id", "=", linked.connectionId)
        .forNoKeyUpdate()
        .execute();
    const connection = await lockLiveConnection(tx, input.resolvedBy, linked.connectionId);
    if (connection.grantRevision !== linked.grantRevision) throw refused(lineageEndedMessage);
    const operation = await tx
      .selectFrom("agentOperations")
      .selectAll()
      .where("id", "=", linked.id)
      .forNoKeyUpdate()
      .executeTakeFirstOrThrow();
    if (operation.state !== "pending" || operation.requestId !== input.requestId)
      throw new OpensteerError({ code: "conflict", message: "Request is no longer pending" });
    const now = new Date();
    const expired = await pendingDirectRequests(tx)
      .where("requests.id", "=", input.requestId)
      .where("requests.createdAt", "<=", new Date(now.getTime() - agentOperationRequestLifetimeMs))
      .executeTakeFirst();
    if (expired) {
      const [closed] = await closeDirectRequests(tx, [expired], now, true);
      return { operation: closed!, expired: true };
    }
    await assertRequestOriginMayContinue(tx, input.resolvedBy, {
      connectionId: linked.connectionId,
      threadOriginConnectionId: null,
    });
    if (operation.mode !== connection.accessMode) throw refused(lineageEndedMessage);
    const row = await tx
      .selectFrom("requests")
      .selectAll()
      .where("id", "=", input.requestId)
      .forNoKeyUpdate()
      .executeTakeFirstOrThrow();
    if (row.status !== "pending")
      throw new OpensteerError({ code: "conflict", message: "Request is no longer pending" });
    if (row.requestedBy !== input.resolvedBy)
      throw new OpensteerError({
        code: "forbidden",
        message: "Only the person it asked can answer this.",
      });
    const question = operation.tool === "ask_person";
    const decline =
      input.response.kind === "external" && input.response.value?.decision === "declined";
    let allowedResponse: boolean;
    if (question && !decline) {
      const field = row.presentation?.kind === "form" ? row.presentation.fields[0] : undefined;
      const response = input.response;
      const answers = field && response.kind === "form" ? response.answers[field.id] : undefined;
      if (
        !field ||
        response.kind !== "form" ||
        Object.keys(response.answers).length !== 1 ||
        answers?.length !== 1 ||
        requestFormAnswersProblem([field], response.answers, response.attachments) !== null
      )
        throw new OpensteerError({
          code: "bad_request",
          message:
            "Give one answer that fits the question. Enter passwords or codes only in the page.",
        });
      allowedResponse = true;
    } else {
      const choice =
        input.response.kind === "form"
          ? input.response.answers[operationDecisionFieldId]?.[0]
          : decline
            ? operationDeny
            : undefined;
      if (choice !== operationAllow && choice !== operationDeny)
        throw new OpensteerError({
          code: "bad_request",
          message: "Choose whether to allow this.",
        });
      allowedResponse = choice === operationAllow;
    }
    assertRequestRevision(row, input.expectedRevision);
    const allowed = allowedResponse && operation.state === "pending";
    await tx
      .updateTable("requests")
      .set({
        status: allowed ? "fulfilled" : "declined",
        resolvedAt: now,
        resolvedBy: input.resolvedBy,
        response: jsonValue(input.response),
        settlementProvenance: await readRequestSettlementProvenance(
          tx,
          input.resolvedBy,
          input.settlementSessionId,
        ),
      })
      .where("id", "=", row.id)
      .where("status", "=", "pending")
      .execute();
    await requestSettlementActor(tx, input.resolvedBy, input.settlementSessionId);
    await refreshRequestState(tx, requestFromRow(row).id);
    if (allowed && asksToCopy)
      await tx
        .updateTable("agentConnections")
        .set({ consentVersion: signInCopyConsentVersion })
        .where("id", "=", linked.connectionId)
        .where("consentVersion", "<", signInCopyConsentVersion)
        .execute();
    const decided = await reviewedOperationUpdate(tx, operation, "pending")
      .set(
        allowed
          ? {
              // The answer is all this one asks for: nothing runs after it.
              ...(asksToCopy
                ? { outcome: "completed", completedAt: now, terminalEvidenceAt: now }
                : {}),
              state: asksToCopy ? "completed" : "approved",
              decision: jsonValue({ by: "person", requestId: input.requestId }),
              updatedAt: now,
            }
          : {
              state: "refused",
              outcome: "refused",
              completedAt: now,
              terminalEvidenceAt: now,
              decision: jsonValue({
                by: "refused",
                reason: "person",
                message: "The person did not allow it.",
              } satisfies AgentOperationDecision),
              updatedAt: now,
            },
      )
      .returningAll()
      .executeTakeFirstOrThrow();
    return { operation: decided, expired: false };
  });
}

/**
 * Wins or loses the one approved → handed-off transition, under the live connection and its
 * open work at this generation. Returns null when another resume won, the work or the operation's
 * authority moved on, or the operation is no longer approved.
 */
export async function handOffAgentOperation(
  database: Kysely<DatabaseSchema>,
  input: {
    readonly userId: UserId;
    readonly agentConnectionId: AgentConnectionId;
    readonly generation: number;
    readonly reviewed: ReviewedOperation;
    readonly grantTarget?: ExecutionGrantTarget | undefined;
  },
): Promise<AgentOperationRow | null> {
  return commitPersonalMutation(database, async (tx) => {
    const connection = await lockLiveConnection(
      tx,
      input.userId,
      input.agentConnectionId,
      input.grantTarget,
    );
    const open = await holdOpenWork(tx, input.agentConnectionId, input.generation);
    const operation = await tx
      .selectFrom("agentOperations")
      .select(["grantRevision", "mode"])
      .where("id", "=", input.reviewed.id)
      .where("connectionId", "=", input.agentConnectionId)
      .executeTakeFirstOrThrow();
    if (
      !open ||
      operation.grantRevision !== connection.grantRevision ||
      operation.mode !== connection.accessMode
    )
      return null;
    return (
      (await approvedOperationUpdate(tx, input.reviewed)
        .set({ state: "handed-off", handedOffAt: new Date(), updatedAt: new Date() })
        .returningAll()
        .executeTakeFirst()) ?? null
    );
  });
}

type ReviewedOperation = Pick<
  AgentOperationRow,
  "id" | "grantRevision" | "mode" | "requestId" | "target" | "targetGeneration"
>;

function approvedOperationUpdate(database: Kysely<DatabaseSchema>, reviewed: ReviewedOperation) {
  return reviewedOperationUpdate(database, reviewed, "approved");
}

function sameReview(current: ReviewedOperation, reviewed: ReviewedOperation) {
  return (
    current.grantRevision === reviewed.grantRevision &&
    current.mode === reviewed.mode &&
    current.targetGeneration === reviewed.targetGeneration &&
    current.requestId === reviewed.requestId
  );
}

function reviewedOperationUpdate(
  database: Kysely<DatabaseSchema>,
  reviewed: ReviewedOperation,
  state: AgentOperationState,
) {
  return database
    .updateTable("agentOperations")
    .where("id", "=", reviewed.id)
    .where("state", "=", state)
    .where("grantRevision", "=", reviewed.grantRevision)
    .where("mode", "=", reviewed.mode)
    .where("requestId", reviewed.requestId === null ? "is" : "=", reviewed.requestId)
    .where(
      "targetGeneration",
      reviewed.targetGeneration === null ? "is" : "=",
      reviewed.targetGeneration,
    )
    .where("target", "=", jsonValue(reviewed.target));
}

/** An approved operation whose authority changed before hand-off needs a fresh review. */
export async function reopenAgentOperation(
  database: Kysely<DatabaseSchema>,
  reviewed: ReviewedOperation,
  facts: Pick<ReviewedOperation, "grantRevision" | "mode" | "target" | "targetGeneration">,
): Promise<AgentOperationRow | null> {
  return (
    (await approvedOperationUpdate(database, reviewed)
      .set({
        state: "admitted",
        decision: null,
        requestId: null,
        grantRevision: facts.grantRevision,
        mode: facts.mode,
        target: jsonValue(facts.target),
        targetGeneration: facts.targetGeneration,
        updatedAt: new Date(),
      })
      .returningAll()
      .executeTakeFirst()) ?? null
  );
}

/**
 * A wait read an open question before its connection appeared to end. Take the same locks
 * as handoff, in order. Only a permanent end and a committed refusal rule out a later send.
 * A temporary hold leaves the question open, and another call may have settled it already.
 */
export function settleAgentOperationOnAccessEnd(
  database: Kysely<DatabaseSchema>,
  { userId, connectionId }: Pick<AgentOperationRow, "userId" | "connectionId">,
  id: AgentOperationId,
  ending: "disconnected" | "expired" | "ended",
): Promise<AgentOperationOutcome | null> {
  return commitPersonalMutation(database, async (tx) => {
    const connection = await tx
      .selectFrom("agentConnections")
      .select(connectionEnded().as("ended"))
      .where("userId", "=", userId)
      .where("id", "=", connectionId)
      .forShare()
      .executeTakeFirst();
    if (!connection) return null;
    await tx
      .selectFrom("agentWork")
      .select("connectionId")
      .where("connectionId", "=", connectionId)
      .forShare()
      .executeTakeFirst();
    const row = await tx
      .selectFrom("agentOperations")
      .select(["grantRevision", "outcome", "handedOffAt", "requestId"])
      .where("userId", "=", userId)
      .where("connectionId", "=", connectionId)
      .where("id", "=", id)
      .forNoKeyUpdate()
      .executeTakeFirst();
    if (!row || row.outcome || !connection.ended) return row?.outcome ?? null;
    if (row.handedOffAt !== null) return "unknown";
    const settled = await refuseUnsentAgentOperation(tx, id, row.grantRevision, {
      ...closeWords.revoked,
      ending: ending === "ended" ? null : ending,
    });
    if (!settled) return "unknown";
    if (row.requestId) await settleLineageRequests(tx, [row.requestId]);
    return "refused";
  });
}

/** Refuses an operation that never left the Home; false when it had moved on already. */
export async function refuseUnsentAgentOperation(
  database: Kysely<DatabaseSchema>,
  id: AgentOperationId,
  grantRevision: number,
  /** Why nothing was sent, as the agent was told it; an authority change when not given. */
  refusal: {
    readonly message: string;
    readonly reason: "authority" | "changed" | "stopped";
    readonly ending?: AgentOperationEnding | null;
  } = { message: "The connected agent's access changed or ended.", reason: "authority" },
): Promise<boolean> {
  const now = new Date();
  const refusedRow = await database
    .updateTable("agentOperations")
    .set({
      state: "refused",
      outcome: "refused",
      ending: refusal.ending ?? null,
      terminalEvidenceAt: now,
      completedAt: now,
      updatedAt: now,
      decision: jsonValue({
        by: "refused",
        reason: refusal.reason,
        message: refusal.message,
      } satisfies AgentOperationDecision),
    })
    .where("id", "=", id)
    .where("grantRevision", "=", grantRevision)
    .where("state", "in", ["admitted", "pending", "approved"])
    .where("handedOffAt", "is", null)
    .returning("id")
    .executeTakeFirst();
  return refusedRow !== undefined;
}

/**
 * An operation that was handed off but whose every command was refused before it
 * reached the wire: nothing happened, so it is refused, not failed or unknown.
 */
export async function refuseUnsentHandedOffAgentOperation(
  database: Kysely<DatabaseSchema>,
  id: AgentOperationId,
  message: string,
  reason: "authority" | "changed" | "stopped",
  ending: AgentOperationEnding | null = null,
  summary?: { readonly reason: "work-stopped" },
): Promise<boolean> {
  const now = new Date();
  const row = await database
    .updateTable("agentOperations")
    .set({
      state: "refused",
      outcome: "refused",
      ending,
      resultSummary: summary ? jsonValue(summary) : null,
      terminalEvidenceAt: now,
      completedAt: now,
      updatedAt: now,
      decision: jsonValue({
        by: "refused",
        reason,
        message,
      } satisfies AgentOperationDecision),
    })
    .where("id", "=", id)
    .where("state", "=", "handed-off")
    .returning("id")
    .executeTakeFirst();
  return row !== undefined;
}

/**
 * Whether an operation's connection still has the access the operation was admitted under; more
 * access since takes nothing back. `lock` holds it so, `FOR SHARE` like the hand-off itself.
 */
export async function operationAccessHeld(
  database: Kysely<DatabaseSchema>,
  operation: Pick<AgentOperationRow, "connectionId" | "grantRevision" | "mode" | "userId">,
  { lock = false }: { readonly lock?: boolean } = {},
): Promise<boolean> {
  const connection = await readLiveAgentConnectionRow(
    database,
    operation.userId,
    operation.connectionId,
    lock,
    { acting: false },
  );
  return (
    connection !== undefined &&
    meetsConnectionFloor(connection, operation.grantRevision, operation.mode)
  );
}

/**
 * The terminal outcome of a handed-off operation; `unknown` is never retried. An unknown one
 * carries why it ended where the Home knows it (`ending`); the evidence a Disconnect reads
 * (`terminalEvidenceAt`, `contactLostAt`) is the same whatever the cause. Its summary is kept
 * while its connection has the access it ran under. `homeWords`: the summary is the Home's own
 * sentence and says nothing of the work.
 */
export async function settleAgentOperation(
  database: Kysely<DatabaseSchema>,
  id: AgentOperationId,
  outcome: Exclude<AgentOperationOutcome, "refused">,
  summary: Readonly<Record<string, unknown>> | null,
  ending: AgentOperationEnding | null = null,
  { homeWords = false }: { readonly homeWords?: boolean } = {},
): Promise<AgentOperationRow | null> {
  const state: AgentOperationState = outcome;
  return commitPersonalMutation(database, async (tx) => {
    const operation =
      summary && !homeWords
        ? await tx
            .selectFrom("agentOperations")
            .select(["connectionId", "grantRevision", "mode", "userId"])
            .where("id", "=", id)
            .executeTakeFirst()
        : undefined;
    const kept =
      homeWords || (operation && (await operationAccessHeld(tx, operation, { lock: true })))
        ? summary
        : null;
    const now = new Date();
    // The agent's open work was busy until this moment: its quiet limit counts from here, not
    // from the call's start, so work approved late or running long never closes early. Its row
    // is taken before the operation's, in the declared lock order (`databaseLockOrder`).
    await tx
      .updateTable("agentWork")
      .set({ activeAt: now })
      .where("activeAt", "is not", null)
      .where("connectionId", "=", (eb) =>
        eb
          .selectFrom("agentOperations")
          .select(sql<AgentConnectionId>`agent_operations.connection_id`.as("connectionId"))
          .where("agentOperations.id", "=", id)
          .where("agentOperations.state", "=", "handed-off"),
      )
      .execute();
    return (
      (await tx
        .updateTable("agentOperations")
        .set({
          state,
          outcome,
          completedAt: now,
          updatedAt: now,
          // The executor ran in this process and has returned: that is the end of the attempt.
          terminalEvidenceAt: now,
          ...(outcome === "unknown" ? { contactLostAt: now, ending } : {}),
          resultSummary: kept ? jsonValue(kept) : null,
        })
        .where("id", "=", id)
        .where("state", "=", "handed-off")
        .returningAll()
        .executeTakeFirst()) ?? null
    );
  });
}

/**
 * Handed-off operations no executor in this process can still finish: their outcome is unknown.
 * Returns how many it settled and the agents whose history changed.
 */
export async function settleOrphanedAgentOperations(
  database: Kysely<DatabaseSchema>,
  live: ReadonlySet<string>,
): Promise<{ readonly settled: number; readonly changed: readonly AgentConnectionId[] }> {
  const rows = await database
    .selectFrom("agentOperations")
    .select("id")
    .where("outcome", "is", null)
    .where("state", "=", "handed-off")
    .execute();
  const orphans = rows.map(({ id }) => id).filter((id) => !live.has(id));
  if (!orphans.length) return { settled: 0, changed: [] };
  const settled = await database
    .updateTable("agentOperations")
    .set({
      state: "unknown",
      outcome: "unknown",
      completedAt: new Date(),
      updatedAt: new Date(),
      // The process that handed it off is gone, so it can do nothing more; its effect is unknown.
      terminalEvidenceAt: new Date(),
      contactLostAt: new Date(),
    })
    .where("id", "in", orphans)
    .where("state", "=", "handed-off")
    .returning("connectionId")
    .execute();
  const changed = new Set(settled.map(({ connectionId }) => connectionId));
  return { settled: settled.length, changed: [...changed].sort() };
}

/**
 * A connected agent's operations, newest first, paged by (createdAt, id): its whole history, one
 * range of `agent_operations_connection`.
 */
export async function listAgentOperations(
  database: Kysely<DatabaseSchema>,
  input: {
    readonly userId: UserId;
    readonly connectionId: AgentConnectionId;
    readonly limit: number;
    readonly forOwner?: boolean;
    readonly before?: { readonly createdAt: Date; readonly id: string };
  },
) {
  let query = database
    .selectFrom("agentOperations")
    .selectAll()
    .where("connectionId", "=", input.connectionId)
    .where("userId", "=", input.userId);
  if (input.before) {
    const { createdAt, id } = input.before;
    query = query.where(
      sql<boolean>`(agent_operations.created_at, agent_operations.id) < (${createdAt}, ${id})`,
    );
  }
  const rows = await query
    .orderBy("createdAt", "desc")
    .orderBy("id", "desc")
    .limit(input.limit + 1)
    .execute();
  const page = rows.slice(0, input.limit);
  const last = page.at(-1);
  return {
    operations: page.map((row) => agentOperationView(row, input.forOwner === true)),
    nextBefore:
      rows.length > input.limit && last ? `${last.createdAt.toISOString()}|${last.id}` : null,
  };
}

/**
 * Each listed agent's newest operation, for the roster: one probe of
 * `agent_operations_connection` per agent, in one statement. An agent that never made one is
 * absent.
 */
export async function latestAgentOperations(
  database: Kysely<DatabaseSchema>,
  input: { readonly userId: UserId; readonly connectionIds: readonly AgentConnectionId[] },
): Promise<ReadonlyMap<AgentConnectionId, AgentOperationView>> {
  if (!input.connectionIds.length) return new Map();
  // One newest row per connection, each read from its own index (`agent_operations_connection`).
  const { rows } = await sql<AgentOperationRow>`
    select latest.* from unnest(${input.connectionIds}::text[]) as listed(connection_id)
    cross join lateral (
      select * from agent_operations
      where connection_id = listed.connection_id and user_id = ${input.userId}
      order by created_at desc, id desc limit 1
    ) latest
  `.execute(database);
  return new Map(rows.map((row) => [row.connectionId, agentOperationView(row, "roster")]));
}

/** A `nextBefore` cursor from a listing, or undefined for the first page. */
export function agentOperationCursor(
  before: string | undefined,
): { readonly createdAt: Date; readonly id: string } | undefined {
  if (!before) return undefined;
  const [at, id] = before.split("|");
  const createdAt = new Date(at ?? "");
  if (!id || Number.isNaN(createdAt.getTime()))
    throw new OpensteerError({
      code: "bad_request",
      message: "That cursor is not from this list.",
    });
  return { createdAt, id };
}
