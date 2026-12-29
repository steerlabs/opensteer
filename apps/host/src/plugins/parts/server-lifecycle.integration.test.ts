import { pluginAccessView } from "../../access/plugin-access-view.js";
import { PluginCatalogue, agentInventory } from "../plugin-catalogue.js";
import {
  accessSubject,
  decideInstallation,
  setAccessRule,
  setPluginRule,
} from "@opensteer/database";
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Server as McpServer } from "@modelcontextprotocol/sdk/server/index.js";
import { JSONRPCMessageSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import {
  allTools,
  coversTool,
  createId,
  OpensteerError,
  readOnlyTools,
  type ToolScope,
} from "@opensteer/core";
import { AesGcmSecretVault, StaticEncryptionKeyProvider } from "@opensteer/access/host";
import {
  admitCommand,
  AgentConnectionStore,
  connectionGrantsAsHeld,
  coveredPluginServers,
  createDatabase,
  migrateToLatest,
  OpensteerStore,
  PluginAgentStore,
  PluginServerStore,
  PluginStore,
  rebindPersonalAgentHome,
  pluginListLimit,
  withPersonalTransaction,
} from "@opensteer/database";
import { commitPersonalMutation } from "@opensteer/database/personal-mutation";
import { ofNoCompany, putCompanyInForce } from "@opensteer/database/test-support/company";
import { cloneTestDatabase } from "@opensteer/database/test-support/database";
import { createIntegrationId } from "@opensteer/integration-core/ids";
import {
  HostIntegrationsMcpOpenSchema,
  TaskRuntimeFenceSchema,
  RunnerAuxiliaryStreamIdSchema,
  RunnerBootIdSchema,
  RunnerConnectionIdSchema,
  pluginServersPhoneReason,
  pluginServersUpdateReason,
  withDeviceCapability,
  type MachineAccessPolicy,
  type PluginCommand,
} from "@opensteer/protocol";
import { sql } from "kysely";
import { expect, it, vi, type TestContext } from "vitest";
import { pluginPartsTestMigrationProvider } from "@opensteer/database/test-support/migrations";
import { seedPersonalFixture } from "@opensteer/database/test-support/personal";
import { createPersonalRunFixturePort } from "@opensteer/database/test-support/personal-run";
import { OperationOutcomeUnknown } from "../../agent-work/agent-work-service.js";
import { isConfirmedCommandFailure } from "../../commands/command-effect.js";
import { ComputerWakes, type ComputerWakesOptions } from "../../identity/computer-wakes.js";
import { SignedTokenService } from "../../identity/host-keys.js";
import { HostProviders } from "../host-providers.js";
import { localToolVersion } from "../provider-names.js";
import { localToolGone } from "../target-blocked.js";
import { PluginAuthority } from "../plugin-authority.js";
import { PluginExecutions } from "../plugin-executions.js";
import { PluginService } from "../plugin-service.js";
import { PluginServiceError } from "../engine-protocol.js";
import { PluginTunnel } from "../plugin-tunnel.js";
import type { ComputerAppHub } from "../../computer-apps/computer-app-hub.js";
import { createPluginChangeNotices } from "../../runtime/plugin-change-notices.js";
import { ServerMcp } from "./server-mcp.js";
import { PluginPublisher, type PluginPublisherOptions } from "../plugin-publisher.js";
import { ServerPart, type ServerCommandContext, type StagedServer } from "./server-part.js";
import { hostError } from "./sandbox-part.js";
import { ServerSources } from "./server-source.js";

async function fixture(test: TestContext) {
  const clone = await cloneTestDatabase("host");
  const database = ofNoCompany(createDatabase({ connectionString: clone.url }));
  test.onTestFinished(async () => {
    try {
      await database.destroy();
    } finally {
      await clone.drop();
    }
  });
  await migrateToLatest(database, pluginPartsTestMigrationProvider());
  const home = await seedPersonalFixture(database, "/tmp/server-lifecycle-fixture");
  const { deviceId } = await database
    .selectFrom("deviceDrivers")
    .select("deviceId")
    .where("runnerId", "=", home.runnerId)
    .where("role", "=", "self")
    .executeTakeFirstOrThrow();
  const store = new PluginServerStore(database);
  const plugins = new PluginStore(database);
  const forgetRunner = new AbortController();
  const connection: {
    bootId: ReturnType<typeof RunnerBootIdSchema.parse>;
    connectionId: ReturnType<typeof RunnerConnectionIdSchema.parse>;
    signal: AbortSignal;
    withoutApps?: true;
    withoutPluginServers?: string;
  } = {
    bootId: RunnerBootIdSchema.parse(`rbt_${randomUUID()}`),
    connectionId: RunnerConnectionIdSchema.parse(`rcn_${randomUUID()}`),
    signal: forgetRunner.signal,
  };
  const wireFence = TaskRuntimeFenceSchema.parse({
    runnerId: home.runnerId,
    bootId: connection.bootId,
    connectionId: connection.connectionId,
    connectionGeneration: 1,
    connectionLeaseId: `rls_${randomUUID()}`,
    environmentId: home.environmentId,
    bindingGeneration: 1,
  });
  const dispatches: { type: string; generation: number }[] = [];
  let loseStop = false;
  let failStarts = false;
  let failSyncs = 0;
  const syncedApps: string[][] = [];
  let failRemoval = false;
  let dataOnline = false;
  const removals: string[] = [];
  const dataStreamId = RunnerAuxiliaryStreamIdSchema.parse(`rax_${randomUUID()}`);
  const tunnel = new PluginTunnel({
    // A copy, as the registry gives one: a reconnect is a new connection.
    appConnection: () => (connection.signal.aborted ? undefined : { ...connection }),
    syncApps: async (_runnerId, _connectionId, request) => {
      syncedApps.push(request.apps.map(({ spec }) => spec.appId));
      if (failSyncs > 0) {
        failSyncs -= 1;
        throw new Error("The computer did not answer in time");
      }
      return {
        type: "runner.apps.sync.result",
        requestId: request.requestId,
        ok: true,
        fence: wireFence,
      };
    },
    requestApp: async (_runnerId, _connectionId, request) => {
      if (request.type !== "host.app.start" && request.type !== "host.app.stop")
        throw new Error(`Unexpected frame ${request.type}`);
      const start = request.type === "host.app.start";
      const appId = start ? request.spec.appId : request.appId;
      const generation = start ? request.spec.generation : request.generation;
      if (start) {
        if (!request.spec.snapshotDigest && request.spec.folder.computerId !== _runnerId)
          throw new Error("Agent home belongs to the Home computer");
        const placement = await store.forComputer(home.userId, appId, _runnerId);
        const resourceId = placement?.installationId ?? appId;
        const attempt = (await store.attempts({ pluginId: resourceId, generation }))[0];
        expect(attempt).toMatchObject({
          resourceId,
          generation,
          runnerBootId: connection.bootId,
          runnerConnectionId: connection.connectionId,
        });
      }
      dispatches.push({ type: request.type, generation });
      const fails = start && (failStarts || request.spec.command === "fail");
      return {
        type: "runner.app.result",
        requestId: request.requestId,
        appId,
        generation,
        ok: start ? !fails : !loseStop && !(request.removeData && failRemoval),
        ...(start ? { port: request.spec.port } : {}),
        ...(!start && loseStop ? { reason: "termination_unknown" as const } : {}),
        ...(!start && request.removeData && failRemoval
          ? {
              reason: "data_removal_failed" as const,
              error: "Could not remove Runner data.",
            }
          : {}),
        fence: wireFence,
      };
    },
  });
  const keys = generateKeyPairSync("ed25519");
  const sources = new ServerSources({
    snapshotDirectory: "/tmp/server-lifecycle-unused",
    runner: { tokens: new SignedTokenService(keys, home) },
    canFetchSnapshot: async () => false,
  });
  /** A server part as a Home's start makes it: nothing in memory, only what the database holds. */
  const boot = (restorePending = false) => {
    const booted = new ServerPart({
      restorePending: () => restorePending,
      store,
      sources,
      tunnels: tunnel,
      computer: {
        withRunnerAdmission: async (_id, work) => work(),
        withDeviceAdmission: async (_id, work) => work(),
        requireAgentAccess: async () => {},
        openMcpSession: async () => {
          throw new Error("This fixture has no MCP stream");
        },
        stopMcpServer: async () => {
          throw new Error("This fixture has no MCP stream");
        },
        mcpServerFence: () =>
          dataOnline
            ? {
                runnerId: home.runnerId,
                runnerBootId: connection.bootId,
                runnerConnectionId: dataStreamId,
              }
            : undefined,
        removePluginData: async (_runnerId, dataKey) => {
          if (dataOnline) removals.push(dataKey);
        },
      },
      vault: new AesGcmSecretVault(
        new StaticEncryptionKeyProvider(new Map([[1, randomBytes(32)]]), 1),
      ),
      notices: { pluginChanged: () => {}, dataChanged: () => {} },
      agentHome: async () => home.agentHome,
      files: async () => ({ list: vi.fn(), download: vi.fn() }),
      runnerForDevice: async (id) =>
        (
          await database
            .selectFrom("deviceDrivers")
            .select("runnerId")
            .where("deviceId", "=", id)
            .where("role", "=", "self")
            .executeTakeFirstOrThrow()
        ).runnerId,
      deviceId: async (id) =>
        (
          await database
            .selectFrom("deviceDrivers")
            .select("deviceId")
            .where("runnerId", "=", id)
            .where("role", "=", "self")
            .executeTakeFirstOrThrow()
        ).deviceId,
    });
    test.onTestFinished(() => booted.close());
    return booted;
  };
  const part = boot();
  expect(await part.reconcile(home.runnerId)).toBe(true);
  const callerKey = "fixture";
  const draft = await plugins.reserve({
    ownerId: home.userId,
    callerKey,
    publishKey: "first",
    name: "Server fixture",
  });
  if (draft.kind !== "reserved") throw new Error("Expected the first version to reserve a draft");
  const { pluginId } = draft;

  const publish = (
    start: string,
    key: string,
  ): Extract<PluginCommand, { type: "plugins.publish" }> => ({
    type: "plugins.publish",
    idempotencyKey: key,
    ...(key === "first" ? {} : { pluginId }),
    name: "Server fixture",
    parts: {
      server: {
        kind: "start",
        source: home.agentHome.path,
        sourceOnTarget: true,
        page: true,
        targetDeviceId: deviceId,
        start,
      },
    },
  });

  async function stage(
    start: string,
    key: string,
    version: number,
    subject?: ServerCommandContext["subject"],
  ) {
    const command = publish(start, key);
    return part.stage({
      command,
      owner: home.userId,
      pluginId,
      version,
      server: command.parts.server!,
      ...(subject ? { subject } : {}),
    });
  }
  async function first(subject?: ServerCommandContext["subject"], tools?: StagedServer["tools"]) {
    const staged = await stage("start", "first", 1, subject);
    await withPersonalTransaction(database, (tx) =>
      plugins.commitVersion(tx, {
        ownerId: home.userId,
        pluginId,
        nextVersion: 1,
        callerKey,
        publishKey: "first",
        name: "Server fixture",
        pageSource: "server",
        server: staged.descriptor,
        stagedServer: tools ? { ...staged, tools } : staged,
      }),
    );
    return staged;
  }
  return {
    database,
    databaseUrl: clone.url,
    connection,
    sources,
    home,
    deviceId,
    store,
    part,
    boot,
    dispatches,
    stage,
    first,
    forgetRunner,
    plugins,
    removals,
    reconnectData: () => {
      dataOnline = true;
    },
    /** Kept for 0.1.808: the computer reconnects, on a Runner that runs plugin servers or not. */
    reconnectRunner: (withoutPluginServers?: string) => {
      connection.connectionId = RunnerConnectionIdSchema.parse(`rcn_${randomUUID()}`);
      if (withoutPluginServers) connection.withoutPluginServers = withoutPluginServers;
      else delete connection.withoutPluginServers;
    },
    failRemoval: () => {
      failRemoval = true;
    },
    loseStop: () => {
      loseStop = true;
    },
    failStarts: (fails = true) => {
      failStarts = fails;
    },
    failNextSync: () => {
      failSyncs = 1;
    },
    syncedApps,
  };
}

/** Nothing here installs from the catalog. */
const noCatalog: Pick<PluginPublisherOptions, "catalog" | "computers"> = {
  catalog: { release: () => Promise.reject(new Error("There is no catalog here")) },
  computers: async () => [],
};
/**
 * The real publisher over a server part. `install` stands for the engine's build and commit, and
 * `removed` for the cloud's answer that a plugin's copy is gone.
 */
function publisherOver(
  f: Awaited<ReturnType<typeof fixture>>,
  server: ServerPart,
  stands: {
    readonly install?: PluginPublisherOptions["sandbox"]["install"];
    readonly activate?: PluginPublisherOptions["sandbox"]["activate"];
    readonly removed?: PluginPublisherOptions["hosting"]["removed"];
    readonly errors?: unknown[];
    readonly changed?: unknown[];
    readonly prepare?: PluginPublisherOptions["pages"]["prepare"];
  } = {},
) {
  return new PluginPublisher({
    database: f.database,
    plugins: f.plugins,
    pages: {
      prepare:
        stands.prepare ??
        (async () => {
          throw new Error("This publish has no static pages");
        }),
      collectGarbage: async () => {},
    },
    sandbox: {
      source: async () => ({ files: [], page: false }),
      install:
        stands.install ??
        (async () => {
          throw new Error("This fixture has no engine");
        }),
      activate: stands.activate ?? (async () => {}),
      remove: async () => {},
    },
    server,
    hosting: { endVisits: () => {}, removed: stands.removed ?? (async () => {}) },
    ...noCatalog,
    agentHome: async () => f.home.agentHome,
    deviceRunner: async () => f.home.runnerId,
    revoked: () => {},
    changed: (_owner, change) => void stands.changed?.push(change),
    onError: (error) => {
      if (!stands.errors) throw error;
      stands.errors.push(error);
    },
  });
}

/** A plugin whose versions hold these servers, placed stopped on the Home's computer at the last. */
async function versioned(f: Awaited<ReturnType<typeof fixture>>, servers: readonly object[]) {
  const pluginId = `app_${randomUUID()}`;
  await f.database.transaction().execute(async (tx) => {
    await sql`insert into plugins
      (id, owner_id, name, source, latest_version, active_version, created_at, updated_at)
      values (${pluginId}, ${f.home.userId}, 'Versioned', '{"origin":"files"}',
        ${servers.length}, ${servers.length}, now(), now())`.execute(tx);
    for (const [index, server] of servers.entries())
      await sql`insert into plugin_versions (plugin_id, version, server, created_at)
        values (${pluginId}, ${index + 1}, ${JSON.stringify(server)}::jsonb, now())`.execute(tx);
    await sql`insert into plugin_servers (installation_id, plugin_id, computer_id, version, generation, desired_state)
      values (${pluginId}, ${pluginId}, ${f.home.runnerId}, ${servers.length}, ${servers.length}, 'stopped')`.execute(
      tx,
    );
  });
  return pluginId;
}
const launchWithData = {
  kind: "launch",
  dataKey: "launch-data",
  launch: { type: "stdio", command: "node", args: [], env: {} },
};
const attached = {
  kind: "attach",
  launch: { type: "streamable-http", url: "http://127.0.0.1:1234", headers: {} },
};
const removal = (pluginId: string, idempotencyKey: string) =>
  ({ type: "plugins.remove", pluginId, idempotencyKey }) as const;
const queuedData = (f: Awaited<ReturnType<typeof fixture>>) =>
  f.database.selectFrom("runnerPluginDataRemovals").select(["runnerId", "pluginId"]).execute();
const pluginRows = (f: Awaited<ReturnType<typeof fixture>>, pluginId: string) =>
  f.database.selectFrom("plugins").select("deleting").where("id", "=", pluginId).execute();

it("queues the data of every launch version a removed plugin had, whatever its last version runs", async (test) => {
  const f = await fixture(test);
  const pluginId = await versioned(f, [launchWithData, attached]);
  await publisherOver(f, f.part).remove(
    { owner: f.home.userId },
    removal(pluginId, "remove-attached"),
  );
  expect(await pluginRows(f, pluginId)).toEqual([]);
  expect(await queuedData(f)).toEqual([{ runnerId: f.home.runnerId, pluginId: "launch-data" }]);
});

it("stops a removed plugin's server on its computer while its cloud copy cannot be removed", async (test) => {
  const f = await fixture(test);
  const server = await f.first();
  const cloud = new Error("The cloud did not answer");
  const publisher = publisherOver(f, f.part, {
    removed: async () => {
      throw cloud;
    },
  });
  await expect(
    publisher.remove({ owner: f.home.userId }, removal(server.pluginId, "remove-offline-cloud")),
  ).rejects.toBe(cloud);
  // The process is stopped and its data removed on the computer: neither waits for the cloud.
  expect(f.dispatches).toEqual([
    { type: "host.app.start", generation: 1 },
    { type: "host.app.stop", generation: 1 },
  ]);
  expect(await f.store.get(f.home.userId, server.pluginId)).toMatchObject({
    desiredState: "stopped",
  });
  // The plugin stays hidden until the cloud confirms.
  expect(await pluginRows(f, server.pluginId)).toEqual([{ deleting: true }]);

  // The next sweep tries again, says why it could not finish, and leaves the row for the one after.
  const errors: unknown[] = [];
  const sweeping = publisherOver(f, f.part, {
    removed: async () => {
      throw cloud;
    },
    errors,
  });
  await sweeping.collectGarbage(f.home.userId);
  expect(errors).toEqual([cloud]);
  expect(await pluginRows(f, server.pluginId)).toEqual([{ deleting: true }]);
});

it("finishes at the next start a removal the Home died in: the server stops, its data is queued, and the row goes", async (test) => {
  const f = await fixture(test);
  const owner = f.home.userId;
  // The Home died after hiding each plugin: one whose server runs, one whose launch left data.
  const running = await f.first();
  const launched = await versioned(f, [launchWithData]);
  await f.plugins.markDeleting(owner, running.pluginId);
  await f.plugins.markDeleting(owner, launched);

  const server = f.boot();
  await server.recover();
  expect(await server.reconcile(f.home.runnerId)).toBe(true);
  await publisherOver(f, server).collectGarbage(owner);

  expect(f.dispatches.filter(({ type }) => type === "host.app.stop")).toEqual([
    { type: "host.app.stop", generation: 1 },
  ]);
  expect(await queuedData(f)).toEqual([{ runnerId: f.home.runnerId, pluginId: "launch-data" }]);
  expect(await pluginRows(f, running.pluginId)).toEqual([]);
  expect(await pluginRows(f, launched)).toEqual([]);
});

it("leaves the active version's server running when the engine refuses to restore an earlier version", async (test) => {
  const f = await fixture(test);
  const owner = f.home.userId;
  // The engine's build and commit, as its deploy transaction makes them.
  const install: PluginPublisherOptions["sandbox"]["install"] = async ({ commit }) => {
    await commitPersonalMutation(f.database, (tx) =>
      f.plugins.commitVersion(tx, {
        ...commit,
        namespace: "rolled-back",
        sandbox: {
          deploymentId: randomUUID(),
          buildId: "build",
          sourceCommit: "commit",
          sourceRef: "source.json",
          hasPage: false,
        },
        pageSource: commit.pageSource ?? null,
      }),
    );
    return { status: "installed" };
  };
  // The refusal the engine gives a version whose migrations the plugin's data has moved past.
  const refusal = new OpensteerError({
    code: "conflict",
    reason: "plugin-version-incompatible",
    message: "That older version isn't compatible with this plugin's data.",
  });
  const publisher = publisherOver(f, f.part, {
    install,
    activate: async () => {
      throw refusal;
    },
  });
  const version = (start: string, pluginId?: string) =>
    publisher.publish(
      { owner },
      {
        type: "plugins.publish",
        idempotencyKey: `rolled-back-${start}`,
        name: "Rolled back",
        ...(pluginId ? { pluginId } : {}),
        pageSource: "server",
        parts: {
          sandbox: { path: "sandbox" },
          server: {
            kind: "start",
            source: f.home.agentHome.path,
            sourceOnTarget: true,
            page: true,
            targetDeviceId: f.deviceId,
            start,
          },
        },
      },
    );
  const { pluginId } = await version("one");
  await version("two", pluginId);
  const running = await f.store.get(owner, pluginId);
  expect(running).toMatchObject({ version: 2, desiredState: "running" });
  const started = () => f.dispatches.filter(({ type }) => type === "host.app.start").length;
  const before = started();

  await expect(
    publisher.activate(
      { owner },
      { type: "plugins.version.activate", pluginId, version: 1, idempotencyKey: "roll-back" },
    ),
  ).rejects.toBe(refusal);

  // Version 2 is still the active one, and its server runs again as it did.
  expect(await f.plugins.get(owner, pluginId)).toMatchObject({ version: { version: 2 } });
  expect(await f.store.get(owner, pluginId)).toMatchObject({
    version: 2,
    desiredState: "running",
  });
  expect(started()).toBe(before + 1);
  expect(f.dispatches.at(-1)?.type).toBe("host.app.start");
});

it("answers a publish that is live when the server it replaced can't be confirmed stopped", async (test) => {
  const f = await fixture(test);
  const owner = f.home.userId;
  await f.first();
  const errors: unknown[] = [];
  const changed: unknown[] = [];
  const prepare = async () => ({ sha256: "a".repeat(64), sizeBytes: 10 });
  const publisher = publisherOver(f, f.part, { errors, changed, prepare });
  const pluginId = (await f.store.list())[0]!.pluginId;
  f.loseStop();
  const command = {
    type: "plugins.publish",
    idempotencyKey: "pages-only",
    name: "Server fixture",
    pluginId,
    parts: { pages: { path: "pages" } },
  } as const;
  await expect(publisher.publish({ owner }, command)).resolves.toEqual({ pluginId, version: 2 });
  expect(changed).toEqual([{ pluginIds: [pluginId], viewPluginIds: [pluginId] }]);
  expect(errors).toEqual([expect.any(OperationOutcomeUnknown)]);
});

/**
 * A publish of a sandbox and a server whose engine reply is lost, as a cancelled or killed engine
 * loses it. `engine` is the engine's own commit of that publish, run when the test says so.
 */
async function replyLost(f: Awaited<ReturnType<typeof fixture>>, onLost?: () => void) {
  const owner = f.home.userId;
  let lose = false;
  let engine: (() => Promise<unknown>) | undefined;
  const install: PluginPublisherOptions["sandbox"]["install"] = async ({ commit }) => {
    const commits = () =>
      commitPersonalMutation(f.database, (tx) =>
        f.plugins.commitVersion(tx, {
          ...commit,
          namespace: "reply-lost",
          sandbox: {
            deploymentId: randomUUID(),
            buildId: "build",
            sourceCommit: "commit",
            sourceRef: "source.json",
            hasPage: false,
          },
          pageSource: commit.pageSource ?? null,
        }),
      );
    if (lose) {
      engine = commits;
      onLost?.();
      return hostError(
        new PluginServiceError(
          "cancelled",
          "Plugin operation cancelled; earlier calls may have taken effect",
        ),
      );
    }
    await commits();
    return { status: "installed" };
  };
  const publisher = publisherOver(f, f.part, { install });
  const version = (start: string, pluginId?: string) =>
    publisher.publish(
      { owner },
      {
        type: "plugins.publish",
        idempotencyKey: `reply-lost-${start}`,
        name: "Reply lost",
        ...(pluginId ? { pluginId } : {}),
        pageSource: "server",
        parts: {
          sandbox: { path: "sandbox" },
          server: {
            kind: "start",
            source: f.home.agentHome.path,
            sourceOnTarget: true,
            page: true,
            targetDeviceId: f.deviceId,
            start,
          },
        },
      },
    );
  const { pluginId } = await version("one");
  expect(await f.store.get(owner, pluginId)).toMatchObject({ version: 1, desiredState: "running" });
  lose = true;
  return {
    pluginId,
    second: () => version("two", pluginId),
    /** The engine's commit, once: it lands whenever its transaction does, reply or no reply. */
    commits: async () => {
      const commit = engine;
      engine = undefined;
      return commit?.();
    },
    stops: (generation: number) =>
      f.dispatches.filter((sent) => sent.type === "host.app.stop" && sent.generation === generation)
        .length,
  };
}

it.for([
  ["after the publisher looked for its receipt", "published"],
  ["after the halt read the placement", "placement"],
] as const)(
  "keeps the server of a publish whose reply was lost running when its commit lands %s",
  async ([, lands], test) => {
    const f = await fixture(test);
    const owner = f.home.userId;
    const lost = await replyLost(f);
    if (lands === "published") {
      const published = f.plugins.published.bind(f.plugins);
      vi.spyOn(f.plugins, "published").mockImplementation(async (input) => {
        const receipt = await published(input);
        await lost.commits();
        return receipt;
      });
    } else {
      const get = f.store.get.bind(f.store);
      vi.spyOn(f.store, "get").mockImplementation(async (...input) => {
        const row = await get(...input);
        await lost.commits();
        return row;
      });
    }

    const outcome = await lost.second().catch((error: unknown) => error);

    const placed = await f.store.get(owner, lost.pluginId);
    expect(await f.plugins.get(owner, lost.pluginId)).toMatchObject({ version: { version: 2 } });
    // The generation that became the active one was never told to stop.
    expect(placed).toMatchObject({ version: 2, desiredState: "running", staged: null });
    expect(lost.stops(placed!.generation)).toBe(0);
    // The version committed: the publish says so, and never that it is known to have failed.
    expect(outcome).toEqual({ pluginId: lost.pluginId, version: 2 });
  },
);

it("refuses the late commit of a publish whose reply was lost once its staged server was halted", async (test) => {
  const f = await fixture(test);
  const owner = f.home.userId;
  const lost = await replyLost(f);
  const error = await lost.second().then(
    () => undefined,
    (error: unknown) => error,
  );
  // The staged generation is closed to its commit and confirmed stopped: a known failure.
  expect(isConfirmedCommandFailure(error)).toBe(true);
  await expect(lost.commits()).rejects.toMatchObject({ code: "conflict" });
  expect(await f.plugins.get(owner, lost.pluginId)).toMatchObject({ version: { version: 1 } });
  expect(await f.store.get(owner, lost.pluginId)).toMatchObject({
    version: 1,
    desiredState: "running",
    staged: null,
  });
});

it("reads unknown when the staged server of a publish whose reply was lost cannot be confirmed stopped, and still refuses its late commit", async (test) => {
  const f = await fixture(test);
  const owner = f.home.userId;
  // The computer stops answering Stop once the server is staged and the engine has the sandbox.
  const lost = await replyLost(f, f.loseStop);
  const error = await lost.second().then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(error).toBeInstanceOf(OperationOutcomeUnknown);
  expect(isConfirmedCommandFailure(error)).toBe(false);
  // The stage is closed to its commit all the same: version 1 stays the active one.
  expect(await f.store.get(owner, lost.pluginId)).toMatchObject({
    version: 1,
    staged: { version: 2, fenced: true },
  });
  await expect(lost.commits()).rejects.toMatchObject({ code: "conflict" });
  expect(await f.plugins.get(owner, lost.pluginId)).toMatchObject({ version: { version: 1 } });
});

it("halts its failed staging generation and resumes the active version at a new generation", async (test) => {
  const f = await fixture(test);
  const original = await f.first();
  await expect(f.stage("fail", "next", 2)).rejects.toMatchObject({ reason: "app_start_failed" });
  const current = await f.store.get(f.home.userId, original.pluginId);
  expect(current).toMatchObject({ version: 1, staged: null, desiredState: "running" });
  expect(f.dispatches).toEqual([
    { type: "host.app.start", generation: original.generation },
    { type: "host.app.stop", generation: original.generation },
    { type: "host.app.start", generation: original.generation + 1 },
    { type: "host.app.stop", generation: original.generation + 1 },
    { type: "host.app.start", generation: original.generation + 2 },
  ]);
  expect(f.part.observed(original.pluginId, current!.generation)).toBe("running");
});

it("does not retry an unconfirmed stop of the active server during staging", async (test) => {
  const f = await fixture(test);
  const original = await f.first();
  f.loseStop();
  await expect(f.stage("replacement", "next", 2)).rejects.toBeInstanceOf(OperationOutcomeUnknown);
  expect(await f.store.get(f.home.userId, original.pluginId)).toMatchObject({
    version: 1,
    staged: null,
  });
  expect(f.dispatches).toEqual([
    { type: "host.app.start", generation: original.generation },
    { type: "host.app.stop", generation: original.generation },
  ]);
});

it("withdraws intent but throws when the Runner cannot confirm Stop", async (test) => {
  const f = await fixture(test);
  const server = await f.first();
  f.loseStop();
  await expect(
    f.part.stop({
      owner: f.home.userId,
      pluginId: server.pluginId,
      command: { type: "plugins.server.stop", pluginId: server.pluginId, idempotencyKey: "stop" },
    }),
  ).rejects.toBeInstanceOf(OperationOutcomeUnknown);
  expect(await f.store.get(f.home.userId, server.pluginId)).toMatchObject({
    desiredState: "stopped",
  });
  expect(await f.store.attempts({ pluginId: server.pluginId })).toMatchObject([
    { terminalEvidenceAt: null },
  ]);
});

it("keeps a Start the computer refused running in intent, so it reads failed and reconcile leaves it", async (test) => {
  const f = await fixture(test);
  const server = await f.first();
  f.failStarts();
  await expect(
    f.part.start({
      owner: f.home.userId,
      pluginId: server.pluginId,
      command: {
        type: "plugins.server.start",
        pluginId: server.pluginId,
        idempotencyKey: "start-refused",
      },
    }),
  ).rejects.toSatisfy(isConfirmedCommandFailure);
  // The catalogue reads a running intent with an error as failed; a stopped intent reads stopped.
  expect(await f.store.get(f.home.userId, server.pluginId)).toMatchObject({
    desiredState: "running",
    lastError: expect.any(String),
    launchPending: false,
  });
  const starts = () => f.dispatches.filter(({ type }) => type === "host.app.start").length;
  const before = starts();
  await f.part.reconcile(f.home.runnerId);
  expect(starts()).toBe(before);
});

it("tries a server that failed once more each time its computer comes back", async (test) => {
  const f = await fixture(test);
  const server = await f.first();
  const starts = () => f.dispatches.filter(({ type }) => type === "host.app.start").length;
  const before = starts();
  // The computer restarted with a full disk, so the server it ran could not start.
  f.failStarts();
  f.reconnectRunner();
  for (let pass = 0; pass < 3; pass += 1) await f.part.reconcile(f.home.runnerId);
  expect(starts()).toBe(before + 1);
  expect(await f.store.get(f.home.userId, server.pluginId)).toMatchObject({
    desiredState: "running",
    lastError: expect.any(String),
  });
  f.failStarts(false);
  f.reconnectRunner();
  await f.part.reconcile(f.home.runnerId);
  expect(starts()).toBe(before + 2);
  expect(await f.store.get(f.home.userId, server.pluginId)).toMatchObject({
    desiredState: "running",
    lastError: null,
  });
});

it("starts a server on the connection it has, though the first word to the computer was lost", async (test) => {
  const f = await fixture(test);
  await f.first();
  const starts = () => f.dispatches.filter(({ type }) => type === "host.app.start").length;
  const before = starts();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  test.onTestFinished(() => void vi.useRealTimers());
  f.failNextSync();
  f.reconnectRunner();
  await f.part.connected(f.home.runnerId);
  expect(starts()).toBe(before);
  vi.advanceTimersByTime(5_000);
  await vi.waitFor(() => expect(starts()).toBe(before + 1));

  // A computer that can run none, as a phone, is not asked at all.
  const asked = f.syncedApps.length;
  f.reconnectRunner();
  f.connection.withoutApps = true;
  await f.part.connected(f.home.runnerId);
  await vi.advanceTimersByTimeAsync(600_000);
  expect(f.syncedApps.length).toBe(asked);
});

it("records why reconcile cannot run a server on a 0.1.808 Runner, writing and sending nothing, and runs it once the computer updates (kept for 0.1.808)", async (test) => {
  const f = await fixture(test);
  const server = await f.first();
  // Every attempt ever written, settled or not.
  const attempts = async () =>
    (
      await f.database
        .selectFrom("pluginServerAttempts")
        .select("id")
        .where("resourceId", "=", server.pluginId)
        .execute()
    ).length;
  const frames = () => f.dispatches.length;
  const before = { attempts: await attempts(), frames: frames() };
  // The computer comes back on a 0.1.808 Runner: what it ran is settled, and nothing starts.
  f.reconnectRunner(pluginServersUpdateReason);
  await f.part.reconcile(f.home.runnerId);
  expect(await f.store.get(f.home.userId, server.pluginId)).toMatchObject({
    desiredState: "running",
    lastError: pluginServersUpdateReason,
    launchPending: false,
  });
  expect({ attempts: await attempts(), frames: frames() }).toEqual(before);
  // A second pass waits as quietly.
  await f.part.reconcile(f.home.runnerId);
  expect({ attempts: await attempts(), frames: frames() }).toEqual(before);

  f.reconnectRunner();
  await f.part.reconcile(f.home.runnerId);
  expect(await f.store.get(f.home.userId, server.pluginId)).toMatchObject({
    desiredState: "running",
    lastError: null,
  });
  expect(f.dispatches.slice(before.frames).map(({ type }) => type)).toEqual(["host.app.start"]);
});

it("does not repeat stale MCP stop attempts on reconcile while a Runner lacks plugin-servers-v1, and confirms when capable again (kept for 0.1.808)", async (test) => {
  const f = await fixture(test);
  const publishKey = `mcp-reconcile-${randomUUID()}`;
  const draft = await f.plugins.reserve({
    ownerId: f.home.userId,
    callerKey: "mcp-reconcile",
    publishKey,
    name: "MCP reconcile fixture",
  });
  if (draft.kind !== "reserved") throw new Error("Expected reserved draft");
  const { pluginId } = draft;
  const descriptor = {
    kind: "attach" as const,
    launch: { type: "streamable-http" as const, url: "http://127.0.0.1:4123/mcp", headers: {} },
  };
  const oldStreamId = RunnerAuxiliaryStreamIdSchema.parse(`rax_${randomUUID()}`);
  const oldBootId = RunnerBootIdSchema.parse(`rbt_${randomUUID()}`);
  const downgradedStreamId = RunnerAuxiliaryStreamIdSchema.parse(`rax_${randomUUID()}`);
  const capableStreamId = RunnerAuxiliaryStreamIdSchema.parse(`rax_${randomUUID()}`);
  const attemptId = randomUUID();

  await commitPersonalMutation(f.database, async (tx) => {
    const staged = await new PluginServerStore(tx).stage({
      ownerId: f.home.userId,
      pluginId,
      computerId: f.home.runnerId,
      descriptor,
      version: 1,
      expectedGeneration: null,
      handoff: async (innerTx, row) => {
        await new PluginServerStore(innerTx).recordHandoff(
          innerTx,
          {
            backend: "mcp",
            resourceId: pluginId,
            transportResourceId: null,
            generation: row.generation,
            runnerId: f.home.runnerId,
            runnerBootId: oldBootId,
            runnerConnectionId: oldStreamId,
          },
          undefined,
          attemptId,
        );
      },
    });
    await f.plugins.commitVersion(tx, {
      ownerId: f.home.userId,
      pluginId,
      nextVersion: 1,
      name: "MCP reconcile fixture",
      callerKey: "mcp-reconcile",
      publishKey,
      pageSource: null,
      pages: null,
      sandbox: null,
      server: descriptor,
      stagedServer: {
        computerId: f.home.runnerId,
        generation: staged.generation,
        tools: [],
      },
    });
  });

  let stream: {
    runnerId: typeof f.home.runnerId;
    runnerBootId: ReturnType<typeof RunnerBootIdSchema.parse>;
    runnerConnectionId: ReturnType<typeof RunnerAuxiliaryStreamIdSchema.parse>;
    withoutPluginServers?: string;
  } = {
    runnerId: f.home.runnerId,
    runnerBootId: RunnerBootIdSchema.parse(`rbt_${randomUUID()}`),
    runnerConnectionId: downgradedStreamId,
    withoutPluginServers: pluginServersUpdateReason,
  };
  const stopCalls: string[] = [];
  const server = new ServerPart({
    store: f.store,
    sources: new ServerSources({
      snapshotDirectory: "/tmp/server-lifecycle-unused",
      runner: { tokens: new SignedTokenService(generateKeyPairSync("ed25519"), f.home) },
      canFetchSnapshot: async () => false,
    }),
    tunnels: new PluginTunnel({
      appConnection: () => undefined,
      syncApps: async () => {
        throw new Error("Unused");
      },
      requestApp: async () => {
        throw new Error("Unused");
      },
    }),
    computer: {
      withRunnerAdmission: async (_id, work) => work(),
      withDeviceAdmission: async (_id, work) => work(),
      requireAgentAccess: async () => {},
      openMcpSession: async () => {
        throw new Error("Should not open during this test");
      },
      stopMcpServer: async (_runnerId, _serverId, fence) => {
        stopCalls.push(fence?.runnerConnectionId ?? "");
        if (stream.withoutPluginServers)
          throw new OpensteerError({
            code: "conflict",
            reason: "outcome_unknown",
            message: "The computer did not confirm the plugin server stopped.",
          });
      },
      mcpServerFence: () => stream,
      removePluginData: async () => {},
    },
    vault: new AesGcmSecretVault(
      new StaticEncryptionKeyProvider(new Map([[1, randomBytes(32)]]), 1),
    ),
    notices: { pluginChanged: () => {}, dataChanged: () => {} },
    agentHome: async () => f.home.agentHome,
    files: async () => {
      throw new Error("Unused");
    },
    runnerForDevice: async () => f.home.runnerId,
    deviceId: async () => createId("device"),
  });
  test.onTestFinished(() => server.close());

  // Pass 1 on downgraded stream: settles once, records lastError, leaves attempt unconfirmed.
  await server.reconcile(f.home.runnerId);
  expect(stopCalls).toEqual([downgradedStreamId]);
  expect(await f.store.get(f.home.userId, pluginId)).toMatchObject({
    lastError: pluginServersUpdateReason,
  });
  expect(await f.store.attempts({ pluginId })).toHaveLength(1);

  // Pass 2 on the same downgraded stream: does NOT repeat stopAttempt.
  await server.reconcile(f.home.runnerId);
  expect(stopCalls).toEqual([downgradedStreamId]);
  expect(await f.store.attempts({ pluginId })).toHaveLength(1);

  // Capable Runner reconnects: reconcile stops and confirms the stale attempt, and clears lastError.
  await server.onRunnerDisconnected(f.home.runnerId, downgradedStreamId);
  stream = {
    runnerId: f.home.runnerId,
    runnerBootId: RunnerBootIdSchema.parse(`rbt_${randomUUID()}`),
    runnerConnectionId: capableStreamId,
  };
  // Keep desiredState stopped so reconcile only confirms the stale attempt without opening a new session.
  await f.database
    .updateTable("pluginServers")
    .set({ desiredState: "stopped" })
    .where("pluginId", "=", pluginId)
    .execute();
  await server.reconcile(f.home.runnerId);
  expect(stopCalls).toEqual([downgradedStreamId, capableStreamId]);
  expect(await f.store.attempts({ pluginId })).toEqual([]);
  expect(await f.store.get(f.home.userId, pluginId)).toMatchObject({ lastError: null });
});

async function otherComputer(f: Awaited<ReturnType<typeof fixture>>, deviceId: typeof f.deviceId) {
  const otherRunnerId = createId("runner");
  const otherDeviceId = createId("device");
  const existingRunner = await f.database
    .selectFrom("runners")
    .selectAll()
    .where("id", "=", f.home.runnerId)
    .executeTakeFirstOrThrow();
  const existingDevice = await f.database
    .selectFrom("devices")
    .selectAll()
    .where("id", "=", deviceId)
    .executeTakeFirstOrThrow();
  await f.database
    .insertInto("runners")
    .values({
      ...existingRunner,
      id: otherRunnerId,
      name: "Other Mac",
      kind: "local",
      ownerKind: "user",
      ownerUserId: f.home.userId,
      enrollmentTokenHash: `sha256:${otherRunnerId}`,
      publicKeyFingerprint: `sha256:key-${otherRunnerId}`,
      capabilities: sql`'[]'::jsonb`,
      allowedModules: sql`'["integrations"]'::jsonb`,
      moduleDescriptors: sql`'{}'::jsonb`,
    })
    .execute();
  await f.database
    .insertInto("devices")
    .values({
      ...existingDevice,
      id: otherDeviceId,
      kind: "computer",
      name: "Other Mac",
      ownerKind: "user",
      ownerUserId: f.home.userId,
      accessPolicy: sql`${JSON.stringify(existingDevice.accessPolicy)}::jsonb`,
    })
    .execute();
  await f.database
    .insertInto("deviceDrivers")
    .values({
      deviceId: otherDeviceId,
      runnerId: otherRunnerId,
      role: "self",
      generation: 1,
    })
    .execute();

  return { otherRunnerId, otherDeviceId };
}

async function retiredStart(test: TestContext, spec: object) {
  const f = await fixture(test);
  const { otherRunnerId, otherDeviceId } = await otherComputer(f, f.deviceId);
  const owner = f.home.userId;
  const pluginId = await versioned(f, [
    { kind: "start", spec: { folder: f.home.agentHome, command: "start", ...spec } },
  ]);
  f.reconnectData();
  await f.part.uninstall({
    owner,
    pluginId,
    deviceId: f.deviceId,
    command: {
      type: "plugins.server.uninstall",
      pluginId,
      deviceId: f.deviceId,
      idempotencyKey: "remove",
    },
  });
  await f.part.reconcile(otherRunnerId);
  const install = () =>
    f.part.install({
      owner,
      pluginId,
      deviceId: otherDeviceId,
      command: {
        type: "plugins.server.install",
        pluginId,
        deviceId: otherDeviceId,
        idempotencyKey: "install",
      },
    });
  return { f, owner, pluginId, otherRunnerId, install };
}

it("records a crash against the new installation after uninstall and reinstall elsewhere", async (test) => {
  const { f, owner, pluginId, otherRunnerId, install } = await retiredStart(test, {
    snapshotDigest: "a".repeat(64),
  });
  await install();
  const row = (await f.store.forComputer(owner, pluginId, otherRunnerId))!;
  expect(row.installationId).not.toBe(pluginId);
  await f.part.onAppState(otherRunnerId, f.connection.connectionId, {
    appId: pluginId,
    generation: row.generation,
    state: "failed",
    error: "crashed",
  });
  expect(await f.store.get(owner, row.installationId)).toMatchObject({ lastError: "crashed" });
  expect(f.part.observed(row.installationId, row.generation)).toBe("failed");
  expect(await f.store.get(owner, pluginId)).toMatchObject({ lastError: null, retired: true });
});

it("takes a server's source from the new Agent home only when asked to install it there", async (test) => {
  const f = await fixture(test);
  const owner = f.home.userId;
  const publisher = publisherOver(f, f.part, {});
  const { pluginId } = await publisher.publish(
    { owner },
    {
      type: "plugins.publish",
      idempotencyKey: "live",
      name: "Live server",
      pageSource: "server",
      parts: {
        server: {
          kind: "start",
          source: f.home.agentHome.path + "/apps/notes",
          page: true,
          targetDeviceId: f.deviceId,
          start: "start",
        },
      },
    },
  );
  const original = await f.store.get(owner, pluginId);
  expect(original?.descriptor).toMatchObject({ kind: "start", spec: { folder: "apps/notes" } });
  const { otherRunnerId, otherDeviceId } = await otherComputer(f, f.deviceId);
  const current = { computerId: otherRunnerId, path: "/workspace" };
  await f.database.updateTable("personalSettings").set({ agentHomeRebind: true }).execute();
  await commitPersonalMutation(f.database, (tx) => rebindPersonalAgentHome(tx, current));
  f.home.agentHome = current;
  expect((await f.store.get(owner, pluginId))?.computerId).toBe(f.home.runnerId);
  await expect(
    f.part.start({
      owner,
      pluginId,
      command: {
        type: "plugins.server.start",
        pluginId,
        idempotencyKey: "restart",
      },
    }),
  ).rejects.toThrow("Install this server on the new main computer");
  const snapshot = vi.spyOn(f.sources, "snapshot").mockResolvedValue("a".repeat(64));
  await f.part.reconcile(otherRunnerId);
  await f.part.install({
    owner,
    pluginId,
    deviceId: otherDeviceId,
    command: {
      type: "plugins.server.install",
      pluginId,
      deviceId: otherDeviceId,
      idempotencyKey: "install",
    },
  });
  expect(snapshot).toHaveBeenCalledWith(
    expect.objectContaining({
      agentHome: current,
      folder: { ...current, path: "/workspace/apps/notes" },
    }),
  );
  expect((await f.store.get(owner, pluginId))?.computerId).toBe(otherRunnerId);
});

it("checks Agent home files before asking to move a live server or reserving its version", async (test) => {
  const f = await fixture(test);
  const owner = f.home.userId;
  const pluginId = await versioned(f, [
    { kind: "start", spec: { folder: "apps/notes", command: "start" } },
  ]);
  const { otherRunnerId, otherDeviceId: deviceId } = await otherComputer(f, f.deviceId);
  f.home.agentHome = { computerId: otherRunnerId, path: "/workspace" };
  await f.database.updateTable("personalSettings").set({ agentHomeRebind: true }).execute();
  await commitPersonalMutation(f.database, (tx) => rebindPersonalAgentHome(tx, f.home.agentHome));
  const command = {
    type: "plugins.server.install",
    pluginId,
    deviceId,
    idempotencyKey: "move",
  } as const;
  const connectionId = createId("agentConnection");
  await new AgentConnectionStore(f.database).createToken({
    userId: owner,
    label: "Server installer",
    connectionId,
    tokenHash: randomBytes(32).toString("hex"),
    accessMode: "approval-required",
    grant: { scope: "everything" },
  });
  const admission = () =>
    admitCommand(f.database, {
      ownerUserId: owner,
      subject: { kind: "connection", agentConnectionId: connectionId },
      command,
    });
  expect((await admission()).answer).toBe("ask");
  const { accessPolicy } = await f.database
    .selectFrom("devices")
    .select("accessPolicy")
    .where("id", "=", deviceId)
    .executeTakeFirstOrThrow();
  const closed = withDeviceCapability(accessPolicy as MachineAccessPolicy, "files", false);
  await f.database
    .updateTable("devices")
    .where("id", "=", deviceId)
    .set({ accessPolicy: sql`${JSON.stringify(closed)}::jsonb` })
    .execute();
  expect((await admission()).answer).toBe("not_found");
  await f.database
    .updateTable("agentConnections")
    .set({ accessMode: "full-access" })
    .where("id", "=", connectionId)
    .execute();
  expect((await admission()).answer).toBe("not_found");
  // A direct installation also has to check the source before reserving.
  const reserve = vi.spyOn(PluginStore.prototype, "reserve");
  try {
    await expect(f.part.install({ owner, pluginId, deviceId, command })).rejects.toMatchObject({
      code: "not_found",
    });
    expect(reserve).not.toHaveBeenCalled();
  } finally {
    reserve.mockRestore();
  }
});

it("carries a legacy Agent home source but leaves a computer's own program and unrelated paths alone", async (test) => {
  const f = await fixture(test);
  const { otherRunnerId } = await otherComputer(f, f.deviceId);
  const root = f.home.agentHome;
  const folder = { ...root, path: root.path + "/apps/notes" };
  const start = { kind: "start", spec: { folder, command: "start" } };
  const local = { ...start, spec: { ...start.spec, sourceOnTarget: true } };
  const outside = {
    ...start,
    spec: { ...start.spec, folder: { ...root, path: root.path + "-other/app" } },
  };
  const pluginId = await versioned(f, [start, local, outside]);
  const current = { computerId: otherRunnerId, path: "/workspace" };
  await f.database.updateTable("personalSettings").set({ agentHomeRebind: true }).execute();
  await commitPersonalMutation(f.database, (tx) => rebindPersonalAgentHome(tx, current));
  const versions = await f.database
    .selectFrom("pluginVersions")
    .select("server")
    .where("pluginId", "=", pluginId)
    .orderBy("version")
    .execute();
  expect(versions.map((v) => v.server)).toEqual([
    { ...start, spec: { ...start.spec, folder: "apps/notes" } },
    local,
    outside,
  ]);
});

it("drops a legacy live server from the former computer on sync but keeps its own program", async (test) => {
  const f = await fixture(test);
  const { otherRunnerId } = await otherComputer(f, f.deviceId);
  const folder = { ...f.home.agentHome, path: f.home.agentHome.path + "/apps/notes" };
  const spec = { folder, command: "start" };
  const live = await versioned(f, [{ kind: "start", spec }]);
  const local = await versioned(f, [{ kind: "start", spec: { ...spec, sourceOnTarget: true } }]);
  await sql`update plugin_servers set port = 51000 where plugin_id = ${live}`.execute(f.database);
  await sql`update plugin_servers set port = 51001 where plugin_id = ${local}`.execute(f.database);
  // A Home already moved before it learned to save relative paths.
  f.home.agentHome = { computerId: otherRunnerId, path: "/workspace" };
  f.reconnectRunner();
  expect(await f.part.reconcile(f.home.runnerId)).toBe(true);
  expect(f.syncedApps.at(-1)).toEqual([local]);
});

it("reinstalls a relative source in place when this is still the main computer", async (test) => {
  const { f, owner, pluginId } = await retiredStart(test, { folder: "apps/notes" });
  const snapshot = vi.spyOn(f.sources, "snapshot");
  await f.part.install({
    owner,
    pluginId,
    deviceId: f.deviceId,
    command: {
      type: "plugins.server.install",
      pluginId,
      deviceId: f.deviceId,
      idempotencyKey: "here",
    },
  });
  expect(snapshot).not.toHaveBeenCalled();
  expect(await f.store.get(owner, pluginId)).toMatchObject({
    descriptor: { spec: { folder: "apps/notes" } },
    desiredState: "running",
  });
});

it("snapshots Agent home for a start server reinstalled on another computer", async (test) => {
  const { f, owner, pluginId, install, otherRunnerId } = await retiredStart(test, {});
  const digest = "b".repeat(64);
  const snapshot = vi.spyOn(f.sources, "snapshot").mockResolvedValue(digest);
  await install();
  expect(snapshot).toHaveBeenCalledWith(
    expect.objectContaining({ agentHome: f.home.agentHome, folder: f.home.agentHome }),
  );
  expect(await f.store.forComputer(owner, pluginId, otherRunnerId)).toMatchObject({
    descriptor: { spec: { snapshotDigest: digest } },
    desiredState: "running",
  });
});

it("refuses to reinstall source on target on a different computer", async (test) => {
  const { install } = await retiredStart(test, { sourceOnTarget: true });
  await expect(install()).rejects.toThrow("This server uses a program on its original computer");
});

/** No iPhone is in these fixtures. */
const noFeatures = {
  deviceLink: () => undefined,
  features: async () => [],
  callFeature: async () => {
    throw new Error("This is a server tool");
  },
};

async function twoInstallations(test: TestContext) {
  const f = await fixture(test);
  const { otherRunnerId, otherDeviceId } = await otherComputer(f, f.deviceId);
  // Both computers at Full access, so only a choice about the plugin changes what holds.
  const rules = { preset: "allow", kept: { browser: true, runTasks: true, forwarding: false } };
  await sql`update devices set access_policy = access_policy || ${JSON.stringify({ rules })}::jsonb`.execute(
    f.database,
  );
  const owner = f.home.userId;
  const pluginId = await versioned(f, [attached]);
  const online = new Set([otherRunnerId, f.home.runnerId]);
  const bootId = RunnerBootIdSchema.parse(`rbt_${randomUUID()}`);
  const stream = RunnerAuxiliaryStreamIdSchema.parse(`rax_${randomUUID()}`);
  const opened: string[] = [];
  const server = new ServerPart({
    store: f.store,
    sources: {} as ServerSources,
    tunnels: new PluginTunnel({
      appConnection: () => undefined,
      syncApps: async () => {
        throw new Error("No HTTP");
      },
      requestApp: async () => {
        throw new Error("No HTTP");
      },
    }),
    computer: {
      withRunnerAdmission: async (_id, work) => work(),
      withDeviceAdmission: async (_id, work) => work(),
      requireAgentAccess: async () => {},
      mcpServerFence: (runnerId) =>
        online.has(runnerId)
          ? { runnerId, runnerBootId: bootId, runnerConnectionId: stream }
          : undefined,
      openMcpSession: async (input) => {
        const upstream = new McpServer(
          { name: "computer", version: "1" },
          { capabilities: { tools: {} } },
        );
        upstream.setRequestHandler(ListToolsRequestSchema, async () => ({
          tools: [
            { name: "identify", description: input.runnerId, inputSchema: { type: "object" } },
          ],
        }));
        const [toServer, toClient] = InMemoryTransport.createLinkedPair();
        await upstream.connect(toServer);
        await input.beforeHandoff?.();
        opened.push(input.runnerId);
        toClient.onmessage = input.onmessage;
        await toClient.start();
        return {
          send: (message) => toClient.send(JSONRPCMessageSchema.parse(message)),
          close: async () => {
            await toClient.close();
            await upstream.close();
          },
        };
      },
      stopMcpServer: async () => {},
      removePluginData: async () => {},
    },
    vault: new AesGcmSecretVault(
      new StaticEncryptionKeyProvider(new Map([[1, randomBytes(32)]]), 1),
    ),
    notices: { pluginChanged: () => {}, dataChanged: () => {} },
    agentHome: async () => f.home.agentHome,
    files: async () => {
      throw new Error("No files");
    },
    runnerForDevice: async (id) => (id === otherDeviceId ? otherRunnerId : f.home.runnerId),
    deviceId: async (id) => (id === otherRunnerId ? otherDeviceId : f.deviceId),
  });
  test.onTestFinished(() => server.close());
  const deviceId = otherDeviceId;
  const install = {
    owner,
    pluginId,
    deviceId,
    command: {
      type: "plugins.server.install" as const,
      pluginId,
      deviceId,
      idempotencyKey: "install",
    },
  };
  await expect(server.install(install)).resolves.toEqual({ version: 1 });
  await expect(server.install(install)).resolves.toEqual({ version: 1 });
  expect(opened).toEqual([otherRunnerId]);
  const id = await server.selectInstallation(owner, pluginId, otherDeviceId);
  expect(id).not.toBe(pluginId);
  await expect(server.selectInstallation(owner, pluginId)).rejects.toMatchObject({
    code: "bad_request",
    message: expect.stringContaining(otherDeviceId),
  });
  const view = () =>
    pluginAccessView(f.database, owner, null).then((rows) =>
      rows.find((row) => row.pluginId === pluginId)!,
    );
  expect((await view()).sources.map((s) => s.source)).toEqual([
    { kind: "device", deviceId: f.deviceId },
    { kind: "device", deviceId },
  ]);
  const change = {
    kind: "plugin" as const,
    pluginId,
    source: { kind: "device" as const, deviceId },
    rule: "ask" as const,
    tools: { kind: "readOnly" as const },
  };
  await setAccessRule(
    f.database,
    { type: "access.set", change, idempotencyKey: "ask" },
    {
      ownerUserId: owner,
      identity: {
        type: "access.set",
        idempotencyKey: "ask",
        requestedBy: owner,
        authoritySource: { kind: "person" },
        request: { change },
      },
    },
  );
  expect((await view()).sources).toMatchObject([
    { decision: "allow", own: null },
    { decision: "ask", own: "ask", tools: { kind: "readOnly" } },
  ]);
  expect((await accessSubject(f.database, owner, change))?.rule).toMatchObject({
    decision: "ask",
    tools: { kind: "readOnly" },
  });
  const [one] = await connectionGrantsAsHeld(f.database, owner, [
    { scope: "selected", tasks: false, resources: [{ kind: "device", deviceId }] },
  ]);
  const restricted = await pluginAccessView(f.database, owner, one!);
  expect(restricted.find((p) => p.pluginId === pluginId)?.sources.map((s) => s.source)).toEqual([
    { kind: "device", deviceId },
  ]);
  const catalogue = new PluginCatalogue({
    plugins: f.plugins,
    server,
    hosting: { detail: async () => null } as never,
    settings: new PluginAgentStore(f.database),
    accounts: async () => new Map(),
  });
  const summary = async () => (await catalogue.row(owner, pluginId))!.summary.server!;
  expect((await summary()).installations).toMatchObject([
    { deviceId: f.deviceId, version: 1, state: "stopped" },
    { deviceId, version: 1, state: "running" },
  ]);
  const [entry] = await agentInventory(catalogue, owner, () => true, {});
  expect(entry!.server!.installations?.map((i) => i.providerId)).toEqual([
    `app_server_${pluginId}`,
    `app_server_${id}`,
  ]);
  return {
    f,
    server,
    owner,
    pluginId,
    otherRunnerId,
    otherDeviceId,
    online,
    install,
    id,
    view,
    summary,
    change,
    catalogue,
  };
}

it("reads secret status only for the chosen installation", async (test) => {
  const { f, server, owner, pluginId, id, otherRunnerId, otherDeviceId } =
    await twoInstallations(test);
  const descriptor = {
    ...launchWithData,
    launch: { ...launchWithData.launch, secrets: [{ name: "TOKEN", title: "Token" }] },
  };
  await sql`update plugin_versions set server=${JSON.stringify(descriptor)}::jsonb where plugin_id=${pluginId}`.execute(
    f.database,
  );
  const read = vi.spyOn(f.store, "readSecrets");
  await expect(server.secrets.list(owner, pluginId)).rejects.toMatchObject({
    code: "bad_request",
    message: expect.stringContaining(otherDeviceId),
  });
  expect(read).not.toHaveBeenCalled();
  expect(await server.secrets.list(owner, pluginId, otherDeviceId)).toEqual([
    { name: "TOKEN", title: "Token", stored: false },
  ]);
  expect(read).toHaveBeenCalledWith(owner, id, otherRunnerId, pluginId);
});

it.for(["install", "publish"])(
  "moves a page server onto a retired installation and back via %s",
  async (via, test) => {
    const { f, owner, pluginId, server, install, id, otherRunnerId, catalogue } =
      await twoInstallations(test);
    await server.uninstall({
      ...install,
      command: { ...install.command, type: "plugins.server.uninstall", idempotencyKey: "remove" },
    });
    const retired = await f.store.get(owner, id);
    expect(retired?.retired).toBe(true);
    f.reconnectData();
    await f.part.reconcile(otherRunnerId);
    vi.spyOn(f.sources, "snapshot").mockResolvedValue("b".repeat(64));
    const publisher = publisherOver(f, f.part);
    const publish = (targetDeviceId: typeof f.deviceId, idempotencyKey: string, start = "start") =>
      publisher.publish(
        { owner },
        {
          type: "plugins.publish",
          pluginId,
          name: "Versioned",
          idempotencyKey,
          parts: {
            server: {
              kind: "start",
              source: "page",
              start,
              page: true,
              targetDeviceId,
            },
          },
        },
      );
    await publish(f.deviceId, "page");
    if (via === "install") {
      await f.part.install({ ...install, command: { ...install.command, idempotencyKey: "move" } });
    } else {
      await expect(publish(install.deviceId, "failed", "fail")).rejects.toMatchObject({
        reason: "app_start_failed",
      });
      const original = await f.store.get(owner, pluginId);
      expect(f.part.observed(pluginId, original!.generation)).toBe("running");
      expect(await f.store.get(owner, id)).toMatchObject({ retired: true, staged: null });
      await publish(install.deviceId, "move");
    }
    expect(await f.store.installations(owner, pluginId)).toMatchObject([
      { installationId: id, computerId: otherRunnerId, desiredState: "running" },
    ]);
    const destination = await f.store.get(owner, id);
    expect(destination!.generation).toBeGreaterThan(retired!.generation);
    expect(destination).toMatchObject({ accessRule: null });
    expect(await f.store.get(owner, pluginId)).toMatchObject({
      retired: true,
      desiredState: "stopped",
    });
    expect((await catalogue.row(owner, pluginId))?.providers).toMatchObject([
      { alias: `app_server_${pluginId}` },
    ]);
    await f.part.install({
      ...install,
      deviceId: f.deviceId,
      command: { ...install.command, deviceId: f.deviceId, idempotencyKey: "back" },
    });
    await publisher.activate(
      { owner },
      { type: "plugins.version.activate", pluginId, version: 2, idempotencyKey: "activate" },
    );
    expect(await f.store.installations(owner, pluginId)).toMatchObject([
      {
        installationId: pluginId,
        computerId: f.home.runnerId,
        version: 2,
        desiredState: "running",
      },
    ]);
  },
);

it("moves a sandbox server on install and keeps one installation", async (test) => {
  const { f, owner, server, install, catalogue, summary } = await twoInstallations(test);
  expect((await summary()).multiple).toBe(true);
  const pluginId = await versioned(f, [attached]);
  await sql`update plugin_versions set sandbox='{"deploymentId":"fixture"}'::jsonb where plugin_id=${pluginId}`.execute(
    f.database,
  );
  await expect(
    server.install({ ...install, pluginId, command: { ...install.command, pluginId } }),
  ).resolves.toEqual({ version: 1 });
  expect((await catalogue.row(owner, pluginId))?.summary.server).toMatchObject({
    multiple: false,
    installations: [{ deviceId: install.deviceId }],
  });
  expect((await catalogue.detail(owner, pluginId))?.row.summary.server?.multiple).toBe(false);
});

it.for([
  ["ask", "allow", "ask"],
  ["refuse", "allow", "refuse"],
  ["allow", "allow", "allow"],
  // The computer it comes to asks first for everything not allowed there.
  ["allow", "ask", null],
] as const)(
  "retires the source on a same-version sandbox move, and keeps its %s where the new computer is set to %s",
  async ([saved, preset, kept], test) => {
    const { f, owner, pluginId, server, install, id, otherRunnerId } = await twoInstallations(test);
    const deviceId = f.deviceId;
    await server.uninstall({
      owner,
      pluginId,
      deviceId,
      command: { type: "plugins.server.uninstall", pluginId, deviceId, idempotencyKey: "remove" },
    });
    await sql`update plugin_versions set sandbox='{"deploymentId":"fixture"}'::jsonb where plugin_id=${pluginId}`.execute(
      f.database,
    );
    const source = await f.store.get(owner, id);
    await sql`update plugin_servers set access_rule = ${saved} where installation_id = ${id}`.execute(
      f.database,
    );
    await sql`update devices set access_policy = jsonb_set(access_policy, '{rules,preset}', ${JSON.stringify(preset)}::jsonb) where id = ${deviceId}`.execute(
      f.database,
    );
    await f.store.writeSecrets({
      ownerId: owner,
      pluginId,
      installationId: id,
      computerId: otherRunnerId,
      generation: source!.generation,
      transportId: pluginId,
      update: async () => Buffer.from("sealed"),
    });
    await expect(
      server.install({
        ...install,
        deviceId,
        command: { ...install.command, deviceId, idempotencyKey: "move" },
      }),
    ).resolves.toEqual({ version: 1 });
    expect(await f.store.installations(owner, pluginId)).toMatchObject([
      {
        installationId: pluginId,
        computerId: f.home.runnerId,
        accessRule: kept,
        accessLevel: "read",
        accessTools: null,
      },
    ]);
    expect(await f.store.get(owner, id)).toMatchObject({ retired: true, accessRule: null });
    expect(await f.store.readSecrets(owner, id, otherRunnerId, pluginId)).toBeNull();
  },
);

it("asks before widening a saved installation rule while the plugin is off", async (test) => {
  const { f, owner, pluginId, change, view } = await twoInstallations(test);
  const set = async (key: string, edit: Parameters<typeof setAccessRule>[1]["change"]) => {
    const face = vi.fn(async () => {});
    await setAccessRule(
      f.database,
      { type: "access.set", change: edit, idempotencyKey: key },
      {
        ownerUserId: owner,
        identity: {
          type: "access.set",
          idempotencyKey: key,
          requestedBy: owner,
          authoritySource: { kind: "person" },
          request: { change: edit },
          face,
        },
      },
    );
    return face;
  };
  await set("off", { kind: "plugin", pluginId, source: { kind: "plugin" }, rule: "refuse" });
  expect((await view()).sources.map((s) => s.decision)).toEqual(["refuse", "refuse"]);
  expect(
    await set("tools", { ...change, rule: undefined, tools: { kind: "all" } }),
  ).toHaveBeenCalledWith(expect.anything(), { face: "approve" });
  expect(await set("allow", { ...change, rule: "allow" })).toHaveBeenCalledWith(expect.anything(), {
    face: "approve",
  });
  expect((await view()).sources).toMatchObject([
    { decision: "refuse", own: "refuse" },
    { decision: "allow", own: "allow" },
  ]);
  await set("off-again", { kind: "plugin", pluginId, source: { kind: "plugin" }, rule: "refuse" });
  expect(await set("ask-again", change)).toHaveBeenCalledWith(expect.anything(), {
    face: "approve",
  });
  expect((await view()).sources.map((s) => s.decision)).toEqual(["refuse", "ask"]);
  expect(
    await f.database
      .selectFrom("pluginAgentSettings")
      .select("decision")
      .where("pluginId", "=", pluginId)
      .executeTakeFirst(),
  ).toEqual({ decision: "ask" });

  // The access screen must show both computers at Allow, even with an Ask first preset.
  await set("device-ask", { kind: "device", deviceId: f.deviceId, access: "ask" });
  const every = { kind: "plugin", pluginId, source: { kind: "plugin" } } as const;
  await set("allow-everywhere", { ...every, rule: "allow" });
  expect((await view()).sources.map((s) => s.decision)).toEqual(["allow", "allow"]);
  await set("default", { ...every, rule: null });
  expect((await view()).sources).toMatchObject([{ decision: "ask", own: null }, { own: null }]);
});

it("lifting Off leaves an uninstalled copy forgotten, even when it is reinstalled", async (test) => {
  const { f, server, owner, pluginId, install, id } = await twoInstallations(test);
  await server.uninstall({
    ...install,
    command: { ...install.command, type: "plugins.server.uninstall", idempotencyKey: "remove" },
  });
  const set = (
    source: { kind: "plugin" } | { kind: "device"; deviceId: typeof f.deviceId },
    rule: "allow" | "refuse",
  ) =>
    setPluginRule(
      f.database,
      {
        type: "access.set",
        idempotencyKey: randomUUID(),
        change: { kind: "plugin", pluginId, source, rule },
      },
      { ownerUserId: owner },
    );
  await set({ kind: "plugin" }, "refuse");
  await set({ kind: "device", deviceId: f.deviceId }, "allow");
  expect(await f.store.get(owner, id)).toMatchObject({ retired: true, accessRule: null });
  await server.install({ ...install, command: { ...install.command, idempotencyKey: "again" } });
  expect(await f.store.get(owner, id)).toMatchObject({
    retired: false,
    accessRule: null,
    accessLevel: null,
  });
});

it("allows one account or one computer of a plugin that was off, and nothing else of it", async (test) => {
  const { f, owner, pluginId, id, view, otherDeviceId } = await twoInstallations(test);
  const set = (edit: object) =>
    setPluginRule(
      f.database,
      {
        type: "access.set",
        change: { kind: "plugin", pluginId, ...edit } as never,
        idempotencyKey: randomUUID(),
      },
      { ownerUserId: owner },
    );
  const whole = { kind: "plugin" } as const;
  const account = (accountId: string) => ({ kind: "account", accountId }) as const;
  const computer = { kind: "device", deviceId: f.deviceId } as const;
  const saved = async () => {
    const rules = await f.database
      .selectFrom("pluginAgentSettings")
      .select("accountRules")
      .where("pluginId", "=", pluginId)
      .executeTakeFirstOrThrow();
    return {
      computers: (await view()).sources
        .filter(({ source }) => source.kind === "device")
        .map(({ decision }) => decision),
      accounts: Object.fromEntries(
        rules.accountRules.map(({ accountId, decision }) => [accountId, decision]),
      ),
    };
  };
  const allowAll = async () => {
    await set({ source: whole, rule: "allow" });
    await f.database
      .updateTable("pluginServers")
      .set({ accessRule: "allow" })
      .where("pluginId", "=", pluginId)
      .execute();
    for (const name of ["acc_a", "acc_b"]) await set({ source: account(name), rule: "allow" });
    expect(await saved()).toEqual({
      computers: ["allow", "allow"],
      accounts: { acc_a: "allow", acc_b: "allow" },
    });
    await set({ source: whole, rule: "refuse" });
  };

  await allowAll();
  await set({ source: account("acc_a"), rule: "allow" });
  expect(await saved()).toEqual({
    computers: ["refuse", "refuse"],
    accounts: { acc_a: "allow", acc_b: "refuse" },
  });

  await allowAll();
  await set({ source: computer, rule: "ask" });
  const { computers, accounts } = await saved();
  expect(computers.toSorted()).toEqual(["ask", "refuse"]);
  expect(accounts).toEqual({ acc_a: "refuse", acc_b: "refuse" });

  // A copy with nothing to run now keeps its choice for later, so it stays off as well.
  await allowAll();
  await f.database
    .updateTable("pluginServers")
    .set({ retired: true, suspended: true })
    .where("installationId", "=", id)
    .execute();
  await set({ source: account("acc_a"), rule: "allow" });
  expect(await f.store.get(owner, id)).toMatchObject({ accessRule: "refuse" });
  await f.database
    .updateTable("devices")
    .set({ removedAt: new Date() })
    .where("id", "=", otherDeviceId)
    .execute();
  expect(await f.store.get(owner, id)).toMatchObject({
    retired: true,
    accessRule: null,
    accessLevel: null,
    accessTools: null,
  });
});

/** A plugin on two computers with tools that read and one that writes, and its tool limits. */
async function limitedInstallations(test: TestContext) {
  const { f, owner, pluginId, id, otherDeviceId } = await twoInstallations(test);
  const tools = [
    { name: "read_mail", reads: true },
    { name: "search_mail", reads: true },
    { name: "send_mail", reads: false },
  ].map((tool) => ({ ...tool, id: createIntegrationId("tool") }));
  await sql`insert into plugin_server_tools
    select (jsonb_populate_record(existing, jsonb_build_object('id', added.id, 'name', added.name,
      'title', added.name, 'annotations', jsonb_build_object('readOnlyHint', added.reads)))).*
    from plugin_server_tools existing
      cross join jsonb_to_recordset(${JSON.stringify(tools)}::jsonb) as added(id text, name text, reads boolean)
    where existing.installation_id = ${id} and existing.status = 'active'`.execute(f.database);
  const one = {
    kind: "plugin",
    pluginId,
    source: { kind: "device", deviceId: otherDeviceId },
  } as const;
  const every = { kind: "plugin", pluginId, source: { kind: "plugin" } } as const;
  const choose = async (where: typeof one | typeof every, chosen: ToolScope) => {
    const change = { ...where, tools: chosen };
    const idempotencyKey = randomUUID();
    await setAccessRule(
      f.database,
      { type: "access.set", change, idempotencyKey },
      {
        ownerUserId: owner,
        identity: {
          type: "access.set",
          idempotencyKey,
          requestedBy: owner,
          authoritySource: { kind: "person" },
          request: { change },
        },
      },
    );
  };
  // It starts at Ask first with read-only tools.
  await choose(one, allTools);
  return { f, owner, pluginId, otherDeviceId, one, every, choose };
}
const only = (...names: string[]): ToolScope => ({ kind: "selected", names });

it("replaces local tool choices for Every computer and limits later choices on one computer", async (test) => {
  const { f, owner, one, every, choose } = await limitedInstallations(test);
  const shown = async () => {
    const [view] = await pluginAccessView(f.database, owner, null, undefined, one.pluginId);
    const { tools } = view!.sources.find(
      ({ source }) => source.kind === "device" && source.deviceId === one.source.deviceId,
    )!;
    // What it says of each tool is what a call of it there is told.
    const { installation, parent } = (await accessSubject(f.database, owner, one))!.installed!;
    expect(view!.tools).toHaveLength(4);
    for (const tool of view!.tools!)
      expect([tool.name, coversTool(tools, tool)]).toEqual([
        tool.name,
        decideInstallation(parent, installation, { given: allTools, tool }).answer !== "refuse",
      ]);
    return { limit: view!.limit, tools };
  };
  expect(await shown()).toEqual({ limit: allTools, tools: allTools });
  await choose(every, readOnlyTools);
  expect(await shown()).toEqual({ limit: readOnlyTools, tools: readOnlyTools });
  await choose(one, only("read_mail", "send_mail"));
  expect(await shown()).toEqual({ limit: readOnlyTools, tools: only("read_mail") });
  // One more under the limit is one more it says.
  await choose(one, only("read_mail", "search_mail"));
  expect(await shown()).toEqual({
    limit: readOnlyTools,
    tools: only("read_mail", "search_mail"),
  });
  // Each whole-plugin edit replaces earlier local choices, including when lifting the limit.
  await choose(every, allTools);
  expect(await shown()).toEqual({ limit: allTools, tools: allTools });
  await choose(one, only("read_mail", "send_mail"));
  await choose(every, readOnlyTools);
  expect(await shown()).toEqual({ limit: readOnlyTools, tools: readOnlyTools });
  await choose(every, only("search_mail", "send_mail"));
  expect(await shown()).toEqual({
    limit: only("search_mail", "send_mail"),
    tools: only("search_mail", "send_mail"),
  });
  await choose(one, readOnlyTools);
  expect(await shown()).toEqual({
    limit: only("search_mail", "send_mail"),
    tools: only("search_mail"),
  });
}, 60_000);

it("never names a limited tool to a connected agent that was not given it", async (test) => {
  const { f, owner, pluginId, otherDeviceId, every, choose } = await limitedInstallations(test);
  const seen = async () => {
    const [grant] = await connectionGrantsAsHeld(f.database, owner, [
      {
        scope: "selected",
        tasks: false,
        resources: [
          {
            kind: "plugin",
            target: { kind: "installed", pluginId, deviceId: otherDeviceId },
            access: "read-write",
            tools: ["read_mail"],
          },
        ],
      },
    ]);
    const [view] = await pluginAccessView(f.database, owner, grant!, undefined, pluginId);
    expect(JSON.stringify(view)).not.toMatch(/search_mail|send_mail|identify/u);
    expect(view!.tools?.map(({ name }) => name)).toEqual(["read_mail"]);
    return { limit: view!.limit, tools: view!.sources.map(({ tools }) => tools) };
  };
  await choose(every, only("read_mail", "search_mail"));
  expect(await seen()).toEqual({ limit: only("read_mail"), tools: [only("read_mail")] });
  await choose(every, only("search_mail"));
  expect(await seen()).toEqual({ limit: only(), tools: [only()] });
  await choose(every, readOnlyTools);
  expect(await seen()).toEqual({ limit: readOnlyTools, tools: [readOnlyTools] });
}, 60_000);

it("activates an earlier version while one running installation is offline", async (test) => {
  const { f, owner, server, pluginId, online, otherRunnerId, summary } =
    await twoInstallations(test);
  const publisher = publisherOver(f, server);
  await publisher.publish(
    { owner },
    {
      type: "plugins.publish",
      pluginId,
      idempotencyKey: "update",
      name: "Versioned",
      parts: {
        server: { kind: "attach", url: "http://127.0.0.1:9876", targetDeviceId: f.deviceId },
      },
    },
  );
  await server.reconcile(otherRunnerId);
  expect((await summary()).installations).toMatchObject([
    { version: 2, state: "running" },
    { version: 2, state: "running" },
  ]);
  online.delete(otherRunnerId);
  await publisher.activate(
    { owner },
    { type: "plugins.version.activate", pluginId, version: 1, idempotencyKey: "back" },
  );
  expect((await summary()).installations).toMatchObject([
    { version: 1, state: "running" },
    { version: 2, state: "offline", desiredState: "running" },
  ]);
  online.add(otherRunnerId);
  await server.reconcile(otherRunnerId);
  expect((await summary()).installations).toMatchObject([
    { version: 1, state: "running" },
    { version: 1, state: "running" },
  ]);
});

it("installs one server twice, preserves device rules and updates an offline copy on reconnect", async (test) => {
  const {
    f,
    server,
    owner,
    pluginId,
    otherRunnerId,
    otherDeviceId,
    online,
    install,
    id,
    view,
    summary,
    catalogue,
  } = await twoInstallations(test);
  const deviceId = otherDeviceId;
  online.delete(otherRunnerId);
  const publisher = publisherOver(f, server);
  await publisher.publish(
    { owner },
    {
      type: "plugins.publish",
      pluginId,
      idempotencyKey: "update",
      name: "Versioned",
      parts: {
        server: { kind: "attach", url: "http://127.0.0.1:9876", targetDeviceId: f.deviceId },
      },
    },
  );
  expect((await summary()).installations).toMatchObject([
    { deviceId: f.deviceId, version: 2 },
    { deviceId, version: 1, state: "offline" },
  ]);
  online.add(otherRunnerId);
  await server.reconcile(otherRunnerId);
  expect((await summary()).installations).toMatchObject([
    { deviceId: f.deviceId, version: 2 },
    { deviceId, version: 2, state: "running" },
  ]);
  expect((await view()).sources[1]).toMatchObject({ decision: "ask", own: "ask" });
  online.delete(f.home.runnerId);
  online.delete(otherRunnerId);
  await publisher.publish(
    { owner },
    {
      type: "plugins.publish",
      pluginId,
      idempotencyKey: "offline",
      name: "Versioned",
      parts: {
        server: { kind: "attach", url: "http://127.0.0.1:9888", targetDeviceId: f.deviceId },
      },
    },
  );
  expect((await summary()).installations).toMatchObject([
    { deviceId: f.deviceId, version: 2 },
    { deviceId, version: 2 },
  ]);
  online.add(f.home.runnerId);
  await server.reconcile(f.home.runnerId);
  expect((await summary()).installations).toMatchObject([
    { deviceId: f.deviceId, version: 3, state: "running" },
    { deviceId, version: 2, state: "offline" },
  ]);
  online.add(otherRunnerId);
  await server.reconcile(otherRunnerId);
  await server.uninstall({
    ...install,
    command: { ...install.command, type: "plugins.server.uninstall", idempotencyKey: "remove" },
  });
  expect(await server.selectInstallation(owner, pluginId)).toBe(pluginId);
  expect(await f.store.tools(owner, id)).toEqual([]);
  expect((await summary()).installations).toHaveLength(1);
  await server.install({ ...install, command: { ...install.command, idempotencyKey: "again" } });
  expect(await server.selectInstallation(owner, pluginId, otherDeviceId)).toBe(id);
  const stop = {
    owner,
    pluginId,
    installationId: id,
    command: {
      type: "plugins.server.stop" as const,
      deviceId,
      pluginId,
      idempotencyKey: "stop-second",
    },
  };
  await server.stop(stop);
  expect((await summary()).installations).toMatchObject([
    { deviceId: f.deviceId, state: "running" },
    { deviceId, state: "stopped" },
  ]);
  await server.start({
    ...stop,
    command: { type: "plugins.server.start", deviceId, pluginId, idempotencyKey: "start-second" },
  });
  await server.uninstall({
    owner,
    pluginId,
    deviceId: f.deviceId,
    command: {
      type: "plugins.server.uninstall",
      deviceId: f.deviceId,
      pluginId,
      idempotencyKey: "remove-first",
    },
  });
  expect(await server.selectInstallation(owner, pluginId)).toBe(id);
  expect((await catalogue.row(owner, pluginId))?.providers).toMatchObject([
    { alias: `app_server_${pluginId}` },
  ]);
  const [grant] = await connectionGrantsAsHeld(f.database, owner, [
    { scope: "selected", tasks: false, resources: [{ kind: "device", deviceId }] },
  ]);
  expect(coveredPluginServers(grant!)).toMatchObject([
    { pluginId, installationId: id, transportId: pluginId },
  ]);
  expect((await summary()).installations).toMatchObject([
    { deviceId, version: 3, state: "running" },
  ]);
  const limited = await versioned(f, [{ ...attached, platforms: ["windows"] }]);
  await expect(
    server.install({
      ...install,
      pluginId: limited,
      command: { ...install.command, pluginId: limited },
    }),
  ).rejects.toThrow("This plugin runs on windows");
});

it("refuses publish, stage, install and activate before reserving, fencing, snapshotting or stopping, checking the actual stream (kept for 0.1.808)", async (test) => {
  const f = await fixture(test);
  const { deviceId } = await f.database
    .selectFrom("deviceDrivers")
    .select("deviceId")
    .where("runnerId", "=", f.home.runnerId)
    .where("role", "=", "self")
    .executeTakeFirstOrThrow();

  const { otherRunnerId, otherDeviceId } = await otherComputer(f, deviceId);
  let primaryUnsupported: string | undefined = pluginServersUpdateReason;
  let mcpUnsupported: string | undefined = pluginServersUpdateReason;
  let isPhone = false;
  let syncFails = false;
  const dispatches: string[] = [];
  const snapshotSpy = vi.fn(async () => "sha256:never-called");
  const filesSpy = vi.fn(async () => {
    throw new Error("Should not read Agent home files before capability check");
  });
  const otherBoot = RunnerBootIdSchema.parse(`rbt_${randomUUID()}`);
  const otherConn = RunnerConnectionIdSchema.parse(`rcn_${randomUUID()}`);
  const otherAux = RunnerAuxiliaryStreamIdSchema.parse(`rax_${randomUUID()}`);
  const otherAbort = new AbortController();

  const server = new ServerPart({
    store: f.store,
    sources: {
      snapshot: snapshotSpy,
      packageSource: () => undefined,
    } as unknown as ServerSources,
    tunnels: new PluginTunnel({
      appConnection: (id) =>
        id === otherRunnerId
          ? {
              bootId: otherBoot,
              connectionId: otherConn,
              signal: otherAbort.signal,
              ...(isPhone ? { phone: true as const } : {}),
              ...(primaryUnsupported ? { withoutPluginServers: primaryUnsupported } : {}),
            }
          : undefined,
      syncApps: async (_id, _connId, req) => {
        dispatches.push("host.apps.sync");
        return {
          type: "runner.apps.sync.result",
          requestId: req.requestId,
          ok: !syncFails,
          fence: TaskRuntimeFenceSchema.parse({
            runnerId: otherRunnerId,
            bootId: otherBoot,
            connectionId: otherConn,
            connectionGeneration: 1,
            connectionLeaseId: `rls_${randomUUID()}`,
            environmentId: f.home.environmentId,
            bindingGeneration: 1,
          }),
        };
      },
      requestApp: async (_id, _connId, req) => {
        dispatches.push(req.type);
        throw new Error(`Should not send ${req.type}`);
      },
    }),
    computer: {
      withRunnerAdmission: async (_id, work) => work(),
      withDeviceAdmission: async (_id, work) => work(),
      requireAgentAccess: async () => {},
      openMcpSession: async () => {
        dispatches.push("host.integrations.mcp.open");
        throw new Error("Should not open MCP session");
      },
      stopMcpServer: async () => {
        dispatches.push("host.integrations.mcp.close");
      },
      mcpServerFence: (id) =>
        id === otherRunnerId
          ? {
              runnerId: otherRunnerId,
              runnerBootId: otherBoot,
              runnerConnectionId: otherAux,
              ...(isPhone ? { phone: true as const } : {}),
              ...(mcpUnsupported ? { withoutPluginServers: mcpUnsupported } : {}),
            }
          : undefined,
      removePluginData: async () => {},
    },
    vault: new AesGcmSecretVault(
      new StaticEncryptionKeyProvider(new Map([[1, randomBytes(32)]]), 1),
    ),
    notices: { pluginChanged: () => {}, dataChanged: () => {} },
    agentHome: async () => f.home.agentHome,
    files: filesSpy as never,
    runnerForDevice: async (id) => (id === otherDeviceId ? otherRunnerId : f.home.runnerId),
    deviceId: async (id) => (id === otherRunnerId ? otherDeviceId : deviceId),
  });
  test.onTestFinished(() => server.close());

  const publisher = new PluginPublisher({
    database: f.database,
    plugins: f.plugins,
    pages: {
      prepare: async () => {
        throw new Error("Should not prepare pages");
      },
      collectGarbage: async () => {},
    },
    sandbox: {
      source: async () => ({ files: [], page: false }),
      install: async () => {
        throw new Error("Should not install sandbox");
      },
      activate: async () => {},
      remove: async () => {},
    },
    server,
    hosting: { endVisits: () => {}, removed: async () => {} },
    ...noCatalog,
    agentHome: async () => f.home.agentHome,
    deviceRunner: async (id) => (id === otherDeviceId ? otherRunnerId : f.home.runnerId),
    revoked: () => {},
    changed: () => {},
    onError: (error) => {
      throw error;
    },
  });

  const pluginsCount = async () =>
    (await f.database.selectFrom("plugins").select("id").execute()).length;
  const placementsCount = async () =>
    (await f.database.selectFrom("pluginServers").select("pluginId").execute()).length;
  const initialPlugins = await pluginsCount();
  const initialPlacements = await placementsCount();

  // 1. publish(): refused before reserve, snapshot, or frame.
  await expect(
    publisher.publish(
      { owner: f.home.userId },
      {
        type: "plugins.publish",
        name: "No draft left behind",
        idempotencyKey: `pub-refused-${randomUUID()}`,
        parts: {
          server: {
            kind: "start",
            targetDeviceId: otherDeviceId,
            source: "app",
            start: "node server.js",
            page: true,
          },
        },
      },
    ),
  ).rejects.toMatchObject({ code: "conflict", message: pluginServersUpdateReason });
  expect(await pluginsCount()).toBe(initialPlugins);
  expect(await placementsCount()).toBe(initialPlacements);
  expect(snapshotSpy).not.toHaveBeenCalled();
  expect(filesSpy).not.toHaveBeenCalled();
  expect(dispatches).toEqual([]);

  // 2. stage(): refused before #fence and #describe (even when sync failed so #fence would throw
  // outcome_unknown, and for a phone target).
  syncFails = true;
  isPhone = true;
  primaryUnsupported = undefined;
  mcpUnsupported = undefined;
  await server.reconcile(otherRunnerId); // puts computer.ready = Promise.resolve(false)
  dispatches.length = 0;
  await expect(
    server.stage({
      owner: f.home.userId,
      pluginId: `app_${randomUUID()}`,
      version: 1,
      command: {
        type: "plugins.publish",
        name: "Phone stage",
        idempotencyKey: `stage-phone-${randomUUID()}`,
        parts: {
          server: {
            kind: "start",
            targetDeviceId: otherDeviceId,
            source: "app",
            start: "node server.js",
            page: true,
          },
        },
      },
      server: {
        kind: "start",
        targetDeviceId: otherDeviceId,
        source: "app",
        start: "node server.js",
        page: true,
      },
    }),
  ).rejects.toMatchObject({ code: "conflict", message: pluginServersPhoneReason });
  expect(await placementsCount()).toBe(initialPlacements);
  expect(snapshotSpy).not.toHaveBeenCalled();
  expect(filesSpy).not.toHaveBeenCalled();
  expect(dispatches).toEqual([]);

  // 3. Stream-specific check: primary HAS capability while integrations LACKS it -> MCP refused;
  // integrations HAS capability while primary LACKS it -> HTTP start refused.
  isPhone = false;
  primaryUnsupported = undefined;
  mcpUnsupported = pluginServersUpdateReason;
  await expect(
    publisher.publish(
      { owner: f.home.userId },
      {
        type: "plugins.publish",
        name: "MCP stream unsupported",
        idempotencyKey: `pub-mcp-split-${randomUUID()}`,
        parts: {
          server: {
            kind: "launch",
            targetDeviceId: otherDeviceId,
            launch: { command: "node", args: ["mcp.js"] },
          },
        },
      },
    ),
  ).rejects.toMatchObject({ code: "conflict", message: pluginServersUpdateReason });
  expect(await pluginsCount()).toBe(initialPlugins);
  expect(snapshotSpy).not.toHaveBeenCalled();

  primaryUnsupported = pluginServersUpdateReason;
  mcpUnsupported = undefined;
  await expect(
    publisher.publish(
      { owner: f.home.userId },
      {
        type: "plugins.publish",
        name: "HTTP stream unsupported",
        idempotencyKey: `pub-http-split-${randomUUID()}`,
        parts: {
          server: {
            kind: "start",
            targetDeviceId: otherDeviceId,
            source: "app",
            start: "node server.js",
            page: true,
          },
        },
      },
    ),
  ).rejects.toMatchObject({ code: "conflict", message: pluginServersUpdateReason });
  expect(await pluginsCount()).toBe(initialPlugins);
  expect(snapshotSpy).not.toHaveBeenCalled();

  // 4. install(): moving an existing server (without snapshotDigest, so install() would otherwise
  // reserve a new version AND snapshot Agent home) onto an unsupported computer refuses first.
  primaryUnsupported = pluginServersUpdateReason;
  mcpUnsupported = pluginServersUpdateReason;
  const existing = await f.first();
  const versionsBefore = await f.plugins.versions(f.home.userId, existing.pluginId);
  const placementBefore = await f.store.get(f.home.userId, existing.pluginId);
  await expect(
    server.install({
      owner: f.home.userId,
      pluginId: existing.pluginId,
      deviceId: otherDeviceId,
      command: {
        type: "plugins.server.install",
        pluginId: existing.pluginId,
        deviceId: otherDeviceId,
        idempotencyKey: `place-refused-${randomUUID()}`,
      },
    }),
  ).rejects.toMatchObject({ code: "conflict", message: pluginServersUpdateReason });
  expect(await f.plugins.versions(f.home.userId, existing.pluginId)).toEqual(versionsBefore);
  expect(await f.store.get(f.home.userId, existing.pluginId)).toEqual(placementBefore);
  expect(snapshotSpy).not.toHaveBeenCalled();
  expect(filesSpy).not.toHaveBeenCalled();
  expect(dispatches).toEqual([]);

  // 5. activate(): switching versions on an unsupported computer refuses BEFORE stopping a waiting
  // server or committing the version switch.
  const v1Server = {
    kind: "attach" as const,
    launch: { type: "streamable-http" as const, url: "http://127.0.0.1:4101/mcp", headers: {} },
  };
  const v2Server = {
    kind: "attach" as const,
    launch: { type: "streamable-http" as const, url: "http://127.0.0.1:4102/mcp", headers: {} },
  };
  const actKey1 = `act-v1-${randomUUID()}`;
  const actDraft1 = await f.plugins.reserve({
    ownerId: f.home.userId,
    callerKey: "activate-test",
    publishKey: actKey1,
    name: "Activate refusal fixture",
  });
  if (actDraft1.kind !== "reserved") throw new Error("Expected reserved");
  await commitPersonalMutation(f.database, async (tx) => {
    const staged1 = await new PluginServerStore(tx).stage({
      ownerId: f.home.userId,
      pluginId: actDraft1.pluginId,
      computerId: otherRunnerId,
      descriptor: v1Server,
      version: 1,
      expectedGeneration: null,
    });
    await f.plugins.commitVersion(tx, {
      ownerId: f.home.userId,
      pluginId: actDraft1.pluginId,
      nextVersion: 1,
      name: "Activate refusal fixture",
      callerKey: "activate-test",
      publishKey: actKey1,
      pageSource: null,
      pages: null,
      sandbox: null,
      server: v1Server,
      stagedServer: { computerId: otherRunnerId, generation: staged1.generation, tools: [] },
    });
  });
  const actKey2 = `act-v2-${randomUUID()}`;
  await f.plugins.reserve({
    ownerId: f.home.userId,
    pluginId: actDraft1.pluginId,
    callerKey: "activate-test",
    publishKey: actKey2,
    name: "Activate refusal fixture",
  });
  await commitPersonalMutation(f.database, async (tx) => {
    const current = await new PluginServerStore(tx).get(f.home.userId, actDraft1.pluginId);
    const staged2 = await new PluginServerStore(tx).stage({
      ownerId: f.home.userId,
      pluginId: actDraft1.pluginId,
      computerId: otherRunnerId,
      descriptor: v2Server,
      version: 2,
      expectedGeneration: current!.generation,
    });
    await f.plugins.commitVersion(tx, {
      ownerId: f.home.userId,
      pluginId: actDraft1.pluginId,
      nextVersion: 2,
      name: "Activate refusal fixture",
      callerKey: "activate-test",
      publishKey: actKey2,
      pageSource: null,
      pages: null,
      sandbox: null,
      server: v2Server,
      stagedServer: { computerId: otherRunnerId, generation: staged2.generation, tools: [] },
    });
  });
  // Mark v2 as desiredState = "running" (waiting on unsupported computer).
  await f.database
    .updateTable("pluginServers")
    .set({ desiredState: "running" })
    .where("pluginId", "=", actDraft1.pluginId)
    .execute();
  const actBefore = await f.store.get(f.home.userId, actDraft1.pluginId);
  await expect(
    publisher.activate(
      { owner: f.home.userId },
      {
        type: "plugins.version.activate",
        pluginId: actDraft1.pluginId,
        version: 1,
        idempotencyKey: `activate-refused-${randomUUID()}`,
      },
    ),
  ).rejects.toMatchObject({ code: "conflict", message: pluginServersUpdateReason });
  expect((await f.plugins.get(f.home.userId, actDraft1.pluginId))?.version?.version).toBe(2);
  expect(await f.store.get(f.home.userId, actDraft1.pluginId)).toEqual(actBefore);
  expect(dispatches).toEqual([]);
});

/**
 * A program that runs on a computer, which went away with it unless it is `connected` still. Its
 * plugin connection comes back after the computer itself: what a `ServerPart` sees of it, a step at
 * a time.
 */
async function leftRunning(test: TestContext, { connected = false } = {}) {
  const f = await fixture(test);
  const publishKey = `left-running-${randomUUID()}`;
  const draft = await f.plugins.reserve({
    ownerId: f.home.userId,
    callerKey: "left-running",
    publishKey,
    name: "Left running",
  });
  if (draft.kind !== "reserved") throw new Error("Expected reserved draft");
  const { pluginId } = draft;
  const descriptor = {
    kind: "attach" as const,
    launch: { type: "streamable-http" as const, url: "http://127.0.0.1:4123/mcp", headers: {} },
  };
  const connection = () => ({
    runnerId: f.home.runnerId,
    runnerBootId: RunnerBootIdSchema.parse(`rbt_${randomUUID()}`),
    runnerConnectionId: RunnerAuxiliaryStreamIdSchema.parse(`rax_${randomUUID()}`),
  });
  const before = connection();
  await commitPersonalMutation(f.database, async (tx) => {
    const staged = await new PluginServerStore(tx).stage({
      ownerId: f.home.userId,
      pluginId,
      computerId: f.home.runnerId,
      descriptor,
      version: 1,
      expectedGeneration: null,
      handoff: async (innerTx, row) => {
        await new PluginServerStore(innerTx).recordHandoff(
          innerTx,
          {
            backend: "mcp",
            resourceId: pluginId,
            transportResourceId: null,
            generation: row.generation,
            ...before,
          },
          undefined,
          randomUUID(),
        );
      },
    });
    await f.plugins.commitVersion(tx, {
      ownerId: f.home.userId,
      pluginId,
      nextVersion: 1,
      name: "Left running",
      callerKey: "left-running",
      publishKey,
      pageSource: null,
      pages: null,
      sandbox: null,
      server: descriptor,
      stagedServer: { computerId: f.home.runnerId, generation: staged.generation, tools: [] },
    });
  });
  let stream = connected ? before : undefined;
  const openMcpSession = vi.fn(async () => {
    throw new Error("It was started");
  });
  const stopMcpServer = vi.fn(async () => {});
  const part = new ServerPart({
    store: f.store,
    sources: f.sources,
    tunnels: new PluginTunnel({
      appConnection: () => undefined,
      syncApps: async () => {
        throw new Error("Unused");
      },
      requestApp: async () => {
        throw new Error("Unused");
      },
    }),
    computer: {
      withRunnerAdmission: async (_id, work) => work(),
      withDeviceAdmission: async (_id, work) => work(),
      requireAgentAccess: async () => {},
      openMcpSession,
      stopMcpServer,
      mcpServerFence: () => stream,
      removePluginData: async () => {},
    },
    vault: new AesGcmSecretVault(
      new StaticEncryptionKeyProvider(new Map([[1, randomBytes(32)]]), 1),
    ),
    notices: { pluginChanged: () => {}, dataChanged: () => {} },
    agentHome: async () => f.home.agentHome,
    files: async () => {
      throw new Error("Unused");
    },
    runnerForDevice: async () => f.home.runnerId,
    deviceId: async () => f.deviceId,
  });
  test.onTestFinished(() => part.close());
  if (!connected) await part.onRunnerDisconnected(f.home.runnerId, before.runnerConnectionId);
  return {
    ...f,
    openMcpSession,
    part,
    pluginId,
    startedOnceAfterTheOldEnded: () => {
      expect(openMcpSession).toHaveBeenCalledOnce();
      expect(stopMcpServer).toHaveBeenCalledBefore(openMcpSession);
    },
    stopMcpServer,
    /** Its plugin connection comes back under a pass that began without one, and has its own pass. */
    comesBackUnderAPass: async () => {
      const list = f.store.list.bind(f.store);
      const held = Promise.withResolvers<void>();
      const looking = Promise.withResolvers<void>();
      vi.spyOn(f.store, "list").mockImplementationOnce(async (...args) => {
        looking.resolve();
        await held.promise;
        return list(...args);
      });
      const early = part.reconcile(f.home.runnerId);
      await looking.promise;
      stream = connection();
      held.resolve();
      await early;
      await part.reconcile(f.home.runnerId);
    },
  };
}

it("starts what the person started while its computer was away, though its plugin connection comes back under a pass", async (test) => {
  const f = await leftRunning(test);
  await f.part.start({
    owner: f.home.userId,
    pluginId: f.pluginId,
    command: {
      type: "plugins.server.start",
      pluginId: f.pluginId,
      idempotencyKey: "started-away",
    },
  });
  await f.comesBackUnderAPass();
  expect(await f.store.get(f.home.userId, f.pluginId)).toMatchObject({ desiredState: "running" });
  f.startedOnceAfterTheOldEnded();
});

it("starts what the company let go again, though its plugin connection comes back under that pass", async (test) => {
  const f = await leftRunning(test);
  putCompanyInForce(f.database, null, { closed: "Join Acme first." });
  await f.part.reconcile(f.home.runnerId);
  expect(f.openMcpSession).not.toHaveBeenCalled();
  putCompanyInForce(f.database, { name: "Acme" });
  await f.comesBackUnderAPass();
  expect(await f.store.get(f.home.userId, f.pluginId)).toMatchObject({ desiredState: "running" });
  f.startedOnceAfterTheOldEnded();
});

it("keeps what the person had running while its computer cannot say that it ended at the gate", async (test) => {
  const f = await leftRunning(test, { connected: true });
  putCompanyInForce(f.database, null, { closed: "Join Acme first." });
  f.stopMcpServer.mockRejectedValue(new Error("The computer did not say"));
  await f.part.reconcile(f.home.runnerId);
  putCompanyInForce(f.database, { name: "Acme" });
  await f.part.reconcile(f.home.runnerId);
  const placed = () => f.store.get(f.home.userId, f.pluginId);
  expect(await placed()).toMatchObject({ desiredState: "running" });
  expect(f.openMcpSession).not.toHaveBeenCalled();
  // It can now.
  f.stopMcpServer.mockResolvedValue();
  await f.part.reconcile(f.home.runnerId);
  expect(await placed()).toMatchObject({ desiredState: "running" });
  expect(f.openMcpSession).toHaveBeenCalledOnce();
});

it("keeps a replacement Start stopped when the earlier generation could not be stopped", async (test) => {
  const f = await fixture(test);
  const server = await f.first();
  f.loseStop();
  await expect(
    f.part.start({
      owner: f.home.userId,
      pluginId: server.pluginId,
      command: {
        type: "plugins.server.start",
        pluginId: server.pluginId,
        idempotencyKey: "restart-unknown",
      },
    }),
  ).rejects.toBeInstanceOf(OperationOutcomeUnknown);
  expect(await f.store.get(f.home.userId, server.pluginId)).toMatchObject({
    desiredState: "stopped",
    launchPending: false,
  });
  expect(await f.store.attempts({ pluginId: server.pluginId })).toMatchObject([
    { generation: server.generation },
  ]);
  expect(f.dispatches.filter(({ type }) => type === "host.app.start")).toHaveLength(1);
});

it("keeps the HTTP starter's recorded authority when the Runner drops during reconcile", async (test) => {
  const f = await fixture(test);
  const connectionId = createId("agentConnection");
  await new AgentConnectionStore(f.database).createToken({
    userId: f.home.userId,
    label: "Server publisher",
    connectionId,
    tokenHash: randomBytes(32).toString("hex"),
    accessMode: "full-access",
    grant: { scope: "everything" },
  });
  const original = await f.first({ kind: "connection", agentConnectionId: connectionId });
  // The fixture reserves the draft before it has the publisher's identity.
  await f.database
    .updateTable("plugins")
    .set({ originConnectionId: connectionId })
    .where("id", "=", original.pluginId)
    .executeTakeFirstOrThrow();
  const [attempt] = await f.store.attempts({ pluginId: original.pluginId });
  expect(attempt).toMatchObject({ generation: original.generation, connectionId });
  const restarted = f.boot();
  let dropped = false;
  const findAttempts = f.store.attempts.bind(f.store);
  const observe = vi.spyOn(f.store, "attempts").mockImplementation(async (filter) => {
    const attempts = await findAttempts(filter);
    if (filter.pluginId === original.pluginId && filter.generation === original.generation) {
      expect(attempts).toEqual([]);
      dropped = true;
      f.forgetRunner.abort();
      await restarted.onRunnerDisconnected(f.home.runnerId, attempt!.runnerConnectionId!);
    }
    return attempts;
  });
  test.onTestFinished(() => {
    observe.mockRestore();
  });
  await restarted.reconcile(f.home.runnerId);
  expect(dropped).toBe(true);
  expect(await f.store.get(f.home.userId, original.pluginId)).toMatchObject({
    generation: original.generation,
    desiredState: "running",
    lastError: null,
  });
  expect(await f.store.startAuthority(original.pluginId, original.generation)).toMatchObject({
    connectionId,
  });
  expect(f.dispatches.filter(({ type }) => type === "host.app.start")).toHaveLength(1);
});

it.for(["live", "reconcile"] as const)(
  "ends a native Run's server when its task narrows through %s",
  async (path, test) => {
    const f = await fixture(test);
    const store = new OpensteerStore(f.database);
    const tasks = createPersonalRunFixturePort(store);
    const { threadId } = await tasks.createTask({
      ownerId: f.home.userId,
      suffix: "native-server",
    });
    await store.updateThreadAccessMode({
      requestedBy: f.home.userId,
      threadId,
      accessMode: "full-access",
    });
    const { run } = await tasks.startTask(threadId, "Start the server");
    const server = await f.first({ kind: "binding", bindingId: `run:${run.id}` });
    const attempts = () => f.store.attempts({ pluginId: server.pluginId });
    const authority = { threadId, connectionId: null, admittedAccessMode: "full-access" };
    expect(await attempts()).toMatchObject([authority]);
    if (path === "reconcile") {
      await f.boot().reconcile(f.home.runnerId);
      expect(await attempts()).toMatchObject([authority]);
      expect((await attempts())[0]?.generation).toBeGreaterThan(server.generation);
    }
    await store.updateThreadAccessMode({
      requestedBy: f.home.userId,
      threadId,
      accessMode: "approval-required",
    });
    if (path === "live") await f.part.stopTaskServers(threadId, "approval-required");
    else await f.boot().reconcile(f.home.runnerId);
    expect(await f.store.get(f.home.userId, server.pluginId)).toMatchObject({
      desiredState: "stopped",
      lastError: null,
    });
    expect(await attempts()).toEqual([]);
    expect(f.dispatches.filter(({ type }) => type === "host.app.start")).toHaveLength(
      path === "live" ? 1 : 2,
    );
  },
);

it("leaves the connection's server attempt unsettled when Disconnect loses Runner contact", async (test) => {
  const f = await fixture(test);
  const connections = new AgentConnectionStore(f.database);
  const connectionId = createId("agentConnection");
  await connections.createToken({
    userId: f.home.userId,
    label: "Server publisher",
    connectionId,
    tokenHash: randomBytes(32).toString("hex"),
    accessMode: "full-access",
    grant: { scope: "everything" },
  });
  const server = await f.first({ kind: "connection", agentConnectionId: connectionId });
  const [attempt] = await f.store.attempts({ pluginId: server.pluginId, connectionId });
  expect(attempt).toMatchObject({ connectionId, generation: server.generation });
  await f.part.onRunnerDisconnected(f.home.runnerId, attempt!.runnerConnectionId!);
  expect(await f.store.get(f.home.userId, server.pluginId)).toMatchObject({
    desiredState: "running",
  });
  await connections.revoke(f.home.userId, connectionId);
  f.forgetRunner.abort();
  expect(
    await f.part.stopConnectionServer({
      ...attempt!,
      backend: "http",
      runnerId: attempt!.runnerId!,
      runnerBootId: attempt!.runnerBootId!,
      runnerConnectionId: attempt!.runnerConnectionId!,
    }),
  ).toBeUndefined();
  expect(await f.store.get(f.home.userId, server.pluginId)).toMatchObject({
    desiredState: "stopped",
  });
  expect(await f.store.attempts({ pluginId: server.pluginId, connectionId })).toMatchObject([
    { id: attempt!.id, terminalEvidenceAt: null, contactLostAt: expect.any(Date) },
  ]);
  expect(await connections.list(f.home.userId, { includeRevoked: true })).toEqual(
    expect.arrayContaining([expect.objectContaining({ id: connectionId, state: "stopping" })]),
  );
});

it("coalesces both list_changed notifications on the MCP session already opened for a catalogue", async (test) => {
  const f = await fixture(test);
  const delivered: unknown[] = [];
  const notices = createPluginChangeNotices({
    send: (_owner, message) => delivered.push(message),
    tabs: () => {},
    announce: () => {},
    viewers: async () => [],
  });
  const upstream = new McpServer(
    { name: "attached fixture", version: "1" },
    { capabilities: { tools: { listChanged: true }, resources: { listChanged: true } } },
  );
  upstream.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [] }));
  const [toServer, toClient] = InMemoryTransport.createLinkedPair();
  await upstream.connect(toServer);
  const pluginId = `app_${randomUUID()}`;
  const deviceId = createId("device");
  const fence = {
    runnerId: f.home.runnerId,
    runnerBootId: RunnerBootIdSchema.parse(`rbt_${randomUUID()}`),
    runnerConnectionId: RunnerAuxiliaryStreamIdSchema.parse(`rax_${randomUUID()}`),
  };
  const openMcpSession = vi.fn<ComputerAppHub["openMcpSession"]>(async (input) => {
    expect(HostIntegrationsMcpOpenSchema.shape.serverId.parse(input.serverId)).toBe(pluginId);
    await input.beforeHandoff?.();
    toClient.onmessage = input.onmessage;
    await toClient.start();
    return {
      send: (message) => toClient.send(JSONRPCMessageSchema.parse(message)),
      close: () => toClient.close(),
    };
  });
  const mcp = new ServerMcp({
    database: f.database,
    notices,
    computer: {
      openMcpSession,
      withRunnerAdmission: async (_id, work) => work(),
      withDeviceAdmission: async (_id, work) => work(),
      requireAgentAccess: async () => {},
      stopMcpServer: async () => {},
      mcpServerFence: () => fence,
    },
    tunnels: {
      connect: async () => {
        throw new Error("Attach does not connect an HTTP tunnel");
      },
    },
    runtimeSpec: async () => {
      throw new Error("Attach has no start spec");
    },
    secrets: async () => ({}),
    deviceId: async () => deviceId,
    settled: async (server) => server,
    beginHttpCall: async () => {
      throw new Error("This fixture opens the Runner MCP transport");
    },
    beginAppSession: async () => {
      throw new Error("This fixture opens the Runner MCP transport");
    },
    appSessionFailed: async () => {},
    validateHandoff: async () => {},
    confirmStop: async () => {},
    authorize: async () => {},
    ended: async () => {},
  });
  test.onTestFinished(async () => {
    await mcp.close();
    await upstream.close();
    await notices.close();
  });
  const subscriber = vi.fn();
  const release = notices.observeData(pluginId, subscriber);
  test.onTestFinished(release);
  expect(openMcpSession).not.toHaveBeenCalled();
  await mcp.catalogue(
    {
      owner: f.home.userId,
      pluginId,
      installationId: pluginId,
      runnerId: f.home.runnerId,
      port: null,
      version: 1,
      generation: 1,
      descriptor: {
        kind: "attach",
        launch: { type: "streamable-http", url: "http://127.0.0.1:4001/mcp", headers: {} },
      },
    },
    { ...fence, backend: "mcp", resourceId: pluginId, generation: 1, id: randomUUID() },
  );
  await upstream.sendResourceListChanged();
  await upstream.sendToolListChanged();
  await vi.waitFor(() =>
    expect(delivered).toEqual([{ type: "host.plugins-changed", dataPluginIds: [pluginId] }]),
  );
  expect(subscriber).toHaveBeenCalledOnce();
  expect(openMcpSession).toHaveBeenCalledOnce();
});

