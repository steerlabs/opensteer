import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { once } from "node:events";
import type { BrowserCookie } from "@opensteer/browser-profile/cookies";
import { createId, OpensteerError } from "@opensteer/core";
import { BrowserSourceStore } from "@opensteer/database";
import { describeStore } from "@opensteer/database/test-support/store";
import {
  browserSourceProtocolVersion,
  type BrowserSourceStatus,
} from "@opensteer/protocol/browser-sources";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { sql } from "kysely";
import { expect, vi } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import { OperationOutcomeUnknown } from "../agent-work/agent-work-service.js";
import { chromeCookiesAgentResult } from "./agent-request-results.js";
import { BrowserService } from "./browser-service.js";
import { BrowserSourceService } from "./browser-source-service.js";
import { HostedCdp } from "./hosted-cdp.js";
import { HostedCatalog } from "./hosted-catalog.js";
import { HostedAccount, HostedHome } from "./hosted-home.js";
import { page } from "./hosted-browser.test-support.js";

const sourceOrigin = "https://source-host.test";
const sourceDestination = { origin: sourceOrigin, routeGeneration: null };
const cookieSecret = "super-secret-cloud-cookie-42";

interface RecordedCdp {
  readonly id: number;
  readonly method: string;
  readonly params?: Record<string, unknown>;
  readonly sessionId?: string;
}

