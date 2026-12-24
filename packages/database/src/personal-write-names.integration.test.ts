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

  it("are planned once, and answer each time for the values given", async () => {
    for (let index = 0; index < 80; index++)
      expect(
        await commitPersonalMutation(database, (tx) => ask(tx, index, "asked in a write")),
      ).toBe(index);
    const runs = await prepared("asked in a write");
    expect(runs).toHaveLength(1);
    expect(runs[0]).toBeGreaterThanOrEqual(30);
    // The same words outside a write, such as in a migration, keep no plan.
    for (let index = 0; index < 5; index++) await ask(database, index, "asked in a write");
    expect(await prepared("asked in a write")).toEqual(runs);
  });

  it("stay plain when they are rare, or sent outside a write", async () => {
    for (let index = 0; index < 5; index++)
      await commitPersonalMutation(database, (tx) => ask(tx, index, "asked seldom"));
    for (let index = 0; index < 80; index++) await ask(database, index, "asked outside");
    expect(await prepared("asked seldom")).toEqual([]);
    expect(await prepared("asked outside")).toEqual([]);
  });
});