it("settles the owner's unconfirmed server write as unknown and replays its receipt", async (test) => {
  const f = await fixture(test);
  const owner = f.home.userId;
  const toolName = "write";
  const { pluginId } = await f.first(undefined, [
    {
      id: createIntegrationId("tool"),
      connectionId: null,
      name: toolName,
      title: "Write",
      description: "",
      annotations: {},
      status: "active",
      inputSchema: { type: "object" },
      outputSchema: null,
    },
  ]);
  const records = new PluginAgentStore(f.database);
  const store = new OpensteerStore(f.database);
  const authority = new PluginAuthority({ store, settings: records, owner: async () => owner });
  const providers = new HostProviders({
    devices: noFeatures,
    servers: f.part,
    serverStore: f.store,
    plugins: f.plugins,
    authority,
  });
  const handedOff = Promise.withResolvers<void>();
  const lostReply = Promise.withResolvers<void>();
  const write = vi.spyOn(f.part.mcp, "call").mockImplementation(async (call) => {
    expect(call).toMatchObject({ name: toolName, effect: "write", subject: { kind: "person" } });
    if (!call.recordOwnerHandoff) throw new Error("Expected the owner execution's handoff");
    await withPersonalTransaction(f.database, call.recordOwnerHandoff);
    handedOff.resolve();
    await lostReply.promise;
    throw new OperationOutcomeUnknown("The write left the Home without a reply.");
  });
  test.onTestFinished(() => write.mockRestore());
  const executions = new PluginExecutions({
    store,
    records,
    authority,
    service: new PluginService({
      databaseUrl: f.databaseUrl,
      dataDirectory: f.home.agentHome.path,
      owner,
      credentialKey: randomBytes(32),
      origin: "http://127.0.0.1",
    }),
    localServerTool: (...args) => providers.ownerServerTool(...args),
    onError: (error) => {
      throw error;
    },
  });
  const input = { pluginId, version: 1, tool: toolName, input: {}, idempotencyKey: "owner-write" };
  const work = executions.callOwner(owner, input);
  try {
    await handedOff.promise;
    // Stopping the engine cannot confirm what a server has already received.
    expect.soft(await executions.stopAgentWork()).toBe(false);
  } finally {
    lostReply.resolve();
  }
  const receipt = await work;
  expect(receipt).toMatchObject({ version: 1, result: { status: "unknown" } });
  expect(
    await records.database
      .selectFrom("pluginExecutions")
      .select(["state", "result", "contactLostAt"])
      .where("ownerCallDigest", "is not", null)
      .execute(),
  ).toEqual([{ state: "interrupted", result: null, contactLostAt: expect.any(Date) }]);
  await expect(executions.callOwner(owner, input)).resolves.toEqual(receipt);
  expect(write).toHaveBeenCalledOnce();
});

