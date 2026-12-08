import { createIntegrationId } from "@opensteer/integration-core";
import { pluginServersUpdateReason } from "@opensteer/protocol";
import { sql } from "kysely";
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { releasedRunnerCapabilities } from "../computer-apps/released-runner.test-support.js";
import { connectComputerAppMachine } from "../runtime/computer-apps.test-support.js";
import {
  connectCallerMachine,
  createMachineAccessDatabase,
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
 * Kept for 0.1.808. A second Mac still on Stable 0.1.808 advertises no `plugin-servers-v1`: its
 * strict frames refuse a plugin server's start and an MCP server opened by a plugin's ID, and a
 * frame it cannot parse ends its connection. Placing or starting a server this tree made there is
 * refused with one line the person can act on, before anything reaches it. A local server migrated
 * from 0.1.808 keeps its integration server ID, which that Mac opens as it always did.
 */
integration("a plugin server on a computer still on 0.1.808", () => {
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

  async function released() {
    const host = await startMachineAccessWireHost(databaseUrl, {
      remoteAccess: true,
      manualRunner: true,
    });
    closers.unshift(() => host.close());
    // The Home's own Mac, on this tree, before another computer may join.
    const hosting = await connectCallerMachine(host, {
      name: "Hosting computer",
      token: host.hostingRunnerEnrollmentToken,
    });
    closers.unshift(() => hosting.close());
    const computer = await connectComputerAppMachine(host, [], {
      capabilities: releasedRunnerCapabilities,
    });
    closers.unshift(() => computer.close());
    const frames: string[] = [];
    computer.primary.socket.on("message", (frame) => {
      const { type } = JSON.parse(String(frame)) as { readonly type: string };
      frames.push(type);
    });
    return { host, computer, frames };
  }

  it.each([
    ["an attach server", { kind: "attach" as const, url: "http://127.0.0.1:12345/mcp" }],
    ["a launch server", { kind: "launch" as const, launch: { command: "node", args: ["x.js"] } }],
  ])("refuses to place %s there and says to update it", async (_, server) => {
    const { host, computer, frames } = await released();
    const published = await host.api["commands.dispatch"]({
      type: "plugins.publish",
      name: "notes",
      idempotencyKey: randomUUID(),
      parts: { server: { ...server, targetDeviceId: computer.runnerId } },
    });
    expect(published).toMatchObject({
      ok: false,
      error: { message: pluginServersUpdateReason },
    });
    expect(await host.store.database.selectFrom("pluginServers").selectAll().execute()).toEqual([]);
    expect(frames.filter((type) => type.startsWith("host.app"))).toEqual([]);
    expect(computer.primary.socket.readyState).toBe(computer.primary.socket.OPEN);
  });

  it("refuses to start a server this tree placed there, and starts a migrated one", async () => {
    const { host, computer } = await released();
    const placed = await seedServerPlugin(host.store.database, {
      ownerId: host.ownerId,
      runnerId: computer.runnerId,
      name: "placed",
    });
    const started = await host.api["commands.dispatch"]({
      type: "plugins.server.start",
      pluginId: placed,
      idempotencyKey: randomUUID(),
    });
    expect(started).toMatchObject({ ok: false, error: { message: pluginServersUpdateReason } });

    const migrated = await seedServerPlugin(host.store.database, {
      ownerId: host.ownerId,
      runnerId: computer.runnerId,
      name: "migrated",
    });
    // As `plugin-parts-contract-migration.ts` leaves a 0.1.808 local server: its own ID kept.
    await sql`
      update plugin_versions
        set server = server || jsonb_build_object('transportId', ${createIntegrationId("server")}::text)
        where plugin_id = ${migrated}
    `.execute(host.store.database);
    const reached = await host.api["commands.dispatch"]({
      type: "plugins.server.start",
      pluginId: migrated,
      idempotencyKey: randomUUID(),
    });
    // This Mac has no MCP executor, so it answers the open itself: the open reached it.
    expect(reached).toMatchObject({
      ok: false,
      error: { message: "The selected computer does not offer an MCP executor." },
    });
    expect(computer.primary.socket.readyState).toBe(computer.primary.socket.OPEN);
  });
});
