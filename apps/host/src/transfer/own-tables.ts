import { createHash, randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OpensteerError } from "@opensteer/core";
import { companyOf, createDatabase, migrateToLatest } from "@opensteer/database";
import {
  ArchiveFormatError,
  dumpDatabase,
  postgresConnection,
  type RoomLeftOptions,
} from "@opensteer/deployment-archive";
import { Client, DatabaseError, escapeIdentifier } from "pg";
import { z } from "zod";
import { homeMigrations } from "../runtime/home-migrations.js";
import {
  notOurs,
  NotOnlyOursError,
  notOursInDump,
  largeObjects,
  openDump,
  openOwnDump,
  readSmallTables,
  restoreRows,
  type ArchivedDump,
  type Made,
  type OwnDump,
  type Tables,
} from "./archived-rows.js";
import { readDumpHere, type ReadDump } from "./dump-reader.js";

/**
 * The archive needs a newer Opensteer than this one: its database was migrated further, or made
 * by a newer PostgreSQL. What the person reads: "Update Opensteer on this computer".
 */
export class DeploymentArchiveNeedsUpdateError extends OpensteerError {
  constructor(detail: string) {
    super({
      code: "conflict",
      reason: "update-required",
      message: `Update Opensteer on this computer. ${detail}`,
    });
  }
}

/** What says how the tables of a Home are made. */
interface TablesAt {
  /** The names of the migrations that ran, whatever their order. */
  readonly migrations: readonly string[];
  /** The layout of the plugin engine's tables; null where the engine never ran. */
  readonly engine: string | null;
}

const ledger = "public kysely_migration";
const engineSettings = "plugin_engine private_pluginEngine_settings";
const ofEngine = (table: string) => table.startsWith("plugin_engine ");

interface Computer {
  readonly binDirectory: string;
  readonly databaseUrl: string;
}

/** Our tables, made by our own migrations on this computer, as a dump without a row. */
interface OwnTables extends TablesAt {
  readonly dump: string;
}