it("finds and calls a server's tools by its exact provider ID behind more plugins than a listing holds", async (test) => {
  const f = await fixture(test);
  const owner = f.home.userId;
  const { pluginId } = await f.first(undefined, [
    {
      id: createIntegrationId("tool"),
      connectionId: null,
      name: "read",
      title: "Read",
      description: "",
      annotations: { readOnlyHint: true },
      status: "active",
      inputSchema: { type: "object" },
      outputSchema: null,
    },
  ]);
  const run = { kind: "run", userId: owner, key: "lookup-run" };
  const providers = new HostProviders({
    devices: noFeatures,
    servers: f.part,
    serverStore: f.store,
    plugins: f.plugins,
    authority: {
      caller: () => run,
      session: () => undefined,
      authorize: async () => ({ allowed: true }),
    } as unknown as PluginAuthority,
  });
  const context = { caller: run.key, mode: "automatic" } as const;
  const provider = `app_server_${pluginId}`;
  // Told of the tool while the listing still had room for it.
  const [offered] = await providers.providers(context);
  const version = localToolVersion(
    offered!,
    offered!.tools.find(({ name }) => name === "read")!,
  );

  // An upgraded Home: more plugins than one listing holds, all sorting before this server.
  await sql`
    with original as (select * from plugins where id = ${pluginId}),
    copies as (
      select n, 'app_' || gen_random_uuid() as id from generate_series(1, ${pluginListLimit}) n
    ),
    inserted as (
      insert into plugins
      select (jsonb_populate_record(null::plugins, to_jsonb(original) || jsonb_build_object(
        'id', copies.id, 'name', 'Earlier ' || lpad(n::text, 3, '0'),
        'namespace', 'earlier-' || n, 'creation_key', null, 'active_version', null))).*
      from original, copies
      returning id
    )
    insert into plugin_versions
    select (jsonb_populate_record(null::plugin_versions, to_jsonb(first) || jsonb_build_object(
      'plugin_id', inserted.id,
      'publish_caller_key', null, 'publish_key', null))).*
    from plugin_versions first, inserted
    where first.plugin_id = ${pluginId} and first.version = 1
  `.execute(f.database);
  await sql`update plugins set active_version = 1 where name like 'Earlier %'`.execute(f.database);
  const listed = await f.plugins.inventoryPage(owner, { limit: pluginListLimit });
  expect(listed.items.map(({ id }) => id)).not.toContain(pluginId);

  const reply = { content: [{ type: "text" as const, text: "found" }] };
  const read = vi.spyOn(f.part.mcp, "call").mockImplementation(async (call) => {
    expect(call).toMatchObject({ name: "read", effect: "read" });
    return reply;
  });
  test.onTestFinished(() => read.mockRestore());
  expect(await providers.providers(context)).toEqual([]);
  expect(await providers.name(context, provider)).toBe("Server fixture");
  await expect(
    providers.call(
      { ...context, execution: "lookup", plugin: provider, tool: "read", version, input: {} },
      AbortSignal.timeout(5_000),
      async () => ({ action: "decline" }),
    ),
  ).resolves.toEqual({ kind: "value", value: "found" });
  expect(read).toHaveBeenCalledOnce();
});

