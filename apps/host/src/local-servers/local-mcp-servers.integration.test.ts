import { localNamespace, localToolPath } from "../plugins/provider-names.js";
import { beforeEach } from "vitest";
import { clearPersonalMachineFixture } from "../runtime/private-machine-host.test-support.js";
/** Host-owner consent, exact launch binding, Runner execution and teardown on real sockets. */
import { randomUUID } from "node:crypto";
import WebSocket from "ws";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { IntegrationServerIdSchema } from "@opensteer/integration-core/ids";
import type { LocalMcpLaunch } from "@opensteer/integration-core/local-mcp";

import {
  AppServerManager,
  launchPluginPackage,
  LocalMcpServers,
  openAppTunnel,
  prepareIntegrationsModule,
  readComputerPluginPackage,
  type LocalMcpFrame,
} from "@opensteer/runner";
import { createId } from "@opensteer/core";
import { testRpcData } from "../server/test-host-api-request.js";
import {
  connectComputerAppMachine,
  integrationGateway,
  startFakeDesktop,
} from "../computer-apps/computer-apps.test-support.js";
import { failureMessage, pluginCall } from "../runtime/computer-apps.test-support.js";
import { AgentConnectionStore, PluginRegistryStore } from "@opensteer/database";
import { agentCommandDoor, agentCommandRegistry } from "../commands/agent-door.js";
import { dispatchCommand } from "../commands/dispatch.js";
import { OperationOutcomeUnknown } from "../agent-sessions/agent-session-service.js";
import { PluginOwnerApi, type PluginOwnerApiOptions } from "../plugins/plugin-owner-api.js";
import { connectAgent } from "../runtime/connected-agent.test-support.js";
import {
  HostAppRequestSchema,
  HostAppsSyncSchema,
  RunnerDescriptorSchema,
  runEventsCapability,
  runnerAgentStopCapability,
  runnerIntegrationsProtocolVersion,
  type AppRuntimeSpec,
  type PluginCommand,
} from "@opensteer/protocol";
import { fileURLToPath } from "node:url";
import { RunFileRelay } from "../agents/run-file-relay.js";
import {
  createInProcessHomeFilesTransport,
  testNativeFsHelperBinary,
} from "../threads/home-files.test-support.js";
import type { HomeFilesTransport } from "../threads/rooted-file-reader.js";
import type { AdministrationService } from "../administration/administration-service.js";
import { AppService } from "../apps/app-service.js";
import { RunnerRegistry } from "@opensteer/orchestration";
import { sql } from "kysely";
import { z } from "zod";
import {
  closed,
  connectCallerMachine,
  connectPrimary,
  configurePersonalRemoteAccess,
  createMachineAccessDatabase,
  dispatchCallerRun,
  enrollmentToken,
  startPrivateMachineHost,
  waitForCondition,
  type MachineAccessHost,
  type PrivateMachineHost,
} from "../runtime/private-machine-host.test-support.js";

/** A primary Runner socket with a real app process, signed snapshot, and WebSocket tunnel. */
async function connectManagedAppRunner(
  host: PrivateMachineHost,
  root: string,
  label: string,
  home = false,
) {
  const runnerId = home ? host.hostingComputerId : createId("runner");
  const starts: AppRuntimeSpec[] = [];
  const manager = new AppServerManager({
    privateDirectory: join(root, "private"),
    pluginDataDirectory: join(root, "data"),
    resolveRoot: (spec, signal) =>
      spec.snapshotDigest
        ? launchPluginPackage({
            stateDirectory: root,
            digest: spec.snapshotDigest,
            fetchSnapshot: () => readComputerPluginPackage(spec.packageSource, signal),
          })
        : Promise.resolve(spec.folder.path),
    planLaunch: async () => (launch) => launch,
    terminate: async (_executionId, stop) => {
      await stop();
      return "proven";
    },
  });
  const descriptor = RunnerDescriptorSchema.parse({
    runnerId,
    bootId: `rbt_${randomUUID()}`,
    name: label,
    capabilities: [runEventsCapability, runnerAgentStopCapability],
    modules: {
      agents: {
        environmentIds: [home ? host.ownerEnvironmentId : createId("environment")],
        harnessDrivers: [],
      },
      integrations: { platform: "darwin", protocolVersion: runnerIntegrationsProtocolVersion },
    },
    runnerKind: home ? "main" : "local",
    runtimeVersion: "integration",
  });
  const credentials = home
    ? { privateKey: host.hostingPrivateKey }
    : {
        token: await enrollmentToken(host, {
          allowedModules: ["agents", "integrations"],
          idempotencyKey: `apps-${runnerId}`,
          name: label,
        }),
      };
  const connect = async (previous?: Awaited<ReturnType<typeof connectPrimary>>) => {
    const socket = new WebSocket(`ws://127.0.0.1:${host.hostPort}/internal/v1/runners`);
    const lifetime = new AbortController();
    socket.once("close", () => lifetime.abort());
    const requests = new Map<string, AbortController>();
    socket.on("message", (data) => {
      const frame: unknown = JSON.parse(data.toString());
      const sync = HostAppsSyncSchema.safeParse(frame);
      const app = HostAppRequestSchema.safeParse(frame);
      const send = (value: unknown) => {
        if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(value));
      };
      if (sync.success) {
        const { requestId, fence, apps } = sync.data;
        const response = { type: "runner.apps.sync.result", requestId, fence };
        void manager.sync(apps, lifetime.signal).then(
          () => send({ ...response, ok: true }),
          (error: Error) => send({ ...response, ok: false, error: error.message }),
        );
      }
      if (!app.success) return;
      const request = app.data;
      if (request.type === "host.app.cancel") {
        requests.get(request.requestId)?.abort();
        return;
      }
      const control = new AbortController();
      requests.set(request.requestId, control);
      const signal = AbortSignal.any([control.signal, lifetime.signal]);
      const { requestId, fence } = request;
      const response = {
        type: "runner.app.result",
        requestId,
        fence,
        appId: "spec" in request ? request.spec.appId : request.appId,
        generation: "spec" in request ? request.spec.generation : request.generation,
      };
      void (async () => {
        if (request.type === "host.app.stop") {
          await manager.stop(request.appId, request.generation, request.removePrepared);
          return undefined;
        }
        if (request.type === "host.app.start") {
          starts.push(request.spec);
          return manager.start(request.spec, signal);
        }
        if (!manager.running(request.spec)) throw new Error("App is stopped");
        const tunnel = await openAppTunnel(
          { hostUrl: host.origin, mode: "development", controlCaPath: undefined },
          request.ticket,
          request.spec.port,
          signal,
          signal,
        );
        void tunnel.done.then(() => requests.delete(requestId));
        return request.spec.port;
      })().then(
        (port) => {
          if (request.type !== "host.app.connect") requests.delete(requestId);
          send({ ...response, ok: true, ...(port === undefined ? {} : { port }) });
        },
        (error: Error) => {
          requests.delete(requestId);
          send({ ...response, ok: false, error: error.message });
        },
      );
    });
    return connectPrimary(
      host.hostPort,
      descriptor,
      previous ? { privateKey: previous.privateKey } : credentials,
      socket,
    );
  };
  let primary = await connect();
  const disconnect = async () => {
    primary.socket.close();
    await closed(primary.socket);
    await manager.stopAll();
  };
  return {
    starts,
    runnerId,
    close: disconnect,
    disconnect,
    setAgentsStopped(stopped: boolean) {
      primary.socket.send(
        JSON.stringify({
          ...primary.fence,
          ...(stopped
            ? { type: "runner.agents.stopped", stoppedAt: new Date().toISOString() }
            : { type: "runner.agents.resumed" }),
        }),
      );
    },
    reconnect: async () => {
      primary = await connect(primary);
    },
  };
}

const baseDatabaseUrl = process.env.OPENSTEER_TEST_DATABASE_URL;
// These need a PostgreSQL test database, which `pnpm test:integration` provides.
const integration = baseDatabaseUrl ? describe : describe.skip;
let database: Awaited<ReturnType<typeof createMachineAccessDatabase>> | undefined;
let databaseUrl = "postgres://unconfigured";

