import { sql, type Kysely } from "kysely";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabase } from "./connection.js";
import { commitPersonalMutation } from "./personal-mutation.js";
import type { DatabaseSchema } from "./schema.js";
import { createStoreFixture } from "./store.integration.test-support.js";
import { ownTestDatabaseProducer } from "./test-database.test-support.js";

describe("statements a Personal write sends often", () => {
  let fixture: Awaited<ReturnType<typeof createStoreFixture>>;
  let database: Kysely<DatabaseSchema>;
  beforeAll(async () => {
    fixture = await createStoreFixture();
    await fixture.createRunFixture("write-names");
    // One server connection, so what it holds prepared is what these writes prepared.
    ({ database } = await ownTestDatabaseProducer(fixture.databaseUrl, async () => {
      const pool = new Pool({ connectionString: fixture.databaseUrl, max: 1 });
      const database = createDatabase({ connectionString: fixture.databaseUrl }, pool);
      return { database, close: () => database.destroy() };
    }));
  });
  afterAll(() => fixture.close());

  const prepared = async (marker: string) =>
    (
      await sql<{ runs: number }>`
        select (generic_plans + custom_plans)::int as runs from pg_prepared_statements
        where statement like ${`%${marker}%`}
      `.execute(database)
    ).rows.map(({ runs }) => runs);

  const ask = (db: Kysely<DatabaseSchema>, value: number, marker: string) =>
    sql<{ value: number }>`select ${value}::int as value, ${sql.lit(marker)} as marker`
      .execute(db)
      .then(({ rows }) => rows[0]?.value);

  const often = 1_100;
  /** So many sends, spread over a few writes. */
  const sendInWrites = async (marker: string, times: number) => {
    for (let sent = 0; sent < times; sent += 100)
      await commitPersonalMutation(database, async (tx) => {
        for (let index = sent; index < Math.min(sent + 100, times); index++)
          expect(await ask(tx, index, marker)).toBe(index);
      });
  };

  it("leave the few places to the most frequent, also after 100 tasks started at once", async () => {
    // One start sends about 150 statements once; a Run's reports send a dozen all the time.
    for (let statement = 0; statement < 60; statement++)
      await sendInWrites(`of a start ${statement} `, 100);
    await sendInWrites("of every report", often);
    expect(await prepared("of every report")).toHaveLength(1);
    expect(await prepared("of a start")).toEqual([]);
  });

  it("are planned once, and answer each time for the values given", async () => {
    await sendInWrites("asked in a write", often);
    const runs = await prepared("asked in a write");
    expect(runs).toHaveLength(1);
    expect(runs[0]).toBeGreaterThanOrEqual(100);
    // The same words outside a write, such as in a migration, keep no plan.
    for (let index = 0; index < 5; index++) await ask(database, index, "asked in a write");
    expect(await prepared("asked in a write")).toEqual(runs);
  });

  it("are planned anew when another process changed the schema under them", async () => {
    await sql`create table names_probe (first int)`.execute(database);
    await sql`insert into names_probe values (1)`.execute(database);
    const read = (tx: Kysely<DatabaseSchema>) =>
      sql<{ first: number; second?: number }>`select * from names_probe`.execute(tx);
    for (let sent = 0; sent < often; sent += 100)
      await commitPersonalMutation(database, async (tx) => {
        for (let index = 0; index < 100; index++) await read(tx);
      });
    expect(await prepared("names_probe")).toHaveLength(1);
    // A newer Host migrates while this one still runs.
    await sql`alter table names_probe add column second int default 2`.execute(fixture.database);
    for (let write = 0; write < 3; write++)
      expect((await commitPersonalMutation(database, read)).rows).toEqual([
        { first: 1, second: 2 },
      ]);
  });

  it("stay plain in a write that cannot run again, for what it sent may have left", async () => {
    for (let write = 0; write < 12; write++)
      await commitPersonalMutation(
        database,
        async (tx) => {
          for (let index = 0; index < 100; index++) await ask(tx, index, "asked only once");
        },
        undefined,
        "non-retrying",
      );
    expect(await prepared("asked only once")).toEqual([]);
  });

  it("stay plain when they are rare, or sent outside a write", async () => {
    for (let index = 0; index < 5; index++)
      await commitPersonalMutation(database, (tx) => ask(tx, index, "asked seldom"));
    for (let index = 0; index < 80; index++) await ask(database, index, "asked outside");
    expect(await prepared("asked seldom")).toEqual([]);
    expect(await prepared("asked outside")).toEqual([]);
  });
});
