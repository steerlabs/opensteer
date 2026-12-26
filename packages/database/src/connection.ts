import { OpensteerError } from "@opensteer/core";
import {
  CamelCasePlugin,
  CompiledQuery,
  Kysely,
  PostgresDialect,
  type ControlConnectionProvider,
  type IsolationLevel,
  type PostgresCursor,
  type PostgresPoolClient,
  type PostgresQueryResult,
  type QueryResult,
  type Transaction,
} from "kysely";
import { createHash } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { addAbortListener } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { Client, Pool, type PoolClient } from "pg";
import {
  databaseOperation,
  databaseOperationOptions,
  inDatabaseOperationTransaction,
} from "./operation-budget.js";
import type { DatabaseSchema } from "./schema.js";
import { applyDatabaseOperationBudget } from "./operation-budget-executor.js";

interface DatabaseConnectionOptions {
  readonly connectionString: string;
  readonly maxConnections?: number;
  readonly minConnections?: number;
  readonly idleTimeoutMs?: number;
  readonly connectionTimeoutMs?: number;
  readonly applicationName?: string;
}

const databaseHolders = new WeakMap<object, () => string>();
const databasePools = new WeakMap<object, Pool>();
/** Errors that kept a statement from a connection, so that it never ran. */
const refusedCheckouts = new WeakSet<object>();

/**
 * Whether an error is this process failing to get a database connection at all: PostgreSQL is
 * stopping, starting or gone, or every connection of the pool stayed busy. Nothing the caller asked
 * for ran, and what it asked for is not the reason. A connection lost under a statement is not
 * this: that statement may be what ended it.
 */
export function isDatabaseUnavailable(error: unknown): boolean {
  return (
    error instanceof Error && (refusedCheckouts.has(error) || isDatabaseUnavailable(error.cause))
  );
}

/** The name each statement of `executePrepared` is sent under, by its text. */
const preparedNames = new Map<string, string>();

/**
 * Runs a statement as a named prepared statement: PostgreSQL parses it once on each server
 * connection, and every run after that only binds its values. It reads the same rows under the
 * same snapshot as any other statement; nothing of an answer is kept.
 *
 * For a large statement with a fixed text. Each text stays known to this process, and prepared on
 * each connection that sent it, so a text that varies with its data must not come here.
 *
 * The driver keeps the names each of its server connections has accepted, so a new connection
 * parses the statement again before its first run. The plan is PostgreSQL's own choice
 * (`plan_cache_mode = auto`): a plan for the values given on the first five runs, then one plan
 * for any values unless its estimated cost is higher. Both are planned again after the tables'
 * statistics or definitions change.
 */
export function executePrepared<Schema, Row>(
  database: Kysely<Schema>,
  statement: { compile(database: Kysely<Schema>): CompiledQuery<Row> },
): Promise<QueryResult<Row>> {
  const query = statement.compile(database);
  if (!preparedNames.has(query.sql)) preparedNames.set(query.sql, nameOf(query.sql));
  return database.executeQuery(query);
}

/** Named by its text: one name never stands for two statements. */
function nameOf(text: string) {
  return `prepared_${createHash("sha256").update(`${plansOutdated}${text}`).digest("hex")}`.slice(
    0,
    63,
  );
}

/** How often the schema changed under statements that connections still held prepared. */
let plansOutdated = 0;

/**
 * Another process changed the schema, as a newer Host does while this one still runs: a statement
 * that returns whole rows no longer fits what a connection prepared under its name, and fails there
 * for good. From now on each is sent under a new name, which every connection prepares again.
 */
function isOutdatedPlan(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    error.code === "0A000" &&
    error.message.includes("cached plan must not change result type")
  );
}

function renamePrepared() {
  plansOutdated += 1;
  frequentNames.clear();
  for (const text of preparedNames.keys()) preparedNames.set(text, nameOf(text));
}

const namingOften = new AsyncLocalStorage<true>();
/** Names given by `namingFrequentStatements`, and how often each other statement was sent there. */
const frequentNames = new Map<string, string>();
const sentCounts = new Map<string, number>();
/** What a Run's reports send all the time, not what starting some tasks sends once each. */
const sentOften = 1_000;
/** Each name keeps about 100 KB on every server connection that used it. */
const maxFrequentNames = 40;
const maxCountedStatements = 2_000;

