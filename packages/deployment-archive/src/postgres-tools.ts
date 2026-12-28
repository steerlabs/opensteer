import { spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Writable } from "node:stream";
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

function run(
  binDirectory: string,
  tool: "pg_dump" | "pg_restore",
  args: readonly string[],
  connection: PostgresConnection,
  io: { readonly output?: Writable; readonly settings?: string; readonly signal?: AbortSignal },
): Promise<void> {
  io.signal?.throwIfAborted();
  // The password reaches the tool by environment only; nothing else of ours goes with it.
  const environment: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? "",
    ...(process.env.HOME ? { HOME: process.env.HOME } : {}),
    ...(process.env.LANG ? { LANG: process.env.LANG } : {}),
    ...(connection.password !== undefined ? { PGPASSWORD: connection.password } : {}),
    PGCONNECT_TIMEOUT: "15",
    ...(io.settings ? { PGOPTIONS: io.settings } : {}),
  };
  const child = spawn(join(binDirectory, tool), args, {
    env: environment,
    stdio: ["ignore", io.output ? "pipe" : "ignore", "pipe"],
  });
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
      if (code !== 0) throw new PostgresToolError(tool, code, stderr);
    },
    async (error: unknown) => {
      child.kill("SIGTERM");
      const code = await exited.catch(() => null);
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
}): Promise<void> {
  return run(
    input.binDirectory,
    "pg_dump",
    [
      ...connectionArguments(input.connection),
      `--dbname=${input.connection.database}`,
      ...(input.snapshot ? [`--snapshot=${input.snapshot}`] : []),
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
 * Restores a custom-format dump into an empty database in one transaction, stopping at the first
 * error: a restore that fails leaves the database as empty as it found it. Its settings are its own
 * connection's, so the server is as it was afterwards.
 */
export async function restoreDatabase(input: {
  readonly binDirectory: string;
  readonly connection: PostgresConnection;
  /** The dump's file, in a private folder. */
  readonly dump: string;
  /** Indexes of the public schema to leave for later, by name. */
  readonly withoutIndexes?: readonly string[];
  /** This server can compress large values with LZ4, which restores them twice as fast. */
  readonly lz4?: boolean;
}): Promise<void> {
  const settings = [
    "-c synchronous_commit=off",
    ...(input.lz4 ? ["-c default_toast_compression=lz4"] : []),
  ].join(" ");
  const list = `${input.dump}.list`;
  try {
    if (input.withoutIndexes?.length) {
      await rm(list, { force: true });
      await run(input.binDirectory, "pg_restore", ["--list", input.dump], input.connection, {
        output: createWriteStream(list, { flags: "wx", mode: 0o600 }),
      });
      const entries = (await readFile(list, "utf8")).split("\n");
      const left = input.withoutIndexes.map((name) => ` INDEX public ${name} `);
      await writeFile(
        list,
        entries.filter((entry) => !left.some((index) => entry.includes(index))).join("\n"),
      );
    }
    await run(
      input.binDirectory,
      "pg_restore",
      [
        ...connectionArguments(input.connection),
        `--dbname=${input.connection.database}`,
        "--exit-on-error",
        "--single-transaction",
        "--no-owner",
        "--no-privileges",
        ...(input.withoutIndexes?.length ? [`--use-list=${list}`] : []),
        input.dump,
      ],
      input.connection,
      { settings },
    );
  } finally {
    await rm(list, { force: true });
  }
}