integration("MCP servers on a computer", () => {
  beforeEach(() => clearPersonalMachineFixture(databaseUrl!));
  beforeAll(async () => {
    database = await createMachineAccessDatabase(baseDatabaseUrl ?? "");
    databaseUrl = database.url;
  }, 120_000);

  afterAll(async () => {
    await database?.drop();
    database = undefined;
  }, 120_000);

  let closeCurrent: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await closeCurrent?.();
    closeCurrent = undefined;
  }, 60_000);

  it("publishes a single version of sandbox, pages and Runner tools with separately scoped calls", async () => {
    const { pluginFixtureFiles, pluginFixtureRegistry } = (await import(
      fileURLToPath(new URL("../../../../scripts/plugin-engine/fixture.ts", import.meta.url))
    )) as {
      pluginFixtureFiles(revision: number): { path: string; content: string }[];
      pluginFixtureRegistry(): Promise<{ origin: string; close(): Promise<void> }>;
    };
    const catalog = await pluginFixtureRegistry();
    const closers: Array<() => Promise<unknown>> = [() => catalog.close()];
    closeCurrent = async () => {
      for (const close of closers) await close().catch(() => undefined);
    };
    const relay = new RunFileRelay();
    let transport: HomeFilesTransport;
    const host = await startPrivateMachineHost(databaseUrl, {
      remoteAccess: true,
      pluginEngine: { npmRegistry: catalog.origin, catalogUrl: `${catalog.origin}/catalog` },
      homeFilesTransport: {
        relay,
        requestHomeFile: (...args) => transport.requestHomeFile(...args),
      },
    });
    transport = createInProcessHomeFilesTransport({
      relay,
      runnerId: host.agentHome.computerId,
      agentHomePath: host.agentHome.path,
      helperBinary: testNativeFsHelperBinary,
    }).transport;
    closers.unshift(() => host.close());
    const work = await mkdtemp(join(tmpdir(), "opensteer-composite-"));
    closers.push(() => rm(work, { recursive: true, force: true }));
    const fixture = await pluginFixture(work);
    const prepared = await prepareIntegrationsModule({ dataDirectory: work, platform: "darwin" });
    if (!prepared?.localMcp) throw new Error("The test Runner needs its local MCP module");
    const runner = await connectComputerAppMachine(host, prepared.providers, {
      desktop: { localMcp: prepared.localMcp },
    });
    closers.unshift(() => runner.close());
    await waitForCondition(async () =>
      Boolean(host.runtime.computerApps.mcpServerFence(runner.runnerId)),
    );
    const { database: db } = host.store;
    const registry = new PluginRegistryStore(db);
    const deviceId = await host.store.requireSelfDeviceId(runner.runnerId);
    const command = (body: PluginCommand) =>
      testRpcData(host.origin, "commands.dispatch", body, { headers: host.ownerHeaders });
    const writeSource = async (revision: number, tool = "read") => {
      for (const file of pluginFixtureFiles(revision)) {
        const path = join(host.agentHome.path, "composite", file.path);
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, file.content.replace("  read:", `  ${tool}:`));
      }
    };
    await writeSource(1);
    await writeFile(join(host.agentHome.path, "front.html"), "<title>Composite page</title>");
    const shape: Extract<PluginCommand, { type: "plugins.publish" }> = {
      type: "plugins.publish",
      idempotencyKey: "composite-initial",
      name: "Composite fixture",
      parts: {
        sandbox: { path: "composite" },
        pages: { path: "front.html" },
        server: {
          kind: "launch",
          targetDeviceId: deviceId,
          launch: {
            command: "node",
            args: [join(fixture.plugin, "server.cjs")],
            env: { ...fixture.registration.launch.env, PLUGIN_COUNTER: "1" },
          },
        },
      },
    };
    const homeId = await host.store.requireSelfDeviceId(host.agentHome.computerId);
    const home = await db
      .selectFrom("devices")
      .select("accessPolicy")
      .where("id", "=", homeId)
      .executeTakeFirstOrThrow();
    await db
      .updateTable("devices")
      .set({ accessPolicy: sql`${JSON.stringify({ ...home.accessPolicy, apps: false })}::jsonb` })
      .where("id", "=", homeId)
      .execute();
    const publisher = await connectAgent(host, { scope: "everything" });
    closers.unshift(() => publisher.close());
    const packages = host.runtime.localServers;
    const thrownInstall = vi
      .spyOn(host.runtime.plugins, "install")
      .mockRejectedValueOnce(new Error("Engine install fixture interrupted"));
    try {
      await expect(
        command({ ...shape, name: "Throwing composite", idempotencyKey: "throwing-composite" }),
      ).rejects.toThrow();
    } finally {
      thrownInstall.mockRestore();
    }
    expect(await registry.pendingServerComponents()).toEqual([]);
    expect(await packages.options.store.localMcp.list()).toEqual([]);

    // Reconstruct a Home that shut down after writing the verified backing and before
    // the engine transaction could claim the reservation.
    const packageId = `iin_${randomUUID()}`;
    const interrupted = await registry.reserveServerComponent(
      host.ownerId,
      undefined,
      packageId,
      "local-server",
      "crash-fixture",
    );
    const staged = await packages.add(
      { userId: host.ownerId },
      {
        name: "interrupted-composite",
        computerId: deviceId,
        launch: {
          command: "node",
          args: [join(fixture.plugin, "server.cjs")],
          env: fixture.registration.launch.env,
        },
      },
      "crash-fixture",
      undefined,
      { command: shape, componentPackageId: packageId },
    );
    expect(await registry.componentBackend(host.ownerId, interrupted.pluginId)).toBeDefined();
    const restarted = new PluginOwnerApi({
      registry,
      ...({
        service: host.runtime.plugins,
        published: { registry, packages, servers: packages.options.localServers },
        changed: () => {},
      } as unknown as Omit<PluginOwnerApiOptions, "registry">),
    });
    await restarted.recoverServerPublications();
    expect(await registry.pendingServerComponents()).toEqual([]);
    expect(await registry.componentBackend(host.ownerId, interrupted.pluginId)).toBeUndefined();
    expect(await packages.options.store.plugins.list()).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ id: staged.server.pluginId })]),
    );
    const published = await publisher.call("opensteer_command", { command: shape });
    expect(published.structuredContent).toMatchObject({
      status: "done",
      result: { pluginId: expect.any(String), version: 1 },
    });
    const first = published.structuredContent!.result as { pluginId: string; version: number };
    const id = first.pluginId;
    expect(await registry.staticPage(host.ownerId, id)).toMatchObject({
      sha256: expect.any(String),
    });
    const backend = (await registry.serverBackend(host.ownerId, id))!;
    expect(backend).toMatchObject({ kind: "local-server", activeVersion: first.version });
    const serverId = IntegrationServerIdSchema.parse(backend.legacyId);
    const runnerState = () => host.runtime.localServers.options.store.localMcp.get(serverId);
    expect(await runnerState()).toMatchObject({ runtimeRequested: false });

    const whole = await connectAgent(host, {
      scope: "selected",
      tasks: false,
      resources: [
        { kind: "plugin", target: { kind: "installed", pluginId: id }, access: "read-write" },
      ],
    });
    const device = await connectAgent(host, {
      scope: "selected",
      tasks: false,
      resources: [{ kind: "device", deviceId }],
    });
    closers.unshift(
      () => whole.close(),
      () => device.close(),
    );
    const state = (agent: typeof device, type: "plugins.server.start" | "plugins.server.stop") =>
      agent.call("opensteer_command", {
        command: { type, pluginId: id },
      });
    expect(JSON.stringify(await state(publisher, "plugins.server.start"))).toContain(
      '"status":"done"',
    );
    const call = (agent: typeof device, tool: string, input: Record<string, unknown>) =>
      agent.call("plugin_call", {
        calls: { path: `tools["composite-fixture"].${tool}`, input },
        operationKey: randomUUID(),
      });
    expect(JSON.stringify(await call(whole, "read", { amount: 41 }))).toContain("42");
    expect(JSON.stringify(await call(whole, "echo", { text: "Runner response" }))).toContain(
      "echo: Runner response",
    );
    expect(JSON.stringify(await call(device, "echo", { text: "Device only" }))).toContain(
      "echo: Device only",
    );
    expect(JSON.stringify(await call(whole, "echo", { text: "counter" }))).toContain("counter:1");
    expect((await call(device, "read", { amount: 41 })).structuredContent).toMatchObject({
      error: { code: "not_found" },
    });
    const inventory = (await whole.call("discover", { query: "Composite fixture" }))
      .structuredContent;
    expect(inventory).toMatchObject({ items: [{ id: 'tools["composite-fixture"]' }] });
    const deviceTools = await device.call("discover", { id: 'tools["composite-fixture"]' });
    expect(JSON.stringify(deviceTools)).toContain(".echo");
    expect(JSON.stringify(deviceTools)).not.toContain(".reviewed");

    await writeSource(2, "echo");
    await expect(
      command({ ...shape, pluginId: id, idempotencyKey: "composite-tool-collision" }),
    ).rejects.toThrow(/both declare the tool.*echo/);
    expect((await registry.backend(host.ownerId, id))?.activeVersion).toBe(first.version);
    await writeSource(2);
    const second = (await command({
      ...shape,
      pluginId: id,
      idempotencyKey: "composite-update",
    })) as typeof first;
    expect(second).toMatchObject({ pluginId: id, version: first.version + 1 });
    expect(await runnerState()).toMatchObject({ runtimeRequested: false });
    expect(JSON.stringify(await call(whole, "read", { amount: 41 }))).toContain("43");
    expect((await registry.serverBackend(host.ownerId, id))?.legacyId).toBe(serverId);
    expect(JSON.stringify(await state(publisher, "plugins.server.start"))).toContain(
      '"status":"done"',
    );
    expect(JSON.stringify(await call(whole, "echo", { text: "counter" }))).toContain("counter:2");
    await command({
      type: "plugins.version.activate",
      idempotencyKey: "composite-rollback",
      pluginId: id,
      version: first.version,
    });
    expect(await registry.serverBackend(host.ownerId, id)).toMatchObject({ legacyId: serverId });
    expect(await runnerState()).toMatchObject({ runtimeRequested: false });
    expect(JSON.stringify(await state(publisher, "plugins.server.start"))).toContain(
      '"status":"done"',
    );
    expect(await runnerState()).toMatchObject({ runtimeOwnerAttemptId: expect.any(String) });
    const destinationWork = await mkdtemp(join(tmpdir(), "opensteer-composite-destination-"));
    closers.push(() => rm(destinationWork, { recursive: true, force: true }));
    const destinationModule = await prepareIntegrationsModule({
      dataDirectory: destinationWork,
      platform: "darwin",
    });
    if (!destinationModule?.localMcp) throw new Error("The destination needs its local MCP module");
    const destination = await connectComputerAppMachine(host, destinationModule.providers, {
      desktop: { localMcp: destinationModule.localMcp },
    });
    closers.unshift(() => destination.close());
    await waitForCondition(async () =>
      Boolean(host.runtime.computerApps.mcpServerFence(destination.runnerId)),
    );
    const destinationId = await host.store.requireSelfDeviceId(destination.runnerId);
    const move = await command({
      type: "plugins.server.place",
      idempotencyKey: "composite-place",
      pluginId: id,
      targetDeviceId: destinationId,
      version: first.version,
    });
    expect(move).toMatchObject({ type: "plugins.server.place", version: first.version });
    expect(await runnerState()).toMatchObject({
      runnerId: destination.runnerId,
      runtimeRequested: true,
      runtimeOwnerAttemptId: null,
      runtimeStartKey: null,
    });
    expect(JSON.stringify(await call(whole, "echo", { text: "counter" }))).toContain("counter:1");
    expect(
      (
        await publisher.call("opensteer_command", {
          command: {
            type: "plugins.server.place",
            idempotencyKey: "composite-place-back",
            pluginId: id,
            targetDeviceId: deviceId,
            version: first.version,
          },
        })
      ).structuredContent,
    ).toMatchObject({ status: "done" });
    expect(await runnerState()).toMatchObject({
      runnerId: runner.runnerId,
      runtimeRequested: true,
      runtimeOwnerAttemptId: expect.any(String),
    });
    expect(JSON.stringify(await call(whole, "echo", { text: "counter" }))).toContain("counter:3");
    await command({
      type: "plugins.server.stop",
      pluginId: id,
      idempotencyKey: "stop-before-place",
    });
    for (const targetDeviceId of [destinationId, deviceId]) {
      await command({
        type: "plugins.server.place",
        pluginId: id,
        targetDeviceId,
        version: first.version,
        idempotencyKey: `stopped-place:${targetDeviceId}`,
      });
      expect(await runnerState()).toMatchObject({
        runtimeRequested: false,
        runtimeOwnerAttemptId: null,
      });
    }
    expect(JSON.stringify(await call(whole, "read", { amount: 41 }))).toContain("42");
    expect(JSON.stringify(await state(publisher, "plugins.server.start"))).toContain(
      '"status":"done"',
    );
    const active = await db
      .selectFrom("pluginServerAttempts")
      .select("id")
      .where("connectionId", "=", publisher.id)
      .where("terminalEvidenceAt", "is", null)
      .executeTakeFirstOrThrow();
    await testRpcData(
      host.origin,
      "commands.dispatch",
      {
        type: "connection.revoke",
        connectionId: publisher.id,
        idempotencyKey: "composite-disconnect",
      },
      { headers: host.ownerHeaders },
    );
    await waitForCondition(async () =>
      Boolean(
        (
          await db
            .selectFrom("pluginServerAttempts")
            .select("terminalEvidenceAt")
            .where("id", "=", active.id)
            .executeTakeFirst()
        )?.terminalEvidenceAt,
      ),
    );
    expect(await runnerState()).toMatchObject({ runtimeRequested: false });
    await host.store.revokeRunner(runner.runnerId, host.ownerId);
    await command({ type: "plugins.remove", pluginId: id, idempotencyKey: "remove-composite" });
    expect(await registry.backend(host.ownerId, id)).toBeUndefined();
    expect(await runnerState()).toBeNull();
  }, 180_000);

  it("admits connected calls to standalone and composite managed HTTP tools through either entry point", async () => {
    const { pluginFixtureFiles, pluginFixtureRegistry } = (await import(
      fileURLToPath(new URL("../../../../scripts/plugin-engine/fixture.ts", import.meta.url))
    )) as {
      pluginFixtureFiles(revision: number): { path: string; content: string }[];
      pluginFixtureRegistry(): Promise<{ origin: string; close(): Promise<void> }>;
    };
    const catalog = await pluginFixtureRegistry();
    const closers: Array<() => Promise<unknown>> = [() => catalog.close()];
    closeCurrent = async () => {
      for (const close of closers) await close().catch(() => undefined);
    };
    const relay = new RunFileRelay();
    let transport: HomeFilesTransport;
    let fileRequests = 0;
    const host = await startPrivateMachineHost(databaseUrl, {
      remoteAccess: true,
      pluginEngine: { npmRegistry: catalog.origin, catalogUrl: `${catalog.origin}/catalog` },
      homeFilesTransport: {
        relay,
        requestHomeFile: (...args) => {
          fileRequests++;
          return transport.requestHomeFile(...args);
        },
      },
    });
    closers.unshift(() => host.close());
    transport = createInProcessHomeFilesTransport({
      relay,
      runnerId: host.agentHome.computerId,
      agentHomePath: host.agentHome.path,
      helperBinary: testNativeFsHelperBinary,
    }).transport;
    for (const file of pluginFixtureFiles(1)) {
      const path = join(host.agentHome.path, "sandbox", file.path);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, file.content);
    }
    const command = (body: PluginCommand) =>
      testRpcData(host.origin, "commands.dispatch", body, { headers: host.ownerHeaders });
    const db = host.store.database;
    const registry = new PluginRegistryStore(db);
    const folder = join(host.agentHome.path, "http-server");
    await mkdir(folder);
    const writeServer = (revision: number) =>
      writeFile(
        join(folder, "server.cjs"),
        `
      const { readFileSync, writeFileSync } = require("node:fs");
      const { basename, dirname, join } = require("node:path");
      const countFile = join(process.env.PLUGIN_DATA, "count");
      const runner = basename(dirname(dirname(process.env.PLUGIN_DATA)));
      require("node:http").createServer((request, reply) => {
        if (request.url !== "/mcp" || request.method !== "POST") {
          reply.writeHead(405).end();
          return;
        }
        request.setEncoding("utf8");
        let body = "";
        request.on("data", (part) => { body += part; });
        request.on("end", () => {
          const { id, method, params } = JSON.parse(body);
          if (id === undefined) {
            reply.writeHead(202).end();
            return;
          }
          const result = method === "initialize" ? {
            protocolVersion: "2025-03-26",
            capabilities: { tools: {} },
            serverInfo: { name: "fixture", version: "1" },
          } : method === "tools/list" ? { tools: [{
            name: "status",
            inputSchema: { type: "object" },
            annotations: { readOnlyHint: true },
          }, {
            name: "unspecified",
            inputSchema: { type: "object" },
          }] } : {
            content: [{ type: "text", text: "managed-http-ready " + status(params) }]
          };
          reply.writeHead(200, { "content-type": "application/json" })
            .end(JSON.stringify({ jsonrpc: "2.0", id, result }));
        });
      }).listen(Number(process.env.PORT), "127.0.0.1");
      function status(params) {
        let count = 0;
        try { count = Number(readFileSync(countFile, "utf8")); }
        catch (error) { if (error.code !== "ENOENT") throw error; }
        if (params.arguments?.increment) writeFileSync(countFile, String(++count));
        return ["revision-${revision}", runner, "count-" + count].join(" ");
      }
    `,
      );
    await writeServer(1);
    const runnersDirectory = await mkdtemp(join(tmpdir(), "opensteer-managed-http-"));
    closers.push(() => rm(runnersDirectory, { recursive: true, force: true }));
    const runner = await connectManagedAppRunner(host, join(runnersDirectory, "source"), "source");
    closers.unshift(() => runner.close());
    const deviceId = await host.store.requireSelfDeviceId(runner.runnerId);
    const homeDevice = await host.store.requireSelfDeviceId(host.agentHome.computerId);
    const all = await connectAgent(host, { scope: "everything" });
    const device = await connectAgent(host, {
      scope: "selected",
      tasks: false,
      resources: [{ kind: "device", deviceId }],
    });
    closers.unshift(
      () => all.close(),
      () => device.close(),
    );
    const server = {
      kind: "start",
      targetDeviceId: deviceId,
      source: "http-server",
      start: "node server.cjs",
      page: false,
      mcpPath: "/mcp",
    } as const;
    const homeRunner = await connectManagedAppRunner(
      host,
      join(runnersDirectory, "home"),
      "Home",
      true,
    );
    closers.unshift(() => homeRunner.close());
    const registered = await all.call("opensteer_command", {
      command: {
        type: "plugins.publish",
        idempotencyKey: "still-in-home",
        name: "In-place source",
        parts: { server: { ...server, targetDeviceId: homeDevice } },
      },
    });
    expect(registered.structuredContent).toMatchObject({
      status: "done",
      result: { pluginId: expect.any(String), version: 1 },
    });
    const inPlace = registered.structuredContent!.result as { pluginId: string; version: number };
    // A server that serves only MCP has no page: the one page check refuses a view of it.
    const noPage = await host.api["plugins.page.view"]({
      pluginId: inPlace.pluginId,
      theme: "dark",
    });
    expect(noPage.ok).toBe(false);
    expect(JSON.stringify(noPage)).toContain("not_found");
    await db
      .updateTable("devices")
      .set({
        accessPolicy: sql`jsonb_set(access_policy, '{apps}', 'false'::jsonb)`,
      })
      .where("id", "=", homeDevice)
      .execute();
    await writeFile(join(host.agentHome.path, "blocked.html"), "<title>Stopped Home</title>");
    const stoppedHome = async () => {
      const machines = await host.api["machines.list"]({});
      return (
        machines.ok &&
        Boolean(
          machines.data.machines.find((machine) => machine.selfRunnerId === homeRunner.runnerId)
            ?.agentsStoppedSince,
        )
      );
    };
    homeRunner.setAgentsStopped(true);
    await waitForCondition(stoppedHome);
    const requestsBeforeStop = fileRequests;
    for (const command of [
      {
        type: "plugins.publish",
        name: "Blocked pages",
        parts: { pages: { path: "blocked.html" } },
      },
      {
        type: "plugins.server.place",
        pluginId: inPlace.pluginId,
        version: inPlace.version,
        targetDeviceId: deviceId,
      },
    ]) {
      const blocked = await all.call("opensteer_command", { command });
      expect(blocked.structuredContent).toMatchObject({ error: { code: "not_found" } });
    }
    expect(fileRequests).toBe(requestsBeforeStop);
    homeRunner.setAgentsStopped(false);
    await waitForCondition(async () => !(await stoppedHome()));
    await command({
      type: "plugins.remove",
      pluginId: inPlace.pluginId,
      idempotencyKey: "remove-in-place",
    });

    for (const composite of [false, true]) {
      const publication = await all.call("opensteer_command", {
        command: {
          type: "plugins.publish",
          name: composite ? "HTTP combined" : "HTTP standalone",
          parts: { server, ...(composite ? { sandbox: { path: "sandbox" } } : {}) },
        },
      });
      expect(publication.structuredContent).toMatchObject({
        status: "done",
        result: { pluginId: expect.any(String) },
      });
      const { pluginId } = publication.structuredContent!.result as { pluginId: string };
      if (composite)
        expect(
          (
            await all.call("opensteer_command", {
              command: { type: "plugins.server.start", pluginId },
            })
          ).structuredContent,
        ).toMatchObject({ status: "done" });
      const named = await connectAgent(host, {
        scope: "selected",
        tasks: false,
        resources: [
          { kind: "plugin", target: { kind: "installed", pluginId }, access: "read-write" },
        ],
      });
      closers.unshift(() => named.close());
      const slug = composite
        ? "http-combined"
        : localNamespace("http-standalone", `app_server_${pluginId}`);
      const path = localToolPath(slug, "status");
      for (const [grant, agent] of [
        ["everything", all],
        ["named", named],
        ["device", device],
      ] as const) {
        const caseName = `${composite ? "composite" : "standalone"} with ${grant}`;
        const response = await agent.call("plugin_call", { calls: { path, input: {} } });
        expect(JSON.stringify(response), caseName).toContain("managed-http-ready");
        expect(
          JSON.stringify(
            await agent.call("plugin_execute", {
              namespace: localToolPath(slug),
              code: `return await ${path}({});`,
            }),
          ),
          caseName,
        ).toContain("managed-http-ready");
      }
      if (!composite) {
        const executions = () =>
          db
            .selectFrom("pluginExecutions")
            .select(["id", "state", "engineUnsent"])
            .where("ownerCallDigest", "is not", null)
            .orderBy("id")
            .execute();
        const ownerCall = (tool: string) =>
          testRpcData(
            host.origin,
            "plugins.call",
            {
              pluginId,
              tool,
              input: {},
              idempotencyKey: randomUUID(),
            },
            { headers: host.ownerHeaders },
          );
        const before = await executions();
        const read = await ownerCall("status");
        expect(read.result).not.toHaveProperty("executionId");
        expect(await executions()).toEqual(before);
        const effect = await ownerCall("unspecified");
        expect(effect.result).toMatchObject({
          executionId: expect.any(String),
        });
        expect(effect.result).toMatchObject({ status: "completed" });
        const executionId = z.object({ executionId: z.string() }).parse(effect.result).executionId;
        expect(await executions()).toEqual(
          [
            ...before,
            {
              id: executionId,
              state: "completed",
              engineUnsent: null,
            },
          ].sort((a, b) => String(a.id).localeCompare(String(b.id))),
        );
      }
      if (composite) {
        const getBackend = () => registry.serverBackend(host.ownerId, pluginId);
        const initial = (await getBackend())!;
        const tool = (input: Record<string, unknown> = {}) =>
          all.call("plugin_call", {
            calls: { path, input },
            operationKey: randomUUID(),
          });
        const start = async () =>
          expect(
            (
              await all.call("opensteer_command", {
                command: { type: "plugins.server.start", pluginId },
              })
            ).structuredContent,
          ).toMatchObject({ status: "done" });
        expect(JSON.stringify(await tool({ increment: true }))).toContain(
          "revision-1 source count-1",
        );
        await writeServer(2);
        const update: Extract<PluginCommand, { type: "plugins.publish" }> = {
          type: "plugins.publish",
          pluginId,
          idempotencyKey: "http-update",
          name: "HTTP combined",
          parts: { server, sandbox: { path: "sandbox" } },
        };
        await expect(command(update)).resolves.toMatchObject({ pluginId, version: 2 });
        expect(await getBackend()).toMatchObject({ legacyId: initial.legacyId, activeVersion: 2 });
        await start();
        expect(JSON.stringify(await tool())).toContain("revision-2 source count-1");
        await command({
          type: "plugins.version.activate",
          pluginId,
          version: 1,
          idempotencyKey: "http-rollback",
        });
        expect(await getBackend()).toMatchObject({ legacyId: initial.legacyId, activeVersion: 1 });
        await start();
        expect(JSON.stringify(await tool())).toContain("revision-1 source count-1");

        // Interrupt the publication after the staged version and its reservation are durable.
        await writeServer(3);
        const crash = vi.spyOn(host.runtime.plugins, "install").mockImplementationOnce(async () => {
          await runner.disconnect();
          throw new Error("Home interrupted after staging its server");
        });
        try {
          await expect(
            command({ ...update, idempotencyKey: "interrupted-http-update" }),
          ).rejects.toThrow(/server could not be confirmed stopped/);
        } finally {
          crash.mockRestore();
        }
        expect(await registry.pendingServerComponents()).toMatchObject([
          { parentPluginId: pluginId, pluginId: expect.not.stringMatching(pluginId) },
        ]);
        expect(await getBackend()).toMatchObject({ activeVersion: initial.runtimeVersion });
        await runner.reconnect();
        await waitForCondition(async () => (await registry.pendingServerComponents()).length === 0);
        expect(await getBackend()).toMatchObject({
          legacyId: initial.legacyId,
          activeVersion: 1,
          runtimeVersion: initial.runtimeVersion,
        });
        await expect(
          command({ ...update, idempotencyKey: "interrupted-http-update" }),
        ).rejects.toThrow(/rolled back|outcome_unknown/);
        expect(await registry.pendingServerComponents()).toEqual([]);
        await command({
          type: "plugins.server.start",
          pluginId,
          idempotencyKey: "owner-start-before-move",
        });

        const destination = await connectManagedAppRunner(
          host,
          join(runnersDirectory, "destination"),
          "destination",
        );
        closers.unshift(() => destination.close());
        const targetDeviceId = await host.store.requireSelfDeviceId(destination.runnerId);
        await expect(
          command({
            type: "plugins.server.place",
            pluginId,
            version: 1,
            targetDeviceId,
            idempotencyKey: "http-move",
          }),
        ).resolves.toMatchObject({ type: "plugins.server.place", version: 1 });
        expect(JSON.stringify(await tool())).toContain("revision-1 destination count-0");
        expect(destination.starts).toHaveLength(1);
        expect(await getBackend()).toMatchObject({ activeVersion: 1, legacyId: initial.legacyId });
        await expect(
          all.call("opensteer_command", {
            command: {
              type: "plugins.server.place",
              pluginId,
              version: 1,
              targetDeviceId: deviceId,
              idempotencyKey: "http-move-back",
            },
          }),
        ).resolves.toMatchObject({ structuredContent: { status: "done" } });
        expect(JSON.stringify(await tool())).toContain("revision-1 source count-1");
        expect(
          await db
            .selectFrom("pluginServerAttempts")
            .selectAll()
            .where("resourceId", "=", initial.legacyId)
            .where("backend", "=", "http")
            .where("terminalEvidenceAt", "is", null)
            .executeTakeFirst(),
        ).toMatchObject({ runnerId: runner.runnerId, connectionId: all.id });
        await host.store.revokeRunner(runner.runnerId, host.ownerId);
        await command({ type: "plugins.remove", pluginId, idempotencyKey: "http-remove" });
        expect(await registry.backend(host.ownerId, pluginId)).toBeUndefined();
        expect(await registry.backend(host.ownerId, initial.runtimePluginId)).toBeUndefined();
        continue;
      }
      const row = await db
        .selectFrom("devices")
        .select("accessPolicy")
        .where("id", "=", deviceId)
        .executeTakeFirstOrThrow();
      const switchApps = (enabled: boolean) =>
        db
          .updateTable("devices")
          .set({
            accessPolicy: sql`jsonb_set(access_policy, '{apps}', to_jsonb(${enabled}::boolean))`,
          })
          .where("id", "=", deviceId)
          .execute();
      const callManagedMcp = AppService.prototype.callManagedMcp;
      const handoff = vi
        .spyOn(AppService.prototype, "callManagedMcp")
        .mockImplementationOnce(async function (this: AppService, input) {
          await switchApps(false);
          return callManagedMcp.call(this, input);
        });
      try {
        const refused = JSON.stringify(
          await all.call("plugin_call", { calls: { path, input: {} } }),
        );
        expect(refused).toMatch(/Apps.*(?:off|access)|(?:off|access).*Apps/i);
        expect(refused).not.toMatch(/computerId|computer_access_request|in this Run/);
        expect(refused).not.toContain("managed-http-ready");
      } finally {
        handoff.mockRestore();
        await switchApps(true);
      }
      const stopped = RunnerRegistry.prototype.agentsStoppedSince;
      for (const refusal of ["off", "stopped"] as const) {
        const activity = vi
          .spyOn(RunnerRegistry.prototype, "agentsStoppedSince")
          .mockImplementation(function (this: RunnerRegistry, id, generation) {
            return refusal === "stopped" && id === runner.runnerId
              ? new Date()
              : stopped.call(this, id, generation);
          });
        await db
          .updateTable("devices")
          .set({
            accessPolicy: sql`${JSON.stringify({ ...row.accessPolicy, agents: refusal !== "off" })}::jsonb`,
          })
          .where("id", "=", deviceId)
          .execute();
        const callsBefore = runner.starts.length;
        try {
          for (const command of [
            { type: "plugins.server.start", pluginId },
            { type: "plugins.server.place", pluginId, version: 1, targetDeviceId: deviceId },
            { type: "plugins.publish", name: "Refused server", parts: { server } },
          ]) {
            const reply = await all.call("opensteer_command", { command });
            expect(JSON.stringify(reply)).toContain("not_found");
          }
          expect(runner.starts).toHaveLength(callsBefore);
        } finally {
          activity.mockRestore();
          await db
            .updateTable("devices")
            .set({ accessPolicy: sql`${JSON.stringify(row.accessPolicy)}::jsonb` })
            .where("id", "=", deviceId)
            .execute();
        }
      }
    }
  }, 120_000);

  it("registers a connected MCP launch and its attempt atomically, with no registration when offline", async () => {
    const host = await startPrivateMachineHost(databaseUrl, { remoteAccess: true });
    const closers: Array<() => Promise<void>> = [() => host.close()];
    closeCurrent = async () => {
      for (const close of closers) await close().catch(() => undefined);
    };
    const dataDirectory = await mkdtemp(join(tmpdir(), "opensteer-mcp-publication-"));
    closers.push(() => rm(dataDirectory, { recursive: true, force: true }));
    const working = await pluginFixture(dataDirectory);
    const prepared = await prepareIntegrationsModule({ dataDirectory, platform: "darwin" });
    if (!prepared?.localMcp) throw new Error("The test Runner needs its local MCP module");
    const runner = await connectComputerAppMachine(host, prepared.providers, {
      desktop: { localMcp: prepared.localMcp },
    });
    closers.unshift(() => runner.close());
    const { database: db } = host.store;
    const deviceId = await host.store.requireSelfDeviceId(runner.runnerId);
    const connections = new AgentConnectionStore(db);
    const grant = {
      scope: "selected" as const,
      tasks: false,
      resources: [{ kind: "device" as const, deviceId }],
    };
    const agent = await connections.create({
      userId: host.ownerId,
      label: "MCP publisher",
      clientName: "MCP publisher",
      accessMode: "full-access",
      resource: "http://localhost/mcp",
      expiresAt: new Date(Date.now() + 60_000),
      grant,
    });
    await connections.connect(agent.id, { accessHash: randomUUID() });
    const caller = {
      kind: "connection" as const,
      accessMode: "full-access" as const,
      connectionId: agent.id,
      key: `connection:${agent.id}`,
      grantRevision: 1,
      grant,
      userId: host.ownerId,
    };
    const packages = host.runtime.localServers;
    const plugins = new PluginOwnerApi({
      registry: new PluginRegistryStore(db),
      ...({
        published: {
          registry: new PluginRegistryStore(db),
          packages,
          servers: packages.options.localServers,
          deviceRunner: (id: typeof deviceId) => host.store.getDeviceSelfRunnerId(id),
        },
        changed: () => {},
      } as unknown as Omit<PluginOwnerApiOptions, "registry">),
    });
    const door = agentCommandDoor({
      database: db,
      secretDigestKey: Buffer.alloc(32),
      registry: agentCommandRegistry({} as AdministrationService, undefined, undefined, plugins),
    });
    const publish = (name: string) => ({
      type: "plugins.publish" as const,
      idempotencyKey: name,
      name,
      parts: {
        server: {
          kind: "launch" as const,
          targetDeviceId: deviceId,
          launch: { command: "opensteer-missing-executable-for-test" },
        },
      },
    });
    await waitForCondition(async () =>
      Boolean(host.runtime.computerApps.mcpServerFence(runner.runnerId)),
    );
    await expect(
      dispatchCommand(caller, publish("failed-launch-fixture"), door),
    ).rejects.toMatchObject({
      code: "conflict",
    });
    const attempt = await db
      .selectFrom("pluginServerAttempts")
      .selectAll()
      .where("connectionId", "=", agent.id)
      .executeTakeFirstOrThrow();
    expect(attempt).toMatchObject({
      backend: "mcp",
      runnerId: runner.runnerId,
      terminalEvidenceAt: expect.any(Date),
      contactLostAt: null,
    });
    expect(
      await packages.options.store.localMcp.get(
        IntegrationServerIdSchema.parse(attempt.transportResourceId),
      ),
    ).toBeNull();
    expect(await packages.list(host.ownerId)).toEqual([]);
    const invalid = publish("invalid-launch-fixture");
    invalid.parts.server.launch.command = "/wrong/path/to/node";
    await expect(dispatchCommand(caller, invalid, door)).rejects.toMatchObject({
      code: "bad_request",
      message: expect.stringContaining("bare executable"),
    });
    const broken = join(dataDirectory, "broken.cjs");
    await writeFile(
      broken,
      `
      require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
        const { id, method } = JSON.parse(line);
        if (id === undefined) return;
        if (method === process.env.FAIL_METHOD) {
          console.log(JSON.stringify({ jsonrpc: "2.0", id, error: {
            code: -32602, message: "answered " + method
          } }));
          return;
        }
        const result = method === "initialize"
          ? { protocolVersion: "2025-03-26", capabilities: { tools: {} },
              serverInfo: { name: "broken", version: "1" } }
          : { tools: [], nextCursor: "repeated" };
        console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
      });
    `,
    );
    for (const [key, failMethod, message] of [
      ["protocol-init", "initialize", /answered initialize/],
      ["protocol-list", "tools/list", /answered tools\/list/],
      ["protocol-catalog", "none", /same page twice/i],
    ] as const) {
      const before = await db
        .selectFrom("pluginServerAttempts")
        .select((eb) => eb.fn.countAll<number>().as("count"))
        .where("connectionId", "=", agent.id)
        .executeTakeFirstOrThrow();
      const command = publish(key);
      await expect(
        dispatchCommand(
          caller,
          {
            ...command,
            parts: {
              server: {
                ...command.parts.server,
                launch: { command: "node", args: [broken], env: { FAIL_METHOD: failMethod } },
              },
            },
          },
          door,
        ),
      ).rejects.toThrow(message);
      expect(
        await db
          .selectFrom("commandAttempts")
          .select("state")
          .where("idempotencyKey", "=", key)
          .executeTakeFirst(),
      ).toEqual({ state: "failed" });
      const attempts = await db
        .selectFrom("pluginServerAttempts")
        .selectAll()
        .where("connectionId", "=", agent.id)
        .execute();
      expect(attempts).toHaveLength(Number(before.count) + 1);
      expect(attempts).toEqual(
        attempts.map(() =>
          expect.objectContaining({
            terminalEvidenceAt: expect.any(Date),
            contactLostAt: null,
          }),
        ),
      );
      expect(await packages.list(host.ownerId)).toEqual([]);
    }
    const stallDiscovery = join(dataDirectory, "stall-discovery");
    const stopAsPerson = (pluginId: string) =>
      testRpcData(
        host.origin,
        "commands.dispatch",
        {
          type: "plugins.server.stop",
          pluginId,
          idempotencyKey: randomUUID(),
        },
        { headers: host.ownerHeaders },
      );
    const startWorking = (key: string, pluginId?: string) =>
      dispatchCommand(
        caller,
        {
          type: "plugins.publish",
          name: "Working Launch Fixture",
          idempotencyKey: key,
          ...(pluginId ? { pluginId } : {}),
          parts: {
            server: {
              kind: "launch",
              targetDeviceId: deviceId,
              launch: {
                command: "node",
                args: [join(working.plugin, "server.cjs")],
                env: {
                  ...working.registration.launch.env,
                  FIXTURE_REVISION: key,
                  STALL_DISCOVERY: stallDiscovery,
                },
              },
            },
          },
        },
        door,
      );
    const started = await startWorking("start-working");
    expect(started).toMatchObject({ status: "done", output: { type: "plugins.publish" } });
    const pluginId = (started as { output: { pluginId: string } }).output.pluginId;
    // An agent names a server-only plugin naturally; its package takes a slug of that name.
    const named = () =>
      db
        .selectFrom("plugins")
        .select(["name", sql<string>`source->'installation'->>'title'`.as("title")])
        .where("id", "=", pluginId)
        .executeTakeFirstOrThrow();
    const packageNames = async () => {
      const backend = await new PluginRegistryStore(db).backend(host.ownerId, pluginId);
      return (await packages.options.store.plugins.list())
        .filter(({ id }) => id === backend?.packageId)
        .map(({ name }) => name);
    };
    expect(await named()).toEqual({
      name: "Working Launch Fixture",
      title: "Working Launch Fixture",
    });
    expect(await packageNames()).toEqual(["working-launch-fixture"]);
    const state = (terminal: boolean) =>
      db
        .selectFrom("pluginServerAttempts")
        .selectAll()
        .where("connectionId", "=", agent.id)
        .where("terminalEvidenceAt", terminal ? "is not" : "is", null);
    const firstStart = await state(false).executeTakeFirstOrThrow();
    expect(await startWorking("replace-working", pluginId)).toMatchObject({
      status: "done",
      output: { pluginId },
    });
    expect(await state(true).where("id", "=", firstStart.id).executeTakeFirst()).toMatchObject({
      contactLostAt: null,
    });
    const replacement = await state(false).executeTakeFirstOrThrow();
    // The person renames it; the package and its tool names keep the slug they were published under.
    await testRpcData(
      host.origin,
      "commands.dispatch",
      { type: "plugins.rename", pluginId, name: "Weekly Reports", idempotencyKey: randomUUID() },
      { headers: host.ownerHeaders },
    );
    expect(await named()).toEqual({ name: "Weekly Reports", title: "Weekly Reports" });
    expect(await packageNames()).toEqual(["working-launch-fixture"]);
    const renamed = await testRpcData(
      host.origin,
      "plugins.get",
      { pluginId },
      { headers: host.ownerHeaders },
    );
    expect(renamed).toMatchObject({ plugin: { id: pluginId, name: "Weekly Reports" } });
    await expect(
      dispatchCommand(
        caller,
        {
          type: "plugins.server.stop",
          idempotencyKey: "stop-working",
          pluginId,
        },
        door,
      ),
    ).resolves.toMatchObject({ status: "done" });
    expect(await state(true).where("id", "=", replacement.id).executeTakeFirst()).toMatchObject({
      contactLostAt: null,
    });
    expect(await state(false).execute()).toEqual([]);
    await expect(
      dispatchCommand(
        caller,
        {
          type: "plugins.server.start",
          idempotencyKey: "restart-working",
          pluginId,
        },
        door,
      ),
    ).resolves.toMatchObject({ status: "done" });
    const running = await state(false).executeTakeFirstOrThrow();
    const backend = await new PluginRegistryStore(db).backend(host.ownerId, pluginId);
    await packages.removePublishedServer(
      { userId: host.ownerId },
      {
        serverId: IntegrationServerIdSchema.parse(running.transportResourceId),
        packageId: backend!.packageId,
      },
      "remove-working",
    );
    expect(await state(true).where("id", "=", running.id).executeTakeFirst()).toMatchObject({
      contactLostAt: null,
    });
    await packages.add(
      { userId: host.ownerId },
      {
        name: "native-clean-failure",
        computerId: deviceId,
        launch: { command: "opensteer-missing-executable-for-test" },
      },
      "native-clean-failure",
    );
    await waitForCondition(async () =>
      (await packages.options.store.localMcp.list()).some(
        (row) =>
          row.pluginName === "native-clean-failure" &&
          Boolean(row.statusDetail) &&
          !row.runtimeRequested,
      ),
    );

    const unknownTarget = (await startWorking("discovery-target")) as {
      output: { pluginId: string };
    };
    await stopAsPerson(unknownTarget.output.pluginId);
    await writeFile(stallDiscovery, "");
    await expect(
      dispatchCommand(
        caller,
        {
          type: "plugins.server.start",
          pluginId: unknownTarget.output.pluginId,
          idempotencyKey: "discovery-lost",
        },
        door,
      ),
    ).rejects.toBeInstanceOf(OperationOutcomeUnknown);
    await rm(stallDiscovery);
    const unconfirmedDiscovery = await state(false).executeTakeFirstOrThrow();
    expect(
      await packages.options.store.localMcp.get(
        IntegrationServerIdSchema.parse(unconfirmedDiscovery.transportResourceId),
      ),
    ).toMatchObject({ runtimeRequested: false, runtimeOwnerAttemptId: null });
    await stopAsPerson(unknownTarget.output.pluginId);
    expect(
      await state(true).where("id", "=", unconfirmedDiscovery.id).executeTakeFirst(),
    ).toMatchObject({ terminalEvidenceAt: expect.any(Date), contactLostAt: null });

    const replacementTarget = (await startWorking("retire-start")) as {
      output: { pluginId: string };
    };
    const unretired = await state(false).executeTakeFirstOrThrow();
    const retire = vi
      .spyOn(packages.options.localServers, "retireServerSessions")
      .mockRejectedValueOnce(new Error("Retire acknowledgement lost"));
    try {
      await expect(
        startWorking("retire-lost", replacementTarget.output.pluginId),
      ).rejects.toBeInstanceOf(OperationOutcomeUnknown);
    } finally {
      retire.mockRestore();
    }
    const unsent = await state(true)
      .where("resourceId", "=", unretired.resourceId)
      .where("generation", ">", unretired.generation)
      .executeTakeFirstOrThrow();
    expect(unsent.contactLostAt).toBeNull();
    expect(await state(false).where("id", "=", unretired.id).executeTakeFirst()).toBeDefined();
    const allAttempts = await db
      .selectFrom("pluginServerAttempts")
      .select("id")
      .where("connectionId", "=", agent.id)
      .orderBy("id")
      .execute();
    const store = packages.options.store.localMcp;
    const abandon = store.abandonServerStreams.bind(store);
    const detached = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const abandonment = vi
      .spyOn(store, "abandonServerStreams")
      .mockImplementationOnce(async (...args) => {
        detached.resolve();
        await release.promise;
        return abandon(...args);
      });
    try {
      await runner.close();
      closers.shift();
      await detached.promise;
      await waitForCondition(
        async () => !host.runtime.computerApps.mcpServerFence(runner.runnerId),
      );
      for (let stop = 0; stop < 2; stop++) {
        await expect(stopAsPerson(replacementTarget.output.pluginId)).rejects.toThrow(
          /outcome_unknown/,
        );
        expect(await state(false).where("id", "=", unretired.id).executeTakeFirst()).toBeDefined();
      }
    } finally {
      release.resolve();
      abandonment.mockRestore();
    }
    await waitForCondition(async () =>
      Boolean((await state(true).where("id", "=", unretired.id).executeTakeFirst())?.contactLostAt),
    );
    await expect(
      dispatchCommand(caller, publish("offline-launch-fixture"), door),
    ).rejects.toMatchObject({
      code: "runner_offline",
      message: expect.stringContaining("not queued"),
    });
    expect(
      await db
        .selectFrom("plugins")
        .select("id")
        .where("name", "=", "offline-launch-fixture")
        .execute(),
    ).toEqual([]);
    expect(
      await db
        .selectFrom("pluginServerAttempts")
        .select("id")
        .where("connectionId", "=", agent.id)
        .orderBy("id")
        .execute(),
    ).toEqual(allAttempts);
    await host.store.revokeRunner(runner.runnerId, host.ownerId);
    await testRpcData(
      host.origin,
      "commands.dispatch",
      {
        type: "plugins.remove",
        pluginId: replacementTarget.output.pluginId,
        idempotencyKey: "remove-retired",
      },
      { headers: host.ownerHeaders },
    );
    expect(
      await new PluginRegistryStore(db).backend(host.ownerId, replacementTarget.output.pluginId),
    ).toBeUndefined();
    expect(
      await packages.options.store.localMcp.get(
        IntegrationServerIdSchema.parse(unretired.transportResourceId),
      ),
    ).toBeNull();
  }, 60_000);

  it("runs a plugin's server on the Mac where it was placed, and nowhere else", async () => {
    const artifactDirectory =
      process.env.OPENSTEER_LOCAL_MCP_E2E_ARTIFACT_DIR ??
      (await mkdtemp(join(tmpdir(), "opensteer-local-mcp-e2e-")));
    const steps: { readonly observed: unknown; readonly step: string }[] = [];
    const record = (step: string, observed: unknown) => steps.push({ observed, step });
    let failure: unknown = null;
    let serverState: (() => Promise<unknown>) | undefined;
    try {
      const work = await mkdtemp(join(tmpdir(), "opensteer-local-mcp-"));
      const fixture = await pluginFixture(work);
      const host = await startPrivateMachineHost(databaseUrl, { remoteAccess: true });
      // What the Host held for the server, written beside a failure.
      serverState = () => host.runtime.localServers.options.store.localMcp.list();
      const closers: (() => Promise<void>)[] = [() => host.close()];
      closeCurrent = async () => {
        for (const close of closers) await close().catch(() => undefined);
      };
      const caller = await connectCallerMachine(host, {
        name: "Caller",
        token: await host.hostingRunnerEnrollmentToken,
      });
      closers.unshift(() => caller.close());
      const desktop = await startFakeDesktop();
      closers.unshift(() => desktop.close());
      const prepare = async (dataDirectory: string) => {
        const prepared = await prepareIntegrationsModule({
          computerUseBridge: { token: desktop.token, url: desktop.url },
          dataDirectory,
          platform: "darwin",
        });
        const { computerUse, localMcp } = prepared ?? {};
        if (!prepared || !computerUse || !localMcp) {
          throw new Error("A Mac with its desktop runs MCP servers");
        }
        closers.push(async () => computerUse.close());
        return { computerUse, localMcp, providers: prepared.providers };
      };
      const runnerData = join(work, "runner");
      const mac = await prepare(runnerData);
      const computer = await connectComputerAppMachine(host, mac.providers, {
        desktop: { computerUse: mac.computerUse, localMcp: mac.localMcp },
      });
      closers.unshift(() => computer.close());

      // Install pins the launch to this Mac and starts discovery there.
      await host.runtime.localServers.installPackage({
        actorUserId: host.ownerId,
        directory: fixture.plugin,
        registration: fixture.registration,
        requestId: "local-mcp-install",
        runnerId: computer.runnerId,
      });
      const server = await serverRow(host);
      const namespace = localNamespace("notes-fixture", `app_server_${server.id}`);
      expect(server.transport).toMatchObject({ runnerId: computer.runnerId, type: "runner" });
      const launch = (server.transport as { readonly launch: LocalMcpLaunch }).launch;
      expect(launch).toMatchObject({ command: "sh", type: "stdio" });
      const expectNoLaunchReview = async () => {
        const { requests } = await testRpcData(
          host.origin,
          "integration.computer.setup.list",
          {},
          {
            headers: host.ownerHeaders,
          },
        );
        expect(requests.filter(({ kind }) => kind === "server")).toEqual([]);
      };
      await expectNoLaunchReview();
      await waitForCondition(async () => (await serverRow(host)).status === "active", 30_000);
      const tools = await host.store.database
        .selectFrom("pluginServerTools as tool")
        .innerJoin("pluginServers as server", "server.pluginId", "tool.pluginId")
        .select("tool.name")
        .whereRef("tool.version", "=", "server.version")
        .whereRef("tool.generation", "=", "server.generation")
        .where("tool.status", "=", "active")
        .orderBy("tool.name", "asc")
        .execute();
      expect(tools.map(({ name }) => name)).toEqual([
        "crash",
        "echo",
        "huge",
        "malformed",
        "note",
        "orphan",
        "pid",
        "unframed",
      ]);
      expect(await readPid(fixture.pidFile)).not.toBeNull();
      record("started and discovered", tools);

      const fence = {
        auxiliaryStreamId: "rax_00000000-0000-4000-8000-000000000000",
        bootId: "rbt_00000000-0000-4000-8000-000000000000",
        connectionGeneration: 1,
        connectionId: "rcn_00000000-0000-4000-8000-000000000000",
        connectionLeaseId: "rls_00000000-0000-4000-8000-000000000000",
        module: "integrations",
        runnerId: computer.runnerId,
      } as const;
      // A spawn error can both reject start() and emit onerror. It still ends
      // one session exactly once, with no spurious opened frame.
      const failedLaunch: LocalMcpLaunch = {
        type: "stdio",
        command: join(work, "missing-program"),
        args: [],
        cwd: work,
        env: {},
      };
      const failedFrames: LocalMcpFrame[] = [];
      const failing = new LocalMcpServers();
      failing.attach(async (frame) => {
        failedFrames.push(frame);
      });
      await failing.open({
        ...fence,
        launch: failedLaunch,
        module: "integrations",
        runnerId: computer.runnerId,
        serverId: server.id,
        sessionId: randomUUID(),
        type: "host.integrations.mcp.open",
      } as Parameters<LocalMcpServers["open"]>[0]);
      await waitForCondition(async () => failedFrames.length > 0);
      expect(failedFrames).toEqual([
        expect.objectContaining({
          type: "runner.integrations.mcp.closed",
          confirmed: true,
          error: expect.objectContaining({ code: "failed" }),
        }),
      ]);
      failing.detach();
      record("failed spawn closed exactly once", failedFrames);

      // 5. A Run's agent reaches the server on the Mac, and back.
      const run = await dispatchCallerRun(host, caller, {
        key: "local-mcp-run",
        title: "Take a note",
      });
      closers.unshift(() => run.complete());
      const gateway = await integrationGateway(run.integrationTools);
      closers.unshift(() => gateway.close());
      const listed = async () =>
        JSON.stringify((await gateway.call("plugin_search", { query: "echo" })).items).includes(
          JSON.stringify(`tools[${JSON.stringify(namespace)}].echo`).slice(1, -1),
        );
      const call = async (name: string, args: Record<string, unknown>) =>
        pluginResult(
          await pluginCall(gateway, `tools[${JSON.stringify(namespace)}].${name}`, args),
        );
      await waitForCondition(listed, 30_000);
      expect(said(await call("echo", { text: "hello" }))).toBe("echo: hello");
      expect(said(await call("note", { text: "buy milk" }))).toBe("noted");
      expect(await readFile(fixture.notesFile, "utf8")).toBe("buy milk\n");
      record("called through the gateway", { notes: await readFile(fixture.notesFile, "utf8") });

      // 6. Too large for the stream: that call fails, and the next one works.
      const huge = await call("huge", {});
      expect(huge.isError).toBe(true);
      expect(said(huge)).toBe(
        "notes-fixture's answer was too large to carry from Studio Mac; ask for less.",
      );
      expect(said(await call("echo", { text: "still here" }))).toBe("echo: still here");

      for (const name of ["unframed", "malformed"]) {
        const pid = await readPid(fixture.pidFile);
        if (pid === null) throw new Error("The server is running");
        const started = Date.now();
        const result = await call(name, {});
        expect(result.isError).toBe(true);
        expect(Date.now() - started).toBeLessThan(15_000);
        await waitForCondition(async () => !alive(pid), 5_000);
        expect(said(await call("echo", { text: name }))).toBe(`echo: ${name}`);
        record(`${name} output ended its process and session`, {
          elapsedMs: Date.now() - started,
          pid,
          result: said(result),
        });
      }

      // 7. A write whose answer was lost is unconfirmed, not failed.
      const crashed = await call("crash", {});
      expect(crashed.isError).toBe(true);
      expect(said(crashed)).toBe(
        "Studio Mac did not confirm this. Check whether it happened before trying again.",
      );
      expect(said(await call("echo", { text: "again" }))).toBe("echo: again");
      // The program exits cleanly, but a process it started still holds its
      // output: the session ends with the program, well before the call's
      // deadline, and takes that process with it.
      const orphaned = Date.now();
      expect(said(await call("orphan", {}))).toBe(
        "Studio Mac did not confirm this. Check whether it happened before trying again.",
      );
      expect(Date.now() - orphaned).toBeLessThan(15_000);
      const orphan = await readPid(`${fixture.pidFile}.orphan`);
      if (orphan === null) throw new Error("The program started a process");
      await waitForCondition(async () => !alive(orphan), 15_000);
      expect(said(await call("echo", { text: "after" }))).toBe("echo: after");
      record("large and lost answers", {
        crashed: said(crashed),
        huge: said(huge),
        orphan,
      });

      // 8. Offline: the program ends, its tools stay listed, a call says the Mac is away, and
      // they work again with the Mac.
      const running = await readPid(fixture.pidFile);
      if (running === null) throw new Error("The server is running");
      await computer.disconnectModule();
      await waitForCondition(async () => !alive(running), 15_000);
      const offline = await gateway.call("plugin_search", { namespace });
      expect(offline).toMatchObject({ unavailableApps: [] });
      expect(JSON.stringify(offline)).not.toContain("blocked");
      expect(await listed()).toBe(true);
      const away = await call("echo", { text: "away" });
      expect(away.isError).toBe(true);
      expect(said(away)).toContain("Studio Mac");
      // The person's Plugins screen says when the Mac is back.
      const ownerSees = async () =>
        (
          await testRpcData(
            host.origin,
            "plugins.installed.list",
            {},
            { headers: host.ownerHeaders },
          )
        ).local.find(({ id }) => id === `app_server_${server.id}`)?.unavailable ?? null;
      expect(await ownerSees()).toContain("Studio Mac");
      await computer.reconnectModule();
      await waitForCondition(async () => (await ownerSees()) === null, 30_000);
      expect(said(await call("echo", { text: "back" }))).toBe("echo: back");
      record("offline and back", { offline, away: said(away) });

      // Host-held exact-launch consent survives a fresh Runner instance.
      await computer.disconnectModule();
      const restarted = await prepare(join(work, "restarted-runner"));
      await computer.reconnectModule({
        computerUse: restarted.computerUse,
        localMcp: restarted.localMcp,
      });
      await waitForCondition(async () => (await serverRow(host)).status === "active", 30_000);
      expect(
        await host.store.database
          .selectFrom("computerAppSetupRequests")
          .select("id")
          .where("definitionId", "=", server.id)
          .execute(),
      ).toEqual([]);
      // 10. Installed again as it was, twice over, the second while the first
      // is still being listed: still approved, and listed again now.
      for (const key of ["local-mcp-reinstall", "local-mcp-reinstall-again"]) {
        await host.runtime.localServers.installPackage({
          actorUserId: host.ownerId,
          directory: fixture.plugin,
          registration: fixture.registration,
          requestId: key,
          runnerId: computer.runnerId,
        });
      }
      await waitForCondition(async () => (await serverRow(host)).status === "active", 30_000);
      expect(said(await call("echo", { text: "reinstalled" }))).toBe("echo: reinstalled");
      const reasked = await host.store.database
        .selectFrom("computerAppSetupRequests")
        .select("id")
        .where("kind", "=", "server")
        .execute();
      expect(reasked).toEqual([]);
      record("installed again", { reasked });

      // Replacing the launch or its files ends the old process and starts the new version.
      const discoveredLaunch = async () => {
        await waitForCondition(async () => (await serverRow(host)).status === "active", 30_000);
        await expectNoLaunchReview();
        return ((await serverRow(host)).transport as { readonly launch: LocalMcpLaunch }).launch;
      };
      const previous = Number(said(await call("pid", {})));
      expect(alive(previous)).toBe(true);
      await fixture.changeLaunch();
      await host.runtime.localServers.installPackage({
        actorUserId: host.ownerId,
        directory: fixture.plugin,
        registration: fixture.registration,
        requestId: "local-mcp-changed",
        runnerId: computer.runnerId,
      });
      await waitForCondition(async () => !alive(previous), 15_000);
      const command = await discoveredLaunch();
      expect(command).not.toEqual(launch);
      expect(said(await call("echo", { text: "changed" }))).toBe("echo: changed");
      record("installed with a changed launch", { previous, launch: command });

      // 11b. Registered again with one file changed: asked again, naming that file.
      const edited = Number(said(await call("pid", {})));
      await writeFile(
        join(fixture.plugin, "server.cjs"),
        `${await readFile(join(fixture.plugin, "server.cjs"), "utf8")}// tuned\n`,
      );
      await host.runtime.localServers.installPackage({
        actorUserId: host.ownerId,
        directory: fixture.plugin,
        registration: fixture.registration,
        requestId: "local-mcp-file-changed",
        runnerId: computer.runnerId,
      });
      await waitForCondition(async () => !alive(edited), 15_000);
      const file = await discoveredLaunch();
      expect(file.packageDigest).not.toBe(command.packageDigest);
      expect(said(await call("echo", { text: "edited" }))).toBe("echo: edited");
      record("installed with a changed file", { edited, launch: file });

      // 12. Uninstalled: nothing waits on the Mac and nothing runs.
      const last = Number(said(await call("pid", {})));
      expect(alive(last)).toBe(true);
      await host.runtime.localServers.uninstall({
        actorUserId: host.ownerId,
        installationId: server.installationId,
        requestId: "local-mcp-uninstall",
      });
      await waitForCondition(async () => !alive(last), 15_000);
      const leftover = await host.store.database
        .selectFrom("computerAppSetupRequests")
        .select("id")
        .where("kind", "=", "server")
        .execute();
      expect(leftover).toEqual([]);
      record("uninstalled", { leftover });
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      await mkdir(artifactDirectory, { recursive: true });
      await writeFile(
        join(artifactDirectory, "result.json"),
        `${JSON.stringify(
          {
            failure: failure instanceof Error ? failure.message : failure,
            passed: failure === null,
            servers: failure === null ? undefined : await serverState?.().catch(String),
            steps,
          },
          null,
          2,
        )}\n`,
      );
    }
  }, 240_000);

  it.each([true])(
    "starts and updates sealed-secret servers (Personal: %s)",
    async (personal) => {
      const work = await mkdtemp(join(tmpdir(), "opensteer-local-mcp-secrets-"));
      const fixture = await secretPluginFixture(work);
      const host = personal
        ? await startPrivateMachineHost(databaseUrl)
        : await startPrivateMachineHost(databaseUrl, { remoteAccess: true });
      const closers: (() => Promise<void>)[] = [() => host.close()];
      closeCurrent = async () => {
        for (const close of closers) await close().catch(() => undefined);
      };
      if (personal)
        await configurePersonalRemoteAccess(host, {
          schemaVersion: 1,
          mode: "private",
          routeOrigin: "https://personal.local-mcp.test",
        });
      const desktop = await startFakeDesktop();
      closers.unshift(() => desktop.close());
      const prepared = await prepareIntegrationsModule({
        computerUseBridge: { token: desktop.token, url: desktop.url },
        dataDirectory: join(work, "runner"),
        platform: "darwin",
      });
      if (!prepared?.computerUse || !prepared.localMcp) throw new Error("A Mac runs MCP servers");
      const { computerUse, localMcp } = prepared;
      closers.push(async () => computerUse.close());
      const computer = await connectComputerAppMachine(host, prepared.providers, {
        desktop: { computerUse, localMcp },
      });
      closers.unshift(() => computer.close());
      const dispatch = (key: string, command: Record<string, unknown>) =>
        testRpcData(
          host.origin,
          "commands.dispatch",
          { idempotencyKey: `${key}:${randomUUID()}`, ...command } as never,
          { headers: host.ownerHeaders },
        );
      const awaitServer = async (step: string, predicate: () => Promise<boolean>) => {
        try {
          await waitForCondition(predicate, 30_000);
        } catch (error) {
          const row = await serverRow(host);
          const state = await host.runtime.localServers.options.store.localMcp.get(row.id);
          throw new Error(
            `${step}: server is ${row.status}, requested=${state?.runtimeRequested}, detail=${row.statusDetail}`,
            { cause: error },
          );
        }
      };
      const started = (value: string) =>
        awaitServer(
          "Launch with corrected secrets",
          async () => (await readText(fixture.seenFile)) === value,
        );

      const install = (key: string, runnerId?: typeof computer.runnerId) =>
        host.runtime.localServers.installPackage({
          actorUserId: host.ownerId,
          directory: fixture.plugin,
          registration: fixture.registration,
          requestId: `${key}:${randomUUID()}`,
          runnerId,
        });
      await install("install", computer.runnerId);
      const server = await serverRow(host);
      const launch = (server.transport as { readonly launch: LocalMcpLaunch }).launch;
      expect(launch).toMatchObject({
        env: expect.not.objectContaining({ CAMERA_PASSWORD: expect.anything() }),
        secrets: [{ name: "CAMERA_PASSWORD", title: "Camera password" }],
      });
      const pluginId = (await new PluginRegistryStore(host.store.database).localServerId(
        server.id,
      ))!;
      const readPlugin = () =>
        testRpcData(host.origin, "plugins.get", { pluginId }, { headers: host.ownerHeaders });
      const yours = () =>
        testRpcData(
          host.origin,
          "plugins.server.secrets.list",
          { pluginId },
          { headers: host.ownerHeaders },
        ).then(({ secrets }) => secrets);
      expect(await yours()).toEqual([expect.objectContaining({ name: "CAMERA_PASSWORD" })]);
      const setSecrets = (secrets: Record<string, string>) =>
        dispatch("secrets", { secrets, pluginId, type: "plugins.server.secrets.set" });
      await expect(setSecrets({})).rejects.toThrow("Enter Camera password.");
      await expect(setSecrets({ CAMERA_PASSWORD: "x", OTHER: "y" })).rejects.toThrow(
        "This server doesn't ask for OTHER.",
      );
      expect(await readText(fixture.seenFile)).toBeNull();
      await setSecrets({ CAMERA_PASSWORD: "hunter2" });
      await awaitServer(
        "First secret entered",
        async () => (await serverRow(host)).status === "active",
      );
      await started("hunter2");
      const sealed = await host.store.database
        .selectFrom("pluginServerSecrets")
        .select("encryptedPayload")
        .where("sealedRecordId", "=", server.id)
        .executeTakeFirstOrThrow();
      expect(sealed.encryptedPayload.includes("hunter2")).toBe(false);
      const listed = JSON.stringify(
        await testRpcData(
          host.origin,
          "integration.platform.get",
          {},
          { headers: host.ownerHeaders },
        ),
      );
      expect(listed).not.toContain("hunter2");
      expect(listed).not.toContain("encryptedPayload");
      expect(await yours()).toEqual([expect.objectContaining({ name: "CAMERA_PASSWORD" })]);
      expect(JSON.stringify(await yours())).not.toContain("hunter2");

      // Changed: its running process ends, and the next starts with the new value.
      await dispatch("change", {
        secrets: { CAMERA_PASSWORD: "swordfish" },
        pluginId,
        type: "plugins.server.secrets.set",
      });
      await started("swordfish");
      // Values aren't part of the launch, so changing one asks nothing again.
      expect(
        await host.store.database
          .selectFrom("computerAppSetupRequests")
          .select("id")
          .where("kind", "=", "server")
          .execute(),
      ).toEqual([]);

      // A server that prints its secret as it fails: the reason the Host keeps,
      // lists and tells agents quotes its output, never the secret.
      await dispatch("leak", {
        secrets: { CAMERA_PASSWORD: "leaky-hunter3" },
        pluginId,
        type: "plugins.server.secrets.set",
      });
      await awaitServer(
        "Failed launch reports the diagnostic",
        async () => (await serverRow(host)).statusDetail?.includes("could not sign in") ?? false,
      );
      expect(await readPlugin()).toMatchObject({
        plugin: { server: { state: "failed" } },
        server: { kind: "stdio", state: "failed", desiredState: "stopped" },
      });
      expect((await serverRow(host)).statusDetail).not.toContain("leaky-hunter3");
      expect(await host.runtime.localServers.options.store.localMcp.get(server.id)).toMatchObject({
        runtimeRequested: false,
      });
      expect(
        JSON.stringify(
          await testRpcData(
            host.origin,
            "integration.platform.get",
            {},
            { headers: host.ownerHeaders },
          ),
        ),
      ).not.toContain("leaky-hunter3");
      await dispatch("unleak", {
        secrets: { CAMERA_PASSWORD: "swordfish" },
        pluginId,
        type: "plugins.server.secrets.set",
      });
      await started("swordfish");

      await dispatch("stop", { type: "plugins.server.stop", pluginId });
      expect(await serverRow(host)).toMatchObject({ status: "active", statusDetail: "Stopped." });
      const stopped = {
        plugin: { server: { state: "stopped" } },
        server: { kind: "stdio", state: "stopped", desiredState: "stopped" },
      };
      expect(await readPlugin()).toMatchObject(stopped);
      await setSecrets({ CAMERA_PASSWORD: "swordfish" });
      expect(await readPlugin()).toMatchObject(stopped);

      // A stop written before the status fix still reads as stopped.
      await host.store.database
        .updateTable("pluginServers")
        .set({ status: "needs-attention" })
        .where("pluginId", "=", pluginId)
        .executeTakeFirstOrThrow();
      expect(await readPlugin()).toMatchObject(stopped);
      await writeFile(fixture.seenFile, "");
      await dispatch("start", { type: "plugins.server.start", pluginId });
      await started("swordfish");

      // The new launch keeps secrets it still declares on the same computer.
      await fixture.changeLaunch();
      await writeFile(fixture.seenFile, "");
      await install("update");
      await started("swordfish:2");
      await awaitServer("Updated launch", async () => (await serverRow(host)).status === "active");
      expect((await serverRow(host)).transport).toMatchObject({ runnerId: computer.runnerId });
      // Registered again exactly so: nothing changes and nothing is asked.
      const before = await serverRow(host);
      const versions = await host.store.database
        .selectFrom("pluginVersions")
        .select(["pluginId", "version"])
        .orderBy("pluginId")
        .orderBy("version")
        .execute();
      await install("unchanged");
      expect(await serverRow(host)).toEqual(before);
      expect(
        await host.store.database
          .selectFrom("pluginVersions")
          .select(["pluginId", "version"])
          .orderBy("pluginId")
          .orderBy("version")
          .execute(),
      ).toEqual(versions);
      expect(
        await host.store.database
          .selectFrom("computerAppSetupRequests")
          .select("id")
          .where("kind", "=", "server")
          .execute(),
      ).toEqual([]);

      if (personal) {
        const declare = async (names: string[]) => {
          fixture.registration.launch!.secrets = names.length
            ? names.map((name) => ({ name, title: name }))
            : undefined;
          await install("declare");
        };
        await declare(["CAMERA_PASSWORD", "EXTRA_PASSWORD"]);
        await setSecrets({ EXTRA_PASSWORD: "extra" });
        await awaitServer(
          "Additional secret entered",
          async () => (await serverRow(host)).status === "active",
        );
        await declare(["RENAMED_PASSWORD"]);
        expect(
          await host.store.database
            .selectFrom("pluginServerSecrets")
            .select("sealedRecordId")
            .execute(),
        ).toEqual([]);
        await setSecrets({ RENAMED_PASSWORD: "renamed" });
        await awaitServer(
          "Renamed secret entered",
          async () => (await serverRow(host)).status === "active",
        );
        await declare([]);
        await awaitServer(
          "Secret removed from launch",
          async () => (await serverRow(host)).status === "active",
        );
        expect(
          await host.store.database
            .selectFrom("pluginServerSecrets")
            .select("sealedRecordId")
            .execute(),
        ).toEqual([]);
        expect(
          await host.store.database
            .selectFrom("computerAppSetupRequests")
            .select("id")
            .where("kind", "=", "server")
            .execute(),
        ).toEqual([]);
      }

      // Uninstalled: its secrets go with it.
      await host.runtime.localServers.uninstall({
        actorUserId: host.ownerId,
        installationId: server.installationId,
        requestId: "uninstall",
      });
      expect(
        await host.store.database
          .selectFrom("pluginServerSecrets")
          .select("sealedRecordId")
          .execute(),
      ).toEqual([]);
    },
    180_000,
  );
});

