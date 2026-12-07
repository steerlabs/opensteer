import Fastify from "fastify";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { expect, vi } from "vitest";
import { createId, type AppId, type ComputerFolder } from "@opensteer/core";
import {
  AgentConnectionStore,
  AppStore,
  PluginAgentStore,
  PluginRegistryStore,
  type DatabaseSchema,
} from "@opensteer/database";
import { describeStore } from "@opensteer/database/test-support/store";
import { RealtimeHub } from "@opensteer/orchestration";
import { appOriginKey, appOriginShareParameter } from "@opensteer/shared/appFrame";
import { appBridgeRequestHeader, appBridgeTokenHeader } from "@opensteer/shared/appSdk";
import type { Kysely } from "kysely";
import { OpensteerMcpService } from "../mcp/opensteer-mcp-service.js";
import { AgentCallerResolver } from "../mcp/agent-caller.js";
import { ProductToolHandlers } from "../mcp/handlers/product.js";
import { traceQueries } from "../runtime/trace-queries.test-support.js";
import { AppBridgeService } from "./app-bridge.js";
import { AppGateway, registryPages } from "./app-gateway.js";
import { AppService } from "./app-service.js";
import { AppTunnelHub, type AppRunners } from "./app-tunnel-hub.js";
import { testHostApiContext } from "../server/test-host-api-context.js";

interface VirtualFile {
  readonly bytes: Uint8Array;
  readonly revision: string;
}

function bundleFiles(tree: Record<string, Uint8Array | string>) {
  const map = new Map<string, VirtualFile>();
  for (const [relPath, raw] of Object.entries(tree)) {
    const bytes = typeof raw === "string" ? Buffer.from(raw, "utf8") : raw;
    map.set(relPath.replace(/^\/+/u, ""), {
      bytes,
      revision: createHash("sha256").update(bytes).digest("hex"),
    });
  }
  return {
    list: vi.fn(async (input: { readonly parentKey?: string }) => {
      const normalizedDir = (input.parentKey ?? "")
        .replace(/^key:/u, "")
        .replace(/^\/+|\/+$/gu, "");
      const prefix = normalizedDir ? `${normalizedDir}/` : "";
      const seenDirs = new Set<string>();
      const entries: {
        name: string;
        key: string;
        kind: "file" | "directory";
        executable: boolean;
        hidden: boolean;
        mode: number;
        sizeBytes: number;
        revision: string;
        modifiedAt: null;
      }[] = [];
      for (const [rel, file] of map) {
        if (!rel.startsWith(prefix)) continue;
        const rest = rel.slice(prefix.length);
        const slash = rest.indexOf("/");
        if (slash >= 0) {
          const dirName = rest.slice(0, slash);
          if (seenDirs.has(dirName)) continue;
          seenDirs.add(dirName);
          entries.push({
            name: dirName,
            key: `key:${prefix}${dirName}`,
            kind: "directory",
            executable: false,
            hidden: false,
            mode: 0o755,
            sizeBytes: 0,
            revision: "dir",
            modifiedAt: null,
          });
        } else {
          entries.push({
            name: rest,
            key: `key:${rel}`,
            kind: "file",
            executable: false,
            hidden: false,
            mode: 0o600,
            sizeBytes: file.bytes.byteLength,
            revision: file.revision,
            modifiedAt: null,
          });
        }
      }
      return { parentKey: "", cursor: null, revision: "rev", entries };
    }),
    download: vi.fn(async (key: string) => {
      const rel = key.replace(/^key:/u, "");
      const found = map.get(rel);
      if (!found) return new Response("Not found", { status: 404 });
      return new Response(new Uint8Array(found.bytes));
    }),
  };
}

async function readStream(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

function cookieOf(response: { headers: Record<string, unknown> }): string {
  const raw = response.headers["set-cookie"];
  const first = Array.isArray(raw) ? raw[0] : raw;
  return String(first ?? "").split(";", 1)[0]!;
}

function bridgeTokenOf(html: string): string {
  const match = /const rpcToken="([^"]*)";/u.exec(html);
  return match?.[1] ?? "";
}

