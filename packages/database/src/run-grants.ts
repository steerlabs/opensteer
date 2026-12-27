import {
  createId,
  type GrantId,
  type ModelSelection,
  type RunId,
  type RunFailure,
  type RunInterruptedCause,
  type RunnerId,
} from "@opensteer/core";
import { sql, type Kysely, type Transaction } from "kysely";
import {
  currentRunAttempt,
  recordAttemptDispatch,
  supersedeCurrentAttempt,
} from "./run-attempts.js";
import type { DatabaseSchema, GrantTable } from "./schema.js";

/**
 * A grant a transaction revoked. Every token names its grant by Run and binding
 * generation (grant ids came later), so that pair is how whatever a token
 * admitted is found again.
 */
export interface RevokedRunGrant {
  readonly bindingGeneration: number;
  readonly grantId: GrantId;
  readonly reason: NonNullable<GrantTable["revokedReason"]>;
  readonly runId: RunId;
}

/**
 * A grant is revoked only when tool authority ends while its Run lives on. A
 * Run's end, a revoked Runner, a lost membership or a Workspace being deleted
 * already fail assertActiveGrant through the Run and binding it names.
 *
 * Grants and attempts rank last in ./lock-order.ts: each writer already holds
 * the Run and writes them as its final lock.
 */