/** A plugin call as the old tests read a tool result: its text, and whether it failed. */
function pluginResult(result: Awaited<ReturnType<typeof pluginCall>>) {
  return result.failure === undefined
    ? {
        isError: false,
        text: typeof result.value === "string" ? result.value : JSON.stringify(result.value),
      }
    : { isError: true, text: failureMessage(result.failure) };
}
function said(result: ReturnType<typeof pluginResult>): string {
  return result.text;
}

async function readText(file: string): Promise<string | null> {
  try {
    return await readFile(file, "utf8");
  } catch {
    return null;
  }
}

/** A plugin whose one server asks for a camera password and records what it started with. */
async function secretPluginFixture(work: string) {
  const plugin = join(work, "plugin");
  await mkdir(plugin, { recursive: true });
  const require = createRequire(import.meta.url);
  const sdk = (path: string) =>
    JSON.stringify(require.resolve(`@modelcontextprotocol/sdk/${path}`));
  const seenFile = join(work, "seen.txt");
  const registration = {
    name: "camera-fixture",
    launch: {
      command: "node",
      args: ["${PLUGIN_ROOT}/server.cjs"],
      env: { SEEN_FILE: seenFile } as Record<string, string>,
      secrets: [
        {
          name: "CAMERA_PASSWORD",
          title: "Camera password",
          description: "The camera account password from the Tapo app.",
        },
      ] as { name: string; title: string; description?: string }[] | undefined,
    },
  };
  const writeLaunch = async (env: Record<string, string>) => {
    registration.launch.env = { SEEN_FILE: seenFile, ...env };
  };

  await writeFile(
    join(plugin, "server.cjs"),
    `const { writeFileSync } = require("node:fs");
const { Server } = require(${sdk("server/index.js")});
const { StdioServerTransport } = require(${sdk("server/stdio.js")});
const { ListToolsRequestSchema } = require(${sdk("types.js")});
writeFileSync(process.env.SEEN_FILE, (process.env.CAMERA_PASSWORD ?? "") + (process.env.CAMERA_EDITION ? ":" + process.env.CAMERA_EDITION : ""));
if (process.env.CAMERA_PASSWORD?.startsWith("leaky")) {
  console.error("could not sign in with " + process.env.CAMERA_PASSWORD);
  process.exit(1);
}
const server = new Server({ name: "camera-fixture", version: "1.0.0" }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [{ annotations: { readOnlyHint: true }, description: "Snapshot", inputSchema: { type: "object" }, name: "snapshot" }],
}));
server.connect(new StdioServerTransport());
`,
  );
  return {
    registration,
    changeLaunch: () => writeLaunch({ CAMERA_EDITION: "2" }),
    plugin,
    seenFile,
  };
}