it("wakes a sleeping computer for a call to its server, only once nothing else refuses it", async (test) => {
  const f = await fixture(test);
  const owner = f.home.userId;
  const { runnerId } = f.home;
  const tools = [
    {
      id: createIntegrationId("tool"),
      connectionId: null,
      name: "read",
      title: "Read",
      description: "",
      annotations: { readOnlyHint: true },
      status: "active" as const,
      inputSchema: { type: "object" },
      outputSchema: null,
    },
  ];
  const { pluginId, generation: before } = await f.first(undefined, tools);
  // The server says again what it offers each time it starts.
  const offered = vi
    .spyOn(f.part.mcp, "catalogue")
    .mockResolvedValue({ tools, definitions: {} } as never);
  test.onTestFinished(() => offered.mockRestore());
  const awake = f.connection.signal;
  let answer: "accepted" | "refused" = "accepted";
  let sleeps = false;
  const sleep = async () => {
    sleeps = true;
    f.connection.signal = AbortSignal.abort();
    await f.part.onRunnerDisconnected(runnerId, f.connection.connectionId);
  };
  const ask = vi.fn<ComputerWakesOptions["ask"]>(async (_runner, _owner, until) => {
    if (answer === "refused") return answer;
    // It connects, and only then starts what should run there.
    sleeps = false;
    f.connection.signal = awake;
    f.reconnectRunner();
    void f.part.reconcile(runnerId);
    await new Promise((resolve) => until.addEventListener("abort", resolve, { once: true }));
    return answer;
  });
  const run = { kind: "run", userId: owner, key: "sleeping-run" };
  const authorize = vi.fn(async () => ({ allowed: true }));
  const make = (wakes?: ComputerWakes, servers = f.part) =>
    new HostProviders({
      devices: noFeatures,
      servers,
      serverStore: f.store,
      plugins: f.plugins,
      authority: {
        caller: () => run,
        session: () => undefined,
        authorize,
      } as unknown as PluginAuthority,
      ...(wakes ? { wakes } : {}),
    });
  const wakes = new ComputerWakes({
    runners: { wakesForWork: () => sleeps },
    ask,
    name: async () => "Ubuntu",
  });
  const providers = make(wakes);
  const served = vi.spyOn(f.part.mcp, "call").mockImplementation(async (call) => {
    expect(call.server.generation).toBeGreaterThan(before);
    expect(f.part.settled(call.server)).toBe(true);
    return { content: [{ type: "text" as const, text: "found" }] };
  });
  test.onTestFinished(() => served.mockRestore());
  const context = { caller: run.key, mode: "automatic" } as const;
  const provider = `app_server_${pluginId}`;
  const version = async () => {
    const [listed] = await providers.providers(context);
    return localToolVersion(listed!, listed!.tools[0]!);
  };
  const allowed = await version();
  const call = (from = providers) =>
    from.call(
      {
        ...context,
        execution: "sleeping",
        plugin: provider,
        tool: "read",
        version: allowed,
        input: {},
      },
      AbortSignal.timeout(20_000),
      async () => ({ action: "decline" }),
    );
  const blocked = (code: string, message: unknown) => ({
    kind: "blocked",
    blocked: expect.objectContaining({ code, message }),
  });
  await sleep();

  // Where the Home wakes nothing, the computer is offline as before.
  expect(await call(make())).toEqual(blocked("computer_offline", expect.any(String)));
  // Nor does a restored Home wake it while it waits for its person.
  expect(await call(make(wakes, f.boot(true)))).toEqual(
    blocked("computer_offline", expect.any(String)),
  );
  // Looking wakes nothing, and the tool reads as one that can be called.
  const [listed] = await providers.providers(context);
  expect(listed).toMatchObject({ id: provider, tools: [{ name: "read" }] });
  expect(listed).not.toHaveProperty("blocked");
  // Nor does a call the agent may not make, or one the person's switch keeps off.
  authorize.mockResolvedValueOnce({ allowed: false });
  expect(await call()).toEqual({ kind: "blocked", blocked: localToolGone });
  const device = f.database.selectFrom("devices").where("id", "=", f.deviceId);
  const { accessPolicy } = await device.select("accessPolicy").executeTakeFirstOrThrow();
  const switches = (policy: unknown) =>
    f.database
      .updateTable("devices")
      .set({ accessPolicy: sql`${JSON.stringify(policy)}::jsonb` })
      .where("id", "=", f.deviceId)
      .execute();
  await switches(withDeviceCapability(accessPolicy as MachineAccessPolicy, "agents", false));
  expect(await call()).toMatchObject({ kind: "blocked" });
  await switches(accessPolicy);
  expect(ask).not.toHaveBeenCalled();

  // The person shut it down: it stays off, and the agent is told so.
  answer = "refused";
  expect(await call()).toEqual(
    blocked("computer_offline", "Ubuntu was shut down. Only the person can start it."),
  );
  expect(served).not.toHaveBeenCalled();

  answer = "accepted";
  expect(await call()).toEqual({ kind: "value", value: "found" });
  expect(ask).toHaveBeenCalledTimes(2);
  expect(ask).toHaveBeenLastCalledWith(runnerId, owner, expect.any(AbortSignal));
  expect(served).toHaveBeenCalledOnce();

  // It started again as its computer woke, with another tool under that name: the call that was
  // allowed for the first is not made, and one for the new tool is.
  await sleep();
  offered.mockResolvedValue({
    tools: tools.map((tool) => ({ ...tool, description: "Reads something else" })),
    definitions: {},
  } as never);
  expect(await call()).toEqual({ kind: "blocked", blocked: localToolGone });
  expect(ask).toHaveBeenCalledTimes(3);
  expect(served).toHaveBeenCalledOnce();
  expect(await version()).not.toBe(allowed);
});

