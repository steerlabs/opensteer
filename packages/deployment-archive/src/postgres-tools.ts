import { spawn } from "node:child_process";
import { createReadStream, createWriteStream } from "node:fs";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import type { Readable } from "node:stream";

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
  io: { readonly input?: Readable; readonly outputPath?: string },
): Promise<void> {
  // The password reaches the tool by environment only; nothing else of ours goes with it.
  const environment: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? "",
    ...(process.env.HOME ? { HOME: process.env.HOME } : {}),
    ...(process.env.LANG ? { LANG: process.env.LANG } : {}),
    ...(connection.password !== undefined ? { PGPASSWORD: connection.password } : {}),
    PGCONNECT_TIMEOUT: "15",
  };
  const child = spawn(join(binDirectory, tool), args, {
    env: environment,
    stdio: [io.input ? "pipe" : "ignore", io.outputPath ? "pipe" : "ignore", "pipe"],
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
  if (io.input) transfers.push(pipeline(io.input, child.stdin!));
  if (io.outputPath)
    transfers.push(pipeline(child.stdout!, createWriteStream(io.outputPath, { flags: "wx" })));
  return Promise.all([exited, ...transfers]).then(
    ([code]) => {
      if (code !== 0) throw new PostgresToolError(tool, code, stderr);
    },
    async (error: unknown) => {
      child.kill("SIGTERM");
      const code = await exited.catch(() => null);
      // The tool's own words say more than a broken pipe does.
      if (code !== 0 && stderr) throw new PostgresToolError(tool, code, stderr);
      throw error;
    },
  );
}

/**
 * One consistent snapshot of the whole database in custom format, written to `outputPath`
 * (which must not exist). `pg_dump` reads in one repeatable-read transaction and takes only
 * share locks, so a live Home keeps writing while it runs.
 */
export function dumpDatabase(input: {
  readonly binDirectory: string;
  readonly connection: PostgresConnection;
  readonly outputPath: string;
}): Promise<void> {
  return run(
    input.binDirectory,
    "pg_dump",
    [
      ...connectionArguments(input.connection),
      `--dbname=${input.connection.database}`,
      "--format=custom",
      "--no-owner",
      "--no-privileges",
    ],
    input.connection,
    { outputPath: input.outputPath },
  );
}

/**
 * Restores a custom-format dump into an empty database in one transaction, stopping at the first
 * error: a restore that fails leaves the database as empty as it found it.
 */
export function restoreDatabase(input: {
  readonly binDirectory: string;
  readonly connection: PostgresConnection;
  readonly dump: Readable | string;
}): Promise<void> {
  return run(
    input.binDirectory,
    "pg_restore",
    [
      ...connectionArguments(input.connection),
      `--dbname=${input.connection.database}`,
      "--exit-on-error",
      "--single-transaction",
      "--no-owner",
      "--no-privileges",
    ],
    input.connection,
    { input: typeof input.dump === "string" ? createReadStream(input.dump) : input.dump },
  );
}
