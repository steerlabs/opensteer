import { z } from "zod";
import { deviceDefinitions } from "@opensteer/integration-catalog/devices";
import { DeviceAppResolver } from "../devices/device-app-resolver.js";
import type {
  DeviceComputerOption,
  DeviceComputerUseGateway,
} from "../devices/device-computer-gateway.js";
import { gatherComputerAccess, type DeviceRequester } from "../devices/computer-access.js";
import { DeviceToolHandlers } from "./handlers/devices.js";
import { TriggerStore } from "@opensteer/database";
import { TriggerService } from "../triggers/trigger-service.js";
import { TriggerToolHandlers } from "./handlers/triggers.js";
import { ThreadService } from "../threads/thread-service.js";
import { CommandService, KeyedAdmissionQueue, RealtimeHub } from "@opensteer/orchestration";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  agentGrantAccess,
  createId,
  ThreadIdSchema,
  type AgentConnectionId,
  type AgentGrant,
  type DesktopAppIdentity,
  type DeviceId,
  type ThreadAccessMode,
  type UserId,
} from "@opensteer/core";
import { AgentConnectionStore, type OpensteerStore } from "@opensteer/database";
import { createStoreFixture, testModelSelection } from "@opensteer/database/test-support/store";
import { personalTestExecution } from "./personal-execution.test-support.js";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { afterEach, expect } from "vitest";
import { AgentCallerResolver, type AgentCaller } from "./agent-caller.js";
import {
  ConnectionAuthenticator,
  connectionCredentialPrefix,
  credentialHash,
} from "./connections/connection-authenticator.js";
import {
  mcpResourceMetadataPath,
  mcpResourcePath,
  type ConnectionOAuth,
} from "./connections/connection-oauth.js";
import {
  connectionCommandEffects,
  handleConnectionCommand,
  type ConnectionCommand,
} from "./connections/connection-routes.js";
import type { HostApiServerContext } from "@opensteer/protocol";
import { agentToolHandlers } from "./handlers/index.js";
import { ProductToolHandlers } from "./handlers/product.js";
import { OpensteerMcpService } from "./opensteer-mcp-service.js";

const servers: Server[] = [];
const upgrades = new Set<import("node:stream").Duplex>();
export let lastService: OpensteerMcpService | undefined;
export const clients: Client[] = [];
afterEach(async () => {
  await Promise.allSettled(clients.splice(0).map((client) => client.close()));
  for (const socket of upgrades) socket.destroy();
  upgrades.clear();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await withTimeout(
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
      2000,
      { timeoutError: () => new Error("MCP test server did not close") },
    );
  }
});

/** The real Host spine for connected agents: the store, resolver and MCP service. */
type ComputerFixture = Pick<DeviceComputerOption, "deviceId" | "name"> &
  Partial<DeviceComputerOption>;
/** Computers and phones as the computer-use service lists them, ready unless they say otherwise. */
function computersOf({
  machines = [],
  phones = [],
  installed = [],
}: NonNullable<NonNullable<Parameters<typeof serveMcp>[1]>["computers"]> = {}) {
  const ready = { ready: true, state: "ready" };
  const macs = machines.map((machine) => ({ definitionId: "macos-app", ...ready, ...machine }));
  return {
    eligibleInventory: async () => ({
      machines: macs,
      phones: phones.map((phone) => ({ ...ready, ...phone })),
    }),
    eligibleMachines: async () => macs,
    holders: () => new Map(),
    installedApps: async (
      _device: DeviceId,
      _owner: UserId,
      { limit = 50, offset = 0 }: { readonly limit?: number; readonly offset?: number },
    ) => ({
      apps: installed.slice(offset, offset + limit).map((identity) => ({ identity })),
      total: installed.length,
    }),
  } as unknown as DeviceComputerUseGateway;
}

