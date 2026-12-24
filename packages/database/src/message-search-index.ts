import { sql, type Kysely } from "kysely";
import type { DatabaseSchema } from "./schema.js";

/**
 * The index behind searching what was said in every task. Building it takes longer than restoring
 * everything else, and only a search misses it: a Home that moved opens without it and builds it
 * while it runs. Until then a search reads every message.
 */
export const messageSearchIndexName = "messages_conversation_search";
export const messageSearchIndexDefinition = `on messages using gin (
  jsonb_to_tsvector('simple', jsonb_path_query_array(content, '$[*] ? (@.type == "text").text'), '["string"]')
) where published and kind <> 'continuation'`;

async function isWhole(database: Kysely<DatabaseSchema>): Promise<boolean | undefined> {
  const found = await sql<{ whole: boolean }>`
    select indisvalid as whole from pg_index
    where indexrelid = to_regclass(${`public.${messageSearchIndexName}`})`.execute(database);
  return found.rows[0]?.whole;
}

/**
 * Builds the index if this database is without it, or was stopped while building it. Work goes on
 * meanwhile. `stop` ends the building; the next start of the Home begins it again.
 */
export function buildMessageSearchIndex(database: Kysely<DatabaseSchema>): {
  readonly done: Promise<void>;
  stop(): Promise<void>;
} {
  let stopped = false;
  let backend: number | undefined;
  const build = async () => {
    const whole = await isWhole(database);
    if (whole || stopped) return;
    await database.connection().execute(async (connection) => {
      const own = await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(connection);
      backend = own.rows[0]!.pid;
      try {
        if (stopped) return;
        // A build that was cut off leaves an index no query uses and every write keeps up.
        if (whole === false)
          await sql`drop index concurrently ${sql.table(messageSearchIndexName)}`.execute(
            connection,
          );
        if (stopped) return;
        await sql`create index concurrently ${sql.raw(messageSearchIndexName)} ${sql.raw(messageSearchIndexDefinition)}`.execute(
          connection,
        );
      } finally {
        backend = undefined;
      }
    });
  };
  const done = build().catch((error: unknown) => {
    if (!stopped) throw error;
  });
  return {
    done,
    async stop() {
      stopped = true;
      if (backend !== undefined)
        await sql`select pg_cancel_backend(${backend})`.execute(database).catch(() => undefined);
      await done.catch(() => undefined);
    },
  };
}
