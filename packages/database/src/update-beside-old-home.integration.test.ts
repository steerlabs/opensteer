import { createId } from "@opensteer/core";
import { sql, type Kysely } from "kysely";
import { expect, it } from "vitest";
import { accountOriginMigrationName } from "./account-origin-migration.js";
import { chatTasksMigrationName } from "./chat-tasks-migration.js";
import { companyConnectionMigrationName } from "./company-connection-migration.js";
import { createDatabase } from "./connection.js";
import { withLockOrderMode } from "./lock-order-checker.test-support.js";
import {
  migrateToLatest,
  migrationProvider,
  retainedChangeBytesMigrationName,
} from "./migrations.js";
import type { DatabaseSchema } from "./schema.js";
import { createStoreFixture, pendingEvent } from "./store.integration.test-support.js";

type Fixture = Awaited<ReturnType<typeof createStoreFixture>>;
type Run = Awaited<ReturnType<Fixture["startRunFixture"]>>;

const connections = 6;
/** The last migration a released Home had when statements of a write first kept their plans. */
const released = "0262_one_plugin_system_contract";
/** Tables whose rows a Run's report reads or returns whole. */
const wholeRows = ["runs", "threads", "messages"] as const;

/** On how many of the pool's connections each table's whole-row statements are prepared. */
async function preparedOn(database: Kysely<DatabaseSchema>) {
  const all = Promise.withResolvers<void>();
  let held = 0;
  const seen = await Promise.all(
    Array.from({ length: connections }, () =>
      database.connection().execute(async (connection) => {
        if (++held === connections) all.resolve();
        await all.promise;
        const { rows } = await sql<{ statement: string }>`
          select statement from pg_prepared_statements`.execute(connection);
        return rows.map(({ statement }) => statement);
      }),
    ),
  );
  const holding = (whole: RegExp) =>
    seen.filter((statements) => statements.some((statement) => whole.test(statement))).length;
  return {
    runs: holding(/^select "runs"\.\*/),
    threads: holding(/^select "threads"\.\*/),
    messages: holding(/^insert into "messages".* returning \*$/),
  };
}

it("writes on while a newer Home, started beside it, migrates the database", async () => {
  const everything = await migrationProvider().getMigrations();
  const fixture = await createStoreFixture(async (database) => {
    await sql`drop schema public cascade; create schema public`.execute(database);
    await migrateToLatest(database, {
      getMigrations: async () =>
        Object.fromEntries(
          // This code plays the older Home: its accounts, tasks and commits need these columns.
          Object.entries(everything).filter(
            ([name]) =>
              name <= released ||
              name === accountOriginMigrationName ||
              name === chatTasksMigrationName ||
              name === retainedChangeBytesMigrationName ||
              name === companyConnectionMigrationName,
          ),
        ),
    });
  });
  const newer = createDatabase({
    connectionString: fixture.databaseUrl,
    applicationName: "newer-home",
    maxConnections: 2,
  });
  try {
    const runs: Run[] = [];
    for (const name of ["one", "two", "three", "four"])
      runs.push(await fixture.startRunFixture(`beside-${name}`));
    await sql`update provider_sessions set lease_expires_at = now() + interval '1 hour'
      where active`.execute(fixture.database);
    const next = new Map<Run, number>();
    for (const run of runs) {
      const { nextRunnerOrdinal } = await fixture.database
        .selectFrom("runs")
        .select("nextRunnerOrdinal")
        .where("id", "=", run.run.id)
        .executeTakeFirstOrThrow();
      next.set(run, Number(nextRunnerOrdinal));
    }
    /** Every agent says `count` things, one after the other; the agents all at once. */
    const say = (what: string, count: number) =>
      Promise.all(
        runs.map(async (run) => {
          for (let index = 0; index < count; index++) {
            const ordinal = next.get(run)!;
            next.set(run, ordinal + 1);
            await fixture.store.commitRunnerEvent({
              environmentId: run.environmentId,
              runnerBootId: run.runnerBootId,
              runnerId: run.runnerId,
              event: pendingEvent({
                bindingGeneration: run.bindingGeneration,
                environmentId: run.environmentId,
                runId: run.run.id,
                threadId: run.threadId,
                ordinal,
                type: "assistant.message",
                data: {
                  content: [{ type: "text", text: `${what} ${index}` }],
                  messageId: createId("message"),
                },
              } as never),
            });
          }
        }),
      );

    // The older Home has worked long enough to keep the plans of what it writes.
    await withLockOrderMode("off", () => say("before", 300));
    const prepared = await preparedOn(fixture.database);
    for (const table of wholeRows) expect(prepared[table], table).toBeGreaterThanOrEqual(2);

    // The newer Home's own start, and after it the release that adds a column to those tables.
    await migrateToLatest(newer);
    await migrateToLatest(newer, {
      getMigrations: async () => ({
        ...everything,
        "9999_next_release": {
          up: async (database: Kysely<unknown>) => {
            for (const table of wholeRows)
              await sql`alter table ${sql.table(table)} add column next_release text`.execute(
                database,
              );
          },
        },
      }),
    });
    await say("after", 8);

    for (const run of runs) {
      const said = await fixture.database
        .selectFrom("messages")
        .select(sql<string>`content->0->>'text'`.as("text"))
        .where("runId", "=", run.run.id)
        .where("kind", "=", "assistant")
        .orderBy("sequence")
        .execute();
      expect(said.map(({ text }) => text).filter((text) => text.startsWith("after"))).toEqual(
        Array.from({ length: 8 }, (_, index) => `after ${index}`),
      );
      expect(said).toHaveLength(308);
      const { nextRunnerOrdinal } = await fixture.database
        .selectFrom("runs")
        .select("nextRunnerOrdinal")
        .where("id", "=", run.run.id)
        .executeTakeFirstOrThrow();
      expect(Number(nextRunnerOrdinal)).toBe(next.get(run));
    }
  } finally {
    await newer.destroy();
    await fixture.close();
  }
}, 120_000);