export async function serveMcp(
  fixture: Awaited<ReturnType<typeof createStoreFixture>>,
  options: {
    readonly linkOrigin?: () => string;
    readonly connected?: (environmentId: string) => boolean;
    /** Asleep, and woken by its Home for work; `connected` says it is not there. */
    readonly wakes?: (environmentId: string) => boolean;
    readonly runScope?: import("../agents/run-tool-tokens.js").RunToolScope;
    readonly runScopes?: Readonly<
      Record<string, import("../agents/run-tool-tokens.js").RunToolScope>
    >;
    readonly notify?: { current?: () => void };
    readonly subscribed?: () => void;
    readonly unsubscribed?: () => void;
    /** The person's tab strip, as the task tools read it. */
    readonly tabs?: Pick<import("../tabs/ports.js").TabServicePort, "get">;
    /** The tab tools themselves, for an agent's direct work. */
    readonly discoverSources?: Partial<
      NonNullable<Parameters<typeof agentToolHandlers>[0]["discoverSources"]>
    >;
    readonly plugins?: Parameters<typeof agentToolHandlers>[0]["plugins"];
    readonly tabHandlers?: import("./handlers/tabs.js").TabToolHandlers;
    readonly browserProfiles?: Awaited<
      ReturnType<
        import("./handlers/administration.js").AdministrationToolHandlers["browser_profile_list"]
      >
    >["profiles"];
    readonly administration?: import("./handlers/administration.js").AdministrationToolHandlers;
    readonly browserUpgrades?: Server;
    readonly browser?: import("./handlers/browser.js").BrowserToolHandlers;
    readonly agentPerson?: import("./handlers/agent-person.js").AgentPersonTools;
    /** The Home's command tools (opensteer_commands, _command and _state). */
    readonly commands?: import("./handlers/commands.js").CommandTools;
    readonly screens?: import("./handlers/screens.js").ScreenTools;
    readonly onToolError?: (error: unknown, tool: string) => void;
    /** The person's Macs and phones as the computer-use service reports them. */
    readonly computers?: {
      readonly machines?: readonly ComputerFixture[];
      readonly phones?: readonly ComputerFixture[];
      /** What every Mac here says is installed. */
      readonly installed?: readonly DesktopAppIdentity[];
    };
  } = {},
) {
  const unavailable = new Proxy(
    {},
    {
      get: () => async () => {
        throw new Error("Unexpected tool");
      },
    },
  );
  const { store } = fixture;
  const realtime = new RealtimeHub();
  const stopMutationHooks = fixture.observePersonalCommits((head, scopes) =>
    realtime.wake(head, scopes),
  );
  if (options.notify) options.notify.current = () => realtime.wake("0", new Set(["deployment"]));
  const observations = {
    observe: realtime.observe.bind(realtime),
    observeScopes: (...args: Parameters<RealtimeHub["observeScopes"]>) => {
      options.subscribed?.();
      const detach = realtime.observeScopes(...args);
      return () => {
        options.unsubscribed?.();
        return detach();
      };
    },
  };
  const commands = new CommandService({
    store,
    admission: new KeyedAdmissionQueue({
      maxInFlight: 8,
      maxQueuedBytes: 1024 * 1024,
      maxQueuedCommands: 100,
    }),
    onExecutionQueued: () => {},
  });
  const settings = await store.database
    .selectFrom("personalSettings")
    .selectAll()
    .executeTakeFirstOrThrow();
  const environment = await store.database
    .selectFrom("executionEnvironments")
    .select("id")
    .where("runnerId", "=", settings.agentHomeComputerId)
    .executeTakeFirstOrThrow();
  const takesWork = (environmentId: string) =>
    (options.connected?.(environmentId) ?? true) || options.wakes?.(environmentId) === true;
  const threads = new ThreadService({
    store,
    commands,
    runners: {
      canRunHarness: () => true,
      takesWork,
      harnessAccessModes: () => undefined,
      identityForEnvironment: () => undefined,
      attachmentInputFailure: () => null,
    },
    placeContext: unavailable as never,
    browser: unavailable as never,
  });
  const product = new ProductToolHandlers({
    execution: personalTestExecution(store, {
      userId: settings.ownerId,
      environmentId: environment.id,
      agentHome: { computerId: settings.agentHomeComputerId, path: settings.agentHomePath },
    }),
    deploymentId: (
      await store.database.selectFrom("deployments").select("id").executeTakeFirstOrThrow()
    ).id,
    store,
    threads,
    realtime: { ...observations, sendToUsers: realtime.sendToUsers.bind(realtime) },
    commands,
    browser: {
      readablePlaces: async (_owner: unknown, references: readonly unknown[]) => [...references],
    },
    isEnvironmentConnected: options.connected ?? (() => true),
    takesWork,
    canRunHarness: () => true,
    assertAccessMode: () => {},
    ...(options.tabs ? { tabs: options.tabs } : {}),
  } as unknown as ConstructorParameters<typeof ProductToolHandlers>[0]);
  let service!: OpensteerMcpService;
  const server = createServer((request, response) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of request)
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      const text = Buffer.concat(chunks).toString();
      const token = request.headers.authorization?.slice(7) ?? "";
      if (token.startsWith(connectionCredentialPrefix)) {
        const caller = await service.options.callers.authenticate(token).catch(() => null);
        if (caller?.kind !== "connection") {
          response
            .writeHead(401, {
              "content-type": "application/json",
              "www-authenticate": `Bearer resource_metadata="${url.origin}${mcpResourceMetadataPath}"`,
            })
            .end(
              JSON.stringify({
                jsonrpc: "2.0",
                id: null,
                error: {
                  code: -32_000,
                  message: "Agent tools authorization is invalid or expired",
                },
              }),
            );
          return;
        }
        Object.assign(request, {
          auth: { token, extra: { caller, connectionOrigin: url.origin } },
        });
      }
      await service.handle(request, response, text ? JSON.parse(text) : undefined, token);
    })().catch((error: unknown) =>
      response.destroy(error instanceof Error ? error : new Error("MCP test failed")),
    );
  });
  const browser = options.browserUpgrades;
  if (browser)
    server.on("upgrade", (request, socket, head) => {
      upgrades.add(socket);
      socket.once("close", () => upgrades.delete(socket));
      browser.emit("upgrade", request, socket, head);
    });
  servers.push(server);
  server.once("close", stopMutationHooks);
  await withTimeout(
    new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    }),
    2000,
    { timeoutError: () => new Error("MCP test server did not listen") },
  );
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("MCP test did not listen");
  const url = new URL(`http://127.0.0.1:${address.port}${mcpResourcePath}`);
  const platform = {
    requesterGrant: async ({ ownerUserId, connectionId }: DeviceRequester) =>
      (
        await store.admitExecution({
          ownerUserId,
          subject: connectionId
            ? { kind: "connection", agentConnectionId: connectionId as AgentConnectionId }
            : { kind: "person" },
        })
      ).agentConnection?.grant ?? null,
    computerToolEnabled: () => false,
    computerUseVersion: async () => undefined,
    localDeviceAccessBlocked: async () => undefined,
    deviceLink: () => undefined,
    // The rule of each app and screen is the database's; only the devices' own words are given.
    appResolver: new DeviceAppResolver({
      database: store.database,
      definitions: deviceDefinitions,
      computerApps: {} as never,
      onConnectionsChanged: () => undefined,
      computerUse: computersOf(options.computers),
    }),
  } as unknown as Parameters<typeof gatherComputerAccess>[0];
  const devices = new DeviceToolHandlers({
    devices: {
      ...platform,
      computerAccess: gatherComputerAccess.bind(undefined, platform),
    } as unknown as ConstructorParameters<typeof DeviceToolHandlers>[0]["devices"],
    access: {} as never,
  });
  const connections = new ConnectionAuthenticator(new AgentConnectionStore(store.database), {
    company: store.company,
  });
  service = lastService = new OpensteerMcpService({
    ...(options.linkOrigin ? { linkOrigin: options.linkOrigin } : {}),
    ...(options.onToolError ? { onToolError: options.onToolError } : {}),
    realtime,
    callers: new AgentCallerResolver({
      store,
      runs: {
        authenticate: async (token) => {
          if (token === "test-run" && options.runScope) return options.runScope;
          const scope = options.runScopes?.[token];
          if (scope) return scope;
          throw new Error("Not a Run");
        },
      },
      connections: { authenticate: (token) => connections.authenticate(token, "local") },
    }),
    handlers: agentToolHandlers({
      discoverSources: {
        tabs: { project: async () => ({ tabs: [], layout: { revision: 0, items: [] } }) },
        ...options.discoverSources,
      },
      ...(options.plugins ? { plugins: options.plugins } : {}),
      tabs: options.tabHandlers ?? ({} as never),
      ...(options.screens ? { screens: options.screens } : {}),
      ...(options.browser ? { browser: options.browser } : {}),
      ...(options.agentPerson ? { agentPerson: options.agentPerson } : {}),
      ...(options.commands ? { commands: options.commands } : {}),
      administration:
        options.administration ??
        (new Proxy(
          {},
          {
            get: (_target, name) => {
              if (name === "computer_list")
                return async () => ({ computers: [], nextCursor: null });
              // As the real listing does, a connection sees only the profiles its grant holds.
              if (name === "browser_profile_list")
                return async ({ caller }: { readonly caller: AgentCaller }) => ({
                  profiles: (options.browserProfiles ?? []).filter(
                    (profile) =>
                      caller.kind !== "connection" ||
                      agentGrantAccess(caller.grant, {
                        kind: "browser-profile",
                        profileId: profile.id,
                      }),
                  ),
                  sites: [],
                });
              throw new Error("Unexpected administration tool");
            },
          },
        ) as never),
      product,
      devices,
      triggers: new TriggerToolHandlers(
        new TriggerService({
          publicUrl: url,
          store: new TriggerStore(store.database),
          threads: store,
        } as unknown as ConstructorParameters<typeof TriggerService>[0]),
        store,
      ),
    }),
    store,
  });
  return url;
}

