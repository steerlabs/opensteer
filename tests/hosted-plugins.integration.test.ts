import { createHash, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ControlPlaneAccountIdSchema,
  hostPublishTokenPath,
  type HostedAppSummary,
} from "../packages/control-plane-protocol/src/index.js";
import {
  createId,
  DeploymentIdSchema,
  type AgentGrant,
  type AppId,
  type ComputerFolder,
  type UserId,
} from "../packages/core/src/index.js";
import {
  AgentConnectionStore,
  PluginHostingStore,
  PluginStore,
  type DatabaseSchema,
} from "../packages/database/src/index.js";
import {
  cloneTestDatabase,
  ownTestDatabaseProducer,
} from "../packages/database/src/test-database.test-support.js";
import { commitPersonalMutation } from "../packages/database/src/personal-mutation.js";
import { personalComputerGrant } from "../packages/database/src/runner-store.js";
import {
  describeStore,
  enrollTestRunner,
  type StoreFixture,
} from "../packages/database/src/store.integration.test-support.js";
import { extractAppArchive } from "../packages/shared/src/appArchive.js";
import { sql, type Kysely } from "kysely";
import { afterAll, beforeAll, expect, vi } from "vitest";
import type { AdministrationService } from "../apps/host/src/administration/administration-service.js";
import { OperationOutcomeUnknown } from "../apps/host/src/agent-work/agent-work-service.js";
import { HostedAppsClient } from "../apps/host/src/plugins/hosted-apps-client.js";
import { PagesPart } from "../apps/host/src/plugins/parts/pages-part.js";
import { collectAppSources } from "../apps/host/src/plugins/parts/server-source.js";
import { PluginHosting } from "../apps/host/src/plugins/plugin-hosting.js";
import {
  PagePlugins,
  seedServerPlugin,
} from "../apps/host/src/plugins/plugin-publish.test-support.js";
import {
  PluginPublisher,
  type PluginPublisherOptions,
} from "../apps/host/src/plugins/plugin-publisher.js";
import { agentCommandDoor, agentCommandRegistry } from "../apps/host/src/commands/agent-door.js";
import { dispatchCommand } from "../apps/host/src/commands/dispatch.js";
import {
  PluginOwnerApi,
  type PluginOwnerApiOptions,
} from "../apps/host/src/plugins/plugin-owner-api.js";
import { stopPluginServerAttempt } from "../apps/host/src/runtime/plugin-server-stopper.js";
import { MemoryHostedAppBuilder } from "../apps/hosted-apps/src/builder/builder.js";
import { HostedAppSecretCipher } from "../apps/hosted-apps/src/crypto/cipher.js";
import { PublishTokenVerifier } from "../apps/hosted-apps/src/crypto/publish-token.js";
import {
  HostedAppsPublishingBridge,
  registerHostedAppPublishTokenRoute,
} from "../apps/control-plane/src/hosted-apps/publish-token.js";
import type { HostAuthority } from "../apps/control-plane/src/database/store.js";
import Fastify, { type FastifyInstance } from "fastify";
import {
  createHostedAppsDatabase,
  MemoryHostedAppsEventBus,
} from "../apps/hosted-apps/src/database/connection.js";
import { migrateHostedAppsDatabase } from "../apps/hosted-apps/src/database/migrations.js";
import { HostedAppsStore } from "../apps/hosted-apps/src/database/store.js";
import { MemoryHostedAppRuntime } from "../apps/hosted-apps/src/runtime/fly-runtime.js";
import { createHostedAppsServer } from "../apps/hosted-apps/src/server.js";
import { MemoryObjectStorage } from "../apps/hosted-apps/src/storage/object-storage.js";
import { HostedAppsWorker } from "../apps/hosted-apps/src/worker/worker.js";

/**
 * Stage 4 end to end: the Host's real hosted client, plugin hosting, publisher, plugin command door
 * and Disconnect stopper, against the real `apps/hosted-apps` service in process. Each publish is one
 * durable attempt, named by its operation ID, that ends only on the service's word about it.
 */

/** The real Account side, in process: it issues the Home's publish tokens and serves their key. */
let account: FastifyInstance;
let issuer: string;
const publishHost = "publish.opensteerapp.test";
const hostedAppsDomain = "opensteerapp.test";
const keys = generateKeyPairSync("ed25519", {
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});
const edgeKey = randomBytes(32).toString("base64url");
const envKey = randomBytes(32).toString("base64url");

let cloudDatabase: ReturnType<typeof createHostedAppsDatabase>;
let closeCloudDatabase: () => Promise<void>;
let dropCloudDatabase: () => Promise<void>;
let upstream: http.Server;
let upstreamPort: number;

beforeAll(async () => {
  // Listen first, so the Account knows the origin it issues as before its routes exist.
  const accountServer = http.createServer();
  await new Promise<void>((resolve) => accountServer.listen(0, "127.0.0.1", resolve));
  issuer = `http://127.0.0.1:${(accountServer.address() as AddressInfo).port}`;
  account = Fastify({
    serverFactory: (handler) => accountServer.on("request", handler),
  });
  const authority = {
    deploymentId: DeploymentIdSchema.parse(`dep_${randomUUID()}`),
    ownerAccountId: ControlPlaneAccountIdSchema.parse(`acct_${randomUUID()}`),
  } as HostAuthority;
  registerHostedAppPublishTokenRoute(account, {
    store: { authenticateHostPublishCredential: async () => authority },
    bridge: new HostedAppsPublishingBridge({
      betaOnly: true,
      publishApiUrl: `http://${publishHost}`,
      hostedAppsDomain,
      issuer,
      tokenSigningKeyPem: keys.privateKey,
      maxAppsPerAccount: 20,
    }),
  });
  await account.ready();
  const fixture = await cloneTestDatabase("host");
  dropCloudDatabase = fixture.drop;
  const producer = await ownTestDatabaseProducer(fixture.url, async () => {
    const database = createHostedAppsDatabase({ connectionString: fixture.url, maxConnections: 5 });
    return { database, close: () => database.close() };
  });
  cloudDatabase = producer.database;
  closeCloudDatabase = producer.close;
  await migrateHostedAppsDatabase(cloudDatabase.database);
  upstream = http.createServer((request, response) => {
    response.writeHead(200, { "content-type": "text/plain" });
    response.end(`upstream:${request.url}`);
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  upstreamPort = (upstream.address() as AddressInfo).port;
});

afterAll(async () => {
  await account?.close();
  account?.server.close();
  await new Promise<void>((resolve) => upstream?.close(() => resolve()));
  await closeCloudDatabase?.();
  await dropCloudDatabase?.();
});

/** An Agent home folder the Host reads through its file port; edits show on the next read. */
function folderFiles(tree: Record<string, string>) {
  const children = (parentKey: string) => {
    const prefix = parentKey ? `${parentKey}/` : "";
    const names = new Map<string, "file" | "directory">();
    for (const path of Object.keys(tree)) {
      if (!path.startsWith(prefix)) continue;
      const [name, ...rest] = path.slice(prefix.length).split("/");
      names.set(name!, rest.length ? "directory" : "file");
    }
    return names;
  };
  return {
    list: vi.fn(async (input: { parentKey: string }) => ({
      parentKey: input.parentKey,
      rootScope: "scope_1",
      revision: "rev_1",
      cursor: null,
      entries: [...children(input.parentKey)].map(([name, kind]) => {
        const key = input.parentKey ? `${input.parentKey}/${name}` : name;
        return {
          key,
          name,
          kind,
          executable: false,
          hidden: name.startsWith("."),
          mode: kind === "file" ? 0o644 : 0o755,
          revision: `scope_1:${key}:${tree[key] ?? ""}`,
          sizeBytes: kind === "file" ? Buffer.byteLength(tree[key]!, "utf8") : 0,
          modifiedAt: "2026-12-03T00:00:00.000Z",
        };
      }),
    })),
    download: vi.fn(async (key: string) => {
      const content = tree[key];
      return content === undefined
        ? new Response("not found", { status: 404 })
        : new Response(content, { status: 200 });
    }),
  };
}

function edgeRequest(
  port: number,
  path: string,
  headers: Record<string, string>,
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const request = http.request({ host: "127.0.0.1", port, path, headers }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () =>
        resolve({
          status: response.statusCode ?? 0,
          headers: response.headers,
          body: Buffer.concat(chunks).toString("utf8"),
        }),
      );
    });
    request.on("error", reject);
    request.end();
  });
}

type Gate = { readonly reached: Promise<void>; readonly release: () => void };
function gate(): Gate & { arrive(): void; readonly opened: Promise<void> } {
  let arrive!: () => void;
  let release!: () => void;
  const reached = new Promise<void>((resolve) => (arrive = resolve));
  const opened = new Promise<void>((resolve) => (release = resolve));
  return { reached, opened, arrive, release };
}

