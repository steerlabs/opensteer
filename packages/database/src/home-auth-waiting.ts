import {
  createId,
  RequestSettlementSchema,
  type RequestSettlement,
  type RunId,
  type ThreadId,
} from "@opensteer/core";
import { sql, type Kysely, type Selectable, type Transaction } from "kysely";
import { activePersonalMutation, commitPersonalMutation } from "./personal-mutation.js";
import { personalTransactionDatabase } from "./personal-transaction.js";
import {
  lockRequestThreads,
  refreshRequestState,
  requestFromRow,
  requestInsert,
} from "./request-persistence.js";
import type { DatabaseSchema, RequestTable } from "./schema.js";
import { jsonValue } from "./store-primitives.js";

/**
 * One signed-out account asks the person once, however many tasks it stopped. The first task's
 * Request carries the refused Runs of the others (`settlement.waitingRunIds`). The account's return
 * answers every one of them, each in its own task; when the task that asks goes away without an
 * answer, the next one asks.
 */
type Row = Selectable<RequestTable>;
type Tx = Transaction<DatabaseSchema>;

export interface WaitingRun {
  readonly id: RunId;
  readonly threadId: ThreadId;
}

export function accountAsk(row: Pick<Row, "settlement">): RequestSettlement | null {
  const settlement = RequestSettlementSchema.safeParse(row.settlement);
  return settlement.success &&
    settlement.data.subjectKind === "home-auth" &&
    settlement.data.authReason === "signed-out"
    ? settlement.data
    : null;
}

export async function waitOnAccountAsk(tx: Tx, ask: Row, runId: RunId): Promise<void> {
  const settlement = accountAsk(ask);
  const waiting = settlement?.waitingRunIds ?? [];
  if (!settlement || waiting.includes(runId)) return;
  await tx
    .updateTable("requests")
    .set({ settlement: jsonValue({ ...settlement, waitingRunIds: [...waiting, runId] }) })
    .where("id", "=", ask.id)
    .execute();
}

/**
 * The Runs that still wait: each is its task's last, was not called off with its delegation, and its
 * task is open and still uses that account. `movedTask` has just left it for another one.
 */
export async function runsWaitingOn(
  tx: Tx,
  asks: readonly Pick<Row, "settlement">[],
  movedTask?: ThreadId,
): Promise<readonly WaitingRun[]> {
  const ids = asks.flatMap((ask) => accountAsk(ask)?.waitingRunIds ?? []);
  if (!ids.length) return [];
  return tx
    .selectFrom("runs")
    .innerJoin("threads", "threads.id", "runs.threadId")
    .leftJoin("delegations", "delegations.id", "runs.assignmentId")
    .select(["runs.id", "runs.threadId"])
    .where("runs.id", "in", ids)
    .where("threads.removedAt", "is", null)
    .where("threads.doneAt", "is", null)
    .where("threads.status", "!=", "archived")
    .where(sql<boolean>`delegations.status is distinct from 'cancelled'`)
    .where((eb) =>
      movedTask === undefined
        ? eb("threads.harnessInstanceId", "=", eb.ref("runs.harnessInstanceId"))
        : eb("threads.id", "=", movedTask),
    )
    .where(({ not, exists, selectFrom }) =>
      not(
        exists(
          selectFrom("runs as later")
            .select("later.id")
            .whereRef("later.threadId", "=", "runs.threadId")
            .whereRef("later.runOrdinal", ">", "runs.runOrdinal")
            .where("later.maintenance", "is", null),
        ),
      ),
    )
    .orderBy("runs.completedAt")
    .orderBy("runs.id")
    .execute();
}

/** The same ask in a task that waited on it: answered as `ask` was, or still to be answered. */
export async function askInWaitingTask(
  tx: Tx,
  ask: Row,
  run: WaitingRun,
  waitingRunIds: readonly RunId[] = [],
) {
  const settlement = accountAsk(ask);
  if (!settlement) return null;
  const { waitingRunIds: _waiting, ...asked } = settlement;
  const row = await tx
    .insertInto("requests")
    .values(
      requestInsert({
        ...requestFromRow(ask),
        id: createId("request"),
        callId: `home-auth:${run.id}`,
        originatingThreadId: run.threadId,
        settlement: {
          ...asked,
          sourceRunId: run.id,
          ...(waitingRunIds.length ? { waitingRunIds: [...waitingRunIds] } : {}),
        },
      }),
    )
    .onConflict((conflict) =>
      conflict
        .columns(["originatingHomeKey", "callId"])
        .where("originatingHomeKey", "is not", null)
        .doNothing(),
    )
    .returningAll()
    .executeTakeFirst();
  if (!row) return null;
  await refreshRequestState(tx, row.id);
  return requestFromRow(row);
}

/** `asked` ended without the account's answer: the next task that waits asks. Its tasks are locked. */
export async function passAccountAsksOn(tx: Tx, asked: readonly Row[]): Promise<void> {
  for (const ask of asked) {
    const settlement = accountAsk(ask);
    if (!settlement?.waitingRunIds?.length) continue;
    const { waitingRunIds: _waiting, ...rest } = settlement;
    await tx
      .updateTable("requests")
      .set({ settlement: jsonValue(rest) })
      .where("id", "=", ask.id)
      .execute();
    const account = await tx
      .selectFrom("harnessInstances")
      .select("id")
      .where(sql<string>`id`, "=", settlement.harnessInstanceId ?? "")
      .where("enabled", "=", true)
      .where("removedAt", "is", null)
      .executeTakeFirst();
    const [next, ...others] = account ? await runsWaitingOn(tx, [ask]) : [];
    if (next)
      await askInWaitingTask(
        tx,
        { ...ask, status: "pending", cancellationReason: null, resolvedAt: null, resolvedBy: null },
        next,
        others.map(({ id }) => id),
      );
  }
}

/**
 * Whatever closes the ask may already hold rows that rank after another task's, so the next task asks
 * in a commit of its own. A Home that stopped in between does it when it starts.
 */
export function handAccountAsksOnAfterCommit(tx: Tx, closed: readonly Row[]): void {
  const database = personalTransactionDatabase(tx);
  if (database && closed.some((row) => accountAsk(row)?.waitingRunIds?.length))
    activePersonalMutation(tx)?.reaction(() => handClosedAccountAsksOn(database));
}

export async function handClosedAccountAsksOn(database: Kysely<DatabaseSchema>): Promise<void> {
  const closedAsks = (from: Kysely<DatabaseSchema>) =>
    from
      .selectFrom("requests")
      .selectAll()
      .where("originatingHomeKey", "is not", null)
      .where("status", "=", "cancelled")
      .where(sql<boolean>`settlement ? 'waitingRunIds'`)
      .orderBy("id")
      .execute();
  if (!(await closedAsks(database)).length) return;
  await commitPersonalMutation(database, async (tx) => {
    const closed = await closedAsks(tx);
    await lockRequestThreads(tx, [
      ...closed.map((row) => row.originatingThreadId),
      ...(await runsWaitingOn(tx, closed)).map((run) => run.threadId),
    ]);
    await passAccountAsksOn(tx, closed);
  });
}