type ActiveRun = Awaited<
  ReturnType<Awaited<ReturnType<typeof createStoreFixture>>["startRunFixture"]>
>;
export function fixtureRunScope(f: ActiveRun): import("../agents/run-tool-tokens.js").RunToolScope {
  const now = Math.floor(Date.now() / 1000);
  return {
    aud: "opensteer-run-tools",
    iss: "opensteer-host",
    exp: now + 60,
    iat: now,
    jti: randomUUID(),
    bindingGeneration: f.bindingGeneration,
    environmentId: f.environmentId,
    requestedBy: f.userId,
    runId: f.runId,
    runnerBootId: f.runnerBootId,
    runnerId: f.runnerId,
    threadId: f.threadId,
  };
}

export async function runClient(url: URL, token = "test-run") {
  const client = new Client({ name: "fixture-run", version: "1" });
  clients.push(client);
  await client.connect(
    new StreamableHTTPClientTransport(url, {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    }) as unknown as Transport,
    { timeout: 5000 },
  );
  return client;
}

export async function connection(
  store: OpensteerStore,
  url: URL,
  input: {
    readonly userId: Parameters<AgentConnectionStore["create"]>[0]["userId"];
    readonly accessMode: ThreadAccessMode;
    readonly newBrowser?: Parameters<AgentConnectionStore["create"]>[0]["newBrowser"];
    /** What this agent was given: a test says it, as a person does. */
    readonly grant: AgentGrant;
  },
) {
  const connections = new AgentConnectionStore(store.database);
  const record = await connections.create({
    ...input,
    label: "Test agent",
    clientName: "Test agent",
    resource: url.href,
    expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1_000),
  });
  const token = `${connectionCredentialPrefix}${randomBytes(32).toString("base64url")}`;
  expect(await connections.connect(record.id, { accessHash: credentialHash(token) })).toBe(true);
  const client = new Client({ name: "connected-agent", version: "1" });
  clients.push(client);
  await client.connect(
    new StreamableHTTPClientTransport(url, {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    }) as unknown as Transport,
    { timeout: 5000 },
  );
  return {
    client,
    token,
    id: record.id,
    revoke: () => connections.revoke(input.userId, record.id),
  };
}

