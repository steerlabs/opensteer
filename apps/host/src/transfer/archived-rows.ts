import { once } from "node:events";
import { PassThrough, type Duplex } from "node:stream";
import { OpensteerError } from "@opensteer/core";
import {
  ArchiveFormatError,
  postgresConnection,
  restoreOwnDefinitions,
  RoomLeft,
  type RoomLeftOptions,
} from "@opensteer/deployment-archive";
import { Client, escapeIdentifier } from "pg";
import { dumpText, readDumpHere, type ReadDump } from "./dump-reader.js";

/**
 * An archive's database comes in as rows. The tables are made here, by this Opensteer's own
 * migrations (`own-tables.ts`); `pg_restore` prints the rows, and each table's go into our own `COPY`.
 */

/** `schema table`, as a dump's list has them, and the table's columns in their order. */
export type Tables = ReadonlyMap<string, readonly string[]>;

const identifier = String.raw`("(?:[^"]|"")+"|[a-z_][a-z0-9_$]*)`;
const tableBegins = new RegExp(
  String.raw`^CREATE (?:UNLOGGED )?TABLE ${identifier}\.${identifier} \($`,
  "u",
);
const columnLine = new RegExp(`^ {4}${identifier} `, "u");
const copyLine = new RegExp(
  String.raw`^COPY ${identifier}\.${identifier} \((${identifier}(?:, ${identifier})*)\) FROM stdin;$`,
  "u",
);
const copyColumns = new RegExp(`${identifier}(?:, |$)`, "gu");
const counterLine = /^SELECT pg_catalog\.setval\('((?:[^']|'')+)', (-?\d{1,19}), (true|false)\);$/u;
const counterName = new RegExp(String.raw`^${identifier}\.${identifier}$`, "u");

/** A name as it is, without the quotes SQL needs around some. */
const plain = (name: string) =>
  name.startsWith('"') ? name.slice(1, -1).replaceAll('""', '"') : name;
const place = (schema: string, name: string) => `${plain(schema)} ${plain(name)}`;

/** The tables that the definitions of a dump would make. A line of an expression is no column. */
export function tablesIn(definitions: string): Tables {
  const tables = new Map<string, string[]>();
  let columns: string[] | undefined;
  for (const line of definitions.split("\n")) {
    if (columns === undefined) {
      const table = tableBegins.exec(line);
      if (table) tables.set(place(table[1]!, table[2]!), (columns = []));
    } else if (line.startsWith(")")) columns = undefined;
    else {
      const column = columnLine.exec(line);
      if (column) columns.push(plain(column[1]!));
    }
  }
  return tables;
}

/** What holds rows or bytes in a dump, by the word its list has for it. */
const holdsRows =
  /^\d+; \d+ \d+ (TABLE DATA|TABLE ATTACH|TABLE|FOREIGN TABLE|MATERIALIZED VIEW DATA|MATERIALIZED VIEW|SEQUENCE SET|SEQUENCE OWNED BY|SEQUENCE|BLOB METADATA|BLOB COMMENTS|BLOBS|BLOB|LARGE OBJECTS?) (.*)$/u;

/** One line of a dump's list: a word, a schema, a name and an owner. Our names have no space. */
function entry(line: string) {
  const found = holdsRows.exec(line);
  if (!found) return null;
  const words = found[2]!.split(" ");
  return { kind: found[1]!, place: words.length === 3 ? `${words[0]} ${words[1]}` : found[2]! };
}

/** Bytes that belong to no table. */
export const largeObjects = "large objects";

/** What a database is made of, as far as a move is concerned. */
export interface Made {
  readonly tables: Tables;
  /** Counters, by `schema name`. */
  readonly counters: ReadonlySet<string>;
}

/** What `ours` has not: whole tables, columns of one, or counters. */
export function notOurs(theirs: Made, ours: Made): string[] {
  const others: string[] = [];
  const named = (place: string) => place.replace(" ", ".");
  for (const [table, columns] of theirs.tables) {
    const own = ours.tables.get(table);
    if (!own) others.push(named(table));
    else
      for (const column of columns)
        if (!own.includes(column)) others.push(`${named(table)}.${column}`);
  }
  for (const counter of theirs.counters)
    if (!ours.counters.has(counter)) others.push(named(counter));
  return others;
}

