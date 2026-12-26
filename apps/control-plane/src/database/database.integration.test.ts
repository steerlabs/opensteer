import { sql, type Kysely } from "kysely";
import { afterAll, describe, expect, it, vi } from "vitest";
import { createControlPlaneDatabase } from "./database.js";
import type { ControlPlaneDatabaseSchema } from "./schema.js";

const url = process.env.OPENSTEER_CONTROL_PLANE_TEST_DATABASE_URL;

// Runs where a PostgreSQL server for the Account's tests is given.
(url ? describe : describe.skip)("a database that ends its connections", () => {
  const connect = () => createControlPlaneDatabase({ connectionString: url!, maxConnections: 1 });
  const account = connect();
  const other = connect();
  afterAll(() => Promise.all([account.destroy(), other.destroy()]));
  const pid = async (database: Kysely<ControlPlaneDatabaseSchema>) =>
    (await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(database)).rows[0]!.pid;
  const end = (connection: number) =>
    sql`select pg_terminate_backend(${connection}, 5000)`.execute(other);

  // An error nobody listens to ends the process, and with it this test run.
  it("does not end the Account, which goes on with a new one", async () => {
    const idle = await pid(account);
    await end(idle);
    const next = await vi.waitFor(() => pid(account));
    expect(next).not.toBe(idle);

    await account.connection().execute(async (held) => {
      await end(await pid(held));
      await expect(pid(held)).rejects.toThrow();
    });
    expect(await vi.waitFor(() => pid(account))).not.toBe(next);
  });
});
