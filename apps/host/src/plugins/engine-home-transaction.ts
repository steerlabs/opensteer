import type { Result } from "@effect/sql-pg/PgConnection";
import type { DatabaseSchema } from "@opensteer/database";
import { Effect, Option } from "effect";
import type { SqlClient } from "effect/sql";
import {
  CamelCasePlugin,
  CompiledQuery,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type DatabaseConnection,
  type Driver,
} from "kysely";

/** Lends the engine's open PostgreSQL transaction to the Home's stores for activation. */
export function engineHomeTransaction<A>(
  sql: SqlClient.SqlClient,
  use: (database: Kysely<DatabaseSchema>) => Promise<A>,
) {
  return Effect.gen(function* () {
    const active = yield* Effect.serviceOption(sql.transactionService);
    if (Option.isNone(active))
      return yield* Effect.die(new Error("Plugin activation needs a transaction"));
    const [engine] = active.value;
    yield* engine.execute("set local search_path = plugin_engine, public", [], undefined);
    const connection: DatabaseConnection = {
      async executeQuery<R>(query: CompiledQuery) {
        const result = (await Effect.runPromise(
          engine.executeRaw(query.sql, query.parameters.map(homeParameter)),
        )) as Result;
        const integers = result.fields.filter(({ dataTypeId }) => dataTypeId === 20);
        const rows = integers.length
          ? result.rows.map((row) => {
              const mapped = { ...row };
              for (const { name } of integers)
                if (mapped[name] != null) mapped[name] = String(mapped[name]);
              return mapped;
            })
          : [...result.rows];
        return { rows: rows as R[], numAffectedRows: BigInt(result.rowCount) };
      },
      streamQuery() {
        throw new Error("Plugin activation does not stream Home records");
      },
    };
    const savepoint = async (sql: string) => {
      await connection.executeQuery(CompiledQuery.raw(`${sql} plugin_home_activation`));
    };
    const driver: Driver = {
      init: async () => {},
      acquireConnection: async () => connection,
      beginTransaction: () => savepoint("savepoint"),
      commitTransaction: () => savepoint("release savepoint"),
      rollbackTransaction: () => savepoint("rollback to savepoint"),
      releaseConnection: async () => {},
      destroy: async () => {},
    };
    const database = new Kysely<DatabaseSchema>({
      dialect: {
        createDriver: () => driver,
        createQueryCompiler: () => new PostgresQueryCompiler(),
        createAdapter: () => new PostgresAdapter(),
        createIntrospector: (database) => new PostgresIntrospector(database),
      },
      plugins: [new CamelCasePlugin({ maintainNestedObjectKeys: true })],
    });
    return yield* Effect.tryPromise({ try: () => use(database), catch: (error) => error });
  });
}

/**
 * A Home store parameter as the Home's own driver sends it: node-postgres writes a plain object
 * (a `jsonb` value such as the sync state's resource revisions) as JSON text, which the engine's
 * driver cannot infer a type for. Dates, bytes and arrays pass through unchanged.
 */
export function homeParameter(value: unknown): unknown {
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value) ||
    value instanceof Date ||
    ArrayBuffer.isView(value)
  )
    return value;
  return JSON.stringify(value);
}
