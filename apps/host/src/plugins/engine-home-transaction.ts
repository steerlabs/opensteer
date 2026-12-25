import type { Result } from "@effect/sql-pg/PgConnection";
import type { DatabaseSchema } from "@opensteer/database";
import { SharedCompany } from "@opensteer/database/company";
import type { PersonalCommit } from "@opensteer/database/personal-mutation";
import { Context, Effect, Option } from "effect";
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

const importStores = () => import("@opensteer/database/plugin-engine-stores");
type HomeStores = Awaited<ReturnType<typeof importStores>>;

// Both background preparation and transactions observe the same promise. Report
// rejection once, even if the only caller is a page repair that ignores failures.
export function homeStoreLoader(report: (phase: string, detail: string) => void) {
  let pending: Promise<HomeStores> | undefined;
  let timer: NodeJS.Timeout | undefined;
  const load = () => {
    if (!pending) {
      clearTimeout(timer);
      pending = importStores();
      void pending.catch(() =>
        report("home-store-load", "The plugin engine could not load the Home stores."),
      );
    }
    return pending;
  };
  return {
    load,
    // Leave room for the call that follows tool resolution. A transaction can
    // still start loading immediately, even while a request is active.
    setIdle(idle: boolean) {
      if (pending) return;
      clearTimeout(timer);
      if (idle) timer = setTimeout(() => void load(), 100).unref();
    },
  };
}

export const HomeStoreLoader = Context.Reference<typeof importStores>(
  "opensteer/plugin-engine/HomeStoreLoader",
  { defaultValue: () => importStores },
);

export const loadHomeStores = Effect.flatMap(HomeStoreLoader, (load) =>
  Effect.tryPromise({ try: load, catch: (error) => error }),
);

/**
 * Where the Home's commit notices from an engine transaction go once it commits: to the Host,
 * which publishes them as its own (`deliverPersonalCommits`).
 */
export const HomeCommits = Context.Reference<(commits: readonly PersonalCommit[]) => void>(
  "opensteer/plugin-engine/HomeCommits",
  {
    defaultValue: () => () => {
      throw new Error("The engine has nowhere to deliver the Home's commit notices");
    },
  },
);

/** The Home's company, as the Host last said it: also to a transaction that was under way. */
export const HomeCompany = Context.Reference<SharedCompany>("opensteer/plugin-engine/HomeCompany", {
  defaultValue: () => new SharedCompany(),
});

/**
 * Lends the engine's open PostgreSQL transaction to the Home's stores. What their personal
 * mutations publish reaches the Host after the engine's transaction commits, and never if it
 * rolls back: the savepoints the stores release here are not the commit.
 */
export function engineHomeTransaction<A>(
  sql: SqlClient.SqlClient,
  use: (database: Kysely<DatabaseSchema>, stores: HomeStores) => Promise<A>,
) {
  return Effect.gen(function* () {
    const active = yield* Effect.serviceOption(sql.transactionService);
    if (Option.isNone(active))
      return yield* Effect.die(new Error("Plugin activation needs a transaction"));
    const stores = yield* loadHomeStores;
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
    stores.shareCompany(database, yield* HomeCompany);
    const commits = stores.collectPersonalCommits(database);
    const result = yield* Effect.tryPromise({
      try: () => use(database, stores),
      catch: (error) => error,
    });
    const committed = commits.take();
    if (committed.length) {
      const deliver = yield* HomeCommits;
      yield* sql.afterCommit(Effect.sync(() => deliver(committed)));
    }
    return result;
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
