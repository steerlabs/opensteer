import type { MessageId } from "@opensteer/core";
import { sql, type Kysely, type Transaction } from "kysely";
import type { AttachmentRow } from "./attachment-store.js";
import { withPersonalTransaction } from "./personal-transaction.js";
import type { DatabaseSchema } from "./schema.js";

/**
 * The files of a message the person withdrew before any agent had it. The message stays, unseen, so
 * that a repeated send finds it; its files would stay for ever and fill the storage of this Home.
 *
 * Only a file whose every use is known may go (`attachments.sole_use`). The mark is set at the
 * upload and never comes back once it is lost: to a second message, to an editor, which may keep
 * the file in a draft on its device, to a restored backup, which misses what came after it, and to
 * any mention found below. Whatever is not known keeps the file.
 */

/** The search takes longer the more files it looks for. The rest have their turn an hour later. */
const filesAtOnce = 20;
/** How long a withdrawn message keeps its files. */
export const withdrawnFileLifetimeMs = 30 * 24 * 60 * 60 * 1_000;
/**
 * The search for mentions gives up after this long, and its files stay for good. A Home that closes
 * waits for it, and is given 45 s.
 */
const defaultSearchTimeoutMs = 20_000;
/** The same for what was written meanwhile, read while every other write waits. */
const recentTimeoutMs = 1_000;
/** Longer than any write takes from its first clock reading to its commit. */
const recentMs = 60 * 60 * 1_000;

export interface WithdrawnFilesOptions {
  readonly limit?: number;
  /** Of the search; in the count, of all its statements together. */
  readonly searchTimeoutMs?: number;
}

/** Files whose only known use is a message withdrawn before any agent had it. */
function withdrawnFiles(database: Kysely<DatabaseSchema>) {
  return database
    .selectFrom("attachments")
    .innerJoin("threadInputs as input", "input.messageId", "attachments.messageId")
    .innerJoin("messages as message", "message.id", "attachments.messageId")
    .select("attachments.id")
    .where("attachments.soleUse", "=", true)
    .where("attachments.state", "=", "ready")
    .where("attachments.requestId", "is", null)
    .where("input.state", "=", "cancelled")
    .where("input.cancelReason", "=", "withdrawn")
    .where("input.policy", "=", "queue")
    .whereRef("input.requestedBy", "=", "attachments.uploaderId")
    .where("input.deliveredAt", "is", null)
    .where("input.runId", "is", null)
    .where("input.steerCommandId", "is", null)
    .where("input.connectionId", "is", null)
    .where("input.editLeaseId", "is", null)
    .where("message.kind", "=", "input")
    .where("message.published", "=", false)
    .where("message.revision", "=", 0)
    .where("message.runId", "is", null)
    .where(({ exists, not, selectFrom }) =>
      not(exists(selectFrom("runs").select("id").whereRef("runs.seedInputId", "=", "message.id"))),
    )
    .where(({ exists, not, selectFrom }) =>
      not(
        // Handed to a Run once, and back in the queue since: that Run may have read the file.
        exists(
          selectFrom("commands")
            .select("commands.id")
            .whereRef("commands.threadId", "=", "message.threadId")
            .where("commands.type", "in", ["run.steer", "run.restart"])
            .where(sql<boolean>`commands.payload->>'messageId' = message.id`),
        ),
      ),
    );
}

/** Those past their time. */
function dueFiles(database: Kysely<DatabaseSchema>, now: Date) {
  return withdrawnFiles(database)
    .where("attachments.expiresAt", "<=", now)
    .where("input.updatedAt", "<=", new Date(now.getTime() - withdrawnFileLifetimeMs));
}

/**
 * Which of the files something other than their own message names, as a part or anywhere in its
 * text: `since`, or ever. The first group of the id is enough to look for, however a link is
 * written (`att\_…` in Markdown). A chance match only keeps a file.
 */