/**
 * Prepares, as `executePrepared` does, whatever `action` sends often, and only there. For a write
 * that holds others back until it commits: PostgreSQL otherwise takes longer to plan its statements
 * than to run them. Not for a transaction that changes the schema: its kept plans would not fit.
 */
export function namingFrequentStatements<Result>(action: () => Result): Result {
  return namingOften.run(true, action);
}

function statementName(text: string): string | undefined {
  const explicit = preparedNames.get(text);
  if (explicit || !namingOften.getStore()) return explicit;
  const frequent = frequentNames.get(text);
  if (frequent || frequentNames.size >= maxFrequentNames) return frequent;
  const sent = (sentCounts.get(text) ?? 0) + 1;
  if (sent < sentOften) {
    if (sent > 1 || sentCounts.size < maxCountedStatements) sentCounts.set(text, sent);
    return undefined;
  }
  sentCounts.delete(text);
  const name = nameOf(text);
  frequentNames.set(text, name);
  return name;
}

/** A pool's client as Kysely uses it: Kysely has no named statements, so the name is given here. */
class NamingClient implements PostgresPoolClient {
  readonly processID?: number;
  readonly #client: PoolClient;

  constructor(client: PoolClient) {
    this.#client = client;
    // The server process, known once connected: without it Kysely asks the server for it.
    if ("processID" in client && typeof client.processID === "number")
      this.processID = client.processID;
  }

  query<R>(sql: string, parameters: ReadonlyArray<unknown>): Promise<PostgresQueryResult<R>>;
  query<R>(cursor: PostgresCursor<R>): PostgresCursor<R>;
  query(
    statement: string | PostgresCursor<unknown>,
    parameters: ReadonlyArray<unknown> = [],
  ): unknown {
    if (typeof statement !== "string") throw new Error("This database has no cursors");
    const name = statementName(statement);
    const values = [...parameters];
    if (!name) return this.#client.query(statement, values);
    return this.#client.query({ name, text: statement, values }).catch((error: unknown) => {
      // The first to meet it renames; one sent under the old name may still fail after that.
      if (isOutdatedPlan(error) && statementName(statement) === name) renamePrepared();
      throw error;
    });
  }

  release() {
    this.#client.release();
  }
}

class DrainingPostgresDialect extends PostgresDialect {
  override createDriver() {
    const driver = super.createDriver();
    const acquire = driver.acquireConnection.bind(driver);
    const destroy = driver.destroy.bind(driver);
    const acquiring = new Set<ReturnType<typeof acquire>>();
    let closing = false;
    driver.acquireConnection = (options) => {
      if (closing) return Promise.reject(new Error("Database is shutting down"));
      const pending = acquire(options);
      acquiring.add(pending);
      return pending.finally(() => acquiring.delete(pending));
    };
    driver.destroy = async (options) => {
      closing = true;
      // Kysely clears its pool reference before ending the pool. A new client
      // still entering acquireConnection needs that reference to finish checkout
      // and become releasable. pg drains the resulting checked-out clients.
      await Promise.allSettled(acquiring);
      await destroy(options);
    };
    return driver;
  }
}

/**
 * A raw session from the database's own pool, for a caller that must hold
 * session state and see the session end: Kysely hides its client's events.
 */
export async function checkoutSession<Schema>(database: Kysely<Schema>): Promise<PoolClient> {
  const pool = databasePools.get(database);
  if (!pool) throw new Error("This database was not created by createDatabase");
  return pool.connect();
}

/** Checkout sites only: SQL and connection credentials must never enter shutdown diagnostics. */
export function databaseShutdownDetails<Schema>(database: Kysely<Schema>): string {
  return databaseHolders.get(database)?.() ?? "";
}