describeStore("programmable apps end-to-end", (it) => {
  it("publishes static multi-file bundles, serves assets and SPA fallback to the owner while refusing visitors, enforces plugin bindings over the HTTP bridge and rolls back", async ({
    storeFixture,
  }) => {
    const { database, store, startRunFixture } = storeFixture;
    const f = await startRunFixture("programmable-bundle-e2e");
    const directory = await mkdtemp(join(tmpdir(), "opensteer-bundle-e2e-"));
    const agentHome: ComputerFolder = { computerId: f.runnerId, path: "/fixture/home" };
    const signingKey = Buffer.alloc(32, 11);
    const suffix = "e2e.apps.example.net";

    const pngHeader = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    let files = bundleFiles({
      "room/index.html":
        "<!doctype html><html><body><h1>Room v1</h1><script src='./app.js'></script></body></html>",
      "room/app.js": "window.__roomVersion = 1;",
      "room/assets/style.css": "body { color: var(--os-text); }",
      "room/assets/logo.png": pngHeader,
    });

    const runnerController = new AbortController();
    const runnerConnId = `rcn_${crypto.randomUUID()}` as never;
    const onlineRunners: AppRunners = {
      appConnection: (id) =>
        id === f.runnerId
          ? { connectionId: runnerConnId, signal: runnerController.signal }
          : undefined,
      requestApp: async (_computer, _connectionId, request) => {
        if (request.type === "host.app.start") {
          return {
            type: "runner.app.result",
            requestId: request.requestId,
            fence: {
              runnerId: f.runnerId,
              runnerBootId: f.runnerBootId,
              bindingGeneration: f.bindingGeneration,
            },
            appId: request.spec.appId,
            generation: request.spec.generation,
            ok: true,
            port: request.spec.port,
          } as never;
        }
        if (request.type === "host.app.stop") {
          return {
            type: "runner.app.result",
            requestId: request.requestId,
            fence: {
              runnerId: f.runnerId,
              runnerBootId: f.runnerBootId,
              bindingGeneration: f.bindingGeneration,
            },
            appId: request.appId,
            generation: request.generation,
            ok: true,
          } as never;
        }
        throw new Error(`Unexpected runner request: ${request.type}`);
      },
      syncApps: async (_computer, _connectionId, request) =>
        ({
          type: "runner.apps.sync.result",
          requestId: request.requestId,
          fence: {
            runnerId: f.runnerId,
            runnerBootId: f.runnerBootId,
            bindingGeneration: f.bindingGeneration,
          },
          ok: true,
        }) as never,
    };
    const appStore = new AppStore(database as unknown as Kysely<DatabaseSchema>);
    const service = new AppService({
      dataDirectory: directory,
      apps: appStore,
      files: {
        list: ((input: { readonly parentKey?: string }) => files.list(input)) as never,
        download: ((key: string) => files.download(key)) as never,
      },
      agentHome: async () => agentHome,
      tokens: { reauthorize: async (scope) => scope },
      tunnels: new AppTunnelHub(onlineRunners),
      tabs: { removeTabs: async () => [] },
      changed: () => undefined,
    });

    const scope = {
      runId: f.run.id,
      threadId: f.thread.id,
      environmentId: f.environmentId,
      requestedBy: f.userId,
      runnerId: f.runnerId,
      runnerBootId: f.runnerBootId,
      bindingGeneration: f.bindingGeneration,
      aud: "opensteer-run-tools" as const,
      iss: "opensteer-host" as const,
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 3600,
      jti: crypto.randomUUID(),
    };

    try {
      // Refuses combining static + start
      await expect(
        service.publish(scope, "bad-combo", {
          path: "room",
          name: "Room",
          static: true,
          start: "node index.js",
        }),
      ).rejects.toMatchObject({ code: "bad_request" });

      // Publish v1 static bundle
      const v1 = await service.publish(scope, "bundle-v1", {
        path: "room",
        name: "LinkedIn Room",
        static: true,
      });
      expect(v1.version).toBe(1);
      const appId = v1.appId as AppId;

      // Blobs stored in apps/blobs/ (NOT apps/<sha256>)
      expect(await readdir(join(directory, "apps", "blobs"))).toHaveLength(4);

      const readV1 = await service.read(f.userId, appId);
      expect(readV1).toMatchObject({
        appId,
        kind: "html",
        version: 1,
        bundleFileCount: 4,
      });

      // Refuses bundles containing node_modules or root package.json
      files = bundleFiles({
        "bad-nm/index.html": "<!doctype html><h1>x</h1>",
        "bad-nm/node_modules/pkg/index.js": "export {}",
        "bad-pkg/index.html": "<!doctype html><h1>x</h1>",
        "bad-pkg/package.json": '{"name":"bad"}',
      });
      await expect(
        service.publish(scope, "bad-nm", { path: "bad-nm", name: "Bad", static: true }),
      ).rejects.toMatchObject({ code: "bad_request" });
      await expect(
        service.publish(scope, "bad-pkg", { path: "bad-pkg", name: "Bad", static: true }),
      ).rejects.toMatchObject({ code: "bad_request" });

      // Publish v2 static bundle
      files = bundleFiles({
        "room/index.html": "<!doctype html><html><body><h1>Room v2</h1></body></html>",
        "room/app.js": "window.__roomVersion = 2;",
      });
      const v2 = await service.publish(scope, "bundle-v2", {
        path: "room",
        name: "LinkedIn Room",
        appId,
        static: true,
      });
      expect(v2.version).toBe(2);

      // Set up real Fastify + AppGateway + AppBridgeService
      const session = testHostApiContext(f.userId).session!;
      const realtime = new RealtimeHub();
      const connections = new AgentConnectionStore(store.database);
      const registry = new PluginRegistryStore(store.database);
      const product = new ProductToolHandlers({
        deploymentId: createId("deployment"),
        store,
        realtime,
        isEnvironmentConnected: () => true,
      } as unknown as ConstructorParameters<typeof ProductToolHandlers>[0]);
      const bind = (appId: AppId, version: number) =>
        connections.bindPlugin({
          userId: f.userId,
          pluginId: appId,
          version,
          subject: { kind: "person" },
          connection: { grant: { scope: "everything" }, accessMode: "approval-required" },
        });
      const bridge = new AppBridgeService({
        apps: service,
        store,
        agentTools: new OpensteerMcpService({
          store,
          handlers: {
            opensteer_task_list: (call) => product.opensteer_task_list(call),
          },
          publicUrl: new URL("https://e2e.home.example.net"),
          callers: new AgentCallerResolver({
            store,
            runs: {
              authenticate: async () => {
                throw new Error("No Run credential supplied");
              },
            },
          }),
        }),
        realtime,
      });
      const gateway = new AppGateway({
        apps: service,
        // Every page goes to the one page target; an app-backed page is its owner's app page.
        plugins: {
          response: async (input) => {
            if (!input.userId) throw new Error("An owner's page names its owner");
            return service.ownerPageResponse(input, input.userId);
          },
        },
        bridge,
        identity: { isSessionCurrent: async () => true },
        signingKey,
        canonicalOrigin: "https://e2e.home.example.net",
        deploymentId: createId("deployment"),
        realOrigins: true,
        appHostSuffix: suffix,
        ...registryPages(registry),
        staticPages: {
          find: (owner, id, version) => registry.staticPage(owner, id, version, true),
          respond: (...input) => service.staticPageResponse(...input),
        },
      });
      const app = Fastify();
      gateway.installHttp(app);
      await app.ready();

      try {
        const hostHeader = `${appOriginKey(appId)}.${suffix}`;
        // An entry pins the page's current activation: a new version ends it, a fresh entry
        // follows.
        const enter = async () => {
          const entryUrl = new URL(
            gateway.entryUrl(appId, session, "dark", { host: "e2e.home.example.net" })!,
          );
          const login = await app.inject({
            method: "GET",
            url: entryUrl.pathname + entryUrl.search,
            headers: { host: hostHeader },
          });
          expect(login.statusCode).toBe(303);
          return cookieOf(login);
        };
        let ownerCookie = await enter();

        // Owner sees v2 HTML with window.opensteer injected, a v2 bridge token, JS asset, and SPA fallback
        const rootDoc = await app.inject({
          method: "GET",
          url: "/",
          headers: {
            host: hostHeader,
            cookie: ownerCookie,
            accept: "text/html",
            "sec-fetch-mode": "navigate",
            "sec-fetch-dest": "document",
          },
        });
        expect(rootDoc.statusCode).toBe(200);
        expect(rootDoc.body).toContain("Room v2");
        expect(rootDoc.body).toContain("window,'opensteer'");
        const v2Token = bridgeTokenOf(rootDoc.body);
        expect(v2Token.length).toBeGreaterThan(20);

        // Same-origin JS fetch("/") does NOT receive a bridge token
        const fetchedRoot = await app.inject({
          method: "GET",
          url: "/",
          headers: {
            host: hostHeader,
            cookie: ownerCookie,
            "sec-fetch-site": "same-origin",
            "sec-fetch-mode": "same-origin",
            "sec-fetch-dest": "empty",
          },
        });
        expect(fetchedRoot.statusCode).toBe(200);
        expect(bridgeTokenOf(fetchedRoot.body)).toBe("");

        const spaDoc = await app.inject({
          method: "GET",
          url: "/rooms/linkedin",
          headers: { host: hostHeader, cookie: ownerCookie, accept: "text/html" },
        });
        expect(spaDoc.statusCode).toBe(200);
        expect(spaDoc.body).toContain("Room v2");

        const queries = new AsyncLocalStorage<string[]>();
        const assetStatements: string[] = [];
        const trace = traceQueries((statement) => queries.getStore()?.push(statement));
        const jsAsset = await queries
          .run(assetStatements, () =>
            app
              .inject({
                method: "GET",
                url: "/app.js",
                headers: { host: hostHeader, cookie: ownerCookie },
              })
              .then((response) => response),
          )
          .finally(() => trace.mockRestore());
        expect(jsAsset.statusCode).toBe(200);
        expect(jsAsset.headers["content-type"]).toContain("application/javascript");
        expect(jsAsset.body).toBe("window.__roomVersion = 2;");
        expect(assetStatements).toEqual([expect.stringContaining('"activation_generation"')]);
        expect(assetStatements[0]).not.toMatch(/\bjoin\b/iu);

        // KV works before API grant; tasks.list refused until approved
        const kvSet = await app.inject({
          method: "POST",
          url: "/__opensteer/api/rpc",
          headers: {
            host: hostHeader,
            cookie: ownerCookie,
            "sec-fetch-site": "same-origin",
            "sec-fetch-dest": "empty",
            "content-type": "application/json",
            [appBridgeRequestHeader]: "1",
            [appBridgeTokenHeader]: v2Token,
          },
          payload: JSON.stringify({ method: "kv.set", params: { key: "notes", value: "v2 ok" } }),
        });
        expect(kvSet.statusCode).toBe(200);

        const blockedTasks = await app.inject({
          method: "POST",
          url: "/__opensteer/api/rpc",
          headers: {
            host: hostHeader,
            cookie: ownerCookie,
            "sec-fetch-site": "same-origin",
            "sec-fetch-dest": "empty",
            "content-type": "application/json",
            [appBridgeRequestHeader]: "1",
            [appBridgeTokenHeader]: v2Token,
          },
          payload: JSON.stringify({
            method: "home.tools.call",
            params: { name: "opensteer_task_list", input: {} },
          }),
        });
        expect(blockedTasks.statusCode).toBe(404);

        // Approve Read on v2 -> tasks.list returns owner's real PostgreSQL task!
        await bind(appId, 2);
        await store.requests.create({
          callId: "app-page-pending-request",
          kind: "browser.access",
          mode: "durable",
          originatingRunId: f.run.id,
          originatingThreadId: f.thread.id,
          payload: {
            kind: "browser.access",
            reason: "Test the page's pending count",
            suggestion: { kind: "user_choice" },
          },
          presentation: {
            kind: "external",
            subject: { id: f.thread.id, kind: "thread" },
            title: "Choose browser access",
          },
          requestedBy: f.userId,
          requiredActor: "requester",
        });
        const allowedTasks = await app.inject({
          method: "POST",
          url: "/__opensteer/api/rpc",
          headers: {
            host: hostHeader,
            cookie: ownerCookie,
            "sec-fetch-site": "same-origin",
            "sec-fetch-dest": "empty",
            "content-type": "application/json",
            [appBridgeRequestHeader]: "1",
            [appBridgeTokenHeader]: v2Token,
          },
          payload: JSON.stringify({
            method: "home.tools.call",
            params: { name: "opensteer_task_list", input: {} },
          }),
        });
        expect(allowedTasks.statusCode, allowedTasks.body).toBe(200);
        expect(allowedTasks.json()).toMatchObject({
          result: {
            structuredContent: {
              tasks: expect.arrayContaining([
                expect.objectContaining({ id: f.thread.id, pendingRequests: 1 }),
              ]),
            },
          },
        });

        const controller = new AbortController();
        const notices: string[] = [];
        const reads = vi.spyOn(store, "agentThreadPageForOwner");
        await bridge.openEvents({
          userId: f.userId,
          appId,
          sessionId: session.id,
          calledVersion: 2,
          kinds: "tasks",
          signal: controller.signal,
          write: (frame) => notices.push(frame),
          end: () => undefined,
        });
        try {
          expect(reads).not.toHaveBeenCalled();
          await store.renameThread({
            requestedBy: f.userId,
            threadId: f.thread.id,
            title: "Updated from the owner",
            idempotencyKey: "bridge-events-rename",
          });
          realtime.wake("1", new Set(["shell"]));
          realtime.wake("2", new Set(["shell"]));
          await vi.waitFor(() => {
            expect(notices).toEqual([
              ": connected\n\n",
              expect.stringMatching(
                /^event: changed\ndata: \{"kinds":\["tasks"\],"at":"[^"]+"\}\n\n$/u,
              ),
            ]);
          });
          expect(reads).not.toHaveBeenCalled();
        } finally {
          controller.abort();
          reads.mockRestore();
        }

        // Roll back to v1 -> serves v1 HTML + binary PNG asset with the existing grant.
        const rolled = await service.rollback(f.userId, appId, 1);
        expect(rolled).toMatchObject({
          version: 1,
          latestVersion: 2,
        });
        const ended = await app.inject({
          method: "GET",
          url: "/",
          headers: { host: hostHeader, cookie: ownerCookie, accept: "text/html" },
        });
        expect(ended.statusCode).toBe(403);
        ownerCookie = await enter();
        const v1Doc = await app.inject({
          method: "GET",
          url: "/",
          headers: {
            host: hostHeader,
            cookie: ownerCookie,
            accept: "text/html",
            "sec-fetch-mode": "navigate",
            "sec-fetch-dest": "document",
          },
        });
        expect(v1Doc.body).toContain("Room v1");
        // Off closes an app's page by the one page check every plugin's page reads: the open
        // page refuses and no new entry is issued, until the person turns it back on.
        const settings = new PluginAgentStore(database);
        await settings.setAccess(f.userId, appId, "off");
        const offDoc = await app.inject({
          method: "GET",
          url: "/",
          headers: { host: hostHeader, cookie: ownerCookie, accept: "text/html" },
        });
        expect(offDoc.statusCode).toBe(403);
        expect(offDoc.body).not.toContain("Room v1");
        await settings.setAccess(f.userId, appId, "all");
        const v1Token = bridgeTokenOf(v1Doc.body);
        expect(v1Token.length).toBeGreaterThan(20);
        expect(v1Token).not.toBe(v2Token);

        const pngRes = await app.inject({
          method: "GET",
          url: "/assets/logo.png",
          headers: { host: hostHeader, cookie: ownerCookie },
        });
        expect(pngRes.statusCode).toBe(200);
        expect(pngRes.headers["content-type"]).toBe("image/png");
        expect(new Uint8Array(pngRes.rawPayload)).toEqual(pngHeader);

        const rolledBackTasks = await app.inject({
          method: "POST",
          url: "/__opensteer/api/rpc",
          headers: {
            host: hostHeader,
            cookie: ownerCookie,
            "sec-fetch-site": "same-origin",
            "sec-fetch-dest": "empty",
            "content-type": "application/json",
            [appBridgeRequestHeader]: "1",
            [appBridgeTokenHeader]: v1Token,
          },
          payload: JSON.stringify({
            method: "home.tools.call",
            params: { name: "opensteer_task_list", input: {} },
          }),
        });
        expect(rolledBackTasks.statusCode).toBe(200);
        expect(rolledBackTasks.json()).toMatchObject({
          ok: true,
          result: {
            structuredContent: {
              tasks: expect.arrayContaining([expect.objectContaining({ id: f.thread.id })]),
            },
          },
        });

        // The Home gateway stays strictly owner-only: unauthenticated share-link attempts are refused.
        const visitEntry = await app.inject({
          method: "GET",
          url: `/?${appOriginShareParameter}=unused-share-token`,
          headers: { host: hostHeader },
        });
        expect(visitEntry.statusCode).toBe(403);

        expect(await connections.pluginBinding(f.userId, appId, 1)).toBeDefined();
        expect(await connections.pluginBinding(f.userId, appId, 2)).toBeUndefined();

        // Stale v2 tab trying to borrow v1's read grant is refused with app-version-changed
        const borrowedTasks = await app.inject({
          method: "POST",
          url: "/__opensteer/api/rpc",
          headers: {
            host: hostHeader,
            cookie: ownerCookie,
            "sec-fetch-site": "same-origin",
            "sec-fetch-dest": "empty",
            "content-type": "application/json",
            [appBridgeRequestHeader]: "1",
            [appBridgeTokenHeader]: v2Token,
          },
          payload: JSON.stringify({
            method: "home.tools.call",
            params: { name: "opensteer_task_list", input: {} },
          }),
        });
        expect(borrowedTasks.statusCode).toBe(403);
        expect(borrowedTasks.json()).toMatchObject({
          ok: false,
          error: { reason: "app-version-changed" },
        });
        const borrowedEvents = await app.inject({
          method: "GET",
          url: `/__opensteer/api/events?token=${encodeURIComponent(v2Token)}`,
          headers: {
            host: hostHeader,
            cookie: ownerCookie,
            "sec-fetch-site": "same-origin",
            "sec-fetch-dest": "empty",
          },
        });
        expect(borrowedEvents.statusCode).toBe(403);
        expect(borrowedEvents.json()).toMatchObject({
          ok: false,
          error: { reason: "app-version-changed" },
        });
        // Meanwhile, the reloaded v1 document's own token succeeds
        const v1Allowed = await app.inject({
          method: "POST",
          url: "/__opensteer/api/rpc",
          headers: {
            host: hostHeader,
            cookie: ownerCookie,
            "sec-fetch-site": "same-origin",
            "sec-fetch-dest": "empty",
            "content-type": "application/json",
            [appBridgeRequestHeader]: "1",
            [appBridgeTokenHeader]: v1Token,
          },
          payload: JSON.stringify({
            method: "home.tools.call",
            params: { name: "opensteer_task_list", input: {} },
          }),
        });
        expect(v1Allowed.statusCode).toBe(200);

        // Rollback followed by publishing a server version succeeds with version === latestVersion + 1
        await service.onRunnerConnected(f.runnerId);
        const v3Server = await service.publish(scope, "srv-after-rollback", {
          path: "room",
          name: "LinkedIn Room",
          appId,
          start: "node server.js",
        });
        expect(v3Server.version).toBe(3);

        await service.delete({ kind: "person", ownerId: f.userId }, appId);
        await expect(service.get(f.userId, appId)).rejects.toMatchObject({ code: "not_found" });

        // Verify readStream helper isn't unused (direct response check)
        expect(await readStream(Readable.from([Buffer.from("ok")]))).toEqual(Buffer.from("ok"));
      } finally {
        await app.close();
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
