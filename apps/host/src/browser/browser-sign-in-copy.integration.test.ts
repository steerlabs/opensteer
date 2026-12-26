import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { EventEmitter, once } from "node:events";
import type { BrowserCookie } from "@opensteer/browser-profile/cookies";
import { siteCookieReplacementBatch } from "@opensteer/browser-runtime-core";
import {
  createId,
  isRaisedBeforeEffect,
  OpensteerError,
  raisedBeforeEffect,
  type AgentGrant,
} from "@opensteer/core";
import {
  admitCommand,
  AgentConnectionStore,
  assertCommandAdmitted,
  assertHomeMayStartWork,
  BrowserHistoryStore,
  BrowserSourceStore,
  RequestStore,
} from "@opensteer/database";
import { describeStore } from "@opensteer/database/test-support/store";
import {
  BrowserSurfaceIdSchema,
  type BrowserClientMessage,
  type BrowserRuntimeServerMessage,
  type HostApiServerContext,
} from "@opensteer/protocol";
import { browserSourceWireCurrent } from "@opensteer/protocol/browser-sources";
import { commandAgentOutput, commandTable } from "@opensteer/protocol/command-table";
import { sql } from "kysely";
import { expect, vi } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import { OperationOutcomeUnknown } from "../agent-work/agent-work-service.js";
import { personActor, type CommandProposal } from "../commands/actor.js";
import { agentCommandDoor, agentCommandRegistry } from "../commands/agent-door.js";
import { commandAttempts } from "../commands/command-effect.js";
import { assertCallerStanding, dispatchCommand, type CommandDoor } from "../commands/dispatch.js";
import { createCommandRegistry } from "../commands/registry.js";
import type { ConnectionCaller } from "../mcp/agent-caller.js";
import { ownerBrowserSourceCommand } from "../server/browser-source-registration.js";
import { BrowserLocalProfiles } from "./browser-local-profiles.js";
import { BrowserService, type BrowserRuntimeConnection } from "./browser-service.js";
import { BrowserSourceService } from "./browser-source-service.js";
import { HostedCatalog } from "./hosted-catalog.js";
import { HostedAccount, HostedHome } from "./hosted-home.js";
import { page } from "./hosted-browser.test-support.js";

const homeOrigin = "https://my-opensteer.test";

function cookie(domain: string, name: string, value: string): BrowserCookie {
  return {
    domain,
    expires: -1,
    httpOnly: true,
    name,
    path: "/",
    sameSite: "Lax",
    secure: true,
    value,
  };
}

type StorageFrame = Extract<BrowserClientMessage, { type: "state.storage" }>;
/** What each address of a fake Mac profile keeps, as the text its page packs. */
type FakeStorage = Map<string, string>;
type ImportHookResult =
  | "reply"
  | "drop-and-close"
  | {
      readonly error: {
        readonly code: "bad_message" | "conflict";
        readonly message: string;
        readonly retryable: boolean;
        readonly unsent?: true;
      };
    }
  | Promise<"reply" | "drop-and-close">;

type ExportHookResult =
  | {
      readonly cookies?: BrowserCookie[];
      readonly error: {
        readonly code: "conflict" | "bad_message";
        readonly message: string;
        readonly retryable: boolean;
      } | null;
      readonly nextAfterSite?: string;
      readonly skipped?: { readonly site: string; readonly reason: "too-large" }[];
    }
  | undefined;

type ExportHook = (
  msg: Extract<BrowserClientMessage, { type: "state.export" }>,
  jar: readonly BrowserCookie[],
) => ExportHookResult | Promise<ExportHookResult>;

class FakeMacRuntimeSocket extends EventEmitter implements BrowserRuntimeConnection {
  readyState: number = WebSocket.OPEN;
  closed = false;
  readonly sessionId: string;
  readonly initialPage: {
    readonly operationKey: string;
    readonly navigation: "blank";
    readonly surfaceId: import("@opensteer/protocol").BrowserSurfaceId;
  };
  readonly received: BrowserClientMessage[] = [];
  readonly #jar: BrowserCookie[];
  /** Absent: the Mac app of an earlier release. */
  storage: FakeStorage | undefined;
  onStorage:
    ((frame: StorageFrame) => "drop-and-close" | "open" | "says-nothing" | undefined) | undefined;
  readonly #parts: string[] = [];
  readonly #onImport:
    | ((
        msg: Extract<BrowserClientMessage, { type: "state.import" }>,
        socket: FakeMacRuntimeSocket,
      ) => ImportHookResult)
    | undefined;
  readonly #onExport: ExportHook | undefined;

  constructor(
    sessionId: string,
    jar: BrowserCookie[],
    onImport?: (
      msg: Extract<BrowserClientMessage, { type: "state.import" }>,
      socket: FakeMacRuntimeSocket,
    ) => ImportHookResult,
    onExport?: ExportHook,
  ) {
    super();
    this.sessionId = sessionId;
    this.#jar = jar;
    this.#onImport = onImport;
    this.#onExport = onExport;
    const tabId = BrowserSurfaceIdSchema.parse(`bsf_${randomUUID()}`);
    this.initialPage = { operationKey: sessionId, navigation: "blank", surfaceId: tabId };
    queueMicrotask(() => {
      this.#reply({
        access: "read-write",
        dialog: null,
        sessionId: sessionId as never,
        state: "ready",
        type: "browser.snapshot",
        targetedStreamingVersion: 1,
      });
      this.#reply({ type: "browser.tabs", stream: { op: "begin", generation: "fixture" } });
      this.#reply({
        type: "browser.tabs",
        stream: {
          op: "rows",
          rows: [
            {
              id: tabId,
              state: "live",
              title: "Blank",
              url: "about:blank",
              icon: null,
              order: 0,
              openerId: null,
              documentId: "doc-1",
              geometryRevision: 0,
              loading: false,
              navigationFailed: false,
              canGoBack: false,
              canGoForward: false,
              sizedByAgent: false,
            },
          ],
        },
      });
      this.#reply({
        type: "browser.tabs",
        stream: {
          op: "end",
          revision: 0,
          count: 1,
          meta: { activeId: tabId, inventoryRevision: 1 },
        },
      });
    });
  }

  send(data: string, _options: { readonly binary: false }, callback: (error?: Error) => void) {
    const message = JSON.parse(data) as BrowserClientMessage;
    this.received.push(message);
    callback();
    if (message.type === "state.export") {
      const replyExport = (custom: ExportHookResult) =>
        queueMicrotask(() =>
          this.#reply(
            (custom
              ? { ...custom, operationId: message.operationId, type: "state.export.result" }
              : {
                  cookies: [...this.#jar],
                  error: null,
                  operationId: message.operationId,
                  type: "state.export.result",
                }) as BrowserRuntimeServerMessage,
          ),
        );
      const custom = this.#onExport?.(message, this.#jar);
      if (custom instanceof Promise) void custom.then(replyExport);
      else replyExport(custom);
    } else if (message.type === "state.storage") {
      queueMicrotask(() => this.#answerStorage(message));
    } else if (message.type === "state.import") {
      const applyAndReply = (
        mode:
          | "reply"
          | "drop-and-close"
          | {
              readonly error: {
                readonly code: "bad_message" | "conflict";
                readonly message: string;
                readonly retryable: boolean;
                readonly unsent?: true;
              };
            },
      ) => {
        if (mode === "drop-and-close") {
          queueMicrotask(() => this.close(1006, "lost mid-transfer"));
          return;
        }
        if (typeof mode === "object") {
          queueMicrotask(() =>
            this.#reply({
              error: mode.error,
              operationId: message.operationId,
              type: "state.import.result",
            }),
          );
          return;
        }
        const batch = siteCookieReplacementBatch(message.site, this.#jar, message.cookies);
        const removed = new Set(
          batch
            .filter(
              (entry) => entry.expires !== undefined && entry.expires >= 0 && entry.expires <= 1,
            )
            .map((entry) => {
              const host = (entry.domain ?? (entry.url ? new URL(entry.url).hostname : "")).replace(
                /^\./u,
                "",
              );
              return `${host}:${entry.path ?? "/"}:${entry.name}`;
            }),
        );
        for (let i = this.#jar.length - 1; i >= 0; i--) {
          const current = this.#jar[i]!;
          const key = `${current.domain.replace(/^\./u, "")}:${current.path}:${current.name}`;
          if (removed.has(key)) this.#jar.splice(i, 1);
        }
        for (const next of message.cookies) {
          const idx = this.#jar.findIndex(
            (c) => c.domain === next.domain && c.path === next.path && c.name === next.name,
          );
          if (idx >= 0) this.#jar[idx] = next;
          else this.#jar.push(next);
        }
        queueMicrotask(() =>
          this.#reply({
            error: null,
            operationId: message.operationId,
            type: "state.import.result",
          }),
        );
      };
      const outcome = this.#onImport?.(message, this) ?? "reply";
      if (outcome instanceof Promise) void outcome.then(applyAndReply);
      else applyAndReply(outcome);
    }
  }

  #answerStorage(frame: StorageFrame): void {
    const { offset, operationId, origin, write } = frame;
    if (!this.storage) throw new Error("An earlier Mac app was sent a frame it does not know.");
    const answer = { error: null, operationId, type: "state.storage.result" } as const;
    const mode = this.onStorage?.(frame);
    if (mode === "drop-and-close") return this.close(1006, "lost mid-storage");
    if (origin === null || mode === "says-nothing") return this.#reply(answer);
    if (!write) {
      const text = this.storage.get(origin) ?? "";
      const part = text.slice(offset, offset + 4);
      return this.#reply({ ...answer, read: { part, size: text.length, partial: false } });
    }
    if (offset === 0) this.#parts.length = 0;
    this.#parts.push(write.part);
    if (offset + write.part.length < write.size) return this.#reply({ ...answer, written: "more" });
    if (mode === "open") return this.#reply({ ...answer, written: "open" });
    this.storage.set(origin, this.#parts.join(""));
    this.#reply({ ...answer, written: "written" });
  }

  close(code = 1000, reason = ""): void {
    if (this.readyState === WebSocket.CLOSED) return;
    this.readyState = WebSocket.CLOSED;
    this.closed = true;
    queueMicrotask(() => this.emit("close", code, Buffer.from(reason)));
  }

  terminate(): void {
    this.close(1006);
  }

  #reply(message: BrowserRuntimeServerMessage): void {
    this.emit("message", Buffer.from(JSON.stringify(message)), false);
  }
}