/** The same server, another database. */
function inDatabase(url: string, name: string): string {
  // A socket address may leave the host empty (`postgres://user@/db?host=/run`); URL needs one.
  const parsed = new URL(url.replace(/^(postgres(?:ql)?:\/\/(?:[^@/]*@)?)\//u, "$1localhost/"));
  parsed.pathname = `/${name}`;
  return parsed.href;
}

/**
 * Makes our tables in a database of their own beside the Home's, saves what they are made of, and
 * drops that database again. The Home's own is not touched.
 */
async function makeOwnTables(
  { binDirectory, databaseUrl }: Computer,
  folder: string,
  at: TablesAt,
  /** The engine's tables came to their layout step by step, and kept what the steps retired. */
  engineGrew: boolean,
): Promise<OwnTables> {
  const home = postgresConnection(databaseUrl).database;
  const ofHome = createHash("sha256").update(home).digest("hex");
  // Its own name for each run, begun alike for this Home.
  const begins = `opensteer_tables_${ofHome.slice(0, 16)}_`;
  const name = `${begins}${randomUUID().slice(0, 8)}`;
  const dump = join(folder, ownTablesFile);
  const server = new Client({
    connectionString: databaseUrl,
    application_name: "opensteer-own-tables",
  });
  server.on("error", () => undefined);
  await server.connect();
  try {
    // Every run holds this lock with the others. Who has it alone finds only what a power cut left.
    const lock = BigInt.asIntN(64, BigInt(`0x${ofHome.slice(16, 32)}`)).toString();
    const alone = await server.query<{ alone: boolean }>(
      "select pg_try_advisory_lock($1::bigint) as alone",
      [lock],
    );
    await server.query("select pg_advisory_lock_shared($1::bigint)", [lock]);
    if (alone.rows[0]?.alone) {
      const left = await server.query<{ name: string }>(
        "select datname as name from pg_database where starts_with(datname, $1)",
        [begins],
      );
      for (const { name: old } of left.rows)
        await server.query(`drop database if exists ${escapeIdentifier(old)} with (force)`);
      await server.query("select pg_advisory_unlock($1::bigint)", [lock]);
    }
    const drop = `drop database if exists ${name} with (force)`;
    await server.query(`create database ${name} template template0`);
    try {
      const url = inDatabase(databaseUrl, name);
      const database = createDatabase({
        applicationName: "opensteer-own-tables",
        connectionString: url,
        maxConnections: 3,
      });
      companyOf(database).set(null);
      try {
        const ran = new Set(at.migrations);
        const all = await homeMigrations.getMigrations();
        await migrateToLatest(database, {
          getMigrations: async () =>
            Object.fromEntries(Object.entries(all).filter(([migration]) => ran.has(migration))),
        });
      } finally {
        await database.destroy();
      }
      if (at.engine !== null) {
        const { createEngineTables } = await import("../plugins/engine-tables.js");
        await createEngineTables(url, engineGrew ? { grownTo: at.engine } : {});
      }
      await rm(dump, { force: true });
      await dumpDatabase({
        binDirectory,
        connection: postgresConnection(url),
        output: createWriteStream(dump, { flags: "wx", mode: 0o600 }),
        definitionsOnly: true,
      });
    } finally {
      await server.query(drop);
    }
  } finally {
    await server.end().catch(() => undefined);
  }
  return { ...at, dump };
}

export const ownTablesFile = "own-tables.dump";
const readyFile = "own-tables.json";
const ReadySchema = z.strictObject({
  migrations: z.array(z.string()),
  engine: z.string().nullable(),
});

/** The tables of a new Home of this Opensteer. */
async function newest(): Promise<TablesAt> {
  const { engineTableVersions } = await import("../plugins/engine-tables.js");
  return {
    migrations: Object.keys(await homeMigrations.getMigrations()),
    engine: engineTableVersions.at(-1)!,
  };
}

/** Makes the tables of this Opensteer in `folder`. A move from another version has no use for them. */
export async function makeNewestTables(computer: Computer, folder: string): Promise<OwnTables> {
  return makeOwnTables(computer, folder, await newest(), false);
}

/**
 * Has our tables ready in `folder` before a move needs them, while its files still travel and
 * everybody works. The folder has to belong to exactly this version of Opensteer.
 */
export async function prepareOwnTables(computer: Computer, folder: string): Promise<void> {
  await mkdir(folder, { recursive: true, mode: 0o700 });
  if (await preparedTables(folder)) return;
  const { engine, migrations } = await makeNewestTables(computer, folder);
  const next = join(folder, `${readyFile}.${randomUUID()}`);
  await writeFile(next, JSON.stringify({ migrations, engine }), { flag: "wx", mode: 0o600 });
  await rename(next, join(folder, readyFile));
}

/** What `prepareOwnTables` made in `folder`, once it had all of it. */
export async function preparedTables(folder: string): Promise<OwnTables | undefined> {
  const ready = await readFile(join(folder, readyFile), "utf8").catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    },
  );
  if (ready === null) return undefined;
  return { ...ReadySchema.parse(JSON.parse(ready)), dump: join(folder, ownTablesFile) };
}

/** Which version the archive's database is of. */
async function tablesAt(theirs: ArchivedDump): Promise<TablesAt> {
  const small = await readSmallTables(theirs, [ledger, engineSettings]);
  const migrations = (small.get(ledger) ?? []).map(({ name = "" }) => name);
  if (migrations.length === 0)
    throw new ArchiveFormatError("The archive's database is not one of an Opensteer");
  const engine = small.get(engineSettings)?.find(({ key }) => key === "version")?.value ?? null;
  return { migrations, engine };
}

/**
 * Our own tables as a Home of these migrations has them, and what of `find` has no place in them.
 * One whose engine is from before may have kept what a new one never had, which our own steps make
 * too; whoever made anything else, it was not Opensteer.
 */
