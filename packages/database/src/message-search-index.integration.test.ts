import { sql } from "kysely";
import { expect, it } from "vitest";
import { buildMessageSearchIndex, messageSearchIndexName } from "./message-search-index.js";
import { createStoreFixture } from "./store.integration.test-support.js";

it("builds the search index a moved Home opened without, or one a stop left unfinished", async () => {
  const { store } = await createStoreFixture();
  const { database } = store;
  const state = async () =>
    (
      await sql<{ whole: boolean; oid: string }>`
        select indisvalid as whole, indexrelid::text as oid from pg_index
        where indexrelid = to_regclass(${`public.${messageSearchIndexName}`})`.execute(database)
    ).rows[0];
  const first = await state();
  expect(first?.whole).toBe(true);
  // There and whole: nothing is built.
  await buildMessageSearchIndex(database).done;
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
