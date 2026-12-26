import { CamelCasePlugin, Kysely, PostgresDialect } from "kysely";
import { Pool } from "pg";
import type { ControlPlaneDatabaseSchema } from "./schema.js";

const poolSizes = new WeakMap<Kysely<ControlPlaneDatabaseSchema>, number>();
export function databasePoolSize(db: Kysely<ControlPlaneDatabaseSchema>) {
  return poolSizes.get(db) ?? 10;
}

export function createControlPlaneDatabase(options: {
  readonly connectionString: string;
  readonly maxConnections?: number;
  readonly connectionTimeoutMs?: number;
}): Kysely<ControlPlaneDatabaseSchema> {
  const pool = new Pool({
    application_name: "opensteer-control-plane",
    connectionString: options.connectionString,
    connectionTimeoutMillis: options.connectionTimeoutMs ?? 15_000,
    max: options.maxConnections ?? 10,
  });
  // A restart of the database ends every connection. One in use tells its query; without these
  // listeners one between two queries, or idle, ends the whole process instead.
  pool.on("connect", (client) => client.on("error", () => {}));
  pool.on("error", () => {});
  const db = new Kysely<ControlPlaneDatabaseSchema>({
    dialect: new PostgresDialect({ pool }),
    plugins: [new CamelCasePlugin()],
  });
  poolSizes.set(db, pool.options.max);
  return db;
}