async function serverRow(host: MachineAccessHost) {
  const [server] = await host.runtime.localServers.options.store.localMcp.list();
  if (!server) throw new Error("The installed Runner server is unavailable");
  return {
    ...server,
    transport: { type: "runner", runnerId: server.runnerId, launch: server.launch },
  };
}

async function readPid(file: string): Promise<number | null> {
  try {
    return Number((await readFile(file, "utf8")).trim());
  } catch {
    return null;
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * An Agent Plugin with one stdio MCP server: a program written with the MCP
 * SDK that echoes, appends notes to a file, answers larger than a stream
 * frame, or exits mid-call, and records its process id when it starts.
 */
async function pluginFixture(work: string) {
  const plugin = join(work, "plugin");
  await mkdir(plugin, { recursive: true });
  const require = createRequire(import.meta.url);
  const sdk = (path: string) =>
    JSON.stringify(require.resolve(`@modelcontextprotocol/sdk/${path}`));
  const pidFile = join(work, "server.pid");
  const notesFile = join(work, "notes.txt");
  const registration = {
    name: "notes-fixture",
    launch: {
      command: "sh",
      args: ["-c", 'node "$PLUGIN_ROOT/server.cjs"; exit $?'],
      env: { NOTES_FILE: notesFile, PID_FILE: pidFile } as Record<string, string>,
    },
  };
  const writeLaunch = async (env: Record<string, string>) => {
    registration.launch.env = { NOTES_FILE: notesFile, PID_FILE: pidFile, ...env };
  };

  await writeFile(
    join(plugin, "server.cjs"),
    `const { appendFileSync, existsSync, readFileSync, writeFileSync } = require("node:fs");
const { Server } = require(${sdk("server/index.js")});
const { StdioServerTransport } = require(${sdk("server/stdio.js")});
const { CallToolRequestSchema, ListToolsRequestSchema } = require(${sdk("types.js")});
writeFileSync(process.env.PID_FILE, String(process.pid));
const text = { type: "object", properties: { text: { type: "string" } }, required: ["text"] };
const server = new Server({ name: "notes-fixture", version: "1.0.0" }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => {
  if (process.env.STALL_DISCOVERY && existsSync(process.env.STALL_DISCOVERY))
    await new Promise(() => {});
  return { tools: [
    { annotations: { readOnlyHint: true }, description: "Echo", inputSchema: text, name: "echo" },
    { description: "Append a note", inputSchema: text, name: "note" },
    { annotations: { readOnlyHint: true }, description: "Too big", inputSchema: { type: "object" }, name: "huge" },
    { annotations: { readOnlyHint: true }, description: "Never ends its frame", inputSchema: { type: "object" }, name: "unframed" },
    { annotations: { readOnlyHint: true }, description: "Invalid JSON", inputSchema: { type: "object" }, name: "malformed" },
    { description: "Stop mid-call", inputSchema: { type: "object" }, name: "crash" },
    { annotations: { readOnlyHint: true }, description: "Its process", inputSchema: { type: "object" }, name: "pid" },
    { description: "Exit, leaving a process holding stdout", inputSchema: { type: "object" }, name: "orphan" },
  ] };
});
server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
  if (params.name === "echo" && process.env.PLUGIN_COUNTER && params.arguments.text === "counter") {
    const file = require("node:path").join(process.env.PLUGIN_DATA, "counter.txt");
    const value = (existsSync(file) ? Number(readFileSync(file, "utf8")) : 0) + 1;
    writeFileSync(file, String(value));
    return { content: [{ text: "counter:" + value, type: "text" }] };
  }
  if (params.name === "echo") return { content: [{ text: "echo: " + params.arguments.text, type: "text" }] };
  if (params.name === "note") {
    appendFileSync(process.env.NOTES_FILE, params.arguments.text + "\\n");
    return { content: [{ text: "noted", type: "text" }] };
  }
  if (params.name === "huge") return { content: [{ text: "x".repeat(1200000), type: "text" }] };
  if (params.name === "unframed" || params.name === "malformed") {
    process.stdout.write(params.name === "unframed" ? "x".repeat(17 * 1024 * 1024) : "not json\\n");
    await new Promise(() => {});
  }
  if (params.name === "crash") process.exit(3);
  if (params.name === "pid") return { content: [{ text: String(process.pid), type: "text" }] };
  if (params.name === "orphan") {
    const child = require("node:child_process").spawn("sleep", ["120"], { stdio: ["ignore", "inherit", "inherit"] });
    writeFileSync(process.env.PID_FILE + ".orphan", String(child.pid));
    process.exit(0);
  }
  throw new Error("Unknown tool");
});
server.connect(new StdioServerTransport());
`,
  );
  await mkdir(dirname(pidFile), { recursive: true });
  return {
    /** The same server, launched differently. */
    registration,
    changeLaunch: () => writeLaunch({ NOTES_EDITION: "2" }),
    notesFile,
    pidFile,
    plugin,
  };
}
