import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSchema } from "@opensteer/database";
import { createDatabase } from "@opensteer/database/connection";
import { ofNoCompany } from "@opensteer/database/test-support/company";
import { cloneTestDatabase } from "@opensteer/database/test-support/database";
import { dumpDatabase, postgresConnection } from "@opensteer/deployment-archive";
import { sql, type Kysely } from "kysely";
import { homeMigrations } from "../runtime/home-migrations.js";

/** The first version that could write an archive; its Homes came there from 0046 or 0.1.808. */
export const firstArchive = "0154_deployment_transfer";
/** The layout the engine's tables had when archives began. */
export const firstEngine = "4.0.17";

/** What a test opened. Each file that uses this ends it itself: `afterEach(closeAll)`. */
export const closing: (() => Promise<unknown>)[] = [];
export async function closeAll(): Promise<void> {
  for (const close of closing.splice(0).reverse()) await close().catch(() => undefined);
}

export async function emptyDatabase() {
  const clone = await cloneTestDatabase("host");
  closing.push(() => clone.drop());
  const database = ofNoCompany(createDatabase({ connectionString: clone.url, maxConnections: 3 }));
  closing.push(() => database.destroy());
  await sql`drop schema public cascade; create schema public`.execute(database);
  return { url: clone.url, database };
}

export async function folder(): Promise<string> {
  const path = await realpath(await mkdtemp(join(tmpdir(), "opensteer-own-tables-test-")));
  closing.push(() => rm(path, { recursive: true, force: true }));
  return path;
}

/** This Opensteer as it was at one of its migrations. */
export const upTo = (last: string) => ({
  getMigrations: async () =>
    Object.fromEntries(
      Object.entries(await homeMigrations.getMigrations()).filter(([name]) => name <= last),
    ),
});

/** Every table's columns; their order differs with the steps that made them. */
export async function shape(database: Kysely<DatabaseSchema>): Promise<string[]> {
  const { rows } = await sql<{ line: string }>`
    select n.nspname || '.' || c.relname || '.' || a.attname || ' '
      || format_type(a.atttypid, a.atttypmod) || ' '
      || a.attgenerated::text || a.attidentity::text as line
    from pg_attribute a join pg_class c on c.oid = a.attrelid
    join pg_namespace n on n.oid = c.relnamespace
    where c.relkind = 'r' and n.nspname in ('public', 'plugin_engine')
      and a.attnum > 0 and not a.attisdropped`.execute(database);
  return rows.map(({ line }) => line).sort();
}

/** Every row of every table, and every counter. */
export async function contents(database: Kysely<DatabaseSchema>): Promise<Record<string, unknown>> {
  const { rows: tables } = await sql<{ name: string }>`
    select format('%I.%I', n.nspname, c.relname) as name from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where c.relkind = 'r' and n.nspname in ('public', 'plugin_engine') order by 1`.execute(
    database,
  );
  const all: Record<string, unknown> = {};
  for (const { name } of tables) {
    const { rows } = await sql
      .raw<{ row: string }>(`select to_jsonb(t)::text as row from ${name} t order by 1`)
      .execute(database);
    all[name] = rows.map(({ row }) => row);
  }
  const { rows: counters } = await sql<{ name: string }>`
    select format('%I.%I', schemaname, sequencename) as name from pg_sequences order by 1`.execute(
    database,
  );
  for (const { name } of counters)
    all[name] = (
      await sql.raw(`select last_value::text, is_called from ${name}`).execute(database)
    ).rows;
  return all;
}

export async function dumpOf(url: string, work: string, binDirectory: string): Promise<string> {
  const dump = join(work, `${randomUUID()}.dump`);
  await dumpDatabase({
    binDirectory,
    connection: postgresConnection(url),
    output: createWriteStream(dump),
  });
  return dump;
}
