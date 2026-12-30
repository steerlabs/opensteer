import { spawn } from "node:child_process";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { pipeline } from "node:stream/promises";

/** Where a tool connects: never a URL with its password on a command line. */
export interface PostgresConnection {
  readonly host: string;
  readonly port: number;
  readonly user: string;
  readonly database: string;
  readonly password?: string;
}

/** Reads a `postgres://` URL, including a Unix socket given as `?host=/path`. */
export function postgresConnection(url: string): PostgresConnection {
  // A socket address may leave the host empty (`postgres://user@/db?host=/run`); URL needs one.
  const parsed = new URL(url.replace(/^(postgres(?:ql)?:\/\/(?:[^@/]*@)?)\//u, "$1localhost/"));
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:")
    throw new TypeError("The database address is not a PostgreSQL URL");
  const socket = parsed.searchParams.get("host");
  const database = decodeURIComponent(parsed.pathname.replace(/^\//u, ""));
  if (!database) throw new TypeError("The database address names no database");
  return {
    host: socket || decodeURIComponent(parsed.hostname) || "localhost",
    port: parsed.port ? Number(parsed.port) : 5432,
    user: decodeURIComponent(parsed.username) || "postgres",
    database,
    ...(parsed.password ? { password: decodeURIComponent(parsed.password) } : {}),
  };
}

export class PostgresToolError extends Error {
  readonly tool: string;
  readonly exitCode: number | null;
  constructor(tool: string, exitCode: number | null, stderr: string) {
    super(`${tool} failed (exit ${exitCode ?? "signal"}): ${stderr.trim().slice(-2_000)}`);
    this.name = "PostgresToolError";
    this.tool = tool;
    this.exitCode = exitCode;
  }
}

function connectionArguments(connection: PostgresConnection): string[] {
  return [
    `--host=${connection.host}`,
    `--port=${connection.port}`,
    `--username=${connection.user}`,
    "--no-password",
  ];
}

/** Who hears that a tool goes on reading, though it has nothing to say yet. */
export interface ReadProgress {
  readonly everyMs: number;
  readonly read: () => void;
}

/** Linux counts what each process has read; elsewhere nobody is told. */
function watchReading(pid: number | undefined, { everyMs, read }: ReadProgress) {
  let before = 0;
  return setInterval(() => {
    readFile(`/proc/${pid}/io`, "utf8").then(
      (counts) => {
        const now = Number(/^rchar: (\d+)$/mu.exec(counts)?.[1] ?? 0);
        if (now > before) read();
        before = now;
      },
      () => undefined,
    );
  }, everyMs);
}

function run(
  binDirectory: string,
  tool: "pg_dump" | "pg_restore",
  args: readonly string[],
  /** None where the tool only reads a file. */
  connection: PostgresConnection | null,
  io: {
    readonly output?: Writable;
    readonly settings?: string;
    readonly signal?: AbortSignal;
    readonly progress?: ReadProgress;
  },
): Promise<void> {
  io.signal?.throwIfAborted();
  // The password reaches the tool by environment only; nothing else of ours goes with it.
  const environment: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? "",
    ...(process.env.HOME ? { HOME: process.env.HOME } : {}),
    ...(process.env.LANG ? { LANG: process.env.LANG } : {}),
    ...(connection?.password !== undefined ? { PGPASSWORD: connection.password } : {}),
    PGCONNECT_TIMEOUT: "15",
    ...(io.settings ? { PGOPTIONS: io.settings } : {}),
  };
  const child = spawn(join(binDirectory, tool), args, {
    env: environment,
    stdio: ["ignore", io.output ? "pipe" : "ignore", "pipe"],
  });
  // pg_restore has the server give up what it is at before it goes, an index half made too.
  const end = () => child.kill("SIGTERM");
  io.signal?.addEventListener("abort", end, { once: true });
  const watching = io.progress && watchReading(child.pid, io.progress);
  child.once("close", () => clearInterval(watching));
  let stderr = "";
  child.stderr!.setEncoding("utf8");
  child.stderr!.on("data", (text: string) => {
    stderr = (stderr + text).slice(-16_384);
  });
  const exited = new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => resolve(code));
  });
  const transfers: Promise<void>[] = [];
  if (io.output)
    transfers.push(pipeline(child.stdout!, io.output, io.signal ? { signal: io.signal } : {}));
  return Promise.all([exited, ...transfers]).then(
    ([code]) => {
      io.signal?.removeEventListener("abort", end);
      if (code === 0) return;
      io.signal?.throwIfAborted();
      throw new PostgresToolError(tool, code, stderr);
    },
    async (error: unknown) => {
      child.kill("SIGTERM");
      const code = await exited.catch(() => null);
      io.signal?.removeEventListener("abort", end);
      io.signal?.throwIfAborted();
      // The tool's own words say more than a broken pipe does.
      if (code !== 0 && stderr) throw new PostgresToolError(tool, code, stderr);
      throw error;
    },
  );
}

