import { type EnvironmentId, type RunnerId, type ThreadId, type UserId } from "@opensteer/core";
import type { KeptService } from "@opensteer/protocol";
import { sql, type Kysely, type Transaction } from "kysely";
import { administrationCommand, type CommandIdentity } from "./administration-command.js";
import { agentLost } from "./background-work-store.js";
import { commitPersonalMutation } from "./personal-mutation.js";
import { requirePersonalOwner } from "./personal-settings-store.js";
import type { DatabaseSchema } from "./schema.js";
import { signedOutByRestore } from "./signed-out-by-restore.js";

/** An order to one computer to end one service. */
export interface KeptServiceStop {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly name: string;
}

/**
 * Whether service `s` is agent `f`'s to end with its access: it was set up in a task that agent
 * made or worked in, no later than the loss. What a later Run set up there stays, and one whose Run
 * nobody knows does not. A Run that this Home never heard of began after the copy it was restored
 * from: there the computer's word on when counts. A computer speaks only for tasks that ran on it.
 */
export const serviceOfAgent = sql<boolean>`(not ${signedOutByRestore} and exists (
    select 1 from threads t where t.id = s.thread_id and (t.origin_connection_id = f.id or exists (
      select 1 from runs r where r.thread_id = t.id and r.connection_id = f.id)))
  and exists (select 1 from runs r
    where r.thread_id = s.thread_id and r.environment_id = s.environment_id)
  and coalesce(
    (select r.created_at from runs r where r.id = s.run_id and r.thread_id = s.thread_id),
    s.since,
    '-infinity'
  ) <= coalesce(f.cleanup_requested_at, f.revoked_at, f.expires_at))`;

/**
 * Keeps the newest list of one computer. A service it no longer names has ended. One that belongs
 * to an agent without access is ordered to end, however late its computer tells of it.
 */
export function keepServices(
  database: Kysely<DatabaseSchema>,
  environmentIds: readonly EnvironmentId[],
  list: {
    readonly environmentId: EnvironmentId;
    readonly services: readonly KeptService[];
    readonly more?: true | undefined;
  },
): Promise<void> {
  const { environmentId, services, more } = list;
  if (!environmentIds.includes(environmentId)) return Promise.resolve();
  return commitPersonalMutation(database, async (tx, mutation) => {
    const computer = await tx
      .selectFrom("executionEnvironments")
      .select("id")
      .where("id", "=", environmentId)
      .forNoKeyUpdate()
      .executeTakeFirst();
    if (!computer) return;
    const held = await tx
      .selectFrom("keptServices")
      .selectAll()
      .where("environmentId", "=", environmentId)
      .orderBy("environmentId")
      .orderBy("name")
      .orderBy("threadId")
      // FOR UPDATE: Delete the services that ended in this transaction.
      .forUpdate()
      .execute();
    const same = (left: { name: string; threadId: ThreadId }) => (right: typeof left) =>
      left.name === right.name && left.threadId === right.threadId;
    let changed = false;
    for (const row of held) {
      if (more || services.some(same(row))) continue;
      changed = true;
      await tx
        .deleteFrom("keptServices")
        .where("environmentId", "=", environmentId)
        .where("name", "=", row.name)
        .where("threadId", "=", row.threadId)
        .execute();
    }
    for (const { name, threadId, runId, since, label } of services) {
      const before = held.find(same({ name, threadId }));
      if (before?.label === label) continue;
      changed = true;
      await tx
        .insertInto("keptServices")
        .values({
          environmentId,
          name,
          threadId,
          runId: runId ?? null,
          // Without its Run a time says nothing.
          since: runId && since ? new Date(since) : null,
          label,
        })
        .onConflict((conflict) =>
          conflict.columns(["environmentId", "name", "threadId"]).doUpdateSet({ label }),
        )
        .execute();
    }
    // Every row of this computer is held or new here, so this takes no further lock.
    const ordered = await sql`
      update kept_services s set stopping = ${agentLost}
      where s.environment_id = ${environmentId} and s.stopping is distinct from ${agentLost}
        and exists (select 1 from agent_connections f
          where f.cleanup_requested_at is not null and ${serviceOfAgent})`.execute(tx);
    if (changed || ordered.numAffectedRows) mutation.bumpResource("machine");
    // What still stands in its list was not ended by an earlier order.
    if ((await servicesToStop(tx, environmentId)).length)
      mutation.react({ type: "keptServicesStopped", environmentId });
  });
}

