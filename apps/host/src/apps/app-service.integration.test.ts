import { DeviceIdSchema } from "@opensteer/core";
import Fastify from "fastify";
import { slackChannelProviderManifest } from "@opensteer/channel-core";
import { once } from "node:events";
import { createServer, request, type RequestListener, type Server } from "node:http";
import { Readable } from "node:stream";
import { IdentityService } from "@opensteer/identity";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { freePort } from "@opensteer/shared/test-support/loopbackPort";
import { appOriginKey } from "@opensteer/shared/appFrame";
import { closeHttpServerNow } from "@opensteer/shared/httpServer";
import { appCertificateNames, registerAppCertificateRoute } from "./app-certificate.js";
import { AppGateway, registryPages } from "./app-gateway.js";
import { testHostApiContext } from "../server/test-host-api-context.js";
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql, type Kysely } from "kysely";
import {
  appMaxBytes,
  createId,
  isRaisedBeforeEffect,
  OpensteerError,
  type AppId,
  type ComputerFolder,
  type RunId,
  type RunnerId,
  type ThreadId,
  type UserId,
} from "@opensteer/core";
import {
  AgentConnectionStore,
  admitExecution,
  authorizeTarget,
  AppStore,
  PluginRegistryStore,
  pluginServerAttempt,
  IntegrationPlatformStore,
  personalComputerGrant,
  TabStore,
  ChannelStore,
  withPersonalTransaction,
  type DatabaseSchema,
} from "@opensteer/database";
import {
  RunnerConnectionFenceSchema,
  type AppRuntimeSpec,
  type RunnerAppResult,
  type RunnerConnectionId,
} from "@opensteer/protocol";
import { expect, vi } from "vitest";
import { describeStore, enrollTestRunner } from "@opensteer/database/test-support/store";
import type { RunToolScope } from "../agents/run-tool-tokens.js";
import { startPersonalQueuedRunFixture } from "@opensteer/database/test-support/personal-run";
import { AppService } from "./app-service.js";
import { AppTunnelError, AppTunnelHub, type AppRunners } from "./app-tunnel-hub.js";
import { PluginOwnerApi, type PluginOwnerApiOptions } from "../plugins/plugin-owner-api.js";
import { agentCommandDoor, agentCommandRegistry } from "../commands/agent-door.js";
import type { AdministrationService } from "../administration/administration-service.js";
import { dispatchCommand } from "../commands/dispatch.js";
import { OperationOutcomeUnknown } from "../agent-sessions/agent-session-service.js";
import { readVerifiedPluginSnapshot } from "@opensteer/agent-plugins";
import { AppServerManager, launchPluginPackage, openAppTunnel } from "@opensteer/runner";
import { Server as McpServer } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { WebSocketServer } from "ws";

const html = "<title>First</title><body><h1>First</h1>";

type Fixture = {
  readonly userId: UserId;
  readonly environmentId: import("@opensteer/core").EnvironmentId;
  readonly thread: { readonly id: ThreadId };
  readonly run: { readonly id: RunId };
  readonly runnerId: RunnerId;
  readonly runnerBootId: string;
  readonly bindingGeneration: number;
};
function runScope(f: Fixture) {
  return {
    threadId: f.thread.id,
    runId: f.run.id,
    userId: f.userId,
    environmentId: f.environmentId,
  };
}
function toolScope(f: Fixture): RunToolScope {
  return {
    runId: f.run.id,
    threadId: f.thread.id,
    environmentId: f.environmentId,
    requestedBy: f.userId,
    runnerId: f.runnerId,
    runnerBootId: f.runnerBootId,
    bindingGeneration: f.bindingGeneration,
    aud: "opensteer-run-tools",
    iss: "opensteer-host",
    iat: Math.floor(Date.now() / 1000),
    exp: Math.floor(Date.now() / 1000) + 3600,
    jti: crypto.randomUUID(),
  };
}

const htmlFileRevision = `${"a".repeat(43)}.${"b".repeat(43)}`;

function htmlFiles(read: () => Buffer) {
  return {
    list: vi.fn(async () => ({
      parentKey: "",
      cursor: null,
      revision: "revision",
      entries: [
        {
          name: "index.html",
          key: "opaque_html_key",
          kind: "file" as const,
          executable: false,
          hidden: false,
          mode: 0o600,
          sizeBytes: read().length,
          revision: htmlFileRevision,
          modifiedAt: null,
        },
      ],
    })),
    download: vi.fn(async () => new Response(new Uint8Array(read()))),
  };
}

const offline: AppRunners = {
  appConnection: () => undefined,
  requestApp: async () => {
    throw new Error("No Runner is connected");
  },
  syncApps: async () => {
    throw new Error("No Runner is connected");
  },
};

// The facade still types its database on the pre-0026 schema; the tables are the same rows.
function appDatabase(database: unknown): Kysely<DatabaseSchema> {
  return database as Kysely<DatabaseSchema>;
}

function appCards(database: Kysely<DatabaseSchema>, runId: RunId) {
  return database
    .selectFrom("transcriptItems")
    .select(["pluginId as appId", "view"])
    .where("runId", "=", runId)
    .where("kind", "=", "plugin")
    .execute();
}

function serviceFor(
  database: unknown,
  agentHome: ComputerFolder,
  overrides: Partial<ConstructorParameters<typeof AppService>[0]> = {},
) {
  const store = new AppStore(appDatabase(database));
  const changes: AppId[][] = [];
  const removedTabs: AppId[] = [];
  const service = new AppService({
    dataDirectory: tmpdir(),
    apps: store,
    files: htmlFiles(() => Buffer.from(html)),
    agentHome: async () => agentHome,
    tokens: { reauthorize: async (scope) => scope },
    tunnels: new AppTunnelHub(offline),
    tabs: {
      removeTabs: async (_tx, appId) => {
        removedTabs.push(appId);
        return [];
      },
    },
    changed: (_ownerId, appIds) => changes.push(appIds),
    ...overrides,
  });
  return { service, store, changes, removedTabs };
}