/**
 * One consistent snapshot of the whole database in custom format, written to `output`. `pg_dump` reads in one repeatable-read transaction and takes only
 * share locks, so a live Home keeps writing while it runs.
 */
export function dumpDatabase(input: {
  readonly binDirectory: string;
  readonly connection: PostgresConnection;
  readonly output: Writable;
  /** Another connection's open snapshot to read instead of one of its own (`pg_export_snapshot`). */
  readonly snapshot?: string;
  /** Ends it at once; what is written until then is of no use. */
  readonly signal?: AbortSignal;
  /** What the database is made of, without a row. */
  readonly definitionsOnly?: boolean;
}): Promise<void> {
  return run(
    input.binDirectory,
    "pg_dump",
    [
      ...connectionArguments(input.connection),
      `--dbname=${input.connection.database}`,
      ...(input.snapshot ? [`--snapshot=${input.snapshot}`] : []),
      ...(input.definitionsOnly ? ["--schema-only"] : []),
      "--format=custom",
      // A move waits for this: twice as fast as the usual level and hardly larger. Only zlib is in
      // every PostgreSQL that writes or reads a dump; the Mac app's is built without the others.
      "--compress=gzip:1",
      "--no-owner",
      "--no-privileges",
    ],
    input.connection,
    { output: input.output, ...(input.signal ? { signal: input.signal } : {}) },
  );
}

/**
 * What `pg_restore` can say of a dump without a server: its list, a line for each thing in it; the
 * SQL that would make things; the script that would put rows in.
 */
export type DumpPart = "list" | "definitions" | "rows";

/**
 * Writes one part of a dump to `output`. No server is asked. `entries` are the lines of the list to
 * read, in their order; the list itself needs none.
 */
export async function readDump(input: {
  readonly binDirectory: string;
  /** The dump's file. */
  readonly dump: string;
  readonly part: DumpPart;
  readonly entries: readonly string[];
  readonly output: Writable;
  readonly signal?: AbortSignal;
  readonly progress?: ReadProgress;
}): Promise<void> {
  const read = (what: readonly string[]) =>
    run(
      input.binDirectory,
      "pg_restore",
      // The one format our dumps have (`dumpDatabase`).
      [...what, "--format=custom", "--", input.dump],
      null,
      {
        output: input.output,
        ...(input.signal ? { signal: input.signal } : {}),
        ...(input.progress ? { progress: input.progress } : {}),
      },
    );
  if (input.part === "list") return read(["--list"]);
  await withList(input.entries, (list) =>
    read([
      input.part === "rows" ? "--data-only" : "--schema-only",
      "--no-owner",
      "--no-privileges",
      `--use-list=${list}`,
      "--file=-",
    ]),
  );
}

/**
 * Makes what a dump of Opensteer's own tables holds beside its rows, in one transaction, stopping at
 * the first error. For a dump made on this computer (`own-tables.ts`).
 */
export async function restoreOwnDefinitions(input: {
  readonly binDirectory: string;
  readonly connection: PostgresConnection;
  readonly dump: string;
  /** The tables before their rows, or what is made once the rows are there. */
  readonly section: "pre-data" | "post-data";
  /** The lines of `listDump` to make. */
  readonly entries: readonly string[];
  /** Ends it at once. */
  readonly signal?: AbortSignal;
}): Promise<void> {
  await withList(input.entries, (list) =>
    run(
      input.binDirectory,
      "pg_restore",
      [
        ...connectionArguments(input.connection),
        `--dbname=${input.connection.database}`,
        `--section=${input.section}`,
        "--exit-on-error",
        "--single-transaction",
        "--no-owner",
        "--no-privileges",
        `--use-list=${list}`,
        "--format=custom",
        "--",
        input.dump,
      ],
      input.connection,
      {
        settings: "-c synchronous_commit=off",
        ...(input.signal ? { signal: input.signal } : {}),
      },
    ),
  );
}

/** Beside no dump: one may lie where nothing can be written. */
async function withList(
  entries: readonly string[],
  use: (list: string) => Promise<void>,
): Promise<void> {
  const folder = await realpath(await mkdtemp(join(tmpdir(), "opensteer-dump-list-")));
  try {
    const list = join(folder, "list");
    await writeFile(list, `${entries.join("\n")}\n`, { flag: "wx", mode: 0o600 });
    await use(list);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

/** At most this much text of a dump is read into memory. A Home's own is about 1 MB. */
const maximumTextBytes = 64 * 1024 * 1024;

export async function textOf(write: (output: Writable) => Promise<void>): Promise<string> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  await write(
    new Writable({
      write(chunk: Buffer, _encoding, done) {
        bytes += chunk.byteLength;
        if (bytes > maximumTextBytes) return done(new Error("The dump describes too much"));
        chunks.push(chunk);
        done();
      },
    }),
  );
  return Buffer.concat(chunks).toString("utf8");
}
