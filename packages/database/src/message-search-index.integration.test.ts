import { sql } from "kysely";
import { expect, it } from "vitest";
import { createDatabase } from "./connection.js";
import {
  buildMessageSearchIndex,
  messageSearchIndexName,
  wordSearchIndexName,
} from "./message-search-index.js";
import { readThreadHistory, searchTaskMessages } from "./thread-history.js";
import { createStoreFixture } from "./store.integration.test-support.js";

it("builds the search index a moved Home opened without, or one a stop left unfinished", async () => {
  const { store, databaseUrl } = await createStoreFixture();
  const { database } = store;
  const state = async (name = messageSearchIndexName) =>
    (
      await sql<{ whole: boolean; oid: string }>`
        select indisvalid as whole, indexrelid::text as oid from pg_index
        where indexrelid = to_regclass(${`public.${name}`})`.execute(database)
    ).rows[0];
  const first = await state();
  expect(first?.whole).toBe(true);
  // Only the original index exists on a newly upgraded Home.
  await buildMessageSearchIndex(database).done;
  expect(await state()).toEqual(first);
  const words = await state(wordSearchIndexName);
  expect(words?.whole).toBe(true);
  // A new pool checks both indexes without replacing either.
  const next = createDatabase({ connectionString: databaseUrl });
  try {
    await buildMessageSearchIndex(next).done;
  } finally {
    await next.destroy();
  }
  expect(await state(wordSearchIndexName)).toEqual(words);
  expect(await state()).toEqual(first);

  await sql`drop index ${sql.table(messageSearchIndexName)}`.execute(database);
  await buildMessageSearchIndex(database).done;
  const second = await state();
  expect(second?.whole).toBe(true);
  expect(second?.oid).not.toBe(first?.oid);

  // As a build that was cut off leaves it.
  await sql`update pg_index set indisvalid = false where indexrelid = ${second!.oid}::oid`.execute(
    database,
  );
  await buildMessageSearchIndex(database).done;
  const third = await state();
  expect(third?.whole).toBe(true);
  expect(third?.oid).not.toBe(second?.oid);
});

it("stops building when the Home stops, and the next start finishes it", async () => {
  const { store } = await createStoreFixture();
  const { database } = store;
  await sql`drop index ${sql.table(messageSearchIndexName)}`.execute(database);
  const building = buildMessageSearchIndex(database);
  await building.stop();
  await building.done;
  const next = buildMessageSearchIndex(database);
  await next.done;
  await next.stop();
  const { rows } = await sql<{ whole: boolean }>`
    select indisvalid as whole from pg_index
    where indexrelid = to_regclass(${`public.${messageSearchIndexName}`})`.execute(database);
  expect(rows).toEqual([{ whole: true }]);
});

it("finds words across typographic quotes and spaces once the added index is ready", async () => {
  const { database, startRunFixture } = await createStoreFixture();
  const f = await startRunFixture("word-boundaries");
  const text = "“July 1958” and ‘March’ were quiet. 1969\u00a0/\u202f579.74. ‘1700–1988’";
  const [message] = (
    await sql<{ id: string }>`update messages set
    content=jsonb_build_array(jsonb_build_object('type','text','text',${text}::text))
    where thread_id=${f.thread.id} and published returning id`.execute(database)
  ).rows;
  const history = async (query: string) =>
    (
      await readThreadHistory(database, {
        threadId: f.thread.id,
        ownerId: f.userId,
        query,
      })
    )?.messages.map(({ id }) => id);
  expect(await history("quiet")).toContain(message!.id);
  await buildMessageSearchIndex(database).done;
  for (const query of [
    "July 1958",
    "“July 1958”",
    '"July 1958"',
    "March",
    "1969",
    "579.74",
    "1700–1988",
  ]) {
    expect(await history(query), query).toContain(message!.id);
    expect(
      (await searchTaskMessages(database, f.userId, query)).map(({ messageId }) => messageId),
      query,
    ).toContain(message!.id);
  }
  expect(await history("qui")).not.toContain(message!.id);
  const original = await sql`select 1 from messages where id=${message!.id}
    and jsonb_to_tsvector('simple',jsonb_path_query_array(content,'$[*] ? (@.type == "text").text'),'["string"]')
    @@ plainto_tsquery('simple','quiet')`.execute(database);
  expect(original.rows).toHaveLength(1);
  const indexes = await sql`select 1 from pg_index where indisvalid and indexrelid in
    ('messages_conversation_search'::regclass,'messages_conversation_search_words'::regclass)`.execute(
    database,
  );
  expect(indexes.rows).toHaveLength(2);
});

it("builds over old message shapes and still finds the end of a long message", async () => {
  const { database, startRunFixture } = await createStoreFixture();
  const old = await startRunFixture("legacy");
  const long = await startRunFixture("longmessage");
  await database
    .updateTable("threads")
    .set({ title: "Earlier format" })
    .where("id", "=", old.thread.id)
    .execute();
  await sql`update messages set content='{}'::jsonb
    where thread_id=${old.thread.id} and published`.execute(database);
  await sql`update messages set content=jsonb_build_array(null,
    jsonb_build_object('type', 'text', 'text', null),
    jsonb_build_object('type', 'text', 'text', repeat('quiet ', 180000) || 'lastword'))
    where thread_id=${long.thread.id} and published`.execute(database);

  const named = () => searchTaskMessages(database, old.userId, "earlier format");
  expect(await named()).toMatchObject([{ threadId: old.thread.id, excerpt: "" }]);
  await buildMessageSearchIndex(database).done;
  expect(await named()).toMatchObject([{ threadId: old.thread.id, excerpt: "" }]);
  expect(await searchTaskMessages(database, long.userId, "lastword")).toMatchObject([
    { threadId: long.thread.id },
  ]);

  const { rows } = await sql<{ text: string | null }>`
    select message_search_text(parts) as text from (values
      (null::jsonb), ('null'), ('""'), ('42'), ('false'), ('[]'), ('[{"type":"text","text":""}]')
    ) as examples(parts)`.execute(database);
  expect(rows.map((row) => row.text)).toEqual([null, "", "", "", "", "", ""]);
});