async function mentionedFiles(
  database: Kysely<DatabaseSchema>,
  ids: readonly string[],
  since?: Date,
): Promise<string[]> {
  const keys = ids.map((id) => id.toLowerCase().slice("att_".length, "att_".length + 8));
  if (!keys.every((key) => /^[0-9a-f]{8}$/u.test(key))) return [...ids];
  const from = (column: string) => (since ? sql`where ${sql.ref(column)} >= ${since}` : sql``);
  const message = sql`m.id as owner, concat_ws(' ', m.content, m.quote) as said`;
  const { rows } = await sql<{ id: string }>`
    with wanted as materialized (
      select file.id, file.message_id, substr(lower(file.id), 5, 8) as key
      from attachments file where file.id in (${sql.join(ids)})
    ), written as (
      select ${message} from messages m ${from("m.createdAt")}
      ${
        since
          ? sql`union all select ${message} from thread_inputs changed
              join messages m on m.id = changed.message_id ${from("changed.updatedAt")}`
          : sql``
      }
      union all select null, r.content::text from message_revisions r ${from("r.createdAt")}
      union all select null, to_jsonb(r)::text from trigger_revisions r ${from("r.createdAt")}
      union all select null, to_jsonb(r)::text from requests r
        ${since ? sql`where r.resolved_at is null or r.resolved_at >= ${since}` : sql``}
      union all select null, concat_ws(' ', r.key, r.value) from plugin_kv r ${from("r.updatedAt")}
      union all select null, r.result::text from plugin_executions r ${from("r.updatedAt")}
      -- One row a computer, whose time is that computer's own and may be wrong: always read.
      union all select null, encode(r.file_text, 'escape') from agent_home_instructions r
    ), naming as materialized (
      select owner, lower(said) as said from written where lower(said) ~ ${keys.join("|")}
    )
    select wanted.id from wanted where exists (
      select 1 from naming
      where strpos(naming.said, wanted.key) > 0 and naming.owner is distinct from wanted.message_id
    )`.execute(database);
  return rows.map(({ id }) => id);
}

/** Whether a statement was ended by its time limit. */
function gaveUp(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "57014";
}

/** `mentionedFiles`, or null after `timeoutMs`: then nothing is known of any of them. */
async function searchWithin(
  transaction: Transaction<DatabaseSchema>,
  timeoutMs: number,
  ids: readonly string[],
  since?: Date,
): Promise<readonly string[] | null> {
  await sql`savepoint search`.execute(transaction);
  try {
    await sql`set local statement_timeout = ${sql.lit(timeoutMs)}`.execute(transaction);
    return await mentionedFiles(transaction, ids, since);
  } catch (error) {
    if (gaveUp(error)) return null;
    throw error;
  } finally {
    // Takes the time limit back as well.
    await sql`rollback to savepoint search`.execute(transaction);
    await sql`release savepoint search`.execute(transaction);
  }
}

/** Everything ever written, read beside all other work: no lock a write waits for. */
function searchEverything(
  database: Kysely<DatabaseSchema>,
  timeoutMs: number,
  ids: readonly string[],
): Promise<readonly string[] | null> {
  return database
    .transaction()
    .setAccessMode("read only")
    .execute((transaction) => searchWithin(transaction, timeoutMs, ids));
}

/** What `countWithdrawnFiles` found. Null is what it did not find out in its time, never none. */
export interface WithdrawnFilesCount {
  readonly files: number | null;
  readonly sizeBytes: number | null;
  /** When the first of them has had its time; null too when there are none (`files` is 0). */
  readonly firstDue: Date | null;
  /** How many of them, the first due, were to be looked for elsewhere. */
  readonly searched: number | null;
  /** How many of those something else names. */
  readonly named: number | null;
  /** How long that search took. */
  readonly searchMs: number | null;
  readonly totalMs: number;
}

/**
 * The files that would go in time, whatever their age today. Changes nothing. All of it has one
 * time limit, as a Home that closes waits for all of it: each statement gets what is left.
 */
