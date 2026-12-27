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

export const wordSearchIndexName = "messages_conversation_search_words";
export const wordSearchMigration = "0274_message_search_words";

/** Only the function is installed during the update. Building its index is
 * the running Home's job, so the update never has to scan messages. */
export async function installMessageSearchWords(database: Kysely<unknown>) {
  await sql`
    create function message_search_text(parts jsonb) returns text
    language sql immutable strict parallel safe as $$
      select translate(coalesce(string_agg(part->>'text', ' ' order by n), ''),
        U&'\\00A0\\202F\\2018\\2019\\201C\\201D', U&'  \\0027\\0027\\0022\\0022')
      from jsonb_array_elements(
        case when jsonb_typeof(parts) = 'array' then parts else '[]'::jsonb end
      ) with ordinality as items(part,n)
      where part->>'type'='text' and jsonb_typeof(part->'text')='string'
    $$
  `.execute(database);
}

const wordSearchIndexDefinition = `on messages using gin (
  to_tsvector('simple', message_search_text(content))
) where published and kind <> 'continuation'`;

// The transactions and readers of a Home share its adapter. Keep the old
// query and index paired until the concurrent build has committed.
const ready = new WeakSet<object>();
export function searchWords(database: Kysely<DatabaseSchema>, search: string) {
  if (!ready.has(database.getExecutor().adapter)) return search;
  return search
    .replaceAll(/[\u00a0\u202f]/gu, " ")
    .replaceAll(/[‘’]/gu, "'")
    .replaceAll(/[“”]/gu, '"');
}

export function messageMatches(database: Kysely<DatabaseSchema>, search: string) {
  const vector = ready.has(database.getExecutor().adapter)
    ? sql`to_tsvector('simple', message_search_text(messages.content))`
    : sql`jsonb_to_tsvector('simple', jsonb_path_query_array(messages.content, '$[*] ? (@.type == "text").text'), '["string"]')`;
  return sql<boolean>`${vector} @@ plainto_tsquery('simple', ${searchWords(database, search)})`;
}

// A task found by name shows the original words, even while its index is building.
export const originalMessageText = sql<string>`(
  select coalesce(string_agg(part->>'text', ' ' order by n), '')
  from jsonb_array_elements(
    case when jsonb_typeof(messages.content) = 'array' then messages.content else '[]'::jsonb end
  ) with ordinality as items(part,n)
  where part->>'type'='text' and jsonb_typeof(part->'text')='string'
)`;

export function messageExcerpt(database: Kysely<DatabaseSchema>, query: string) {
  const text = ready.has(database.getExecutor().adapter)
    ? sql`message_search_text(messages.content)`
    : originalMessageText;
  return sql<string>`left(ts_headline('simple', ${text}, plainto_tsquery('simple', ${searchWords(database, query)}),
        'StartSel="", StopSel="", MaxFragments=2, MinWords=4, MaxWords=12'), 320)`;
}

async function isWhole(
  database: Kysely<DatabaseSchema>,
  name: string,
): Promise<boolean | undefined> {
  const found = await sql<{ whole: boolean }>`
    select indisvalid as whole from pg_index
    where indexrelid = to_regclass(${`public.${name}`})`.execute(database);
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
  const build = async (name: string, definition: string) => {
    const whole = await isWhole(database, name);
    if (whole || stopped) return;
    await database.connection().execute(async (connection) => {
      const own = await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(connection);
      backend = own.rows[0]!.pid;
      try {
        if (stopped) return;
        // A build that was cut off leaves an index no query uses and every write keeps up.
        if (whole === false)
          await sql`drop index concurrently ${sql.table(name)}`.execute(connection);
        if (stopped) return;
        await sql`create index concurrently ${sql.raw(name)} ${sql.raw(definition)}`.execute(
          connection,
        );
      } finally {
        backend = undefined;
      }
    });
  };
  const done = (async () => {
    await build(wordSearchIndexName, wordSearchIndexDefinition);
    if (stopped) return;
    ready.add(database.getExecutor().adapter);
    await build(messageSearchIndexName, messageSearchIndexDefinition);
  })().catch((error: unknown) => {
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