async function findOwnTables(
  computer: Computer,
  folder: string,
  at: TablesAt,
  find: (ours: Made) => readonly string[],
  ready?: OwnTables,
): Promise<{ readonly ours: OwnDump; readonly others: readonly string[] }> {
  const { engineTableVersions } = await import("../plugins/engine-tables.js");
  const known = new Set(Object.keys(await homeMigrations.getMigrations()));
  const newer =
    at.migrations.find((name) => !known.has(name)) ??
    (at.engine !== null && !engineTableVersions.includes(at.engine) ? at.engine : undefined);
  if (newer !== undefined)
    throw new DeploymentArchiveNeedsUpdateError(
      `Its database was updated by a newer Opensteer (${newer.replaceAll(/[^\w.]/gu, "?").slice(0, 80)}).`,
    );
  const look = async (own: OwnTables) => {
    const opened = await openOwnDump(computer.binDirectory, own.dump);
    // The engine makes its tables when it first runs; until then the Home expects none.
    const ours: OwnDump =
      at.engine === null
        ? {
            ...opened,
            list: opened.list.filter((line) => !line.includes(" plugin_engine ")),
            tables: new Map([...opened.tables].filter(([table]) => !ofEngine(table))),
            counters: new Set([...opened.counters].filter((counter) => !ofEngine(counter))),
          }
        : opened;
    return { ours, others: find(ours) };
  };
  const newestEngine = at.engine === engineTableVersions.at(-1);
  const fits =
    ready !== undefined &&
    (at.engine === null || ready.engine === at.engine) &&
    sameNames(ready.migrations, at.migrations);
  // Ready ones may lie where nothing can be written.
  if (fits && ready.dump !== join(folder, ownTablesFile))
    await copyFile(ready.dump, join(folder, ownTablesFile));
  const found = await look(
    fits
      ? { ...ready, dump: join(folder, ownTablesFile) }
      : await makeOwnTables(computer, folder, at, !newestEngine && at.engine !== null),
  );
  if (
    !newestEngine ||
    found.others.length === 0 ||
    !found.others.every((name) => name.startsWith("plugin_engine."))
  )
    return found;
  return look(await makeOwnTables(computer, folder, at, true));
}

/** The rows are of another version than the tables they were put into. */
class OtherVersionError extends Error {}

const sameNames = (some: readonly string[], others: readonly string[]) => {
  const names = new Set(others);
  return new Set(some).size === names.size && some.every((name) => names.has(name));
};

export interface RestoredDatabase {
  /** The archive's tables with their columns, in the order the archive's own computer had them. */
  readonly tables: Tables;
  /** Makes the rest, once all rows are there: indexes, triggers and references. */
  finish(): Promise<void>;
  /** Whether the Home is still one of the migrations its tables were made by. */
  check(): Promise<void>;
}

/**
 * Restores the database of an archive into this computer's empty one: our own tables, made by our
 * own migrations up to where the archive's Home was, and the archive's rows in them.
 */
export async function restoreArchivedDatabase(
  input: Computer & {
    /** The dump's file, in a private folder that is this restore's alone. */
    readonly dump: string;
    readonly folder: string;
    /** Who takes the dump apart; this computer's own program otherwise. */
    readonly read?: ReadDump;
    /** Our tables, if they are ready or about to be. */
    readonly ready?: Promise<OwnTables | undefined>;
    readonly withoutIndexes?: readonly string[];
    readonly lz4?: boolean;
    /**
     * Empties the database again. Only where the archive says that it is of this very version: then
     * its rows go into the tables that are ready at once, and what they say of their version is read as
     * it comes in. To look it up first, all of a large dump may have to be searched.
     */
    readonly startOver?: () => Promise<void>;
    /** For tests: what the database's disk has left. */
    readonly free?: RoomLeftOptions["free"];
  },
): Promise<RestoredDatabase> {
  const theirs = await openDump(input.read ?? readDumpHere(input.binDirectory, input.dump));
  const ready = await input.ready;
  const take = async (at: TablesAt, sure: boolean) => {
    const { ours, others } = await findOwnTables(
      input,
      input.folder,
      at,
      (own) => notOursInDump(theirs, own),
      ready,
    );
    if (others.length > 0) {
      if (!sure) return undefined;
      throw new NotOnlyOursError(others);
    }
    const finish = await restoreRows({
      disk: input.folder,
      databaseUrl: input.databaseUrl,
      ours,
      theirs,
      ...(input.withoutIndexes ? { withoutIndexes: input.withoutIndexes } : {}),
      ...(input.lz4 === undefined ? {} : { lz4: input.lz4 }),
      ...(input.free ? { free: input.free } : {}),
      ...(sure
        ? {}
        : {
            rowsIn: async (client: Client, table: string) => {
              if (table === ledger && !sameNames(await readMigrations(client), at.migrations))
                throw new OtherVersionError();
              if (table === engineSettings && (await readEngineVersion(client)) !== at.engine)
                throw new OtherVersionError();
            },
          }),
    });
    return { at, finish };
  };
  let taken: Awaited<ReturnType<typeof take>>;
  if (ready && input.startOver) {
    const engine = theirs.tables.has(engineSettings) ? ready.engine : null;
    taken = await take({ migrations: ready.migrations, engine }, false).catch((error: unknown) => {
      // Rows that don't fit show it too; if it is something else, the second try says so.
      if (error instanceof OtherVersionError || error instanceof DatabaseError) return undefined;
      throw error;
    });
    if (!taken) await input.startOver();
  }
  taken ??= (await take(await tablesAt(theirs), true))!;
  const { at, finish } = taken;
  return {
    tables: theirs.tables,
    async finish() {
      await finish();
      await rm(join(input.folder, ownTablesFile), { force: true });
    },
    async check() {
      const now = await withClient(input.databaseUrl, readTablesAt);
      if (now.engine !== at.engine || !sameNames(now.migrations, at.migrations))
        throw new ArchiveFormatError("The archive's rows are not those of its own version");
    },
  };
}