it("preserves terminal stop evidence when the Runner confirms that removing data failed", async (test) => {
  const f = await fixture(test);
  const server = await f.first();
  await f.plugins.markDeleting(f.home.userId, server.pluginId);
  f.failRemoval();
  await expect(
    f.part.remove({
      owner: f.home.userId,
      pluginId: server.pluginId,
      command: { type: "plugins.remove", pluginId: server.pluginId, idempotencyKey: "remove-data" },
    }),
  ).rejects.toMatchObject({
    reason: "data_removal_failed",
    message: "Could not remove Runner data.",
  });
  expect(await f.store.attempts({ pluginId: server.pluginId })).toEqual([]);
  expect(await f.store.get(f.home.userId, server.pluginId)).toMatchObject({
    desiredState: "stopped",
  });
});

it("delivers data removal queued offline at reconnect and retires it only after the ACK", async (test) => {
  const f = await fixture(test);
  await withPersonalTransaction(f.database, (tx) =>
    f.store.queueDataRemoval(tx, f.home.runnerId, "legacy-data"),
  );
  await f.part.recover();
  expect(f.removals).toEqual([]);
  expect(await f.store.pendingDataRemovals(f.home.runnerId)).toEqual([
    { runnerId: f.home.runnerId, pluginId: "legacy-data" },
  ]);
  f.reconnectData();
  await f.part.reconcile(f.home.runnerId);
  expect(f.removals).toEqual(["legacy-data"]);
  expect(await f.store.pendingDataRemovals(f.home.runnerId)).toHaveLength(1);
  await f.part.onDataRemoved(f.home.runnerId, "legacy-data");
  expect(await f.store.pendingDataRemovals(f.home.runnerId)).toEqual([]);
});