describeStore("hosted plugins, end to end (Host + hosted-apps)", (it) => {
  async function harness(
    storeFixture: StoreFixture,
    options: { readonly onBuild?: (input: { signal?: AbortSignal }) => Promise<void> } = {},
  ) {
    const { store: opensteer } = storeFixture;
    const database = storeFixture.database as unknown as Kysely<DatabaseSchema>;
    const f = await storeFixture.startRunFixture("hosted-plugins");
    const ownerId: UserId = f.userId;
    const agentHome: ComputerFolder = f.agentHome;
    const dataDirectory = await mkdtemp(join(tmpdir(), "opensteer-hosted-plugins-"));

    // The cloud: the hosted-apps service, its worker, storage, builder and runtime.
    const eventBus = new MemoryHostedAppsEventBus();
    const storage = new MemoryObjectStorage();
    const cloudStore = new HostedAppsStore(cloudDatabase.database, {
      edgeCipher: new HostedAppSecretCipher(edgeKey, "opensteer-hosted-app-edge-v1"),
      envCipher: new HostedAppSecretCipher(envKey, "opensteer-hosted-app-env-v1"),
      eventBus,
      hostedAppsDomain,
      hostedAppsScheme: "http",
      unsharedGraceDays: 7,
    });
    const builder = new MemoryHostedAppBuilder(
      options.onBuild ? { onBuild: options.onBuild } : undefined,
    );
    const runtime = new MemoryHostedAppRuntime({
      upstreamUrlForApp: () => `http://127.0.0.1:${upstreamPort}`,
    });
    const worker = new HostedAppsWorker({
      store: cloudStore,
      storage,
      builder,
      runtime,
      eventBus,
      pollIntervalMs: 60_000,
      reconcileIntervalMs: 60_000,
    });
    worker.start();
    const server = await createHostedAppsServer({
      role: "all",
      store: cloudStore,
      storage,
      hostedAppsDomain,
      publishHost,
      secureCookies: false,
      eventBus,
      // The publisher knows only the Account's origin and fetches its key from there.
      tokenVerifier: new PublishTokenVerifier({ issuer }),
      runtime,
      worker,
    });
    await server.app.listen({ host: "127.0.0.1", port: 0 });
    const edgePort = (server.app.server.address() as AddressInfo).port;
    // Every request the Home sends to the cloud, in order. A hook may hold or cut one.
    const traffic: string[] = [];
    let hook:
      | ((request: {
          method: string;
          path: string;
        }) => Promise<"cut-answer" | void> | "cut-answer" | void)
      | undefined;
    const fetchShim: typeof fetch = async (input, init) => {
      const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
      const method = init?.method ?? "GET";
      if (url.href === new URL(hostPublishTokenPath, issuer).href) return fetch(input, init);
      const path = `${url.pathname}${url.search}`;
      traffic.push(`${method} ${url.host === publishHost ? path : "upload"}`);
      const signal = init?.signal ?? undefined;
      const held = hook?.({ method, path: url.host === publishHost ? path : "upload" });
      const action = await (signal
        ? Promise.race([
            held,
            new Promise<never>((_, reject) =>
              signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true }),
            ),
          ])
        : held);
      if (url.host !== publishHost) {
        // The presigned archive upload goes straight to object storage.
        const [, bucket, ...key] = url.pathname.split("/");
        expect(bucket).toBe("archives");
        await storage.put(
          decodeURIComponent(key.join("/")),
          new Uint8Array(init!.body as Uint8Array),
        );
        return new Response(null, { status: 200 });
      }
      const answer = await server.app.inject({
        url: path,
        method: method as "GET",
        headers: {
          host: publishHost,
          ...(init?.headers as Record<string, string>),
        },
        ...(typeof init?.body === "string" ? { payload: init.body } : {}),
      });
      if (action === "cut-answer") throw new TypeError("fetch failed: socket hang up");
      return new Response(answer.body, { status: answer.statusCode });
    };
    // The Home's account link: signing out takes it away.
    let signedIn = true;
    const hostedApps = new HostedAppsClient({
      releaseTrack: "beta",
      accountLink: async () =>
        signedIn ? { issuer, hostCredential: "host-credential-0123456789abcdef" } : null,
      fetch: fetchShim,
    });

    // The Home: its plugin registry, hosting, publisher, owner API and the agent command door.
    const pluginStore = new PluginStore(database);
    const hostingStore = new PluginHostingStore(database);
    const pagePlugins = new PagePlugins(database);
    const tree: Record<string, string> = {};
    const files = folderFiles(tree);
    type Files = ConstructorParameters<typeof PagesPart>[0]["files"];
    const pagesPart = new PagesPart({ dataDirectory, files: files as unknown as Files });
    const makeHosting = () =>
      new PluginHosting({
        dataDirectory,
        plugins: pluginStore,
        hosting: hostingStore,
        pages: pagesPart,
        collectSources: ({ agentHome, folder }) =>
          collectAppSources({ files: files as unknown as Files, agentHome, folder }),
        agentHome: async () => agentHome,
        changed: () => undefined,
        hostedApps,
      });
    let hosting = makeHosting();
    // No Runner answers in this Home: the publisher's server steps are never reached by a page
    // plugin's removal or by a publish with no server part, which is all it does here.
    const publisher = (sandbox = {} as PluginPublisherOptions["sandbox"]) =>
      new PluginPublisher({
        database,
        plugins: pluginStore,
        pages: pagesPart,
        sandbox,
        server: {
          remove: async () => {},
          deliverDataRemovals: async () => {},
        } as unknown as PluginPublisherOptions["server"],
        hosting,
        agentHome: async () => agentHome,
        deviceRunner: async () => f.runnerId,
        revoked: () => {},
        changed: () => {},
        onError: (error) => {
          throw error;
        },
      });
    const plugins = () =>
      new PluginOwnerApi({
        plugins: pluginStore,
        hosting,
        publisher: publisher(),
        changed: () => {},
      } as unknown as PluginOwnerApiOptions);
    const connections = new AgentConnectionStore(database);
    const agent = async (grant: AgentGrant = { scope: "everything" }) => {
      const connection = await connections.create({
        userId: ownerId,
        label: "Publisher",
        clientName: "Publisher",
        accessMode: "full-access",
        resource: "http://localhost/mcp",
        expiresAt: new Date(Date.now() + 60 * 60_000),
        grant,
      });
      await connections.connect(connection.id, { accessHash: `hash-${randomUUID()}` });
      const caller = {
        kind: "connection" as const,
        key: `connection:${connection.id}`,
        connectionId: connection.id,
        userId: ownerId,
        grant,
        grantRevision: 1,
        accessMode: "full-access" as const,
      };
      const door = agentCommandDoor({
        database,
        registry: agentCommandRegistry({
          administration: {} as AdministrationService,
          plugins: plugins(),
        }),
        secretDigestKey: Buffer.alloc(32),
      });
      return {
        id: connection.id,
        /**
         * Marks a plugin as this agent's own publication, as its direct session's publish
         * records it: the plugin is then in the connection's lineage.
         */
        async owns(pluginId: string) {
          await database
            .updateTable("plugins")
            .set({ originConnectionId: connection.id })
            .where("id", "=", pluginId)
            .execute();
        },
        send: (command: Parameters<typeof dispatchCommand>[1]) =>
          dispatchCommand(caller, command, door),
        /** What the door answers: its status, or the code it refused with. */
        answer: (command: Parameters<typeof dispatchCommand>[1]) =>
          dispatchCommand(caller, command, door).then(
            (outcome) => (outcome as { status: string }).status,
            (error: { code?: string }) =>
              error instanceof OperationOutcomeUnknown ? "unknown" : (error.code ?? "error"),
          ),
        updateGrant: (grant: AgentGrant) =>
          connections.update(ownerId, {
            connectionId: connection.id,
            expectedRevision: caller.grantRevision,
            grant,
            accessMode: "approval-required",
          }),
        /** Sends a publish and answers its attempt's operation ID. */
        async publish(command: Parameters<typeof dispatchCommand>[1]) {
          const outcome = await dispatchCommand(caller, command, door);
          expect(outcome).toMatchObject({ status: "done" });
          return (outcome as { output: { operationId: string; version: number } }).output;
        },
        /** Disconnect: the person ends the connection and the Home drives its stops. */
        async disconnect() {
          await connections.revoke(ownerId, connection.id);
          return drive(connection.id);
        },
      };
    };
    /** Drives Disconnect's cleanup until the connection settles; answers how many passes it took. */
    const drive = async (connectionId: string) => {
      let passes = 0;
      const failures: unknown[] = [];
      await vi.waitFor(
        async () => {
          passes += 1;
          const cleanup = await opensteer.driveConnectionCleanups({
            stopper: {
              stop: (attempt) =>
                attempt.kind === "plugin-server"
                  ? stopPluginServerAttempt(database, attempt.id, hosting, {
                      stopConnectionServer: async () => "ended",
                    })
                  : Promise.resolve(undefined),
            },
          });
          failures.push(...cleanup.failures);
          expect(cleanup.settled).toContain(connectionId);
        },
        { timeout: 20_000, interval: 100 },
      );
      expect(failures).toEqual([]);
      return passes - 1;
    };

    const start = (folder: string, computerId = agentHome.computerId, snapshotDigest?: string) =>
      ({
        kind: "start",
        spec: {
          folder: { computerId: agentHome.computerId, path: `${agentHome.path}/${folder}` },
          command: "python3 server.py",
          ...(snapshotDigest ? { snapshotDigest } : {}),
        },
        computerId,
      }) as const;
    /**
     * A version of a server plugin that runs in place from an Agent home folder and serves the
     * plugin's page, committed as a publish commits it.
     */
    const serverCommit = async (
      name: string,
      folder: string,
      pluginId?: string,
      placement = start(folder),
    ) =>
      (await seedServerPlugin(database, {
        ownerId,
        runnerId: placement.computerId,
        name,
        ...(pluginId ? { pluginId } : {}),
        descriptor: { kind: placement.kind, spec: placement.spec },
        pageSource: "server",
        threadId: f.thread.id,
        runId: f.run.id,
      })) as AppId;
    const serverPlugin = async (name: string, source: Record<string, string>) => {
      const folder = name.toLowerCase().replaceAll(" ", "-");
      for (const [path, content] of Object.entries(source)) tree[`${folder}/${path}`] = content;
      return { pluginId: await serverCommit(name, folder), folder };
    };
    /** The server plugin's next version, published in place from its folder as it is now. */
    const serverVersion = async (pluginId: AppId, folder: string) => {
      await serverCommit(folder, folder, pluginId);
    };
    /** The move, as placement commits it: a new version that runs a snapshot on `computerId`. */
    const moveServer = async (
      pluginId: AppId,
      name: string,
      folder: string,
      computerId: typeof agentHome.computerId,
      snapshotDigest: string,
    ) => {
      await serverCommit(name, folder, pluginId, start(folder, computerId, snapshotDigest));
    };
    /** A static page plugin: each call publishes its next version. */
    const pageVersion = async (name: string, html: string, pluginId?: AppId) => {
      const bytes = Buffer.from(html, "utf8");
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      await mkdir(join(dataDirectory, "apps"), { recursive: true });
      await writeFile(join(dataDirectory, "apps", sha256), bytes);
      const committed = await pagePlugins.commit({
        scope: { threadId: f.thread.id, runId: f.run.id, userId: ownerId },
        ...(pluginId ? { appId: pluginId } : {}),
        name,
        publishKey: `page:${randomUUID()}`,
        html: { sha256, sizeBytes: bytes.byteLength },
      });
      return committed.appId as AppId;
    };
    /** What the person's own detail of the plugin shows: its cloud copy and who it is shared with. */
    const read = async (pluginId: string) => {
      const record = await pluginStore.get(ownerId, pluginId);
      if (!record?.version) throw new Error("Missing the plugin");
      return hosting.detail(ownerId, {
        id: record.id,
        hosted: record.hosted,
        pageSource: record.version.pageSource,
      });
    };
    const attempts = (pluginId: string) =>
      database
        .selectFrom("pluginServerAttempts")
        .selectAll()
        .where("backend", "=", "hosted")
        .where("resourceId", "=", pluginId)
        .orderBy("createdAt")
        .execute();
    const cloud = async (pluginId: string): Promise<HostedAppSummary | null> =>
      hostedApps.get(pluginId as AppId).catch(() => null);
    const settledAttempt = async (id: string) =>
      vi.waitFor(
        async () => {
          const row = await database
            .selectFrom("pluginServerAttempts")
            .selectAll()
            .where("id", "=", id)
            .executeTakeFirstOrThrow();
          expect(row.terminalEvidenceAt).toBeInstanceOf(Date);
          return row;
        },
        { timeout: 20_000, interval: 100 },
      );
    /**
     * The Home brings shared apps to their active versions, as it does on each plugin change, and
     * answers the app's newest attempt once it settles.
     */
    const follow = async (pluginId: string) => {
      hosting.followShared();
      for (;;) {
        await hosting.followed();
        const latest = (await attempts(pluginId)).at(-1)!;
        const settled = await settledAttempt(latest.id);
        // A settlement follows again: done once it started nothing more.
        await hosting.followed();
        if ((await attempts(pluginId)).at(-1)!.id === latest.id) return settled;
      }
    };
    /** Opens a share link anonymously, as a visitor with no account would. */
    const visit = async (pluginId: AppId, path = "/") => {
      await hosting.grantAccess(
        { kind: "person", ownerId },
        {
          type: "plugins.share.grant",
          idempotencyKey: randomUUID(),
          pluginId,
          kind: "link",
        },
      );
      const entries = (await read(pluginId)).share!.entries;
      const link = new URL(entries.at(-1)!.link!);
      const redeem = await edgeRequest(edgePort, `${link.pathname}${link.search}`, {
        host: link.host,
      });
      expect(redeem.status).toBe(303);
      const cookie = (redeem.headers["set-cookie"]?.[0] ?? "").split(";")[0]!;
      return (next = path) => edgeRequest(edgePort, next, { host: link.host, cookie });
    };

    /** Turns the Files switch of the computer Agent home is on. */
    const files_ = async (on: boolean) => {
      const device = await database
        .selectFrom("deviceDrivers")
        .select("deviceId")
        .where("runnerId", "=", agentHome.computerId)
        .where("role", "=", "self")
        .executeTakeFirstOrThrow();
      await database
        .updateTable("devices")
        .set((eb) => ({
          accessPolicy: sql`jsonb_set(${eb.ref("accessPolicy")}::jsonb, '{reach}', ${JSON.stringify(
            on ? "owner" : "nobody",
          )}::jsonb)` as never,
        }))
        .where("id", "=", device.deviceId)
        .execute();
    };
    /** Another of the person's computers. */
    const secondComputer = async () => {
      // A loopback Home admits another computer only with remote access on.
      await database
        .updateTable("personalRemoteAccess")
        .set({ mode: "private", routeOrigin: "https://home.example.test" })
        .execute();
      const runnerId = createId("runner");
      await enrollTestRunner(opensteer, {
        createdBy: ownerId,
        environmentId: createId("environment"),
        name: "Second computer",
        allowedModules: [...personalComputerGrant],
        runnerId,
        runnerKind: "local",
        tokenSuffix: `second-${randomUUID()}`,
      });
      return runnerId;
    };

    return {
      database,
      ownerId,
      tree,
      plugins: pluginStore,
      hostingStore,
      pages: pagePlugins,
      dataDirectory,
      agentHome,
      read,
      /** The person removes the plugin with every part. */
      remove: (pluginId: string) =>
        publisher().remove(
          { owner: ownerId },
          { type: "plugins.remove", idempotencyKey: randomUUID(), pluginId },
        ),
      /**
       * The person publishes a sandbox, with static pages when `pages` names their folder. The
       * engine's build is stood in for: it commits the version as the engine does, and the
       * sandbox has a page of its own (`ui/index.html`).
       */
      publishSandbox: (
        name: string,
        more: { pluginId?: string; pages?: string; pageSource?: "sandbox" | "pages" } = {},
      ) =>
        publisher({
          source: async () => ({ files: [], page: true }),
          install: async ({ commit }) => {
            await commitPersonalMutation(database, (tx) =>
              pluginStore.commitVersion(tx, {
                ...commit,
                namespace: name.toLowerCase(),
                sandbox: {
                  deploymentId: randomUUID(),
                  buildId: "build",
                  sourceCommit: "commit",
                  sourceRef: "source.json",
                  hasPage: true,
                },
                pageSource: commit.pageSource ?? null,
              }),
            );
            return { status: "installed" };
          },
          activate: async () => {},
          remove: async () => {},
        }).publish(
          { owner: ownerId },
          {
            type: "plugins.publish",
            idempotencyKey: randomUUID(),
            name,
            ...(more.pluginId ? { pluginId: more.pluginId } : {}),
            ...(more.pageSource ? { pageSource: more.pageSource } : {}),
            parts: {
              sandbox: { path: "sandbox" },
              ...(more.pages ? { pages: { path: more.pages } } : {}),
            },
          },
        ),
      /** A visitor with no account opens a share link for the first time. */
      redeem: (link: string) => {
        const { pathname, search, host } = new URL(link);
        return edgeRequest(edgePort, `${pathname}${search}`, { host });
      },
      moveServer,
      filesSwitch: files_,
      secondComputer,
      signOut() {
        signedIn = false;
      },
      signIn() {
        signedIn = true;
      },
      get hosting() {
        return hosting;
      },
      /** A Host that stopped: its jobs end where they are and a new one starts from the rows. */
      async restart() {
        await hosting.close();
        hosting = makeHosting();
        await hosting.resume();
        return hosting;
      },
      agent,
      serverPlugin,
      serverVersion,
      pageVersion,
      attempts,
      cloud,
      /** The cloud loses the plugin's record behind this Home's back. */
      forget: (pluginId: AppId) => hostedApps.remove(pluginId),
      settledAttempt,
      follow,
      visit,
      edgePort,
      traffic,
      storage,
      builder,
      runtime,
      worker,
      cloudStore,
      hostedApps,
      setHook(next: typeof hook) {
        hook = next;
      },
      async close() {
        await hosting.close();
        await worker.close();
        await server.close();
        await eventBus.close();
        await rm(dataDirectory, { recursive: true, force: true });
      },
    };
  }

  it("privately previews a draft, checks status, restarts and rolls back its exact image while keeping the link and disk", async ({
    storeFixture,
  }) => {
    const h = await harness(storeFixture);
    try {
      const { pluginId, folder } = await h.serverPlugin("Register", {
        "server.py": "print(1)",
        "data/live.sqlite": "private",
        "data/forms.csv": "private",
        ".env": "private",
        "admin.pem": "private",
        ".npmrc": "private",
      });
      const agent = await h.agent();
      await agent.owns(pluginId);
      const inspect = (options: {
        previewVersion?: number;
        operationId?: string;
        logs?: boolean;
        waitMs?: number;
      }) =>
        agent.send({
          type: "plugins.hosted.inspect",
          pluginId,
          idempotencyKey: randomUUID(),
          ...options,
        });
      const preview = await inspect({ previewVersion: 1 });
      expect(preview).toMatchObject({
        status: "done",
        output: {
          hosted: null,
          shared: false,
          preview: { kind: "server", sourceSha256: expect.any(String) },
        },
      });
      expect(h.traffic).toEqual([]);
      const digest = (preview as { output: { preview: { sourceSha256: string } } }).output.preview
        .sourceSha256;
      const deploy = {
        type: "plugins.hosted.deploy",
        pluginId,
        idempotencyKey: "original",
        persistentData: true,
        expectedSourceSha256: digest,
      } as const;
      h.tree[folder + "/server.py"] = "print(2)";
      expect(await agent.answer(deploy)).toBe("conflict");
      expect(h.traffic).toEqual([]);
      h.tree[folder + "/server.py"] = "print(1)";
      const first = await agent.publish({
        ...deploy,
        idempotencyKey: "one",
        env: { TOKEN: "private-api-value" },
      });
      const outcome = await inspect({ operationId: first.operationId, waitMs: 5000, logs: true });
      expect(outcome).toMatchObject({
        status: "done",
        output: {
          operation: { state: "succeeded", live: true, terminal: true },
          diagnostics: { health: "ready" },
          shared: false,
          hosted: { releases: { hasVolume: true, current: { sourceVersion: 1 } } },
        },
      });
      await h.settledAttempt(first.operationId);
      expect(h.builder.builds[0]?.files).toEqual(["server.py"]);
      const original = [...h.runtime.deployments.values()][0]!;
      const live = (await h.cloud(pluginId))!.releases!.current!;
      const exec = {
        type: "plugins.hosted.exec" as const,
        pluginId,
        expectedReleaseId: live.id,
        command: "python --version",
        timeoutSeconds: 10,
        idempotencyKey: randomUUID(),
      };
      const reader = await h.agent({
        scope: "selected",
        tasks: false,
        resources: [{ kind: "plugin", target: { kind: "installed", pluginId }, access: "read" }],
      });
      expect(await reader.answer(exec)).toBe("forbidden");
      const stranger = await h.agent({ scope: "selected", tasks: false, resources: [] });
      expect(await stranger.answer(exec)).toBe("not_found");
      const other = await h.agent();
      expect(await other.send(exec)).toMatchObject({ status: "ask", reason: "lineage" });
      expect(h.runtime.commands).toHaveLength(0);
      const run = h.runtime.exec.bind(h.runtime);
      vi.spyOn(h.runtime, "exec").mockImplementationOnce(async (input) => {
        await run(input);
        return {
          exitCode: 7,
          stdout: "private-api-value " + input.edgeSecret,
          stderr: "x".repeat(9000),
        };
      });
      const answer = await agent.send(exec);
      expect(answer).toMatchObject({
        status: "done",
        output: {
          type: "plugins.hosted.exec",
          releaseId: live.id,
          exitCode: 7,
          stdout: "[redacted] [redacted]",
          stderr: "x".repeat(8192),
          truncated: true,
        },
      });
      expect(h.runtime.commands[0]).toMatchObject({
        machineId: original.machineId,
        command: exec.command,
      });
      await agent.answer(exec);
      expect(h.runtime.commands).toHaveLength(1);
      original.logs = "secret private-api-value";
      const visit = await h.visit(pluginId);
      const report = await inspect({ logs: true });
      expect(JSON.stringify(report)).not.toMatch(
        /private-api-value|opensteer-share|edgeSecret|flyMachineId/u,
      );
      expect(JSON.stringify(report)).toContain("[redacted]");
      h.tree[folder + "/server.py"] = "print(2)";
      await h.serverVersion(pluginId, folder);
      const second = await agent.publish({
        type: "plugins.hosted.deploy",
        pluginId,
        idempotencyKey: "two",
        persistentData: true,
        env: { TOKEN: null },
      });
      expect((await h.settledAttempt(second.operationId)).outcome).toBe("live");
      const uploads = h.traffic.filter((t) => t === "PUT upload").length;
      // Even an in-place update retaining the Machine ID invalidates the old target.
      expect(await agent.answer({ ...exec, idempotencyKey: randomUUID() })).not.toBe("done");
      expect(h.runtime.commands).toHaveLength(1);
      // A restart ships the live release again: no build and no upload.
      const { current, previous } = (await h.cloud(pluginId))!.releases!;
      const restart = await agent.publish({
        type: "plugins.hosted.deploy",
        pluginId,
        idempotencyKey: "restart",
        version: 2,
        reuse: { id: current!.id, expectedCurrentId: current!.id },
      });
      expect((await h.settledAttempt(restart.operationId)).outcome).toBe("live");
      expect((await visit("/")).status).toBe(200);
      await h.worker.reconcileOnce();
      // A shared link shows the active version, so another version is made active, not shipped.
      expect(
        await agent.answer({
          type: "plugins.hosted.deploy",
          pluginId,
          idempotencyKey: "previous",
          version: previous!.sourceVersion,
          reuse: { id: previous!.id, expectedCurrentId: current!.id },
        }),
      ).toBe("conflict");
      // Making version 1 active again rolls the link back to its exact image and disk.
      await h.pages.rollback(h.ownerId, pluginId, 1);
      expect((await h.follow(pluginId)).outcome).toBe("live");
      expect((await visit("/")).status).toBe(200);
      await h.worker.reconcileOnce();
      expect(h.builder.builds).toHaveLength(2);
      expect(h.traffic.filter((t) => t === "PUT upload")).toHaveLength(uploads);
      const rolled = [...h.runtime.deployments.values()][0]!;
      expect(rolled.imageRef).toBe(original.imageRef);
      expect(rolled.volumeId).toBe(original.volumeId);
      expect(rolled.input.env).toEqual({});
      expect(JSON.stringify(await inspect({ logs: true }))).not.toContain("private-api-value");
      expect(rolled.input.edgeSecret).not.toBe(original.input.edgeSecret);
      expect((await h.cloud(pluginId))?.live?.sourceVersion).toBe(1);
      expect((await h.plugins.get(h.ownerId, pluginId))?.version?.version).toBe(1);
      expect(await inspect({ operationId: second.operationId })).toMatchObject({
        output: { operation: { state: "succeeded", live: false } },
      });
      // Revocation during a slow command withholds its result as well as future access.
      const releaseId = (await h.cloud(pluginId))!.releases!.current!.id;
      vi.mocked(h.runtime.exec).mockImplementationOnce(async () => {
        await agent.updateGrant({ scope: "selected", tasks: false, resources: [] });
        return { exitCode: 0, stdout: "private output", stderr: "" };
      });
      const maintenance = { ...exec, expectedReleaseId: releaseId, idempotencyKey: randomUUID() };
      expect(await agent.answer(maintenance)).not.toBe("done");
      const count = vi.mocked(h.runtime.exec).mock.calls.length;
      expect(await agent.answer({ ...maintenance, idempotencyKey: randomUUID() })).not.toBe("done");
      expect(h.runtime.exec).toHaveBeenCalledTimes(count);
    } finally {
      await h.close();
    }
  }, 30000);

  it("promotes exactly a successful private preview without touching the live app or rebuilding", async ({
    storeFixture,
  }) => {
    const h = await harness(storeFixture);
    try {
      const { pluginId, folder } = await h.serverPlugin("Private", { "server.py": "print(1)" });
      const agent = await h.agent();
      await agent.owns(pluginId);
      const publish = (
        key: string,
        version: number,
        fields: { previewOnly?: string; fromPreview?: string } = {},
      ) =>
        agent.publish({
          type: "plugins.hosted.deploy",
          pluginId,
          idempotencyKey: key,
          version,
          ...fields,
        });
      const preview = await publish("check", 1, { previewOnly: "python check.py" });
      expect(await h.settledAttempt(preview.operationId)).toMatchObject({
        previewVerifiedAt: expect.any(Date),
        outcome: null,
      });
      expect(h.runtime.deployments.size).toBe(0);
      expect((await h.cloud(pluginId))!.live).toBeNull();
      expect(h.builder.builds[0]!.input.previewCommand).toBe("python check.py");
      expect(
        await agent.send({
          type: "plugins.hosted.inspect",
          pluginId,
          idempotencyKey: randomUUID(),
          operationId: preview.operationId,
        }),
      ).toMatchObject({
        output: {
          shared: false,
          operation: { terminal: true, live: false, previewOnly: true, state: "succeeded" },
        },
      });
      await h.worker.reconcileOnce();
      const live = await publish("promote", 1, { fromPreview: preview.operationId });
      expect((await h.settledAttempt(live.operationId)).outcome).toBe("live");
      expect(h.builder.builds).toHaveLength(1);
      expect(h.traffic.filter((line) => line === "PUT upload")).toHaveLength(1);
      const visit = await h.visit(pluginId);
      const original = [...h.runtime.deployments.values()][0]!;
      h.tree[folder + "/server.py"] = "print(2)";
      await h.serverVersion(pluginId, folder);
      vi.spyOn(h.builder, "build").mockRejectedValueOnce(new Error("preview assertion failed"));
      const failed = await publish("bad", 2, { previewOnly: "exit 7" });
      expect((await h.settledAttempt(failed.operationId)).outcome).toBe("failed");
      expect((await visit("/")).status).toBe(200);
      expect([...h.runtime.deployments.values()][0]).toBe(original);
      expect((await h.cloud(pluginId))!.live!.sourceVersion).toBe(1);
    } finally {
      await h.close();
    }
  }, 30000);

  it("ships one pinned version through the command door, replays one operation exactly, redacts env and serves anonymous HTTP", async ({
    storeFixture,
  }) => {
    const h = await harness(storeFixture);
    try {
      const { pluginId, folder } = await h.serverPlugin("Tracker", {
        "server.py": "print('one')\n",
        "data/seed.json": "{}",
      });
      const agent = await h.agent();
      // Another agent's plugin is not this agent's to put in the cloud: the person is asked.
      expect(
        await agent.send({ type: "plugins.hosted.deploy", idempotencyKey: "not-mine", pluginId }),
      ).toMatchObject({ status: "ask", reason: "lineage" });
      expect(await h.attempts(pluginId)).toEqual([]);
      await agent.owns(pluginId);
      // The attempt is written before the cloud hears anything of this publish.
      h.setHook(async ({ method, path }) => {
        if (method === "PUT" && path === `/v1/apps/${pluginId}`)
          expect(
            (await h.attempts(pluginId)).filter((attempt) => !attempt.terminalEvidenceAt),
          ).toHaveLength(1);
      });
      const command = {
        type: "plugins.hosted.deploy" as const,
        idempotencyKey: "publish-tracker",
        pluginId,
        env: { API_TOKEN: "tok-secret-value-1" },
      };
      const sent = await agent.send(command);
      expect(sent).toMatchObject({
        status: "done",
        output: { type: "plugins.hosted.deploy", version: 1, operationId: expect.any(String) },
      });
      const operationId = (sent as unknown as { output: { operationId: string } }).output
        .operationId;
      const [attempt] = await h.attempts(pluginId);
      expect(attempt).toMatchObject({
        id: operationId,
        connectionId: agent.id,
        admittedGrantRevision: 1,
        generation: 1,
        runnerId: null,
      });
      const live = await h.settledAttempt(operationId);
      expect(live.outcome).toBe("live");
      const summary = (await h.cloud(pluginId))!;
      expect(summary.live).toMatchObject({
        sourceVersion: 1,
        operationId,
        sourceSha256: attempt!.sourceDigest,
      });
      expect(summary.envKeys).toEqual(["API_TOKEN"]);
      const pinned = await h.database
        .selectFrom("pluginHostedSources")
        .selectAll()
        .where("pluginId", "=", pluginId)
        .executeTakeFirstOrThrow();
      expect(pinned).toMatchObject({
        version: 1,
        kind: "server",
        archiveSha256: attempt!.sourceDigest,
      });

      // The same command again is the same attempt: nothing is registered, uploaded or deployed.
      const before = h.traffic.length;
      expect(await agent.send(command)).toMatchObject({ status: "done", output: { operationId } });
      expect(h.traffic.slice(before).filter((line) => !line.startsWith("GET"))).toEqual([]);
      // The person asking twice with one key is one attempt too.
      const key = randomUUID();
      const person = { kind: "person", ownerId: h.ownerId } as const;
      const uploads = () => h.traffic.filter((line) => line === "PUT upload").length;
      const uploadsBefore = uploads();
      const first = await h.hosting.deploy(person, {
        type: "plugins.hosted.deploy",
        idempotencyKey: key,
        pluginId,
      });
      const again = await h.hosting.deploy(person, {
        type: "plugins.hosted.deploy",
        idempotencyKey: key,
        pluginId,
      });
      expect(again.operationId).toBe(first.operationId);
      await h.settledAttempt(first.operationId);
      // Its one upload goes out in the background; the replay sent nothing more.
      expect(uploads()).toBe(uploadsBefore + 1);

      // A source edit after publish never changes what that version ships.
      h.tree[`${folder}/server.py`] = "print('edited after publish')\n";
      const edited = await agent.send({
        type: "plugins.hosted.deploy",
        idempotencyKey: "publish-tracker-again",
        pluginId,
      });
      const editedId = (edited as unknown as { output: { operationId: string } }).output
        .operationId;
      expect((await h.settledAttempt(editedId)).sourceDigest).toBe(attempt!.sourceDigest);
      const archive = [...h.storage.objects.values()].map((object) =>
        extractAppArchive(object.body),
      );
      expect(
        archive.flatMap((entries) =>
          entries
            .filter((entry) => entry.path === "server.py")
            .map((entry) => entry.content.toString()),
        ),
      ).not.toContain("print('edited after publish')\n");

      // Env values never rest anywhere on the Home: not in requests, attempts or the hosted row.
      for (const table of [
        "commands",
        "plugin_server_attempts",
        "plugin_hosted_deployments",
        "plugin_hosted_sources",
      ] as const) {
        const rows = await h.database
          .selectFrom(table as "commands")
          .selectAll()
          .execute();
        expect(JSON.stringify(rows), table).not.toContain("tok-secret-value-1");
      }
      expect((await h.read(pluginId)).hosted?.envKeys).toEqual(["API_TOKEN"]);

      // Anonymous visitors reach the live server through a share link.
      const open = await h.visit(pluginId);
      expect(await open("/hello")).toMatchObject({ status: 200, body: "upstream:/hello" });
    } finally {
      await h.close();
    }
  });

  it("keeps a shared link on the active version: a new version and a rollback follow, with the exact pinned bytes", async ({
    storeFixture,
  }) => {
    const h = await harness(storeFixture);
    try {
      const pluginId = await h.pageVersion("Notes", "<!doctype html><h1>Version one</h1>");
      await h.pageVersion("Notes", "<!doctype html><h1>Version two</h1>", pluginId);
      const agent = await h.agent();
      await agent.owns(pluginId);
      const activation = () =>
        h.database
          .selectFrom("plugins")
          .select(["activeVersion", "activationGeneration"])
          .where("id", "=", pluginId)
          .executeTakeFirstOrThrow();
      // Unshared, any version may go to the cloud, and shipping one never activates it here.
      const active = await activation();
      expect(
        await agent.send({
          type: "plugins.hosted.deploy",
          idempotencyKey: "one",
          pluginId,
          version: 1,
        }),
      ).toMatchObject({ status: "done", output: { version: 1 } });
      expect(await activation()).toEqual(active);

      // Sharing brings the link to the active version.
      const page = await h.visit(pluginId);
      expect((await h.follow(pluginId)).outcome).toBe("live");
      expect((await h.cloud(pluginId))?.live?.sourceVersion).toBe(2);
      expect((await page()).body).toContain("Version two");
      const v2 = await h.database
        .selectFrom("pluginHostedSources")
        .select("archiveSha256")
        .where("pluginId", "=", pluginId)
        .where("version", "=", 2)
        .executeTakeFirstOrThrow();

      // Shared, another version is made active, never shipped behind the active one's back.
      const sends = h.traffic.length;
      expect(
        await agent.answer({
          type: "plugins.hosted.deploy",
          idempotencyKey: "back",
          pluginId,
          version: 1,
        }),
      ).toBe("conflict");
      expect(h.traffic.slice(sends).filter((line) => !line.startsWith("GET"))).toEqual([]);

      // A rollback here is the link's rollback.
      await h.pages.rollback(h.ownerId, pluginId, 1);
      expect((await h.follow(pluginId)).outcome).toBe("live");
      expect((await page()).body).toContain("Version one");
      expect((await h.read(pluginId)).hosted?.live?.sourceVersion).toBe(1);

      // Forward again ships version 2's pinned bytes, on the same link.
      await h.pages.rollback(h.ownerId, pluginId, 2);
      await h.follow(pluginId);
      expect((await h.cloud(pluginId))?.live?.sourceSha256).toBe(v2.archiveSha256);
      expect((await page()).body).toContain("Version two");

      // A new version publishes on its own; following again sends nothing.
      await h.pageVersion("Notes", "<!doctype html><h1>Version three</h1>", pluginId);
      expect((await h.follow(pluginId)).outcome).toBe("live");
      expect((await page()).body).toContain("Version three");
      const count = (await h.attempts(pluginId)).length;
      await h.follow(pluginId);
      expect(await h.attempts(pluginId)).toHaveLength(count);
    } finally {
      await h.close();
    }
  });

  it("shares in one step: a page is live at once and a server's link shows Starting… until it is", async ({
    storeFixture,
  }) => {
    let building: ReturnType<typeof gate> | undefined;
    const h = await harness(storeFixture, {
      onBuild: async () => {
        building?.arrive();
        await building?.opened;
      },
    });
    try {
      const person = { kind: "person", ownerId: h.ownerId } as const;
      const share = (pluginId: AppId) =>
        h.hosting.grantAccess(person, {
          type: "plugins.share.grant",
          idempotencyKey: randomUUID(),
          pluginId,
          kind: "link",
        });
      const link = async (pluginId: AppId) => (await h.read(pluginId)).share!.entries[0]!.link!;

      // An agent asks; only the person shares.
      const pageId = await h.pageVersion("Menu", "<!doctype html><h1>Menu</h1>");
      const agent = await h.agent();
      await agent.owns(pageId);
      expect(
        await agent.send({
          type: "plugins.share.grant",
          idempotencyKey: randomUUID(),
          pluginId: pageId,
          kind: "link",
        }),
      ).toMatchObject({ status: "ask" });
      expect(await h.cloud(pageId)).toBeNull();

      // Signed out, sharing is refused before anything leaves the Home.
      h.signOut();
      await expect(share(pageId)).rejects.toMatchObject({ code: expect.any(String) });
      expect((await h.read(pageId)).share?.entries ?? []).toEqual([]);
      expect(await h.attempts(pageId)).toEqual([]);
      h.signIn();

      // A page with no cloud copy is published and shared by the one step.
      await share(pageId);
      expect((await h.read(pageId)).hosted?.live?.sourceVersion).toBe(1);
      const redeemed = await h.redeem(await link(pageId));
      expect(redeemed.status).toBe(303);

      // A server's link answers at once, and serves the app once its first build does.
      building = gate();
      const { pluginId } = await h.serverPlugin("Board", { "server.py": "print(1)" });
      await share(pluginId);
      await building.reached;
      const detail = await h.read(pluginId);
      expect(detail.hosted?.operation).toBeTruthy();
      const first = await h.redeem(await link(pluginId));
      expect(first.status).toBe(303);
      const { host } = new URL(await link(pluginId));
      const cookie = (first.headers["set-cookie"]?.[0] ?? "").split(";")[0]!;
      const open = () => edgeRequest(h.edgePort, "/", { host, cookie });
      expect(await open()).toMatchObject({
        status: 503,
        body: expect.stringContaining("Starting"),
      });
      building.release();
      const [attempt] = await h.attempts(pluginId);
      expect((await h.settledAttempt(attempt!.id)).outcome).toBe("live");
      await vi.waitFor(async () => expect((await open()).status).toBe(200), {
        timeout: 10_000,
        interval: 100,
      });

      // Sharing again reuses the copy: nothing more is published.
      await share(pluginId);
      expect(await h.attempts(pluginId)).toHaveLength(1);
    } finally {
      await h.close();
    }
  });

  it("leaves a failed version of a shared app on its last good one until the next version or a retry", async ({
    storeFixture,
  }) => {
    const h = await harness(storeFixture);
    try {
      const { pluginId, folder } = await h.serverPlugin("Counter", { "server.py": "print(1)" });
      const open = await h.visit(pluginId);
      expect((await h.follow(pluginId)).outcome).toBe("live");
      expect((await open("/")).status).toBe(200);

      h.tree[folder + "/server.py"] = "print(2)";
      await h.serverVersion(pluginId, folder);
      vi.spyOn(h.builder, "build").mockRejectedValueOnce(new Error("syntax error"));
      expect((await h.follow(pluginId)).outcome).toBe("failed");
      expect((await h.read(pluginId)).hosted).toMatchObject({
        live: { sourceVersion: 1 },
        failure: { sourceVersion: 2 },
      });
      expect((await open("/")).status).toBe(200);

      // The failed version is not tried again on its own.
      const count = (await h.attempts(pluginId)).length;
      await h.follow(pluginId);
      expect(await h.attempts(pluginId)).toHaveLength(count);

      // The release the link serves still restarts.
      const current = (await h.cloud(pluginId))!.releases!.current!;
      const restart = await h.hosting.deploy(
        { kind: "person", ownerId: h.ownerId },
        {
          type: "plugins.hosted.deploy",
          idempotencyKey: randomUUID(),
          pluginId,
          version: current.sourceVersion,
          reuse: { id: current.id, expectedCurrentId: current.id },
        },
      );
      expect((await h.settledAttempt(restart.operationId)).outcome).toBe("live");
      expect((await open("/")).status).toBe(200);
      // The restart neither hides the failure nor sets the failed version going again.
      await h.follow(pluginId);
      expect(await h.attempts(pluginId)).toHaveLength(count + 1);
      expect((await h.read(pluginId)).hosted).toMatchObject({
        live: { sourceVersion: 1 },
        failure: { sourceVersion: 2 },
      });

      // The next version follows.
      h.tree[folder + "/server.py"] = "print(3)";
      await h.serverVersion(pluginId, folder);
      const next = await h.follow(pluginId);
      expect(next.outcome).toBe("live");
      expect((await h.cloud(pluginId))?.live?.sourceVersion).toBe(3);
    } finally {
      await h.close();
    }
  });

  it("holds a shared app's version whose publish could not go out, rather than retrying it at once", async ({
    storeFixture,
  }) => {
    const h = await harness(storeFixture);
    try {
      const { pluginId, folder } = await h.serverPlugin("Ledger", { "server.py": "print(1)" });
      const open = await h.visit(pluginId);
      expect((await h.follow(pluginId)).outcome).toBe("live");
      // A new version that cannot be read now: the Files switch is off, so its publish is
      // refused before anything is sent.
      await h.filesSwitch(false);
      h.tree[folder + "/server.py"] = "print(2)";
      await h.serverVersion(pluginId, folder);
      const tries = vi.spyOn(h.hostedApps, "get");
      const pass = async () => {
        h.hosting.followShared();
        await h.hosting.followed();
      };
      await pass();
      const tried = tries.mock.calls.length;
      expect(tried).toBeGreaterThan(0);
      // Each later change notice finds the version held: no publish is tried again.
      await pass();
      await pass();
      expect(tries.mock.calls.length).toBe(tried);
      expect(await h.attempts(pluginId)).toHaveLength(1);
      expect((await open("/")).status).toBe(200);
      expect((await h.cloud(pluginId))?.live?.sourceVersion).toBe(1);
    } finally {
      await h.close();
    }
  });

  it("looks again for a held version once its hold ends, however the holds overlap", async ({
    storeFixture,
  }) => {
    const h = await harness(storeFixture);
    try {
      const { pluginId, folder } = await h.serverPlugin("Notes", { "server.py": "print(1)" });
      await h.visit(pluginId);
      expect((await h.follow(pluginId)).outcome).toBe("live");
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], shouldAdvanceTime: true });
      await h.filesSwitch(false);
      const pass = async () => {
        h.hosting.followShared();
        await h.hosting.followed();
      };
      // Version 2 is held a minute; version 3 arrives half a minute later and is held past it.
      h.tree[folder + "/server.py"] = "print(2)";
      await h.serverVersion(pluginId, folder);
      await pass();
      await vi.advanceTimersByTimeAsync(30_000);
      h.tree[folder + "/server.py"] = "print(3)";
      await h.serverVersion(pluginId, folder);
      await pass();
      await h.filesSwitch(true);
      // The first look finds version 3 still held, and owes the one that publishes it.
      await vi.advanceTimersByTimeAsync(31_000);
      await h.hosting.followed();
      expect(await h.attempts(pluginId)).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(30_000);
      await h.hosting.followed();
      vi.useRealTimers();
      const [, publish] = await h.attempts(pluginId);
      expect(publish).toBeDefined();
      expect((await h.settledAttempt(publish!.id)).outcome).toBe("live");
      expect((await h.cloud(pluginId))?.live?.sourceVersion).toBe(3);
    } finally {
      vi.useRealTimers();
      await h.close();
    }
  });

  it("wakes a copy the cloud archived while unshared when it is shared again, from its exact release", async ({
    storeFixture,
  }) => {
    const h = await harness(storeFixture);
    try {
      const { pluginId } = await h.serverPlugin("Diary", { "server.py": "print(1)" });
      const person = { kind: "person", ownerId: h.ownerId } as const;
      await h.visit(pluginId);
      await h.follow(pluginId);
      const original = [...h.runtime.deployments.values()][0]!;
      await h.hosting.revokeAccess(person, {
        type: "plugins.share.revoke",
        idempotencyKey: randomUUID(),
        pluginId,
      });
      // Past the grace period, the cloud frees the unshared server and keeps its release.
      await cloudDatabase.database
        .updateTable("publishedApps")
        .set({ unsharedAt: new Date(Date.now() - 30 * 86_400_000) })
        .execute();
      await h.worker.reconcileOnce();
      expect((await h.cloud(pluginId))?.status).toBe("archived");

      const open = await h.visit(pluginId);
      expect((await h.follow(pluginId)).outcome).toBe("live");
      expect((await open("/")).status).toBe(200);
      expect(h.builder.builds).toHaveLength(1);
      const woken = [...h.runtime.deployments.values()].at(-1)!;
      expect(woken.imageRef).toBe(original.imageRef);
    } finally {
      await h.close();
    }
  });

  it("stops an agent's publish on Disconnect, before its upload and during its build, leaving the live copy", async ({
    storeFixture,
  }) => {
    let building: ReturnType<typeof gate> | undefined;
    const h = await harness(storeFixture, {
      onBuild: async ({ signal }) => {
        const current = building;
        if (!current) return;
        current.arrive();
        await new Promise<void>((resolve, reject) => {
          if (signal?.aborted) return reject(new Error("aborted"));
          signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
          void current.opened.then(resolve);
        });
      },
    });
    try {
      const { pluginId, folder } = await h.serverPlugin("Board", {
        "server.py": "print('board')\n",
      });
      const person = { kind: "person", ownerId: h.ownerId } as const;
      const live = await h.hosting.deploy(person, {
        type: "plugins.hosted.deploy",
        idempotencyKey: randomUUID(),
        pluginId,
      });
      expect((await h.settledAttempt(live.operationId)).outcome).toBe("live");

      // Before upload: the archive is on its way when the person disconnects the agent.
      const upload = gate();
      h.setHook(async ({ path }) => {
        if (path !== "upload") return;
        upload.arrive();
        await upload.opened;
      });
      const early = await h.agent();
      await early.owns(pluginId);
      const sent = await early.send({
        type: "plugins.hosted.deploy",
        idempotencyKey: "early",
        pluginId,
      });
      const earlyId = (sent as unknown as { output: { operationId: string } }).output.operationId;
      await upload.reached;
      await early.disconnect();
      expect((await h.settledAttempt(earlyId)).outcome).toBe("cancelled");
      upload.release();
      h.setHook(undefined);
      // The upload that was on its way can never start the fenced attempt.
      await vi.waitFor(async () => expect((await h.cloud(pluginId))?.operation ?? null).toBeNull());
      expect((await h.cloud(pluginId))?.live).toMatchObject({ operationId: live.operationId });

      // During build: the cloud is building a new version when the agent is disconnected.
      h.tree[`${folder}/server.py`] = "print('board, version two')\n";
      await h.serverVersion(pluginId, folder);
      building = gate();
      const during = await h.agent();
      await during.owns(pluginId);
      const started = await during.send({
        type: "plugins.hosted.deploy",
        idempotencyKey: "during",
        pluginId,
      });
      const duringId = (started as unknown as { output: { operationId: string } }).output
        .operationId;
      await building.reached;
      await during.disconnect();
      const ended = await h.settledAttempt(duringId);
      expect(ended.outcome).toBe("cancelled");
      expect(ended.contactLostAt).toBeNull();
      building.release();
      building = undefined;
      const summary = (await h.cloud(pluginId))!;
      expect(summary.live).toMatchObject({ operationId: live.operationId });
      const open = await h.visit(pluginId);
      expect((await open("/still-live")).body).toBe("upstream:/still-live");
    } finally {
      await h.close();
    }
  });

  it("ends an interrupted initial deploy and an interrupted replacement on restart, and follows a lost answer without sending it again", async ({
    storeFixture,
  }) => {
    const h = await harness(storeFixture);
    try {
      const { pluginId } = await h.serverPlugin("Ledger", { "server.py": "print('ledger')\n" });
      const person = { kind: "person", ownerId: h.ownerId } as const;
      const deploy = () =>
        h.hosting.deploy(person, {
          type: "plugins.hosted.deploy",
          idempotencyKey: randomUUID(),
          pluginId,
        });
      const crashDuringUpload = async () => {
        const upload = gate();
        h.setHook(async ({ path }) => {
          if (path !== "upload") return;
          upload.arrive();
          await upload.opened;
        });
        const { operationId } = await deploy();
        await upload.reached;
        const restarted = h.restart();
        upload.release();
        h.setHook(undefined);
        await restarted;
        return operationId;
      };

      // Interrupted initial deploy: nothing was ever live, and nothing goes live.
      const initial = await crashDuringUpload();
      expect((await h.settledAttempt(initial)).outcome).toBe("cancelled");
      await vi.waitFor(async () =>
        expect((await h.read(pluginId)).hosted).toMatchObject({
          live: null,
          operation: null,
          failure: { stage: "uploading", message: "Interrupted before it finished. Try again." },
        }),
      );
      expect((await h.cloud(pluginId))?.live ?? null).toBeNull();

      // A lost answer: the deploy reached the cloud but its answer did not reach the Home. The
      // Home asks about the operation and follows it to live; it never posts the deploy again.
      h.setHook(({ method, path }) =>
        method === "POST" && path.endsWith("/deploy") ? "cut-answer" : undefined,
      );
      const lost = await deploy();
      expect((await h.settledAttempt(lost.operationId)).outcome).toBe("live");
      h.setHook(undefined);
      // The interrupted attempt never posted its deploy; the lost one posted it exactly once.
      expect(h.traffic.filter((line) => line === `POST /v1/apps/${pluginId}/deploy`)).toHaveLength(
        1,
      );

      // Interrupted replacement: the live copy stays live and its links keep working.
      const replacement = await crashDuringUpload();
      expect((await h.settledAttempt(replacement)).outcome).toBe("cancelled");
      expect((await h.cloud(pluginId))?.live).toMatchObject({ operationId: lost.operationId });
      const open = await h.visit(pluginId);
      expect((await open("/after-restart")).body).toBe("upstream:/after-restart");
    } finally {
      await h.close();
    }
  });

  it("removes a cloud copy cleanly, ends its publish in flight, and reconciles a removal the cloud did not confirm", async ({
    storeFixture,
  }) => {
    const h = await harness(storeFixture);
    try {
      const { pluginId } = await h.serverPlugin("Poll", { "server.py": "print('poll')\n" });
      const agent = await h.agent();
      await agent.owns(pluginId);

      // Removing while a publish is in flight cancels that operation by ID first.
      const upload = gate();
      h.setHook(async ({ path }) => {
        if (path !== "upload") return;
        upload.arrive();
        await upload.opened;
      });
      const sent = await agent.send({
        type: "plugins.hosted.deploy",
        idempotencyKey: "a",
        pluginId,
      });
      const inFlight = (sent as unknown as { output: { operationId: string } }).output.operationId;
      await upload.reached;
      expect(
        await agent.send({ type: "plugins.hosted.remove", idempotencyKey: "remove", pluginId }),
      ).toMatchObject({ status: "done" });
      upload.release();
      h.setHook(undefined);
      expect((await h.settledAttempt(inFlight)).outcome).toBe("cancelled");
      expect((await h.read(pluginId)).hosted).toBeNull();
      expect(await h.cloud(pluginId)).toBeNull();

      // Publish again, then delete the plugin while the cloud does not answer its removal.
      const again = await agent.send({
        type: "plugins.hosted.deploy",
        idempotencyKey: "b",
        pluginId,
      });
      const againId = (again as unknown as { output: { operationId: string } }).output.operationId;
      expect((await h.settledAttempt(againId)).outcome).toBe("live");
      h.setHook(({ method }) => {
        if (method === "DELETE") throw new TypeError("fetch failed");
      });
      await expect(h.remove(pluginId)).rejects.toMatchObject({ reason: "outcome_unknown" });
      expect(await h.cloud(pluginId)).not.toBeNull();
      expect(
        await h.database.selectFrom("pluginHostedCleanupQueue").select("pluginId").execute(),
      ).toEqual([{ pluginId }]);
      h.setHook(undefined);
      await h.hosting.drainCleanups();
      expect(await h.cloud(pluginId)).toBeNull();
      expect(await h.database.selectFrom("pluginHostedCleanupQueue").selectAll().execute()).toEqual(
        [],
      );
      expect(
        await h.database
          .selectFrom("pluginServerAttempts")
          .select("id")
          .where("backend", "=", "hosted")
          .where("terminalEvidenceAt", "is", null)
          .execute(),
      ).toEqual([]);
    } finally {
      await h.close();
    }
  });

  it("answers a replayed publish with exactly what its attempt shows, and never ships another version under it", async ({
    storeFixture,
  }) => {
    const h = await harness(storeFixture);
    try {
      const person = { kind: "person", ownerId: h.ownerId } as const;
      const pluginId = await h.pageVersion("Replay", "<!doctype html><h1>one</h1>");
      await h.pageVersion("Replay", "<!doctype html><h1>two</h1>", pluginId);
      const deploy = (idempotencyKey: string, version?: number) =>
        h.hosting.deploy(person, {
          type: "plugins.hosted.deploy",
          idempotencyKey,
          pluginId,
          ...(version ? { version } : {}),
        });
      const sentSince = (from: number) =>
        h.traffic.slice(from).filter((line) => !line.startsWith("GET"));

      // register() unanswered: the cloud may have kept it, so the attempt ends unknown, and a
      // replay says so again without sending anything.
      h.setHook(({ method, path }) => {
        if (method === "PUT" && path === `/v1/apps/${pluginId}`)
          throw new TypeError("fetch failed");
      });
      const unanswered = randomUUID();
      await expect(deploy(unanswered)).rejects.toMatchObject({ reason: "outcome_unknown" });
      h.setHook(undefined);
      let from = h.traffic.length;
      await expect(deploy(unanswered)).rejects.toMatchObject({
        code: "conflict",
        reason: "outcome_unknown",
      });
      expect(sentSince(from)).toEqual([]);

      // A static publish whose upload failed: it ended cancelled, and a replay says so again.
      h.setHook(({ path }) => {
        if (path === "upload") throw new TypeError("fetch failed");
      });
      const failed = randomUUID();
      await expect(deploy(failed)).rejects.toMatchObject({ code: "conflict" });
      h.setHook(undefined);
      from = h.traffic.length;
      await expect(deploy(failed)).rejects.toMatchObject({ code: "conflict" });
      expect(sentSince(from)).toEqual([]);
      expect((await h.attempts(pluginId)).map((attempt) => attempt.outcome)).toEqual([
        null,
        "cancelled",
      ]);

      // A live publish replays as done; the same key naming another version is refused.
      const key = randomUUID();
      const live = await deploy(key, 1);
      expect((await deploy(key, 1)).operationId).toBe(live.operationId);
      from = h.traffic.length;
      await expect(deploy(key, 2)).rejects.toMatchObject({
        code: "conflict",
        message: "This publish already named another version. Start a new publish instead.",
      });
      // Without a version it names the active one, 2: another version too.
      await expect(deploy(key)).rejects.toMatchObject({ code: "conflict" });
      expect(sentSince(from)).toEqual([]);
      expect((await h.cloud(pluginId))?.live).toMatchObject({
        sourceVersion: 1,
        operationId: live.operationId,
      });

      // Contact lost: an agent's static publish is on its way when the Home is signed out and
      // the agent disconnected. Its outcome stays unknown, and it never answers done.
      const agent = await h.agent();
      await agent.owns(pluginId);
      const upload = gate();
      h.setHook(async ({ path }) => {
        if (path !== "upload") return;
        upload.arrive();
        await upload.opened;
      });
      const pending = agent.answer({
        type: "plugins.hosted.deploy",
        idempotencyKey: "lost",
        pluginId,
        version: 2,
      });
      await upload.reached;
      h.signOut();
      // Disconnect waits on the agent's command; the attempt ends before the upload answers.
      const disconnected = agent.disconnect();
      const lostAttempt = async () =>
        (await h.attempts(pluginId)).find((attempt) => attempt.connectionId === agent.id)!;
      await vi.waitFor(async () =>
        expect(await lostAttempt()).toMatchObject({
          outcome: null,
          contactLostAt: expect.any(Date),
        }),
      );
      const lost = await lostAttempt();
      upload.release();
      h.setHook(undefined);
      expect(await pending).toBe("unknown");
      await disconnected;
      expect((await h.read(pluginId)).hosted?.operation ?? null).toBeNull();
      h.signIn();
      // A Host that starts again never resumes or re-sends it.
      await h.restart();
      expect((await h.attempts(pluginId)).find((attempt) => attempt.id === lost.id)).toMatchObject({
        outcome: null,
        terminalEvidenceAt: lost.terminalEvidenceAt,
      });
      expect(h.traffic.filter((line) => line === `POST /v1/apps/${pluginId}/deploy`)).toHaveLength(
        1,
      );
    } finally {
      await h.close();
    }
  });

  it("deploys and shares a sandbox plugin's static pages, and reads a sandbox's own page as not found", async ({
    storeFixture,
  }) => {
    const h = await harness(storeFixture);
    try {
      const person = { kind: "person", ownerId: h.ownerId } as const;
      h.tree["site/index.html"] = "<!doctype html><h1>Static pages</h1>";
      const both = await h.publishSandbox("Both", { pages: "site", pageSource: "pages" });
      const pluginId = both.pluginId as AppId;
      expect((await h.plugins.get(h.ownerId, pluginId))?.version).toMatchObject({
        version: 1,
        sandbox: { hasPage: true },
        pages: { bundle: { "index.html": expect.any(Object) } },
        pageSource: "pages",
      });

      // Its page source is its static pages: they ship, whatever else the version has.
      const agent = await h.agent();
      await agent.owns(pluginId);
      expect(
        await agent.send({ type: "plugins.hosted.deploy", idempotencyKey: "both", pluginId }),
      ).toMatchObject({ status: "done", output: { version: 1 } });
      expect(await h.cloud(pluginId)).toMatchObject({
        kind: "static",
        status: "live",
        live: { sourceVersion: 1 },
      });
      expect(await h.read(pluginId)).toMatchObject({
        share: { available: true, entries: [] },
        hosted: { kind: "static", status: "live" },
      });
      const page = await h.visit(pluginId);
      expect(await page()).toMatchObject({
        status: 200,
        body: expect.stringContaining("Static pages"),
      });
      expect((await h.read(pluginId)).share?.entries).toHaveLength(1);

      // A sandbox's own page needs the engine: it is not shipped and not shared. Asked for, it
      // reads as a plugin that is not there, to the person and to the agent that made it.
      const own = await h.publishSandbox("Own page");
      expect((await h.plugins.get(h.ownerId, own.pluginId))?.version).toMatchObject({
        pages: null,
        pageSource: "sandbox",
      });
      await agent.owns(own.pluginId);
      const told = (work: Promise<unknown>) =>
        work.then(
          () => "ran",
          (error: unknown) => ({ ...(error as object), message: (error as Error).message }),
        );
      const absent = `app_${randomUUID()}` as AppId;
      const answers = async (id: AppId) => ({
        agentDeploy: await told(
          agent.send({ type: "plugins.hosted.deploy", idempotencyKey: randomUUID(), pluginId: id }),
        ),
        deploy: await told(
          h.hosting.deploy(person, {
            type: "plugins.hosted.deploy",
            idempotencyKey: randomUUID(),
            pluginId: id,
          }),
        ),
        share: await told(
          h.hosting.grantAccess(person, {
            type: "plugins.share.grant",
            idempotencyKey: randomUUID(),
            pluginId: id,
            kind: "link",
          }),
        ),
      });
      const before = h.traffic.length;
      const refused = await answers(own.pluginId as AppId);
      expect(refused).toMatchObject({
        agentDeploy: { code: "not_found", message: "That item is unavailable." },
        deploy: { code: "not_found", message: "That item is unavailable." },
        share: { code: "not_found", message: "That item is unavailable." },
      });
      expect(refused).toEqual(await answers(absent));
      // Nothing of either was sent to the cloud.
      expect(h.traffic.slice(before).filter((line) => !line.startsWith("GET"))).toEqual([]);
      expect(await h.attempts(own.pluginId)).toEqual([]);
      expect(await h.read(own.pluginId)).toEqual({ share: null, hosted: null });
    } finally {
      await h.close();
    }
  });

  it("keeps a cloud copy's links when the page moves to the sandbox, until the person turns one off or removes the copy", async ({
    storeFixture,
  }) => {
    const h = await harness(storeFixture);
    try {
      const person = { kind: "person", ownerId: h.ownerId } as const;
      h.tree["site/index.html"] = "<!doctype html><h1>Static pages</h1>";
      const { pluginId: id } = await h.publishSandbox("Moves", {
        pages: "site",
        pageSource: "pages",
      });
      const pluginId = id as AppId;
      await h.hosting.deploy(person, {
        type: "plugins.hosted.deploy",
        idempotencyKey: randomUUID(),
        pluginId,
      });
      const first = await h.visit(pluginId);
      const second = await h.visit(pluginId);
      const links = (await h.read(pluginId)).share!.entries;
      expect(links).toHaveLength(2);

      // The next version's page is the sandbox's own. The cloud copy is the version the person
      // shipped: it stays live, its links still open it, and the person still sees them.
      expect(await h.publishSandbox("Moves", { pluginId, pageSource: "sandbox" })).toEqual({
        pluginId,
        version: 2,
      });
      expect(await h.read(pluginId)).toMatchObject({
        share: { available: false, entries: links },
        hosted: { status: "live", live: { sourceVersion: 1 } },
      });
      expect((await first()).status).toBe(200);
      expect((await second()).status).toBe(200);
      expect((await h.redeem(links[0]!.link!)).status).toBe(303);
      // No new link: the page that is active now cannot be shared.
      await expect(
        h.hosting.grantAccess(person, {
          type: "plugins.share.grant",
          idempotencyKey: randomUUID(),
          pluginId,
          kind: "link",
        }),
      ).rejects.toMatchObject({ code: "not_found", message: "That item is unavailable." });

      // The person turns one link off: the cloud ends it, and the other still works.
      expect(
        await h.hosting.revokeAccess(person, {
          type: "plugins.share.revoke",
          idempotencyKey: randomUUID(),
          pluginId,
          accessId: links[0]!.accessId,
        }),
      ).toEqual({ revoked: 1 });
      expect((await h.read(pluginId)).share).toMatchObject({
        available: false,
        entries: [links[1]],
      });
      expect((await h.cloud(pluginId))?.access.map((entry) => entry.accessId)).toEqual([
        links[1]!.accessId,
      ]);
      expect((await first()).status).toBe(403);
      expect((await h.redeem(links[0]!.link!)).status).toBe(403);
      expect((await second()).status).toBe(200);
      expect((await h.redeem(links[1]!.link!)).status).toBe(303);

      // Removing the cloud copy ends the rest, and nothing is left to list.
      await h.hosting.remove(person, {
        type: "plugins.hosted.remove",
        idempotencyKey: randomUUID(),
        pluginId,
      });
      expect(await h.cloud(pluginId)).toBeNull();
      expect((await second()).status).toBe(403);
      expect((await h.redeem(links[1]!.link!)).status).toBe(403);
      expect(await h.read(pluginId)).toEqual({ share: null, hosted: null });
      expect(await h.hostingStore.access(h.ownerId, [pluginId])).toEqual([]);
    } finally {
      await h.close();
    }
  });

  it("refuses a narrowed or read-only grant a plugin's cloud copy, and lets its own lineage in its grant cancel", async ({
    storeFixture,
  }) => {
    const h = await harness(storeFixture);
    try {
      const person = { kind: "person", ownerId: h.ownerId } as const;
      const { pluginId } = await h.serverPlugin("Granted", { "server.py": "print('granted')\n" });
      const sibling = await h.pageVersion("Sibling", "<!doctype html><h1>sibling</h1>");
      const deploy = (key: string) =>
        ({ type: "plugins.hosted.deploy", idempotencyKey: key, pluginId }) as const;
      const cancel = (key: string) =>
        ({ type: "plugins.hosted.cancel", idempotencyKey: key, pluginId }) as const;
      const remove = (key: string) =>
        ({ type: "plugins.hosted.remove", idempotencyKey: key, pluginId }) as const;

      // A publish of the plugin is in flight, its upload held, so a cancel would end it.
      const upload = gate();
      h.setHook(async ({ path }) => {
        if (path !== "upload") return;
        upload.arrive();
        await upload.opened;
      });
      const inFlight = await h.hosting.deploy(person, {
        type: "plugins.hosted.deploy",
        idempotencyKey: randomUUID(),
        pluginId,
      });
      await upload.reached;
      const before = h.traffic.length;

      // The agent made the plugin, then the person narrowed its grant to a sibling plugin: its
      // own plugin now reads as not there, for every one of the three.
      const narrowed = await h.agent({
        scope: "selected",
        tasks: false,
        resources: [
          {
            kind: "plugin",
            target: { kind: "installed", pluginId: sibling },
            access: "read-write",
          },
        ],
      });
      await narrowed.owns(pluginId);
      const inspect = {
        type: "plugins.hosted.inspect",
        pluginId,
        idempotencyKey: "inspect",
        logs: true,
      } as const;
      expect(await narrowed.answer(inspect)).toBe("not_found");
      expect(await narrowed.answer(deploy("narrowed"))).toBe("not_found");
      expect(await narrowed.answer(cancel("narrowed-cancel"))).toBe("not_found");
      expect(await narrowed.answer(remove("narrowed-remove"))).toBe("not_found");

      // Read-only: its own lineage does not make it a writer.
      const readGrant = {
        scope: "selected",
        tasks: false,
        resources: [{ kind: "plugin", target: { kind: "installed", pluginId }, access: "read" }],
      } satisfies AgentGrant;
      const reader = await h.agent(readGrant);
      await reader.owns(pluginId);
      expect(["not_found", "forbidden"]).toContain(await reader.answer(inspect));
      expect(await reader.answer(deploy("reader"))).toBe("forbidden");
      expect(await reader.answer(remove("reader-remove"))).toBe("forbidden");
      expect(await reader.answer(cancel("reader-cancel"))).toBe("forbidden");
      // Nothing reached the cloud, and the publish is still in flight.
      expect(h.traffic.slice(before)).toEqual([]);
      expect(await h.attempts(pluginId)).toMatchObject([
        { id: inFlight.operationId, terminalEvidenceAt: null },
      ]);

      // Its own lineage can cancel and publish when it holds write access.
      const writer = await h.agent({
        scope: "selected",
        tasks: false,
        resources: [
          { kind: "plugin", target: { kind: "installed", pluginId }, access: "read-write" },
        ],
      });
      await writer.owns(pluginId);
      expect(await writer.answer(cancel("writer-cancel"))).toBe("done");
      upload.release();
      h.setHook(undefined);
      expect((await h.settledAttempt(inFlight.operationId)).outcome).toBe("cancelled");
      // Its first pin reads Agent home, which a selected grant never reaches; the version the
      // person pinned above ships again without it.
      const ownUpload = gate();
      h.setHook(async ({ path }) => {
        if (path !== "upload") return;
        ownUpload.arrive();
        await ownUpload.opened;
      });
      try {
        const ownAttempt = await writer.publish({ ...deploy("writer"), version: 1 });
        await ownUpload.reached;
        expect((await writer.updateGrant(readGrant)).narrowed).toBe(true);
        expect(
          await writer.answer({ ...cancel("reader-remove-draft"), removeIfNeverLive: true }),
        ).toBe("forbidden");
        expect(await writer.answer(cancel("reader-cancel-own"))).toBe("done");
        expect(await h.settledAttempt(ownAttempt.operationId)).toMatchObject({
          connectionId: writer.id,
          outcome: "cancelled",
        });
        expect(await h.cloud(pluginId)).not.toBeNull();
      } finally {
        ownUpload.release();
        h.setHook(undefined);
      }
    } finally {
      await h.close();
    }
  });

  it("ends a publish Disconnect stopped while register() was out, and one the Home cannot reach while signed out", async ({
    storeFixture,
  }) => {
    const h = await harness(storeFixture);
    try {
      const { pluginId } = await h.serverPlugin("Relay", { "server.py": "print('relay')\n" });
      const agent = await h.agent();
      await agent.owns(pluginId);
      const register = gate();
      h.setHook(async ({ method, path }) => {
        if (method !== "PUT" || path !== `/v1/apps/${pluginId}`) return;
        register.arrive();
        await register.opened;
      });
      const pending = agent.answer({
        type: "plugins.hosted.deploy",
        idempotencyKey: "relay",
        pluginId,
      });
      await register.reached;
      // Disconnect waits on the agent's command; the attempt ends while register() is out.
      const disconnected = agent.disconnect();
      await vi.waitFor(async () =>
        expect(await h.attempts(pluginId)).toMatchObject([
          { outcome: "cancelled", contactLostAt: null },
        ]),
      );
      register.release();
      h.setHook(undefined);
      // The attempt ended first: it never ships, and the app's copy never shows it in flight.
      expect(await pending).toBe("conflict");
      await disconnected;
      expect(h.traffic.filter((line) => line === "PUT upload" || line.endsWith("/deploy"))).toEqual(
        [],
      );
      expect((await h.read(pluginId)).hosted?.operation ?? null).toBeNull();
      expect((await h.cloud(pluginId))?.live ?? null).toBeNull();

      // Signed out: the Home can neither cancel nor follow the publish. Disconnect ends it with
      // its outcome unknown, and this Home's own shipping of it stops.
      const second = await h.agent();
      await second.owns(pluginId);
      const upload = gate();
      h.setHook(async ({ path }) => {
        if (path !== "upload") return;
        upload.arrive();
        await upload.opened;
      });
      const sent = await second.publish({
        type: "plugins.hosted.deploy",
        idempotencyKey: "signed-out",
        pluginId,
      });
      await upload.reached;
      h.signOut();
      await second.disconnect();
      expect(await h.settledAttempt(sent.operationId)).toMatchObject({
        outcome: null,
        contactLostAt: expect.any(Date),
      });
      expect((await h.read(pluginId)).hosted?.operation ?? null).toBeNull();
      upload.release();
      h.setHook(undefined);
      h.signIn();
      await h.restart();
      expect(h.traffic.filter((line) => line.endsWith("/deploy"))).toEqual([]);
      expect((await h.cloud(pluginId))?.live ?? null).toBeNull();
    } finally {
      await h.close();
    }
  });

  it("settles a registration whose answer was lost as unknown, never sends it again, and adopts or removes the draft the cloud kept", async ({
    storeFixture,
  }) => {
    const h = await harness(storeFixture);
    try {
      const registrations = (pluginId: string) =>
        h.traffic.filter((line) => line === `PUT /v1/apps/${pluginId}`);
      const shipped = () =>
        h.traffic.filter((line) => line === "PUT upload" || line.endsWith("/deploy"));
      const hostedRow = async (pluginId: string) =>
        (await h.plugins.get(h.ownerId, pluginId))?.hosted ?? null;

      // The cloud commits the registration and its answer never reaches the Home.
      const { pluginId } = await h.serverPlugin("Drafted", { "server.py": "print('draft')\n" });
      const agent = await h.agent();
      await agent.owns(pluginId);
      h.setHook(({ method, path }) =>
        method === "PUT" && path === `/v1/apps/${pluginId}` ? "cut-answer" : undefined,
      );
      const deploy = {
        type: "plugins.hosted.deploy",
        idempotencyKey: "drafted",
        pluginId,
      } as const;
      expect(await agent.answer(deploy)).toBe("unknown");
      h.setHook(undefined);
      const draft = await h.cloud(pluginId);
      expect(draft).toMatchObject({ live: null });
      // The attempt row is the record: ended with its outcome unknown, and nothing shipped.
      expect(await h.attempts(pluginId)).toMatchObject([
        { outcome: null, terminalEvidenceAt: expect.any(Date) },
      ]);
      expect(shipped()).toEqual([]);
      // The draft the cloud kept is this plugin's cloud copy now.
      expect(await hostedRow(pluginId)).toMatchObject({
        deploymentId: draft!.hostedAppId,
        operation: null,
      });
      // Asked again, the same publish answers the same and is never sent again.
      expect(await agent.answer(deploy)).toBe("unknown");
      expect(registrations(pluginId)).toHaveLength(1);
      // The next publish ships into that same cloud record.
      const next = await agent.publish({ ...deploy, idempotencyKey: "drafted-again" });
      expect((await h.settledAttempt(next.operationId)).outcome).toBe("live");
      expect((await h.cloud(pluginId))?.hostedAppId).toBe(draft!.hostedAppId);

      // The cloud cannot be read either: the Home holds no copy, and removing the plugin removes
      // the draft the cloud kept.
      const { pluginId: other } = await h.serverPlugin("Orphan", { "server.py": "print('o')\n" });
      const person = { kind: "person", ownerId: h.ownerId } as const;
      h.setHook(({ path }) => (path.startsWith(`/v1/apps/${other}`) ? "cut-answer" : undefined));
      await expect(
        h.hosting.deploy(person, {
          type: "plugins.hosted.deploy",
          idempotencyKey: randomUUID(),
          pluginId: other,
        }),
      ).rejects.toMatchObject({ reason: "outcome_unknown" });
      h.setHook(undefined);
      expect(await h.attempts(other)).toMatchObject([
        { outcome: null, terminalEvidenceAt: expect.any(Date) },
      ]);
      expect(await hostedRow(other)).toBeNull();
      expect(await h.cloud(other)).not.toBeNull();
      await h.remove(other);
      expect(await h.cloud(other)).toBeNull();
      expect(shipped().filter((line) => line.includes(other))).toEqual([]);
    } finally {
      await h.close();
    }
  });

  it("deletes a hosted plugin with its pinned sources, and owes the cloud a removal for a publish that raced the delete", async ({
    storeFixture,
  }) => {
    const h = await harness(storeFixture);
    try {
      const person = { kind: "person", ownerId: h.ownerId } as const;
      // Pages: a server's stop needs its computer, which this Home's Runners never answer.
      const pluginId = await h.pageVersion("Gone", "<!doctype html><h1>gone</h1>");
      const live = await h.hosting.deploy(person, {
        type: "plugins.hosted.deploy",
        idempotencyKey: randomUUID(),
        pluginId,
      });
      expect((await h.settledAttempt(live.operationId)).outcome).toBe("live");
      const sources = (id: string) =>
        h.database.selectFrom("pluginHostedSources").select("version").where("pluginId", "=", id);
      expect(await sources(pluginId).execute()).toEqual([{ version: 1 }]);
      await h.remove(pluginId);
      expect(await h.cloud(pluginId)).toBeNull();
      expect(await sources(pluginId).execute()).toEqual([]);
      expect(await h.database.selectFrom("pluginHostedCleanupQueue").selectAll().execute()).toEqual(
        [],
      );

      // The plugin is deleted while its publish's register() is out: the record register() then
      // makes is owed a removal, and the publish never ships.
      const racing = await h.pageVersion("Racing", "<!doctype html><h1>racing</h1>");
      const raceFrom = h.traffic.length;
      const register = gate();
      h.setHook(async ({ method, path }) => {
        if (method !== "PUT" || path !== `/v1/apps/${racing}`) return;
        register.arrive();
        await register.opened;
      });
      const pending = h.hosting
        .deploy(person, {
          type: "plugins.hosted.deploy",
          idempotencyKey: randomUUID(),
          pluginId: racing,
        })
        .then(
          () => "done",
          (error: { code?: string }) => error.code,
        );
      await register.reached;
      // The worst order: the delete removes the cloud record, then register() lands and makes a
      // new one, and only then does the delete clear what it owed. The record register() made is
      // still owed a removal.
      const complete = h.hostingStore.completePendingHostedCleanup.bind(h.hostingStore);
      let landed = false;
      const clearing = vi
        .spyOn(h.hostingStore, "completePendingHostedCleanup")
        .mockImplementation(async (appId, mark) => {
          if (appId === racing && !landed) {
            landed = true;
            register.release();
            h.setHook(undefined);
            expect(await pending).toBe("not_found");
            expect(await h.cloud(racing)).not.toBeNull();
          }
          return complete(appId, mark);
        });
      // The delete hides the plugin at once and owes the cloud a removal; its final removal waits
      // for the publish, which holds the plugin while register() is out.
      await expect(h.remove(racing)).resolves.toBeUndefined();
      expect(clearing).toHaveBeenCalledWith(racing, expect.any(Date));
      clearing.mockRestore();
      // The removal it still owed was kept, and the delete's last drain removed that record.
      expect(await h.cloud(racing)).toBeNull();
      expect(await h.database.selectFrom("pluginHostedCleanupQueue").selectAll().execute()).toEqual(
        [],
      );
      expect(
        h.traffic
          .slice(raceFrom)
          .filter((line) => line === "PUT upload" || line.endsWith(`${racing}/deploy`)),
      ).toEqual([]);
      expect(
        await h.database
          .selectFrom("pluginServerAttempts")
          .select("id")
          .where("backend", "=", "hosted")
          .where("terminalEvidenceAt", "is", null)
          .execute(),
      ).toEqual([]);
    } finally {
      await h.close();
    }
  });

  it("reads Agent home for a first pin only with the Files switch on, and ships a pinned version without it", async ({
    storeFixture,
  }) => {
    const h = await harness(storeFixture);
    try {
      const person = { kind: "person", ownerId: h.ownerId } as const;
      const { pluginId } = await h.serverPlugin("Private", { "server.py": "print('private')\n" });
      const agent = await h.agent();
      await agent.owns(pluginId);
      await h.filesSwitch(false);
      expect(
        await agent.answer({ type: "plugins.hosted.deploy", idempotencyKey: "off", pluginId }),
      ).toBe("not_found");
      // The switch is the computer's: the person's own publish cannot read it either.
      await expect(
        h.hosting.deploy(person, {
          type: "plugins.hosted.deploy",
          idempotencyKey: randomUUID(),
          pluginId,
        }),
      ).rejects.toMatchObject({ code: "not_found" });
      expect(await h.attempts(pluginId)).toEqual([]);
      expect(
        await h.database
          .selectFrom("pluginHostedSources")
          .selectAll()
          .where("pluginId", "=", pluginId)
          .execute(),
      ).toEqual([]);
      expect(h.traffic).toEqual([]);

      await h.filesSwitch(true);
      const first = await agent.publish({
        type: "plugins.hosted.deploy",
        idempotencyKey: "on",
        pluginId,
      });
      expect((await h.settledAttempt(first.operationId)).outcome).toBe("live");
      // Pinned once, the version ships again without reading Agent home.
      await h.filesSwitch(false);
      const again = await agent.publish({
        type: "plugins.hosted.deploy",
        idempotencyKey: "pinned",
        pluginId,
        version: 1,
      });
      expect((await h.settledAttempt(again.operationId)).sourceDigest).toBe(
        (await h.settledAttempt(first.operationId)).sourceDigest,
      );
    } finally {
      await h.close();
    }
  });

  it("keeps hosted links on the live copy while its server moves to another computer, and ships the moved version's snapshot", async ({
    storeFixture,
  }) => {
    const h = await harness(storeFixture);
    try {
      const person = { kind: "person", ownerId: h.ownerId } as const;
      const { pluginId } = await h.serverPlugin("Mover", { "server.py": "print('mover')\n" });
      const first = await h.hosting.deploy(person, {
        type: "plugins.hosted.deploy",
        idempotencyKey: randomUUID(),
        pluginId,
      });
      expect((await h.settledAttempt(first.operationId)).outcome).toBe("live");
      const open = await h.visit(pluginId);
      const pinned = await h.database
        .selectFrom("pluginHostedSources")
        .selectAll()
        .where("pluginId", "=", pluginId)
        .executeTakeFirstOrThrow();

      // The move, as placement commits it once the old computer stopped: a new version that runs
      // a snapshot on the other computer.
      const target = await h.secondComputer();
      // Its Runner's stop is not driven here: the server is recorded stopped, as the stop leaves it.
      await h.database
        .updateTable("pluginServers")
        .set({ desiredState: "stopped" })
        .where("pluginId", "=", pluginId)
        .execute();
      await h.moveServer(pluginId, "Mover", "mover", target, pinned.snapshotDigest!);
      expect((await open("/moved")).body).toBe("upstream:/moved");
      expect((await h.cloud(pluginId))?.live).toMatchObject({
        sourceVersion: 1,
        operationId: first.operationId,
      });
      expect((await h.read(pluginId)).hosted?.live?.sourceVersion).toBe(1);

      // The moved version ships its snapshot: Agent home is not read for it.
      await h.filesSwitch(false);
      const moved = await h.hosting.deploy(person, {
        type: "plugins.hosted.deploy",
        idempotencyKey: randomUUID(),
        pluginId,
        version: 2,
      });
      expect((await h.settledAttempt(moved.operationId)).outcome).toBe("live");
      expect((await h.cloud(pluginId))?.live).toMatchObject({
        sourceVersion: 2,
        sourceSha256: pinned.archiveSha256,
      });
      expect((await open("/after-move")).body).toBe("upstream:/after-move");
    } finally {
      await h.close();
    }
  });

  it("removes the app's copy and its share links when the cloud confirms it has no record", async ({
    storeFixture,
  }) => {
    const h = await harness(storeFixture);
    try {
      const person = { kind: "person", ownerId: h.ownerId } as const;
      const { pluginId } = await h.serverPlugin("Vanished", { "server.py": "print('gone')\n" });
      const first = await h.hosting.deploy(person, {
        type: "plugins.hosted.deploy",
        idempotencyKey: randomUUID(),
        pluginId,
      });
      expect((await h.settledAttempt(first.operationId)).outcome).toBe("live");
      await h.visit(pluginId);
      const links = () =>
        h.database
          .selectFrom("pluginAccess")
          .select(["id", "revokedAt"])
          .where("pluginId", "=", pluginId)
          .where("externalLink", "is not", null)
          .execute();
      expect(await links()).toMatchObject([{ revokedAt: null }]);

      // A second publish is on its way when the cloud loses the record: following it, the Home
      // reads the service's confirmed "no record" and ends the attempt with the copy and links.
      const upload = gate();
      h.setHook(async ({ path }) => {
        if (path !== "upload") return;
        upload.arrive();
        await upload.opened;
      });
      const second = await h.hosting.deploy(person, {
        type: "plugins.hosted.deploy",
        idempotencyKey: randomUUID(),
        pluginId,
      });
      await upload.reached;
      await h.forget(pluginId);
      upload.release();
      h.setHook(undefined);
      expect((await h.settledAttempt(second.operationId)).outcome).toBe("cancelled");
      await vi.waitFor(async () => expect((await h.read(pluginId)).hosted ?? null).toBeNull());
      expect(await links()).toEqual([expect.objectContaining({ revokedAt: expect.any(Date) })]);
      expect(
        await h.database
          .selectFrom("pluginHostedDeployments")
          .select("pluginId")
          .where("pluginId", "=", pluginId)
          .execute(),
      ).toEqual([]);
    } finally {
      await h.close();
    }
  });

  it("never lets a cloud snapshot read before a settlement, or naming no publish, rewrite the attempt's record", async ({
    storeFixture,
  }) => {
    const h = await harness(storeFixture);
    try {
      const person = { kind: "person", ownerId: h.ownerId } as const;
      const { pluginId, folder } = await h.serverPlugin("Ledger", {
        "server.py": "print('one')\n",
      });
      const deploy = (version?: number) =>
        h.hosting.deploy(person, {
          type: "plugins.hosted.deploy",
          idempotencyKey: randomUUID(),
          pluginId,
          ...(version ? { version } : {}),
        });
      const first = await deploy();
      expect((await h.settledAttempt(first.operationId)).outcome).toBe("live");
      // What the cloud said while the first publish was building, read before it settled.
      const building = (await h.plugins.get(h.ownerId, pluginId))!.hosted!;
      const inFlight = {
        ...building,
        live: null,
        operation: {
          stage: "building" as const,
          sourceVersion: 1,
          startedAt: new Date(Date.now() - 60_000),
          operationId: first.operationId,
        },
      };

      // Version 2 goes live too.
      h.tree[`${folder}/server.py`] = "print('two')\n";
      await h.serverVersion(pluginId, folder);
      const second = await deploy(2);
      expect((await h.settledAttempt(second.operationId)).outcome).toBe("live");
      const settled = (await h.plugins.get(h.ownerId, pluginId))!.hosted!;
      expect(settled.live?.sourceVersion).toBe(2);

      // The late snapshot names an attempt that ended: it writes nothing, and live stays 2.
      expect(await h.hostingStore.updateHostedDeployment(h.ownerId, pluginId, inFlight)).toBe(
        "stale",
      );
      expect((await h.plugins.get(h.ownerId, pluginId))!.hosted).toEqual(settled);

      // A third publish is in flight; a snapshot naming no publish never clears it.
      const upload = gate();
      h.setHook(async ({ path }) => {
        if (path !== "upload") return;
        upload.arrive();
        await upload.opened;
      });
      const third = await deploy(1);
      await upload.reached;
      const open = (await h.plugins.get(h.ownerId, pluginId))!.hosted!.operation;
      expect(open).toMatchObject({ operationId: third.operationId, sourceVersion: 1 });
      await h.hostingStore.updateHostedDeployment(h.ownerId, pluginId, {
        ...settled,
        operation: null,
        updatedAt: new Date(),
      });
      expect((await h.plugins.get(h.ownerId, pluginId))!.hosted!.operation).toEqual(open);
      // Nor does one naming another publish replace it.
      expect(
        await h.hostingStore.updateHostedDeployment(h.ownerId, pluginId, {
          ...settled,
          operation: { ...inFlight.operation, operationId: randomUUID() },
        }),
      ).not.toBe("stale");
      expect((await h.plugins.get(h.ownerId, pluginId))!.hosted!.operation).toEqual(open);
      upload.release();
      h.setHook(undefined);
      expect((await h.settledAttempt(third.operationId)).outcome).toBe("live");
      expect((await h.plugins.get(h.ownerId, pluginId))!.hosted!.live?.sourceVersion).toBe(1);
    } finally {
      await h.close();
    }
  });
});