/**
 * Whether this Home's database holds only what Opensteer makes: anything else could not go with it
 * to another computer. Asked before a move begins, so nobody waits for one that would be refused.
 */
export async function assertOnlyOwnTables(computer: Computer): Promise<void> {
  const folder = await mkdtemp(join(tmpdir(), "opensteer-own-tables-"));
  try {
    const [at, made] = await withClient(
      computer.databaseUrl,
      async (client) => [await readTablesAt(client), await readMade(client)] as const,
    );
    const { others } = await findOwnTables(computer, folder, at, (ours) => [
      ...notOurs(made, ours),
      ...(made.largeObjects ? [largeObjects] : []),
    ]);
    if (others.length > 0) throw new NotOnlyOursError(others);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

async function withClient<Result>(
  connectionString: string,
  ask: (client: Client) => Promise<Result>,
): Promise<Result> {
  const client = new Client({ connectionString, application_name: "opensteer-own-tables" });
  client.on("error", () => undefined);
  await client.connect();
  try {
    return await ask(client);
  } finally {
    await client.end().catch(() => undefined);
  }
}

async function readTablesAt(client: Client): Promise<TablesAt> {
  return { migrations: await readMigrations(client), engine: await readEngineVersion(client) };
}

async function readMigrations(client: Client): Promise<string[]> {
  const { rows } = await client.query<{ name: string }>("select name from public.kysely_migration");
  return rows.map(({ name }) => name);
}

async function readEngineVersion(client: Client): Promise<string | null> {
  const settings = await client.query<{ present: boolean }>(
    `select to_regclass('plugin_engine."private_pluginEngine_settings"') is not null as present`,
  );
  if (!settings.rows[0]?.present) return null;
  const { rows } = await client.query<{ value: string }>(
    `select value from plugin_engine."private_pluginEngine_settings" where key = 'version'`,
  );
  return rows[0]?.value ?? null;
}

async function readMade(client: Client): Promise<Made & { readonly largeObjects: boolean }> {
  const { rows } = await client.query<{ place: string; columns: string[] }>(`
    select n.nspname || ' ' || c.relname as place,
      array(select a.attname::text from pg_attribute a where a.attrelid = c.oid and a.attnum > 0
        and not a.attisdropped order by a.attnum) as columns
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where c.relkind in ('r', 'p', 'f', 'm') and c.relpersistence <> 't'
      and n.nspname not in ('pg_catalog', 'information_schema') and n.nspname !~ '^pg_'`);
  const counters = await client.query<{ place: string }>(
    `select schemaname || ' ' || sequencename as place from pg_sequences
      where schemaname !~ '^pg_'`,
  );
  const large = await client.query<{ any: boolean }>(
    "select exists (select from pg_largeobject_metadata) as any",
  );
  return {
    tables: new Map(rows.map(({ columns, place }) => [place, columns])),
    counters: new Set(counters.rows.map(({ place }) => place)),
    largeObjects: large.rows[0]?.any === true,
  };
}
