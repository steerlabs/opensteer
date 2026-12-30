import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { migrateToLatest } from "@opensteer/database";
import { createStoreFixture } from "@opensteer/database/test-support/store";
import { sql } from "kysely";
import { afterEach, expect, it } from "vitest";
import { createEngineTables, engineTableVersions } from "../plugins/engine-tables.js";
import { homeMigrations } from "../runtime/home-migrations.js";
import { readDumpHere } from "./dump-reader.js";
import {
  assertOnlyOwnTables,
  preparedTables,
  prepareOwnTables,
  restoreArchivedDatabase,
} from "./own-tables.js";
import {
  closeAll,
  contents,
  dumpOf,
  emptyDatabase,
  firstEngine,
  folder,
} from "./own-tables.test-support.js";
import { postgresTools } from "./postgres-tools.test-support.js";

const wholeLoopMs = 300_000;

afterEach(closeAll);

it.each([
  ["a new Home", null],
  ["a Home whose plugin engine ran", {}],
  ["a Home whose plugin engine is from when archives began", { grownTo: firstEngine }],
  [
    "a Home whose plugin engine kept what its steps retired",
    { grownTo: engineTableVersions.at(-1)! },
  ],
] as const)(
  "brings in all of %s",
  async (_home, engine) => {
    const work = await folder();
    const binDirectory = await postgresTools(work);
    const fixture = await createStoreFixture();
    await fixture.startRunFixture("own-tables");
    const source = fixture.database;
    if (engine) {
      await createEngineTables(fixture.databaseUrl, engine);
      await sql`insert into plugin_engine.plugin_engine_providers (id, definition)
        values ('service', ${JSON.stringify({ name: "a tab\t, a back\\slash and \\." })})`.execute(
        source,
      );
      await sql`insert into plugin_engine.opensteer_resource_creations (owner, key, kind, result)
        values ('personal', 'one', 'plugin', '{}')`.execute(source);
    }
    // What a COPY has to write in another way, and what looks like its end.
    for (const [at, value] of [
      "\\.",
      "a\tb\nc\r\\N",
      "",
      "é 😀 \u2028",
      "x".repeat(20_000),
    ].entries())
      await sql`insert into auth_rate_limits (id, key, count, last_request)
        values (${`row ${at}`}, ${value}, ${at}, 1)`.execute(source);
    const target = await emptyDatabase();
    const computer = { binDirectory, databaseUrl: target.url };

    const tables = join(work, "tables");
    let began = performance.now();
    await prepareOwnTables(computer, tables);
    const prepared = performance.now() - began;
    const dump = await dumpOf(fixture.databaseUrl, work, binDirectory);
    const into = join(work, "into");
    await mkdir(into);
    began = performance.now();
    const restored = await restoreArchivedDatabase({
      ...computer,
      dump,
      folder: into,
      ready: preparedTables(tables),
    });
    // For whoever measures a move: only the second number is part of its pause.
    console.info(
      `own tables made in ${Math.round(prepared)} ms, rows in after ${Math.round(performance.now() - began)} ms`,
    );
    await restored.finish();
    await restored.check();
    expect(await contents(target.database)).toEqual(await contents(source));
    // The database the tables were made in is gone again.
    const { rows } = await sql<{ count: number }>`select count(*)::int as count from pg_database
      where starts_with(datname, 'opensteer_tables_'
        || left(encode(sha256(current_database()::text::bytea), 'hex'), 16))`.execute(
      target.database,
    );
    expect(rows).toEqual([{ count: 0 }]);
    // And the Home takes its steps from there.
    await migrateToLatest(target.database, homeMigrations);
    await assertOnlyOwnTables({ binDirectory, databaseUrl: fixture.databaseUrl });
  },
  wholeLoopMs,
);

it.each([
  ["of this very version", {}, 0],
  ["whose engine is of another", { grownTo: firstEngine }, 1],
] as const)(
  "reads the rows of a Home %s without searching for its version first",
  async (_home, engine, timesStartedOver) => {
    const work = await folder();
    const binDirectory = await postgresTools(work);
    const fixture = await createStoreFixture();
    await fixture.startRunFixture("own-tables");
    await createEngineTables(fixture.databaseUrl, engine);
    const target = await emptyDatabase();
    const computer = { binDirectory, databaseUrl: target.url };
    const tables = join(work, "tables");
    await prepareOwnTables(computer, tables);
    const dump = await dumpOf(fixture.databaseUrl, work, binDirectory);
    const read = readDumpHere(binDirectory, dump);
    const parts: string[] = [];
    let startedOver = 0;
    const restored = await restoreArchivedDatabase({
      ...computer,
      dump,
      folder: work,
      ready: preparedTables(tables),
      read: (part, ...rest) => {
        parts.push(part);
        return read(part, ...rest);
      },
      startOver: async () => {
        startedOver += 1;
        await sql`drop schema if exists plugin_engine cascade; drop schema public cascade;
          create schema public`.execute(target.database);
      },
    });
    await restored.finish();
    await restored.check();
    expect(startedOver).toBe(timesStartedOver);
    if (startedOver === 0) expect(parts).toEqual(["list", "definitions", "rows"]);
    expect(await contents(target.database)).toEqual(await contents(fixture.database));
  },
  wholeLoopMs,
);