export function createDatabase<Schema = DatabaseSchema>(
  options: DatabaseConnectionOptions,
  providedPool?: Pool,
): Kysely<Schema>;
export function createDatabase(
  options: DatabaseConnectionOptions,
  providedPool?: Pool,
): Kysely<DatabaseSchema>;
export function createDatabase<Schema = DatabaseSchema>(
  options: DatabaseConnectionOptions,
  providedPool?: Pool,
): Kysely<Schema> {
  const pool =
    providedPool ??
    new Pool({
      application_name: options.applicationName ?? "opensteer-host",
      connectionString: options.connectionString,
      keepAlive: true,
      keepAliveInitialDelayMillis: 10_000,
      max: options.maxConnections ?? 10,
      connectionTimeoutMillis: options.connectionTimeoutMs ?? 15_000,
      ...(options.minConnections === undefined ? {} : { min: options.minConnections }),
      ...(options.idleTimeoutMs === undefined ? {} : { idleTimeoutMillis: options.idleTimeoutMs }),
    });

  const holders = new Map<object, { origin: Error; started: number; state: string }>();
  const clients = new Map<PoolClient, object>();
  // Kysely knows a connection by its client, so each client keeps one.
  const namingClients = new WeakMap<PoolClient, NamingClient>();
  const forget = (client: PoolClient) => {
    const token = clients.get(client);
    if (token) holders.delete(token);
    clients.delete(client);
  };
  pool.on("release", (_error, client) => forget(client));
  pool.on("remove", forget);
  // pg's idle listener is removed at checkout. A server can end a checked-out
  // client between queries, when there is no query promise to receive the error.
  // Keep an error listener through that interval so the driver can finish closing
  // the socket. The client will reject further queries and be discarded on release.
  pool.on("connect", (client) => client.on("error", () => {}));
  // An idle client the server ends (restart, failover) is dropped by the pool; without a
  // listener the error would crash the process.
  pool.on("error", () => {});
  const provideControlConnection: ControlConnectionProvider = async (consume) => {
    const control = new Client(pool.options);
    try {
      await control.connect();
      await consume({
        async executeQuery(query) {
          await control.query(query.sql, [...query.parameters]);
          return { rows: [] };
        },
        streamQuery() {
          throw new Error("A PostgreSQL control connection cannot stream rows");
        },
      });
    } finally {
      await control.end();
    }
  };
  const database = new Kysely<Schema>({
    dialect: new DrainingPostgresDialect({
      onCreateConnection: async (connection) => {
        // Kysely's provider path rechecks the query ID even when the query has already ended.
        const cancel = connection.cancelQuery?.bind(connection);
        const kill = connection.killSession?.bind(connection);
        if (cancel) connection.cancelQuery = () => cancel(provideControlConnection);
        if (kill) connection.killSession = () => kill(provideControlConnection);
        const execute = connection.executeQuery.bind(connection);
        connection.executeQuery = async <R>(query: CompiledQuery) => {
          const operation = databaseOperation();
          if (!operation?.transaction) return execute<R>(query);
          operation.signal.throwIfAborted();
          const remaining = Math.max(1, Math.ceil(operation.expiresAt - Date.now()));
          await execute(CompiledQuery.raw(`set local statement_timeout = ${remaining}`));
          await connection.collectSessionInfo?.();
          operation.signal.throwIfAborted();
          const pending = execute<R>(query);
          let cancellation: Promise<void> | undefined;
          const abort = addAbortListener(operation.signal, () => {
            cancellation = connection
              .cancelQuery?.(async () => {
                throw new Error("PostgreSQL control connection is unavailable");
              })
              .catch(() => undefined);
          });
          try {
            return await pending;
          } finally {
            abort[Symbol.dispose]();
            // Join the cancellation before the transaction rolls back or releases this session.
            await cancellation;
          }
        };
      },
      pool: {
        options: pool.options,
        async connect() {
          const token = {};
          const limit = Error.stackTraceLimit;
          Error.stackTraceLimit = 40;
          const origin = new Error("Database checkout");
          Error.stackTraceLimit = limit;
          const holder = {
            origin,
            started: performance.now(),
            state: "acquiring",
          };
          holders.set(token, holder);
          try {
            const client = await pool.connect();
            holder.state = "checked out";
            clients.set(client, token);
            const naming = namingClients.get(client) ?? new NamingClient(client);
            namingClients.set(client, naming);
            return naming;
          } catch (error) {
            holders.delete(token);
            if (error instanceof Error) refusedCheckouts.add(error);
            throw error;
          }
        },
        end: () => pool.end(),
      },
    }),
    // Column names are converted; what a JSON column holds is not. Opensteer's
    // own documents are camelCase already, and a document from elsewhere — an
    // MCP tool's schema, a program's environment — must read back exactly as
    // it was written: `PLUGIN_ROOT` is not `PLUGINROOT`.
    plugins: [new CamelCasePlugin({ maintainNestedObjectKeys: true })],
  });
  applyDatabaseOperationBudget(database.getExecutor());
  databasePools.set(database, pool);
  databaseHolders.set(database, () =>
    [...holders.values()]
      .map(
        (holder) =>
          `${holder.state} for ${Math.round(performance.now() - holder.started)}ms at ${holder.origin.stack}`,
      )
      .join("; "),
  );
  return database;
}