export async function countWithdrawnFiles(
  database: Kysely<DatabaseSchema>,
  { limit = filesAtOnce, searchTimeoutMs = defaultSearchTimeoutMs }: WithdrawnFilesOptions = {},
): Promise<WithdrawnFilesCount> {
  const started = performance.now();
  const passed = () => Math.round(performance.now() - started);
  let count: Omit<WithdrawnFilesCount, "totalMs"> = {
    files: null,
    sizeBytes: null,
    firstDue: null,
    searched: null,
    named: null,
    searchMs: null,
  };
  const due = sql<Date>`greatest(attachments.expires_at,
    input.updated_at + ${withdrawnFileLifetimeMs}::float8 * interval '1 millisecond')`;
  try {
    await database
      .transaction()
      .setAccessMode("read only")
      .execute(async (transaction) => {
        // At least 1: PostgreSQL takes 0 for no limit.
        const limitNext = () =>
          sql`set local statement_timeout = ${sql.lit(Math.max(1, searchTimeoutMs - passed()))}`.execute(
            transaction,
          );
        await limitNext();
        const total = await withdrawnFiles(transaction)
          .clearSelect()
          .select(({ fn }) => [
            fn.countAll<string>().as("files"),
            fn.sum<string | null>("attachments.sizeBytes").as("sizeBytes"),
            fn.min<Date | null>(due).as("firstDue"),
          ])
          .executeTakeFirstOrThrow();
        count = {
          ...count,
          files: Number(total.files),
          sizeBytes: Number(total.sizeBytes ?? 0),
          firstDue: total.firstDue,
        };
        await limitNext();
        const first = await withdrawnFiles(transaction)
          .orderBy(due)
          .orderBy("attachments.id")
          .limit(limit)
          .execute();
        count = { ...count, searched: first.length };
        await limitNext();
        const before = passed();
        const named = first.length
          ? await mentionedFiles(
              transaction,
              first.map(({ id }) => id),
            )
          : [];
        count = { ...count, named: named.length, searchMs: passed() - before };
      });
  } catch (error) {
    if (!gaveUp(error)) throw error;
  }
  return { ...count, totalMs: passed() };
}

/** Marks as `deleting` up to `limit` files that went with their withdrawn message. */
export async function expireWithdrawnFiles(
  database: Kysely<DatabaseSchema>,
  { limit = filesAtOnce, searchTimeoutMs = defaultSearchTimeoutMs }: WithdrawnFilesOptions = {},
): Promise<AttachmentRow[]> {
  const now = new Date();
  const found = await dueFiles(database, now).orderBy("attachments.id").limit(limit).execute();
  if (found.length === 0) return [];
  const ids = found.map(({ id }) => id);
  const since = new Date(now.getTime() - recentMs);
  // What is not known stays, for good.
  const named = new Set((await searchEverything(database, searchTimeoutMs, ids)) ?? ids);
  return withPersonalTransaction(database, async (transaction) => {
    const still = await dueFiles(transaction, now)
      .where("attachments.id", "in", ids)
      .orderBy("attachments.id")
      .forNoKeyUpdate("attachments")
      .execute();
    // What was written while the search ran.
    const unnamed = still.flatMap(({ id }) => (named.has(id) ? [] : [id]));
    if (unnamed.length > 0)
      for (const id of (await searchWithin(transaction, recentTimeoutMs, unnamed, since)) ??
        unnamed)
        named.add(id);
    const kept = still.flatMap(({ id }) => (named.has(id) ? [id] : []));
    await keepFiles(transaction, kept);
    const gone = still.flatMap(({ id }) => (named.has(id) ? [] : [id]));
    if (gone.length === 0) return [];
    return transaction
      .updateTable("attachments")
      .set({ state: "deleting" })
      .where("id", "in", gone)
      .returningAll()
      .execute();
  });
}

/** These files have, or may have, another use: they never go with a message. The caller holds them. */
export async function keepFiles(
  transaction: Transaction<DatabaseSchema>,
  ids: readonly string[],
): Promise<void> {
  if (ids.length === 0) return;
  await transaction
    .updateTable("attachments")
    .set({ soleUse: false })
    .where("id", "in", ids)
    .execute();
}

/** The files that would go with this message, for a caller about to lock them in order. */
export async function filesOnlyIn(
  transaction: Transaction<DatabaseSchema>,
  messageId: MessageId,
): Promise<string[]> {
  const rows = await transaction
    .selectFrom("attachments")
    .select("id")
    .where("messageId", "=", messageId)
    .where("soleUse", "=", true)
    .execute();
  return rows.map(({ id }) => id);
}

/** A copy of this Home does not know what became of its files after it was made. */
export async function keepEveryFile(transaction: Transaction<DatabaseSchema>): Promise<void> {
  const rows = await transaction
    .selectFrom("attachments")
    .select("id")
    .where("soleUse", "=", true)
    .orderBy("id")
    .forNoKeyUpdate()
    .execute();
  if (rows.length > 0)
    await transaction
      .updateTable("attachments")
      .set({ soleUse: false })
      .where("soleUse", "=", true)
      .execute();
}