export async function issueRunGrant(
  transaction: Transaction<DatabaseSchema>,
  input: {
    readonly bindingGeneration: number;
    readonly connectionId?: string | null;
    readonly machineBootId?: string | null;
    readonly modelSelection: ModelSelection;
    readonly runId: RunId;
    readonly runnerBootId: string;
    readonly runnerId: RunnerId;
  },
): Promise<{ readonly grantId: GrantId; readonly revokedGrants: readonly RevokedRunGrant[] }> {
  const current = await currentRunAttempt(transaction, input.runId);
  const attemptId =
    input.connectionId &&
    current.bindingGeneration !== null &&
    current.bindingGeneration !== input.bindingGeneration
      ? (await supersedeCurrentAttempt(transaction, input.runId, "recovery")).successor.id
      : current.id;
  await recordAttemptDispatch(transaction, { ...input, attemptId });
  const revokedGrants = await revokeRunGrants(transaction, [input.runId], "binding-replaced");
  const grant = await transaction
    .insertInto("grants")
    .values({
      attemptId,
      bindingGeneration: input.bindingGeneration,
      id: createId("grant"),
      runId: input.runId,
      runnerBootId: input.runnerBootId,
      runnerId: input.runnerId,
      status: "active",
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  return { grantId: grant.id, revokedGrants };
}

/**
 * Revokes the Runs' active grants and says which they were. A token check
 * stops admitting work the moment this commits; connections already admitted
 * end only when the caller hands the result to OpensteerStore, which announces
 * it after commit.
 */
export async function revokeRunGrants(
  transaction: Transaction<DatabaseSchema>,
  runIds: readonly RunId[],
  reason: NonNullable<GrantTable["revokedReason"]>,
): Promise<readonly RevokedRunGrant[]> {
  if (runIds.length === 0) return [];
  const active = await transaction
    .selectFrom("grants")
    .select(["bindingGeneration", "id", "runId"])
    .where("runId", "in", [...runIds])
    .where("status", "=", "active")
    .orderBy("id", "asc")
    .forNoKeyUpdate()
    .execute();
  if (active.length === 0) return [];
  await transaction
    .updateTable("grants")
    .set({ revokedAt: new Date(), revokedReason: reason, status: "revoked" })
    .where(
      "id",
      "in",
      active.map(({ id }) => id),
    )
    .execute();
  return active.map((grant) => ({
    bindingGeneration: grant.bindingGeneration,
    grantId: grant.id,
    reason,
    runId: grant.runId,
  }));
}

/** Whether the Run's grant still stands; the caller holds the Run. */
export async function runHasActiveGrant(
  transaction: Transaction<DatabaseSchema>,
  runId: RunId,
): Promise<boolean> {
  return (
    (await transaction
      .selectFrom("grants")
      .select("id")
      .where("runId", "=", runId)
      .where("status", "=", "active")
      .executeTakeFirst()) !== undefined
  );
}

/**
 * A Run's stops that still count: a stop fenced to an earlier binding was
 * aimed at an attempt the Run has since replaced.
 */
function runStops(database: Kysely<DatabaseSchema>, runId: RunId) {
  return database
    .selectFrom("commands")
    .innerJoin("runs", "runs.id", "commands.runId")
    .where("commands.runId", "=", runId)
    .where("commands.type", "=", "run.interrupt")
    .where(
      sql<boolean>`(commands.payload->'stop' is null or
        commands.payload->>'expectedBindingGeneration' = runs.binding_generation::text)`,
    );
}

const moveStop = "main-computer-move";
/**
 * The authority of a stop nobody asked for: Opensteer switches computers, and the Run goes on. It
 * is for the attempt it stops; the Run may end otherwise once it went on.
 */
export const moveStopAuthority = (bindingGeneration: number | null) => ({
  kind: moveStop,
  bindingGeneration,
});
const stopKind = sql<string | null>`commands.authority_source->>'kind'`;

/** Whether someone asked this Run to stop: the person, or a cancelled Assignment. */
export async function runWasStopped(
  database: Kysely<DatabaseSchema>,
  runId: RunId,
): Promise<boolean> {
  return (
    (await runStops(database, runId)
      .where(stopKind, "is distinct from", moveStop)
      .select("commands.id")
      .limit(1)
      .executeTakeFirst()) !== undefined
  );
}

/** Whether this attempt of the Run was only stopped to switch computers. */
export async function runMakesWayForMove(
  database: Kysely<DatabaseSchema>,
  runId: RunId,
): Promise<boolean> {
  const stops = await runStops(database, runId)
    .select([
      stopKind.as("kind"),
      sql<boolean>`coalesce(
        commands.authority_source->>'bindingGeneration' = runs.binding_generation::text, false)`.as(
        "ofThisAttempt",
      ),
    ])
    .execute();
  return (
    stops.some(({ ofThisAttempt }) => ofThisAttempt) && stops.every(({ kind }) => kind === moveStop)
  );
}

/** The kind of a stop because the company took back the Run's AI account. */
export const accountWithdrawnStop = "account-withdrawn";
/** The company allows no other agents any more (`agentsHeld`). */
export const agentsHeldStop = "agents-not-allowed";

/** What a stop says of the Run it ends; nothing for a stop someone asked for. */
interface RunStopReason {
  readonly cause?: RunInterruptedCause;
  /** The Run ends failed, with this to read. */
  readonly failure?: RunFailure;
}

export function stopReason(authority: {
  readonly kind?: unknown;
  readonly message?: unknown;
}): RunStopReason {
  if (authority.kind === "request-hold") return { cause: "request-hold" };
  if (
    (authority.kind === accountWithdrawnStop || authority.kind === agentsHeldStop) &&
    typeof authority.message === "string"
  )
    return {
      failure: {
        code: authority.kind,
        message: authority.message,
        retryable: false,
        status: "failed",
      },
    };
  return {};
}

/**
 * Why a Run's stops ended it, when they all agree. A stop someone asked for
 * has no reason, so a Run a person also stopped reads as stopped. One to switch
 * computers ends no Run, so it says nothing here.
 */
export async function runStopReason(
  transaction: Transaction<DatabaseSchema>,
  runId: RunId,
): Promise<RunStopReason> {
  const stops = await runStops(transaction, runId)
    .where(stopKind, "is distinct from", moveStop)
    .select([
      stopKind.as("kind"),
      sql<unknown>`commands.authority_source->>'message'`.as("message"),
    ])
    .execute();
  const [first] = stops;
  return first && stops.every(({ kind }) => kind === first.kind) ? stopReason(first) : {};
}