/** The database has something that Opensteer didn't make. Nothing of it was taken in. */
export class NotOnlyOursError extends OpensteerError {
  constructor(others: readonly string[]) {
    const names = others
      .slice(0, 3)
      .map((name) => name.replaceAll(/[^\x20-\x7e]/gu, "?").slice(0, 80))
      .join(", ");
    super({
      code: "conflict",
      message: `Opensteer can't move: its database has something Opensteer didn't make (${names}${
        others.length > 3 ? ` and ${others.length - 3} more` : ""
      }). It stays where it is and goes on working.`,
    });
    this.name = "NotOnlyOursError";
  }
}

/** A dump that was looked into. */
export interface ArchivedDump extends Made {
  readonly read: ReadDump;
  readonly list: readonly string[];
}

/** One of our own tables, made on this computer. */
export interface OwnDump extends ArchivedDump {
  readonly binDirectory: string;
  readonly dump: string;
}

/** Looks into a dump. No server is asked. */
export async function openDump(read: ReadDump): Promise<ArchivedDump> {
  const list = (await dumpText(read, "list", []))
    .split("\n")
    .filter((line) => line !== "" && !line.startsWith(";"));
  const of = (kind: string) => list.filter((line) => entry(line)?.kind === kind);
  // Only the tables: a function's text or a comment can look like one.
  const tables = of("TABLE");
  return {
    read,
    list,
    tables: tables.length === 0 ? new Map() : tablesIn(await dumpText(read, "definitions", tables)),
    counters: new Set(of("SEQUENCE").map((line) => entry(line)!.place)),
  };
}

export async function openOwnDump(binDirectory: string, dump: string): Promise<OwnDump> {
  return { ...(await openDump(readDumpHere(binDirectory, dump))), binDirectory, dump };
}

/** What of a dump has no place in our tables. */
export function notOursInDump(theirs: ArchivedDump, ours: Made): string[] {
  const others = new Set(notOurs(theirs, ours));
  for (const line of theirs.list) {
    const found = entry(line);
    if (!found) continue;
    const { kind, place } = found;
    if (kind.startsWith("BLOB") || kind.startsWith("LARGE")) others.add(largeObjects);
    else if (kind === "SEQUENCE" || kind === "SEQUENCE SET") {
      if (!ours.counters.has(place)) others.add(place.replace(" ", "."));
    } else if (kind === "SEQUENCE OWNED BY") continue;
    else if ((kind !== "TABLE" && kind !== "TABLE DATA") || !ours.tables.has(place))
      others.add(place.replace(" ", "."));
  }
  return [...others];
}

/** The rows of a few small tables of a dump: each a value for every column, by its name. */
export async function readSmallTables(
  from: ArchivedDump,
  tables: readonly string[],
): Promise<ReadonlyMap<string, readonly Readonly<Record<string, string>>[]>> {
  const read = new Map<string, Record<string, string>[]>();
  const entries = from.list.filter((line) => {
    const found = entry(line);
    return found?.kind === "TABLE DATA" && tables.includes(found.place);
  });
  if (entries.length === 0) return read;
  await readScript(from, entries, async (script) => {
    for (let line = await script.line(); line !== null; line = await script.line()) {
      const copy = readCopyLine(line);
      if (!copy) continue;
      if (!tables.includes(copy.table) || read.has(copy.table))
        throw new ArchiveFormatError(`The rows of ${copy.table} come where others were asked for`);
      const pieces: Buffer[] = [];
      let bytes = 0;
      for await (const piece of script.rows()) {
        bytes += piece.byteLength;
        if (bytes > smallTableBytes) throw new ArchiveFormatError(`${copy.table} is too large`);
        pieces.push(piece);
      }
      const rows = Buffer.concat(pieces).toString("utf8").split("\n").slice(0, -1);
      read.set(
        copy.table,
        rows.map((row) => {
          const values = row.split("\t");
          return Object.fromEntries(copy.columns.map((column, at) => [column, values[at] ?? ""]));
        }),
      );
    }
  });
  return read;
}
const smallTableBytes = 4 * 1024 * 1024;