describeStore("cloud browser site cookies", (it) => {
  async function setupHarness(storeFixture: {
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
    const run = await storeFixture.startRunFixture("hosted-sign-in");
    const { store, database } = storeFixture;
    const { userId: ownerId, runnerId, environmentId, threadId } = run;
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

    const catalog = (await HostedCatalog.create(
      store,
      "browser-signin",
      ownerId,
      runnerId,
      [environmentId],
      () => {},
    ))!;

    const browser = new BrowserService({
      deploymentId,
      hostOrigin: new URL(sourceOrigin),
      repository: catalog.store,
      tabs: catalog.tabs,
      tabPlaces: { write: (input) => catalog.store.recordRunTabPlace(input), notice: () => {} },
      signer: {} as never,
      personal: true,
      onSessionsChanged: () => {},
      targetResolver: { placements: () => [], resolve: () => undefined },
    });
    const home = new HostedHome(
      catalog,
      new HostedAccount(catalog.store, new URL("https://account.test"), vi.fn()),
    );
    browser.hosted = home;

    const webTab = { ...page("login"), url: "https://app.example.com/login" };
    await catalog.hint({
      browserId: catalog.browserId,
      tabs: [webTab],
      closed: [],
      visits: [],
    });
    const tabId = catalog.id("login");

    // Mock cloud browser CDP endpoint (/api/debug/cdpsocket).
    const cdpDoor = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await once(cdpDoor, "listening");
    const cdpAddr = cdpDoor.address();
    if (!cdpAddr || typeof cdpAddr === "string") throw new Error("No CDP socket");
    const cdpUrl = `ws://127.0.0.1:${cdpAddr.port}`;
    const grant = vi.spyOn(home.main, "agent").mockResolvedValue(cdpUrl);

    const cdpReceived: RecordedCdp[] = [];
    let cdpMode: "allow" | "outdated" | "drop-after-set" | "silent-once" = "allow";
    let silentUsed = false;
    const liveJar: Array<Record<string, unknown>> = [
      {
        domain: "app.example.com",
        expires: -1,
        httpOnly: true,
        name: "stale",
        path: "/",
        sameSite: "Lax",
        secure: true,
        value: "stale-value",
      },
      {
        domain: "other.test",
        expires: -1,
        httpOnly: true,
        name: "keep",
        path: "/",
        sameSite: "Lax",
        secure: true,
        value: "other-site-value",
      },
    ];

    cdpDoor.on("connection", (socket) => {
      if (cdpMode === "silent-once" && !silentUsed) {
        silentUsed = true;
        // Open the socket and answer nothing so setup stalls until the deadline closes it.
        return;
      }
      socket.on("message", (raw) => {
        const msg = JSON.parse(raw.toString()) as RecordedCdp;
        cdpReceived.push(msg);
        const reply = (result: unknown) =>
          socket.send(
            JSON.stringify({
              id: msg.id,
              result,
              ...(msg.sessionId ? { sessionId: msg.sessionId } : {}),
            }),
          );
        const fail = (code: number, message: string) =>
          socket.send(
            JSON.stringify({
              id: msg.id,
              error: { code, message },
              ...(msg.sessionId ? { sessionId: msg.sessionId } : {}),
            }),
          );
        if (msg.method === "Storage.getCookies") {
          if (cdpMode === "outdated") {
            return fail(
              -32601,
              "Storage.getCookies without a browser context of your own is for every sign-in the person has.",
            );
          }
          return reply({ cookies: liveJar });
        }
        if (msg.method === "Opensteer.tabs") {
          return reply({
            tabs: [
              {
                id: "login",
                targetId: "T-login",
                url: "https://app.example.com/login",
                title: "Login",
                openerId: null,
                contextId: "",
              },
            ],
          });
        }
        if (msg.method === "Target.attachToTarget") return reply({ sessionId: "S-flush" });
        if (msg.method === "Storage.setCookies") {
          if (cdpMode === "drop-after-set") {
            socket.terminate();
            return;
          }
          return reply({});
        }
        if (msg.method === "Storage.clearDataForOrigin") return reply({});
        if (msg.method === "Target.detachFromTarget") return reply({});
        return reply({});
      });
    });

    // BrowserSourceService + real authenticated Chrome source socket.
    const hostKey = generateKeyPairSync("ed25519");
    const sourceStore = new BrowserSourceStore(database);
    const logs: Array<{ event: string; fields: Record<string, unknown> }> = [];
    const sourceService = new BrowserSourceService({
      deploymentId,
      browser,
      canonicalOrigin: sourceOrigin,
      currentRoute: async () => null,
      store: sourceStore,
      requests: store.requests,
      log: (event, fields) => logs.push({ event, fields }),
      sign: (bytes) => sign(null, bytes, hostKey.privateKey).toString("base64url"),
    });

    const sourceServer = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await once(sourceServer, "listening");
    const sourceAddr = sourceServer.address();
    if (!sourceAddr || typeof sourceAddr === "string") throw new Error("No source port");
    sourceServer.on("connection", (socket, request) => {
      const query = new URL(request.url ?? "/", "http://127.0.0.1").searchParams;
      sourceService.acceptSocket(socket, sourceOrigin, "127.0.0.1", query);
    });

    const pairing = await sourceService.createPairing({
      caller: { sessionId: null, onThisMac: true },
      ownerId,
      route: null,
    });
    const paired = await sourceService.pair(
      {
        ...sourceDestination,
        code: pairing.code,
        name: "Personal Chrome",
        replaces: null,
        version: browserSourceProtocolVersion,
      },
      sourceOrigin,
      "127.0.0.1",
    );

    const exportedCookies: BrowserCookie[] = [
      {
        domain: "app.example.com",
        expires: -1,
        httpOnly: true,
        name: "session",
        path: "/",
        sameSite: "Lax",
        secure: true,
        value: cookieSecret,
      },
    ];
    const chromeSocket = new WebSocket(`ws://127.0.0.1:${sourceAddr.port}/`);
    await once(chromeSocket, "open");
    const chromeReady = Promise.withResolvers<void>();
    chromeSocket.on("message", (raw) => {
      const msg = JSON.parse(raw.toString()) as {
        type: string;
        operationId?: string;
        site?: string;
      };
      if (msg.type === "source.proof") {
        chromeSocket.send(
          JSON.stringify({
            sourceId: paired.sourceId,
            token: paired.token,
            type: "source.hello",
            version: browserSourceProtocolVersion,
          }),
        );
      } else if (msg.type === "source.ready") {
        chromeReady.resolve();
      } else if (msg.type === "source.inspect") {
        chromeSocket.send(
          JSON.stringify({
            type: "source.inspect.result",
            operationId: msg.operationId,
            status: "available" satisfies BrowserSourceStatus,
          }),
        );
      } else if (msg.type === "source.export") {
        chromeSocket.send(
          JSON.stringify({
            type: "source.export.result",
            operationId: msg.operationId,
            result: {
              status: "exported",
              snapshot: {
                cookies: exportedCookies,
                origins: [],
              },
            },
          }),
        );
      }
    });
    chromeSocket.send(
      JSON.stringify({
        ...sourceDestination,
        nonce: randomUUID(),
        sourceId: paired.sourceId,
        type: "source.challenge",
      }),
    );
    await withTimeout(chromeReady.promise, 5_000, {
      timeoutError: () => new Error("Chrome source did not become ready"),
    });

    const close = async () => {
      chromeSocket.close();
      sourceService.close();
      await browser.close();
      for (const client of cdpDoor.clients) client.terminate();
      for (const client of sourceServer.clients) client.terminate();
      await Promise.all([
        new Promise<void>((resolve) => cdpDoor.close(() => resolve())),
        new Promise<void>((resolve) => sourceServer.close(() => resolve())),
      ]);
    };

    return {
      ownerId,
      runId: run.run.id,
      threadId,
      deploymentId,
      catalog,
      browser,
      home,
      tabId,
      sourceService,
      store,
      paired,
      grant,
      cdpReceived,
      logs,
      setCdpMode: (mode: "allow" | "outdated" | "drop-after-set" | "silent-once") => {
        cdpMode = mode;
      },
      close,
    };
  }

  it("resolves signInTarget for cloud browsers and enforces closed-tab, missing-browser, and grant checks", async ({
    storeFixture,
  }) => {
    const h = await setupHarness(storeFixture);
    try {
      const target = await h.browser.signInTarget({
        ownerId: h.ownerId,
        sessionId: h.catalog.sessionId,
        tabId: h.tabId,
      });
      expect(target).toMatchObject({
        sessionId: h.catalog.sessionId,
        tabId: h.tabId,
        profileId: h.catalog.profileId,
        profileName: h.catalog.profileName,
        live: true,
        stateImport: true,
        signIn: false,
        cardFill: false,
        computer: null,
        tabUrl: "https://app.example.com",
      });

      // Session-only lookup (without tabId) also resolves for owner toolbar sign-in.
      const sessionOnly = await h.browser.signInTarget({
        ownerId: h.ownerId,
        sessionId: h.catalog.sessionId,
      });
      expect(sessionOnly).toMatchObject({
        sessionId: h.catalog.sessionId,
        live: true,
        stateImport: true,
        signIn: false,
        computer: null,
      });

      // Unauthorized user gets null.
      expect(
        await h.browser.signInTarget({
          ownerId: createId("user"),
          sessionId: h.catalog.sessionId,
        }),
      ).toBeNull();

      // Missing cloud browser reports live: false and applySiteCookies returns session-closed.
      h.home.main.missing = "unlisted";
      const missingTarget = await h.browser.signInTarget({
        ownerId: h.ownerId,
        sessionId: h.catalog.sessionId,
      });
      expect(missingTarget).toMatchObject({ live: false, stateImport: false });
      expect(await h.browser.applySiteCookies(h.catalog.sessionId, "https://example.com", [])).toBe(
        "session-closed",
      );
    } finally {
      await h.close();
    }
  });

  it("copies Chrome cookies into a cloud browser for owner sign-in and agent Request + standing grant, with flush and zero leaked values", async ({
    storeFixture,
  }) => {
    const h = await setupHarness(storeFixture);
    try {
      // 1. Home's own origin is refused before touching the cloud browser.
      const ownOrigin = await h.sourceService.sessionSignIn({
        ownerId: h.ownerId,
        sessionId: h.catalog.sessionId,
        surfaceId: h.tabId,
        url: `${sourceOrigin}/settings`,
        sourceId: null,
        idempotencyKey: randomUUID(),
      });
      expect(ownOrigin).toMatchObject({ status: "problem", problem: "not-allowed" });
      expect(h.grant).not.toHaveBeenCalled();

      // 2. Agent chrome_cookies_request opens a durable Request, person approves, cookies land + flush runs.
      const asked = await h.sourceService.agentCopyChromeCookies({
        ownerId: h.ownerId,
        runId: h.runId,
        threadId: h.threadId,
        deploymentId: h.deploymentId,
        callId: randomUUID(),
        tabId: h.tabId,
        site: "https://app.example.com/login",
        reason: "Sign in to example app",
      });
      expect(asked.status).toBe("pending");
      if (asked.status !== "pending") throw new Error("Expected pending Request");

      const request = await h.store.requests.get(asked.requestId);
      expect(request?.status).toBe("pending");

      const approved = await h.sourceService.respond({
        ownerId: h.ownerId,
        requestId: asked.requestId,
        expectedRevision: (await h.store.requests.revision(asked.requestId))!,
        decision: { decision: "allow", sourceId: h.paired.sourceId },
      });
      expect(approved).toEqual({
        status: "applied",
        site: "https://example.com",
        sourceName: "Personal Chrome",
        profileName: h.catalog.profileName,
      });

      // Verify exact CDP sequence (get -> attach -> set -> clearDataForOrigin flush -> detach).
      expect(
        h.cdpReceived
          .map((m) => m.method)
          .filter((m) => m !== "Target.setDiscoverTargets" && m !== "Opensteer.tabs"),
      ).toEqual([
        "Storage.getCookies",
        "Target.attachToTarget",
        "Storage.setCookies",
        "Storage.clearDataForOrigin",
        "Target.detachFromTarget",
      ]);
      const setCall = h.cdpReceived.find((m) => m.method === "Storage.setCookies");
      const written = (setCall?.params?.cookies ?? []) as Array<{
        name: string;
        expires?: number;
        value: string;
      }>;
      expect(written.find((c) => c.name === "stale")?.expires).toBe(1);
      expect(written.find((c) => c.name === "session")?.value).toBe(cookieSecret);
      expect(written.some((c) => c.name === "keep")).toBe(false);

      // 3. Standing grant delivers directly on the next agent call without a Request, never leaking cookie values.
      const standing = await h.sourceService.agentCopyChromeCookies({
        ownerId: h.ownerId,
        runId: h.runId,
        threadId: h.threadId,
        deploymentId: h.deploymentId,
        callId: randomUUID(),
        tabId: h.tabId,
        site: "https://app.example.com/dashboard",
        reason: "Refresh sign-in",
      });
      expect(standing).toEqual({
        status: "copied",
        site: "https://example.com",
        sourceName: "Personal Chrome",
        profileName: h.catalog.profileName,
      });
      const agentPayload = chromeCookiesAgentResult(standing, null);
      expect(JSON.stringify(agentPayload)).not.toContain(cookieSecret);
      expect(JSON.stringify(h.logs)).not.toContain(cookieSecret);

      // 4. Owner direct browser.session.sign-in works on the cloud browser session too.
      const ownerApplied = await h.sourceService.sessionSignIn({
        ownerId: h.ownerId,
        sessionId: h.catalog.sessionId,
        surfaceId: h.tabId,
        url: "https://app.example.com/account",
        sourceId: h.paired.sourceId,
        idempotencyKey: randomUUID(),
      });
      expect(ownerApplied).toEqual({
        status: "applied",
        site: "https://example.com",
        sourceName: "Personal Chrome",
        profileName: h.catalog.profileName,
      });
    } finally {
      await h.close();
    }
  });

  it("reports runtime-outdated with plain wording when an older cloud browser refuses Storage.getCookies", async ({
    storeFixture,
  }) => {
    const h = await setupHarness(storeFixture);
    try {
      h.setCdpMode("outdated");

      const ownerOutcome = await h.sourceService.sessionSignIn({
        ownerId: h.ownerId,
        sessionId: h.catalog.sessionId,
        url: "https://app.example.com/login",
        sourceId: h.paired.sourceId,
        idempotencyKey: randomUUID(),
      });
      expect(ownerOutcome).toMatchObject({
        status: "problem",
        problem: "runtime-outdated",
        site: "https://example.com",
      });

      // Owner approves an agent Request on an older cloud browser -> problem: runtime-outdated.
      const asked = await h.sourceService.agentCopyChromeCookies({
        ownerId: h.ownerId,
        runId: h.runId,
        threadId: h.threadId,
        deploymentId: h.deploymentId,
        callId: randomUUID(),
        tabId: h.tabId,
        site: "https://app.example.com/login",
        reason: "Sign in",
      });
      expect(asked.status).toBe("pending");
      if (asked.status !== "pending") throw new Error("Expected pending Request");
      const responded = await h.sourceService.respond({
        ownerId: h.ownerId,
        requestId: asked.requestId,
        expectedRevision: (await h.store.requests.revision(asked.requestId))!,
        decision: { decision: "allow", sourceId: h.paired.sourceId },
      });
      expect(responded).toMatchObject({ status: "problem", problem: "runtime-outdated" });

      // Once a site already has a standing grant (e.g. allowed earlier on a Mac) and there is no
      // pending Request on that run, an agent gets unavailable/runtime-outdated + plain wording.
      await h.sourceService.respond({
        ownerId: h.ownerId,
        requestId: asked.requestId,
        expectedRevision: (await h.store.requests.revision(asked.requestId))!,
        decision: { decision: "skip" },
      });
      const standing = await h.sourceService.agentCopyChromeCookies({
        ownerId: h.ownerId,
        runId: h.runId,
        threadId: h.threadId,
        deploymentId: h.deploymentId,
        callId: randomUUID(),
        tabId: h.tabId,
        site: "https://app.example.com/login",
        reason: "Retry sign in",
      });
      expect(standing).toEqual({
        status: "unavailable",
        site: "https://example.com",
        reason: "runtime-outdated",
      });
      expect(chromeCookiesAgentResult(standing, null)).toMatchObject({
        status: "blocked",
        reason: "runtime-outdated",
        next: "No cookies were copied. This browser can't take a sign-in yet.",
      });
    } finally {
      await h.close();
    }
  });

  it("settles Request durably as unconfirmed and never retries when socket drops after Storage.setCookies", async ({
    storeFixture,
  }) => {
    const h = await setupHarness(storeFixture);
    try {
      h.setCdpMode("drop-after-set");
      const asked = await h.sourceService.agentCopyChromeCookies({
        ownerId: h.ownerId,
        runId: h.runId,
        threadId: h.threadId,
        deploymentId: h.deploymentId,
        callId: randomUUID(),
        tabId: h.tabId,
        site: "https://app.example.com/login",
        reason: "Sign in",
      });
      expect(asked.status).toBe("pending");
      if (asked.status !== "pending") throw new Error("Expected pending Request");
      await expect(
        h.sourceService.respond({
          ownerId: h.ownerId,
          requestId: asked.requestId,
          expectedRevision: (await h.store.requests.revision(asked.requestId))!,
          decision: { decision: "allow", sourceId: h.paired.sourceId },
        }),
      ).rejects.toBeInstanceOf(OperationOutcomeUnknown);

      const settled = await h.store.requests.get(asked.requestId);
      expect(settled?.status).toBe("fulfilled");
      expect(settled?.response).toEqual({
        kind: "external",
        value: { outcome: "unconfirmed" },
      });

      const setCount = h.cdpReceived.filter((m) => m.method === "Storage.setCookies").length;
      expect(setCount).toBe(1);

      // Re-answering the settled Request stays OperationOutcomeUnknown and never replays Storage.setCookies.
      await expect(
        h.sourceService.respond({
          ownerId: h.ownerId,
          requestId: asked.requestId,
          expectedRevision: (await h.store.requests.revision(asked.requestId))!,
          decision: { decision: "allow", sourceId: h.paired.sourceId },
        }),
      ).rejects.toBeInstanceOf(OperationOutcomeUnknown);
      expect(h.cdpReceived.filter((m) => m.method === "Storage.setCookies")).toHaveLength(1);
    } finally {
      await h.close();
    }
  });

  it("unblocks subsequent sign-ins after a silent socket times out during setup without marking unconfirmed", async ({
    storeFixture,
  }) => {
    const h = await setupHarness(storeFixture);
    const realApply = HostedCdp.prototype.applySiteCookies;
    const stalled = Promise.withResolvers<void>();
    const spy = vi.spyOn(HostedCdp.prototype, "applySiteCookies").mockImplementationOnce(function (
      this: HostedCdp,
      site,
      cookies,
      words,
    ) {
      stalled.resolve();
      return realApply.call(this, site, cookies, words, 150);
    });
    try {
      h.setCdpMode("silent-once");
      const firstKey = randomUUID();
      const first = h.sourceService
        .sessionSignIn({
          ownerId: h.ownerId,
          sessionId: h.catalog.sessionId,
          url: "https://app.example.com/login",
          sourceId: h.paired.sourceId,
          idempotencyKey: firstKey,
        })
        .catch((error: unknown) => error);
      // Queue a second copy right behind the stalled one on the same cloud browser. Both exports run
      // side by side, so without this wait either copy could be the first at the browser.
      await stalled.promise;
      const second = h.sourceService.sessionSignIn({
        ownerId: h.ownerId,
        sessionId: h.catalog.sessionId,
        url: "https://app.example.com/login",
        sourceId: h.paired.sourceId,
        idempotencyKey: randomUUID(),
      });

      const firstErr = await first;
      expect(firstErr).toBeInstanceOf(OpensteerError);
      expect(firstErr).not.toBeInstanceOf(OperationOutcomeUnknown);
      expect(firstErr).toMatchObject({ code: "timeout", retryable: true });

      expect(await second).toEqual({
        status: "applied",
        site: "https://example.com",
        sourceName: "Personal Chrome",
        profileName: h.catalog.profileName,
      });
    } finally {
      spy.mockRestore();
      await h.close();
    }
  });

  it("refuses closed cloud tab on signInTarget", async ({ storeFixture }) => {
    const h = await setupHarness(storeFixture);
    try {
      await h.catalog.hint({
        browserId: h.catalog.browserId,
        tabs: [],
        closed: ["login"],
        visits: [],
      });
      expect(
        await h.browser.signInTarget({
          ownerId: h.ownerId,
          sessionId: h.catalog.sessionId,
          tabId: h.tabId,
        }),
      ).toBeNull();
      await expect(
        h.browser.signInTarget({
          ownerId: h.ownerId,
          sessionId: h.catalog.sessionId,
          tabId: h.tabId,
          agentBindingId: `run:${h.runId}`,
        }),
      ).rejects.toBeInstanceOf(OpensteerError);
    } finally {
      await h.close();
    }
  });
});
