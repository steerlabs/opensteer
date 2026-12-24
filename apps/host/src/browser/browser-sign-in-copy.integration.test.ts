import { createHash, randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import type { BrowserCookie } from "@opensteer/browser-profile/cookies";
import { siteCookieReplacementBatch } from "@opensteer/browser-runtime-core";
import { createId, isRaisedBeforeEffect, type AgentGrant } from "@opensteer/core";
import {
  admitCommand,
  AgentConnectionStore,
  BrowserSourceStore,
  RequestStore,
} from "@opensteer/database";
import { describeStore } from "@opensteer/database/test-support/store";
import {
  BrowserSurfaceIdSchema,
  type BrowserClientMessage,
  type BrowserRuntimeServerMessage,
} from "@opensteer/protocol";
import { commandAgentOutput, commandTable } from "@opensteer/protocol/command-table";
import { sql } from "kysely";
import { expect, vi } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import { OperationOutcomeUnknown } from "../agent-work/agent-work-service.js";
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

type ExportHook = (
  msg: Extract<BrowserClientMessage, { type: "state.export" }>,
  jar: readonly BrowserCookie[],
) =>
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
      const custom = this.#onExport?.(message, this.#jar);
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
          if (cloudFailGetCookies) {
            socket.terminate();
            return;
          }
          return reply({ cookies: [...cloudJar] });
        }
        if (msg.method === "Target.attachToTarget") return reply({ sessionId: "flush-s" });
        if (msg.method === "Storage.setCookies") {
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

    const sources = new BrowserSourceService({
      browser,
      canonicalOrigin: homeOrigin,
      currentRoute: async () => null,
      deploymentId,
      requests: new RequestStore(database),
      sign: () => "a".repeat(86),
      store: new BrowserSourceStore(database),
    });

    const cleanup = async () => {
      await sources.close();
      await browser.close();
      await new Promise<void>((resolve) => cdpDoor.close(() => resolve()));
    };

    return {
      ownerId,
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
      macSockets,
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
      getCloudSetCalls: () => cloudSetCalls,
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
      expect(toSleepingMac).toEqual({ copied: 2, skipped: [] });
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
      expect(repaired).toEqual({ copied: 30, skipped: [] });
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
      expect(macRepaired).toEqual({ copied: 30, skipped: [] });
      expect(f.macJars.get(f.macBId)).toHaveLength(3_000);
    } finally {
      await f.cleanup();
    }
  });

  it("refuses state.export frames sent by a browser viewer", async ({ storeFixture }) => {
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
        await expect(
          attachment.handle(
            Buffer.from(JSON.stringify({ operationId: randomUUID(), type: "state.export" })),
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
      await vi.waitFor(() => expect(hasProfileReturned).toBe(3));
      // Allow Copy B's microtask continuation to register its transfer holder on Mac B.
      await Promise.resolve();
      await Promise.resolve();
      // Release Copy A so it finishes completely while Copy B is still mid-transfer on Mac B.
      releaseAlpha.resolve("reply");
      expect(await copyA).toEqual({ copied: 1, skipped: [] });
      expect(stopSpy).not.toHaveBeenCalled();
      await betaSeen.promise;
      releaseBeta.resolve("reply");
      expect(await copyB).toEqual({ copied: 1, skipped: [] });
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
        expect(await copyWithViewer).toEqual({ copied: 2, skipped: [] });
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
      expect(withPublicSuffix).toEqual({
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
      expect(partialMac).toEqual({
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
      expect(chunked).toEqual({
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
});