export interface RestoreRowsInput {
  readonly databaseUrl: string;
  readonly theirs: ArchivedDump;
  /** A dump of our own tables without a row, made on this computer (`own-tables.ts`). */
  readonly ours: OwnDump;
  /** A folder on the disk the database is on. */
  readonly disk: string;
  /** Indexes of the public schema to leave for later, by name. */
  readonly withoutIndexes?: readonly string[];
  /** This server can compress large values with LZ4, which restores them twice as fast. */
  readonly lz4?: boolean;
  /** Hears of each table (`schema table`) once its rows are in, in the same transaction. */
  readonly rowsIn?: (client: Client, table: string) => Promise<void>;
  /** For tests: what the database's disk has left. */
  readonly free?: RoomLeftOptions["free"];
}

/** A row takes more in a table than in a dump. */
const lookAtDiskEvery = 1024 * 1024;

/**
 * Makes our own tables in an empty database, puts the dump's rows in, and says how to make the rest.
 * It is the order a restore has, so no trigger runs and no index slows the rows. They come in one
 * transaction; what a failure leaves is the adoption's to discard.
 *
 * Every row then has its key, by which a look at the source that came after the dump finds it
 * (`applyDatabaseLook`). What is made by the function this returns comes after the looks: indexes,
 * triggers and references, so that each row there is by then is checked, whichever way it came.
 */
export async function restoreRows(input: RestoreRowsInput): Promise<() => Promise<void>> {
  const { disk, ours, theirs } = input;
  const others = notOursInDump(theirs, ours);
  if (others.length > 0) throw new NotOnlyOursError(others);
  const left = (input.withoutIndexes ?? []).map((name) => ` INDEX public ${name} `);
  const room = new RoomLeft({
    everyBytes: lookAtDiskEvery,
    ...(input.free ? { free: input.free } : {}),
  });
  const make = (section: "pre-data" | "post-data", wanted: (line: string) => boolean) =>
    // Indexes can take more than the rows, and only the server knows how much.
    room.during(disk, (signal) =>
      restoreOwnDefinitions({
        binDirectory: ours.binDirectory,
        connection: postgresConnection(input.databaseUrl),
        dump: ours.dump,
        section,
        entries: ours.list.filter(wanted),
        signal,
      }),
    );
  await make("pre-data", () => true);
  await copyRows(input, room);
  await make("post-data", isKey);
  return () =>
    make("post-data", (line) => !isKey(line) && !left.some((index) => line.includes(index)));
}

/** A primary key or another unique one; a reference is an "FK CONSTRAINT". */
const isKey = (line: string) => /^\d+; \d+ \d+ CONSTRAINT /u.test(line);

async function copyRows(
  { databaseUrl, disk, lz4, rowsIn, theirs }: RestoreRowsInput,
  room: RoomLeft,
): Promise<void> {
  const client = new Client({
    connectionString: databaseUrl,
    application_name: "opensteer-database-rows",
  });
  // A connection that is lost while nothing is asked: the next question says so.
  client.on("error", () => undefined);
  await client.connect();
  try {
    await client.query(`set search_path = pg_catalog; set client_encoding = 'UTF8';
      set statement_timeout = 0; set lock_timeout = 0; set idle_in_transaction_session_timeout = 0;
      set synchronous_commit = off;
      ${lz4 ? "set default_toast_compression = lz4;" : ""}`);
    const own = await readOwn(client);
    const entries = theirs.list.filter((line) =>
      ["TABLE DATA", "SEQUENCE SET"].includes(entry(line)?.kind ?? ""),
    );
    let at = 0;
    /** What is printed has to be what was asked for, each once and in its order. */
    const isNow = (kind?: string, what?: string) => {
      const next = entry(entries[at] ?? "");
      if (next?.kind === kind && next?.place === what) at += 1;
      // A table left out would be gone for good, and nobody would know.
      else if (next)
        throw new ArchiveFormatError(
          `The archive's database does not hold the rows of ${next.place.replace(" ", ".")} that it lists`,
        );
      else throw new ArchiveFormatError("The archive's database holds rows that it does not list");
    };
    await client.query("begin");
    await readScript(theirs, entries, async (script) => {
      for (let line = await script.line(); line !== null; line = await script.line()) {
        const copy = readCopyLine(line);
        if (copy) {
          const columns = own.tables.get(copy.table);
          isNow("TABLE DATA", copy.table);
          if (!columns || copy.columns.some((name) => !columns.has(name)))
            throw new ArchiveFormatError(`The rows of ${copy.table} are not those of our table`);
          const table = sqlName(copy.table);
          // Emptied in this same transaction, a table's rows need no second writing to the log.
          await client.query(`truncate ${table}`);
          await copyIn(
            client,
            `copy ${table} (${copy.columns.map(escapeIdentifier).join(", ")}) from stdin`,
            counted(script.rows(), (bytes) => room.take(bytes, disk)),
          );
          await rowsIn?.(client, copy.table);
          continue;
        }
        const counter = counterLine.exec(line);
        if (!counter) continue;
        const name = counterName.exec(counter[1]!.replaceAll("''", "'"));
        const which = name ? place(name[1]!, name[2]!) : "";
        isNow("SEQUENCE SET", which);
        if (!own.counters.has(which))
          throw new ArchiveFormatError("The archive sets a counter that is not ours");
        await client.query("select setval($1::regclass, $2::bigint, $3)", [
          sqlName(which),
          counter[2],
          counter[3] === "true",
        ]);
      }
    });
    // Nothing more was printed, so nothing more may be listed.
    isNow();
    await client.query("commit");
  } finally {
    await client.end().catch(() => undefined);
  }
}