it("settles a publish the Home died in after its server staged: nothing is swept until the computer says the staged server is gone, then the reserved row goes and the same key publishes once", async (test) => {
  const f = await fixture(test);
  const owner = f.home.userId;
  const command: Extract<PluginCommand, { type: "plugins.publish" }> = {
    type: "plugins.publish",
    idempotencyKey: "died-mid-publish",
    name: "Dies mid publish",
    parts: {
      sandbox: { path: "sandbox" },
      server: {
        kind: "start",
        source: f.home.agentHome.path,
        sourceOnTarget: true,
        page: true,
        targetDeviceId: f.deviceId,
        start: "start",
      },
    },
  };
  const publisher = (server: ServerPart, install: PluginPublisherOptions["sandbox"]["install"]) =>
    publisherOver(f, server, { install });
  const named = () =>
    f.database
      .selectFrom("plugins")
      .select(["id", "activeVersion"])
      .where("name", "=", command.name)
      .execute();

  // The Home dies while the engine builds: the server is staged and nothing is committed. This
  // publish never returns, as a process that stopped never does.
  const building = Promise.withResolvers<void>();
  void publisher(f.part, () => {
    building.resolve();
    return new Promise(() => {});
  }).publish({ owner }, command);
  await building.promise;
  const [reserved] = await named();
  const pluginId = reserved!.id;
  const attempts = () =>
    f.database
      .selectFrom("pluginServerAttempts")
      .select(["generation", "backend", "terminalEvidenceAt"])
      .where("resourceId", "=", pluginId)
      .execute();
  /** What the dead Home left: a reserved row, a staged server, and its attempt with no evidence. */
  const left = async () => {
    expect(await named()).toEqual([{ id: pluginId, activeVersion: null }]);
    expect(await f.store.get(owner, pluginId)).toMatchObject({
      version: null,
      staged: { generation: 1, version: 1 },
    });
    expect(await attempts()).toEqual([
      { generation: 1, backend: "http", terminalEvidenceAt: null },
    ]);
  };
  await left();
  expect(f.dispatches).toEqual([{ type: "host.app.start", generation: 1 }]);

  // The next start: a server part and a publisher that know only what the database holds.
  const server = f.boot();
  const engine: PluginPublisherOptions["sandbox"]["install"] = async ({ commit }) => {
    await commitPersonalMutation(f.database, (tx) =>
      f.plugins.commitVersion(tx, {
        ...commit,
        namespace: "dies-mid-publish",
        sandbox: {
          deploymentId: randomUUID(),
          buildId: "build",
          sourceCommit: "commit",
          sourceRef: "source.json",
          hasPage: false,
        },
        pageSource: commit.pageSource ?? null,
      }),
    );
    return { status: "installed" };
  };
  const started = publisher(server, engine);
  // Until the computer answers, nothing says the staged server stopped: the start's sweep and
  // recovery leave the row and its attempt as they are.
  await started.collectGarbage(owner);
  await server.recover();
  await left();

  // The computer connects. Its sync names every server it may keep, and not the staged one: that
  // answer is the stop evidence, and the reserved row goes with its stage.
  expect(await server.reconcile(f.home.runnerId)).toBe(true);
  expect(await attempts()).toEqual([
    { generation: 1, backend: "http", terminalEvidenceAt: expect.any(Date) },
  ]);
  expect(await f.store.get(owner, pluginId)).toBeNull();
  expect(await f.plugins.drafts(owner)).toEqual([]);
  expect(await named()).toEqual([]);

  // The same publish again publishes once, and again reads its receipt.
  const once = await started.publish({ owner }, command);
  expect(once).toEqual({ pluginId: expect.any(String), version: 1 });
  expect(await started.publish({ owner }, command)).toEqual(once);
  expect(await named()).toEqual([{ id: once.pluginId, activeVersion: 1 }]);
  expect(await f.store.get(owner, once.pluginId)).toMatchObject({
    version: 1,
    generation: 1,
    staged: null,
    desiredState: "running",
  });
  expect(f.dispatches).toEqual([
    { type: "host.app.start", generation: 1 },
    { type: "host.app.start", generation: 1 },
  ]);
});