describeStore("published app HTML", (it) => {
  it("keeps HTML and bundle blobs referenced by a package's pages when collecting garbage", async ({
    storeFixture: f,
  }) => {
    const fixture = await f.startRunFixture("retain-mcp-pages-blobs");
    const directory = await mkdtemp(join(tmpdir(), "opensteer-mcp-pages-gc-"));
    const { service } = serviceFor(f.database, fixture.agentHome, { dataDirectory: directory });
    const plugin = `app_${crypto.randomUUID()}`;
    const htmlDigest = "a".repeat(64);
    const bundleDigest = "b".repeat(64);
    const orphan = "c".repeat(64);
    try {
      await mkdir(join(directory, "apps", "blobs"), { recursive: true });
      await writeFile(join(directory, "apps", htmlDigest), "retained HTML");
      await writeFile(join(directory, "apps", "blobs", bundleDigest), "retained bundle");
      await writeFile(join(directory, "apps", "blobs", orphan), "unreferenced");
      await sql`insert into plugin_registry_plugins (id, owner_id, name, source, latest_version, created_at, updated_at)
        values (${plugin}, ${fixture.userId}, 'MCP pages', '{"kind":"package"}', 2, now(), now())`.execute(
        f.database,
      );
      const bundle = JSON.stringify({
        "index.html": { sha256: bundleDigest, sizeBytes: 15, contentType: "text/html" },
      });
      await sql`insert into plugin_registry_versions (plugin_id, version, created_at, pages, server, page_source)
        values (${plugin}, 1, now(), jsonb_build_object('sha256', ${htmlDigest}::text, 'sizeBytes', 13), '{"kind":"attach"}', 'pages'),
        (${plugin}, 2, now(), jsonb_build_object('bundle', ${bundle}::jsonb, 'sizeBytes', 15), '{"kind":"attach"}', 'pages')`.execute(
        f.database,
      );
      await service.collectGarbage({ graceMs: 0, drainHostedCleanups: false });
      expect((await readdir(join(directory, "apps"))).sort()).toEqual([htmlDigest, "blobs"]);
      expect(await readdir(join(directory, "apps", "blobs"))).toEqual([bundleDigest]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("selects static pages while retaining an independently stoppable HTTP server", async ({
    storeFixture: f,
  }) => {
    const fixture = await f.startRunFixture("composite-http-page");
    const directory = await mkdtemp(join(tmpdir(), "opensteer-composite-page-"));
    let service: AppService;
    const runner = fakeRunner(fixture.runnerId, () => service);
    service = serviceFor(f.database, fixture.agentHome, {
      dataDirectory: directory,
      tunnels: new AppTunnelHub(runner.runners),
    }).service;
    const owner = { kind: "person", ownerId: fixture.userId } as const;
    const api = new PluginOwnerApi({
      registry: new PluginRegistryStore(f.database),
      ...({
        assertOwner: async () => {},
        changed: () => {},
        published: {
          registry: new PluginRegistryStore(f.database),
          apps: service,
          deviceRunner: async () => fixture.runnerId,
        },
      } as unknown as Omit<PluginOwnerApiOptions, "registry">),
    });
    const command = {
      type: "plugins.publish",
      idempotencyKey: "both-page-parts",
      name: "Static front and HTTP server",
      parts: {
        pages: { path: "index.html" },
        server: {
          kind: "start",
          targetDeviceId: await f.store.requireSelfDeviceId(fixture.runnerId),
          page: true,
          source: ".",
          start: "fixture-server",
        },
      },
    } as const;
    try {
      await runner.connect();
      const context = testHostApiContext(fixture.userId);
      await expect(api.command(command, context)).rejects.toThrow(/Choose pageSource/);
      expect(runner.starts).toHaveLength(0);
      const result = await api.command({ ...command, pageSource: "pages" }, context);
      if (result.type !== "plugins.publish") throw new Error("Missing publication receipt");
      const { pluginId, version } = result;
      expect(
        await f.database
          .selectFrom("pluginRegistryVersions")
          .selectAll()
          .where("pluginId", "=", pluginId)
          .where("version", "=", version)
          .executeTakeFirstOrThrow(),
      ).toMatchObject({
        pageSource: "pages",
        pages: { sha256: expect.any(String) },
        server: { kind: "http", page: true },
      });
      await service.stop(owner, pluginId);
      expect(await service.get(fixture.userId, pluginId)).toMatchObject({
        state: "stopped",
        server: { desiredState: "stopped" },
      });
      const response = await service.response({
        appId: pluginId,
        userId: fixture.userId,
        originMode: { origin: "https://composite.fixture.invalid", parents: [] },
        theme: "light",
        path: "/",
        prefix: "",
        method: "GET",
        headers: {},
        signal: AbortSignal.timeout(2_000),
      });
      expect(response.status).toBe(200);
      let page = "";
      for await (const chunk of response.body) page += String(chunk);
      expect(page).toContain("<h1>First</h1>");
      expect(runner.serving(pluginId)).toBe(false);
    } finally {
      await runner.disconnect();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.for(["delete-200", "delete-405", "stateless"] as const)(
    "carries managed MCP over the declared tunnel and settles Disconnect with %s",
    async (mode, { storeFixture: f }) => {
      const fixture = await f.startRunFixture("managed-app-mcp");
      await f.enablePersonalRemoteAccess();
      const runnerId = createId("runner");
      await enrollTestRunner(f.store, {
        createdBy: fixture.userId,
        runnerId,
        name: "Remote MCP computer",
        allowedModules: personalComputerGrant,
        runnerKind: "local",
        tokenSuffix: "managed-app-mcp",
        environmentId: createId("environment"),
      });
      const relays = new WebSocketServer({ host: "127.0.0.1", port: 0 });
      await once(relays, "listening");
      const address = relays.address();
      if (!address || typeof address === "string") throw new Error("Expected a fixture relay port");
      let service: AppService;
      relays.on("connection", (socket, request) => {
        const ticket = new URL(request.url ?? "/", "http://127.0.0.1").searchParams.get("ticket");
        service.acceptTunnel(ticket ?? "", socket);
      });
      const sessions = new Map<string, StreamableHTTPServerTransport>();
      const toolReceived = Promise.withResolvers<void>();
      const finishTool = Promise.withResolvers<void>();
      let calls = 0;
      let rejectDelete = false;
      const intake: RequestListener = (request, reply) => {
        if (request.url !== "/tools/mcp") {
          reply.writeHead(404).end();
          return;
        }
        const existing = request.headers["mcp-session-id"];
        if (typeof existing === "string") {
          if (request.method === "DELETE" && rejectDelete) {
            reply.writeHead(405).end();
            return;
          }
          const session = sessions.get(existing);
          if (!session) {
            reply.writeHead(404).end();
            return;
          }
          void session.handleRequest(request, reply).catch((error: Error) => reply.destroy(error));
          return;
        }
        const server = new McpServer(
          { name: "managed-fixture", version: "1" },
          { capabilities: { tools: {} } },
        );
        const session = new StreamableHTTPServerTransport({
          ...(mode === "stateless" ? {} : { sessionIdGenerator: () => crypto.randomUUID() }),
          enableJsonResponse: true,
          onsessioninitialized: (id) => {
            sessions.set(id, session);
          },
          onsessionclosed: (id) => {
            sessions.delete(id);
          },
        });
        server.setRequestHandler(ListToolsRequestSchema, async () => ({
          tools: [
            { name: "count", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
          ],
        }));
        server.setRequestHandler(CallToolRequestSchema, async () => {
          if (++calls === 2) {
            toolReceived.resolve();
            await finishTool.promise;
          }
          return { content: [{ type: "text", text: String(calls) }] };
        });
        void server
          .connect(session as unknown as Transport)
          .then(() => session.handleRequest(request, reply))
          .catch((error: Error) => reply.destroy(error));
      };
      const remote = fakeRunner(runnerId, () => service, {
        intake,
        tunnel: new URL(`http://127.0.0.1:${address.port}`),
      });
      const actor = { kind: "person", ownerId: fixture.userId } as const;
      const connections = new AgentConnectionStore(f.database);
      const deviceId = await f.store.requireSelfDeviceId(runnerId);
      const agent = await connections.create({
        userId: fixture.userId,
        label: "Selected managed MCP caller",
        clientName: "Selected managed MCP caller",
        accessMode: "full-access",
        resource: "http://localhost/mcp",
        expiresAt: new Date(Date.now() + 60_000),
        grant: { scope: "selected", tasks: false, resources: [{ kind: "device", deviceId }] },
      });
      await connections.connect(agent.id, { accessHash: `hash-${crypto.randomUUID()}` });
      const subject = { kind: "connection", agentConnectionId: agent.id } as const;
      let verifyAttempt = false;
      service = serviceFor(f.database, fixture.agentHome, {
        tunnels: new AppTunnelHub({
          ...remote.runners,
          async requestApp(id, connection, request, signal) {
            if (request.type === "host.app.connect" && verifyAttempt)
              expect(
                await f.database
                  .selectFrom("pluginServerAttempts")
                  .select("id")
                  .where("backend", "=", "http-mcp")
                  .where("terminalEvidenceAt", "is", null)
                  .where("connectionId", "=", agent.id)
                  .executeTakeFirst(),
              ).toBeDefined();
            return remote.runners.requestApp(id, connection, request, signal);
          },
        }),
      }).service;
      try {
        await remote.connect();
        const { appId, version } = await service.publish(
          actor,
          "mcp-page",
          {
            name: "Counter",
            path: ".",
            start: "fixture-server",
          },
          { targetRunnerId: runnerId, mcpPath: "/tools/mcp" },
        );
        expect(await service.managedMcpTools(fixture.userId, appId)).toMatchObject([
          { name: "count", appId, version },
        ]);
        expect(sessions.size).toBe(0);
        const call = () =>
          service.callManagedMcp({
            appId,
            version,
            owner: fixture.userId,
            subject,
            connectionId: agent.id,
            tool: "count",
            args: {},
            signal: AbortSignal.timeout(15_000),
            authorize: async (tx) => {
              const execution = await admitExecution(tx, { ownerUserId: fixture.userId, subject });
              expect(
                authorizeTarget(execution, {
                  kind: "plugin-server",
                  pluginId: appId,
                }),
              ).toBe("read-write");
              expect(
                authorizeTarget(execution, {
                  kind: "plugin",
                  target: { kind: "installed", pluginId: appId },
                }),
              ).toBeNull();
            },
          });
        const switchAgents = (enabled: boolean) =>
          f.database
            .updateTable("devices")
            .set({
              accessPolicy: sql`jsonb_set(access_policy, '{agents}', to_jsonb(${enabled}::boolean))`,
            })
            .where("id", "=", deviceId)
            .execute();
        await switchAgents(false);
        expect(await service.managedMcpTools(fixture.userId, appId)).toMatchObject([
          { name: "count", refusal: { reason: "device-access-off" } },
        ]);
        await expect(call()).rejects.toMatchObject({ reason: "device-access-off" });
        expect(calls).toBe(0);
        await switchAgents(true);
        verifyAttempt = true;
        rejectDelete = mode === "delete-405";
        await expect(call()).resolves.toMatchObject({ content: [{ type: "text", text: "1" }] });
        expect(
          await f.database
            .selectFrom("pluginServerAttempts")
            .select("terminalEvidenceAt")
            .where("connectionId", "=", agent.id)
            .executeTakeFirstOrThrow(),
        ).toMatchObject({ terminalEvidenceAt: expect.any(Date) });
        if (!rejectDelete) expect(sessions.size).toBe(0);
        const interrupted = expect(call()).rejects.toMatchObject({ reason: "outcome_unknown" });
        await toolReceived.promise;
        const { id: attemptId } = await f.database
          .selectFrom("pluginServerAttempts")
          .select("id")
          .where("terminalEvidenceAt", "is", null)
          .where("connectionId", "=", agent.id)
          .executeTakeFirstOrThrow();
        // The stopper reads the attempt as Disconnect does.
        const attempt = (await pluginServerAttempt(f.database, attemptId))!;
        const settlement = mode === "delete-200" ? "ended" : "contact-lost";
        await expect(service.stopConnectionServer(attempt)).resolves.toBe(settlement);
        await interrupted;
        await expect(service.stopConnectionServer(attempt)).resolves.toBe(settlement);
        if (!rejectDelete) expect(sessions.size).toBe(0);
        verifyAttempt = false;
        await service.stop(actor, appId);
        await expect(call()).rejects.toThrow(/server is stopped/);
        expect(remote.starts).toHaveLength(1);
      } finally {
        finishTool.resolve();
        await Promise.all([...sessions.values()].map((session) => session.close()));
        await remote.disconnect();
        for (const client of relays.clients) client.terminate();
        await new Promise<void>((resolve) => relays.close(() => resolve()));
      }
    },
  );

  it("prepares a Home-source snapshot on the remote Runner before serving it", async ({
    storeFixture: f,
  }) => {
    const fixture = await f.startRunFixture("remote-prepare");
    await f.enablePersonalRemoteAccess();
    const runnerId = createId("runner");
    await enrollTestRunner(f.store, {
      createdBy: fixture.userId,
      runnerId,
      name: "Remote build computer",
      allowedModules: personalComputerGrant,
      runnerKind: "local",
      tokenSuffix: "remote-prepare",
      environmentId: createId("environment"),
    });
    const directory = await mkdtemp(join(tmpdir(), "opensteer-remote-prepare-"));
    const serverSource = `require('node:http').createServer((_, out) => out.end('built on Runner')).listen(process.env.PORT, '127.0.0.1');`;
    const files = htmlFiles(() =>
      Buffer.from(
        `require('node:fs').writeFileSync('server.cjs', ${JSON.stringify(serverSource)});`,
      ),
    );
    const list = await files.list();
    files.list.mockResolvedValue({
      ...list,
      entries: [{ ...list.entries[0]!, name: "prepare.cjs" }],
    });
    const manager = new AppServerManager({
      privateDirectory: join(directory, "runner", "private"),
      resolveRoot: (spec) => {
        const digest = spec.snapshotDigest!;
        return launchPluginPackage({
          stateDirectory: join(directory, "runner"),
          digest,
          fetchSnapshot: async () =>
            (
              await readVerifiedPluginSnapshot(
                join(directory, "plugins", "data", "packages", digest),
                digest,
              )
            ).map(({ path, mode, bytes }) => ({ path, mode, content: bytes.toString("base64") })),
        });
      },
      planLaunch: async () => (launch) => launch,
      terminate: async (_id, stop) => {
        await stop();
        return "proven";
      },
    });
    let service: AppService;
    const remote = fakeRunner(runnerId, () => service);
    let started: AppRuntimeSpec | undefined;
    service = serviceFor(f.database, fixture.agentHome, {
      dataDirectory: directory,
      files,
      tunnels: new AppTunnelHub({
        ...remote.runners,
        async requestApp(id, connection, request, signal) {
          if (request.type === "host.app.start") {
            started = request.spec;
            await manager.start(request.spec, signal);
            return remote.result(request.spec.appId, request.spec.generation, {
              ok: true,
              port: request.spec.port,
            });
          }
          return remote.runners.requestApp(id, connection, request, signal);
        },
      }),
    }).service;
    try {
      await remote.connect();
      await service.publish(
        { kind: "person", ownerId: fixture.userId },
        "portable-prepare",
        { name: "Remote prepared app", path: ".", start: `${process.execPath} server.cjs` },
        { targetRunnerId: runnerId, prepare: `${process.execPath} prepare.cjs` },
      );
      expect(started).toMatchObject({ targetRunnerId: runnerId, folder: fixture.agentHome });
      expect(await (await fetch(`http://127.0.0.1:${started!.port}`)).text()).toBe(
        "built on Runner",
      );
    } finally {
      await manager.stopAll();
      await remote.disconnect();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("pins Home source for a remote computer and runs a device source in place", async ({
    storeFixture: f,
  }) => {
    const fixture = await f.startRunFixture("remote-app-snapshot");
    const runnerId = createId("runner");
    await f.enablePersonalRemoteAccess();
    await enrollTestRunner(f.store, {
      createdBy: fixture.userId,
      runnerId,
      name: "Secondary computer",
      allowedModules: personalComputerGrant,
      runnerKind: "local",
      tokenSuffix: "remote-app-snapshot",
      environmentId: createId("environment"),
    });
    const dataDirectory = await mkdtemp(join(tmpdir(), "app-server-snapshot-"));
    let service: AppService;
    const remote = fakeRunner(runnerId, () => service);
    const home = fakeRunner(fixture.runnerId, () => service);
    const runners = (id: RunnerId) => (id === runnerId ? remote.runners : home.runners);
    const files = htmlFiles(() => Buffer.from(html));
    const result = serviceFor(f.database, fixture.agentHome, {
      dataDirectory,
      files,
      tunnels: new AppTunnelHub({
        appConnection: (id) => runners(id).appConnection(id),
        requestApp: (id, ...args) => runners(id).requestApp(id, ...args),
        syncApps: (id, ...args) => runners(id).syncApps(id, ...args),
      }),
    });
    service = result.service;
    await remote.connect();
    try {
      const published = await service.publish(
        { kind: "person", ownerId: fixture.userId },
        "snapshot",
        {
          name: "Remote",
          path: ".",
          start: "node server.js",
        },
        { targetRunnerId: runnerId },
      );
      const [spec] = remote.starts;
      expect(spec).toMatchObject({
        appId: published.appId,
        targetRunnerId: runnerId,
        folder: fixture.agentHome,
        snapshotDigest: expect.stringMatching(/^[a-f0-9]{64}$/u),
      });
      expect(
        await result.store.canFetchServerSnapshot(
          published.appId,
          runnerId,
          spec!.generation,
          spec!.snapshotDigest!,
        ),
      ).toBe(true);
      expect(
        await result.store.canFetchServerSnapshot(
          published.appId,
          fixture.runnerId,
          spec!.generation,
          spec!.snapshotDigest!,
        ),
      ).toBe(false);
      const actor = { kind: "person", ownerId: fixture.userId } as const;
      await expect(
        service.publish(
          actor,
          "unusable-prepare",
          { name: "In place", path: ".", start: "serve" },
          { prepare: "exit 1" },
        ),
      ).rejects.toMatchObject({
        code: "bad_request",
        message: expect.stringContaining("another computer"),
      });
      await service.stop(actor, published.appId);
      expect(
        await result.store.canFetchServerSnapshot(
          published.appId,
          runnerId,
          spec!.generation,
          spec!.snapshotDigest!,
        ),
      ).toBe(false);
      expect(files.download).toHaveBeenCalledOnce();

      const publishDeviceSource = (key: string) =>
        service.publish(
          actor,
          key,
          { name: "Device folder", path: "/srv/device-app", start: "node server.js" },
          { targetRunnerId: runnerId, sourceOnTarget: true },
        );
      await expect(publishDeviceSource("files-off")).rejects.toMatchObject({ code: "not_found" });
      const deviceId = await f.store.requireSelfDeviceId(runnerId);
      const device = await f.database
        .selectFrom("devices")
        .select(["accessPolicy", "accessPolicyRevision"])
        .where("id", "=", deviceId)
        .executeTakeFirstOrThrow();
      await f.store.updateDeviceAccessPolicy({
        deviceId,
        ownerId: fixture.userId,
        allowDeployment: false,
        expectedRevision: device.accessPolicyRevision,
        policy: { ...device.accessPolicy, reach: "owner" },
      });
      const deviceSource = await publishDeviceSource("device-folder");
      const inPlace = remote.starts.at(-1)!;
      expect(inPlace).toMatchObject({
        appId: deviceSource.appId,
        folder: { computerId: runnerId, path: "/srv/device-app" },
      });
      expect(inPlace.snapshotDigest).toBeUndefined();
      expect(files.download).toHaveBeenCalledOnce();
      await home.connect();
      const rejectedMove = await service
        .place(
          actor,
          deviceSource.appId,
          deviceSource.version,
          fixture.runnerId,
          "cannot-move-device-source",
        )
        .catch((error: unknown) => error);
      expect(rejectedMove).toMatchObject({ reason: "source-required" });
      expect(isRaisedBeforeEffect(rejectedMove)).toBe(true);
      await expect(
        service.place(actor, published.appId, published.version, fixture.runnerId, "move"),
      ).resolves.toBe(published.version + 1);
      const stale = await service
        .place(actor, published.appId, published.version, runnerId, "stale-move")
        .catch((error: unknown) => error);
      expect(stale).toMatchObject({ code: "conflict" });
      expect(isRaisedBeforeEffect(stale)).toBe(true);
      expect(remote.serving(published.appId)).toBe(false);
      expect(home.serving(published.appId)).toBe(false);
      const moved = await result.store.get(fixture.userId, published.appId);
      expect(moved).toMatchObject({
        computerId: fixture.runnerId,
        server: { desiredState: "stopped" },
      });
      await service.start(actor, published.appId);
      expect(home.starts).toMatchObject([
        {
          appId: published.appId,
          snapshotDigest: spec!.snapshotDigest,
          targetRunnerId: fixture.runnerId,
        },
      ]);
      expect(files.download).toHaveBeenCalledOnce();
      await expect(
        service.rollback(fixture.userId, published.appId, published.version),
      ).resolves.toMatchObject({
        version: published.version,
        state: "stopped",
        computerId: fixture.runnerId,
      });
      await service.start(actor, published.appId);
      expect(home.starts.at(-1)).toMatchObject({
        appId: published.appId,
        version: published.version,
        snapshotDigest: spec!.snapshotDigest,
      });
      await service.stop(actor, deviceSource.appId);
      await home.disconnect();
      const offline = await service
        .place(actor, published.appId, published.version, runnerId, "offline-source-move")
        .catch((error: unknown) => error);
      expect(offline).toMatchObject({ code: "runner_offline" });
      expect(isRaisedBeforeEffect(offline)).toBe(true);
      // The placement is committed even if starting its server fails on the destination.
      await home.connect();
      remote.failNextStart("Destination start failed", "startup diagnostic");
      await expect(
        service.place(actor, published.appId, published.version, runnerId, "failed-destination"),
      ).resolves.toBe(published.version + 2);
      expect(home.serving(published.appId)).toBe(false);
      expect(remote.serving(published.appId)).toBe(false);
      expect(await result.store.get(fixture.userId, published.appId)).toMatchObject({
        computerId: runnerId,
        version: { version: published.version + 2 },
        server: { lastError: expect.stringContaining("Destination start failed") },
      });
    } finally {
      await remote.disconnect();
      await home.disconnect();
      await rm(dataDirectory, { recursive: true, force: true });
    }
  });

  it("fences app cookies and live responses on session expiry, owner state and personal route rotation", async ({
    storeFixture,
  }) => {
    const { database } = storeFixture;
    const f = await storeFixture.startRunFixture("app-origin-session");
    const viewer = f.userId;
    const session = testHostApiContext(viewer).session!;
    const now = new Date();
    const insertSession = () =>
      database
        .insertInto("authSessions")
        .values({
          id: session.id,
          userId: viewer,
          token: crypto.randomUUID(),
          expiresAt: new Date(Date.now() + 60_000),
          absoluteExpiresAt: new Date(Date.now() + 120_000),
          deviceLabel: "Test",
          lastSeenAt: now,
          createdAt: now,
          updatedAt: now,
          ipAddress: null,
          userAgent: null,
        })
        .execute();
    await insertSession();
    const apps = new AppStore(database);
    const published = await apps.commit({
      scope: runScope(f),
      name: "Session app",
      publishKey: "session-app",
      html: { sha256: "a".repeat(64), sizeBytes: 1 },
    });
    const identity = new IdentityService(database, {
      deployment: { kind: "personal", name: null },
      localPasswordEnabled: true,
      signupPolicy: "closed",
      oidcProviders: [],
      publicOrigin: new URL("http://127.0.0.1:1234"),
      secret: "app-session-test-secret".padEnd(40, "x"),
      exposure: "networked",
    });
    expect(await identity.isSessionCurrent(session.id, createId("user"))).toBe(false);
    expect(await identity.isSessionCurrent(session.id, viewer)).toBe(true);
    for (const expired of [
      { createdAt: new Date(Date.now() - 120_000), expiresAt: new Date(Date.now() - 1) },
      {
        createdAt: new Date(Date.now() - 120_000),
        expiresAt: new Date(Date.now() - 2),
        absoluteExpiresAt: new Date(Date.now() - 1),
      },
    ]) {
      await database
        .updateTable("authSessions")
        .set(expired)
        .where("id", "=", session.id)
        .execute();
      expect(await identity.isSessionCurrent(session.id, viewer)).toBe(false);
      const renewed = new Date();
      await database
        .updateTable("authSessions")
        .set({
          createdAt: renewed,
          expiresAt: new Date(renewed.getTime() + 60_000),
          absoluteExpiresAt: new Date(renewed.getTime() + 120_000),
        })
        .where("id", "=", session.id)
        .execute();
    }
    await database
      .updateTable("users")
      .set({ disabledAt: null })
      .where("id", "=", viewer)
      .execute();
    await database
      .updateTable("personalRemoteAccess")
      .set({ mode: "connect", generation: 1, routeOrigin: "https://connect.example.test" })
      .where("singletonKey", "=", "personal")
      .execute();
    await database
      .insertInto("personalRemoteSessions")
      .values({
        authSessionId: session.id,
        delivery: "header",
        routeGeneration: 1,
        routeKind: "connect",
        routeOrigin: "https://connect.example.test",
        createdAt: now,
      })
      .execute();
    expect(await identity.isSessionCurrent(session.id, viewer)).toBe(true);
    for (const change of [
      { generation: 2 },
      { mode: "off" as const, routeOrigin: null },
      { mode: "private" as const },
      { routeOrigin: "https://rotated.example.test" },
    ]) {
      await database
        .updateTable("personalRemoteAccess")
        .set(change)
        .where("singletonKey", "=", "personal")
        .execute();
      expect(await identity.isSessionCurrent(session.id, viewer)).toBe(false);
      await database
        .updateTable("personalRemoteAccess")
        .set({ mode: "connect", generation: 1, routeOrigin: "https://connect.example.test" })
        .where("singletonKey", "=", "personal")
        .execute();
    }
    const app = Fastify();
    const gateway = new AppGateway({
      realOrigins: true,
      deploymentId: createId("deployment"),
      identity,
      signingKey: Buffer.alloc(32, 5),
      canonicalOrigin: "http://127.0.0.1:1234",
      ...registryPages(new PluginRegistryStore(database)),
      apps: {
        onRevoked: () => () => undefined,
        connect: async () => {
          throw new Error("Not a server app");
        },
      },
      plugins: {
        response: async (input) => ({
          status: 200,
          headers: { "content-type": "text/event-stream" },
          body:
            input.path === "/events"
              ? new Readable({
                  read() {
                    this.push("data: ready\n\n");
                    this._read = () => undefined;
                  },
                })
              : Readable.from(["ok"]),
        }),
      },
    });
    gateway.installHttp(app);
    await app.listen({ host: "127.0.0.1", port: 0 });
    const address = app.server.address();
    if (!address || typeof address === "string") throw new Error("No gateway listener");
    const authority = `${appOriginKey(published.appId)}.localhost:1234`;
    const entry = new URL(
      gateway.entryUrl(published.appId, session, "dark", { host: "127.0.0.1:1234" })!,
    );
    const first = await app.inject({
      url: entry.pathname + entry.search,
      headers: { host: authority },
    });
    expect(first.statusCode).toBe(200);
    const cookie = String(first.headers["set-cookie"]).split(";")[0]!;
    try {
      for (const reason of ["session", "owner"] as const) {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const req = request({
          host: "127.0.0.1",
          port: address.port,
          path: "/events",
          headers: { host: authority, cookie },
          signal: AbortSignal.timeout(3_000),
        });
        req.on("error", () => undefined);
        const response = once(req, "response", { signal: AbortSignal.timeout(2_000) });
        req.end();
        const [stream] = await response;
        stream.on("error", () => undefined);
        await once(stream, "data", { signal: AbortSignal.timeout(2_000) });
        const closed = new Promise<void>((resolve) => stream.once("close", resolve));
        if (reason === "session")
          await database.deleteFrom("authSessions").where("id", "=", session.id).execute();
        else
          await database
            .updateTable("users")
            .set({ disabledAt: new Date() })
            .where("id", "=", viewer)
            .execute();
        await vi.advanceTimersByTimeAsync(30_000);
        vi.useRealTimers();
        await withTimeout(closed, 2_000, {
          timeoutError: () => new Error(`${reason} revocation did not close the app stream`),
        });
        expect(
          (await app.inject({ url: "/", headers: { host: authority, cookie } })).statusCode,
        ).toBe(403);
        if (reason === "session") await insertSession();
      }
    } finally {
      vi.useRealTimers();
      await app.close();
    }
  });

  it("opens a networked Home's app at its suffix name and certifies exactly its published apps and active plugin pages", async ({
    storeFixture,
  }) => {
    const { database } = storeFixture;
    const f = await storeFixture.startRunFixture("app-suffix");
    const viewer = f.userId;
    const session = testHostApiContext(viewer).session!;
    const now = new Date();
    await database
      .insertInto("authSessions")
      .values({
        id: session.id,
        userId: viewer,
        token: crypto.randomUUID(),
        expiresAt: new Date(Date.now() + 60_000),
        absoluteExpiresAt: new Date(Date.now() + 120_000),
        deviceLabel: "Test",
        lastSeenAt: now,
        createdAt: now,
        updatedAt: now,
        ipAddress: null,
        userAgent: null,
      })
      .execute();
    const { service, store: apps } = serviceFor(database, f.agentHome);
    const home = "https://cc-1234.home-trial.example.test";
    const suffix = "cc-1234.apps.example.net";
    const published = await apps.commit({
      scope: runScope(f),
      name: "Suffix app",
      publishKey: "suffix-app",
      html: { sha256: "a".repeat(64), sizeBytes: 1 },
    });
    const reservation = await apps.reserve({
      scope: runScope(f),
      creationKey: "suffix-server",
      name: "Server",
      computerId: f.runnerId,
    });
    const plugin = `app_${crypto.randomUUID()}`;
    const eligible = appCertificateNames(
      appDatabase(database),
      // As the recorded package of that version says.
      async (id, version) => id === plugin && version === "v2",
    );
    const identity = new IdentityService(database, {
      deployment: { kind: "personal", name: null },
      localPasswordEnabled: true,
      signupPolicy: "closed",
      oidcProviders: [],
      publicOrigin: new URL(home),
      secret: "app-suffix-test-secret".padEnd(40, "x"),
      exposure: "networked",
    });
    const app = Fastify();
    const gateway = new AppGateway({
      realOrigins: true,
      appHostSuffix: suffix,
      deploymentId: createId("deployment"),
      identity,
      signingKey: Buffer.alloc(32, 5),
      canonicalOrigin: home,
      ...registryPages(new PluginRegistryStore(database)),
      apps: {
        onRevoked: () => () => undefined,
        connect: async () => {
          throw new Error("Not a server app");
        },
      },
      plugins: {
        response: async () => ({
          status: 200,
          headers: { "content-type": "text/html" },
          body: Readable.from(["<h1>Suffix app</h1>"]),
        }),
      },
    });
    gateway.installHttp(app);
    registerAppCertificateRoute(app, { suffix, eligible });
    await app.listen({ host: "127.0.0.1", port: 0 });
    const address = app.server.address();
    if (!address || typeof address === "string") throw new Error("No gateway listener");
    // Each ask follows a change: past the second the Home's eligible set answers for.
    const ask = async (domain: string) => {
      vi.setSystemTime(Date.now() + 1_100);
      return new Promise<number>((resolve, reject) => {
        const sent = request(
          {
            host: "127.0.0.1",
            port: address.port,
            path: `/internal/app-certificate?domain=${encodeURIComponent(domain)}`,
          },
          (response) => {
            response.resume();
            resolve(response.statusCode ?? 0);
          },
        );
        sent.once("error", reject);
        sent.end();
      });
    };
    const nameOf = (id: string) => `${appOriginKey(id)}.${suffix}`;
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      // The entry flow: a ticket from the Home's canonical surface, redeemed at the app's name.
      const entry = new URL(
        gateway.entryUrl(published.appId, session, "dark", { host: new URL(home).host })!,
      );
      expect(entry.origin).toBe(`https://${nameOf(published.appId)}`);
      const first = await app.inject({
        url: entry.pathname + entry.search,
        headers: { host: entry.host },
      });
      // The ticket is spent at the door and leaves the address; the app loads with its cookie.
      expect(first.statusCode).toBe(303);
      expect(first.headers.location).toBe("/");
      const cookie = String([first.headers["set-cookie"]].flat()[0]).split(";")[0]!;
      const loaded = await app.inject({ url: "/", headers: { host: entry.host, cookie } });
      expect(loaded.statusCode).toBe(200);
      expect(loaded.body).toContain("Suffix app");
      expect(
        (await app.inject({ url: entry.pathname + entry.search, headers: { host: entry.host } }))
          .statusCode,
      ).toBe(403);

      // A published HTML app: yes. A reservation: no, until its server is published.
      expect(await ask(nameOf(published.appId))).toBe(204);
      expect(await ask(nameOf(reservation.appId))).toBe(404);
      await apps.commit({
        scope: runScope(f),
        appId: reservation.appId,
        name: "Server",
        publishKey: "suffix-server",
        server: {
          folder: { ...f.agentHome, path: `${f.agentHome.path}/server` },
          command: "node app.js",
        },
        serverGeneration: reservation.generation,
      });
      expect(await ask(nameOf(reservation.appId))).toBe(204);
      // Another Home's app, a malformed name: no.
      expect(await ask(nameOf(`app_${crypto.randomUUID()}`))).toBe(404);
      expect(await ask(`x.${nameOf(published.appId)}`)).toBe(404);
      // The registry's active sandbox deployment is the authority for an engine page.
      expect(await ask(nameOf(plugin))).toBe(404);
      await database.transaction().execute(async (tx) => {
        await sql`insert into plugin_registry_plugins
          (id, owner_id, name, source, latest_version, active_version, created_at, updated_at)
          values (${plugin}, ${viewer}, 'Engine page', '{"kind":"engine"}', 2, 2, now(), now())`.execute(
          tx,
        );
        await sql`insert into plugin_registry_versions (plugin_id, version, sandbox, created_at)
          values (${plugin}, 1, '{"deploymentId":"v1","hasPage":null}', now()),
            (${plugin}, 2, '{"deploymentId":"v2","hasPage":null}', now())`.execute(tx);
      });
      expect(await ask(nameOf(plugin))).toBe(204);
      for (const version of [1, null]) {
        await database
          .updateTable("pluginRegistryPlugins")
          .set({ activeVersion: version })
          .where("id", "=", plugin)
          .execute();
        expect(await ask(nameOf(plugin))).toBe(404);
      }
      // An app being deleted, then deleted: no, and the gateway refuses it whatever it holds.
      await appDatabase(database)
        .updateTable("pluginRegistryPlugins")
        .set({ deleting: true })
        .where("id", "=", published.appId)
        .execute();
      expect(await ask(nameOf(published.appId))).toBe(404);
      expect(
        (await app.inject({ url: "/", headers: { host: entry.host, cookie } })).statusCode,
      ).toBe(403);
      await appDatabase(database)
        .updateTable("pluginRegistryPlugins")
        .set({ deleting: false })
        .where("id", "=", published.appId)
        .execute();
      await service.delete({ kind: "person", ownerId: viewer }, published.appId);
      expect(await ask(nameOf(published.appId))).toBe(404);
      expect(
        (await app.inject({ url: "/", headers: { host: entry.host, cookie } })).statusCode,
      ).toBe(403);
    } finally {
      vi.useRealTimers();
      await app.close();
    }
  });

  it("publishes HTML versions, replays tool calls, serves latest through reusable capabilities and outlives its origin chat", async ({
    storeFixture,
  }) => {
    const { store, database, startRunFixture } = storeFixture;
    const f = await startRunFixture("apps");
    const directory = await mkdtemp(join(tmpdir(), "opensteer-apps-test-"));
    let bytes = Buffer.from(html);
    const files = htmlFiles(() => bytes);
    const { service, changes } = serviceFor(database, f.agentHome, {
      dataDirectory: directory,
      files,
    });
    const scope = toolScope(f);
    try {
      const first = await service.publish(scope, "publish-1", {
        path: "index.html",
        name: "Budget",
      });
      expect(first).toEqual({ appId: expect.stringMatching(/^app_/u), version: 1 });
      expect(files.download).toHaveBeenCalledWith(
        "opaque_html_key",
        expect.any(AbortSignal),
        "app-html",
        htmlFileRevision,
      );
      expect(changes).toContainEqual([first.appId]);
      expect(await appCards(database, f.run.id)).toMatchObject([
        { appId: first.appId, view: { version: 1, title: "Budget" } },
      ]);
      const read = await service.read(f.userId, first.appId);
      expect(read).toMatchObject({ kind: "html", state: "running", server: null });
      expect(read).not.toHaveProperty("localUrl");
      expect(await ownerPage(service, f.userId, first.appId, "dark")).toContain("First");
      bytes = Buffer.from(html.replace("First", "Latest"));
      const updates = await Promise.all(
        ["publish-2", "publish-3"].map((key) =>
          service.publish(scope, key, { path: "index.html", name: "Budget", appId: first.appId }),
        ),
      );
      expect(updates.map((update) => update.version).sort()).toEqual([2, 3]);
      files.list.mockRejectedValue(new Error("Source file is gone"));
      expect(
        await service.publish(scope, "publish-3", {
          path: "index.html",
          name: "Budget",
          appId: first.appId,
        }),
      ).toEqual(updates[1]);
      expect(await appCards(database, f.run.id)).toMatchObject([
        { appId: first.appId, view: { version: 3 } },
      ]);
      expect(await service.get(f.userId, first.appId)).toMatchObject({ version: 3 });
      expect(await ownerPage(service, f.userId, first.appId, "light")).toContain("Latest");
      await expect(service.get(createId("user"), first.appId)).rejects.toMatchObject({
        code: "not_found",
      });

      // Another task of the same person may update it.
      const { thread: other } = await store.createThread({
        createdBy: f.userId,
        environmentId: f.environmentId,
        harnessInstanceId: f.harnessInstance.id,
        idempotencyKey: "other-task",
        modelSelection: f.thread.modelSelection,
        title: "Other",
      });
      const otherTurn = await storeFixture.enqueueHumanTrigger({
        content: [{ type: "text", text: "Update" }],
        idempotencyKey: "other-task-input",
        requestedBy: f.userId,
        threadId: other.id,
      });
      const otherRun = await startPersonalQueuedRunFixture(store, otherTurn.run.id);
      files.list.mockImplementation(htmlFiles(() => bytes).list);
      expect(
        await service.publish(
          {
            ...scope,
            threadId: other.id,
            runId: otherTurn.run.id,
            bindingGeneration: otherRun.bindingGeneration,
            runnerBootId: otherRun.runnerBootId,
          },
          "from-other-task",
          { path: "index.html", name: "Budget", appId: first.appId },
        ),
      ).toEqual({ appId: first.appId, version: 4 });

      // Deleting the origin chat only clears its provenance; the app, versions and bytes stay.
      await database
        .updateTable("causalChains")
        .set({ rootMessageId: otherTurn.run.seedInputId })
        .where("id", "=", f.run.causalChainId)
        .execute();
      await database.deleteFrom("threads").where("id", "=", f.thread.id).execute();
      expect(await service.get(f.userId, first.appId)).toMatchObject({ taskId: null, version: 4 });
      await service.collectGarbage();
      expect(await readdir(join(directory, "apps"))).toHaveLength(2);
      expect(await ownerPage(service, f.userId, first.appId, "dark")).toContain("Latest");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("refuses foreign and missing IDs, bad paths and files, and offline reads without a publication", async ({
    storeFixture,
  }) => {
    const { database, startRunFixture } = storeFixture;
    const f = await startRunFixture("app-refusals");
    let bytes = Buffer.from(html);
    const files = htmlFiles(() => bytes);
    const { service } = serviceFor(database, f.agentHome, { files });
    const scope = toolScope(f);
    const publish = (input = {}) =>
      service.publish(scope, crypto.randomUUID(), { path: "index.html", name: "Test", ...input });
    await expect(publish({ appId: `app_${crypto.randomUUID()}` })).rejects.toMatchObject({
      code: "not_found",
    });
    await expect(
      service.publish({ ...scope, requestedBy: createId("user") }, "foreign-owner", {
        path: "index.html",
        name: "Foreign",
      }),
    ).rejects.toMatchObject({ code: "forbidden" });
    await expect(publish({ appId: "wrong" })).rejects.toThrow();
    await expect(publish({ path: "../index.html" })).rejects.toMatchObject({ code: "bad_request" });
    files.list.mockResolvedValueOnce({ parentKey: "", cursor: null, revision: "r", entries: [] });
    await expect(publish()).rejects.toMatchObject({ code: "not_found" });
    await expect(publish({ path: "index.txt" })).rejects.toMatchObject({ code: "bad_request" });
    bytes = Buffer.from([0xff]);
    await expect(publish()).rejects.toMatchObject({ message: expect.stringContaining("UTF-8") });
    bytes = Buffer.alloc(appMaxBytes + 1, 65);
    await expect(publish()).rejects.toMatchObject({ message: expect.stringContaining("5 MiB") });
    files.list.mockRejectedValueOnce(
      new OpensteerError({ code: "folder_unavailable", message: "Runner offline" }),
    );
    await expect(publish()).rejects.toMatchObject({ code: "folder_unavailable" });
    await database
      .updateTable("runs")
      .set({ accessMode: "approval-required" })
      .where("id", "=", f.run.id)
      .execute();
    await expect(publish({ path: "server", start: "node server.js" })).rejects.toMatchObject({
      code: "conflict",
      reason: "asks-person",
    });
    expect(await appCards(database, f.run.id)).toEqual([]);
    expect(await database.selectFrom("pluginRegistryPlugins").selectAll().execute()).toEqual([]);
  });

  it("fences app reads, publication, stop and delete by current Run authority inside the personal transaction", async ({
    storeFixture: f,
  }) => {
    const run = await f.startRunFixture("app-actor-authority");
    const { service, store } = serviceFor(f.database, run.agentHome);
    const scope = toolScope(run),
      actor = { kind: "run", claims: scope } as const;
    const reservation = await store.reserve({
      scope: runScope(run),
      creationKey: "authority",
      name: "App",
      computerId: run.runnerId,
    });
    await store.commit({
      scope: runScope(run),
      appId: reservation.appId,
      name: "App",
      publishKey: "authority",
      server: {
        folder: { ...run.agentHome, path: `${run.agentHome.path}/app` },
        command: "node app.js",
      },
      serverGeneration: reservation.generation,
    });
    for (const accessMode of ["approval-required", "auto-accept-edits"] as const) {
      await f.database
        .updateTable("runs")
        .set({ accessMode })
        .where("id", "=", run.runId)
        .execute();
      for (const call of [
        () => service.stop(actor, reservation.appId),
        () => service.delete(actor, reservation.appId),
        () => service.publish(scope, `html-${accessMode}`, { path: "index.html", name: "Denied" }),
      ])
        await expect(call()).rejects.toMatchObject({ code: "forbidden" });
      expect((await service.list(actor)).map((app) => app.appId)).toEqual([reservation.appId]);
    }
    await f.database
      .updateTable("runs")
      .set({ accessMode: "full-access" })
      .where("id", "=", run.runId)
      .execute();
    await f.database
      .updateTable("runners")
      .set({
        allowedModules: sql`'["agents", "messaging"]'::jsonb`,
        moduleDescriptors: {
          messaging: {
            capabilities: [
              {
                manifest: slackChannelProviderManifest,
                provider: "slack",
                transportKinds: ["socket"],
              },
            ],
          },
        },
      })
      .where("id", "=", run.runnerId)
      .execute();
    const configured = await new ChannelStore(f.database).createConnection({
      createdBy: run.userId,
      account: {
        displayName: "Restricted",
        externalAccountId: "restricted-app-context",
        routingMode: "dedicated",
      },
      connection: {
        connectionMethod: "bring-your-own",
        displayName: "Restricted",
        externalIdentityId: "bot",
        externalTenantId: "tenant",
        provider: "slack",
        runnerId: run.runnerId,
        transportKind: "socket",
      },
      credential: {
        encryptedPayload: Buffer.from("fixture"),
        encryptionKeyVersion: 1,
        id: createId("credential"),
        name: "Restricted",
        ownerId: run.userId,
        provider: "channel:slack",
      },
    });
    // Work for a bridge anyone in a group may speak to has no personal context.
    const bridge = await new AgentConnectionStore(f.database).createBridge({
      userId: run.userId,
      accountId: configured.account.id,
      conversation: { id: "group", name: "Group" },
      senders: "anyone",
      accessMode: "full-access",
      grant: { scope: "selected", tasks: true, resources: [] },
    });
    const lineage = async (connectionId: string | null) => {
      await f.database
        .updateTable("threads")
        .set({ originConnectionId: connectionId })
        .where("id", "=", run.threadId)
        .execute();
      await f.database
        .updateTable("runs")
        .set({ connectionId })
        .where("id", "=", run.runId)
        .execute();
    };
    await lineage(bridge.id);
    for (const call of [
      () => service.list(actor),
      () => service.stop(actor, reservation.appId),
      () => service.delete(actor, reservation.appId),
      () => service.publish(scope, "restricted-html", { path: "index.html", name: "Denied" }),
    ])
      await expect(call()).rejects.toMatchObject({ code: "not_found" });
    await lineage(null);
    const aborted = new AbortController();
    aborted.abort();
    await expect(
      service.stop(actor, reservation.appId, { signal: aborted.signal }),
    ).rejects.toThrow();
    await expect(
      service.delete(actor, reservation.appId, {
        checkLive: async () => {
          throw new Error("Call ended");
        },
      }),
    ).rejects.toThrow("Call ended");
    const entered = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    const fence = withPersonalTransaction(f.database, async (tx) => {
      entered.resolve();
      await withTimeout(release.promise, 2000, {
        timeoutError: () => new Error("Personal fence was not released"),
      });
      await tx
        .updateTable("grants")
        .set({ status: "revoked" })
        .where("runId", "=", run.runId)
        .execute();
    });
    await withTimeout(entered.promise, 2000, {
      timeoutError: () => new Error("Personal fence was not acquired"),
    });
    const stopping = service.stop(actor, reservation.appId);
    release.resolve();
    await fence;
    await expect(stopping).rejects.toMatchObject({ code: "forbidden" });
    await expect(service.list(actor)).rejects.toMatchObject({ code: "forbidden" });
    expect(await store.get(run.userId, reservation.appId)).toMatchObject({
      deleting: false,
      server: { desiredState: "running", generation: reservation.generation },
    });
  });
  it("runs a person-owned server on one fixed port through stop, offline intent, reconnect, Host restart, origin deletion and deletion, keeping its folder", async ({
    storeFixture,
  }) => {
    const { store, database } = storeFixture;
    const f = await storeFixture.startRunFixture("app-lifecycle");
    await database
      .updateTable("runs")
      .set({ status: "running", accessMode: "full-access" })
      .where("id", "=", f.run.id)
      .execute();
    const folder = join(f.agentHome.path, "notes");
    await mkdir(folder);
    await writeFile(join(folder, "README.md"), "GET / returns the app ID");
    const reservedServer = createServer();
    const reservedPort = await freePort([61_000, 65_535]);
    let service!: AppService;
    const runner = fakeRunner(f.runnerId, () => service, { reservedServer });
    const build = () => {
      const apps = new AppStore(appDatabase(database));
      const reserve = apps.reserve.bind(apps);
      apps.reserve = async (...args) => {
        const reserved = await reserve(...args);
        if (reserved.published) return reserved;
        await database
          .updateTable("pluginServers")
          .set({ port: reservedPort })
          .where("pluginId", "=", reserved.appId)
          .execute();
        return { ...reserved, port: reservedPort };
      };
      return serviceFor(database, f.agentHome, { apps, tunnels: new AppTunnelHub(runner.runners) });
    };
    let built = build();
    service = built.service;
    const person = { kind: "person", ownerId: f.userId } as const;
    try {
      // Hold the TCP port until the fixture Runner accepts its first successful launch.
      reservedServer.listen(reservedPort, "127.0.0.1");
      await once(reservedServer, "listening", { signal: AbortSignal.timeout(2_000) });
      await runner.connect();
      // A failed first start commits no version or card and leaves no reservation.
      runner.failNextStart("App server exited", "listen EADDRNOTAVAIL\nfailure tail");
      await expect(
        service.publish(toolScope(f), "broken", {
          path: "notes",
          name: "Notes",
          start: "node s.js",
        }),
      ).rejects.toMatchObject({
        reason: "app_start_failed",
        message: expect.stringContaining("failure tail"),
      });
      expect(await database.selectFrom("pluginRegistryPlugins").selectAll().execute()).toEqual([]);
      expect(await appCards(database, f.run.id)).toEqual([]);

      const published = await service.publish(toolScope(f), "notes", {
        path: "notes",
        name: "Notes",
        start: "node s.js",
      });
      expect(published).toEqual({ appId: expect.stringMatching(/^app_/u), version: 1 });
      expect(await appCards(database, f.run.id)).toHaveLength(1);
      const { appId } = published;
      const running = await service.get(f.userId, appId);
      const port = running.server!.port;
      expect(running).toMatchObject({
        kind: "server",
        state: "running",
        localUrl: `http://127.0.0.1:${port}`,
        folder,
        start: "node s.js",
        computerId: f.runnerId,
        taskId: f.thread.id,
        server: { desiredState: "running", lastError: null },
      });
      expect(await (await fetch(running.localUrl!)).text()).toBe(appId);

      // Offline Stop records intent; reconnecting keeps the server stopped.
      await runner.disconnect();
      expect(await service.get(f.userId, appId)).toMatchObject({ state: "offline" });
      expect(await service.stop(person, appId)).toMatchObject({
        state: "offline",
        server: { desiredState: "stopped" },
      });
      await runner.connect();
      expect(await service.get(f.userId, appId)).toMatchObject({ state: "stopped" });
      expect(runner.serving(appId)).toBe(false);
      // Viewing a stopped server explains itself and never starts it.
      const starts = runner.starts.length;
      const viewed = await service.ownerPageResponse(
        {
          appId,
          theme: "dark",
          method: "GET",
          path: "/",
          prefix: "",
          headers: { accept: "text/html" },
          signal: AbortSignal.timeout(2_000),
        },
        f.userId,
      );
      expect(viewed.status).toBe(503);
      expect(await text(viewed.body)).toContain("stopped");
      expect(runner.starts).toHaveLength(starts);

      // Start keeps the port, and a Host restart restarts running intent without the Run.
      expect(await service.start(person, appId)).toMatchObject({ state: "running" });
      expect(runner.starts.at(-1)).toMatchObject({ appId, port });
      await runner.disconnect();
      built = build();
      service = built.service;
      await runner.connect();
      expect(await service.get(f.userId, appId)).toMatchObject({
        state: "running",
        server: { port },
      });
      expect(await (await fetch(`http://127.0.0.1:${port}`)).text()).toBe(appId);

      // Deleting the origin chat clears provenance and leaves the server running.
      const { thread: retained } = await store.createThread({
        createdBy: f.userId,
        environmentId: f.environmentId,
        harnessInstanceId: f.harnessInstance.id,
        idempotencyKey: "retained-chain-root",
        modelSelection: f.thread.modelSelection,
        title: "Retained",
      });
      const retainedTurn = await storeFixture.enqueueHumanTrigger({
        content: [{ type: "text", text: "Retained" }],
        idempotencyKey: "retained-chain-input",
        requestedBy: f.userId,
        threadId: retained.id,
      });
      await database
        .updateTable("causalChains")
        .set({ rootMessageId: retainedTurn.run.seedInputId })
        .where("id", "=", f.run.causalChainId)
        .execute();
      await database.deleteFrom("threads").where("id", "=", f.thread.id).execute();
      expect(await service.get(f.userId, appId)).toMatchObject({ taskId: null, state: "running" });

      // Delete stops the server, removes tabs and records, revokes viewing, keeps the folder.
      await service.delete(person, appId);
      expect(runner.serving(appId)).toBe(false);
      await expect(fetch(`http://127.0.0.1:${port}`)).rejects.toThrow();
      expect(built.removedTabs).toEqual([appId]);
      await expect(service.get(f.userId, appId)).rejects.toMatchObject({ code: "not_found" });
      await expect(ownerPage(service, f.userId, appId, "light")).rejects.toMatchObject({
        code: "not_found",
      });
      expect(
        await appDatabase(database)
          .selectFrom("pluginServers")
          .selectAll()
          .where("pluginId", "=", appId)
          .execute(),
      ).toEqual([]);
      expect((await stat(join(folder, "README.md"))).isFile()).toBe(true);
      // The deleted app is absent from the complete set, so a reconnect cannot restart it.
      await runner.disconnect();
      await runner.connect();
      expect(runner.serving(appId)).toBe(false);
    } finally {
      await runner.disconnect();
      if (reservedServer.listening) await closeHttpServerNow(reservedServer);
    }
  });
});

describeStore("app lifecycle admission", (it) => {
  async function setup(fixture: Parameters<typeof serviceFor>[0], home: ComputerFolder) {
    const controller = new AbortController();
    const connection = {
      connectionId: `rcn_${crypto.randomUUID()}` as RunnerConnectionId,
      bootId: `rbt_${crypto.randomUUID()}`,
      signal: controller.signal,
    };
    const tunnels = {
      connection: () => connection,
      start: vi.fn(async () => 51_000),
      stop: vi.fn(async () => undefined),
      sync: vi.fn(async () => ({ ok: true })),
      close: vi.fn(),
      connect: vi.fn(),
      accept: vi.fn(),
    };
    const built = serviceFor(fixture, home, {
      tunnels: tunnels as unknown as ConstructorParameters<typeof AppService>[0]["tunnels"],
    });
    return { ...built, tunnels, controller, connection };
  }

  it("settles rejected, confirmed failed, and lost HTTP publications from Runner evidence", async ({
    storeFixture: { database, startRunFixture },
  }) => {
    const f = await startRunFixture("server-start-evidence");
    const connections = new AgentConnectionStore(database);
    const created = await connections.create({
      userId: f.userId,
      label: "Publisher",
      clientName: "Publisher",
      accessMode: "full-access",
      resource: "http://localhost/mcp",
      expiresAt: new Date(Date.now() + 60_000),
      grant: { scope: "everything" },
    });
    await connections.connect(created.id, { accessHash: crypto.randomUUID() });
    const caller = {
      kind: "connection" as const,
      key: `connection:${created.id}`,
      connectionId: created.id,
      userId: f.userId,
      grant: { scope: "everything" } as const,
      grantRevision: 1,
      accessMode: "full-access" as const,
    };
    const b = await setup(database, f.agentHome);
    const registry = new PluginRegistryStore(database);
    const deviceId = await new IntegrationPlatformStore(database).requireSelfDeviceId(f.runnerId);
    const plugins = new PluginOwnerApi({
      registry,
      ...({
        published: { registry, apps: b.service, deviceRunner: async () => f.runnerId },
        folder: async () => ({ kind: "files", files: [] }),
        changed: () => {},
      } as unknown as Omit<PluginOwnerApiOptions, "registry">),
    });
    const door = agentCommandDoor({
      database,
      registry: agentCommandRegistry({} as AdministrationService, undefined, undefined, plugins),
      secretDigestKey: Buffer.alloc(32),
    });
    const command = (idempotencyKey: string, source = ".") => ({
      type: "plugins.publish" as const,
      idempotencyKey,
      name: idempotencyKey,
      parts: {
        server: {
          kind: "start" as const,
          source,
          start: "serve",
          targetDeviceId: deviceId,
          page: true,
        },
      },
    });
    const attempts = () =>
      database
        .selectFrom("pluginServerAttempts")
        .selectAll()
        .where("connectionId", "=", created.id)
        .execute();
    await expect(dispatchCommand(caller, command("offline"), door)).rejects.toMatchObject({
      code: "runner_offline",
    });
    expect(await attempts()).toEqual([]);
    await b.service.onRunnerConnected(f.runnerId);
    await expect(
      dispatchCommand(caller, command("bad-source", "../outside"), door),
    ).rejects.toMatchObject({ code: "bad_request" });
    for (const sandbox of [undefined, { path: "plugin" }])
      await expect(
        dispatchCommand(
          caller,
          {
            ...command(sandbox ? "bad-sandbox-pages" : "bad-pages"),
            parts: { pages: { path: "bad.txt" }, sandbox },
          },
          door,
        ),
      ).rejects.toMatchObject({ code: "bad_request" });
    expect(await attempts()).toEqual([]);
    b.tunnels.start.mockRejectedValueOnce(
      new AppTunnelError("Health check failed", "server output"),
    );
    await expect(dispatchCommand(caller, command("failed"), door)).rejects.toMatchObject({
      message: expect.stringContaining("server output"),
    });
    expect(await attempts()).toMatchObject([
      { terminalEvidenceAt: expect.any(Date), contactLostAt: null },
    ]);
    b.tunnels.start.mockRejectedValueOnce(new Error("Contact lost"));
    b.tunnels.stop.mockRejectedValueOnce(new Error("Contact lost"));
    await expect(dispatchCommand(caller, command("unknown"), door)).rejects.toBeInstanceOf(
      OperationOutcomeUnknown,
    );
    const lost = (await attempts()).find(({ terminalEvidenceAt }) => !terminalEvidenceAt);
    const reservation = await database
      .selectFrom("pluginServers")
      .select("launchPending")
      .where("pluginId", "=", lost!.resourceId as AppId)
      .executeTakeFirstOrThrow();
    expect(reservation.launchPending).toBe(true);
    expect(lost?.terminalEvidenceAt).toBeNull();
    expect(
      (
        await database
          .selectFrom("commandAttempts")
          .select(["idempotencyKey", "state"])
          .where("callerKey", "=", caller.key)
          .execute()
      ).map(({ idempotencyKey, state }) => [idempotencyKey, state]),
    ).toEqual(
      expect.arrayContaining([
        ["offline", "failed"],
        ["bad-source", "failed"],
        ["bad-pages", "failed"],
        ["bad-sandbox-pages", "failed"],
        ["failed", "failed"],
        ["unknown", "unknown"],
      ]),
    );
    expect(b.tunnels.start).toHaveBeenCalledTimes(2);
    const started = await dispatchCommand(caller, command("initial"), door);
    expect(started).toMatchObject({ status: "done", output: { version: 1 } });
    const { pluginId } = (started as { output: { pluginId: string } }).output;
    const prior = (await attempts()).find(({ resourceId }) => resourceId === pluginId)!;
    b.tunnels.start.mockImplementationOnce(async (_connection?: unknown, spec?: AppRuntimeSpec) => {
      expect(await pluginServerAttempt(database, prior.id)).toMatchObject({
        terminalEvidenceAt: expect.any(Date),
        contactLostAt: null,
      });
      expect(spec).toMatchObject({ appId: pluginId, generation: prior.generation + 1 });
      return spec!.port;
    });
    await expect(
      dispatchCommand(caller, { ...command("replace"), pluginId }, door),
    ).resolves.toMatchObject({
      status: "done",
      output: { pluginId, version: 2 },
    });
    const malformedCatalog = {
      ...command("malformed-catalog"),
      parts: { server: { ...command("malformed-catalog").parts.server, mcpPath: "/mcp" } },
    };
    for (const cleanup of ["confirmed", "lost"] as const) {
      b.tunnels.connect.mockRejectedValueOnce(
        new AppTunnelError("Could not read the tool catalog"),
      );
      if (cleanup === "lost") b.tunnels.stop.mockRejectedValueOnce(new Error("Stop was lost"));
      const key = `catalog-${cleanup}`;
      const settled = dispatchCommand(caller, { ...malformedCatalog, idempotencyKey: key }, door);
      if (cleanup === "confirmed")
        await expect(settled).rejects.toMatchObject({ reason: "app_start_failed" });
      else await expect(settled).rejects.toBeInstanceOf(OperationOutcomeUnknown);
      expect(
        await database
          .selectFrom("commandAttempts")
          .select("state")
          .where("callerKey", "=", caller.key)
          .where("idempotencyKey", "=", key)
          .executeTakeFirstOrThrow(),
      ).toEqual({ state: cleanup === "confirmed" ? "failed" : "unknown" });
    }
  });

  for (const lost of [false, true]) {
    it(`records the connected server before the frame and ${lost ? "fences a lost stream" : "waits for Disconnect stop evidence"}`, async ({
      storeFixture,
    }) => {
      const { database, store } = storeFixture;
      const f = await storeFixture.startRunFixture("connected-plugin-server");
      const connections = new AgentConnectionStore(database);
      const connection = await connections.create({
        userId: f.userId,
        label: "Plugin publisher",
        clientName: "Plugin publisher",
        accessMode: "full-access",
        resource: "http://localhost/mcp",
        expiresAt: new Date(Date.now() + 60 * 60_000),
        grant: { scope: "everything" },
      });
      await connections.connect(connection.id, { accessHash: `hash-${crypto.randomUUID()}` });
      const b = await setup(database, f.agentHome);
      const registry = new PluginRegistryStore(database);
      const deviceId = await new IntegrationPlatformStore(database).requireSelfDeviceId(f.runnerId);
      const plugins = new PluginOwnerApi({
        registry,
        ...({
          published: { registry, apps: b.service, deviceRunner: async () => f.runnerId },
          changed: () => {},
        } as unknown as Omit<PluginOwnerApiOptions, "registry">),
      });
      const caller = {
        kind: "connection" as const,
        key: `connection:${connection.id}`,
        connectionId: connection.id,
        userId: f.userId,
        grant: { scope: "everything" } as const,
        grantRevision: 1,
        accessMode: "full-access" as const,
      };
      const door = agentCommandDoor({
        database,
        registry: agentCommandRegistry({} as AdministrationService, undefined, undefined, plugins),
        secretDigestKey: Buffer.alloc(32),
      });
      await b.service.onRunnerConnected(f.runnerId);
      for (const phase of ["publish", "start"] as const) {
        b.tunnels.start.mockImplementationOnce(
          async (_connection?: unknown, spec?: AppRuntimeSpec) => {
            expect(
              await database
                .selectFrom("pluginServerAttempts")
                .selectAll()
                .where("resourceId", "=", spec!.appId)
                .where("generation", "=", spec!.generation)
                .executeTakeFirstOrThrow(),
            ).toMatchObject({
              connectionId: connection.id,
              runnerConnectionId: b.connection.connectionId,
              runnerBootId: b.connection.bootId,
              terminalEvidenceAt: null,
            });
            return spec!.port;
          },
        );
        if (phase === "publish") {
          expect(
            await dispatchCommand(
              caller,
              {
                type: "plugins.publish",
                idempotencyKey: "publish",
                name: "Lineage server",
                parts: {
                  server: {
                    kind: "start",
                    source: "apps/test",
                    start: "serve",
                    targetDeviceId: deviceId,
                    page: true,
                  },
                },
              },
              door,
            ),
          ).toMatchObject({ status: "done" });
        } else {
          const plugin = await database
            .selectFrom("pluginRegistryPlugins")
            .select("id")
            .where("originConnectionId", "=", connection.id)
            .executeTakeFirstOrThrow();
          const start = {
            type: "plugins.server.start" as const,
            idempotencyKey: "start",
            pluginId: plugin.id,
          };
          await b.service.stop({ kind: "person", ownerId: f.userId }, plugin.id);
          expect(await dispatchCommand(caller, start, door)).toMatchObject({ status: "done" });
          expect(await dispatchCommand(caller, start, door)).toMatchObject({ status: "done" });
          expect(b.tunnels.start).toHaveBeenCalledTimes(2);
        }
      }
      const attempt = await database
        .selectFrom("pluginServerAttempts")
        .selectAll()
        .where("connectionId", "=", connection.id)
        .where("terminalEvidenceAt", "is", null)
        .executeTakeFirstOrThrow();
      if (lost) {
        b.controller.abort();
        await b.service.onRunnerDisconnected(f.runnerId, b.connection.connectionId);
      }
      await connections.revoke(f.userId, connection.id);
      const cleanup = await store.driveConnectionCleanups({
        stopper: {
          async stop(a) {
            if (a.kind !== "plugin-server") return;
            const server = await pluginServerAttempt(database, a.id);
            return server ? b.service.stopConnectionServer(server) : undefined;
          },
        },
      });
      expect(cleanup.failures).toEqual([]);
      expect(cleanup.settled).toContain(connection.id);
      const ended = await pluginServerAttempt(database, attempt.id);
      expect(ended?.terminalEvidenceAt).toBeInstanceOf(Date);
      expect(ended?.contactLostAt !== null).toBe(lost);
      expect((await b.store.get(f.userId, attempt.resourceId)).server?.desiredState).toBe(
        "stopped",
      );
      expect(b.tunnels.stop).toHaveBeenCalledTimes(lost ? 1 : 2);
    });
  }

  for (const operation of ["start", "publish"] as const)
    for (const reason of ["revoked", "cancelled", "failed-sync"] as const)
      it(`refuses a ${reason} ${operation} held behind reconciliation without persisting running intent`, async ({
        storeFixture,
      }) => {
        const { database } = storeFixture;
        const f = await storeFixture.startRunFixture("app-pending-admission");
        await database
          .updateTable("runs")
          .set({ accessMode: "full-access" })
          .where("id", "=", f.run.id)
          .execute();
        const b = await setup(database, f.agentHome);
        const reserved = await b.store.reserve({
          scope: runScope(f),
          creationKey: "old",
          name: "Old",
          computerId: f.runnerId,
        });
        await b.store.commit({
          scope: runScope(f),
          appId: reserved.appId,
          name: "Old",
          publishKey: "old",
          server: { folder: f.agentHome, command: "old" },
          serverGeneration: reserved.generation,
        });
        await b.store.setDesiredState(f.userId, reserved.appId, "stopped");
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<{ ok: boolean }>();
        b.tunnels.sync.mockImplementationOnce(async () => {
          entered.resolve();
          return withTimeout(release.promise, 2_000, {
            timeoutError: () => new Error("Sync was not released"),
          });
        });
        const connecting = b.service.onRunnerConnected(f.runnerId);
        await withTimeout(entered.promise, 2_000, {
          timeoutError: () => new Error("Sync never started"),
        });
        const authorized = Promise.withResolvers<void>();
        const authorizeRun = b.store.authorizeRun.bind(b.store);
        vi.spyOn(b.store, "authorizeRun").mockImplementation(async (...args) => {
          const result = await authorizeRun(...args);
          authorized.resolve();
          return result;
        });
        const lifetime = new AbortController();
        const starting =
          operation === "start"
            ? b.service.start({ kind: "run", claims: toolScope(f) }, reserved.appId, {
                signal: lifetime.signal,
              })
            : b.service.publish(
                toolScope(f),
                "pending",
                { appId: reserved.appId, name: "Pending", path: "pending", start: "pending" },
                { signal: lifetime.signal },
              );
        const refused =
          reason === "failed-sync"
            ? expect(starting).rejects.toMatchObject({
                reason: "outcome_unknown",
                message: expect.stringContaining("reconcile"),
              })
            : expect(starting).rejects.toThrow();
        await withTimeout(authorized.promise, 2_000, {
          timeoutError: () => new Error("The caller never passed initial app admission"),
        });
        if (reason === "revoked")
          await database
            .updateTable("runs")
            .set({ accessMode: "approval-required" })
            .where("id", "=", f.run.id)
            .execute();
        if (reason === "cancelled") lifetime.abort(new Error("Caller cancelled"));
        release.resolve({ ok: reason !== "failed-sync" });
        await connecting;
        await refused;
        expect(b.tunnels.start).not.toHaveBeenCalled();
        expect((await b.store.get(f.userId, reserved.appId)).server?.desiredState).toBe("stopped");
      });

  it("rechecks live caller authority after resolving the launch spec and withdraws a refused start's intent", async ({
    storeFixture,
  }) => {
    const { database } = storeFixture;
    const f = await storeFixture.startRunFixture("app-final-admission");
    await database
      .updateTable("runs")
      .set({ accessMode: "full-access" })
      .where("id", "=", f.run.id)
      .execute();
    const b = await setup(database, f.agentHome);
    const reserved = await b.store.reserve({
      scope: runScope(f),
      creationKey: "old",
      name: "Old",
      computerId: f.runnerId,
    });
    await b.store.commit({
      scope: runScope(f),
      appId: reserved.appId,
      name: "Old",
      publishKey: "old",
      server: { folder: f.agentHome, command: "old" },
      serverGeneration: reserved.generation,
    });
    await b.store.setDesiredState(f.userId, reserved.appId, "stopped");
    const held = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let admitted = true;
    let holdSpec = false;
    const service = serviceFor(database, f.agentHome, {
      tunnels: b.tunnels as unknown as ConstructorParameters<typeof AppService>[0]["tunnels"],
      agentHome: async () => {
        if (!holdSpec) return f.agentHome;
        held.resolve();
        await withTimeout(release.promise, 2_000, {
          timeoutError: () => new Error("Agent home resolution was not released"),
        });
        return f.agentHome;
      },
    }).service;
    await service.onRunnerConnected(f.runnerId);
    holdSpec = true;
    const starting = service.start({ kind: "run", claims: toolScope(f) }, reserved.appId, {
      checkLive: async () => {
        if (!admitted) throw new Error("Caller no longer admitted");
      },
    });
    const rejected = expect(starting).rejects.toThrow("Caller no longer admitted");
    await withTimeout(held.promise, 2_000, {
      timeoutError: () => new Error("Start never resolved its launch spec"),
    });
    admitted = false;
    release.resolve();
    await rejected;
    expect(b.tunnels.start).not.toHaveBeenCalled();
    expect((await b.store.get(f.userId, reserved.appId)).server?.desiredState).toBe("stopped");
  });

  it("puts a start to the person when the Run is in a connected agent's lineage: its server outlives that Disconnect", async ({
    storeFixture,
  }) => {
    const { database } = storeFixture;
    const f = await storeFixture.startRunFixture("app-start-lineage");
    const connection = await new AgentConnectionStore(database).create({
      userId: f.userId,
      label: "Agent",
      clientName: "Agent",
      accessMode: "full-access",
      resource: "http://localhost/mcp",
      expiresAt: new Date(Date.now() + 60 * 60_000),
      grant: { scope: "everything" },
    });
    await new AgentConnectionStore(database).connect(connection.id, {
      accessHash: `hash-${crypto.randomUUID()}`,
    });
    await database
      .updateTable("threads")
      .set({ originConnectionId: connection.id, accessMode: "full-access" })
      .where("id", "=", f.threadId)
      .execute();
    await database
      .updateTable("runs")
      .set({ accessMode: "full-access", connectionId: connection.id })
      .where("id", "=", f.run.id)
      .execute();
    const b = await setup(database, f.agentHome);
    const reserved = await b.store.reserve({
      scope: runScope(f),
      creationKey: "lineage",
      name: "Lineage",
      computerId: f.runnerId,
    });
    await b.store.commit({
      scope: runScope(f),
      appId: reserved.appId,
      name: "Lineage",
      publishKey: "lineage",
      server: { folder: f.agentHome, command: "serve" },
      serverGeneration: reserved.generation,
    });
    await b.store.setDesiredState(f.userId, reserved.appId, "stopped");
    const service = serviceFor(database, f.agentHome, {
      tunnels: b.tunnels as unknown as ConstructorParameters<typeof AppService>[0]["tunnels"],
    }).service;
    await service.onRunnerConnected(f.runnerId);
    // The door's app.start asks under a connection (its lineage face): the same answer here.
    await expect(
      service.start({ kind: "run", claims: toolScope(f) }, reserved.appId),
    ).rejects.toMatchObject({ code: "conflict", reason: "asks-person" });
    expect(b.tunnels.start).not.toHaveBeenCalled();
    expect((await b.store.get(f.userId, reserved.appId)).server?.desiredState).toBe("stopped");
  });

  it("enforces the stored-app limit before allocating a new publication and keeps all existing server records in reconciliation", async ({
    storeFixture,
  }) => {
    const { database } = storeFixture;
    const f = await storeFixture.startRunFixture("app-storage-limit");
    await database
      .updateTable("runs")
      .set({ accessMode: "full-access" })
      .where("id", "=", f.run.id)
      .execute();
    const { store: apps } = serviceFor(database, f.agentHome);
    const ids = Array.from({ length: 500 }, () => `app_${crypto.randomUUID()}` as AppId).sort();
    const server = { folder: f.agentHome, command: "node app.js" };
    await database.transaction().execute(async (tx) => {
      await sql`insert into plugin_registry_plugins (id, owner_id, name, source, latest_version, active_version, created_at, updated_at)
        select id, ${f.userId}, 'Stored', '{"kind":"app"}', 1, 1, now(), now()
        from unnest(${ids}::text[]) as id`.execute(tx);
      await sql`insert into plugin_registry_versions (plugin_id, version, server, created_by_run, publish_key, created_at)
        select id, 1, jsonb_build_object('kind','http','source','in-place','page',true,'spec', ${JSON.stringify(server)}::jsonb),
          ${f.run.id}, id, now() from unnest(${ids}::text[]) as id`.execute(tx);
      await sql`insert into plugin_servers (plugin_id, version, computer_id, port, desired_state)
        select id, 1, ${f.runnerId}, 49151 + n, case when n = 500 then 'running' else 'stopped' end
        from unnest(${ids}::text[]) with ordinality as plugin(id, n)`.execute(tx);
    });
    expect(await apps.runtimeSet(f.runnerId)).toHaveLength(500);
    expect((await apps.runtimeSet(f.runnerId)).at(-1)).toMatchObject({
      id: ids[499],
      server: { desiredState: "running" },
    });
    await expect(
      apps.reserve({
        scope: runScope(f),
        name: "Overflow server",
        computerId: f.runnerId,
        creationKey: "overflow",
      }),
    ).rejects.toMatchObject({ code: "resource_exhausted" });
    await expect(
      apps.commit({
        scope: runScope(f),
        name: "Overflow HTML",
        publishKey: "overflow-html",
        html: { sha256: "a".repeat(64), sizeBytes: 1 },
      }),
    ).rejects.toMatchObject({ code: "resource_exhausted" });
    expect(
      await apps.commit({
        scope: runScope(f),
        appId: ids[0]!,
        name: "Existing",
        publishKey: "update-at-limit",
        html: { sha256: "a".repeat(64), sizeBytes: 1 },
      }),
    ).toMatchObject({ appId: ids[0], version: 2 });
  });

  for (const rejection of ["authority", "cancelled", "newer-stop"] as const)
    it(`stops a replacement rejected by ${rejection} at its exact generation and retains the previous publication stopped`, async ({
      storeFixture,
    }) => {
      const f = await storeFixture.startRunFixture("app-rejected-replacement");
      const { database } = storeFixture;
      await database
        .updateTable("runs")
        .set({ accessMode: "full-access" })
        .where("id", "=", f.run.id)
        .execute();
      const b = await setup(database, f.agentHome);
      await b.service.onRunnerConnected(f.runnerId);
      const published = await b.service.publish(toolScope(f), "old", {
        name: "Old",
        path: "old",
        start: "old",
      });
      const lifetime = new AbortController();
      b.tunnels.start.mockImplementationOnce(async () => {
        if (rejection === "cancelled")
          lifetime.abort(new Error("Caller cancelled after readiness"));
        else if (rejection === "newer-stop")
          await b.service.stop({ kind: "person", ownerId: f.userId }, published.appId);
        else
          await database
            .updateTable("runs")
            .set({ accessMode: "approval-required" })
            .where("id", "=", f.run.id)
            .execute();
        return 51_000;
      });
      await expect(
        b.service.publish(
          toolScope(f),
          "new",
          { appId: published.appId, name: "New", path: "new", start: "new" },
          { signal: lifetime.signal },
        ),
      ).rejects.toThrow();
      expect(b.tunnels.stop).toHaveBeenCalledWith(f.runnerId, b.connection, published.appId, 2);
      expect(await b.store.get(f.userId, published.appId)).toMatchObject({
        name: "Old",
        version: { version: 1, server: { command: "old" } },
        server: { desiredState: "stopped", generation: 3 },
      });
      expect(await b.service.get(f.userId, published.appId)).toMatchObject({ state: "stopped" });
    });

  for (const failure of ["before-delete", "during-stop", "abandoned-publication"] as const)
    it(`retains an unconfirmed ${failure} tombstone and port until complete-set sync acknowledges termination`, async ({
      storeFixture,
    }) => {
      const { database } = storeFixture;
      const f = await storeFixture.startRunFixture("app-unknown-deletion");
      await database
        .updateTable("runs")
        .set({ accessMode: "full-access" })
        .where("id", "=", f.run.id)
        .execute();
      const b = await setup(database, f.agentHome);
      const tabs = new TabStore(database);
      const appTabs = {
        removeTabs: (tx: Parameters<TabStore["removeTabs"]>[0], id: AppId) =>
          tabs.removeTabs(tx, id),
      };
      const service = serviceFor(database, f.agentHome, {
        tunnels: b.tunnels as unknown as ConstructorParameters<typeof AppService>[0]["tunnels"],
        tabs: appTabs,
      }).service;
      await service.onRunnerConnected(f.runnerId);
      let appId: AppId;
      if (failure === "abandoned-publication") {
        b.tunnels.start.mockImplementationOnce(async () => {
          b.controller.abort();
          throw new Error("Disconnected");
        });
        await expect(
          service.publish(toolScope(f), "abandoned", {
            name: "Pending",
            path: "pending",
            start: "pending",
          }),
        ).rejects.toThrow();
        appId = (
          await database.selectFrom("pluginRegistryPlugins").select("id").executeTakeFirstOrThrow()
        ).id;
      } else {
        appId = (
          await service.publish(toolScope(f), "published", {
            name: "App",
            path: "app",
            start: "app",
          })
        ).appId;
        await tabs.open(
          {
            id: createId("tab"),
            ownerId: f.userId,
            kind: "plugin",
            computerId: DeviceIdSchema.parse(f.runnerId),
            pluginId: appId,
            title: "App",
            openedBy: "person",
          },
          "app-tab",
        );
        await tabs.open(
          {
            id: createId("tab"),
            ownerId: f.userId,
            kind: "phone",
            computerId: DeviceIdSchema.parse(f.runnerId),
            title: "Phone",
            openedBy: "person",
          },
          "phone-tab",
        );
        if (failure === "before-delete")
          await service.onRunnerDisconnected(f.runnerId, b.connection.connectionId);
        else
          b.tunnels.stop.mockImplementationOnce(async () => {
            b.controller.abort();
            throw new Error("Disconnected");
          });
        await expect(
          service.delete({ kind: "person", ownerId: f.userId }, appId),
        ).rejects.toMatchObject({ reason: "outcome_unknown" });
        expect((await tabs.snapshot(f.userId)).rows.map((tab) => tab.kind)).toEqual(["phone"]);
      }
      expect(await b.store.record(appId)).toMatchObject({
        deleting: true,
        server: { port: expect.any(Number), desiredState: "stopped" },
      });
      expect(
        await database
          .selectFrom("personalTabs")
          .selectAll()
          .where("pluginId", "=", appId)
          .execute(),
      ).toEqual([]);
      const fresh = await setup(database, f.agentHome);
      fresh.tunnels.sync.mockResolvedValueOnce({ ok: false });
      await fresh.service.onRunnerConnected(f.runnerId);
      expect(await b.store.record(appId)).toMatchObject({ deleting: true });
      await fresh.service.onRunnerConnected(f.runnerId);
      expect(fresh.tunnels.sync).toHaveBeenCalledWith(f.runnerId, fresh.connection, []);
      expect(await b.store.record(appId)).toBeUndefined();
    });
  it("keeps an abandoned reservation's fixed port through garbage collection until reconciliation proves termination", async ({
    storeFixture,
  }) => {
    const { database } = storeFixture;
    const f = await storeFixture.startRunFixture("app-abandoned-reservation");
    await database
      .updateTable("runs")
      .set({ accessMode: "full-access" })
      .where("id", "=", f.run.id)
      .execute();
    const b = await setup(database, f.agentHome);
    const directory = await mkdtemp(join(tmpdir(), "opensteer-abandoned-app-"));
    const service = serviceFor(database, f.agentHome, {
      dataDirectory: directory,
      tunnels: b.tunnels as unknown as ConstructorParameters<typeof AppService>[0]["tunnels"],
    }).service;
    try {
      const reservation = await b.store.reserve({
        scope: runScope(f),
        creationKey: "abandoned",
        name: "Abandoned",
        computerId: f.runnerId,
      });
      await database
        .updateTable("runs")
        .set({ status: "completed", completedAt: new Date() })
        .where("id", "=", f.run.id)
        .execute();
      await service.collectGarbage();
      await service.collectGarbage();
      expect(await b.store.record(reservation.appId)).toMatchObject({
        deleting: true,
        version: null,
        server: { port: reservation.port, desiredState: "stopped" },
      });
      await service.onRunnerConnected(f.runnerId);
      expect(b.tunnels.sync).toHaveBeenCalledWith(f.runnerId, b.connection, []);
      expect(await b.store.record(reservation.appId)).toBeUndefined();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

/** The owner's page as the page route serves it. */
async function ownerPage(
  service: AppService,
  userId: UserId,
  appId: string,
  theme: "light" | "dark",
): Promise<string> {
  const page = await service.ownerPageResponse(
    {
      appId,
      theme,
      method: "GET",
      path: "/",
      prefix: "",
      headers: { accept: "text/html" },
      signal: AbortSignal.timeout(2_000),
    },
    userId,
  );
  return text(page.body);
}

async function text(body: Readable): Promise<string> {
  let result = "";
  for await (const chunk of body) result += String(chunk);
  return result;
}

/**
 * A controlled Runner: each started app is an in-process HTTP server. Direct probes
 * use its fixed port. The relay simulates a remote machine on its own loopback.
 * Process-tree containment is proven by the Runner's own manager tests.
 */
function fakeRunner(
  computerId: RunnerId,
  service: () => AppService,
  {
    intake,
    tunnel,
    reservedServer,
  }: {
    readonly intake?: RequestListener;
    readonly tunnel?: URL;
    readonly reservedServer?: Server;
  } = {},
) {
  const base = RunnerConnectionFenceSchema.parse({
    runnerId: computerId,
    bootId: `rbt_${crypto.randomUUID()}`,
    connectionGeneration: 1,
    connectionId: `rcn_${crypto.randomUUID()}`,
    connectionLeaseId: `rls_${crypto.randomUUID()}`,
  });
  const fence = { ...base, environmentId: createId("environment"), bindingGeneration: 1 };
  let current: { connectionId: RunnerConnectionId; controller: AbortController } | undefined;
  const servers = new Map<string, { server: Server; generation: number }>();
  const stopped = new Map<string, number>();
  const starts: AppRuntimeSpec[] = [];
  let failure: { error: string; logTail: string } | undefined;
  const result = (
    appId: string,
    generation: number,
    outcome: Pick<RunnerAppResult, "ok" | "port" | "error" | "logTail">,
  ): RunnerAppResult => ({
    type: "runner.app.result",
    requestId: crypto.randomUUID(),
    fence,
    appId,
    generation,
    ...outcome,
  });
  const report = async (
    appId: string,
    generation: number,
    state: "running" | "stopped" | "failed",
  ) => {
    if (current)
      await service().onAppState(computerId, current.connectionId, { appId, generation, state });
  };
  const close = async (appId: string, generation: number) => {
    stopped.set(appId, Math.max(stopped.get(appId) ?? 0, generation));
    const entry = servers.get(appId);
    if (!entry) return;
    servers.delete(appId);
    await closeHttpServerNow(entry.server);
    await report(appId, generation, "stopped");
  };
  const start = async (spec: AppRuntimeSpec): Promise<RunnerAppResult> => {
    if (spec.generation <= (stopped.get(spec.appId) ?? 0))
      return result(spec.appId, spec.generation, { ok: false, error: "Stale start" });
    if (failure) {
      const { error, logTail } = failure;
      failure = undefined;
      await report(spec.appId, spec.generation, "failed");
      return result(spec.appId, spec.generation, { ok: false, error, logTail });
    }
    const running = servers.get(spec.appId);
    if (running) running.generation = spec.generation;
    else {
      starts.push(spec);
      const address = reservedServer?.address();
      const server =
        address && typeof address !== "string" && address.port === spec.port
          ? reservedServer!
          : createServer();
      server.on("request", intake ?? ((_request, response) => response.end(spec.appId)));
      if (!server.listening) {
        server.listen(tunnel ? 0 : spec.port, "127.0.0.1");
        await once(server, "listening", { signal: AbortSignal.timeout(2_000) });
      }
      servers.set(spec.appId, { server, generation: spec.generation });
    }
    await report(spec.appId, spec.generation, "running");
    return result(spec.appId, spec.generation, { ok: true, port: spec.port });
  };
  const runners: AppRunners = {
    appConnection: (id) =>
      id === computerId && current
        ? {
            connectionId: current.connectionId,
            signal: current.controller.signal,
            bootId: base.bootId,
          }
        : undefined,
    requestApp: async (_computer, connectionId, request, signal) => {
      if (current?.connectionId !== connectionId) throw new Error("App connection was replaced");
      if (request.type === "host.app.start") return start(request.spec);
      if (request.type === "host.app.connect" && tunnel) {
        const { spec, ticket } = request;
        const running = servers.get(spec.appId);
        if (running?.generation !== spec.generation)
          return result(spec.appId, spec.generation, { ok: false, error: "Stale connection" });
        const address = running.server.address();
        if (!address || typeof address === "string") throw new Error("Expected the Runner port");
        await openAppTunnel(
          { hostUrl: tunnel, mode: "development", controlCaPath: undefined },
          ticket,
          address.port,
          current.controller.signal,
          signal,
        );
        return result(spec.appId, spec.generation, { ok: true, port: spec.port });
      }
      if (request.type === "host.app.stop") {
        await close(request.appId, request.generation);
        return result(request.appId, request.generation, { ok: true });
      }
      throw new Error(`Unexpected ${request.type}`);
    },
    syncApps: async (_computer, connectionId, request) => {
      if (current?.connectionId !== connectionId) throw new Error("App connection was replaced");
      const wanted = new Map(request.apps.map((app) => [app.spec.appId, app]));
      for (const [appId, entry] of servers)
        if (wanted.get(appId)?.desiredState !== "running") await close(appId, entry.generation);
      for (const app of request.apps) if (app.desiredState === "running") await start(app.spec);
      return { type: "runner.apps.sync.result", requestId: request.requestId, fence, ok: true };
    },
  };
  return {
    runners,
    result,
    starts,
    serving: (appId: string) => servers.has(appId),
    failNextStart: (error: string, logTail: string) => {
      failure = { error, logTail };
    },
    async connect() {
      current = {
        connectionId: `rcn_${crypto.randomUUID()}` as RunnerConnectionId,
        controller: new AbortController(),
      };
      await service().onRunnerConnected(computerId);
    },
    async disconnect() {
      const ended = current;
      if (!ended) return;
      current = undefined;
      ended.controller.abort();
      // The Runner's own connection-loss cleanup stops everything and forgets its fences.
      stopped.clear();
      for (const [appId, entry] of servers) {
        servers.delete(appId);
        await closeHttpServerNow(entry.server);
      }
      await service().onRunnerDisconnected(computerId, ended.connectionId);
    },
  };
}