/** An agent lost some or all of its access: whether any service of its tasks still has to end. */
export async function stopServicesOfAgent(
  tx: Transaction<DatabaseSchema>,
  connectionId: string,
): Promise<boolean> {
  const { rows } = await sql<{ readonly stopping: string | null }>`
    select s.stopping from kept_services s
    join agent_connections f on f.id = ${connectionId}
    where ${serviceOfAgent} order by s.environment_id, s.name, s.thread_id
    for no key update of s`.execute(tx);
  if (rows.some(({ stopping }) => stopping !== agentLost)) {
    await sql`
      update kept_services s set stopping = ${agentLost} from agent_connections f
      where f.id = ${connectionId} and ${serviceOfAgent}`.execute(tx);
    await commitPersonalMutation(tx, async (_tx, mutation) => {
      mutation.bumpResource("machine");
      mutation.react({ type: "keptServicesStopped" });
    });
  }
  return rows.length > 0;
}

/**
 * Ends one service for the person who sees it. Its computer hears it now, or when it is back. One
 * that has ended meanwhile, or by an earlier try, is as asked.
 */
export function stopKeptService(
  database: Kysely<DatabaseSchema>,
  input: {
    readonly requestedBy: UserId;
    readonly service: KeptServiceStop;
    readonly identity?: CommandIdentity | undefined;
  },
): Promise<void> {
  const { environmentId, name, threadId } = input.service;
  return commitPersonalMutation(database, (transaction) =>
    administrationCommand(transaction, input.identity, async () => {
      await requirePersonalOwner(transaction, input.requestedBy);
      const service = await transaction
        .updateTable("keptServices")
        .set({ stopping: sql`coalesce(stopping, 'person')` })
        .where("environmentId", "=", environmentId)
        .where("name", "=", name)
        .where("threadId", "=", threadId)
        .returning("name")
        .executeTakeFirst();
      if (!service) return;
      await commitPersonalMutation(transaction, async (_transaction, mutation) => {
        mutation.bumpResource("machine");
        mutation.react({ type: "keptServicesStopped", environmentId });
      });
    }),
  );
}

/** Every service ordered to end, on any computer or on one. */
export function servicesToStop(
  database: Kysely<DatabaseSchema>,
  environmentId?: EnvironmentId,
): Promise<readonly KeptServiceStop[]> {
  return database
    .selectFrom("keptServices")
    .select(["environmentId", "threadId", "name"])
    .where("stopping", "is not", null)
    .$if(environmentId !== undefined, (query) => query.where("environmentId", "=", environmentId!))
    .orderBy("environmentId")
    .orderBy("name")
    .execute();
}

/** What the person's computers keep running for tasks, with the title of a task that still is. */
export function keptServices(
  database: Kysely<DatabaseSchema>,
  ownerId: UserId,
  environmentId?: EnvironmentId,
) {
  return database
    .selectFrom("keptServices")
    .innerJoin("executionEnvironments", "executionEnvironments.id", "keptServices.environmentId")
    .leftJoin("threads", (join) =>
      join
        .onRef("threads.id", "=", "keptServices.threadId")
        .on("threads.createdBy", "=", ownerId)
        .on("threads.removedAt", "is", null),
    )
    .select([
      "keptServices.environmentId",
      "keptServices.name",
      "keptServices.threadId",
      "keptServices.label",
      "keptServices.stopping",
      "executionEnvironments.runnerId",
      "threads.title",
    ])
    .$if(environmentId !== undefined, (query) =>
      query.where("keptServices.environmentId", "=", environmentId!),
    )
    .orderBy("keptServices.environmentId")
    .orderBy("keptServices.name")
    .orderBy("keptServices.threadId")
    .execute();
}

/**
 * Forgets what computers said, and every order to end something there. Those that are still there
 * send their list anew. `runnerId` names one that was removed, and is never heard again.
 */
export async function forgetServicesInTransaction(
  tx: Transaction<DatabaseSchema>,
  runnerId?: RunnerId,
): Promise<boolean> {
  const gone = await tx
    .selectFrom("keptServices")
    .select("environmentId")
    .$if(runnerId !== undefined, (query) =>
      query.where("environmentId", "in", (eb) =>
        eb.selectFrom("executionEnvironments").select("id").where("runnerId", "=", runnerId!),
      ),
    )
    .orderBy("environmentId")
    .orderBy("name")
    .orderBy("threadId")
    // FOR UPDATE: Delete these services in this transaction.
    .forUpdate()
    .execute();
  if (!gone.length) return false;
  await tx
    .deleteFrom("keptServices")
    .where("environmentId", "in", [...new Set(gone.map((row) => row.environmentId))])
    .execute();
  return true;
}

export async function forgetServices(
  database: Kysely<DatabaseSchema>,
  runnerId: RunnerId,
): Promise<void> {
  await commitPersonalMutation(database, async (tx, mutation) => {
    if (await forgetServicesInTransaction(tx, runnerId)) mutation.bumpResource("machine");
  });
}
