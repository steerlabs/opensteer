import { createDatabase, withPersonalTransaction } from "@opensteer/database";
import { sql } from "kysely";
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  connectComputerAppMachine,
  integrationGateway,
} from "../runtime/computer-apps.test-support.js";
import {
  connectCallerMachine,
  createMachineAccessDatabase,
  dispatchCallerRun,
  resetMachineAccessDatabase,
  startMachineAccessWireHost,
} from "../runtime/machine-access-protocol.test-support.js";
import { seedServerPlugin } from "./plugin-publish.test-support.js";

const baseDatabaseUrl = process.env.OPENSTEER_TEST_DATABASE_URL;
// Needs the PostgreSQL that `pnpm test:integration` provides.
const integration = baseDatabaseUrl ? describe : describe.skip;
let database: Awaited<ReturnType<typeof createMachineAccessDatabase>> | undefined;
let databaseUrl = "postgres://unconfigured";

/**
 * A Run's change to a server plugin is admitted again in the transaction that writes it, after
 * the personal fence: authority that ended while the call waited for the fence refuses it, and
 * nothing is written.
 */
integration("server plugin writes under the personal fence", () => {
  beforeAll(async () => {
    database = await createMachineAccessDatabase(baseDatabaseUrl ?? "");
    databaseUrl = database.url;
  }, 120_000);
  afterAll(async () => {
    await database?.drop();
  }, 120_000);
  beforeEach(async () => resetMachineAccessDatabase(databaseUrl));
  const closers: (() => Promise<void>)[] = [];
  afterEach(async () => {
    for (const close of closers.splice(0)) await close().catch(() => undefined);
  }, 60_000);

  it.each([
    ["publish", "the Run grant is revoked", "Run tool authority has ended"],
    ["stop", "the Run grant is revoked", "Run tool authority has ended"],
    ["remove", "the Run grant is revoked", "Run tool authority has ended"],
    [
      "publish",
      "the Run's mode is lowered",
      "This agent's access changed before the change was made.",
    ],
  ] as const)(
    "refuses to %s a server plugin when %s while waiting for the personal fence",
    async (mutation, change, refusal) => {
      const host = await startMachineAccessWireHost(databaseUrl, {
        remoteAccess: true,
        manualRunner: true,
      });
      closers.unshift(() => host.close());
      const caller = await connectCallerMachine(host, {
        name: "Caller",
        token: host.hostingRunnerEnrollmentToken,
      });
      closers.unshift(() => caller.close());
      const computer = await connectComputerAppMachine(host, []);
      closers.unshift(() => computer.close());
      const run = await dispatchCallerRun(host, caller, {
        key: "publish",
        title: "Publish a server",
      });
      closers.unshift(() => run.complete());
      const gateway = await integrationGateway(run.integrationTools);
      closers.unshift(() => gateway.close());

      const db = host.store.database;
      const pluginId =
        mutation === "publish"
          ? undefined
          : await seedServerPlugin(db, {
              ownerId: host.ownerId,
              runnerId: computer.runnerId,
              name: "fixture-fence",
            });
      const idempotencyKey = randomUUID();
      const command =
        mutation === "publish"
          ? {
              type: "plugins.publish",
              name: "fixture-fence",
              idempotencyKey,
              parts: {
                server: {
                  kind: "attach",
                  url: "http://127.0.0.1:12345/mcp",
                  targetDeviceId: computer.runnerId,
                },
              },
            }
          : mutation === "stop"
            ? { type: "plugins.server.stop", pluginId, idempotencyKey }
            : { type: "plugins.remove", pluginId, idempotencyKey };
      const record = async () => ({
        plugins: await db.selectFrom("plugins").selectAll().orderBy("id").execute(),
        versions: await db
          .selectFrom("pluginVersions")
          .selectAll()
          .orderBy("pluginId")
          .orderBy("version")
          .execute(),
        servers: await db.selectFrom("pluginServers").selectAll().orderBy("pluginId").execute(),
        attempts: await db.selectFrom("pluginServerAttempts").selectAll().orderBy("id").execute(),
      });
      const before = await record();
      await using other = createDatabase({ connectionString: databaseUrl, maxConnections: 1 });
      const { result } = await withPersonalTransaction(other, async (transaction) => {
        const result = gateway.call("opensteer_command", { command });
        void result.catch(() => undefined);
        await vi.waitFor(
          async () => {
            await sql`select pg_stat_clear_snapshot()`.execute(transaction);
            const { rows } = await sql<{ waiting: boolean }>`
            select exists (
              select 1 from pg_stat_activity
              where datname = current_database()
                and query like '%client_sync_state%'
                and pg_backend_pid() = any(pg_blocking_pids(pid))
            ) as waiting
          `.execute(transaction);
            expect(rows[0]?.waiting).toBe(true);
          },
          { timeout: 10_000 },
        );
        if (change === "the Run's mode is lowered") {
          // The mode the door admits a Run's command under is the Run's own.
          await transaction
            .updateTable("runs")
            .set({ accessMode: "auto" })
            .where("id", "=", run.runId)
            .returning("id")
            .executeTakeFirstOrThrow();
          await transaction
            .updateTable("threads")
            .set({ accessMode: "auto" })
            .where("id", "=", run.threadId)
            .returning("id")
            .executeTakeFirstOrThrow();
        } else {
          await transaction
            .updateTable("grants")
            .set({ status: "revoked", revokedAt: new Date(), revokedReason: "stopped" })
            .where("runId", "=", run.runId)
            .where("status", "=", "active")
            .returning("id")
            .executeTakeFirstOrThrow();
        }
        return { result };
      });

      await expect(result).rejects.toThrow(refusal);
      expect(await record()).toEqual(before);
    },
  );
});