/** The person's own door, with the attempts it records in this database. */
function personDoor(
  database: Parameters<typeof commandAttempts>[0],
  service: BrowserSourceService,
) {
  const registry = createCommandRegistry({
    triggers: {} as never,
    channels: {} as never,
    browserSources: {
      authority: {} as never,
      canonicalOrigin: homeOrigin,
      currentRoute: async () => null,
      deploymentName: async () => "Test",
      passwords: {} as never,
      personal: true,
      revalidateSession: async () => {},
      service,
      signInvitation: () => "",
    },
    handleCoreCommand: async () => {
      throw new Error("unused");
    },
    secretDigestKey: Buffer.alloc(32),
  });
  return { registry, attempts: commandAttempts(database) } satisfies CommandDoor;
}
const personContext = (ownerId: import("@opensteer/core").UserId) =>
  ({
    session: { id: createId("authSession"), user: { id: ownerId } },
    surface: "canonical",
  }) as unknown as HostApiServerContext;

describeStore("browser.sign-in.copy (profile-to-profile transfer)", (it) => {
  async function setup(storeFixture: {
    startRunFixture(name: string): Promise<{
      userId: import("@opensteer/core").UserId;
      runnerId: import("@opensteer/core").RunnerId;
      environmentId: import("@opensteer/core").EnvironmentId;
      threadId: import("@opensteer/core").ThreadId;
      run: { id: import("@opensteer/core").RunId };
    }>;
    store: import("@opensteer/database").OpensteerStore;
    database: import("@opensteer/database").OpensteerStore["database"];
  }) {
    const run = await storeFixture.startRunFixture("browser-transfer");
    const { store, database } = storeFixture;
    const { userId: ownerId, runnerId, environmentId } = run;
    const { deploymentId } = await database
      .selectFrom("deployments")
      .select("id as deploymentId")
      .where("singletonKey", "=", "primary")
      .executeTakeFirstOrThrow();
    await database
      .updateTable("runners")
      .set({ allowedModules: sql`'["agents","browser"]'::jsonb` })
      .where("id", "=", runnerId)
      .execute();

    // Cloud target profile (asleep — never starts a BrowserSession row; wakes via hosted.agent()).
    const cloudCatalog = (await HostedCatalog.create(
      store,
      "cloud-dest",
      ownerId,
      runnerId,
      [environmentId],
      () => {},
    ))!;
    await cloudCatalog.hint({
      browserId: cloudCatalog.browserId,
      tabs: [{ ...page("home"), url: "https://github.com/" }],
      closed: [],
      visits: [],
    });

    // Two Mac profiles on a fake Runner, cloned from the fixture's enrolled computer.
    const macRunnerId = createId("runner");
    const macDeviceId = createId("device");
    const baseRunner = await database
      .selectFrom("runners")
      .selectAll()
      .where("id", "=", runnerId)
      .executeTakeFirstOrThrow();
    const baseDevice = await database
      .selectFrom("devices")
      .selectAll()
      .where("id", "=", await store.requireSelfDeviceId(runnerId))
      .executeTakeFirstOrThrow();
    await database
      .insertInto("runners")
      .values({
        ...baseRunner,
        id: macRunnerId,
        name: "My Mac",
        kind: "local",
        ownerKind: "user",
        ownerUserId: ownerId,
        enrollmentTokenHash: `sha256:${macRunnerId}`,
        publicKeyFingerprint: `sha256:key-${macRunnerId}`,
        capabilities: sql`'[]'::jsonb`,
        allowedModules: sql`'["browser"]'::jsonb`,
        moduleDescriptors: sql`'{}'::jsonb`,
      })
      .execute();
    await database
      .insertInto("devices")
      .values({
        ...baseDevice,
        id: macDeviceId,
        ownerKind: "user",
        ownerUserId: ownerId,
        name: "My Mac",
        kind: "computer",
        platform: "macos",
        accessPolicy: sql`'{"reach":"owner","use":true,"browser":true}'::jsonb`,
      })
      .execute();
    await database
      .insertInto("deviceDrivers")
      .values({
        deviceId: macDeviceId,
        runnerId: macRunnerId,
        role: "self",
        generation: 1,
      })
      .execute();

    const macJars = new Map<string, BrowserCookie[]>();
    const macStorage = new Map<string, FakeStorage>();
    let storageHook: ((profileId: string) => FakeMacRuntimeSocket["onStorage"]) | undefined;
    const macSockets: { readonly profileId: string; readonly socket: FakeMacRuntimeSocket }[] = [];
    let macOnline = true;
    let importHook:
      | ((
          msg: Extract<BrowserClientMessage, { type: "state.import" }>,
          socket: FakeMacRuntimeSocket,
        ) => ImportHookResult)
      | undefined;
    let exportHook: ExportHook | undefined;

    const browser = new BrowserService({
      deploymentId,
      hostOrigin: new URL(homeOrigin),
      localProfiles: new BrowserLocalProfiles({
        deploymentId,
        baseUrl: new URL(homeOrigin),
        repository: store,
      }),
      repository: cloudCatalog.store,
      tabs: cloudCatalog.tabs,
      tabPlaces: {
        write: (input) => cloudCatalog.store.recordRunTabPlace(input),
        notice: () => {},
      },
      signer: {
        issue: (claims: { sessionId: string; profileId?: string | null }) => JSON.stringify(claims),
      } as never,
      personal: true,
      onSessionsChanged: () => {},
      targetResolver: {
        placements: () => [
          {
            available: true,
            name: "My Mac",
            runnerId: macRunnerId,
            runtimeId: "mac-rt",
          } as never,
        ],
        resolve: (selector) => {
          if (selector.runnerId !== macRunnerId || !macOnline) return undefined;
          return {
            placementKey: `${macRunnerId}:mac-rt`,
            runtimeId: "mac-rt",
            localProfileStorage: {
              engine: "electron",
              storageInstanceId: "20000000-0000-4000-8000-000000000001",
            },
            stateImport: true,
            stateExport: true,
            siteStorage: macStorage.size > 0,
            connect: (ticket) => {
              const claims = JSON.parse(ticket) as {
                sessionId: string;
                identity?: { binding?: { profileId?: string } };
              };
              const profileId = claims.identity?.binding?.profileId ?? "";
              const jar = macJars.get(profileId) ?? [];
              macJars.set(profileId, jar);
              const socket = new FakeMacRuntimeSocket(
                claims.sessionId,
                jar,
                (msg, s) => (importHook ? importHook(msg, s) : "reply"),
                (msg, j) => exportHook?.(msg, j),
              );
              socket.storage = macStorage.get(profileId);
              socket.onStorage = storageHook?.(profileId);
              macSockets.push({ profileId, socket });
              return socket;
            },
          };
        },
      },
    });
    const home = new HostedHome(
      cloudCatalog,
      new HostedAccount(cloudCatalog.store, new URL("https://account.test"), vi.fn()),
    );
    browser.hosted = home;

    const macA = await browser.createProfile({
      ownerId,
      name: "Mac Source",
      idempotencyKey: `prof-a-${randomUUID()}`,
      homeRunnerId: macRunnerId,
    });
    const macB = await browser.createProfile({
      ownerId,
      name: "Mac Target",
      idempotencyKey: `prof-b-${randomUUID()}`,
      homeRunnerId: macRunnerId,
    });

    // Cloud mock CDP server.
    const cdpDoor = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await once(cdpDoor, "listening");
    const cdpAddr = cdpDoor.address();
    if (!cdpAddr || typeof cdpAddr === "string") throw new Error("No CDP address");
    const cdpUrl = `ws://127.0.0.1:${cdpAddr.port}`;
    const cloudWakeSpy = vi.spyOn(home.main, "agent").mockResolvedValue(cdpUrl);

    const cloudJar: BrowserCookie[] = [];
    let cloudDropOnChunk: number | null = null;
    let cloudFailGetCookies = false;
    let cloudOutdated = false;
    let cloudSetCalls = 0;

    cdpDoor.on("connection", (socket) => {
      let chunk = 0;
      socket.on("message", (raw) => {
        const msg = JSON.parse(raw.toString()) as {
          id: number;
          method: string;
          params?: Record<string, unknown>;
          sessionId?: string;
        };
        const reply = (result: unknown) =>
          socket.send(
            JSON.stringify({
              id: msg.id,
              result,
              ...(msg.sessionId ? { sessionId: msg.sessionId } : {}),
            }),
          );
        if (msg.method === "Target.setDiscoverTargets") return reply({});
        if (msg.method === "Opensteer.tabs")
          return reply({
            tabs: [
              {
                id: "home",
                targetId: "T-home",
                url: "https://github.com/",
                title: "GitHub",
                openerId: null,
                contextId: "",
              },
            ],
          });
        if (msg.method === "Storage.getCookies") {
          if (cloudOutdated) {
            socket.send(
              JSON.stringify({
                id: msg.id,
                error: { code: -32601, message: "'Storage.getCookies' wasn't found" },
                ...(msg.sessionId ? { sessionId: msg.sessionId } : {}),
              }),
            );
            return;
          }
          if (cloudFailGetCookies) {
            socket.terminate();
            return;
          }
          return reply({ cookies: [...cloudJar] });
        }
        if (msg.method === "Target.attachToTarget") return reply({ sessionId: "flush-s" });
        if (msg.method === "Storage.setCookies") {
          if (cloudOutdated) {
            socket.send(
              JSON.stringify({
                id: msg.id,
                error: { code: -32601, message: "'Storage.setCookies' wasn't found" },
                ...(msg.sessionId ? { sessionId: msg.sessionId } : {}),
              }),
            );
            return;
          }
          chunk++;
          cloudSetCalls++;
          if (cloudDropOnChunk !== null && chunk === cloudDropOnChunk) {
            cloudDropOnChunk = null;
            socket.terminate();
            return;
          }
          const incoming = (msg.params?.cookies ?? []) as Array<{
            name: string;
            value: string;
            domain?: string;
            url?: string;
            path?: string;
            expires?: number;
            httpOnly?: boolean;
            secure?: boolean;
            sameSite?: "Strict" | "Lax" | "None";
          }>;
          for (const item of incoming) {
            const domain =
              item.domain ?? (item.url ? new URL(item.url).hostname : "unknown.invalid");
            const path = item.path ?? "/";
            const idx = cloudJar.findIndex(
              (c) =>
                c.domain.replace(/^\./u, "") === domain.replace(/^\./u, "") &&
                c.path === path &&
                c.name === item.name,
            );
            if (item.expires !== undefined && item.expires >= 0 && item.expires <= 1) {
              if (idx >= 0) cloudJar.splice(idx, 1);
            } else {
              const next: BrowserCookie = {
                domain,
                expires: item.expires ?? -1,
                httpOnly: item.httpOnly ?? false,
                hostOnly: !domain.startsWith("."),
                name: item.name,
                path,
                ...(item.sameSite ? { sameSite: item.sameSite } : {}),
                secure: item.secure ?? true,
                value: item.value,
              };
              if (idx >= 0) cloudJar[idx] = next;
              else cloudJar.push(next);
            }
          }
          return reply({});
        }
        return reply({});
      });
    });

    const hostKey = generateKeyPairSync("ed25519");
    const sources = new BrowserSourceService({
      browser,
      canonicalOrigin: homeOrigin,
      currentRoute: async () => null,
      deploymentId,
      requests: new RequestStore(database),
      sign: (bytes) => sign(null, bytes, hostKey.privateKey).toString("base64url"),
      store: new BrowserSourceStore(database),
    });
    const sourceServer = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await once(sourceServer, "listening");
    const sourceAddr = sourceServer.address();
    if (!sourceAddr || typeof sourceAddr === "string") throw new Error("No source port");
    sourceServer.on("connection", (socket, request) => {
      const query = new URL(request.url ?? "/", "http://127.0.0.1").searchParams;
      sources.acceptSocket(socket, homeOrigin, "127.0.0.1", query);
    });

    const pairAndConnectChrome = async (options: {
      readonly wire: 4 | 5;
      readonly canListSites?: boolean;
      readonly listSites?: readonly string[];
      readonly exportSite: (site: string) =>
        | {
            readonly status: "exported";
            readonly cookies: BrowserCookie[];
            readonly partialPermissions?: true;
          }
        | {
            readonly status: "stopped" | "chrome-blocked" | "no-state";
            readonly partialPermissions?: true;
          };
    }) => {
      const pairing = await sources.createPairing({
        caller: { sessionId: null, onThisMac: true },
        ownerId,
        route: null,
      });
      const paired = await sources.pair(
        {
          code: pairing.code,
          name: `Chrome v${options.wire}`,
          origin: homeOrigin,
          replaces: null,
          routeGeneration: null,
          version: options.wire,
        },
        homeOrigin,
        "127.0.0.1",
      );
      const url =
        options.wire >= 5
          ? `ws://127.0.0.1:${sourceAddr.port}/?wire=${options.wire}`
          : `ws://127.0.0.1:${sourceAddr.port}/`;
      const ws = new WebSocket(url);
      await once(ws, "open");
      const ready = Promise.withResolvers<void>();
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString()) as {
          type: string;
          operationId?: string;
          site?: string;
        };
        if (msg.type === "source.proof") {
          ws.send(
            JSON.stringify({
              type: "source.hello",
              sourceId: paired.sourceId,
              token: paired.token,
              version: options.wire,
              ...(options.canListSites ? { canListSites: true } : {}),
            }),
          );
        } else if (msg.type === "source.ready") {
          ready.resolve();
        } else if (msg.type === "source.sites" && msg.operationId) {
          ws.send(
            JSON.stringify({
              type: "source.sites.result",
              operationId: msg.operationId,
              sites: options.listSites ?? [],
            }),
          );
        } else if (msg.type === "source.export" && msg.operationId && msg.site) {
          const outcome = options.exportSite(msg.site);
          ws.send(
            JSON.stringify({
              type: "source.export.result",
              operationId: msg.operationId,
              result:
                outcome.status === "exported"
                  ? {
                      status: "exported",
                      snapshot: { cookies: outcome.cookies, origins: [] },
                      ...(outcome.partialPermissions ? { partialPermissions: true } : {}),
                    }
                  : {
                      status: outcome.status,
                      ...(outcome.partialPermissions ? { partialPermissions: true } : {}),
                    },
            }),
          );
        }
      });
      ws.send(
        JSON.stringify({
          type: "source.challenge",
          nonce: randomUUID(),
          origin: homeOrigin,
          routeGeneration: null,
          sourceId: paired.sourceId,
        }),
      );
      await ready.promise;
      return {
        sourceId: paired.sourceId,
        close: () =>
          new Promise<void>((resolve) => {
            if (ws.readyState === WebSocket.CLOSED) return resolve();
            ws.once("close", () => resolve());
            ws.close();
          }),
      };
    };

    const cleanup = async () => {
      await sources.close();
      await browser.close();
      await new Promise<void>((resolve) => sourceServer.close(() => resolve()));
      await new Promise<void>((resolve) => cdpDoor.close(() => resolve()));
    };

    return {
      ownerId,
      deploymentId,
      database,
      browser,
      sources,
      cloudProfileId: cloudCatalog.profileId,
      cloudJar,
      cloudWakeSpy,
      macAId: macA.id,
      macBId: macB.id,
      macDeviceId,
      macJars,
      macStorage,
      macSockets,
      setStorageHook: (hook: typeof storageHook) => {
        storageHook = hook;
      },
      setImportHook: (fn: typeof importHook) => {
        importHook = fn;
      },
      setExportHook: (fn: ExportHook | undefined) => {
        exportHook = fn;
      },
      setMacOnline: (online: boolean) => {
        macOnline = online;
      },
      setCloudDropOnChunk: (n: number | null) => {
        cloudDropOnChunk = n;
      },
      setCloudFailGetCookies: (fail: boolean) => {
        cloudFailGetCookies = fail;
      },
      setCloudOutdated: (outdated: boolean) => {
        cloudOutdated = outdated;
      },
      getCloudSetCalls: () => cloudSetCalls,
      pairAndConnectChrome,
      cleanup,
    };
  }

  it("replaces overlapping sites wholesale (source wins, never mixed), blocks Opensteer's own site & loopback, leaves an open Mac profile live, and wakes sleeping targets", async ({
    storeFixture,
  }) => {
    const f = await setup(storeFixture);
    try {
      // Source (Mac A) is ALREADY OPEN in the app.
      f.macJars.set(f.macAId, [
        cookie("github.com", "user_session", "from-mac-a"),
        cookie("github.com", "dotcom_user", "alice"),
        cookie("my-opensteer.test", "opensteer_session", "secret-home-token"),
        cookie("127.0.0.1", "local_admin", "loopback-secret"),
      ]);
      const openSession = await f.browser.start({
        ownerId: f.ownerId,
        profileId: f.macAId,
        origin: "person",
      });
      const openMacSocket = f.macSockets.find((s) => s.profileId === f.macAId)!.socket;

      // Target (Cloud) is ASLEEP (no session row) and already signed in to github.com + untouched.example.
      f.cloudJar.push(
        cookie("github.com", "user_session", "stale-cloud-session"),
        cookie("github.com", "old_extra", "must-be-removed"),
        cookie("untouched.example", "keep", "stays"),
      );

      const result = await f.sources.copySignIns({
        ownerId: f.ownerId,
        from: f.macAId,
        to: f.cloudProfileId,
        idempotencyKey: `copy-${randomUUID()}`,
      });

      // Plain answer, no `note` field; Opensteer's own site & loopback refused; tool text carries the note.
      expect(result).toEqual({
        copied: 1,
        skipped: [
          { site: "https://127.0.0.1", reason: "not-allowed" },
          { site: "https://my-opensteer.test", reason: "not-allowed" },
        ],
        // An earlier Mac app carries cookies only, is never sent the frame, and its site says so.
        storage: [{ site: "https://github.com", reason: "may-ask-again" }],
      });
      expect("note" in result).toBe(false);
      expect(commandTable["browser.sign-in.copy"].after?.(result)).toBe(
        "Some sites will ask you to sign in again.",
      );
      expect(
        commandAgentOutput(
          {
            type: "browser.sign-in.copy",
            from: f.macAId,
            to: f.cloudProfileId,
            idempotencyKey: "k",
          },
          { type: "browser.sign-in.copy", ...result },
          true,
        ),
      ).toEqual({ type: "browser.sign-in.copy", ...result });
      expect(JSON.stringify(result)).not.toContain("from-mac-a");
      expect(JSON.stringify(result)).not.toContain("secret-home-token");

      // Sleeping Cloud target was woken via hosted.agent().
      expect(f.cloudWakeSpy).toHaveBeenCalled();

      // Open Mac source profile was read live and NEVER closed.
      expect(openMacSocket.closed).toBe(false);
      expect(openSession.session.id).toBeTruthy();

      // Source won github.com wholesale (old_extra deleted, never mixed); untouched.example preserved; home & loopback absent.
      expect(f.cloudJar.filter((c) => c.domain.includes("github.com"))).toEqual([
        expect.objectContaining({ name: "user_session", value: "from-mac-a" }),
        expect.objectContaining({ name: "dotcom_user", value: "alice" }),
      ]);
      expect(f.cloudJar.find((c) => c.domain.includes("untouched.example"))?.value).toBe("stays");
      expect(f.cloudJar.some((c) => c.domain.includes("my-opensteer.test"))).toBe(false);
      expect(f.cloudJar.some((c) => c.domain.includes("127.0.0.1"))).toBe(false);

      // Now copy from Cloud into a SLEEPING Mac target (Mac B has no open session): woken temporarily and closed afterwards.
      f.macJars.set(f.macBId, [cookie("github.com", "stale_b", "old")]);
      const toSleepingMac = await f.sources.copySignIns({
        ownerId: f.ownerId,
        from: f.cloudProfileId,
        to: f.macBId,
        idempotencyKey: `copy-mac-b-${randomUUID()}`,
      });
      expect(toSleepingMac).toMatchObject({ copied: 2, skipped: [] });
      expect(f.macJars.get(f.macBId)?.filter((c) => c.domain.includes("github.com"))).toEqual([
        expect.objectContaining({ name: "user_session", value: "from-mac-a" }),
        expect.objectContaining({ name: "dotcom_user", value: "alice" }),
      ]);
      const macBSocket = f.macSockets.find((s) => s.profileId === f.macBId)!.socket;
      expect(macBSocket.closed).toBe(true);
    } finally {
      await f.cleanup();
    }
  });

  it("carries what sites keep beside cookies in parts, and says of each site how far it came", async ({
    storeFixture,
  }) => {
    const f = await setup(storeFixture);
    try {
      const names = ["first", "open", "third"];
      const at = (name: string) => `https://app.${name}.example`;
      f.macJars.set(
        f.macAId,
        names.map((name) => cookie(`app.${name}.example`, "sid", "secret-cookie")),
      );
      const kept = names.map((name) => [at(name), `secret-${name}`] as const);
      const visited = "https://visited.example";
      const source = new Map([...kept, [visited, "secret-visited"], [homeOrigin, "secret-home"]]);
      f.macStorage.set(f.macAId, source);
      const target: FakeStorage = new Map([[at("open"), "its own"]]);
      f.macStorage.set(f.macBId, target);
      const history = new BrowserHistoryStore(f.database);
      for (const url of [`${visited}/a`, "https://empty.example/", `${homeOrigin}/x`])
        await history.recordVisit({
          ownerId: f.ownerId,
          profileId: f.macAId,
          title: "",
          typed: false,
          url,
        });
      const wakes = () => f.macSockets.filter(({ profileId }) => profileId === f.macBId).length;
      const written: string[] = [];
      let breaksAt: { readonly origin: string; readonly last: boolean } | undefined;
      const storageHook: Parameters<typeof f.setStorageHook>[0] = (profileId) => (frame) => {
        const { offset, origin, write } = frame;
        if (profileId !== f.macBId || !write || origin === null) return undefined;
        written.push(origin);
        if (origin === at("open")) return "open";
        const last = offset + write.part.length >= write.size;
        return breaksAt?.origin === origin && breaksAt.last === last ? "drop-and-close" : undefined;
      };
      f.setStorageHook(storageHook);
      const copy = () =>
        f.sources.copySignIns({
          ownerId: f.ownerId,
          from: f.macAId,
          to: f.macBId,
          idempotencyKey: `storage-${randomUUID()}`,
        });

      // Three sites with cookies and one that only the history knew; the empty one is not counted.
      const result = await copy();
      expect(result).toEqual({
        copied: 4,
        skipped: [],
        storage: [{ site: "https://open.example", reason: "open" }],
      });
      expect(Object.fromEntries(target)).toEqual({
        [at("first")]: "secret-first",
        [at("open")]: "its own",
        [at("third")]: "secret-third",
        [visited]: "secret-visited",
      });
      expect(JSON.stringify(result)).not.toContain("secret");
      expect(written).not.toContain(homeOrigin);
      // The sleeping target was woken once for the cookies and the storage.
      expect(wakes()).toBe(1);

      // The link breaks once every part is there: nobody knows, and the Home does not send it again.
      written.length = 0;
      breaksAt = { origin: at("first"), last: true };
      const door = personDoor(f.database, f.sources);
      const context = personContext(f.ownerId);
      const command = {
        type: "browser.sign-in.copy" as const,
        from: f.macAId,
        to: f.macBId,
        idempotencyKey: `person-${randomUUID()}`,
      };
      // The person's own click reads of every site what is known, though the attempt is unknown.
      expect(await dispatchCommand(personActor(context), command, door, context)).toEqual({
        type: "browser.sign-in.copy",
        copied: 3,
        skipped: [],
        storage: [
          { site: "https://first.example", reason: "unknown" },
          { site: "https://open.example", reason: "may-ask-again" },
          { site: "https://third.example", reason: "may-ask-again" },
          { site: visited, reason: "may-ask-again" },
        ],
      });
      const attempt = await f.database
        .selectFrom("commandAttempts")
        .select("state")
        .where("idempotencyKey", "=", command.idempotencyKey)
        .executeTakeFirst();
      expect(attempt?.state).toBe("unknown");
      expect(new Set(written)).toEqual(new Set([at("first")]));
      // The same key again sends nothing.
      written.length = 0;
      breaksAt = undefined;
      const again = dispatchCommand(personActor(context), command, door, context);
      await expect(again).rejects.toBeInstanceOf(OperationOutcomeUnknown);
      expect(written).toEqual([]);

      // The agent that asked lost its access after the first site: the rest is left alone.
      let asked = 0;
      const stopped = await f.sources.copySignIns({
        ownerId: f.ownerId,
        from: f.macAId,
        to: f.macBId,
        idempotencyKey: `stopped-${randomUUID()}`,
        readmit: async () => {
          if (++asked > 2) throw new Error("This agent was disconnected.");
        },
      });
      expect(new Set(written)).toEqual(new Set([at("first")]));
      expect(stopped).toMatchObject({ copied: 3, skipped: [] });
      expect(stopped.storage?.map(({ reason }) => reason)).toEqual(
        Array.from({ length: 2 }, () => "may-ask-again"),
      );

      // A runtime that answers the last part without a word of what it did.
      f.setStorageHook(
        (profileId) =>
          ({ write }) =>
            profileId === f.macBId && write ? "says-nothing" : undefined,
      );
      expect((await copy()).storage).toContainEqual({ site: visited, reason: "unknown" });

      // It breaks before: the target was not touched.
      f.setStorageHook(storageHook);
      target.set(at("first"), "its own");
      breaksAt = { origin: at("first"), last: false };
      const early = await copy();
      expect(early.storage?.[0]).toEqual({
        site: "https://first.example",
        reason: "may-ask-again",
      });
      expect(target.get(at("first"))).toBe("its own");

      // A storage answer under a cookie request's number answers nothing.
      f.setImportHook((message, socket) => {
        if (message.site !== "https://first.example") return "reply";
        const answer = { error: null, operationId: message.operationId, written: "written" };
        const frame = JSON.stringify({ ...answer, type: "state.storage.result" });
        queueMicrotask(() => socket.emit("message", Buffer.from(frame), false));
        const refusal = { code: "bad_message", message: "No.", retryable: false } as const;
        return { error: { ...refusal, unsent: true } };
      });
      expect((await copy()).skipped).toEqual([
        { site: "https://first.example", reason: "unsupported" },
      ]);

      // Only a person's own profile has a history here; another one is copied all the same.
      await f.database
        .updateTable("browserProfiles")
        .set({ purpose: "engine-sign-in" })
        .where("id", "=", f.macAId)
        .execute();
      expect(await f.browser.visitedAddresses(f.ownerId, f.macAId)).toEqual([]);
    } finally {
      await f.cleanup();
    }
  });

  it("transfers a 3,000-cookie jar cleanly and recovers after a mid-transfer disconnect (unknown stays unknown, second copy puts it right)", async ({
    storeFixture,
  }) => {
    const f = await setup(storeFixture);
    try {
      // 30 sites x 100 cookies = 3,000 cookies in Mac A.
      const bigJar: BrowserCookie[] = [];
      for (let s = 0; s < 30; s++) {
        for (let c = 0; c < 100; c++) {
          bigJar.push(cookie(`site-${s}.example`, `k_${c}`, `v_${s}_${c}`));
        }
      }
      f.macJars.set(f.macAId, bigJar);

      // 1. Mid-transfer connection drop on chunk 2 -> OperationOutcomeUnknown.
      f.setCloudDropOnChunk(2);
      const firstKey = `copy-3k-drop-${randomUUID()}`;
      await expect(
        f.sources.copySignIns({
          ownerId: f.ownerId,
          from: f.macAId,
          to: f.cloudProfileId,
          idempotencyKey: firstKey,
        }),
      ).rejects.toBeInstanceOf(OperationOutcomeUnknown);

      // Same idempotencyKey stays unknown (never blindly retried).
      await expect(
        f.sources.copySignIns({
          ownerId: f.ownerId,
          from: f.macAId,
          to: f.cloudProfileId,
          idempotencyKey: firstKey,
        }),
      ).rejects.toBeInstanceOf(OperationOutcomeUnknown);

      // 2. A second copy with a new idempotencyKey puts all 3,000 cookies right cleanly.
      const repaired = await f.sources.copySignIns({
        ownerId: f.ownerId,
        from: f.macAId,
        to: f.cloudProfileId,
        idempotencyKey: `copy-3k-ok-${randomUUID()}`,
      });
      expect(repaired).toMatchObject({ copied: 30, skipped: [] });
      expect(f.cloudJar).toHaveLength(3_000);
      expect(f.getCloudSetCalls()).toBeGreaterThanOrEqual(7);

      // 3. Mid-transfer disconnect on a Mac target (drops on 2nd site) also stays unknown and recovers cleanly.
      f.macJars.set(f.macBId, []);
      let importSeen = 0;
      f.setImportHook(() => {
        importSeen++;
        return importSeen === 2 ? "drop-and-close" : "reply";
      });
      const macDropErr = await f.sources
        .copySignIns({
          ownerId: f.ownerId,
          from: f.cloudProfileId,
          to: f.macBId,
          idempotencyKey: `copy-mac-drop-${randomUUID()}`,
        })
        .catch((error: unknown) => error);
      expect(macDropErr).toBeInstanceOf(OperationOutcomeUnknown);
      expect((macDropErr as Error).message).toContain("1 site");

      f.setImportHook(undefined);
      const macRepaired = await f.sources.copySignIns({
        ownerId: f.ownerId,
        from: f.cloudProfileId,
        to: f.macBId,
        idempotencyKey: `copy-mac-ok-${randomUUID()}`,
      });
      expect(macRepaired).toMatchObject({ copied: 30, skipped: [] });
      expect(f.macJars.get(f.macBId)).toHaveLength(3_000);
    } finally {
      await f.cleanup();
    }
  });

  it("refuses the state frames sent by a browser viewer", async ({ storeFixture }) => {
    const f = await setup(storeFixture);
    try {
      const openSession = await f.browser.start({
        ownerId: f.ownerId,
        profileId: f.macAId,
        origin: "person",
      });
      const attachment = await f.browser.attach(
        f.ownerId,
        openSession.session.id,
        {
          id: "viewer-1",
          isOpen: () => true,
          close: () => {},
          send: async () => {},
        },
        {
          authSessionId: createId("authSession"),
          mode: "control",
          signedIn: async () => true,
        },
      );
      try {
        const storage = { type: "state.storage", origin: "https://github.com", offset: 0 };
        for (const frame of [{ type: "state.export" }, storage])
          await expect(
            attachment.handle(
              Buffer.from(JSON.stringify({ operationId: randomUUID(), ...frame })),
              false,
            ),
          ).rejects.toMatchObject({ code: "forbidden" });
      } finally {
        attachment.close();
      }
    } finally {
      await f.cleanup();
    }
  });

  it("enforces command admission: now in Auto & Full access when holding both profiles, ask below, not_found outside grant or device switch off, and single ask for Chrome", async ({
    storeFixture,
  }) => {
    const f = await setup(storeFixture);
    try {
      const connections = new AgentConnectionStore(f.database);
      const makeConnection = async (
        accessMode: "full-access" | "auto" | "approval-required",
        grant: AgentGrant,
      ) => {
        const created = await connections.createToken({
          userId: f.ownerId,
          connectionId: createId("agentConnection"),
          label: `agent-${accessMode}-${randomUUID().slice(0, 6)}`,
          accessMode,
          grant,
          tokenHash: createHash("sha256").update(randomUUID()).digest("hex"),
        });
        return { kind: "connection" as const, agentConnectionId: created.connection.id };
      };

      const bothProfilesGrant: AgentGrant = {
        scope: "selected",
        tasks: false,
        resources: [
          { kind: "browser-profile", profileId: f.macAId },
          { kind: "browser-profile", profileId: f.cloudProfileId },
        ],
      };
      const onlyOneGrant: AgentGrant = {
        scope: "selected",
        tasks: false,
        resources: [{ kind: "browser-profile", profileId: f.macAId }],
      };

      const copyCmd = {
        type: "browser.sign-in.copy" as const,
        idempotencyKey: `k-${randomUUID()}`,
        from: f.macAId,
        to: f.cloudProfileId,
      };

      // Person: always now.
      expect(
        await admitCommand(f.database, {
          ownerUserId: f.ownerId,
          subject: { kind: "person" },
          command: copyCmd,
        }),
      ).toMatchObject({ answer: "now" });

      // Agent with both profiles: now in full-access AND auto, ask in approval-required.
      const fullSubject = await makeConnection("full-access", bothProfilesGrant);
      const autoSubject = await makeConnection("auto", bothProfilesGrant);
      const askSubject = await makeConnection("approval-required", bothProfilesGrant);
      const partialSubject = await makeConnection("full-access", onlyOneGrant);
      const everythingSubject = await makeConnection("full-access", { scope: "everything" });

      expect(
        await admitCommand(f.database, {
          ownerUserId: f.ownerId,
          subject: fullSubject,
          command: copyCmd,
        }),
      ).toMatchObject({ answer: "now" });
      expect(
        await admitCommand(f.database, {
          ownerUserId: f.ownerId,
          subject: autoSubject,
          command: copyCmd,
        }),
      ).toMatchObject({ answer: "now" });
      expect(
        await admitCommand(f.database, {
          ownerUserId: f.ownerId,
          subject: askSubject,
          command: copyCmd,
        }),
      ).toMatchObject({ answer: "ask", reason: "mode" });

      // Missing either profile in grant -> not_found.
      expect(
        await admitCommand(f.database, {
          ownerUserId: f.ownerId,
          subject: partialSubject,
          command: copyCmd,
        }),
      ).toMatchObject({ answer: "not_found" });

      // Paired Chrome as source: everything agent asks ONCE (approval); selected grant -> not_found.
      const sourceId = createId("browserSource");
      await f.database
        .insertInto("browserSources")
        .values({
          id: sourceId,
          ownerId: f.ownerId,
          deviceId: f.macDeviceId,
          name: "My Chrome",
          tokenHash: "0".repeat(64),
          revokedAt: null,
          lastSeenAt: null,
        })
        .execute();
      const chromeCmd = {
        type: "browser.sign-in.copy" as const,
        idempotencyKey: `k-chrome-${randomUUID()}`,
        from: sourceId,
        to: f.cloudProfileId,
      };
      expect(
        await admitCommand(f.database, {
          ownerUserId: f.ownerId,
          subject: everythingSubject,
          command: chromeCmd,
        }),
      ).toMatchObject({ answer: "ask", reason: "approval" });
      expect(
        await admitCommand(f.database, {
          ownerUserId: f.ownerId,
          subject: fullSubject,
          command: chromeCmd,
        }),
      ).toMatchObject({ answer: "not_found" });

      // Turning off the Mac device's browser switch hides Mac profile from agents -> not_found.
      await f.database
        .updateTable("devices")
        .set({ accessPolicy: sql`'{"reach":"owner","use":true,"browser":false}'::jsonb` })
        .where("id", "=", f.macDeviceId)
        .execute();
      expect(
        await admitCommand(f.database, {
          ownerUserId: f.ownerId,
          subject: autoSubject,
          command: copyCmd,
        }),
      ).toMatchObject({ answer: "not_found" });

      // Removing the Mac device fails closed even if its policy was on.
      await f.database
        .updateTable("devices")
        .set({
          accessPolicy: sql`'{"reach":"owner","use":true,"browser":true}'::jsonb`,
          removedAt: new Date(),
        })
        .where("id", "=", f.macDeviceId)
        .execute();
      expect(
        await admitCommand(f.database, {
          ownerUserId: f.ownerId,
          subject: autoSubject,
          command: copyCmd,
        }),
      ).toMatchObject({ answer: "not_found" });
      expect(
        await admitCommand(f.database, {
          ownerUserId: f.ownerId,
          subject: everythingSubject,
          command: chromeCmd,
        }),
      ).toMatchObject({ answer: "not_found" });
    } finally {
      await f.cleanup();
    }
  });

  it("marks every pre-effect failure as raisedBeforeEffect so it settles as failed instead of unknown", async ({
    storeFixture,
  }) => {
    const f = await setup(storeFixture);
    try {
      // 1. Malformed site in sites[] fails before effect.
      const badSiteErr = await f.sources
        .copySignIns({
          ownerId: f.ownerId,
          from: f.macAId,
          to: f.cloudProfileId,
          sites: ["not a url"],
          idempotencyKey: `pre-bad-site-${randomUUID()}`,
        })
        .catch((error: unknown) => error);
      expect(isRaisedBeforeEffect(badSiteErr)).toBe(true);

      // 2. Mac state.export error during read phase fails before effect.
      f.setExportHook(() => ({
        error: { code: "conflict", message: "Export failed", retryable: true },
      }));
      const exportErr = await f.sources
        .copySignIns({
          ownerId: f.ownerId,
          from: f.macAId,
          to: f.cloudProfileId,
          idempotencyKey: `pre-export-${randomUUID()}`,
        })
        .catch((error: unknown) => error);
      expect(isRaisedBeforeEffect(exportErr)).toBe(true);
      f.setExportHook(undefined);

      // 3. Cloud Storage.getCookies drop during read phase fails before effect.
      f.setCloudFailGetCookies(true);
      const cloudReadErr = await f.sources
        .copySignIns({
          ownerId: f.ownerId,
          from: f.cloudProfileId,
          to: f.macBId,
          idempotencyKey: `pre-cloud-read-${randomUUID()}`,
        })
        .catch((error: unknown) => error);
      expect(isRaisedBeforeEffect(cloudReadErr)).toBe(true);
      f.setCloudFailGetCookies(false);

      // 4. Offline Mac target fails before effect when waking target.
      f.cloudJar.push(cookie("github.com", "sid", "tok-1"));
      f.setMacOnline(false);
      const offlineErr = await f.sources
        .copySignIns({
          ownerId: f.ownerId,
          from: f.cloudProfileId,
          to: f.macBId,
          idempotencyKey: `pre-mac-offline-${randomUUID()}`,
        })
        .catch((error: unknown) => error);
      expect(isRaisedBeforeEffect(offlineErr)).toBe(true);
    } finally {
      await f.cleanup();
    }
  });

  it("keeps a woken sleeping profile open for concurrent transfers and when a viewer attaches mid-transfer", async ({
    storeFixture,
  }) => {
    const f = await setup(storeFixture);
    try {
      // Part A: concurrent copies into sleeping Mac B do not tear down each other's session.
      f.cloudJar.push(cookie("alpha.example", "a", "1"), cookie("beta.example", "b", "2"));
      f.macJars.set(f.macBId, []);

      const alphaSeen = Promise.withResolvers<void>();
      const releaseAlpha = Promise.withResolvers<"reply">();
      const betaSeen = Promise.withResolvers<void>();
      const releaseBeta = Promise.withResolvers<"reply">();
      let blockedAlpha = false;
      let blockedBeta = false;
      f.setImportHook((msg) => {
        if (msg.site === "https://alpha.example" && !blockedAlpha) {
          blockedAlpha = true;
          alphaSeen.resolve();
          return releaseAlpha.promise;
        }
        if (msg.site === "https://beta.example" && !blockedBeta) {
          blockedBeta = true;
          betaSeen.resolve();
          return releaseBeta.promise;
        }
        return "reply";
      });

      const copyA = f.sources.copySignIns({
        ownerId: f.ownerId,
        from: f.cloudProfileId,
        to: f.macBId,
        sites: ["https://alpha.example"],
        idempotencyKey: `conc-a-${randomUUID()}`,
      });
      await alphaSeen.promise;

      // Start Copy B while Copy A is in flight on woken Mac B and wait for Copy B to finish its
      // pre-check in applyProfileCookies (acquiring the shared woken Mac B session) before Copy A finishes.
      const origHasProfile = f.browser.hasProfile.bind(f.browser);
      let hasProfileReturned = 0;
      const hasProfileSpy = vi
        .spyOn(f.browser, "hasProfile")
        .mockImplementation(async (...args) => {
          const res = await origHasProfile(...args);
          hasProfileReturned++;
          return res;
        });
      const stopSpy = vi.spyOn(f.browser, "stop");
      const copyB = f.sources.copySignIns({
        ownerId: f.ownerId,
        from: f.cloudProfileId,
        to: f.macBId,
        sites: ["https://beta.example"],
        idempotencyKey: `conc-b-${randomUUID()}`,
      });
      await vi.waitFor(() => expect(hasProfileReturned).toBe(5));
      // Allow Copy B's microtask continuation to register its transfer holder on Mac B.
      for (let i = 0; i < 8; i++) await Promise.resolve();
      // Release Copy A so it finishes completely while Copy B is still mid-transfer on Mac B.
      releaseAlpha.resolve("reply");
      expect(await copyA).toMatchObject({ copied: 1, skipped: [] });
      expect(stopSpy).not.toHaveBeenCalled();
      await betaSeen.promise;
      releaseBeta.resolve("reply");
      expect(await copyB).toMatchObject({ copied: 1, skipped: [] });
      expect(stopSpy).toHaveBeenCalledTimes(1);
      expect(f.macSockets.filter((s) => s.profileId === f.macBId)).toHaveLength(1);
      expect(f.macJars.get(f.macBId)).toHaveLength(2);
      hasProfileSpy.mockRestore();
      stopSpy.mockRestore();
      // After both transfers finish with no viewer, sleeping Mac B closes cleanly.
      const macBSocketsAfterA = f.macSockets.filter((s) => s.profileId === f.macBId);
      expect(macBSocketsAfterA.every((s) => s.socket.closed)).toBe(true);

      // Part B: a viewer attaches to woken Mac B mid-transfer -> Mac B stays open after transfer ends.
      const importPaused = Promise.withResolvers<FakeMacRuntimeSocket>();
      const releaseImport = Promise.withResolvers<"reply">();
      f.setImportHook((_msg, socket) => {
        importPaused.resolve(socket);
        return releaseImport.promise;
      });
      const copyWithViewer = f.sources.copySignIns({
        ownerId: f.ownerId,
        from: f.cloudProfileId,
        to: f.macBId,
        idempotencyKey: `viewer-stay-${randomUUID()}`,
      });
      const wokenSocket = await importPaused.promise;
      const viewer = await f.browser.attach(
        f.ownerId,
        wokenSocket.sessionId as never,
        {
          id: "viewer-stay-open",
          isOpen: () => true,
          close: () => {},
          send: async () => {},
        },
        {
          authSessionId: createId("authSession"),
          mode: "control",
          signedIn: async () => true,
        },
      );
      try {
        releaseImport.resolve("reply");
        expect(await copyWithViewer).toMatchObject({ copied: 2, skipped: [] });
        expect(wokenSocket.closed).toBe(false);
      } finally {
        viewer.close();
      }
    } finally {
      await f.cleanup();
    }
  });

  it("skips one bad site without costing the rest and paginates multi-chunk state.export", async ({
    storeFixture,
  }) => {
    const f = await setup(storeFixture);
    try {
      // 1. Explicit sites with a public suffix (https://github.io) alongside a valid site.
      f.macJars.set(f.macAId, [cookie("github.com", "sid", "ok-gh")]);
      const withPublicSuffix = await f.sources.copySignIns({
        ownerId: f.ownerId,
        from: f.macAId,
        to: f.cloudProfileId,
        sites: ["https://github.io", "https://github.com"],
        idempotencyKey: `bad-suffix-${randomUUID()}`,
      });
      expect(withPublicSuffix).toMatchObject({
        copied: 1,
        skipped: [{ site: "https://github.io", reason: "unsupported" }],
      });
      expect(f.cloudJar.some((c) => c.domain.includes("github.com") && c.value === "ok-gh")).toBe(
        true,
      );

      // 2. Mac target refuses one site with unsent bad_message -> skipped, other site still copies.
      f.cloudJar.length = 0;
      f.cloudJar.push(cookie("bad.example", "k1", "v1"), cookie("good.example", "k2", "v2"));
      f.macJars.set(f.macBId, []);
      f.setImportHook((msg) =>
        msg.site === "https://bad.example"
          ? {
              error: {
                code: "bad_message",
                message: "Rejected bad site",
                retryable: false,
                unsent: true,
              },
            }
          : "reply",
      );
      const partialMac = await f.sources.copySignIns({
        ownerId: f.ownerId,
        from: f.cloudProfileId,
        to: f.macBId,
        idempotencyKey: `partial-mac-${randomUUID()}`,
      });
      expect(partialMac).toMatchObject({
        copied: 1,
        skipped: [{ site: "https://bad.example", reason: "unsupported" }],
      });
      expect(f.macJars.get(f.macBId)).toEqual([
        expect.objectContaining({ domain: "good.example", value: "v2" }),
      ]);
      f.setImportHook(undefined);

      // 3. Multi-chunk paginated state.export + runtime-reported too-large skipped site.
      f.cloudJar.length = 0;
      let exportCalls = 0;
      f.setExportHook((msg) => {
        exportCalls++;
        const afterSite = (msg as { afterSite?: string }).afterSite;
        if (!afterSite) {
          return {
            cookies: [cookie("chunk1.example", "c1", "v1")],
            error: null,
            nextAfterSite: "https://chunk1.example",
          };
        }
        if (afterSite === "https://chunk1.example") {
          return {
            cookies: [cookie("chunk2.example", "c2", "v2")],
            error: null,
            nextAfterSite: "https://huge.example",
            skipped: [{ site: "https://huge.example", reason: "too-large" }],
          };
        }
        return {
          cookies: [cookie("chunk3.example", "c3", "v3")],
          error: null,
        };
      });
      const chunked = await f.sources.copySignIns({
        ownerId: f.ownerId,
        from: f.macAId,
        to: f.cloudProfileId,
        idempotencyKey: `chunked-export-${randomUUID()}`,
      });
      expect(exportCalls).toBe(3);
      expect(chunked).toMatchObject({
        copied: 3,
        skipped: [{ site: "https://huge.example", reason: "too-large" }],
      });
      expect(f.cloudJar.map((c) => c.domain).sort()).toEqual([
        "chunk1.example",
        "chunk2.example",
        "chunk3.example",
      ]);
    } finally {
      await f.cleanup();
    }
  });

  it("records durable commandAttempts on the person's road: replays done receipt without overwriting newer sign-ins, survives Home restart after unknown, and retries after pre-effect failure", async ({
    storeFixture,
  }) => {
    const f = await setup(storeFixture);
    let restartedSources: BrowserSourceService | undefined;
    try {
      const makePersonDoor = (sources: BrowserSourceService) => personDoor(f.database, sources);
      const context = personContext(f.ownerId);
      const door = makePersonDoor(f.sources);

      // 1a. Done replay does NOT re-run copySignIns or overwrite newer sign-ins on target.
      f.macJars.set(f.macAId, [cookie("github.com", "sid", "old-v1")]);
      const doneKey = `person-done-${randomUUID()}`;
      const cmd = {
        type: "browser.sign-in.copy" as const,
        from: f.macAId,
        to: f.cloudProfileId,
        idempotencyKey: doneKey,
      };
      const first = await dispatchCommand(personActor(context), cmd, door, context);
      expect(first).toMatchObject({ type: "browser.sign-in.copy", copied: 1, skipped: [] });
      expect(f.cloudJar).toEqual([
        expect.objectContaining({ domain: "github.com", value: "old-v1" }),
      ]);

      const attemptRow = await f.database
        .selectFrom("commandAttempts")
        .selectAll()
        .where("requestedBy", "=", f.ownerId)
        .where("callerKey", "=", "person")
        .where("idempotencyKey", "=", doneKey)
        .executeTakeFirst();
      expect(attemptRow).toMatchObject({
        connectionId: null,
        type: "browser.sign-in.copy",
        state: "done",
      });

      // Mutate target to a newer sign-in and source to stale value; replay must return stored receipt untouched.
      f.cloudJar.length = 0;
      f.cloudJar.push(cookie("github.com", "sid", "newer-v2"));
      f.macJars.set(f.macAId, [cookie("github.com", "sid", "stale-v0")]);
      const replayed = await dispatchCommand(personActor(context), cmd, door, context);
      expect(replayed).toMatchObject({ type: "browser.sign-in.copy", copied: 1, skipped: [] });
      expect(f.cloudJar).toEqual([
        expect.objectContaining({ domain: "github.com", value: "newer-v2" }),
      ]);

      // 1b. Unknown survives a Home restart (brand-new BrowserSourceService with empty in-memory set).
      const bigJar: BrowserCookie[] = [];
      for (let s = 0; s < 30; s++) {
        for (let c = 0; c < 100; c++) {
          bigJar.push(cookie(`site-${s}.example`, `k_${c}`, `v_${s}_${c}`));
        }
      }
      f.macJars.set(f.macAId, bigJar);
      f.cloudJar.length = 0;
      f.setCloudDropOnChunk(2);
      const unknownKey = `person-unknown-${randomUUID()}`;
      const unknownCmd = {
        type: "browser.sign-in.copy" as const,
        from: f.macAId,
        to: f.cloudProfileId,
        idempotencyKey: unknownKey,
      };
      await expect(
        dispatchCommand(personActor(context), unknownCmd, door, context),
      ).rejects.toBeInstanceOf(OperationOutcomeUnknown);

      const unknownRow = await f.database
        .selectFrom("commandAttempts")
        .selectAll()
        .where("requestedBy", "=", f.ownerId)
        .where("callerKey", "=", "person")
        .where("idempotencyKey", "=", unknownKey)
        .executeTakeFirst();
      expect(unknownRow?.state).toBe("unknown");

      // Simulate Home restart: fresh BrowserSourceService, healthy Cloud target.
      f.setCloudDropOnChunk(null);
      f.cloudJar.length = 0;
      restartedSources = new BrowserSourceService({
        browser: f.browser,
        canonicalOrigin: homeOrigin,
        currentRoute: async () => null,
        deploymentId: f.deploymentId,
        requests: new RequestStore(f.database),
        sign: () => "a".repeat(86),
        store: new BrowserSourceStore(f.database),
      });
      const restartedDoor = makePersonDoor(restartedSources);
      await expect(
        dispatchCommand(personActor(context), unknownCmd, restartedDoor, context),
      ).rejects.toBeInstanceOf(OperationOutcomeUnknown);
      expect(f.cloudJar).toHaveLength(0);

      // 1c. Pre-effect failure settles failed and allows retrying with the same idempotencyKey.
      f.macJars.set(f.macAId, [cookie("retry.example", "r", "ok")]);
      f.cloudJar.length = 0;
      const retryKey = `person-retry-${randomUUID()}`;
      await expect(
        dispatchCommand(
          personActor(context),
          {
            type: "browser.sign-in.copy",
            from: f.macAId,
            to: f.macAId,
            idempotencyKey: retryKey,
          },
          door,
          context,
        ),
      ).rejects.toBeInstanceOf(OpensteerError);
      const retried = await dispatchCommand(
        personActor(context),
        {
          type: "browser.sign-in.copy",
          from: f.macAId,
          to: f.cloudProfileId,
          idempotencyKey: retryKey,
        },
        door,
        context,
      );
      expect(retried).toMatchObject({ type: "browser.sign-in.copy", copied: 1, skipped: [] });

      // 1d. Person approving an agent proposal does not record a duplicate "person" attempt.
      const proposalKey = `command-request:${createId("request")}`;
      const proposal: CommandProposal = {
        requestId: createId("request"),
        revision: "rev-1",
        proposedBy: { kind: "connection" },
      };
      await dispatchCommand(
        personActor(context, proposal),
        {
          type: "browser.sign-in.copy",
          from: f.macAId,
          to: f.cloudProfileId,
          idempotencyKey: proposalKey,
        },
        door,
        context,
      );
      const duplicatePersonAttempt = await f.database
        .selectFrom("commandAttempts")
        .selectAll()
        .where("requestedBy", "=", f.ownerId)
        .where("callerKey", "=", "person")
        .where("idempotencyKey", "=", proposalKey)
        .executeTakeFirst();
      expect(duplicatePersonAttempt).toBeUndefined();
    } finally {
      restartedSources?.close();
      await f.cleanup();
    }
  });

  it("aborts before writing when Chrome is unpaired or replaced mid-read, or when a profile's device switch or agent grant is revoked mid-read", async ({
    storeFixture,
  }) => {
    const f = await setup(storeFixture);
    const chromeServer = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    chromeServer.on("connection", (socket, req) =>
      f.sources.acceptSocket(
        socket,
        homeOrigin,
        "127.0.0.1",
        new URL(req.url ?? "/", "ws://source-host.test").searchParams,
      ),
    );
    await once(chromeServer, "listening");
    const openChromeSockets: WebSocket[] = [];
    const connectMockChrome = async (
      name: string,
      onExport: (
        msg: { readonly operationId: string; readonly site: string },
        socket: WebSocket,
        sourceId: import("@opensteer/core").BrowserSourceId,
      ) => void | Promise<void>,
    ) => {
      const pairing = await f.sources.createPairing({
        caller: { sessionId: null, onThisMac: true },
        ownerId: f.ownerId,
        route: null,
      });
      const paired = await f.sources.pair(
        {
          code: pairing.code,
          name,
          origin: homeOrigin,
          replaces: null,
          routeGeneration: null,
          version: browserSourceWireCurrent,
        },
        homeOrigin,
        "127.0.0.1",
      );
      const addr = chromeServer.address();
      if (!addr || typeof addr === "string") throw new Error("No chrome ws addr");
      const socket = new WebSocket(`ws://127.0.0.1:${addr.port}/?wire=${browserSourceWireCurrent}`);
      openChromeSockets.push(socket);
      await once(socket, "open");
      const ready = Promise.withResolvers<void>();
      socket.on("message", (raw) => {
        const msg = JSON.parse(raw.toString()) as {
          type: string;
          operationId?: string;
          site?: string;
        };
        if (msg.type === "source.proof") {
          socket.send(
            JSON.stringify({
              sourceId: paired.sourceId,
              token: paired.token,
              type: "source.hello",
              version: browserSourceWireCurrent,
            }),
          );
        } else if (msg.type === "source.ready") {
          ready.resolve();
        } else if (msg.type === "source.export" && msg.operationId && msg.site) {
          void onExport({ operationId: msg.operationId, site: msg.site }, socket, paired.sourceId);
        }
      });
      socket.send(
        JSON.stringify({
          nonce: randomUUID(),
          origin: homeOrigin,
          routeGeneration: null,
          sourceId: paired.sourceId,
          type: "source.challenge",
        }),
      );
      await ready.promise;
      return { sourceId: paired.sourceId, socket };
    };

    try {
      // 2a. Chrome unpaired after site 1 exported: site 1 must NOT be written to target.
      f.cloudJar.length = 0;
      const chromeA = await connectMockChrome("Chrome Unpair", async (msg, socket, sourceId) => {
        if (msg.site === "https://first.example") {
          socket.send(
            JSON.stringify({
              operationId: msg.operationId,
              result: {
                snapshot: { cookies: [cookie("first.example", "a", "1")], origins: [] },
                status: "exported",
              },
              type: "source.export.result",
            }),
          );
          return;
        }
        await f.sources.revokeSource({ ownerId: f.ownerId, sourceId });
      });
      const unpairErr = await f.sources
        .copySignIns({
          ownerId: f.ownerId,
          from: chromeA.sourceId,
          to: f.cloudProfileId,
          sites: ["https://first.example", "https://second.example"],
          idempotencyKey: `chrome-unpair-${randomUUID()}`,
        })
        .catch((error: unknown) => error);
      expect(unpairErr).toBeInstanceOf(OpensteerError);
      expect((unpairErr as OpensteerError).code).toBe("not_found");
      expect(isRaisedBeforeEffect(unpairErr)).toBe(true);
      expect(f.cloudJar).toHaveLength(0);

      // 2b. Chrome generation changed mid-read on a single-site copy (socket still open).
      const chromeB = await connectMockChrome("Chrome Rotated", async (msg, socket, sourceId) => {
        await f.database
          .updateTable("browserSources")
          .set({ generation: sql`generation + 1` })
          .where("id", "=", sourceId)
          .execute();
        socket.send(
          JSON.stringify({
            operationId: msg.operationId,
            result: {
              snapshot: { cookies: [cookie("only.example", "b", "2")], origins: [] },
              status: "exported",
            },
            type: "source.export.result",
          }),
        );
      });
      const genErr = await f.sources
        .copySignIns({
          ownerId: f.ownerId,
          from: chromeB.sourceId,
          to: f.cloudProfileId,
          sites: ["https://only.example"],
          idempotencyKey: `chrome-gen-${randomUUID()}`,
        })
        .catch((error: unknown) => error);
      expect(genErr).toBeInstanceOf(OpensteerError);
      expect((genErr as OpensteerError).code).toBe("not_found");
      expect(isRaisedBeforeEffect(genErr)).toBe(true);
      expect(f.cloudJar).toHaveLength(0);

      // Control: a healthy live Chrome source with matching generation copies cleanly.
      const chromeOk = await connectMockChrome("Chrome Healthy", (msg, socket) => {
        socket.send(
          JSON.stringify({
            operationId: msg.operationId,
            result: {
              snapshot: { cookies: [cookie("ok.example", "ok", "yes")], origins: [] },
              status: "exported",
            },
            type: "source.export.result",
          }),
        );
      });
      expect(
        await f.sources.copySignIns({
          ownerId: f.ownerId,
          from: chromeOk.sourceId,
          to: f.cloudProfileId,
          sites: ["https://ok.example"],
          idempotencyKey: `chrome-ok-${randomUUID()}`,
        }),
      ).toMatchObject({ copied: 1, skipped: [] });
      expect(f.cloudJar).toEqual([expect.objectContaining({ domain: "ok.example", value: "yes" })]);
      f.cloudJar.length = 0;

      // 2c. Agent direct copy: Mac device browser switch disabled OR grant narrowed mid-read -> fails before effect, zero writes.
      const connections = new AgentConnectionStore(f.database);
      const bothProfilesGrant: AgentGrant = {
        scope: "selected",
        tasks: false,
        resources: [
          { kind: "browser-profile", profileId: f.macAId },
          { kind: "browser-profile", profileId: f.cloudProfileId },
        ],
      };
      const created = await connections.createToken({
        userId: f.ownerId,
        connectionId: createId("agentConnection"),
        label: "agent-mid-read",
        accessMode: "full-access",
        grant: bothProfilesGrant,
        tokenHash: createHash("sha256").update(randomUUID()).digest("hex"),
      });
      const agentCaller: ConnectionCaller = {
        kind: "connection",
        connectionId: created.connection.id,
        key: `connection:${created.connection.id}`,
        userId: f.ownerId,
        accessMode: "full-access",
        grant: bothProfilesGrant,
        grantRevision: created.connection.grantRevision,
      };
      const ownerRun: import("../commands/owner-commands.js").OwnerCommandRun = async (
        userId,
        command,
        _key,
        authority,
      ) => {
        if (command.kind !== "browser-source") throw new Error("unexpected command");
        return ownerBrowserSourceCommand(
          { service: f.sources },
          userId,
          command.command,
          authority
            ? {
                callerKey: authority.caller.key,
                readmit: async () => {
                  await assertHomeMayStartWork(f.database);
                  await assertCallerStanding(f.database, authority.caller);
                  await assertCommandAdmitted(f.database, {
                    ownerUserId: userId,
                    subject: authority.subject,
                    command: command.command,
                  });
                },
              }
            : undefined,
        );
      };
      const agentDoor = agentCommandDoor({
        database: f.database,
        registry: agentCommandRegistry({
          administration: {} as never,
          owner: () => ownerRun,
        }),
        secretDigestKey: Buffer.alloc(32),
      });

      // Turn off Mac device browser switch while Mac A state.export is in flight.
      f.macJars.set(f.macAId, [cookie("github.com", "sid", "tok-secret")]);
      f.cloudJar.length = 0;
      const exportStarted = Promise.withResolvers<void>();
      const releaseExport = Promise.withResolvers<ExportHookResult>();
      f.setExportHook(() => {
        exportStarted.resolve();
        return releaseExport.promise;
      });
      const switchKey = `agent-switch-${randomUUID()}`;
      const switchCopy = dispatchCommand(
        agentCaller,
        {
          type: "browser.sign-in.copy",
          from: f.macAId,
          to: f.cloudProfileId,
          idempotencyKey: switchKey,
        },
        agentDoor,
      );
      await exportStarted.promise;
      await f.database
        .updateTable("devices")
        .set({ accessPolicy: sql`'{"reach":"owner","use":true,"browser":false}'::jsonb` })
        .where("id", "=", f.macDeviceId)
        .execute();
      releaseExport.resolve(undefined);
      const switchErr = await switchCopy.catch((error: unknown) => error);
      expect(switchErr).toBeInstanceOf(OpensteerError);
      expect((switchErr as OpensteerError).code).toBe("not_found");
      expect(f.cloudJar).toHaveLength(0);
      const switchAttempt = await f.database
        .selectFrom("commandAttempts")
        .select("state")
        .where("idempotencyKey", "=", switchKey)
        .executeTakeFirst();
      expect(switchAttempt?.state).toBe("failed");

      // Restore switch, then narrow the agent connection's grant mid-read.
      await f.database
        .updateTable("devices")
        .set({ accessPolicy: sql`'{"reach":"owner","use":true,"browser":true}'::jsonb` })
        .where("id", "=", f.macDeviceId)
        .execute();
      const exportStarted2 = Promise.withResolvers<void>();
      const releaseExport2 = Promise.withResolvers<ExportHookResult>();
      f.setExportHook(() => {
        exportStarted2.resolve();
        return releaseExport2.promise;
      });
      const grantKey = `agent-grant-${randomUUID()}`;
      const grantCopy = dispatchCommand(
        agentCaller,
        {
          type: "browser.sign-in.copy",
          from: f.macAId,
          to: f.cloudProfileId,
          idempotencyKey: grantKey,
        },
        agentDoor,
      );
      await exportStarted2.promise;
      await f.database
        .updateTable("agentConnections")
        .set({
          grant: sql`${JSON.stringify({
            scope: "selected",
            tasks: false,
            resources: [{ kind: "browser-profile", profileId: f.macAId }],
          })}::jsonb`,
        })
        .where("id", "=", created.connection.id)
        .execute();
      releaseExport2.resolve(undefined);
      const grantErr = await grantCopy.catch((error: unknown) => error);
      expect(grantErr).toBeInstanceOf(OpensteerError);
      expect((grantErr as OpensteerError).code).toBe("not_found");
      expect(f.cloudJar).toHaveLength(0);
      const grantAttempt = await f.database
        .selectFrom("commandAttempts")
        .select("state")
        .where("idempotencyKey", "=", grantKey)
        .executeTakeFirst();
      expect(grantAttempt?.state).toBe("failed");
      f.setExportHook(undefined);

      // 2d. Approved proposal readmit (through registry -> handleBrowserSourceCommand) fails before write with zero cookies.
      const approvedRegistry = createCommandRegistry({
        triggers: {} as never,
        channels: {} as never,
        browserSources: {
          authority: {} as never,
          canonicalOrigin: homeOrigin,
          currentRoute: async () => null,
          database: f.database,
          deploymentName: async () => "Test",
          passwords: {} as never,
          personal: true,
          revalidateSession: async () => {},
          service: f.sources,
          signInvitation: () => "",
        },
        handleCoreCommand: async () => {
          throw new Error("unused");
        },
        secretDigestKey: Buffer.alloc(32),
      });
      const approvalContext = {
        session: { id: createId("authSession"), user: { id: f.ownerId } },
        surface: "canonical",
      } as unknown as HostApiServerContext;
      const readmitCalled = vi.fn(async () => {
        throw raisedBeforeEffect(
          new OpensteerError({ code: "forbidden", message: "Proposer access ended." }),
        );
      });
      const readmitErr = await dispatchCommand(
        personActor(approvalContext, {
          requestId: createId("request"),
          revision: "rev-1",
          proposedBy: { kind: "connection" },
          readmit: readmitCalled,
        }),
        {
          type: "browser.sign-in.copy",
          from: f.macAId,
          to: f.cloudProfileId,
          idempotencyKey: `readmit-fail-${randomUUID()}`,
        },
        { registry: approvedRegistry, attempts: commandAttempts(f.database) },
        approvalContext,
      ).catch((error: unknown) => error);
      expect(readmitCalled).toHaveBeenCalledTimes(1);
      expect(readmitErr).toBeInstanceOf(OpensteerError);
      expect(isRaisedBeforeEffect(readmitErr)).toBe(true);
      expect(f.cloudJar).toHaveLength(0);
    } finally {
      for (const s of openChromeSockets) s.close();
      await new Promise<void>((resolve) => chromeServer.close(() => resolve()));
      await f.cleanup();
    }
  });

  it("serializes woken-profile stop with BrowserService.attach so an attaching viewer is never closed out from under itself and a failed attach does not leak", async ({
    storeFixture,
  }) => {
    const f = await setup(storeFixture);
    try {
      // 3a. Concurrent attach while #withProfileBroker's stop is in flight: either stop wins before
      // attach enters (attach rejects cleanly), or attach wins and the woken browser stays open.
      // A viewer that successfully attaches must NEVER be killed immediately by #withProfileBroker.
      f.cloudJar.push(cookie("race.example", "k", "v"));
      f.macJars.set(f.macBId, []);
      const origStop = f.browser.stop.bind(f.browser);
      const stopEntered = Promise.withResolvers<import("@opensteer/protocol").BrowserSessionId>();
      const releaseStop = Promise.withResolvers<void>();
      const stopSpy = vi.spyOn(f.browser, "stop").mockImplementation(async (ownerId, sessionId) => {
        stopEntered.resolve(sessionId);
        await releaseStop.promise;
        return origStop(ownerId, sessionId);
      });

      const copyA = f.sources.copySignIns({
        ownerId: f.ownerId,
        from: f.cloudProfileId,
        to: f.macBId,
        idempotencyKey: `race-stop-${randomUUID()}`,
      });
      const wokenSessionId = await stopEntered.promise;
      const wokenSocketA = f.macSockets.find((s) => s.socket.sessionId === wokenSessionId)!.socket;
      let viewerClosed = false;
      const attachRace = f.browser.attach(
        f.ownerId,
        wokenSessionId,
        {
          id: "viewer-race",
          isOpen: () => !viewerClosed,
          close: () => {
            viewerClosed = true;
          },
          send: async () => {},
        },
        {
          authSessionId: createId("authSession"),
          mode: "control",
          signedIn: async () => true,
        },
      );
      // Give attach a tick to attempt entering before stop finishes.
      await Promise.resolve();
      await Promise.resolve();
      releaseStop.resolve();
      const [copyRes, attachRes] = await Promise.allSettled([copyA, attachRace]);
      expect(copyRes.status).toBe("fulfilled");
      if (attachRes.status === "fulfilled") {
        // If attach won, the browser must still be alive and the viewer must not have been closed.
        try {
          expect(wokenSocketA.closed).toBe(false);
          expect(viewerClosed).toBe(false);
        } finally {
          attachRes.value.close();
        }
      } else {
        // If stop won first, attach cleanly saw the closed session instead of attaching to a dying broker.
        expect(attachRes.reason).toBeInstanceOf(OpensteerError);
        expect((attachRes.reason as OpensteerError).code).toBe("conflict");
        expect(wokenSocketA.closed).toBe(true);
      }
      stopSpy.mockRestore();

      // 3b-i. Viewer begins attaching during transfer and completes signedIn() AFTER transfer ends -> stays open.
      const importPaused1 = Promise.withResolvers<FakeMacRuntimeSocket>();
      const releaseImport1 = Promise.withResolvers<"reply">();
      f.setImportHook((_msg, socket) => {
        importPaused1.resolve(socket);
        return releaseImport1.promise;
      });
      const copyB = f.sources.copySignIns({
        ownerId: f.ownerId,
        from: f.cloudProfileId,
        to: f.macBId,
        idempotencyKey: `attach-ok-${randomUUID()}`,
      });
      const wokenSocketB = await importPaused1.promise;
      const signedInStarted1 = Promise.withResolvers<void>();
      const signedInGate1 = Promise.withResolvers<boolean>();
      const attachOk = f.browser.attach(
        f.ownerId,
        wokenSocketB.sessionId as never,
        {
          id: "viewer-slow-ok",
          isOpen: () => true,
          close: () => {},
          send: async () => {},
        },
        {
          authSessionId: createId("authSession"),
          mode: "control",
          signedIn: () => {
            signedInStarted1.resolve();
            return signedInGate1.promise;
          },
        },
      );
      await signedInStarted1.promise;
      releaseImport1.resolve("reply");
      expect(await copyB).toMatchObject({ copied: 1, skipped: [] });
      expect(wokenSocketB.closed).toBe(false);
      signedInGate1.resolve(true);
      const attachedOk = await attachOk;
      try {
        expect(wokenSocketB.closed).toBe(false);
      } finally {
        attachedOk.close();
      }
      await f.browser.stop(f.ownerId, wokenSocketB.sessionId as never);

      // 3b-ii. Viewer begins attaching during transfer, transfer finishes, then signedIn() returns false -> woken browser closes (no leak).
      const importPaused2 = Promise.withResolvers<FakeMacRuntimeSocket>();
      const releaseImport2 = Promise.withResolvers<"reply">();
      f.setImportHook((_msg, socket) => {
        importPaused2.resolve(socket);
        return releaseImport2.promise;
      });
      const copyC = f.sources.copySignIns({
        ownerId: f.ownerId,
        from: f.cloudProfileId,
        to: f.macBId,
        idempotencyKey: `attach-fail-${randomUUID()}`,
      });
      const wokenSocketC = await importPaused2.promise;
      const signedInStarted2 = Promise.withResolvers<void>();
      const signedInGate2 = Promise.withResolvers<boolean>();
      let peerClosedC = false;
      const attachFail = f.browser.attach(
        f.ownerId,
        wokenSocketC.sessionId as never,
        {
          id: "viewer-slow-fail",
          isOpen: () => !peerClosedC,
          close: () => {
            peerClosedC = true;
          },
          send: async () => {},
        },
        {
          authSessionId: createId("authSession"),
          mode: "control",
          signedIn: () => {
            signedInStarted2.resolve();
            return signedInGate2.promise;
          },
        },
      );
      await signedInStarted2.promise;
      releaseImport2.resolve("reply");
      expect(await copyC).toMatchObject({ copied: 1, skipped: [] });
      expect(wokenSocketC.closed).toBe(false);
      signedInGate2.resolve(false);
      await expect(attachFail).rejects.toMatchObject({ code: "forbidden" });
      await vi.waitFor(() => expect(wokenSocketC.closed).toBe(true));
    } finally {
      await f.cleanup();
    }
  });

  it("copies all shareable sites from a v5 Chrome extension via source.sites, re-enforces host refusals, skips stopped/blocked sites, and refuses older Chrome without sites", async ({
    storeFixture,
  }) => {
    const f = await setup(storeFixture);
    const closeChromes: (() => Promise<void>)[] = [];
    try {
      const v5 = await f.pairAndConnectChrome({
        wire: 5,
        canListSites: true,
        listSites: [
          "https://github.com",
          "https://linear.app",
          "https://stopped.example",
          "https://blocked.example",
          // Even if a misbehaving extension returned Opensteer's own origin or loopback, Host refuses it.
          homeOrigin,
          "http://127.0.0.1",
        ],
        exportSite: (site) => {
          if (site === "https://github.com")
            return { status: "exported", cookies: [cookie("github.com", "gh_sess", "chrome-gh")] };
          if (site === "https://linear.app")
            return {
              status: "exported",
              cookies: [cookie("linear.app", "lin_sess", "chrome-lin")],
            };
          if (site === "https://stopped.example") return { status: "stopped" };
          if (site === "https://blocked.example") return { status: "chrome-blocked" };
          return { status: "no-state" };
        },
      });
      closeChromes.push(v5.close);

      const copiedAll = await f.sources.copySignIns({
        ownerId: f.ownerId,
        from: v5.sourceId,
        to: f.cloudProfileId,
        idempotencyKey: `chrome-all-${randomUUID()}`,
      });
      expect(copiedAll).toEqual({
        copied: 2,
        skipped: [
          { site: homeOrigin, reason: "not-allowed" },
          { site: "http://127.0.0.1", reason: "not-allowed" },
          { site: "https://stopped.example", reason: "stopped" },
          { site: "https://blocked.example", reason: "chrome-blocked" },
        ],
      });
      expect(f.cloudJar.find((c) => c.domain.includes("github.com"))?.value).toBe("chrome-gh");
      expect(f.cloudJar.find((c) => c.domain.includes("linear.app"))?.value).toBe("chrome-lin");

      // An older wire-4 extension cannot list all sites, but explicit `sites` still works.
      const v4 = await f.pairAndConnectChrome({
        wire: 4,
        exportSite: (site) =>
          site === "https://notion.so"
            ? { status: "exported", cookies: [cookie("notion.so", "token_v2", "chrome-notion")] }
            : { status: "no-state" },
      });
      closeChromes.push(v4.close);

      await expect(
        f.sources.copySignIns({
          ownerId: f.ownerId,
          from: v4.sourceId,
          to: f.cloudProfileId,
          idempotencyKey: `chrome-v4-all-${randomUUID()}`,
        }),
      ).rejects.toMatchObject({ code: "conflict", reason: "chrome-update-required" });

      const explicit = await f.sources.copySignIns({
        ownerId: f.ownerId,
        from: v4.sourceId,
        to: f.cloudProfileId,
        sites: ["https://notion.so"],
        idempotencyKey: `chrome-v4-one-${randomUUID()}`,
      });
      expect(explicit).toEqual({ copied: 1, skipped: [] });
      expect(f.cloudJar.find((c) => c.domain.includes("notion.so"))?.value).toBe("chrome-notion");

      // Wire-5 extension reporting Chrome "On specific sites" partial permissions surfaces
      // limitedAccess on the copy result (both exported and hidden-only no-state sites).
      const limited = await f.pairAndConnectChrome({
        wire: 5,
        canListSites: true,
        listSites: ["https://limited.example"],
        exportSite: (site) =>
          site === "https://limited.example"
            ? {
                status: "exported",
                cookies: [cookie("limited.example", "s", "v")],
                partialPermissions: true,
              }
            : { status: "no-state", partialPermissions: true },
      });
      closeChromes.push(limited.close);
      const limitedRes = await f.sources.copySignIns({
        ownerId: f.ownerId,
        from: limited.sourceId,
        to: f.cloudProfileId,
        sites: ["https://limited.example", "https://hidden-only.example"],
        idempotencyKey: `chrome-limited-${randomUUID()}`,
      });
      expect(limitedRes).toEqual({
        copied: 1,
        limitedAccess: ["https://limited.example", "https://hidden-only.example"],
        skipped: [{ site: "https://hidden-only.example", reason: "no-state" }],
      });

      // An older Cloud browser refusing Storage.getCookies / Storage.setCookies reports
      // the side that refused, even if both choices are cloud profiles.
      f.setCloudOutdated(true);
      await expect(
        f.sources.copySignIns({
          ownerId: f.ownerId,
          from: f.cloudProfileId,
          to: f.macAId,
          idempotencyKey: `cloud-outdated-read-${randomUUID()}`,
        }),
      ).rejects.toMatchObject({ code: "conflict", reason: "cloud-browser-outdated-source" });

      f.macJars.set(f.macAId, [cookie("example.com", "sid", "1")]);
      await expect(
        f.sources.copySignIns({
          ownerId: f.ownerId,
          from: f.macAId,
          to: f.cloudProfileId,
          idempotencyKey: `cloud-outdated-write-${randomUUID()}`,
        }),
      ).rejects.toMatchObject({ code: "conflict", reason: "cloud-browser-outdated-target" });
    } finally {
      for (const close of closeChromes) await close();
      await f.cleanup();
    }
  });
});
