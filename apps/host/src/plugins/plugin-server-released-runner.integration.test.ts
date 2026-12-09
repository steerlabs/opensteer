import { createIntegrationId } from "@opensteer/integration-core";
import { pluginServersPhoneReason, pluginServersUpdateReason } from "@opensteer/protocol";
import { sql } from "kysely";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunnerId } from "@opensteer/core";
import { LocalMcpServers } from "@opensteer/runner";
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
import { stdio } from "./parts/server-runner.test-support.js";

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
 * from 0.1.808 is refused too: that Mac never confirms an MCP session's close, so a session opened
 * there could only end unknown. It keeps its 0.1.808 ID and data key, so it runs, its data found,
 * once that computer updates.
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

  function attempts(host: Awaited<ReturnType<typeof startMachineAccessWireHost>>) {
    return host.store.database
      .selectFrom("pluginServerAttempts")
      .select(["resourceId", "transportResourceId", "terminalEvidenceAt"])
      .execute();
  }

  /** A local server as `plugin-parts-contract-migration.ts` leaves one: its 0.1.808 ID kept. */
  async function migratedServer(
    host: Awaited<ReturnType<typeof startMachineAccessWireHost>>,
    runnerId: RunnerId,
  ) {
    const pluginId = await seedServerPlugin(host.store.database, {
      ownerId: host.ownerId,
      runnerId,
      name: "migrated",
      descriptor: {
        kind: "launch",
        launch: {
          type: "stdio",
          command: process.execPath,
          args: ["-e", stdio],
          env: {},
          cwd: tmpdir(),
        },
      },
    });
    await sql`
      update plugin_versions
        set server = server || jsonb_build_object(
          'transportId', ${createIntegrationId("server")}::text,
          'dataKey', ${createIntegrationId("installation")}::text)
        where plugin_id = ${pluginId}
    `.execute(host.store.database);
    return pluginId;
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
    expect(await host.store.database.selectFrom("plugins").selectAll().execute()).toEqual([]);
    expect(await host.store.database.selectFrom("pluginServers").selectAll().execute()).toEqual([]);
    expect(frames.filter((type) => type.startsWith("host.app"))).toEqual([]);
    expect(
      computer.integrationsFrames.filter((type) => type.startsWith("host.integrations.mcp.")),
    ).toEqual([]);
    expect(computer.primary.socket.readyState).toBe(computer.primary.socket.OPEN);
  });

  it("refuses publishing a server to a phone with the plain refusal, writing and sending nothing", async () => {
    const host = await startMachineAccessWireHost(databaseUrl, {
      remoteAccess: true,
      manualRunner: true,
    });
    closers.unshift(() => host.close());
    const hosting = await connectCallerMachine(host, {
      name: "Hosting computer",
      token: host.hostingRunnerEnrollmentToken,
    });
    closers.unshift(() => hosting.close());
    const phone = await connectComputerAppMachine(host, [], {
      capabilities: [],
      device: { form: "phone", platform: "android" },
      integrations: { platform: "android", protocolVersion: 4 },
    });
    closers.unshift(() => phone.close());
    const phoneDeviceId = await host.store.requireSelfDeviceId(phone.runnerId);
    const primaryFrames: string[] = [];
    phone.primary.socket.on("message", (frame) => {
      const { type } = JSON.parse(String(frame)) as { readonly type: string };
      primaryFrames.push(type);
    });
    for (const server of [
      { kind: "attach" as const, url: "http://127.0.0.1:12345/mcp" },
      { kind: "launch" as const, launch: { command: "node", args: ["x.js"] } },
      { kind: "start" as const, source: "app", start: "node server.js", page: true },
    ]) {
      const published = await host.api["commands.dispatch"]({
        type: "plugins.publish",
        name: `phone-${server.kind}`,
        idempotencyKey: randomUUID(),
        parts: { server: { ...server, targetDeviceId: phoneDeviceId } },
      });
      expect(published, server.kind).toMatchObject({
        ok: false,
        error: { code: "conflict", message: pluginServersPhoneReason },
      });
    }
    expect(await host.store.database.selectFrom("plugins").selectAll().execute()).toEqual([]);
    expect(await host.store.database.selectFrom("pluginServers").selectAll().execute()).toEqual([]);
    expect(primaryFrames.filter((type) => type.startsWith("host.app"))).toEqual([]);
    expect(
      phone.integrationsFrames.filter((type) => type.startsWith("host.integrations.mcp.")),
    ).toEqual([]);
  });

  it("refuses to start a server there, a migrated one included, writing nothing", async () => {
    const { host, computer, frames } = await released();
    const placed = await seedServerPlugin(host.store.database, {
      ownerId: host.ownerId,
      runnerId: computer.runnerId,
      name: "placed",
    });
    const migrated = await migratedServer(host, computer.runnerId);
    const placements = () =>
      host.store.database
        .selectFrom("pluginServers")
        .select(["pluginId", "generation", "desiredState", "lastError", "launchPending"])
        .orderBy("pluginId")
        .execute();
    const before = await placements();
    for (const pluginId of [placed, migrated]) {
      const started = await host.api["commands.dispatch"]({
        type: "plugins.server.start",
        pluginId,
        idempotencyKey: randomUUID(),
      });
      expect(started).toMatchObject({ ok: false, error: { message: pluginServersUpdateReason } });
    }
    expect(await attempts(host)).toEqual([]);
    expect(await placements()).toEqual(before);
    expect(frames.filter((type) => type.startsWith("host.app"))).toEqual([]);
    expect(computer.primary.socket.readyState).toBe(computer.primary.socket.OPEN);
  });

  it("runs a migrated server once its computer updates: it starts, stops confirmed and is removed", async () => {
    const { host, computer } = await released();
    const migrated = await migratedServer(host, computer.runnerId);
    const refused = await host.api["commands.dispatch"]({
      type: "plugins.server.start",
      pluginId: migrated,
      idempotencyKey: randomUUID(),
    });
    expect(refused).toMatchObject({ ok: false, error: { message: pluginServersUpdateReason } });

    // The same computer, updated: it proves the key it kept and runs MCP servers.
    const { runnerId } = computer;
    const { privateKey } = computer.primary;
    await computer.close();
    const state = await mkdtemp(join(tmpdir(), "released-runner-"));
    closers.push(() => rm(state, { recursive: true, force: true }));
    const updated = await connectComputerAppMachine(host, [], {
      enrolled: { runnerId, privateKey },
      desktop: { localMcp: new LocalMcpServers({ stateDirectory: state }) },
    });
    closers.unshift(() => updated.close());
    expect(updated.runnerId).toBe(runnerId);

    const started = await host.api["commands.dispatch"]({
      type: "plugins.server.start",
      pluginId: migrated,
      idempotencyKey: randomUUID(),
    });
    expect(started).toMatchObject({ ok: true });
    expect(
      await host.api["plugins.call"]({
        pluginId: migrated,
        tool: "ping",
        input: {},
        idempotencyKey: randomUUID(),
      }),
    ).toMatchObject({ ok: true });

    const stopped = await host.api["commands.dispatch"]({
      type: "plugins.server.stop",
      pluginId: migrated,
      idempotencyKey: randomUUID(),
    });
    expect(stopped).toMatchObject({ ok: true });
    // The computer confirmed each session ended, reconcile's start at reconnect included: no attempt
    // is left open, and each ran under the 0.1.808 ID that keeps its data found.
    const ran = await attempts(host);
    expect(ran.length).toBeGreaterThan(0);
    for (const attempt of ran)
      expect(attempt).toMatchObject({
        resourceId: migrated,
        transportResourceId: expect.stringMatching(/^isv_/u),
        terminalEvidenceAt: expect.any(Date),
      });

    const removed = await host.api["commands.dispatch"]({
      type: "plugins.remove",
      pluginId: migrated,
      idempotencyKey: randomUUID(),
    });
    expect(removed).toMatchObject({ ok: true });
    expect(
      await host.store.database
        .selectFrom("pluginServers")
        .select("pluginId")
        .where("pluginId", "=", migrated)
        .execute(),
    ).toEqual([]);
  });

  it("does not stall reconcile when a Runner with an open MCP server reconnects without plugin-servers-v1, and confirms close once capable again (kept for 0.1.808)", async () => {
    const host = await startMachineAccessWireHost(databaseUrl, {
      remoteAccess: true,
      manualRunner: true,
    });
    closers.unshift(() => host.close());
    const hosting = await connectCallerMachine(host, {
      name: "Hosting computer",
      token: host.hostingRunnerEnrollmentToken,
    });
    closers.unshift(() => hosting.close());

    // Start on a capable Runner with LocalMcpServers and open a launch MCP server.
    const state = await mkdtemp(join(tmpdir(), "released-reconcile-"));
    closers.push(() => rm(state, { recursive: true, force: true }));
    const capable1 = await connectComputerAppMachine(host, [], {
      desktop: { localMcp: new LocalMcpServers({ stateDirectory: state }) },
    });
    closers.unshift(() => capable1.close());
    const { runnerId } = capable1;
    const { privateKey } = capable1.primary;
    const pluginId = await migratedServer(host, runnerId);

    const started = await host.api["commands.dispatch"]({
      type: "plugins.server.start",
      pluginId,
      idempotencyKey: randomUUID(),
    });
    expect(started).toMatchObject({ ok: true });
    const openAttempts = await attempts(host);
    expect(openAttempts).toHaveLength(1);
    expect(openAttempts[0]!.terminalEvidenceAt).toBeNull();

    // Disconnect the capable Runner and reconnect the same Runner WITHOUT `plugin-servers-v1`.
    await capable1.close();
    const t0 = Date.now();
    const downgraded = await connectComputerAppMachine(host, [], {
      enrolled: { runnerId, privateKey },
      capabilities: releasedRunnerCapabilities,
    });
    closers.unshift(() => downgraded.close());

    // Wait for reconcile to record `lastError` promptly (well under the 30s MCP close timeout).
    await expect
      .poll(
        async () =>
          (
            await host.store.database
              .selectFrom("pluginServers")
              .select("lastError")
              .where("pluginId", "=", pluginId)
              .executeTakeFirst()
          )?.lastError,
        { timeout: 5_000 },
      )
      .toBe(pluginServersUpdateReason);
    expect(Date.now() - t0).toBeLessThan(10_000);
    // No `host.integrations.mcp.close` frame was sent to the downgraded Runner.
    expect(
      downgraded.integrationsFrames.filter((type) => type === "host.integrations.mcp.close"),
    ).toEqual([]);
    // The stale attempt stays unconfirmed until a capable Runner reconnects.
    expect(await attempts(host)).toMatchObject([
      { resourceId: pluginId, terminalEvidenceAt: null },
    ]);

    // Reconnect the same Runner WITH `plugin-servers-v1`: reconcile confirms the stale attempt,
    // clears lastError, and the server can be stopped with a confirmed close.
    await downgraded.close();
    const capable2 = await connectComputerAppMachine(host, [], {
      enrolled: { runnerId, privateKey },
      desktop: { localMcp: new LocalMcpServers({ stateDirectory: state }) },
    });
    closers.unshift(() => capable2.close());

    await expect
      .poll(
        async () =>
          (
            await host.store.database
              .selectFrom("pluginServers")
              .select("lastError")
              .where("pluginId", "=", pluginId)
              .executeTakeFirst()
          )?.lastError,
        { timeout: 10_000 },
      )
      .toBeNull();

    const stopped = await host.api["commands.dispatch"]({
      type: "plugins.server.stop",
      pluginId,
      idempotencyKey: randomUUID(),
    });
    expect(stopped).toMatchObject({ ok: true });
    const allAttempts = await attempts(host);
    expect(allAttempts.length).toBeGreaterThanOrEqual(1);
    for (const attempt of allAttempts)
      expect(attempt).toMatchObject({
        resourceId: pluginId,
        terminalEvidenceAt: expect.any(Date),
      });
  });
});
