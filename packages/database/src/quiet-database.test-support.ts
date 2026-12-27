import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
} from "kysely";
import { companyOf } from "./company.js";
import type { DatabaseSchema } from "./schema.js";

/**
 * A Home's database with nothing behind it, and without a company: every statement answers with no
 * rows. `asked` hears each of them.
 */
export function quietDatabase(asked?: (statement: string) => void) {
  const database = new Kysely<DatabaseSchema>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => new DummyDriver(),
      createIntrospector: (database) => new PostgresIntrospector(database),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
    ...(asked ? { log: ({ query }) => asked(query.sql) } : {}),
  });
  companyOf(database).set(null);
  return database;
}