const sqlName = (table: string) => table.split(" ").map(escapeIdentifier).join(".");

/** Our tables with the columns a row is written by, and our counters. */
async function readOwn(client: Client) {
  const tables = await client.query<{ place: string; columns: string[] }>(`
    select n.nspname || ' ' || c.relname as place,
      array(select a.attname::text from pg_attribute a where a.attrelid = c.oid and a.attnum > 0
        and not a.attisdropped and a.attgenerated = '') as columns
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where c.relkind = 'r' and n.nspname not in ('pg_catalog', 'information_schema')`);
  const counters = await client.query<{ place: string }>(
    "select schemaname || ' ' || sequencename as place from pg_sequences",
  );
  return {
    tables: new Map(tables.rows.map(({ columns, place }) => [place, new Set(columns)])),
    counters: new Set(counters.rows.map(({ place }) => place)),
  };
}

function readCopyLine(line: string) {
  const copy = copyLine.exec(line);
  if (!copy) return null;
  return {
    table: place(copy[1]!, copy[2]!),
    columns: [...copy[3]!.matchAll(copyColumns)].map(([, name]) => plain(name!)),
  };
}

/** Has `pg_restore` print these entries, and reads what it prints. */
async function readScript(
  from: ArchivedDump,
  entries: readonly string[],
  read: (script: DumpScript) => Promise<void>,
): Promise<void> {
  const output = new PassThrough({ highWaterMark: 1024 * 1024 });
  const stop = new AbortController();
  const printing = from.read("rows", entries, output, stop.signal);
  let failed: unknown;
  printing.catch((error: unknown) => {
    if (!stop.signal.aborted) failed = error;
  });
  const script = new DumpScript(output);
  try {
    await read(script);
    await printing;
  } catch (error) {
    // Where the tool itself failed, its own words say more than the script it cut off.
    if (script.ended) await printing;
    stop.abort(error);
    await printing.catch(() => undefined);
    // Where the printing failed by itself, the script only broke off.
    throw failed ?? error;
  }
}

const endOfRows = Buffer.from("\\.\n");
const lineAndEndOfRows = Buffer.from("\n\\.\n");
const longestLine = 1024 * 1024;
/** What may be said beside the rows: a Home's own script has a few hundred kilobytes of it. */
const maximumBesideRows = 64 * 1024 * 1024;

/** A script of `pg_restore`: lines, and after a `COPY` the rows as they are, up to their end. */
export class DumpScript {
  readonly #source: AsyncIterator<Buffer>;
  #pending: Buffer = Buffer.alloc(0);
  #ended = false;
  #besideRows = 0;

  constructor(source: AsyncIterable<Buffer>) {
    this.#source = source[Symbol.asyncIterator]();
  }

  /** Whether all of it was read. */
  get ended(): boolean {
    return this.#ended;
  }