/**
 * Whether an error is a transaction that lost to a concurrent one: a deadlock,
 * a serialization failure, or a schema change under a plan it had kept.
 * PostgreSQL rolled it back whole, so running it again is safe and usually
 * succeeds.
 */
export function isTransactionConflict(error: unknown): boolean {
  const code = error instanceof Error && "code" in error ? error.code : undefined;
  return code === "40P01" || code === "40001" || isOutdatedPlan(error);
}

/**
 * Whether an error is a value the schema refused: a unique, foreign-key, check
 * or not-null constraint. The same value fails the same way every time.
 */
export function isConstraintViolation(error: unknown): boolean {
  const code = error instanceof Error && "code" in error ? error.code : undefined;
  return typeof code === "string" && code.startsWith("23");
}

/**
 * A transaction found more rows to lock than it discovered before locking, and
 * rolled back to lock the larger set from the start.
 */
export class TransactionScopeChanged extends Error {}

/** Four total attempts. Callbacks must be database-only; publish their returned result after commit. */
export async function retryDatabaseTransaction<Result>(
  attempt: () => Promise<Result>,
  retryAdditional?: (error: unknown) => boolean,
): Promise<Result> {
  for (let index = 0; ; index += 1) {
    try {
      return await attempt();
    } catch (error) {
      const retry = retryAdditional?.(error) || isTransactionConflict(error);
      if (!retry) throw error;
      if (index === 3) {
        // Retrying happens here and nowhere above: what reaches the caller is a
        // conflict it may try again, not a database error it cannot read.
        if (error instanceof TransactionScopeChanged) {
          throw new OpensteerError({
            cause: error,
            code: "conflict",
            message: "Concurrent changes kept moving this operation's scope; try again",
            retryable: true,
          });
        }
        if (isTransactionConflict(error)) {
          throw new OpensteerError({
            cause: error,
            code: "conflict",
            message: "Concurrent changes kept conflicting with this operation; try again",
            retryable: true,
          });
        }
        throw error;
      }
      await delay(5 + Math.floor(Math.random() * 15) * (index + 1));
    }
  }
}

export function withDatabaseTransaction<Schema, Result>(
  database: Kysely<Schema>,
  action: (transaction: Transaction<Schema>) => Promise<Result>,
  isolationLevel?: IsolationLevel,
  retryAdditional?: (error: unknown) => boolean,
): Promise<Result> {
  return retryDatabaseTransaction(
    () => runDatabaseTransactionOnce(database, action, isolationLevel),
    retryAdditional,
  );
}

/**
 * One attempt of a transaction under the operation's budget (each statement's timeout and its
 * cancel on the signal), never retried: what `withDatabaseTransaction` runs for each attempt.
 */
export async function runDatabaseTransactionOnce<Schema, Result>(
  database: Kysely<Schema>,
  action: (transaction: Transaction<Schema>) => Promise<Result>,
  isolationLevel?: IsolationLevel,
): Promise<Result> {
  const operation = databaseOperation();
  const options = databaseOperationOptions();
  const run = (connection: Kysely<Schema>) => {
    const builder = connection.transaction();
    return (isolationLevel ? builder.setIsolationLevel(isolationLevel) : builder).execute(
      (transaction) =>
        inDatabaseOperationTransaction(async () => {
          operation?.signal.throwIfAborted();
          const result = await action(transaction);
          operation?.signal.throwIfAborted();
          return result;
        }),
    );
  };
  try {
    return await (operation ? database.connection().execute(run, options) : run(database));
  } catch (error) {
    if (operation?.signal.aborted) throw operation.signal.reason;
    throw error;
  }
}