async function twoRunningLaunchCopies(test: TestContext) {
  const f = await fixture(test);
  const { otherRunnerId, otherDeviceId } = await otherComputer(f, f.deviceId);
  const rules = { preset: "allow", kept: { browser: true, runTasks: true, forwarding: false } };
  await sql`update devices set access_policy = access_policy || ${JSON.stringify({ rules })}::jsonb`.execute(
    f.database,
  );
  const owner = f.home.userId;
  const pluginId = await versioned(f, [
    { ...launchWithData, launch: { ...launchWithData.launch, cwd: "/tmp" } },
  ]);
  type McpFence = {
    runnerId: typeof f.home.runnerId;
    runnerBootId: ReturnType<typeof RunnerBootIdSchema.parse>;
    runnerConnectionId: ReturnType<typeof RunnerAuxiliaryStreamIdSchema.parse>;
  };
  const newFence = (runnerId: typeof f.home.runnerId): McpFence => ({
    runnerId,
    runnerBootId: RunnerBootIdSchema.parse(`rbt_${randomUUID()}`),
    runnerConnectionId: RunnerAuxiliaryStreamIdSchema.parse(`rax_${randomUUID()}`),
  });
  const fences = new Map<typeof f.home.runnerId, McpFence>([
    [f.home.runnerId, newFence(f.home.runnerId)],
    [otherRunnerId, newFence(otherRunnerId)],
  ]);
  const openSessions = new Map<typeof f.home.runnerId, Set<() => Promise<void>>>([
    [f.home.runnerId, new Set()],
    [otherRunnerId, new Set()],
  ]);
  const stopCalls = new Map<typeof f.home.runnerId, number>();
  const stopErrors = new Map<typeof f.home.runnerId, string[]>();
  const removedData: { runnerId: typeof f.home.runnerId; dataKey: string }[] = [];
  const errors: unknown[] = [];
  let publisher!: PluginPublisher;
  const server = new ServerPart({
    store: f.store,
    sources: {} as ServerSources,
    tunnels: new PluginTunnel({
      appConnection: () => undefined,
      syncApps: async () => {
        throw new Error("No HTTP");
      },
      requestApp: async () => {
        throw new Error("No HTTP");
      },
    }),
    computer: {
      withRunnerAdmission: async (_id, work) => work(),
      withDeviceAdmission: async (_id, work) => work(),
      requireAgentAccess: async () => {},
      mcpServerFence: (runnerId) => fences.get(runnerId),
      openMcpSession: async (input) => {
        const upstream = new McpServer(
          { name: "computer", version: "1" },
          { capabilities: { tools: {} } },
        );
        upstream.setRequestHandler(ListToolsRequestSchema, async () => ({
          tools: [{ name: "ping", description: input.runnerId, inputSchema: { type: "object" } }],
        }));
        const [toServer, toClient] = InMemoryTransport.createLinkedPair();
        await upstream.connect(toServer);
        await input.beforeHandoff?.();
        toClient.onmessage = input.onmessage;
        await toClient.start();
        const close = async () => {
          openSessions.get(input.runnerId)?.delete(close);
          await toClient.close();
          await upstream.close();
        };
        openSessions.get(input.runnerId)!.add(close);
        return {
          send: (message) => toClient.send(JSONRPCMessageSchema.parse(message)),
          close,
        };
      },
      stopMcpServer: async (runnerId, _serverId, fence) => {
        stopCalls.set(runnerId, (stopCalls.get(runnerId) ?? 0) + 1);
        const live = fences.get(runnerId);
        if (!live || (fence && live.runnerConnectionId !== fence.runnerConnectionId)) {
          const message = `offline or stale stream for ${runnerId}`;
          stopErrors.set(runnerId, [...(stopErrors.get(runnerId) ?? []), message]);
          throw new OpensteerError({
            code: "conflict",
            reason: "outcome_unknown",
            message: "The computer did not confirm the plugin server stopped.",
          });
        }
        const closing = [...(openSessions.get(runnerId) ?? [])];
        for (const close of closing) await close();
      },
      removePluginData: async (runnerId, dataKey) => {
        if (fences.has(runnerId)) removedData.push({ runnerId, dataKey });
      },
    },
    vault: new AesGcmSecretVault(
      new StaticEncryptionKeyProvider(new Map([[1, randomBytes(32)]]), 1),
    ),
    notices: { pluginChanged: () => {}, dataChanged: () => {} },
    agentHome: async () => f.home.agentHome,
    files: async () => {
      throw new Error("No files");
    },
    runnerForDevice: async (id) => (id === otherDeviceId ? otherRunnerId : f.home.runnerId),
    deviceId: async (id) => (id === otherRunnerId ? otherDeviceId : f.deviceId),
    reconciled: () => void publisher.finishRemovals(owner),
  });
  test.onTestFinished(() => server.close());
  publisher = publisherOver(f, server, { errors });

  await server.install({
    owner,
    pluginId,
    deviceId: otherDeviceId,
    command: {
      type: "plugins.server.install",
      pluginId,
      deviceId: otherDeviceId,
      idempotencyKey: "install-other",
    },
  });
  await server.start({
    owner,
    pluginId,
    installationId: pluginId,
    command: {
      type: "plugins.server.start",
      deviceId: f.deviceId,
      pluginId,
      idempotencyKey: "start-home",
    },
  });
  const rows = (await f.store.list()).filter((r) => r.ownerId === owner && r.pluginId === pluginId);
  expect(rows).toHaveLength(2);
  for (const row of rows) {
    expect(openSessions.get(row.computerId)?.size).toBe(1);
    expect(await f.store.attempts({ pluginId: row.installationId })).toHaveLength(1);
  }
  return {
    f,
    owner,
    pluginId,
    server,
    publisher,
    fences,
    newFence,
    openSessions,
    stopCalls,
    stopErrors,
    removedData,
    errors,
    rows,
  };
}