  /** The next line, or null at the end. */
  async line(): Promise<string | null> {
    let from = 0;
    for (;;) {
      const end = this.#pending.indexOf(10, from);
      if (end !== -1) {
        const line = this.#pending.toString("utf8", 0, end);
        this.#besideRows += end + 1;
        if (this.#besideRows > maximumBesideRows)
          throw new ArchiveFormatError("The archive's database says too much beside its rows");
        this.#pending = this.#pending.subarray(end + 1);
        return line;
      }
      from = this.#pending.byteLength;
      if (from > longestLine) throw new ArchiveFormatError("A line of the database is too long");
      if (!(await this.#more())) return null;
    }
  }

  /** The rows after a `COPY`, in pieces of any size. */
  async *rows(): AsyncGenerator<Buffer> {
    // Whether what is pending begins a line.
    let begins = true;
    for (;;) {
      if (begins && this.#pending.byteLength < endOfRows.byteLength && (await this.#more()))
        continue;
      if (begins && this.#pending.subarray(0, endOfRows.byteLength).equals(endOfRows)) {
        this.#pending = this.#pending.subarray(endOfRows.byteLength);
        return;
      }
      const end = this.#pending.indexOf(lineAndEndOfRows);
      if (end !== -1) {
        const last = this.#pending.subarray(0, end + 1);
        this.#pending = this.#pending.subarray(end + lineAndEndOfRows.byteLength);
        yield last;
        return;
      }
      // The end may be cut in two: what could begin it waits for what follows.
      const whole = this.#pending.byteLength - endOfRows.byteLength;
      if (whole > 0) {
        const piece = this.#pending.subarray(0, whole);
        this.#pending = this.#pending.subarray(whole);
        begins = piece.at(-1) === 10;
        yield piece;
      }
      if (!(await this.#more())) throw new ArchiveFormatError("The archive's rows were cut off");
    }
  }

  async #more(): Promise<boolean> {
    if (this.#ended) return false;
    const next = await this.#source.next();
    if (next.done) {
      this.#ended = true;
      return false;
    }
    this.#pending =
      this.#pending.byteLength === 0 ? next.value : Buffer.concat([this.#pending, next.value]);
    return true;
  }
}

async function* counted(
  rows: AsyncIterable<Buffer>,
  take: (bytes: number) => Promise<void>,
): AsyncGenerator<Buffer> {
  for await (const piece of rows) {
    await take(piece.byteLength);
    yield piece;
  }
}

/** What `pg`'s connection has for a COPY, which its types leave out. */
interface CopyConnection {
  readonly stream: Duplex;
  query(text: string): void;
  sendCopyFromChunk(bytes: Buffer): void;
  endCopyFrom(): void;
  sendCopyFail(why: string): void;
}

/** Runs one `COPY ... FROM STDIN` with these rows. */
function copyIn(client: Client, statement: string, rows: AsyncIterable<Buffer>): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let over = false;
    let failure: unknown;
    const send = async (connection: CopyConnection) => {
      try {
        for await (const piece of rows) {
          // The server said why already; what else was sent it ignores.
          if (over) return;
          connection.sendCopyFromChunk(piece);
          if (connection.stream.writableNeedDrain) await drained(connection.stream);
        }
        if (!over) connection.endCopyFrom();
      } catch (error) {
        failure ??= error;
        if (!over) connection.sendCopyFail("The rows ended early");
      }
    };
    client.query({
      text: statement,
      submit: (connection: unknown) => (connection as CopyConnection).query(statement),
      handleCopyInResponse: (connection: CopyConnection) => void send(connection),
      handleError(error: unknown) {
        over = true;
        reject(failure ?? error);
      },
      handleReadyForQuery() {
        over = true;
        resolve();
      },
      handleCommandComplete() {},
      handleEmptyQuery() {},
      handleRowDescription() {},
      handleDataRow() {},
    });
  });
}

async function drained(stream: Duplex): Promise<void> {
  const waited = new AbortController();
  const { signal } = waited;
  try {
    // A connection that is gone never drains.
    await Promise.race([once(stream, "drain", { signal }), once(stream, "close", { signal })]);
  } finally {
    waited.abort();
  }
}