export function errorText(result: Awaited<ReturnType<Client["callTool"]>>): string {
  expect(result.isError).toBe(true);
  const [first] = result.content as { type: string; text: string }[];
  return z
    .object({
      error: z.object({ code: z.string(), message: z.string(), next: z.string().nullable() }),
    })
    .parse(result.structuredContent ?? JSON.parse(first!.text)).error.message;
}

export async function createTask(
  agent: Awaited<ReturnType<typeof connection>>,
  _fixture: Awaited<ReturnType<Awaited<ReturnType<typeof createStoreFixture>>["startRunFixture"]>>,
  key: string,
) {
  const result = await agent.client.callTool({
    name: "opensteer_task_create",
    arguments: {
      title: `Lineage ${key}`,
      message: "Work on it",
      operationKey: key,
    },
  });
  expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
  return ThreadIdSchema.parse((result.structuredContent as { taskId: string }).taskId);
}
export async function queuedRun(
  storeFixture: Awaited<ReturnType<typeof createStoreFixture>>,
  threadId: import("@opensteer/core").ThreadId,
) {
  return storeFixture.database
    .selectFrom("runs")
    .select(["id", "status", "connectionId", "accessMode"])
    .where("threadId", "=", threadId)
    .orderBy("createdAt", "desc")
    .executeTakeFirstOrThrow();
}