it("stops a removed launch plugin server and removes its data on both online computers", async (test) => {
  const { f, owner, pluginId, publisher, openSessions, removedData, errors, rows } =
    await twoRunningLaunchCopies(test);

  await publisher.remove({ owner }, removal(pluginId, "remove-two-online"));

  expect(errors).toEqual([]);
  for (const row of rows) {
    expect(openSessions.get(row.computerId)?.size).toBe(0);
    expect(await f.store.attempts({ pluginId: row.installationId })).toEqual([]);
    await vi.waitFor(() =>
      expect(removedData).toContainEqual({ runnerId: row.computerId, dataKey: "launch-data" }),
    );
  }
  expect(await pluginRows(f, pluginId)).toEqual([]);
});

it("stops a removed launch plugin server on an online computer while another is offline and finishes on reconnect", async (test) => {
  const {
    f,
    owner,
    pluginId,
    server,
    publisher,
    fences,
    newFence,
    openSessions,
    stopCalls,
    stopErrors,
    removedData,
    errors,
    rows,
  } = await twoRunningLaunchCopies(test);
  const [absentRow, awakeRow] = rows as [(typeof rows)[number], (typeof rows)[number]];
  const absent = absentRow.computerId;
  const awake = awakeRow.computerId;

  // Keep the offline computer first regardless of database scan order after markDeleting.
  const originalList = f.store.list.bind(f.store);
  vi.spyOn(f.store, "list").mockImplementation(async (computerId) => {
    const listed = await originalList(computerId);
    return computerId
      ? listed
      : [...listed].sort((a, b) =>
          a.computerId === absent ? -1 : b.computerId === absent ? 1 : 0,
        );
  });

  const oldFence = fences.get(absent)!;
  fences.delete(absent);
  await server.onRunnerDisconnected(absent, oldFence.runnerConnectionId);

  let removeError: unknown;
  try {
    await publisher.remove({ owner }, removal(pluginId, "remove-one-offline"));
  } catch (error) {
    removeError = error;
  }
  const detail = () =>
    JSON.stringify({
      removeError: removeError instanceof Error ? removeError.message : String(removeError),
      copies: Object.fromEntries(
        rows.map((row) => [
          row.computerId,
          {
            online: fences.has(row.computerId),
            openSessions: openSessions.get(row.computerId)?.size ?? 0,
            stopCalls: stopCalls.get(row.computerId) ?? 0,
            stopErrors: stopErrors.get(row.computerId) ?? [],
          },
        ]),
      ),
    });

  expect(removeError, detail()).toBeInstanceOf(OperationOutcomeUnknown);
  expect((removeError as Error).message, detail()).toBe(
    "The computer did not confirm the plugin server stopped.",
  );
  expect(openSessions.get(awake)?.size, detail()).toBe(0);
  expect(await f.store.attempts({ pluginId: awakeRow.installationId }), detail()).toEqual([]);
  await vi.waitFor(() =>
    expect(removedData, detail()).toContainEqual({ runnerId: awake, dataKey: "launch-data" }),
  );
  expect(await pluginRows(f, pluginId), detail()).toEqual([{ deleting: true }]);
  expect(await f.store.attempts({ pluginId: absentRow.installationId }), detail()).toHaveLength(1);

  fences.set(absent, newFence(absent));
  await server.connected(absent);

  await vi.waitFor(async () => expect(await pluginRows(f, pluginId), detail()).toEqual([]));
  expect(errors, detail()).toEqual([]);
  expect(openSessions.get(absent)?.size, detail()).toBe(0);
  expect(await f.store.attempts({ pluginId: absentRow.installationId }), detail()).toEqual([]);
  await vi.waitFor(() =>
    expect(removedData, detail()).toContainEqual({ runnerId: absent, dataKey: "launch-data" }),
  );

  await server.onDataRemoved(awake, "launch-data");
  await server.onDataRemoved(absent, "launch-data");
  expect(await queuedData(f), detail()).toEqual([]);
});

it("sweeps once more, not once for each reconnect, while a removal waits for a sleeping computer", async (test) => {
  const { f, owner, pluginId, server, publisher, fences, rows } =
    await twoRunningLaunchCopies(test);
  const [absent, awake] = rows.map((row) => row.computerId) as [
    (typeof rows)[number]["computerId"],
    (typeof rows)[number]["computerId"],
  ];
  const oldFence = fences.get(absent)!;
  fences.delete(absent);
  await server.onRunnerDisconnected(absent, oldFence.runnerConnectionId);
  await expect(
    publisher.remove({ owner }, removal(pluginId, "remove-one-asleep")),
  ).rejects.toBeInstanceOf(OperationOutcomeUnknown);

  const gate = Promise.withResolvers<void>();
  const remove = server.remove.bind(server);
  const removes = vi.spyOn(server, "remove").mockImplementation(async (input) => {
    await gate.promise;
    await remove(input);
  });
  await server.connected(awake);
  await vi.waitFor(() => expect(removes).toHaveBeenCalledTimes(1));
  for (let reconnect = 0; reconnect < 8; reconnect++) await server.connected(awake);
  const last = publisher.finishRemovals(owner);
  gate.resolve();
  await last;

  expect(removes).toHaveBeenCalledTimes(2);
  expect(await pluginRows(f, pluginId)).toEqual([{ deleting: true }]);
});

it("does nothing more for a plugin whose removal finished while a sweep waited behind it", async (test) => {
  const f = await fixture(test);
  const owner = f.home.userId;
  const { pluginId } = await f.first();
  const reached = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const removed = vi.fn(async () => {
    reached.resolve();
    await gate.promise;
  });
  const publisher = publisherOver(f, f.part, { removed });
  const removing = publisher.remove({ owner }, removal(pluginId, "remove-before-sweep"));
  await Promise.race([reached.promise, removing]);

  // The sweep still finds the plugin hidden, and waits for the removal at work.
  const deleting = vi.spyOn(f.plugins, "deleting");
  const sweep = publisher.finishRemovals(owner);
  expect(await deleting.mock.results[0]!.value).toEqual([pluginId]);
  gate.resolve();
  await removing;
  await sweep;

  expect(removed).toHaveBeenCalledTimes(1);
  expect(await pluginRows(f, pluginId)).toEqual([]);
});

it("queues a removed copy's data once, however often its computer connects while another is away", async (test) => {
  const { f, owner, pluginId, server, publisher, fences, removedData, rows } =
    await twoRunningLaunchCopies(test);
  const absent = rows[0]!.computerId;
  const awake = rows[1]!.computerId;
  const oldFence = fences.get(absent)!;
  fences.delete(absent);
  await server.onRunnerDisconnected(absent, oldFence.runnerConnectionId);
  await expect(
    publisher.remove({ owner }, removal(pluginId, "remove-data-once")),
  ).rejects.toBeInstanceOf(OperationOutcomeUnknown);
  await vi.waitFor(() =>
    expect(removedData).toContainEqual({ runnerId: awake, dataKey: "launch-data" }),
  );
  await server.onDataRemoved(awake, "launch-data");

  // Another plugin may keep its data under that key by now.
  await server.connected(awake);
  await publisher.finishRemovals(owner);

  expect(await queuedData(f)).toEqual([]);
  expect(await pluginRows(f, pluginId)).toEqual([{ deleting: true }]);
});

it("keeps data another plugin uses, and data on a computer that hasn't confirmed its stop, while a removal waits", async (test) => {
  const { f, owner, pluginId, server, publisher, fences, newFence, removedData, rows } =
    await twoRunningLaunchCopies(test);
  const awake = f.home.runnerId;
  const absent = rows.find((row) => row.computerId !== awake)!.computerId;
  const other = await versioned(f, [launchWithData]);
  const oldFence = fences.get(absent)!;
  fences.delete(absent);
  await server.onRunnerDisconnected(absent, oldFence.runnerConnectionId);
  // Left by a plugin removed earlier, and held back since by the one that still ran there.
  await withPersonalTransaction(f.database, (tx) =>
    f.store.queueDataRemoval(tx, absent, "launch-data"),
  );

  await expect(
    publisher.remove({ owner }, removal(pluginId, "remove-shared-data")),
  ).rejects.toBeInstanceOf(OperationOutcomeUnknown);
  expect(await f.store.pendingDataRemovals()).toEqual([]);

  fences.set(absent, newFence(absent));
  await server.connected(absent);
  await vi.waitFor(async () => expect(await pluginRows(f, pluginId)).toEqual([]));
  await vi.waitFor(() =>
    expect(removedData).toContainEqual({ runnerId: absent, dataKey: "launch-data" }),
  );
  expect(removedData).not.toContainEqual({ runnerId: awake, dataKey: "launch-data" });
  expect(await pluginRows(f, other)).toEqual([{ deleting: false }]);
});