/** The runtime's own command path: the connection routes' handler and its effects. */
export function commands(
  storeFixture: Awaited<ReturnType<typeof createStoreFixture>>,
  userId: UserId,
  options: {
    readonly afterStop?: Parameters<typeof connectionCommandEffects>[0]["afterStop"];
    readonly stopper?: Parameters<typeof connectionCommandEffects>[0]["stopper"];
  } = {},
) {
  const store = new AgentConnectionStore(storeFixture.database);
  const failures: unknown[] = [];
  const effects = connectionCommandEffects({
    store: storeFixture.store,
    closeLineage: (connectionId, revision) => lastService!.closeLineage(connectionId, revision),
    ...(options.stopper ? { stopper: options.stopper } : {}),
    onFailure: (error) => failures.push(error),
    ...(options.afterStop ? { afterStop: options.afterStop } : {}),
  });
  const context = {
    session: { id: createId("authSession"), user: { id: userId, disabledAt: null } },
  } as unknown as HostApiServerContext;
  const run = (command: ConnectionCommand) =>
    handleConnectionCommand({ store } as unknown as ConnectionOAuth, command, context, effects);
  return {
    failures,
    effects,
    revoke: (connectionId: AgentConnectionId) =>
      run({ type: "connection.revoke", connectionId, idempotencyKey: randomUUID() }),
    update: (
      connectionId: AgentConnectionId,
      change: Partial<Extract<ConnectionCommand, { type: "connection.update" }>>,
    ) =>
      run({
        type: "connection.update",
        connectionId,
        expectedRevision: 1,
        idempotencyKey: randomUUID(),
        ...change,
      }),
    remove: (connectionId: AgentConnectionId) =>
      run({ type: "connection.remove", connectionId, idempotencyKey: randomUUID() }),
    acknowledge: (connectionId: AgentConnectionId) =>
      run({
        type: "connection.uncertain.acknowledge",
        connectionId,
        idempotencyKey: randomUUID(),
      }),
    list: () => store.list(userId, { includeRevoked: true }),
  };
}
export async function ownerTask(
  storeFixture: Awaited<ReturnType<typeof createStoreFixture>>,
  f: Awaited<ReturnType<Awaited<ReturnType<typeof createStoreFixture>>["startRunFixture"]>>,
  key: string,
) {
  return (
    await storeFixture.store.createThread({
      createdBy: f.userId,
      environmentId: f.environmentId,
      harnessInstanceId: f.harnessInstance.id,
      modelSelection: testModelSelection,
      idempotencyKey: `owner-task:${key}`,
      title: `Owner ${key}`,
    })
  ).thread.id;
}
export const send = (agent: Awaited<ReturnType<typeof connection>>, taskId: string, key: string) =>
  agent.client.callTool({
    name: "opensteer_task_send",
    arguments: { taskId, message: "More work", delivery: "queue", operationKey: key },
  });

/** The SDK echoes the requested name for an unregistered tool. Everything else must match. */
export async function expectUnknownTool(
  client: Pick<Client, "listTools" | "callTool">,
  name: string,
  args: Record<string, unknown> = {},
) {
  expect((await client.listTools()).tools.map((tool) => tool.name)).not.toContain(name);
  const unknown = "opensteer_unknown_fixture_tool";
  const result = await client.callTool({ name, arguments: args });
  expect(result.isError).toBe(true);
  const absent = await client.callTool({ name: unknown, arguments: args });
  expect(JSON.stringify(result).replaceAll(name, unknown)).toBe(JSON.stringify(absent));
}
