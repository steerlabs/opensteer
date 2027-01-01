import { ofNoCompany } from "@opensteer/database/test-support/company";
import { RequestDeadlines } from "../agents/request-deadlines.js";
import { DeviceIdSchema } from "@opensteer/core";
import { seedPersonalFixture } from "@opensteer/database/test-support/personal";
import { createPersonalRunFixturePort } from "@opensteer/database/test-support/personal-run";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import websocket from "@fastify/websocket";
import type { BrowserCookie } from "@opensteer/browser-profile/cookies";
import { browserSiteDomain } from "@opensteer/browser-profile/source-state";
import {
  createId,
  BrowserSurfaceIdSchema,
  isRaisedBeforeEffect,
  OpensteerError,
  type AuthenticatedSession,
  type RequestId,
  type RunnerId,
  type UserId,
  type DeploymentId,
} from "@opensteer/core";
import {
  AgentConnectionStore,
  BrowserSourceStore,
  CommandRequestStore,
  createDatabase,
  databaseShutdownDetails,
  migrateToLatest,
  OpensteerStore,
  stopAgent,
  TabStore,
} from "@opensteer/database";

import type { PersonalHostAccessRouteEnvelope } from "@opensteer/deployment-authority";
import type { PasswordsOffer } from "./passwords-offers.js";
import {
  browserSourceChallengeBytes,
  browserSourcePairChallengeBytes,
  browserSourceRouteChangedBytes,
} from "@opensteer/deployment-authority";
import { createBrowserSessionId } from "@opensteer/protocol";
import type {
  BrowserClientMessage,
  BrowserRuntimeServerMessage,
  HostApiCommand,
  HostApiServerContext,
  LoginAuthorizationOutcome,
  PasswordSignInAuthorityCommand,
  PasswordSignInAuthorityEvent,
  PasswordSignInAuthorityResult,
} from "@opensteer/protocol";
import {
  BrowserSourceHostMessageSchema,
  browserSourceProtocolVersion,
  browserSourceWireCurrent,
  type BrowserSourceStatus,
} from "@opensteer/protocol/browser-sources";
import { withTimeout } from "@opensteer/shared/withTimeout";
import Fastify from "fastify";
import { sql } from "kysely";
import { testModelSelection } from "@opensteer/database/test-support/store";
import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  sign,
  verify,
} from "node:crypto";
import { EventEmitter } from "node:events";
import { createServer, request as httpRequest } from "node:http";
import { connect as connectTcp } from "node:net";
import { afterAll, beforeAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import { installTrustedProxy } from "../identity/anonymous-client-address.js";
import {
  handleBrowserSourceCommand,
  registerBrowserSourceWire,
  type BrowserSourceRpcOptions,
} from "../server/browser-source-registration.js";
import { personActor } from "../commands/actor.js";
import { CommandRequestService, type ProposerLineageKey } from "../commands/requests.js";
import { normalizeHostError } from "../server/http-errors.js";
import { OperationOutcomeUnknown } from "../agent-work/agent-work-service.js";
import {
  BrowserService,
  type BrowserConsumerPeer,
  type BrowserRuntimeConnection,
} from "./browser-service.js";
import { BrowserSourceService } from "./browser-source-service.js";
import { BrowserAttachTicketSigner } from "./browser-ticket.js";
import { PasswordSignInService } from "./password-sign-in-service.js";
import { SavedLoginService } from "./saved-logins.js";

let reservedLoginRef = "lgn_" + "1".repeat(32);
let reservedLoginExpiresAt = new Date(Date.now() + 60 * 60_000).toISOString();

function authorized(): Extract<LoginAuthorizationOutcome, { kind: "authorized" }> {
  return {
    kind: "authorized",
    loginRef: reservedLoginRef,
    account: "t•••@example.test",
    expiresAt: reservedLoginExpiresAt,
  };
}

const sourceOrigin = "https://source-host.test";
const sourceDestination = { origin: sourceOrigin, routeGeneration: null };

const databaseUrl = process.env.OPENSTEER_TEST_DATABASE_URL;
const integration = databaseUrl ? describe : describe.skip;

/** Frames the Host sent a wire-4 peer that a shipped wire-4 extension would refuse. */
const v4Violations: unknown[] = [];
function checkV4Frame(frame: unknown): void {
  if (!BrowserSourceHostMessageSchema.safeParse(frame).success) v4Violations.push(frame);
}

/**
 * An in-process Browser Runtime that speaks the Host's session protocol:
 * it announces a ready session and answers `state.import`, recording every
 * command the Host relays so a test can see what reached the browser.
 */
class FakeRuntimeConnection extends EventEmitter implements BrowserRuntimeConnection {
  readyState: number = WebSocket.OPEN;
  readonly received: (BrowserClientMessage | PasswordSignInAuthorityCommand)[] = [];
  readonly initialPage: BrowserRuntimeConnection["initialPage"];
  readonly passwordEvents = new EventEmitter();
  approvalResult: LoginAuthorizationOutcome | null = null;
  authorityConnected = true;
  hasPasswordAuthority = false;
  /** What the Mac answers a sign-in probe; the Passwords switch, as the runtime sees it. */
  holdStartAck = false;
  readonly startAck = Promise.withResolvers<void>();
  passwords: "has-login" | "no-login" | "off" | "not-set-up" | "unavailable" = "has-login";
  onStart = (
    message: Extract<PasswordSignInAuthorityCommand, { type: "login.authorize"; loginRef: string }>,
  ) => this.needSignIn(message.operationId, "approval");
  /** How the runtime answers a cancel: by default as cancelled, before authorization. */
  onCancel: (message: Extract<PasswordSignInAuthorityCommand, { type: "login.cancel" }>) => void = (
    message,
  ) => this.replySignIn(message.operationId, { kind: "cancelled", reason: message.reason });

  constructor(ticket: string) {
    super();
    const claims = JSON.parse(
      Buffer.from(ticket.split(".")[1] ?? "", "base64url").toString("utf8"),
    ) as import("@opensteer/protocol").BrowserAttachTicketClaims;
    const tabId = BrowserSurfaceIdSchema.parse(`tab-${claims.sessionId.slice(4)}`);
    this.initialPage = claims.initialNavigation
      ? {
          operationKey: claims.initialNavigation.operationKey,
          surfaceId: tabId,
          navigation: claims.initialNavigation.url ? "submitted" : "blank",
        }
      : undefined;
    queueMicrotask(() => {
      this.#reply({
        access: "read-write",
        dialog: null,
        sessionId: claims.sessionId,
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
              title: "Example",
              url: "about:blank",
              icon: null,
              order: 0,
              openerId: null,
              documentId: "document-fixture",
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

  /** Controls how `state.import` replies in tests: default replies, or drops/disconnects after submit. */
  onStateImport: (
    message: Extract<BrowserClientMessage, { type: "state.import" }>,
  ) => "reply" | "drop" | "drop-and-close" | "error" = () => "reply";
  /** Optional hook to delay a send callback (blocks `#commandTail` for queued-timeout tests). */
  onSend?: (message: BrowserClientMessage, callback: (error?: Error) => void) => boolean;
  send(data: string, _options: { readonly binary: false }, callback: (error?: Error) => void) {
    const message = JSON.parse(data) as BrowserClientMessage;
    this.received.push(message);
    if (this.onSend?.(message, callback)) return;
    if (!this.holdStartAck || message.type !== "login.authorize") callback();
    if (message.type === "state.import") {
      const mode = this.onStateImport(message);
      if (mode === "reply" || mode === "error") {
        queueMicrotask(() =>
          this.#reply({
            error:
              mode === "error"
                ? { code: "internal", message: "Cookie persistence failed.", retryable: false }
                : null,
            operationId: message.operationId,
            type: "state.import.result",
          }),
        );
      } else if (mode === "drop-and-close") {
        queueMicrotask(() => this.close(1006, "lost after state.import"));
      }
    }
    if (message.type === "cdp.command") {
      queueMicrotask(() =>
        this.#reply({
          type: "cdp.result",
          requestId: message.requestId,
          result: { targetInfos: [{ targetId: "target-1", type: "page" }] },
        }),
      );
    }
  }

  async passwordCommand(
    command: PasswordSignInAuthorityCommand,
  ): Promise<PasswordSignInAuthorityResult> {
    this.received.push(command);
    if (!this.authorityConnected) return { type: "unavailable" };
    switch (command.type) {
      case "signin.probe":
        return { type: "signin.probe.result", passwords: this.passwords };
      case "login.authorize":
        if (!("loginRef" in command)) return { type: "unavailable" };
        reservedLoginRef = command.loginRef;
        reservedLoginExpiresAt = command.expiresAt;
        queueMicrotask(() => this.onStart(command));
        if (this.holdStartAck) await this.startAck.promise;
        return { type: "login.authorize.started" };
      case "login.approve":
        if (!this.approvalResult) return { type: "unavailable" };
        this.replySignIn(command.operationId, this.approvalResult);
        return { type: "login.approve.result", result: { ok: true } };
      case "login.commit":
        return { type: "login.committed", committed: true };
      case "login.get":
        return { type: "login.get.result", card: { stage: "gone" } };
      case "login.cancel":
        queueMicrotask(() => this.onCancel(command));
        return { type: "login.cancelled" };
      case "login.seal":
        return { type: "login.seal.result", status: "unavailable" };
      default:
        return { type: "unavailable" };
    }
  }
  disconnectAuthority(): void {
    this.authorityConnected = false;
    this.passwordEvents.emit("event", { type: "authority-lost" });
  }

  signInStarts(): Extract<
    PasswordSignInAuthorityCommand,
    { type: "login.authorize"; loginRef: string }
  >[] {
    return this.received.filter(
      (
        message,
      ): message is Extract<
        PasswordSignInAuthorityCommand,
        { type: "login.authorize"; loginRef: string }
      > => message.type === "login.authorize",
    );
  }

  signInCancels(): Extract<PasswordSignInAuthorityCommand, { type: "login.cancel" }>[] {
    return this.received.filter(
      (message): message is Extract<PasswordSignInAuthorityCommand, { type: "login.cancel" }> =>
        message.type === "login.cancel",
    );
  }

  needSignIn(operationId: string, need: "approval" | null): void {
    this.passwordEvents.emit("event", { type: "login.needs", operationId, need });
  }

  replySignIn(operationId: string, outcome: LoginAuthorizationOutcome): void {
    if (!this.authorityConnected) return;
    this.passwordEvents.emit("event", { operationId, outcome, type: "login.result" });
  }

  close(code = 1000, reason = ""): void {
    if (this.readyState === WebSocket.CLOSED) return;
    this.readyState = WebSocket.CLOSED;
    queueMicrotask(() => this.emit("close", code, Buffer.from(reason)));
  }

  terminate(): void {
    this.close(1006);
  }

  imports(): Extract<BrowserClientMessage, { type: "state.import" }>[] {
    return this.received.filter(
      (message): message is Extract<BrowserClientMessage, { type: "state.import" }> =>
        message.type === "state.import",
    );
  }

  #reply(message: BrowserRuntimeServerMessage): void {
    this.emit("message", Buffer.from(JSON.stringify(message)), false);
  }
}

/** The extension side of one connected Chrome profile. */
class FakeChrome {
  exports = 0;
  holdExports = false;
  onInspect: (reply: () => void) => void = (reply) => reply();
  status: BrowserSourceStatus = "available";
  /** Cookies Chrome returns for a site; by default one sign-in cookie on it. */
  cookiesFor: (site: string) => BrowserCookie[] = (site) => [
    {
      domain: browserSiteDomain(site),
      expires: -1,
      hostOnly: true,
      httpOnly: true,
      name: "session",
      path: "/",
      sameSite: "Lax",
      secure: true,
      value: `signed-in-${site}`,
    },
  ];
  readonly held: { operationId: string; site: string }[] = [];
  readonly closed: Promise<number>;
  readonly errors: unknown[] = [];
  readonly received: { type: string; code?: string }[] = [];

  readonly socket: WebSocket;

  constructor(socket: WebSocket, wire4 = true) {
    this.socket = socket;
    this.closed = new Promise((resolve) => socket.once("close", resolve));
    socket.on("message", (raw) => {
      const message = JSON.parse(raw.toString()) as {
        type: string;
        code?: string;
        nonce?: string;
        operationId?: string;
        site?: string;
      };
      this.received.push(message);
      if (wire4) checkV4Frame(message);
      if (message.type === "ping")
        socket.send(JSON.stringify({ type: "pong", nonce: message.nonce }));
      if (message.type === "source.error") this.errors.push(message);
      if (message.type === "source.inspect") {
        this.onInspect(() =>
          socket.send(
            JSON.stringify({
              operationId: message.operationId,
              status: this.status,
              type: "source.inspect.result",
            }),
          ),
        );
      }
      if (message.type === "source.export") {
        this.exports += 1;
        const operation = { operationId: message.operationId!, site: message.site! };
        if (this.holdExports) this.held.push(operation);
        else this.#export(operation);
      }
    });
  }

  releaseExports(): void {
    for (const operation of this.held.splice(0)) this.#export(operation);
  }

  async close(): Promise<void> {
    this.socket.close();
    await this.closed;
  }

  #export(operation: { operationId: string; site: string }): void {
    this.socket.send(
      JSON.stringify({
        operationId: operation.operationId,
        result:
          this.status === "available"
            ? {
                snapshot: { cookies: this.cookiesFor(operation.site), origins: [] },
                status: "exported",
              }
            : { status: this.status },
        type: "source.export.result",
      }),
    );
  }
}

async function waitFor(condition: () => boolean | Promise<boolean>, timeoutMs = 5_000) {
  await vi.waitFor(
    async () => {
      expect(await condition(), "Expected browser sign-in state never arrived").toBe(true);
    },
    { timeout: timeoutMs },
  );
}

integration.sequential("browser sign-ins over a Chrome connection", () => {
  const database = ofNoCompany(
    createDatabase({
      connectionString: databaseUrl ?? "postgres://unconfigured",
      applicationName: "opensteer-browser-source-host-test",
      maxConnections: 4,
    }),
  );
  const store = new OpensteerStore(database);
  const sourceStore = new BrowserSourceStore(database);
  let personal: Awaited<ReturnType<typeof seedPersonalFixture>>;
  let directory: string;
  function startServices(deploymentId: DeploymentId) {
    browser = new BrowserService({
      deploymentId,
      connectTimeoutMs: 2_000,
      onSessionsChanged: () => {},
      hostOrigin: new URL(sourceOrigin),
      repository: store,
      tabs: new TabStore(database),
      tabPlaces: { write: async () => false, notice: () => {} },
      signer: new BrowserAttachTicketSigner({ keyId: "host-test", privateKey: hostKey.privateKey }),
      targetResolver: {
        placements: () =>
          runtime.runnerId
            ? [
                {
                  available: true,
                  agents: true,
                  environmentIds: [],
                  kind: "runner" as const,
                  label: "Test Mac",
                  runnerId: runtime.runnerId,
                  runtimeId: "browser",
                },
              ]
            : [],
        resolve: (placement) => ({
          localProfileStorage: {
            storageInstanceId: "20000000-0000-4000-8000-000000000001",
            engine: runtime.engine,
          },
          connect: (ticket) => {
            const connection = new FakeRuntimeConnection(ticket);
            connection.hasPasswordAuthority = runtime.signIn;
            runtime.authorityConnection = connection;
            connection.passwordEvents.on(
              "event",
              (event: PasswordSignInAuthorityEvent | { type: "authority-lost" }) => {
                if (runtime.runnerId)
                  for (const listener of passwordListeners) listener(runtime.runnerId, event);
              },
            );
            runtime.connections.push(connection);
            return connection;
          },
          cdpBoundary: true,
          sharedControl: true,
          tabRestoreVersion: true,
          computer: { name: "Test Mac", runnerId: placement.runnerId },
          placementKey: `runner:${placement.runnerId}:browser`,
          runtimeId: "browser",
          // A Mac's browser with Passwords fills both logins and cards.
          signIn: runtime.signIn,
          cardFill: runtime.signIn,
          stateImport: runtime.supportsImport,
        }),
      },
    });
    passwordDeadlines = new RequestDeadlines({
      next: async () => passwords.nextDeadline(),
      settle: () => passwords.settleDeadlines(),
      onError: (error) => passwordSignInErrors.push(error),
      now: () => Date.now() + clockOffsetMs,
    });
    passwords = new PasswordSignInService({
      authority: passwordAuthority,
      resolveVault: resolvePasswordVault,
      onDeadlineChanged: () => passwordDeadlines.wake(),
      agentWaitMs: 40,
      declineAnswerMs: 400,
      now: () => Date.now() + clockOffsetMs,
      onError: (error) => passwordSignInErrors.push(error),
      describe: async () => description,
      requests: {
        hasActiveRunPasswordSignInAuthority:
          store.requests.hasActiveRunPasswordSignInAuthority.bind(store.requests),
        hasDurablePasswordSignInRequestAuthority:
          store.requests.hasDurablePasswordSignInRequestAuthority.bind(store.requests),
        get: (requestId) => store.requests.get(requestId),
        revision: (requestId) => store.requests.revision(requestId),
        listPendingPasswordSignIns: store.requests.listPendingPasswordSignIns.bind(store.requests),
        openPasswordSignIn: async (input) => {
          await beforeOpen?.();
          if (openFault) throw new Error("Synthetic Request opening failure");
          return store.requests.openPasswordSignIn(input);
        },
        settlePasswordSignInRequest: (input) => {
          if (settleFaults > 0) {
            settleFaults -= 1;
            return Promise.reject(new Error("The database connection was reset."));
          }
          return store.requests.settlePasswordSignInRequest(input);
        },
      },
    });
    service = new BrowserSourceService({
      deploymentId,
      browser,
      canonicalOrigin: sourceOrigin,
      currentRoute: async () => {
        if (routeFault) throw routeFault;
        return currentRoute;
      },
      store: sourceStore,
      requests: store.requests,
      onError: (error) => serviceErrors.push(error),
      sign: (bytes) => sign(null, bytes, hostKey.privateKey).toString("base64url"),
    });
    logins = new SavedLoginService({
      passwords,
      browser,
      appVault: async () => runtime.runnerId,
      requests: store.requests,
      canonicalOrigin: sourceOrigin,
      currentRoute: async () => {
        if (routeFault) throw routeFault;
        return currentRoute;
      },
      onError: (error) => serviceErrors.push(error),
      onLoginSaved: async (offer) => {
        if (wakeFault) throw wakeFault;
        savedLogins.push(offer);
      },
      stoppedByPerson: async (threadId) => stoppedThreads.has(threadId),
    });
  }
  const hostKey = generateKeyPairSync("ed25519");
  let currentRoute: PersonalHostAccessRouteEnvelope | null = null;
  let routeFault: Error | null = null;
  let ingressOrigin = sourceOrigin;
  const runtime = {
    engine: "electron" as import("@opensteer/protocol").BrowserEngine,
    connections: [] as FakeRuntimeConnection[],
    runnerId: null as RunnerId | null,
    signIn: false,
    authorityConnection: null as FakeRuntimeConnection | null,
    supportsImport: true,
  };
  async function settleDeferredPasswordResponse(requestId: RequestId) {
    const deadline = await vi.waitFor(
      async () => {
        if ((await passwordRequest(requestId)).request.status === "fulfilled") return null;
        const next = passwords.nextDeadline();
        if (settleFaults !== 0 || !next || next.getTime() - Date.now() > 10_000)
          throw new Error(
            `Password settlement retry was not ready (faults: ${settleFaults}, deadline: ${next})`,
          );
        return next;
      },
      { timeout: 5_000 },
    );
    if (!deadline) return;
    clockOffsetMs = Math.max(0, deadline.getTime() - Date.now());
    try {
      await passwordDeadlines.settle();
    } finally {
      clockOffsetMs = 0;
    }
  }

  let clockOffsetMs = 0;
  /** How many Request settlements the store fails before it works again. */
  let settleFaults = 0;
  let openFault = false;
  let beforeOpen: (() => Promise<void>) | null = null;
  let description = {
    deploymentId: "dep_test",
    deploymentName: "Test",
    threadTitle: "Test thread",
  };
  const passwordListeners = new Set<
    (runnerId: RunnerId, event: PasswordSignInAuthorityEvent | { type: "authority-lost" }) => void
  >();
  const passwordAuthority = {
    onPasswordSignIn(
      listener: (
        runnerId: RunnerId,
        event: PasswordSignInAuthorityEvent | { type: "authority-lost" },
      ) => void,
    ) {
      passwordListeners.add(listener);
      return () => {
        passwordListeners.delete(listener);
      };
    },
    // This release's Runner reads everything a connected agent's session adds.
    agentSessionGuardsSupported: () => true,
    refuseOutdatedForAgentSession: async () => "",
    passwordSignInSupported(runnerId: RunnerId) {
      return (
        runnerId === runtime.runnerId &&
        runtime.authorityConnection?.hasPasswordAuthority === true &&
        runtime.authorityConnection.authorityConnected
      );
    },
    async sendPasswordSignIn(
      runnerId: RunnerId,
      command: PasswordSignInAuthorityCommand,
    ): Promise<PasswordSignInAuthorityResult> {
      return runnerId === runtime.runnerId && runtime.authorityConnection
        ? runtime.authorityConnection.passwordCommand(command)
        : { type: "unavailable" };
    },
  };
  const resolvePasswordVault = async (_ownerId: UserId, runnerId: RunnerId) =>
    runtime.runnerId === runnerId && passwordAuthority.passwordSignInSupported(runnerId)
      ? { runnerId, name: "Test Mac" }
      : null;
  let browser: BrowserService;

  const serviceErrors: unknown[] = [];
  const savedLogins: PasswordsOffer[] = [];
  const stoppedThreads = new Set<string>();
  let wakeFault: Error | null = null;
  const passwordSignInErrors: unknown[] = [];

  let passwords: PasswordSignInService;
  let passwordDeadlines: RequestDeadlines;

  let service: BrowserSourceService;
  let logins: SavedLoginService;
  const server = new WebSocketServer({ port: 0 });
  server.on("connection", (socket, request) =>
    service.acceptSocket(
      socket,
      ingressOrigin,
      "127.0.0.1",
      new URL(request.url ?? "/", "ws://source-host.test").searchParams,
    ),
  );

  beforeAll(async () => {
    await migrateToLatest(database);
    directory = await realpath(await mkdtemp(join(tmpdir(), "personal-browser-source-")));
  });
  beforeEach(async () => {
    currentRoute = null;
    routeFault = null;
    ingressOrigin = sourceOrigin;
    runtime.supportsImport = true;
    runtime.engine = "electron";
    openFault = false;
    beforeOpen = null;
    description = {
      deploymentId: "dep_test",
      deploymentName: "Test",
      threadTitle: "Test thread",
    };
    settleFaults = 0;
    passwordSignInErrors.length = 0;
    serviceErrors.length = 0;
    savedLogins.length = 0;
    stoppedThreads.clear();
    wakeFault = null;
    v4Violations.length = 0;
    await sql`truncate table credential_vault_canaries, deployments, users, runners restart identity cascade`.execute(
      database,
    );
    personal = await seedPersonalFixture(database, directory);
    await database
      .updateTable("runners")
      .set({
        allowedModules: sql`'["agents","browser"]'::jsonb`,
        moduleDescriptors: { browser: { runtimeId: "browser", wireVersion: 2 } },
      })
      .where("id", "=", personal.runnerId)
      .executeTakeFirstOrThrow();
    description.deploymentId = personal.deploymentId;
    startServices(personal.deploymentId);
  });
  afterEach(async () => {
    service?.close();
    logins?.close();
    await passwordDeadlines?.close();
    await passwords?.close();
    await browser?.close();
    // A socket's close handler writes lastSeenAt. Let that write finish before the
    // next test takes exclusive table locks with TRUNCATE.
    await vi.waitFor(() => {
      expect(server.clients.size).toBe(0);
      expect(databaseShutdownDetails(database)).toBe("");
    });
    expect(v4Violations, "The Host sent a wire-4 extension a frame it refuses").toEqual([]);
  });
  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await database.destroy();
    await rm(directory, { recursive: true, force: true });
  });

  /** The Personal Home is on this Mac; a pairing asked for over its loopback origin is the main computer's. */
  const thisMac = { sessionId: null, onThisMac: true } as const;
  async function pairChrome(
    ownerId: UserId,
    name: string,
    replaces: { readonly sourceId: string; readonly token: string } | null = null,
  ) {
    const pairing = await service.createPairing({ caller: thisMac, ownerId, route: null });
    return service.pair(
      {
        ...sourceDestination,
        code: pairing.code,
        name,
        replaces,
        version: browserSourceProtocolVersion,
      },
      sourceOrigin,
      "127.0.0.1",
    );
  }

  function socketUrl(query = ""): string {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected socket server port");
    return `ws://127.0.0.1:${address.port}/${query ? `?${query}` : ""}`;
  }

  /** A wire-4 extension states no `wire`; a newer one states its own. */
  async function connectChrome(
    paired: { sourceId: string; token: string },
    status: BrowserSourceStatus = "available",
    wire: number | null = null,
  ): Promise<FakeChrome> {
    const socket = new WebSocket(socketUrl(wire === null ? "" : `wire=${wire}`));
    await new Promise<void>((resolve, reject) => {
      socket.once("open", resolve);
      socket.once("error", reject);
    });
    const ready = new Promise<void>((resolve) => {
      socket.on("message", (raw) => {
        const message = JSON.parse(raw.toString()) as { type: string };
        if (message.type === "source.proof") {
          socket.send(
            JSON.stringify({
              sourceId: paired.sourceId,
              token: paired.token,
              type: "source.hello",
              version: wire ?? browserSourceProtocolVersion,
            }),
          );
        }
        if (message.type === "source.ready") resolve();
      });
    });
    const chrome = new FakeChrome(socket, wire === null);
    chrome.status = status;
    socket.send(
      JSON.stringify({
        ...sourceDestination,
        nonce: randomUUID(),
        sourceId: paired.sourceId,
        type: "source.challenge",
      }),
    );
    await withTimeout(ready, 5_000, {
      timeoutError: () => new Error("Chrome never became ready"),
    });
    return chrome;
  }

  /**
   * One connection attempt as an extension makes it: challenge, then hello once
   * proven. Settles at ready or close with every frame the Host sent.
   */
  async function handshake(
    paired: { sourceId: string; token: string },
    options: {
      readonly query?: string;
      readonly check?: boolean;
      readonly canConnectAgain?: boolean;
      readonly extensionVersion?: string;
      readonly destination?: { readonly origin: string; readonly routeGeneration: number | null };
      readonly version?: number;
    } = {},
  ) {
    const socket = new WebSocket(socketUrl(options.query));
    const frames: { type: string; code?: string; wire?: number; supportedVersion?: number }[] = [];
    const closed = new Promise<{ code: number; reason: string }>((resolve) =>
      socket.once("close", (code, reason) => resolve({ code, reason: reason.toString() })),
    );
    const outcome = new Promise<"ready" | "closed">((resolve) => {
      void closed.then(() => resolve("closed"));
      socket.on("message", (raw) => {
        const message = JSON.parse(raw.toString()) as (typeof frames)[number];
        frames.push(message);
        if (!options.query) checkV4Frame(message);
        if (message.type === "source.proof") {
          socket.send(
            JSON.stringify({
              sourceId: paired.sourceId,
              token: paired.token,
              ...(options.check
                ? { type: "source.check" }
                : {
                    type: "source.hello",
                    version: options.version ?? browserSourceProtocolVersion,
                    ...(options.canConnectAgain ? { canConnectAgain: true } : {}),
                    extensionVersion: options.extensionVersion,
                  }),
            }),
          );
        }
        if (message.type === "source.ready") resolve("ready");
      });
    });
    await new Promise<void>((resolve, reject) => {
      socket.once("open", resolve);
      socket.once("error", reject);
    });
    socket.send(
      JSON.stringify({
        ...(options.destination ?? sourceDestination),
        nonce: randomUUID(),
        sourceId: paired.sourceId,
        type: "source.challenge",
      }),
    );
    return {
      socket,
      frames,
      closed,
      outcome: await withTimeout(outcome, 5_000, {
        timeoutError: () => new Error("The Host never answered the handshake"),
      }),
    };
  }

  async function runningRun(
    ownerId: UserId,
    deploymentId: DeploymentId,
    existingRunnerId?: RunnerId,
  ) {
    if (
      ownerId !== personal.userId ||
      deploymentId !== personal.deploymentId ||
      (existingRunnerId && existingRunnerId !== personal.runnerId)
    )
      throw new Error("Browser Run must use its personal owner's hosting computer");
    const admission = createPersonalRunFixturePort(store),
      suffix = randomUUID();
    const existing = await database
      .selectFrom("threads")
      .select(["environmentId", "harnessInstanceId"])
      .executeTakeFirst();
    const task = existing
      ? await store
          .createThread({
            createdBy: ownerId,
            environmentId: existing.environmentId,
            harnessInstanceId: existing.harnessInstanceId,
            modelSelection: testModelSelection,
            title: suffix,
            idempotencyKey: suffix,
          })
          .then(({ thread }) => ({ threadId: thread.id }))
      : await admission.createTask({ ownerId, suffix });
    const started = await admission.startTask(task.threadId, "Start");
    return {
      runId: started.runId,
      runnerId: personal.runnerId,
      threadId: task.threadId,
      complete: () =>
        store.commitRunnerEvent({
          environmentId: personal.environmentId,
          runnerId: personal.runnerId,
          runnerBootId: started.runnerBootId,
          event: {
            type: "run.completed",
            emittedAt: new Date().toISOString(),
            bindingGeneration: started.bindingGeneration,
            environmentId: personal.environmentId,
            ordinal: 1,
            runId: started.runId,
            threadId: task.threadId,
            data: { status: "completed" },
          },
        }),
    };
  }

  async function pendingSignIns(ownerId: UserId) {
    return database
      .selectFrom("requests")
      .select(["id", "payload"])
      .where("requestedBy", "=", ownerId)
      .where("kind", "=", "browser.sign-in")
      .where("status", "=", "pending")
      .orderBy("createdAt", "asc")
      .execute();
  }

  function remoteRoute(origin: string, generation: number) {
    return {
      document: { route: { origin, generation } },
    } as unknown as PersonalHostAccessRouteEnvelope;
  }

  /** An owner, a project deployment, a running agent in it, and a live fresh session. */
  async function scene() {
    const ownerId = personal.userId;
    const run = await runningRun(ownerId, personal.deploymentId);
    runtime.runnerId = run.runnerId;
    const opened = await browser.start({
      fresh: true,
      ownerId,
      placement: { kind: "runner", runnerId: run.runnerId },
    });
    const connection = runtime.connections.at(-1);
    if (!connection) throw new Error("Expected a runtime connection");
    const tabId = BrowserSurfaceIdSchema.parse(`tab-${opened.session.id.slice(4)}`);
    await new TabStore(database).recordPage({
      id: tabId,
      kind: "page",
      ownerId,
      computerId: DeviceIdSchema.parse(run.runnerId),
      title: "Test",
      url: "about:blank",
      openedBy: "person",
      pageBinding: {
        lineageId: opened.session.id,
        sessionId: opened.session.id,
        surfaceId: tabId,
      },
    });
    return {
      agent: {
        loginFill: true,
        ownerId,
        reason: "Open the dashboard",
        runId: run.runId,
        tabId,
        threadId: run.threadId,
        deploymentId: personal.deploymentId,
      },
      connection,
      complete: run.complete,
      ownerId,
      sessionId: opened.session.id,
      deploymentId: personal.deploymentId,
    };
  }

  /** A scene whose session runs on a Mac with Opensteer Passwords on. */
  async function disconnectRuntime(ready: Awaited<ReturnType<typeof scene>>): Promise<void> {
    ready.connection.disconnectAuthority();
    ready.connection.close(1011, "Fixture runtime disconnected");
    await waitFor(
      async () =>
        (await store.getBrowserSessionForOwner(ready.sessionId, ready.ownerId))?.state === "failed",
    );
  }

  async function passwordScene() {
    runtime.signIn = true;
    try {
      return await scene();
    } finally {
      runtime.signIn = false;
    }
  }

  async function passwordRequest(requestId: string) {
    const request = await store.requests.get(requestId as Parameters<typeof store.requests.get>[0]);
    if (!request || request.payload.kind !== "browser.password-sign-in") {
      throw new Error("Expected a password sign-in Request");
    }
    return { payload: request.payload, request };
  }

  async function passwordSession(ownerId: UserId) {
    const sessionId = createId("authSession");
    const now = new Date();
    await database
      .insertInto("authSessions")
      .values({
        id: sessionId,
        userId: ownerId,
        token: randomUUID(),
        expiresAt: new Date(Date.now() + 3_600_000),
        absoluteExpiresAt: new Date(Date.now() + 3_600_000),
        ipAddress: null,
        userAgent: null,
        deviceLabel: "Test browser",
        createdAt: now,
        updatedAt: now,
        lastSeenAt: now,
      })
      .execute();
    return sessionId;
  }

  async function declinePasswordRequest(input: { ownerId: UserId; requestId: RequestId }) {
    const result = await passwords.respond({
      ...input,
      expectedRevision: (await store.requests.revision(input.requestId))!,
      sessionId: await passwordSession(input.ownerId),
      revalidate: async () => {},
      decision: { kind: "decline" },
    });
    return result.status;
  }

  async function approvePasswordRequest(
    requestId: string,
    connection: FakeRuntimeConnection,
    outcome: LoginAuthorizationOutcome,
  ) {
    const { request } = await passwordRequest(requestId);
    const sessionId = await passwordSession(request.requestedBy);
    connection.approvalResult = outcome;
    return passwords.respond({
      ownerId: request.requestedBy,
      requestId: request.id,
      expectedRevision: (await store.requests.revision(request.id))!,
      sessionId,
      revalidate: async () => {},
      decision: {
        kind: "approve",
        loginId: "00000000-0000-4000-8000-000000000001",
        revision: 1,
        remember: true,
        permissionVersion: 6,
      },
    });
  }

  async function continuationCount(requestId: string): Promise<number> {
    const rows = await database
      .selectFrom("requestContinuations")
      .select("requestId")
      .where("requestId", "=", requestId as Parameters<typeof store.requests.get>[0])
      .execute();
    return rows.length;
  }

  async function startedPasswordSignIn(site = "https://example.test") {
    const ready = await passwordScene();
    const result = await logins.useSavedLogin({ ...ready.agent, callId: randomUUID(), site });
    if (result.status !== "pending") throw new Error(`Expected pending, got ${result.status}`);
    await waitFor(() => ready.connection.signInStarts().length === 1);
    const start = ready.connection.signInStarts()[0]!;
    return { ...ready, requestId: result.requestId, site, start };
  }

  async function passwordRequestCount(runId: Parameters<typeof logins.useSavedLogin>[0]["runId"]) {
    return (
      await database
        .selectFrom("requests")
        .select("id")
        .where("kind", "=", "browser.password-sign-in")
        .where("originatingRunId", "=", runId)
        .execute()
    ).length;
  }

  it("returns and replays autonomous joins without a Request or continuation", async () => {
    const ready = await passwordScene();
    ready.connection.onStart = (message) =>
      ready.connection.replySignIn(message.operationId, authorized());
    const calls = Array.from({ length: 6 }, () => randomUUID());
    const results = await Promise.all(
      calls.map((callId) =>
        logins.useSavedLogin({
          ...ready.agent,
          callId,
          site: "https://autonomous.test",
        }),
      ),
    );
    expect(results).toEqual(
      calls.map(() => ({
        site: "https://autonomous.test",
        status: "ready",
        account: "t•••@example.test",
        loginRef: authorized().loginRef,
      })),
    );
    expect(ready.connection.signInStarts()).toHaveLength(1);
    expect(await passwordRequestCount(ready.agent.runId)).toBe(0);
    for (const callId of calls)
      expect(
        await logins.useSavedLogin({ ...ready.agent, callId, site: "https://autonomous.test" }),
      ).toEqual(results[0]);
    await expect(
      logins.useSavedLogin({ ...ready.agent, callId: calls[0]!, site: "https://different.test" }),
    ).rejects.toMatchObject({ code: "conflict" });
    expect(ready.connection.signInStarts()[0]).toMatchObject({ deploymentId: ready.deploymentId });
    expect(ready.connection.received.find((m) => m.type === "signin.probe")).toEqual({
      type: "signin.probe",
      site: "https://autonomous.test",
    });
  });

  it.each([true, false])(
    "refuses saved logins and cards in a browser on no Mac with Passwords, without asking or suggesting an update (stateImport=%s)",
    async (stateImport) => {
      runtime.supportsImport = stateImport;
      const ready = await scene();
      const input = { ...ready.agent, callId: randomUUID(), site: "https://remote-checkout.test" };
      expect(await logins.useSavedLogin(input)).toEqual({
        status: "unavailable",
        site: input.site,
        reason: "no-passwords-in-this-browser",
      });
      expect(await logins.useCard({ ...input, callId: randomUUID() })).toEqual({
        status: "unavailable",
        site: input.site,
        reason: "no-passwords-in-this-browser",
      });
      expect(ready.connection.signInStarts()).toEqual([]);
      expect(await pendingSignIns(ready.ownerId)).toEqual([]);
    },
  );

  it.each(["wkwebview", "android-webview"] as const)(
    "refuses Chrome import as unsupported on %s, not as an update",
    async (engine) => {
      runtime.engine = engine;
      runtime.supportsImport = false;
      const ready = await scene();
      const site = "https://phone-signin.test";
      expect(
        await service.sessionSignIn({
          idempotencyKey: randomUUID(),
          ownerId: ready.ownerId,
          sessionId: ready.sessionId,
          sourceId: null,
          url: site,
        }),
      ).toEqual({ status: "problem", site, sourceName: null, problem: "unsupported-operation" });
      expect(
        await service.agentCopyChromeCookies({ ...ready.agent, callId: randomUUID(), site }),
      ).toEqual({
        status: "unavailable",
        site,
        reason: "unsupported-operation",
      });
      expect(ready.connection.imports()).toEqual([]);
      expect(await pendingSignIns(ready.ownerId)).toEqual([]);
    },
  );

  it.each(["login", "card"] as const)(
    "refuses a tab rebound during the %s probe before requesting credentials",
    async (credential) => {
      const ready = await passwordScene();
      const rebound = async () => {
        const sessionId = createBrowserSessionId();
        await store.createBrowserSession({
          id: sessionId,
          tabGroupId: ready.sessionId,
          runnerId: runtime.runnerId!,
          origin: "agent",
          ownerId: ready.ownerId,
          placementKey: "rebound",
          profileId: null,
          runtimeId: "browser",
        });
        const tabs = new TabStore(database);
        const row = (await tabs.get(ready.ownerId, ready.agent.tabId))!;
        expect(
          await tabs.bindPage(ready.ownerId, row.id, row.generation, row.pageBinding, {
            ...row.pageBinding!,
            sessionId,
          }),
        ).toMatchObject({ pageBinding: { sessionId } });
      };
      const input = { ...ready.agent, callId: randomUUID(), site: "https://rebound.test" };
      if (credential === "login") {
        vi.spyOn(passwords, "probe").mockImplementationOnce(async () => {
          await rebound();
          return "has-login";
        });
        await expect(logins.useSavedLogin(input)).rejects.toMatchObject({ code: "conflict" });
      } else {
        vi.spyOn(passwords, "probeCard").mockImplementationOnce(async () => {
          await rebound();
          return "has-card";
        });
        await expect(logins.useCard(input)).rejects.toMatchObject({ code: "conflict" });
      }
      expect(ready.connection.signInStarts()).toEqual([]);
      expect(await passwordRequestCount(ready.agent.runId)).toBe(0);
    },
  );

  it("allows unattended sign-in", async () => {
    const ready = await passwordScene();
    ready.connection.onStart = (message) =>
      ready.connection.replySignIn(message.operationId, {
        ...authorized(),
      });
    expect(
      await logins.useSavedLogin({
        ...ready.agent,
        callId: randomUUID(),
        site: "https://delegated-grant.test",
      }),
    ).toEqual({
      site: "https://delegated-grant.test",
      status: "ready",
      account: "t•••@example.test",
      loginRef: authorized().loginRef,
    });
    expect(await passwordRequestCount(ready.agent.runId)).toBe(0);
  });

  it.each([
    {
      outcome: { kind: "unavailable", reason: "passwords-off" },
      status: "unavailable",
      reason: "passwords-off",
    },
    {
      outcome: { kind: "unavailable", reason: "not-set-up" },
      status: "unavailable",
      reason: "passwords-not-set-up",
    },
    {
      outcome: { kind: "unavailable", reason: "not-responding" },
      status: "unavailable",
      reason: "passwords-not-responding",
    },
    { outcome: { kind: "expired" }, status: "unavailable", reason: "expired" },
    { outcome: { kind: "cancelled", reason: "expired" }, status: "unavailable", reason: "expired" },
    {
      outcome: { kind: "cancelled", reason: "authority-lost" },
      status: "unavailable",
      reason: "interrupted",
    },
    {
      outcome: { kind: "cancelled", reason: "withdrawn" },
      status: "unavailable",
      reason: "interrupted",
    },
  ] as const)("returns direct $reason without asking", async ({ outcome, status, reason }) => {
    const ready = await passwordScene();
    const site = "https://direct-failure.test";
    ready.connection.onStart = (message) =>
      ready.connection.replySignIn(message.operationId, outcome);
    expect(await logins.useSavedLogin({ ...ready.agent, callId: randomUUID(), site })).toEqual({
      status,
      reason,
      site,
    });
    expect(await passwordRequestCount(ready.agent.runId)).toBe(0);
    expect(await logins.useSavedLogin({ ...ready.agent, callId: randomUUID(), site })).toEqual({
      status,
      reason,
      site,
    });
    expect(ready.connection.signInStarts()).toHaveLength(2);
  });

  it("preserves another Run's open Request", async () => {
    const ready = await startedPasswordSignIn("https://cross-run.test");
    const other = await runningRun(ready.ownerId, ready.deploymentId, runtime.runnerId!);
    expect(
      await logins.useSavedLogin({
        ...ready.agent,
        ...other,
        callId: randomUUID(),
        site: ready.site,
      }),
    ).toEqual({
      status: "unavailable",
      site: ready.site,
      reason: "busy",
    });
    expect(ready.connection.signInCancels()).toHaveLength(0);
    expect((await passwordRequest(ready.requestId)).request.status).toBe("pending");
    await approvePasswordRequest(ready.requestId, ready.connection, authorized());
    await waitFor(async () => (await continuationCount(ready.requestId)) === 1);
    expect(await passwordRequestCount(other.runId)).toBe(0);
  });

  it.each(["authorized", "approval"] as const)(
    "lets another Run join unattended work until $0",
    async (outcome) => {
      const ready = await passwordScene();
      const other = await runningRun(ready.ownerId, ready.deploymentId, runtime.runnerId!);
      const site = "https://joining-runtime.test";
      const started = Promise.withResolvers<string>();
      ready.connection.onStart = (message) => started.resolve(message.operationId);
      // Freeze the unattended budget while the second Run reaches the operation.
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      try {
        const starter = logins.useSavedLogin({ ...ready.agent, callId: randomUUID(), site });
        const operationId = await started.promise;
        const observedJoin = Promise.withResolvers<{
          operation: ReturnType<typeof passwords.join>;
        }>();
        const join = passwords.join.bind(passwords);
        vi.spyOn(passwords, "join").mockImplementation((input) => {
          const result = join(input);
          if (input.runId === other.runId) {
            observedJoin.resolve({ operation: result });
          }
          return result;
        });
        const joined = logins.useSavedLogin({
          ...ready.agent,
          ...other,
          callId: randomUUID(),
          site,
        });
        const { operation } = await observedJoin.promise;
        expect(operation).not.toBeNull();
        if (outcome === "approval") ready.connection.needSignIn(operationId, "approval");
        else
          ready.connection.replySignIn(operationId, {
            ...authorized(),
          });
        expect(await joined).toEqual(
          outcome === "approval"
            ? { status: "unavailable", reason: "busy", site }
            : {
                status: "ready",
                site,
                account: "t•••@example.test",
                loginRef: authorized().loginRef,
              },
        );
        expect((await starter).status).toBe(outcome === "approval" ? "pending" : "ready");
        expect(ready.connection.signInStarts()).toHaveLength(1);
        expect(ready.connection.signInCancels()).toHaveLength(0);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("reports a closed session when it ends at Chrome Request insertion", async () => {
    const ready = await passwordScene();
    const site = "https://insert-ended-session.test";
    ready.connection.passwords = "off";
    const create = store.requests.create.bind(store.requests);
    vi.spyOn(store.requests, "create").mockImplementationOnce(async (input) => {
      expect(input.kind).toBe("browser.sign-in");
      await disconnectRuntime(ready);
      return create(input);
    });
    await expect(
      service.agentCopyChromeCookies({ ...ready.agent, callId: randomUUID(), site }),
    ).resolves.toEqual({ status: "unavailable", reason: "session-closed", site });
    expect(
      await database
        .selectFrom("requests")
        .select("id")
        .where("originatingRunId", "=", ready.agent.runId)
        .execute(),
    ).toEqual([]);
  });

  it("reports a closed session when its broker ended before persistence", async () => {
    const ready = await passwordScene();
    const transitionStarted = Promise.withResolvers<void>();
    const releaseTransition = Promise.withResolvers<void>();
    const transition = store.transitionBrowserSession.bind(store);
    vi.spyOn(store, "transitionBrowserSession").mockImplementationOnce(async (input) => {
      expect(input.state).toBe("failed");
      transitionStarted.resolve();
      await releaseTransition.promise;
      return transition(input);
    });
    const stopping = disconnectRuntime(ready);
    try {
      await transitionStarted.promise;
      expect((await store.getBrowserSessionForOwner(ready.sessionId, ready.ownerId))?.state).toBe(
        "ready",
      );
      expect(
        (await browser.signInTarget({ ownerId: ready.ownerId, sessionId: ready.sessionId }))?.live,
      ).toBe(false);
    } finally {
      releaseTransition.resolve();
      await stopping;
    }
  });

  it.each(["conflict", "internal"] as const)(
    "preserves a %s Request insertion failure other than a closed session",
    async (code) => {
      const ready = await scene();
      const error = new OpensteerError({ code, message: "Another Request insertion failure" });
      vi.spyOn(store.requests, "create").mockImplementationOnce(async () => {
        // The session ending meanwhile does not make another refusal a closed session.
        await disconnectRuntime(ready);
        throw error;
      });
      try {
        await expect(
          service.agentCopyChromeCookies({
            ...ready.agent,
            callId: randomUUID(),
            site: "https://insert-failure.test",
          }),
        ).rejects.toBe(error);
      } finally {
        await disconnectRuntime(ready);
      }
    },
  );

  it("retains settlement retries when the vault disconnects while a Request opens", async () => {
    const ready = await passwordScene();
    beforeOpen = async () => {
      beforeOpen = null;
      ready.connection.disconnectAuthority();
      ready.connection.close(1011, "session closed during insert");
      await waitFor(
        async () =>
          !(await browser.signInTarget({ ownerId: ready.ownerId, sessionId: ready.sessionId }))
            ?.live,
      );
      settleFaults = 1;
    };
    const answer = await logins.useSavedLogin({
      ...ready.agent,
      callId: randomUUID(),
      site: "https://close-open.test",
    });
    if (!("requestId" in answer)) throw new Error("Expected created Request");
    await settleDeferredPasswordResponse(answer.requestId);
    await waitFor(
      async () => (await passwordRequest(answer.requestId)).request.status === "fulfilled",
    );
    expect((await passwordRequest(answer.requestId)).request.response).toEqual({
      kind: "external",
      value: { outcome: "interrupted" },
    });
    expect(await continuationCount(answer.requestId)).toBe(1);
    expect(passwordSignInErrors).toHaveLength(1);
  });

  it("allows a fresh call after decline while replaying the declined call", async () => {
    const ready = await passwordScene();
    const site = "https://decline-retry.test";
    const input = { ...ready.agent, callId: randomUUID(), site };
    const first = await logins.useSavedLogin(input);
    if (first.status !== "pending") throw new Error("Expected pending");
    await declinePasswordRequest({ ownerId: ready.ownerId, requestId: first.requestId });
    expect(await logins.useSavedLogin(input)).toEqual({
      status: "declined",
      site,
      requestId: first.requestId,
    });
    ready.connection.onStart = (message) =>
      ready.connection.replySignIn(message.operationId, {
        ...authorized(),
      });
    expect(await logins.useSavedLogin({ ...input, callId: randomUUID() })).toEqual({
      status: "ready",
      account: "t•••@example.test",
      loginRef: authorized().loginRef,
      site,
    });
    expect(ready.connection.signInStarts()).toHaveLength(2);
  });

  it("cleans and clips requester display names before runtime validation", async () => {
    const ready = await passwordScene();
    description = {
      ...description,
      deploymentName: "D".repeat(118) + "\u0000🫡",
      threadTitle: "Thread\n\u200b".repeat(40),
    };
    expect(
      (
        await logins.useSavedLogin({
          ...ready.agent,
          callId: randomUUID(),
          site: "https://requester.test",
        })
      ).status,
    ).toBe("pending");
    const requester = ready.connection.signInStarts()[0]!.requester;
    expect(requester.deploymentName.length).toBeLessThanOrEqual(120);
    expect(requester.threadTitle.length).toBeLessThanOrEqual(200);

    expect(JSON.stringify(requester)).not.toMatch(/\\[nt]|\\u0000|[\u202e\u200b]/u);
    for (const name of [requester.deploymentName, requester.threadTitle]) {
      expect(name).not.toMatch(/[\p{Cc}\p{Cf}\p{Cs}]/u);
    }
    expect(ready.connection.readyState).toBe(WebSocket.OPEN);
  });

  it("clears waitingFor after approval while the same Request signs in", async () => {
    const ready = await startedPasswordSignIn("https://approved-stage.test");
    ready.connection.needSignIn(ready.start.operationId, null);
    const answer = await logins.useSavedLogin({
      ...ready.agent,
      site: ready.site,
      callId: randomUUID(),
    });
    expect(answer).toMatchObject({ status: "pending", requestId: ready.requestId });
    expect(answer).not.toHaveProperty("waitingFor");
    expect(ready.connection.readyState).toBe(WebSocket.OPEN);
    expect(ready.connection.signInCancels()).toHaveLength(0);
  });

  it("does not close a session over local requester validation", async () => {
    const ready = await passwordScene();
    const target = await browser.signInTarget({
      ownerId: ready.ownerId,
      sessionId: ready.sessionId,
    });
    if (!target) throw new Error("Expected target");
    await expect(
      passwords.request({
        ...ready.agent,
        vaultRunnerId: target.computer!.runnerId,
        callId: randomUUID(),
        site: "https://invalid-requester.test",
        reason: "",
        admitStart: () => true,
      }),
    ).rejects.toThrow();
    expect(ready.connection.signInStarts()).toHaveLength(0);
    expect(ready.connection.readyState).toBe(WebSocket.OPEN);
  });

  it.each([
    { passwords: "no-login", reason: "no-saved-login" },
    { passwords: "not-set-up", reason: "passwords-not-set-up" },
    { passwords: "off", reason: "passwords-off" },
    { passwords: "unavailable", reason: "passwords-not-responding" },
  ] as const)(
    "says Passwords is $reason without opening a Request, even with Chrome signed in",
    async ({ passwords: availability, reason }) => {
      const ready = await passwordScene();
      ready.connection.passwords = availability;
      const paired = await pairChrome(ready.ownerId, "Chrome");
      const chrome = await connectChrome(paired);
      const site = "https://manual.test";
      try {
        expect(await logins.useSavedLogin({ ...ready.agent, callId: randomUUID(), site })).toEqual({
          status: "unavailable",
          reason,
          site,
        });
        expect(ready.connection.signInStarts()).toHaveLength(0);
        expect(await pendingSignIns(ready.ownerId)).toEqual([]);
      } finally {
        await chrome.close();
      }
    },
  );

  it("says at once that a computer without Passwords is unsupported, and never asks it", async () => {
    const ready = await passwordScene();
    ready.connection.hasPasswordAuthority = false;
    const site = "https://manual.test";
    expect(await logins.useSavedLogin({ ...ready.agent, callId: randomUUID(), site })).toEqual({
      status: "unavailable",
      reason: "unsupported",
      site,
    });
    expect(ready.connection.received.filter(({ type }) => type === "signin.probe")).toEqual([]);
    expect(await pendingSignIns(ready.ownerId)).toEqual([]);
  });

  it("uses a saved login on a site whose Chrome cookies the agent already copied", async () => {
    // A bank refused the cookies Chrome sign-in copied; the remembered Chrome
    // site must not keep the agent from its saved login.
    const ready = await passwordScene();
    const paired = await pairChrome(ready.ownerId, "Chrome");
    const chrome = await connectChrome(paired);
    const site = "https://bank.test";
    try {
      await sourceStore.upsertGrant({
        ownerId: ready.ownerId,
        deploymentId: ready.deploymentId,
        preferredSourceId: paired.sourceId,
        site,
      });
      expect(
        await service.agentCopyChromeCookies({ ...ready.agent, callId: randomUUID(), site }),
      ).toMatchObject({ status: "copied", site });
      const result = await logins.useSavedLogin({ ...ready.agent, callId: randomUUID(), site });
      expect(result).toMatchObject({ status: "pending", site });
      if (result.status !== "pending") throw new Error("Expected pending");
      expect((await store.requests.get(result.requestId))?.kind).toBe("browser.password-sign-in");
      expect(ready.connection.signInStarts()).toHaveLength(1);
      expect(ready.connection.imports()).toHaveLength(1);
    } finally {
      await chrome.close();
    }
  });

  it("copies Chrome cookies without asking Passwords, even when it has the login", async () => {
    const ready = await passwordScene();
    const paired = await pairChrome(ready.ownerId, "Chrome");
    const chrome = await connectChrome(paired);
    const site = "https://chrome-only.test";
    try {
      const result = await service.agentCopyChromeCookies({
        ...ready.agent,
        callId: randomUUID(),
        site,
      });
      expect(result).toMatchObject({ status: "pending", site, replayed: false });
      if (result.status !== "pending") throw new Error("Expected pending");
      expect((await store.requests.get(result.requestId))?.kind).toBe("browser.sign-in");
      expect(ready.connection.received.filter((m) => m.type === "signin.probe")).toEqual([]);
      expect(ready.connection.signInStarts()).toHaveLength(0);
    } finally {
      await chrome.close();
    }
  });

  describe("when Passwords gains the login a sign-in lacked", () => {
    const site = "https://offer.test";
    // Earlier tests' offers outlive them in the shared service, so each case reads its own Thread.
    const wakes = (ready: { readonly agent: { readonly threadId: string } }) =>
      savedLogins.filter((offer) => offer.threadId === ready.agent.threadId);

    async function offered() {
      const ready = await passwordScene();
      ready.connection.passwords = "not-set-up";
      const result = await logins.useSavedLogin({ ...ready.agent, callId: randomUUID(), site });
      expect(result).toEqual({ status: "unavailable", reason: "passwords-not-set-up", site });
      return ready;
    }

    it("wakes the agent once, and not before the login exists", async () => {
      const ready = await offered();
      await logins.sweepOffers();
      ready.connection.passwords = "no-login";
      await logins.sweepOffers();
      expect(wakes(ready)).toEqual([]);

      ready.connection.passwords = "has-login";
      await logins.sweepOffers();
      await logins.sweepOffers();
      expect(wakes(ready)).toEqual([
        expect.objectContaining({
          runId: ready.agent.runId,
          tabId: ready.agent.tabId,
          site,
          threadId: ready.agent.threadId,
        }),
      ]);
    });

    it("leaves work the person stopped stopped", async () => {
      const ready = await offered();
      stoppedThreads.add(ready.agent.threadId);
      ready.connection.passwords = "has-login";
      await logins.sweepOffers();
      expect(wakes(ready)).toEqual([]);
    });

    it("retries a wake the Thread can't take yet", async () => {
      const ready = await offered();
      ready.connection.passwords = "has-login";
      wakeFault = new Error("The database connection was reset.");
      await logins.sweepOffers();
      expect(wakes(ready)).toEqual([]);

      wakeFault = null;
      await logins.sweepOffers();
      expect(wakes(ready)).toHaveLength(1);
    });

    it("drops a wake the Thread can never take", async () => {
      const ready = await offered();
      ready.connection.passwords = "has-login";
      wakeFault = new OpensteerError({ code: "conflict", message: "This task is Done." });
      await logins.sweepOffers();
      wakeFault = null;
      await logins.sweepOffers();
      expect(wakes(ready)).toEqual([]);
      expect(serviceErrors).toEqual([]);
    });

    it("holds the wake until the Run's other Requests settle", async () => {
      const ready = await offered();
      const other = await service.agentCopyChromeCookies({
        ...ready.agent,
        callId: randomUUID(),
        site: "https://other.test",
      });
      if (other.status !== "pending") throw new Error("Expected pending");
      ready.connection.passwords = "has-login";
      await logins.sweepOffers();
      expect(wakes(ready)).toEqual([]);

      await service.respond({
        decision: { decision: "decline" },
        ownerId: ready.ownerId,
        requestId: other.requestId,
        expectedRevision: (await store.requests.revision(other.requestId))!,
      });
      await logins.sweepOffers();
      expect(wakes(ready)).toHaveLength(1);
    });

    it("wakes every sign-in one import answers", async () => {
      const ready = await offered();
      expect(
        await logins.useSavedLogin({
          ...ready.agent,
          callId: randomUUID(),
          site: "https://other.test",
        }),
      ).toMatchObject({ status: "unavailable", reason: "passwords-not-set-up" });
      ready.connection.passwords = "has-login";
      await logins.sweepOffers();
      expect(wakes(ready).map((offer) => offer.site)).toEqual([site, "https://other.test"]);
    });

    it("ends the offer when the sign-in gets further on its own", async () => {
      const ready = await offered();
      ready.connection.passwords = "has-login";
      await logins.useSavedLogin({ ...ready.agent, callId: randomUUID(), site });
      await logins.sweepOffers();
      expect(wakes(ready)).toEqual([]);
    });
  });

  it("refuses consent without a requester decision while the Request opens", async () => {
    const ready = await passwordScene();
    beforeOpen = async () => {
      const start = ready.connection.signInStarts()[0]!;
      ready.connection.replySignIn(start.operationId, {
        ...authorized(),
      });
    };
    const result = await logins.useSavedLogin({
      ...ready.agent,
      callId: randomUUID(),
      site: "https://open-race.test",
    });
    expect(result).toEqual({
      status: "unavailable",
      reason: "interrupted",
      site: "https://open-race.test",
    });
    const [request] = await database
      .selectFrom("requests")
      .select("id")
      .where("kind", "=", "browser.password-sign-in")
      .where("originatingRunId", "=", ready.agent.runId)
      .execute();
    if (!request) throw new Error("Expected the Request that opened");
    expect(await continuationCount(request.id)).toBe(1);
    expect((await passwordRequest(request.id)).request.response).toEqual({
      kind: "external",
      value: { outcome: "interrupted" },
    });
  });

  it("cancels authorization if lazy Request creation fails", async () => {
    const ready = await passwordScene();
    openFault = true;
    const site = "https://open-failure.test";
    const result = await logins.useSavedLogin({ ...ready.agent, callId: randomUUID(), site });
    expect(result).toEqual({ status: "unavailable", reason: "interrupted", site });
    expect(await passwordRequestCount(ready.agent.runId)).toBe(0);
    expect(ready.connection.signInCancels()[0]).toMatchObject({ reason: "authority-lost" });
    expect(
      await browser.signInTarget({ ownerId: ready.ownerId, sessionId: ready.sessionId }),
    ).toMatchObject({ live: true });
  });

  it("rechecks live Run authority while opening a Request", async () => {
    const ready = await passwordScene();
    beforeOpen = async () => {
      await database
        .updateTable("runs")
        .set({ status: "completed" })
        .where("id", "=", ready.agent.runId)
        .execute();
    };
    expect(
      await logins.useSavedLogin({
        ...ready.agent,
        callId: randomUUID(),
        site: "https://run-ended.test",
      }),
    ).toMatchObject({ status: "unavailable", reason: "interrupted" });
    expect(await passwordRequestCount(ready.agent.runId)).toBe(0);
  });

  it("cancels a silent operation without inventing a human need", async () => {
    const ready = await passwordScene();
    ready.connection.onStart = () => undefined;
    const site = "https://silent-start.test";
    expect(await logins.useSavedLogin({ ...ready.agent, callId: randomUUID(), site })).toEqual({
      status: "unavailable",
      reason: "passwords-not-responding",
      site,
    });
    expect(await passwordRequestCount(ready.agent.runId)).toBe(0);
    expect(
      await browser.signInTarget({ ownerId: ready.ownerId, sessionId: ready.sessionId }),
    ).toMatchObject({ live: true });
  });

  it("bounds a stuck start write without holding operation admission", async () => {
    const ready = await passwordScene();
    ready.connection.holdStartAck = true;
    ready.connection.onStart = () => undefined;
    try {
      const site = "https://stuck-write.test";
      // Release both calls into the site's admission together. Otherwise their
      // own database reads can land the second after the first settled, 40 ms
      // in, and it rightly starts its own attempt, as the last call checks.
      const request = passwords.request.bind(passwords);
      const arrived: (() => void)[] = [];
      const together = vi.spyOn(passwords, "request").mockImplementation(async (input) => {
        const turn = Promise.withResolvers<void>();
        arrived.push(turn.resolve);
        if (arrived.length === 2) for (const release of arrived) release();
        await turn.promise;
        return request(input);
      });
      const results = await Promise.all(
        [0, 1].map(() => logins.useSavedLogin({ ...ready.agent, callId: randomUUID(), site })),
      );
      together.mockRestore();
      expect(results).toEqual(
        [0, 1].map(() => ({ status: "unavailable", reason: "passwords-not-responding", site })),
      );
      expect(ready.connection.signInStarts()).toHaveLength(1);
      expect(await logins.useSavedLogin({ ...ready.agent, callId: randomUUID(), site })).toEqual({
        status: "unavailable",
        reason: "passwords-not-responding",
        site,
      });
      expect(ready.connection.signInStarts()).toHaveLength(2);
      expect(await passwordRequestCount(ready.agent.runId)).toBe(0);
    } finally {
      ready.connection.startAck.resolve();
    }
  });

  it("accepts requester consent through the Host and settles once from the vault answer", async () => {
    const { connection, payload, requestId, site, start } = await (async () => {
      const started = await startedPasswordSignIn();
      return { ...started, payload: (await passwordRequest(started.requestId)).payload };
    })();
    expect(payload).toMatchObject({
      computerName: "Test Mac",
      kind: "browser.password-sign-in",
      operationId: start.operationId,
      scope: "personal",
      permissionVersion: 6,
      site,
    });
    expect(payload).not.toHaveProperty("sessionId");
    expect(start).toMatchObject({
      requester: {
        deploymentName: "Test",
        threadTitle: "Test thread",
      },
      site,
    });
    expect(Date.parse(start.expiresAt) - Date.now()).toBeGreaterThan(59 * 60_000);
    expect(connection.received.map((message) => message.type)).toEqual(
      expect.arrayContaining(["signin.probe", "login.authorize"]),
    );
    expect(connection.imports()).toEqual([]);

    await approvePasswordRequest(requestId, connection, authorized());
    await waitFor(async () => (await passwordRequest(requestId)).request.status === "fulfilled");
    const { request } = await passwordRequest(requestId);
    expect(request.response).toEqual({
      kind: "external",
      value: { outcome: "authorized", account: "t•••@example.test" },
    });
    expect(await continuationCount(requestId)).toBe(1);
    // A second answer for the same operation changes nothing.
    connection.replySignIn(start.operationId, { kind: "busy" });
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect((await passwordRequest(requestId)).request.status).toBe("fulfilled");
    expect(await continuationCount(requestId)).toBe(1);
  });

  it("replays a repeated call as its own Request, then as its outcome once it ended", async () => {
    const ready = await passwordScene();
    const site = "https://replay.test";
    const callId = randomUUID();
    const first = await logins.useSavedLogin({ ...ready.agent, callId, site });
    if (first.status !== "pending") throw new Error("Expected pending");
    expect(await logins.useSavedLogin({ ...ready.agent, callId, site })).toEqual({
      replayed: true,
      requestId: first.requestId,
      site,
      status: "pending",
    });
    // Another call for the same session and site joins the open Request.
    const joinedCallId = randomUUID();
    expect(await logins.useSavedLogin({ ...ready.agent, callId: joinedCallId, site })).toEqual({
      replayed: true,
      requestId: first.requestId,
      site,
      status: "pending",
    });
    await waitFor(() => ready.connection.signInStarts().length === 1);
    const start = ready.connection.signInStarts()[0]!;
    ready.connection.replySignIn(start.operationId, { kind: "expired" });
    await waitFor(
      async () => (await passwordRequest(first.requestId)).request.status !== "pending",
    );
    expect(await logins.useSavedLogin({ ...ready.agent, callId, site })).toEqual({
      reason: "expired",
      site,
      status: "unavailable",
    });
    // The joined call's replay learns the same Request's end, and the person
    // is not asked again.
    expect(await logins.useSavedLogin({ ...ready.agent, callId: joinedCallId, site })).toEqual({
      reason: "expired",
      site,
      status: "unavailable",
    });
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(ready.connection.signInStarts()).toHaveLength(1);
    expect((await passwordRequest(first.requestId)).request.response).toEqual({
      kind: "external",
      value: { outcome: "expired" },
    });
  });

  it("asks the person once when calls for one site race", async () => {
    const ready = await passwordScene();
    const site = "https://race.test";
    const results = await Promise.all(
      Array.from({ length: 3 }, () =>
        logins.useSavedLogin({ ...ready.agent, callId: randomUUID(), site }),
      ),
    );
    const requestIds = new Set(
      results.map((result) => {
        if (result.status !== "pending") throw new Error(`Expected pending, got ${result.status}`);
        return result.requestId;
      }),
    );
    expect(requestIds.size).toBe(1);
    await waitFor(() => ready.connection.signInStarts().length === 1);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(ready.connection.signInStarts()).toHaveLength(1);
    const open = await database
      .selectFrom("requests")
      .select("id")
      .where("kind", "=", "browser.password-sign-in")
      .where("originatingRunId", "=", ready.agent.runId)
      .where("status", "=", "pending")
      .execute();
    expect(open).toHaveLength(1);
  });

  it("settles a decline from what the Mac reports", async () => {
    const declined = await startedPasswordSignIn("https://decline.test");
    expect(
      await declinePasswordRequest({
        ownerId: declined.ownerId,
        requestId: declined.requestId as Parameters<typeof store.requests.get>[0],
      }),
    ).toBe("declined");
    expect(declined.connection.signInCancels()).toMatchObject([
      { operationId: declined.start.operationId, reason: "declined" },
    ]);
    expect(await continuationCount(declined.requestId)).toBe(1);
  });

  it("settles decline and refuses a late authorization when the Mac never answers", async () => {
    const silent = await startedPasswordSignIn("https://silent.test");
    silent.connection.onCancel = () => undefined;
    expect(
      await declinePasswordRequest({
        ownerId: silent.ownerId,
        requestId: silent.requestId as Parameters<typeof store.requests.get>[0],
      }),
    ).toBe("declined");
    expect(silent.connection.readyState).toBe(WebSocket.OPEN);
    // A late answer for a Request the person declined is never recorded.
    silent.connection.replySignIn(silent.start.operationId, {
      ...authorized(),
    });
    expect((await passwordRequest(silent.requestId)).request.status).toBe("declined");
  });

  it("keeps approval after the browser closes, then settles from the independent vault", async () => {
    const ended = await startedPasswordSignIn("https://ended.test");
    ended.connection.close(1011, "browser gone, vault still connected");
    await waitFor(
      async () =>
        (await store.getBrowserSessionForOwner(ended.sessionId, ended.ownerId))?.state === "failed",
    );
    expect((await passwordRequest(ended.requestId)).request.status).toBe("pending");
    expect(await continuationCount(ended.requestId)).toBe(0);
    expect(ended.connection.signInCancels()).toEqual([]);
    await approvePasswordRequest(ended.requestId, ended.connection, {
      ...authorized(),
      loginRef: ended.start.loginRef,
      expiresAt: ended.start.expiresAt,
    });
    await waitFor(
      async () => (await passwordRequest(ended.requestId)).request.status === "fulfilled",
    );
    expect((await passwordRequest(ended.requestId)).request.response).toEqual({
      kind: "external",
      value: { outcome: "authorized", account: "t•••@example.test" },
    });
    expect(await continuationCount(ended.requestId)).toBe(1);
  });

  it("cancels prepared authority when settlement fails, then records interruption", async () => {
    const landed = await startedPasswordSignIn("https://store-retry.test");
    settleFaults = 1;
    await approvePasswordRequest(landed.requestId, landed.connection, authorized());
    await settleDeferredPasswordResponse(landed.requestId);
    await waitFor(
      async () => (await passwordRequest(landed.requestId)).request.status === "fulfilled",
    );
    expect((await passwordRequest(landed.requestId)).request.response).toEqual({
      kind: "external",
      value: { outcome: "interrupted" },
    });
    expect(passwords.leaseForOperation(landed.start.operationId)).toBeNull();
    expect(landed.connection.readyState).toBe(WebSocket.OPEN);
    expect(await continuationCount(landed.requestId)).toBe(1);
  });

  it("records a sign-in the Mac stopped itself as interrupted, and keeps the session", async () => {
    const stopped = await startedPasswordSignIn("https://interrupted.test");
    stopped.connection.replySignIn(stopped.start.operationId, {
      kind: "cancelled",
      reason: "authority-lost",
    });
    await waitFor(
      async () => (await passwordRequest(stopped.requestId)).request.status !== "pending",
    );
    expect((await passwordRequest(stopped.requestId)).request.response).toEqual({
      kind: "external",
      value: { outcome: "interrupted" },
    });
    expect(stopped.connection.readyState).toBe(WebSocket.OPEN);
    expect(await continuationCount(stopped.requestId)).toBe(1);
  });

  it("expires authorization when the Mac stays silent past the deadline", async () => {
    const late = await startedPasswordSignIn("https://deadline.test");
    clockOffsetMs = 61 * 60_000;
    try {
      await passwordDeadlines.settle();
      await waitFor(() => late.connection.signInCancels().length > 0);
      await waitFor(
        async () => (await passwordRequest(late.requestId)).request.status !== "pending",
      );
      expect((await passwordRequest(late.requestId)).request.response).toEqual({
        kind: "external",
        value: { outcome: "expired" },
      });
    } finally {
      clockOffsetMs = 0;
    }
  });

  it("keeps the lease when authorization settles during reconciliation's Request read", async () => {
    const ready = await startedPasswordSignIn("https://reconcile-approval.test");
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const returned = Promise.withResolvers<void>();
    const get = store.requests.get.bind(store.requests);
    vi.spyOn(store.requests, "get").mockImplementationOnce(async (requestId) => {
      entered.resolve();
      await release.promise;
      const request = await get(requestId);
      returned.resolve();
      return request;
    });
    try {
      const reconciling = passwords.settleDeadlines();
      await withTimeout(entered.promise, 1000, {
        timeoutError: () => new Error("Password authority reconciliation did not read the Request"),
      });
      await approvePasswordRequest(ready.requestId, ready.connection, {
        ...authorized(),
        expiresAt: ready.start.expiresAt,
      });
      await waitFor(
        async () => (await passwordRequest(ready.requestId)).request.status === "fulfilled",
      );
      expect(passwords.leaseForOperation(ready.start.operationId)?.loginRef).toBe(
        authorized().loginRef,
      );
      release.resolve();
      await returned.promise;
      await reconciling;
      expect(passwords.leaseForOperation(ready.start.operationId)?.loginRef).toBe(
        authorized().loginRef,
      );
      expect(ready.connection.signInCancels()).toEqual([]);
    } finally {
      release.resolve();
    }
  });

  it("expires a live lease and reacquires without replaying the expired reference", async () => {
    const ready = await passwordScene();
    const site = "https://lease-deadline.test";
    ready.connection.onStart = (message) =>
      ready.connection.replySignIn(message.operationId, {
        ...authorized(),
        expiresAt: message.expiresAt,
      });
    const first = await logins.useSavedLogin({ ...ready.agent, callId: randomUUID(), site });
    expect(first.status).toBe("ready");
    if (first.status !== "ready") throw new Error("Expected ready");
    expect(
      passwords.validateLease({
        loginRef: first.loginRef,
        deploymentId: ready.deploymentId,
      }),
    ).toBe(true);
    try {
      clockOffsetMs = 61 * 60_000;
      expect(
        passwords.validateLease({
          loginRef: first.loginRef,
          deploymentId: ready.deploymentId,
        }),
      ).toBe(false);
      ready.connection.onStart = (message) =>
        ready.connection.replySignIn(message.operationId, {
          ...authorized(),
          loginRef: message.loginRef,
          expiresAt: message.expiresAt,
        });
      const next = await logins.useSavedLogin({ ...ready.agent, callId: randomUUID(), site });
      const nextRef = ready.connection.signInStarts()[1]!.loginRef;
      expect(nextRef).not.toBe(first.loginRef);
      expect(next).toEqual({
        status: "ready",
        site,
        account: "t•••@example.test",
        loginRef: nextRef,
      });
      expect(ready.connection.signInStarts()).toHaveLength(2);
      expect(ready.connection.signInCancels()).toContainEqual(
        expect.objectContaining({ reason: "expired" }),
      );
    } finally {
      clockOffsetMs = 0;
    }
  });

  it("settles sign-ins left pending by a Host restart", async () => {
    const orphan = await startedPasswordSignIn("https://restart.test");
    const restarted = new PasswordSignInService({
      authority: passwordAuthority,
      resolveVault: resolvePasswordVault,
      describe: async () => ({
        deploymentId: "dep_test",
        deploymentName: "Test",
        threadTitle: "Test thread",
      }),
      requests: store.requests,
    });
    try {
      await restarted.sweepAfterRestart();
    } finally {
      await restarted.close();
    }
    expect((await passwordRequest(orphan.requestId)).request.response).toEqual({
      kind: "external",
      value: { outcome: "interrupted" },
    });
    expect(await continuationCount(orphan.requestId)).toBe(1);
  });

  const proxyHeaders = (address: string) => ({
    host: new URL(sourceOrigin).host,
    origin: `chrome-extension://${"a".repeat(32)}`,
    "x-forwarded-for": `192.0.2.1, ${address}`,
  });

  it("separates proxied challenge and redemption budgets and limits attempts before consuming a code", async () => {
    const host = Fastify();
    installTrustedProxy(host, "loopback");
    host.setErrorHandler((error, _request, reply) => {
      const normalized = normalizeHostError(error);
      void reply.status(normalized.status).send({ error: normalized.error });
    });
    await host.register(websocket);
    registerBrowserSourceWire(host, service, sourceOrigin);
    const from = "198.51.100.10";
    const owner = "198.51.100.11";
    const post = (address: string, code?: string) =>
      host.inject({
        method: "POST",
        url: code
          ? "/internal/v1/browser-sources/pair"
          : "/internal/v1/browser-sources/pair/challenge",
        remoteAddress: "127.0.0.1",
        headers: proxyHeaders(address),
        payload: code
          ? {
              ...sourceDestination,
              code,
              name: "Chrome",
              replaces: null,
              version: browserSourceProtocolVersion,
            }
          : { ...sourceDestination, nonce: randomUUID() },
      });
    const consume = vi.spyOn(sourceStore, "consumePairing");
    try {
      for (let i = 0; i < 30; i++) expect((await post(from)).statusCode).toBe(200);
      expect((await post(from)).statusCode).toBe(429);
      expect((await post(owner)).statusCode).toBe(200);

      const pairing = await service.createPairing({
        caller: thisMac,
        ownerId: personal.userId,
        route: null,
      });
      for (let i = 0; i < 30; i++) expect((await post(from, randomUUID())).statusCode).toBe(403);
      expect(consume).toHaveBeenCalledTimes(30);
      expect((await post(from, pairing.code)).statusCode).toBe(429);
      expect(consume).toHaveBeenCalledTimes(30);
      expect((await post(owner, pairing.code)).statusCode).toBe(200);
      expect(consume).toHaveBeenCalledTimes(31);
    } finally {
      consume.mockRestore();
      await host.close();
    }
  });

  it("isolates pending handshakes by proxied address and bounds them across addresses", async () => {
    const host = Fastify();
    installTrustedProxy(host, "loopback");
    await host.register(websocket);
    registerBrowserSourceWire(host, service, sourceOrigin);
    const address = new URL(await host.listen({ host: "127.0.0.1", port: 0 }));
    const sockets: WebSocket[] = [];
    const connect = (ip: string) => {
      const socket = new WebSocket(`ws://${address.host}/internal/v1/browser-sources/connect`, {
        headers: proxyHeaders(ip),
      });
      sockets.push(socket);
      return new Promise<string | number>((resolve, reject) => {
        socket.once("error", reject);
        socket.once("close", (code) => resolve(code));
        socket.once("message", (raw) => resolve(JSON.parse(raw.toString()).type));
        socket.once("open", () => {
          socket.send(
            JSON.stringify({
              ...sourceDestination,
              type: "source.challenge",
              sourceId: createId("browserSource"),
              nonce: randomUUID(),
            }),
          );
        });
      });
    };
    try {
      for (let i = 0; i < 8; i++) expect(await connect("198.51.100.1")).toBe("source.proof");
      expect(await connect("198.51.100.1")).toBe(1013);
      expect(await connect("198.51.100.2")).toBe("source.proof");

      // Keep every accepted socket unauthenticated until the global limit is reached.
      for (let i = 9; i < 128; i++) expect(await connect(`203.0.113.${i}`)).toBe("source.proof");
      expect(await connect("198.51.100.3")).toBe(1013);
      const first = sockets[0]!;
      const closed = new Promise<void>((resolve) => first.once("close", () => resolve()));
      first.close();
      await closed;
      expect(await connect("198.51.100.1")).toBe("source.proof");
    } finally {
      for (const socket of sockets) socket.terminate();
      await host.close();
    }
  });

  it("pairs and proves canonical HTTPS authority through a proxy without forwarded protocol", async () => {
    const ownerId = personal.userId;
    const pairing = await service.createPairing({ caller: thisMac, ownerId, route: null });
    const host = Fastify();
    await host.register(websocket);
    registerBrowserSourceWire(host, service, sourceOrigin);
    const hostAddress = await host.listen({ host: "127.0.0.1", port: 0 });
    const upstreamPort = Number(new URL(hostAddress).port);
    const canonicalHost = new URL(sourceOrigin).host;
    const proxy = createServer((request, response) => {
      const headers: Record<string, string | string[] | undefined> = {
        ...request.headers,
        host: canonicalHost,
      };
      delete headers["x-forwarded-proto"];
      const upstream = httpRequest(
        {
          host: "127.0.0.1",
          port: upstreamPort,
          path: request.url,
          method: request.method,
          headers,
        },
        (result) => {
          response.writeHead(result.statusCode ?? 502, result.headers);
          result.pipe(response);
        },
      );
      request.pipe(upstream);
    });
    proxy.on("upgrade", (request, downstream, head) => {
      const upstream = connectTcp(upstreamPort, "127.0.0.1", () => {
        const headers = Object.entries(request.headers)
          .filter(([name]) => name !== "host" && name !== "x-forwarded-proto")
          .map(([name, value]) => `${name}: ${value}`)
          .join("\r\n");
        upstream.write(
          `GET ${request.url} HTTP/1.1\r\nHost: ${canonicalHost}\r\n${headers}\r\n\r\n`,
        );
        if (head.byteLength > 0) upstream.write(head);
        downstream.pipe(upstream).pipe(downstream);
      });
      upstream.on("error", () => downstream.destroy());
      downstream.on("error", () => upstream.destroy());
    });
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
    const proxyAddress = proxy.address();
    if (!proxyAddress || typeof proxyAddress === "string") throw new Error("Expected proxy port");
    let client: WebSocket | null = null;
    try {
      const response = await fetch(
        `http://127.0.0.1:${proxyAddress.port}/internal/v1/browser-sources/pair`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            host: canonicalHost,
            origin: `chrome-extension://${"a".repeat(32)}`,
          },
          body: JSON.stringify({
            code: pairing.code,
            name: "Proxy Chrome",
            replaces: null,
            version: browserSourceProtocolVersion,
            ...sourceDestination,
          }),
        },
      );
      expect(response.status).toBe(200);
      const paired = (await response.json()) as { sourceId: string; token: string };
      client = new WebSocket(
        `ws://127.0.0.1:${proxyAddress.port}/internal/v1/browser-sources/connect`,
        {
          headers: { Host: canonicalHost, Origin: `chrome-extension://${"a".repeat(32)}` },
        },
      );
      await new Promise<void>((resolve, reject) => {
        client!.once("open", resolve);
        client!.once("error", reject);
      });
      const connected = new Promise<void>((resolve) => {
        client!.on("message", (raw) => {
          const message = JSON.parse(raw.toString()) as {
            type: string;
            nonce?: string;
            signature?: string;
          };
          if (message.type === "source.proof") {
            expect(
              verify(
                null,
                browserSourceChallengeBytes({
                  ...sourceDestination,
                  sourceId: paired.sourceId as ReturnType<typeof createId<"browserSource">>,
                  nonce: message.nonce!,
                }),
                hostKey.publicKey,
                Buffer.from(message.signature!, "base64url"),
              ),
            ).toBe(true);
            client!.send(
              JSON.stringify({
                type: "source.hello",
                sourceId: paired.sourceId,
                token: paired.token,
                version: browserSourceProtocolVersion,
              }),
            );
          }
          if (message.type === "source.ready") resolve();
        });
      });
      client.send(
        JSON.stringify({
          type: "source.challenge",
          sourceId: paired.sourceId,
          nonce: randomUUID(),
          ...sourceDestination,
        }),
      );
      await connected;
    } finally {
      client?.close();
      await new Promise<void>((resolve) => proxy.close(() => resolve()));
      await host.close();
    }
  });

  it("rejects stale remote route pairing without consuming the local pairing code", async () => {
    const ownerId = personal.userId;
    const remoteOrigin = "https://remote-source-host.test";
    const route = (generation: number) =>
      ({
        document: { route: { origin: remoteOrigin, generation } },
      }) as unknown as PersonalHostAccessRouteEnvelope;
    currentRoute = route(1);
    const pairing = await service.createPairing({ caller: thisMac, ownerId, route: currentRoute });
    currentRoute = route(2);
    await expect(
      service.pair(
        {
          code: pairing.code,
          name: "Stale remote",
          version: browserSourceProtocolVersion,
          replaces: null,
          origin: remoteOrigin,
          routeGeneration: 1,
        },
        remoteOrigin,
        "127.0.0.1",
      ),
    ).rejects.toMatchObject({ code: "forbidden" });
    await expect(
      service.pair(
        {
          code: pairing.code,
          name: "Changed remote",
          version: browserSourceProtocolVersion,
          replaces: null,
          origin: remoteOrigin,
          routeGeneration: 2,
        },
        remoteOrigin,
        "127.0.0.1",
      ),
    ).rejects.toMatchObject({ code: "forbidden" });
    const local = await service.pair(
      {
        code: pairing.code,
        name: "Local",
        replaces: null,
        version: browserSourceProtocolVersion,
        ...sourceDestination,
      },
      sourceOrigin,
      "127.0.0.1",
    );
    expect(local.token).toBeTruthy();
    const fresh = await service.createPairing({ caller: thisMac, ownerId, route: currentRoute });
    const remote = await service.pair(
      {
        code: fresh.code,
        name: "Current remote",
        replaces: null,
        version: browserSourceProtocolVersion,
        origin: remoteOrigin,
        routeGeneration: 2,
      },
      remoteOrigin,
      "127.0.0.1",
    );
    expect(remote.sourceId).not.toBe(local.sourceId);
    ingressOrigin = remoteOrigin;
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected socket server port");
    routeFault = new Error("Transient route database failure");
    const retryable = new WebSocket(`ws://127.0.0.1:${address.port}`);
    await new Promise<void>((resolve, reject) => {
      retryable.once("open", resolve);
      retryable.once("error", reject);
    });
    const seen: string[] = [];
    retryable.on("message", (raw) => seen.push(JSON.parse(raw.toString()).type));
    const retryableClose = new Promise<number>((resolve) => retryable.once("close", resolve));
    retryable.send(
      JSON.stringify({
        type: "source.challenge",
        sourceId: remote.sourceId,
        nonce: randomUUID(),
        origin: remoteOrigin,
        routeGeneration: 2,
      }),
    );
    await expect(retryableClose).resolves.toBe(1011);
    expect(seen).toEqual([]);
    routeFault = null;
    const admitted = new WebSocket(`ws://127.0.0.1:${address.port}`);
    await new Promise<void>((resolve, reject) => {
      admitted.once("open", resolve);
      admitted.once("error", reject);
    });
    const ready = new Promise<void>((resolve) => {
      admitted.on("message", (raw) => {
        const message = JSON.parse(raw.toString()) as { type: string };
        if (message.type === "source.proof") {
          admitted.send(
            JSON.stringify({
              type: "source.hello",
              sourceId: remote.sourceId,
              token: remote.token,
              version: browserSourceProtocolVersion,
            }),
          );
        }
        if (message.type === "source.ready") resolve();
      });
    });
    admitted.send(
      JSON.stringify({
        type: "source.challenge",
        sourceId: remote.sourceId,
        nonce: randomUUID(),
        origin: remoteOrigin,
        routeGeneration: 2,
      }),
    );
    await ready;
    const disconnected = new Promise<void>((resolve) => admitted.once("close", () => resolve()));
    currentRoute = route(3);
    service.disconnectRouteAdmittedSources();
    await disconnected;
    const client = new WebSocket(`ws://127.0.0.1:${address.port}`);
    await new Promise<void>((resolve, reject) => {
      client.once("open", resolve);
      client.once("error", reject);
    });
    const refusal = new Promise<{ type: string; code: string; signature?: string }>((resolve) => {
      client.once("message", (raw) => resolve(JSON.parse(raw.toString())));
    });
    const stale = {
      sourceId: local.sourceId as ReturnType<typeof createId<"browserSource">>,
      nonce: randomUUID(),
      origin: remoteOrigin,
      routeGeneration: 1,
    };
    client.send(JSON.stringify({ ...stale, type: "source.challenge" }));
    // Refused before any connection proof, so the notice proves the Host
    // signed it over this very challenge; the extension trusts nothing less.
    const refused = await refusal;
    expect(refused).toEqual({
      type: "source.error",
      code: "route-changed",
      signature: expect.any(String),
    });
    expect(
      verify(
        null,
        browserSourceRouteChangedBytes(stale),
        hostKey.publicKey,
        Buffer.from(refused.signature!, "base64url"),
      ),
    ).toBe(true);
    expect(
      verify(
        null,
        browserSourceChallengeBytes(stale),
        hostKey.publicKey,
        Buffer.from(refused.signature!, "base64url"),
      ),
    ).toBe(false);
    client.close();
  });

  it("signs a live session in, replays by invocation, and fences a Chrome revoked mid-transfer", async () => {
    const { agent, connection, ownerId, sessionId, deploymentId } = await scene();
    const paired = await pairChrome(ownerId, "Chrome on Mac");
    const chrome = await connectChrome(paired);
    const site = "https://example.test";

    expect(
      await service.sessionSignIn({
        idempotencyKey: randomUUID(),
        ownerId,
        sessionId,
        sourceId: null,
        url: "https://www.example.test/dashboard",
      }),
    ).toEqual({ profileName: null, site, sourceName: "Chrome on Mac", status: "applied" });
    expect(connection.imports()).toEqual([
      expect.objectContaining({ cookies: chrome.cookiesFor(site), site, type: "state.import" }),
    ]);
    expect(await service.listState({ ownerId })).toMatchObject({
      sites: [{ preferredSourceId: paired.sourceId, site, deploymentId }],
      sources: [{ connected: true, id: paired.sourceId, name: "Chrome on Mac" }],
    });

    const callId = randomUUID();
    const standing = { ...agent, callId, site: "gist.example.test" };
    expect(await service.agentCopyChromeCookies(standing)).toMatchObject({
      site,
      status: "copied",
    });
    expect(chrome.exports).toBe(2);
    expect(await service.agentCopyChromeCookies(standing)).toMatchObject({
      site,
      status: "copied",
    });
    expect(chrome.exports).toBe(2);
    expect(connection.imports()).toHaveLength(2);
    expect(new Set(connection.imports().map(({ operationId }) => operationId)).size).toBe(2);

    // Revoked after export, before import: the Host re-checks and imports nothing.
    chrome.holdExports = true;
    const fenced = service.agentCopyChromeCookies({ ...agent, callId: randomUUID(), site });
    await waitFor(() => chrome.held.length === 1);
    expect(await sourceStore.revoke({ ownerId, sourceId: paired.sourceId })).toBe(true);
    chrome.releaseExports();
    expect(await fenced).toMatchObject({ status: "pending" });
    expect(connection.imports()).toHaveLength(2);

    // Viewers reach the browser, but never its identity controls.
    const peer: BrowserConsumerPeer = {
      close: () => {},
      id: "viewer",
      isOpen: () => true,
      send: async () => {},
    };
    const attachment = await browser.attach(ownerId, sessionId, peer, {
      authSessionId: createId("authSession"),
      mode: "control",
      signedIn: async () => true,
    });
    const frame = (message: unknown) => Buffer.from(JSON.stringify(message));
    await expect(
      attachment.handle(
        frame({ cookies: [], operationId: randomUUID(), site, type: "state.import" }),
        false,
      ),
    ).rejects.toMatchObject({ code: "forbidden" });
    await attachment.handle(frame({ type: "navigation.reload" }), false);
    attachment.close();
    expect(connection.imports()).toHaveLength(2);

    // The Host stamps every viewer command with its producer and order, as a real runtime sees it.
    expect(connection.received.at(-1)).toEqual({
      type: "navigation.reload",
      producerId: expect.any(String),
      inputGeneration: 0,
      inputSequence: 1,
    });
    await chrome.close();
  });

  /*
   * "Let agents use this device" governs a Mac's Chrome for agents: a remembered site on a Mac
   * switched off is neither inspected nor copied for an agent, and a switch turned off while
   * Chrome exports stops the import. The person's own sign-in is not an agent's.
   */
  it("copies no Chrome sign-in for an agent from a Mac whose device switch is off", async () => {
    const { agent, connection, ownerId, sessionId } = await scene();
    const paired = await pairChrome(ownerId, "Chrome on Work Mac");
    const chrome = await connectChrome(paired);
    const site = "https://example.test";
    // That Chrome belongs to another Mac of this Opensteer, a device with its own switch.
    const workMac = createId("device");
    await sql`insert into devices (id, deployment_id, owner_kind, owner_user_id, name, kind, access_policy)
      values (${workMac}, ${personal.deploymentId}, 'user', ${ownerId}, 'Work Mac', 'computer',
        '{"reach":"nobody","use":false}'::jsonb)`.execute(database);
    await sql`update browser_sources set device_id = ${workMac} where id = ${paired.sourceId}`.execute(
      database,
    );
    const setUse = (use: boolean) =>
      sql`update devices set access_policy = access_policy || jsonb_build_object('use', ${use}::boolean)
        where id = ${workMac}`.execute(database);
    // The person signs in themselves, which remembers the site with this Chrome preferred.
    expect(
      await service.sessionSignIn({
        idempotencyKey: randomUUID(),
        ownerId,
        sessionId,
        sourceId: null,
        url: site,
      }),
    ).toMatchObject({ status: "applied" });
    const exported = chrome.exports;
    const imported = connection.imports().length;

    expect(
      await service.agentCopyChromeCookies({ ...agent, callId: randomUUID(), site }),
    ).toMatchObject({ status: "pending" });
    expect(chrome.exports).toBe(exported);
    expect(connection.imports()).toHaveLength(imported);

    await setUse(true);
    expect(
      await service.agentCopyChromeCookies({
        ...agent,
        callId: randomUUID(),
        site: "x.example.test",
      }),
    ).toMatchObject({ status: "copied" });
    expect(connection.imports()).toHaveLength(imported + 1);

    // Switched off after Chrome exported, before import: nothing lands.
    chrome.holdExports = true;
    const fenced = service.agentCopyChromeCookies({
      ...agent,
      callId: randomUUID(),
      site: "y.example.test",
    });
    await waitFor(() => chrome.held.length === 1);
    await setUse(false);
    chrome.releaseExports();
    expect(await fenced).not.toMatchObject({ status: "copied" });
    expect(connection.imports()).toHaveLength(imported + 1);
    await chrome.close();
  });

  it("refuses a stale tab after Chrome exports without importing cookies", async () => {
    const { agent, connection, ownerId, deploymentId } = await scene();
    const site = "https://stale-cookie-target.test";
    const paired = await pairChrome(ownerId, "Chrome");
    const chrome = await connectChrome(paired);
    try {
      await sourceStore.upsertGrant({
        ownerId,
        deploymentId,
        preferredSourceId: paired.sourceId,
        site,
      });
      chrome.holdExports = true;
      const copy = service.agentCopyChromeCookies({ ...agent, callId: randomUUID(), site });
      void copy.catch(() => undefined);
      await vi.waitFor(() => expect(chrome.held, "Chrome export did not start").toHaveLength(1), {
        timeout: 2000,
      });
      await new TabStore(database).close(ownerId, [agent.tabId], randomUUID());
      chrome.releaseExports();
      await expect(copy).rejects.toMatchObject({ code: "conflict" });
      expect(connection.imports()).toEqual([]);
      expect(await pendingSignIns(ownerId)).toEqual([]);
    } finally {
      chrome.releaseExports();
      await chrome.close();
    }
  });

  it("completes an allowed Request by itself when Chrome reconnects as a new connection", async () => {
    const { agent, connection, ownerId, deploymentId, complete } = await scene();
    const first = await pairChrome(ownerId, "Chrome A");
    const chromeA = await connectChrome(first);
    const site = "https://example.test";
    const callId = randomUUID();

    const asked = await service.agentCopyChromeCookies({ ...agent, callId, site });
    expect(asked).toMatchObject({ replayed: false, status: "pending" });
    if (asked.status !== "pending") throw new Error("Expected a pending Request");
    expect(await service.agentCopyChromeCookies({ ...agent, callId, site })).toEqual({
      replayed: true,
      requestId: asked.requestId,
      site,
      status: "pending",
    });
    expect(await service.agentCopyChromeCookies({ ...agent, callId: randomUUID(), site })).toEqual({
      replayed: true,
      requestId: asked.requestId,
      site,
      status: "pending",
    });

    await chromeA.close();
    await waitFor(async () => !(await service.listState({ ownerId })).sources[0]?.connected);
    expect(
      await service.respond({
        decision: { decision: "allow", sourceId: first.sourceId },
        ownerId,
        requestId: asked.requestId,
        expectedRevision: (await store.requests.revision(asked.requestId))!,
      }),
    ).toEqual({ problem: "chrome-offline", site, sourceName: "Chrome A", status: "problem" });
    expect(await store.requests.get(asked.requestId)).toMatchObject({ status: "pending" });
    expect(await sourceStore.getGrant({ ownerId, site, deploymentId })).toMatchObject({
      preferredSourceId: first.sourceId,
    });

    const second = await pairChrome(ownerId, "Chrome A again", first);
    expect(await sourceStore.getGrant({ ownerId, site, deploymentId })).toMatchObject({
      preferredSourceId: second.sourceId,
    });
    const chromeB = await connectChrome(second);
    await waitFor(async () => (await store.requests.get(asked.requestId))?.status === "fulfilled");
    expect(await store.requests.get(asked.requestId)).toMatchObject({
      response: {
        kind: "external",
        value: { outcome: "applied", profileName: null, sourceName: "Chrome A again" },
      },
    });
    expect(connection.imports()).toHaveLength(1);
    expect(chromeB.exports).toBe(1);
    expect((await sourceStore.list(ownerId)).map(({ id }) => id)).toEqual([second.sourceId]);
    expect(
      await service.respond({
        decision: { decision: "allow", sourceId: second.sourceId },
        ownerId,
        requestId: asked.requestId,
        expectedRevision: (await store.requests.revision(asked.requestId))!,
      }),
    ).toMatchObject({ site, status: "applied" });
    expect(await service.agentCopyChromeCookies({ ...agent, callId, site })).toMatchObject({
      site,
      sourceName: "Chrome A again",
      status: "copied",
    });

    const declinedCall = randomUUID();
    const other = await service.agentCopyChromeCookies({
      ...agent,
      callId: declinedCall,
      site: "https://other.test",
    });
    if (other.status !== "pending") throw new Error("Expected a pending Request");
    expect(
      await service.respond({
        decision: { decision: "decline" },
        ownerId,
        requestId: other.requestId,
        expectedRevision: (await store.requests.revision(other.requestId))!,
      }),
    ).toBeNull();
    expect(
      await service.agentCopyChromeCookies({
        ...agent,
        callId: declinedCall,
        site: "https://other.test",
      }),
    ).toEqual({ requestId: other.requestId, site: "https://other.test", status: "declined" });
    expect(connection.imports()).toHaveLength(1);

    // Disconnect in Chrome ends the connection like Disconnect in Opensteer;
    // the sites the deployment allowed stay allowed.
    chromeB.socket.send(JSON.stringify({ type: "source.disconnect" }));
    await chromeB.closed;
    expect(await sourceStore.list(ownerId)).toEqual([]);
    expect(
      await sourceStore.authenticate(createHash("sha256").update(second.token).digest("hex")),
    ).toBeNull();
    expect(await sourceStore.getGrant({ ownerId, site, deploymentId })).not.toBeNull();
    await complete();
    expect(
      (await store.requests.listPendingContinuations()).map(({ request }) => request.id),
    ).toContain(asked.requestId);
    expect(serviceErrors).toEqual([]);
  });

  it("ends an unallowed Request when Chrome connects without the site's sign-in", async () => {
    const { agent, connection, ownerId, complete } = await scene();
    const site = "https://example.test";
    const callId = randomUUID();
    const asked = await service.agentCopyChromeCookies({ ...agent, callId, site });
    if (asked.status !== "pending") throw new Error("Expected a pending Request");

    const paired = await pairChrome(ownerId, "Chrome");
    const chrome = await connectChrome(paired, "no-state");
    await waitFor(async () => (await store.requests.get(asked.requestId))?.status === "fulfilled");
    expect(await store.requests.get(asked.requestId)).toMatchObject({
      response: { kind: "external", value: { outcome: "not-signed-in" } },
    });
    expect(await service.agentCopyChromeCookies({ ...agent, callId, site })).toEqual({
      site,
      status: "unavailable",
      reason: "chrome-signed-out",
    });
    expect(chrome.exports).toBe(0);
    expect(connection.imports()).toHaveLength(0);

    // Chrome reconnects and finishes its check while the next Request is still being stored.
    await chrome.close();
    const opening = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const create = store.requests.create.bind(store.requests);
    const creating = vi.spyOn(store.requests, "create").mockImplementationOnce(async (input) => {
      opening.resolve();
      await release.promise;
      return create(input);
    });
    const checked = vi.spyOn(store.requests, "listUngrantedBrowserSignIns");
    try {
      const late = service.agentCopyChromeCookies({ ...agent, callId: randomUUID(), site });
      await opening.promise;
      const again = await connectChrome(paired, "no-state");
      await vi.waitFor(() => expect(checked).toHaveBeenCalled(), { timeout: 5_000 });
      await checked.mock.results[0]!.value;
      release.resolve();
      const lateAsk = await late;
      if (lateAsk.status !== "pending") throw new Error("Expected a pending Request");
      await waitFor(
        async () => (await store.requests.get(lateAsk.requestId))?.status === "fulfilled",
      );
      await again.close();
    } finally {
      creating.mockRestore();
      checked.mockRestore();
    }
    await complete();
    expect(
      (await store.requests.listPendingContinuations()).map(({ request }) => request.id),
    ).toContain(asked.requestId);
    expect(serviceErrors).toEqual([]);
  });

  it("answers without a Request when it can, and refuses what Chrome or the runtime cannot do", async () => {
    const { agent, connection, ownerId, sessionId } = await scene();
    const paired = await pairChrome(ownerId, "Chrome on Mac");
    const chrome = await connectChrome(paired);
    const site = "https://example.test";
    chrome.status = "no-state";

    expect(await service.agentCopyChromeCookies({ ...agent, callId: randomUUID(), site })).toEqual({
      site,
      status: "unavailable",
      reason: "chrome-signed-out",
    });
    expect(await service.agentCopyChromeCookies({ ...agent, callId: randomUUID(), site })).toEqual({
      site,
      status: "unavailable",
      reason: "chrome-signed-out",
    });
    expect(await service.agentCopyChromeCookies({ ...agent, callId: randomUUID(), site })).toEqual({
      site,
      status: "unavailable",
      reason: "chrome-signed-out",
    });
    expect(await service.agentCopyChromeCookies({ ...agent, callId: randomUUID(), site })).toEqual({
      reason: "rate-limited",
      site,
      status: "unavailable",
    });
    expect(await pendingSignIns(ownerId)).toEqual([]);
    await expect(
      service.agentCopyChromeCookies({
        ...agent,
        callId: randomUUID(),
        site: "ftp://example.test",
      }),
    ).rejects.toMatchObject({ code: "bad_request" });

    // Chrome must not widen the scope: a cookie for another site fails that
    // transfer alone, and the connection stays for every other site.
    chrome.status = "available";
    chrome.cookiesFor = () => [
      {
        domain: "evil.test",
        expires: -1,
        hostOnly: true,
        httpOnly: true,
        name: "session",
        path: "/",
        sameSite: "Lax",
        secure: true,
        value: "stolen",
      },
    ];
    expect(
      await service.sessionSignIn({
        idempotencyKey: randomUUID(),
        ownerId,
        sessionId,
        sourceId: null,
        url: "https://other.test",
      }),
    ).toEqual({
      problem: "unsupported",
      site: "https://other.test",
      sourceName: "Chrome on Mac",
      status: "problem",
    });
    expect(await service.inspect({ ownerId, url: "https://other.test" })).toMatchObject({
      candidates: [{ status: "available" }],
    });
    expect(connection.imports()).toEqual([]);

    runtime.supportsImport = false;
    const outdated = await browser.start({
      fresh: true,
      ownerId,
      placement: { kind: "runner", runnerId: runtime.runnerId! },
      reuseExisting: false,
    });
    expect(outdated.session.id).not.toBe(sessionId);
    expect(
      await service.agentCopyChromeCookies({
        ...agent,
        callId: randomUUID(),
        tabId: BrowserSurfaceIdSchema.parse(`tab-${outdated.session.id.slice(4)}`),
        site: "https://third.test",
      }),
    ).toEqual({ reason: "runtime-outdated", site: "https://third.test", status: "unavailable" });

    await browser.stop(ownerId, sessionId);
    await expect(
      service.agentCopyChromeCookies({
        ...agent,
        callId: randomUUID(),
        site: "https://fourth.test",
      }),
    ).rejects.toMatchObject({ code: "not_found" });
    expect(connection.imports()).toEqual([]);
    expect(
      await service.sessionSignIn({
        idempotencyKey: randomUUID(),
        ownerId,
        sessionId,
        sourceId: null,
        url: "https://fourth.test",
      }),
    ).toMatchObject({ problem: "session-closed", status: "problem" });
  });

  /*
   * Ways a sign-in could reach a site no agent may hold:
   * - a public suffix (`github.io`, `co.uk`) named as the site, covering every
   *   tenant under it;
   * - a loopback site in any spelling (`127.0.0.1`, `localhost` with a port,
   *   `*.localhost`, `[::1]`), where a Personal Deployment's session cookie lives;
   * - the site of the canonical origin or of the current remote route, in
   *   either scheme and through any subdomain;
   * - a Request already open for a site that became the remote route's site,
   *   then allowed (creating a grant) or drained.
   * Each must be refused before a Request is created or Chrome is asked.
   * Sites normalization does produce (`_` hosts, IPv6 literals) must still be
   * storable end to end.
   */
  it("refuses shared suffixes and Opensteer's own sites before asking anyone", async () => {
    const { agent, connection, ownerId, sessionId, deploymentId } = await scene();
    const paired = await pairChrome(ownerId, "Chrome on Mac");
    const chrome = await connectChrome(paired);
    const ask = (site: string) =>
      service.agentCopyChromeCookies({ ...agent, callId: randomUUID(), site });

    for (const site of ["github.io", "https://co.uk/login", "com"]) {
      await expect(ask(site)).rejects.toMatchObject({ code: "bad_request" });
    }
    currentRoute = remoteRoute("https://remote-source-host.test", 4);
    for (const [input, site] of [
      ["127.0.0.1", "https://127.0.0.1"],
      ["http://localhost:3000/", "http://localhost"],
      ["http://app.localhost", "http://app.localhost"],
      ["http://[::1]:8080", "http://[::1]"],
      ["source-host.test", "https://source-host.test"],
      ["http://login.source-host.test/", "http://source-host.test"],
      ["https://remote-source-host.test/", "https://remote-source-host.test"],
    ] as const) {
      expect(await ask(input)).toEqual({ reason: "not-allowed", site, status: "unavailable" });
    }
    expect(
      await service.sessionSignIn({
        idempotencyKey: randomUUID(),
        ownerId,
        sessionId,
        sourceId: paired.sourceId,
        url: "http://127.0.0.1:8080/settings",
      }),
    ).toEqual({
      problem: "not-allowed",
      site: "http://127.0.0.1",
      sourceName: null,
      status: "problem",
    });
    expect(await pendingSignIns(ownerId)).toEqual([]);
    expect(chrome.exports).toBe(0);

    // Shapes normalization produces reach PostgreSQL intact.
    for (const [input, site] of [
      ["https://foo_bar.github.io/x", "https://foo_bar.github.io"],
      ["http://[2001:db8::1]/", "http://[2001:db8::1]"],
    ] as const) {
      expect(await ask(input)).toMatchObject({ replayed: false, status: "pending" });
      expect((await pendingSignIns(ownerId)).at(-1)?.payload).toMatchObject({ site });
    }

    // A site that became the remote route's after its Request opened.
    const later = await ask("https://later-remote.test");
    if (later.status !== "pending") throw new Error("Expected a pending Request");
    currentRoute = remoteRoute("https://later-remote.test", 5);
    expect(
      await service.respond({
        decision: { decision: "allow", sourceId: paired.sourceId },
        ownerId,
        requestId: later.requestId,
        expectedRevision: (await store.requests.revision(later.requestId))!,
      }),
    ).toEqual({
      problem: "not-allowed",
      site: "https://later-remote.test",
      sourceName: null,
      status: "problem",
    });
    expect(
      await sourceStore.getGrant({ ownerId, site: "https://later-remote.test", deploymentId }),
    ).toBeNull();
    expect(await store.requests.get(later.requestId)).toMatchObject({ status: "pending" });
    expect(chrome.exports).toBe(0);
    expect(connection.imports()).toEqual([]);
    await chrome.close();
  });

  /*
   * Ways the pairing proof could fail to protect the one-use code and a
   * replaced connection's token:
   * - the Host signs for a destination it would not pair on (another origin,
   *   a stale remote route generation), so a replayed discovery document
   *   passes for a squatter;
   * - the signature is not bound to the nonce, or is reusable as a connection
   *   proof;
   * - any web page, or an unbounded number of calls, can make the Host sign.
   */
  it("proves the Host for a destination it serves before any pairing secret is sent", async () => {
    const host = Fastify();
    host.setErrorHandler((error, _request, reply) => {
      const normalized = normalizeHostError(error);
      void reply.status(normalized.status).send({ error: normalized.error });
    });
    await host.register(websocket);
    registerBrowserSourceWire(host, service, sourceOrigin);
    const address = new URL(await host.listen({ host: "127.0.0.1", port: 0 }));
    const post = (body: unknown, origin: string | null = `chrome-extension://${"a".repeat(32)}`) =>
      new Promise<{ status: number; body: { signature?: string } }>((resolve, reject) => {
        const payload = typeof body === "string" ? body : JSON.stringify(body);
        const request = httpRequest(
          {
            host: "127.0.0.1",
            port: Number(address.port),
            path: "/internal/v1/browser-sources/pair/challenge",
            method: "POST",
            headers: {
              "content-type": "application/json",
              host: new URL(sourceOrigin).host,
              ...(origin ? { origin } : {}),
            },
          },
          (response) => {
            let text = "";
            response.on("data", (chunk) => (text += chunk));
            response.on("end", () =>
              resolve({ status: response.statusCode ?? 0, body: text ? JSON.parse(text) : {} }),
            );
          },
        );
        request.on("error", reject);
        request.end(payload);
      });
    try {
      const challenge = { ...sourceDestination, nonce: randomUUID() };
      const proved = await post(challenge);
      expect(proved.status).toBe(200);
      const signature = Buffer.from(proved.body.signature!, "base64url");
      expect(
        verify(null, browserSourcePairChallengeBytes(challenge), hostKey.publicKey, signature),
      ).toBe(true);
      expect(
        verify(
          null,
          browserSourcePairChallengeBytes({ ...challenge, nonce: randomUUID() }),
          hostKey.publicKey,
          signature,
        ),
      ).toBe(false);
      expect(
        verify(
          null,
          browserSourceChallengeBytes({ ...challenge, sourceId: createId("browserSource") }),
          hostKey.publicKey,
          signature,
        ),
      ).toBe(false);
      let calls = 1;

      const refusals = [
        await post({ ...challenge, origin: "https://elsewhere.test" }),
        await post({
          origin: "https://remote-source-host.test",
          routeGeneration: 3,
          nonce: randomUUID(),
        }),
      ];
      calls += refusals.length;
      for (const refused of refusals) {
        expect(refused.status).toBe(403);
        expect(refused.body.signature).toBeUndefined();
      }
      currentRoute = remoteRoute("https://remote-source-host.test", 3);
      // The route is current, but this request arrived on the canonical ingress.
      expect(
        await post({
          origin: "https://remote-source-host.test",
          routeGeneration: 3,
          nonce: randomUUID(),
        }),
      ).toMatchObject({ status: 403 });
      calls += 1;
      expect(await post(challenge, null)).toMatchObject({ status: 403, body: {} });
      expect(await post(challenge, "https://evil.test")).toMatchObject({ status: 403, body: {} });
      expect(await post({ ...challenge, nonce: "not-a-uuid" })).toMatchObject({ status: 400 });

      while (calls < 30) {
        expect(await post({ ...challenge, nonce: randomUUID() })).toMatchObject({ status: 200 });
        calls += 1;
      }
      expect(await post({ ...challenge, nonce: randomUUID() })).toMatchObject({
        status: 429,
        body: {},
      });
    } finally {
      await host.close();
    }
  });

  /*
   * Ways an owner's decline or site removal could lose to a delivery already
   * exporting from Chrome: the delivery imports anyway and records a receipt
   * with no Request, the agent is told "declined" for a browser that is
   * signed in, or a removed site is reported as Chrome not being connected.
   */
  it("never signs in for a Request declined or a site removed while Chrome exports", async () => {
    const { agent, connection, ownerId, deploymentId } = await scene();
    const paired = await pairChrome(ownerId, "Chrome on Mac");
    const chrome = await connectChrome(paired);
    const open = async (site: string) => {
      const asked = await service.agentCopyChromeCookies({ ...agent, callId: randomUUID(), site });
      if (asked.status !== "pending") throw new Error("Expected a pending Request");
      return asked.requestId;
    };
    const allow = async (requestId: Awaited<ReturnType<typeof open>>) =>
      service.respond({
        decision: { decision: "allow", sourceId: paired.sourceId },
        ownerId,
        requestId,
        expectedRevision: (await store.requests.revision(requestId))!,
      });
    chrome.holdExports = true;

    // Declined in Opensteer while exporting: the decline waits for the
    // delivery already past its checks, so the Request ends one way only.
    const raced = await open("https://raced.test");
    const allowing = allow(raced);
    await waitFor(() => chrome.held.length === 1);
    const declining = service.respond({
      decision: { decision: "decline" },
      ownerId,
      requestId: raced,
      expectedRevision: (await store.requests.revision(raced))!,
    });
    // Let the decline reach its turn before Chrome answers.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(await store.requests.get(raced)).toMatchObject({ status: "pending" });
    chrome.releaseExports();
    expect(await allowing).toMatchObject({ site: "https://raced.test", status: "applied" });
    await expect(declining).rejects.toMatchObject({ code: "conflict" });
    expect(await store.requests.get(raced)).toMatchObject({ status: "fulfilled" });
    expect(connection.imports()).toHaveLength(1);

    // Declined elsewhere (another Host process) before the import: nothing lands.
    const declined = await open("https://declined.test");
    const late = allow(declined);
    await waitFor(() => chrome.held.length === 1);
    await store.requests.declineBrowserSignInRequest({
      requestId: declined,
      expectedRevision: (await store.requests.revision(declined))!,
      resolvedBy: ownerId,
    });
    chrome.releaseExports();
    await expect(late).rejects.toMatchObject({ code: "conflict" });
    expect(await store.requests.get(declined)).toMatchObject({ status: "declined" });
    expect(connection.imports()).toHaveLength(1);
    expect(
      await database
        .selectFrom("browserSignIns")
        .select("site")
        .where("ownerId", "=", ownerId)
        .execute(),
    ).toEqual([{ site: "https://raced.test" }]);

    // The site removed while exporting: the card says so, and it stays open.
    const removed = await open("https://removed.test");
    const removing = allow(removed);
    await waitFor(() => chrome.held.length === 1);
    await service.removeSite({ ownerId, site: "https://removed.test", deploymentId });
    chrome.releaseExports();
    expect(await removing).toEqual({
      problem: "site-removed",
      site: "https://removed.test",
      sourceName: null,
      status: "problem",
    });
    expect(await store.requests.get(removed)).toMatchObject({ status: "pending" });
    expect(connection.imports()).toHaveLength(1);
    await chrome.close();
  });

  /*
   * Ways an allowed Request could wait forever: older Requests nobody can
   * answer (no grant, another Chrome preferred) fill the drain's page ahead of
   * it, or the site is allowed some other way while it waits and nothing
   * delivers it until Chrome happens to reconnect.
   */
  it("completes allowed Requests past any backlog, and on the agent's next call", async () => {
    const { agent, connection, ownerId, sessionId } = await scene();
    const paired = await pairChrome(ownerId, "Chrome on Mac");
    let chrome = await connectChrome(paired);
    for (let index = 0; index < 70; index += 1) {
      const site = `https://backlog${index}.test`;
      await store.requests.create({
        callId: randomUUID(),
        kind: "browser.sign-in",
        mode: "durable",
        originatingRunId: agent.runId,
        originatingThreadId: agent.threadId,

        payload: { kind: "browser.sign-in", reason: "Backlog", sessionId, site },
        presentation: {
          detail: "Backlog",
          kind: "external",
          subject: { id: site, kind: "browser-site" },
          title: `Sign in to backlog${index}.test`,
        },
        requestedBy: ownerId,
        requiredActor: "requester",
      });
    }
    const asked = await service.agentCopyChromeCookies({
      ...agent,
      callId: randomUUID(),
      site: "https://late.test",
    });
    if (asked.status !== "pending") throw new Error("Expected a pending Request");
    await chrome.close();
    await waitFor(async () => !(await service.listState({ ownerId })).sources[0]?.connected);
    expect(
      await service.respond({
        decision: { decision: "allow", sourceId: paired.sourceId },
        ownerId,
        requestId: asked.requestId,
        expectedRevision: (await store.requests.revision(asked.requestId))!,
      }),
    ).toMatchObject({ problem: "chrome-offline" });
    chrome = await connectChrome(paired);
    await waitFor(async () => (await store.requests.get(asked.requestId))?.status === "fulfilled");
    expect(chrome.exports).toBe(1);
    expect(await pendingSignIns(ownerId)).toHaveLength(70);

    // Allowed from the toolbar while the agent's Request waits: the agent's
    // next call delivers it instead of returning the stale pending Request.
    const waiting = await service.agentCopyChromeCookies({
      ...agent,
      callId: randomUUID(),
      site: "https://toolbar.test",
    });
    if (waiting.status !== "pending") throw new Error("Expected a pending Request");
    expect(
      await service.sessionSignIn({
        idempotencyKey: randomUUID(),
        ownerId,
        sessionId,
        sourceId: null,
        url: "https://toolbar.test",
      }),
    ).toMatchObject({ status: "applied" });
    expect(await store.requests.get(waiting.requestId)).toMatchObject({ status: "pending" });
    expect(
      await service.agentCopyChromeCookies({
        ...agent,
        callId: randomUUID(),
        site: "https://toolbar.test",
      }),
    ).toMatchObject({ site: "https://toolbar.test", status: "copied" });
    expect(await store.requests.get(waiting.requestId)).toMatchObject({
      status: "fulfilled",
      response: { kind: "external", value: { outcome: "applied" } },
    });
    expect(connection.imports().map(({ site }) => site)).toEqual([
      "https://late.test",
      "https://toolbar.test",
      "https://toolbar.test",
    ]);
    expect(serviceErrors).toEqual([]);
    await chrome.close();
  });

  it("rejects a source that does not prove the paired token and ID", async () => {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected socket server port");
    const client = new WebSocket(`ws://127.0.0.1:${address.port}`);
    await new Promise<void>((resolve, reject) => {
      client.once("open", resolve);
      client.once("error", reject);
    });
    const closed = new Promise<number>((resolve) => client.once("close", resolve));
    const messages: unknown[] = [];
    const sourceId = createId("browserSource");
    client.on("message", (raw) => {
      const message = JSON.parse(raw.toString()) as { type: string };
      messages.push(message);
      if (message.type === "source.proof")
        client.send(
          JSON.stringify({
            type: "source.hello",
            version: browserSourceProtocolVersion,
            sourceId,
            token: randomBytes(32).toString("base64url"),
          }),
        );
    });
    client.send(
      JSON.stringify({
        ...sourceDestination,
        type: "source.challenge",
        sourceId,
        nonce: randomUUID(),
      }),
    );
    expect(await closed).toBe(1008);
    expect(messages).toEqual([
      expect.objectContaining({ type: "source.proof" }),
      { type: "source.error", code: "source-unauthorized" },
    ]);
  });

  /*
   * A connection ended only for belonging to no device (0153) tells a current extension to
   * connect again through its Mac; every other end (Disconnect, the Mac removed) does not, and a
   * wire-4 extension, which reads frames strictly, is never sent the field.
   */
  it("tells only a connection retired for lacking a device to connect again", async () => {
    const ownerId = personal.userId;
    const legacy = await pairChrome(ownerId, "Chrome before devices");
    const disconnected = await pairChrome(ownerId, "Chrome disconnected");
    // As 0153 left a connection made before connections belonged to a device.
    await sql`update browser_sources set revoked_at = now(), generation = generation + 1,
      device_id = null, reconnect_after_upgrade = true where id = ${legacy.sourceId}`.execute(
      database,
    );
    expect(await sourceStore.revoke({ ownerId, sourceId: disconnected.sourceId })).toBe(true);
    const wire = `wire=${browserSourceWireCurrent}`;
    const legacyEnd = await handshake(legacy, {
      query: wire,
      version: browserSourceWireCurrent,
      canConnectAgain: true,
    });
    expect(legacyEnd.outcome).toBe("closed");
    expect(legacyEnd.frames.at(-1)).toEqual({
      type: "source.error",
      code: "source-unauthorized",
      connectAgain: true,
    });
    const personEnd = await handshake(disconnected, {
      query: wire,
      version: browserSourceWireCurrent,
    });
    expect(personEnd.frames.at(-1)).toEqual({ type: "source.error", code: "source-unauthorized" });
    const v4 = await handshake(legacy);
    expect(v4.frames.at(-1)).toEqual({
      type: "source.error",
      code: "unsupported-version",
      supportedVersion: 5,
    });
    const earlyV5 = await handshake(legacy, {
      query: wire,
      version: 5,
      extensionVersion: "0.1.820",
    });
    expect(earlyV5.frames.map((frame) => frame.type)).toEqual(["source.proof"]);
    expect(await earlyV5.closed).toMatchObject({ code: 1012 });

    const devices = await handshake(legacy, {
      query: wire,
      version: 5,
      extensionVersion: "0.1.822",
    });
    expect(devices.frames.at(-1)).toEqual(legacyEnd.frames.at(-1));

    const check = { query: wire, check: true };
    expect((await handshake(legacy, check)).frames.at(-1)).toEqual(legacyEnd.frames.at(-1));
    expect((await handshake(disconnected, check)).frames.at(-1)).toEqual(personEnd.frames.at(-1));
    const active = await pairChrome(ownerId, "Active");
    const peer = await connectChrome(active, "available", browserSourceWireCurrent);
    for (const denied of [
      active,
      { ...legacy, sourceId: active.sourceId },
      { ...legacy, token: active.token },
    ]) {
      expect((await handshake(denied, check)).frames.at(-1)).toEqual(personEnd.frames.at(-1));
    }
    expect((await service.listState({ ownerId })).sources).toContainEqual(
      expect.objectContaining({ id: active.sourceId, connected: true }),
    );
    await peer.close();
  });

  it("bounds unauthenticated frames before parsing source state", async () => {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected socket server port");
    const client = new WebSocket(`ws://127.0.0.1:${address.port}`);
    await new Promise<void>((resolve, reject) => {
      client.once("open", resolve);
      client.once("error", reject);
    });
    const closed = new Promise<number>((resolve) => client.once("close", resolve));
    client.send("x".repeat(4_097));
    expect(await closed).toBe(1009);

    const early = new WebSocket(`ws://127.0.0.1:${address.port}`);
    await new Promise<void>((resolve, reject) => {
      early.once("open", resolve);
      early.once("error", reject);
    });
    const refused = new Promise<number>((resolve) => early.once("close", resolve));
    early.send(JSON.stringify({ type: "source.disconnect" }));
    expect(await refused).toBe(1008);
  });

  it("pairs an extension of any wire version this Host supports", async () => {
    const pairing = await service.createPairing({
      caller: thisMac,
      ownerId: personal.userId,
      route: null,
    });
    const pair = (version: number) =>
      service.pair(
        { ...sourceDestination, code: pairing.code, name: "Chrome", replaces: null, version },
        sourceOrigin,
        "127.0.0.1",
      );
    for (const version of [3, browserSourceWireCurrent + 1]) {
      await expect(pair(version)).rejects.toMatchObject({ reason: "unsupported-version" });
    }
    expect(await pair(browserSourceWireCurrent)).toMatchObject({ token: expect.any(String) });
  });

  it("negotiates the wire from the connect URL, speaking wire 4 to an extension that states none", async () => {
    const paired = await pairChrome(personal.userId, "Chrome");
    for (const query of ["wire=", "wire=abc", "wire=0", "wire=5&wire=5"]) {
      const socket = new WebSocket(socketUrl(query));
      const closed = new Promise<{ code: number; reason: string }>((resolve) =>
        socket.once("close", (code, reason) => resolve({ code, reason: reason.toString() })),
      );
      expect(
        await withTimeout(closed, 5_000, {
          timeoutError: () => new Error(`The Host never refused ${query}`),
        }),
      ).toEqual({ code: 1008, reason: "Invalid wire version" });
    }
    const proof = {
      type: "source.proof",
      nonce: expect.any(String),
      signature: expect.any(String),
    };
    for (const [query, version, wire] of [
      ["", 4, undefined],
      [`wire=${browserSourceWireCurrent}`, browserSourceWireCurrent, browserSourceWireCurrent],
      ["wire=99", browserSourceWireCurrent, browserSourceWireCurrent],
    ] as const) {
      const attempt = await handshake(paired, { query, version });
      expect(attempt.outcome).toBe("ready");
      expect(attempt.frames[0]).toEqual(wire === undefined ? proof : { ...proof, wire });
      attempt.socket.close();
      await attempt.closed;
    }
    const older = await handshake(paired, { query: "wire=3", version: 3 });
    expect(older.frames).toEqual([
      proof,
      { type: "source.error", code: "unsupported-version", supportedVersion: 4 },
    ]);
  });

  it("reads a newer extension's frames tolerantly and a wire-4 extension's strictly", async () => {
    const ownerId = personal.userId;
    const paired = await pairChrome(ownerId, "Chrome");
    const current = await connectChrome(paired, "available", browserSourceWireCurrent);
    current.socket.send(JSON.stringify({ type: "source.future", anything: true }));
    current.status = "later" as BrowserSourceStatus;
    expect(await service.inspect({ ownerId, url: "https://example.test" })).toMatchObject({
      candidates: [{ sourceId: paired.sourceId, status: "unsupported" }],
    });
    await current.close();
    const legacy = await connectChrome(paired);
    legacy.socket.send(JSON.stringify({ type: "source.future" }));
    expect(await legacy.closed).toBe(1007);
  });

  it("authenticates a hello before its version and replaces a connection only with a ready one", async () => {
    const ownerId = personal.userId;
    const paired = await pairChrome(ownerId, "Chrome");
    const live = await connectChrome(paired);
    const forged = await handshake(
      { sourceId: paired.sourceId, token: randomBytes(32).toString("base64url") },
      { version: browserSourceWireCurrent },
    );
    // An unauthenticated hello learns nothing about versions.
    expect(forged.frames.slice(1)).toEqual([{ type: "source.error", code: "source-unauthorized" }]);
    const outdated = await handshake(paired, { version: browserSourceWireCurrent });
    expect(outdated.frames.slice(1)).toEqual([
      { type: "source.error", code: "unsupported-version", supportedVersion: 4 },
    ]);
    expect(await outdated.closed).toEqual({
      code: 1008,
      reason: "Browser extension update required",
    });
    // The right token presented to another destination this Host serves.
    const remoteOrigin = "https://remote-source-host.test";
    currentRoute = remoteRoute(remoteOrigin, 1);
    ingressOrigin = remoteOrigin;
    const elsewhere = await handshake(paired, {
      destination: { origin: remoteOrigin, routeGeneration: 1 },
    });
    expect(elsewhere.frames.slice(1)).toEqual([
      { type: "source.error", code: "route-changed", signature: expect.any(String) },
    ]);
    expect(live.received.filter(({ type }) => type === "source.error")).toEqual([]);
    expect(live.socket.readyState).toBe(WebSocket.OPEN);
    expect(await service.inspect({ ownerId, url: "https://example.test" })).toMatchObject({
      candidates: [{ sourceId: paired.sourceId, status: "available" }],
    });
    await live.close();
  });

  it("binds a source paired before binding existed to the first destination it connects on", async () => {
    const paired = await pairChrome(personal.userId, "Chrome");
    await database
      .updateTable("browserSources")
      .set({ pairedOrigin: null, pairedRouteGeneration: null })
      .where("id", "=", paired.sourceId)
      .execute();
    const remoteOrigin = "https://remote-source-host.test";
    currentRoute = remoteRoute(remoteOrigin, 1);
    ingressOrigin = remoteOrigin;
    const first = await handshake(paired, {
      destination: { origin: remoteOrigin, routeGeneration: 1 },
    });
    expect(first.outcome).toBe("ready");
    first.socket.close();
    await first.closed;
    ingressOrigin = sourceOrigin;
    const other = await handshake(paired);
    expect(other.frames.slice(1)).toEqual([
      { type: "source.error", code: "route-changed", signature: expect.any(String) },
    ]);
  });

  it("sends a wire-4 extension every frame type in a shape its frozen schemas accept", async () => {
    service.close();
    await passwordDeadlines.close();
    await passwords.close();
    await browser.close();
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      startServices(personal.deploymentId);
      const { ownerId, sessionId } = await scene();
      const paired = await pairChrome(ownerId, "Chrome on Mac");
      const chrome = await connectChrome(paired);
      expect(
        await service.sessionSignIn({
          idempotencyKey: randomUUID(),
          ownerId,
          sessionId,
          sourceId: null,
          url: "https://example.test",
        }),
      ).toMatchObject({ status: "applied" });
      await vi.advanceTimersByTimeAsync(15_000);
      await waitFor(() => chrome.received.some(({ type }) => type === "ping"));
      await service.revokeSource({ ownerId, sourceId: paired.sourceId });
      await chrome.closed;
      // Refusals before ready reach wire-4 peers in the handshake tests, which check them too.
      expect(new Set(chrome.received.map(({ type, code }) => code ?? type))).toEqual(
        new Set([
          "source.proof",
          "source.ready",
          "source.inspect",
          "source.export",
          "ping",
          "source-unauthorized",
        ]),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("runs its heartbeat only while a source is connected", async () => {
    service.close();
    await passwordDeadlines.close();
    await passwords.close();
    await browser.close();
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      startServices(personal.deploymentId);
      const idle = vi.getTimerCount();
      const { ownerId } = await scene();
      const first = await pairChrome(ownerId, "Chrome on Mac");
      const second = await pairChrome(ownerId, "Chrome on Laptop");
      expect(vi.getTimerCount()).toBe(idle);
      const one = await connectChrome(first);
      const two = await connectChrome(second);
      expect(vi.getTimerCount()).toBe(idle + 1);
      await service.revokeSource({ ownerId, sourceId: first.sourceId });
      await one.closed;
      // The other is still checked, and a source revoked behind the Host's back still ends.
      await vi.advanceTimersByTimeAsync(15_000);
      await waitFor(() => two.received.some(({ type }) => type === "ping"));
      await service.revokeSource({ ownerId, sourceId: second.sourceId });
      await two.closed;
      await waitFor(() => vi.getTimerCount() === idle);
      // The next one starts it again.
      const third = await connectChrome(await pairChrome(ownerId, "Chrome again"));
      expect(vi.getTimerCount()).toBe(idle + 1);
      service.close();
      expect(vi.getTimerCount()).toBe(idle);
      await third.closed;
    } finally {
      vi.useRealTimers();
    }
  });

  it("caps simultaneous unauthenticated connections", async () => {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected socket server port");
    const clients: WebSocket[] = [];
    try {
      for (let index = 0; index < 8; index += 1) {
        const client = new WebSocket(`ws://127.0.0.1:${address.port}`);
        clients.push(client);
        await new Promise<void>((resolve, reject) => {
          client.once("open", resolve);
          client.once("error", reject);
        });
      }
      const extra = new WebSocket(`ws://127.0.0.1:${address.port}`);
      expect(await new Promise<number>((resolve) => extra.once("close", resolve))).toBe(1013);
    } finally {
      await Promise.all(
        clients.map(
          (client) =>
            new Promise<void>((resolve) => {
              client.once("close", () => resolve());
              client.close();
            }),
        ),
      );
    }
  });

  it.each(["drop-and-close", "error"] as const)(
    "keeps state.import unknown after submit on %s and never resends",
    async (mode) => {
      const ready = await scene();
      const paired = await pairChrome(ready.ownerId, "Chrome on Mac");
      const chrome = await connectChrome(paired);
      try {
        const asked = await service.agentCopyChromeCookies({
          ...ready.agent,
          callId: `m8-lost-${randomUUID()}`,
          site: "https://example.test",
        });
        expect(asked.status).toBe("pending");
        if (asked.status !== "pending") throw new Error("Expected pending Request");
        const pending = await store.requests.get(asked.requestId);
        expect(pending?.status).toBe("pending");

        // A missing reply or a persistence error after send cannot rule out a cookie write.
        ready.connection.onStateImport = () => mode;
        const err = await service
          .respond({
            decision: { decision: "allow", sourceId: paired.sourceId },
            expectedRevision: (await store.requests.revision(asked.requestId))!,
            ownerId: ready.ownerId,
            requestId: asked.requestId,
          })
          .then(
            (value) => value,
            (error: unknown) => error,
          );
        expect(err).toBeInstanceOf(OperationOutcomeUnknown);

        // The Request must NOT have been settled as session-closed; it settles durably as unconfirmed (Sol 8).
        const after = await store.requests.get(asked.requestId);
        expect(after?.status).toBe("fulfilled");
        expect(after?.response).toEqual({ kind: "external", value: { outcome: "unconfirmed" } });

        // HTTP normalization carries the uncertain-outcome contract.
        const normalized = normalizeHostError(err);
        expect(normalized.error).toMatchObject({
          code: "conflict",
          reason: "outcome-unknown",
          retryable: false,
        });

        // Retrying the same Request must still reject with OperationOutcomeUnknown and never send
        // a second state.import with a fresh operationId.
        await expect(
          service.respond({
            decision: { decision: "allow", sourceId: paired.sourceId },
            expectedRevision: (await store.requests.revision(asked.requestId))!,
            ownerId: ready.ownerId,
            requestId: asked.requestId,
          }),
        ).rejects.toBeInstanceOf(OperationOutcomeUnknown);
        expect(ready.connection.imports()).toHaveLength(1);
      } finally {
        await chrome.close();
      }
    },
  );

  it("M8: rejects with OperationOutcomeUnknown on state.import reply timeout after submit, while pre-submit disconnect stays a plain failure", async () => {
    const ready = await scene();
    const paired = await pairChrome(ready.ownerId, "Chrome on Mac");
    const chrome = await connectChrome(paired);
    try {
      // Pre-submit disconnect: runtime closes BEFORE state.import is sent -> plain session-closed.
      const preAsked = await service.agentCopyChromeCookies({
        ...ready.agent,
        callId: `m8-pre-${randomUUID()}`,
        site: "https://example.test",
      });
      expect(preAsked.status).toBe("pending");
      if (preAsked.status !== "pending") throw new Error("Expected pending Request");
      const preRevision = (await store.requests.revision(preAsked.requestId))!;
      ready.connection.close(1006, "gone before submit");
      await waitFor(
        async () =>
          (await store.getBrowserSessionForOwner(ready.sessionId, ready.ownerId))?.state !==
          "ready",
      );
      const preOutcome = await service.respond({
        decision: { decision: "allow", sourceId: paired.sourceId },
        expectedRevision: preRevision,
        ownerId: ready.ownerId,
        requestId: preAsked.requestId,
      });
      expect(preOutcome).toMatchObject({ status: "problem", problem: "session-closed" });
      expect(ready.connection.imports()).toHaveLength(0);

      // Post-submit timeout: open a fresh session, send state.import, drop reply, advance timer.
      const ready2 = await scene();
      const postAsked = await service.agentCopyChromeCookies({
        ...ready2.agent,
        callId: `m8-timeout-${randomUUID()}`,
        site: "https://other.test",
      });
      expect(postAsked.status).toBe("pending");
      if (postAsked.status !== "pending") throw new Error("Expected pending Request");
      const postRevision = (await store.requests.revision(postAsked.requestId))!;
      const importSent = Promise.withResolvers<void>();
      ready2.connection.onStateImport = () => {
        importSent.resolve();
        return "drop";
      };
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const responding = service
          .respond({
            decision: { decision: "allow", sourceId: paired.sourceId },
            expectedRevision: postRevision,
            ownerId: ready2.ownerId,
            requestId: postAsked.requestId,
          })
          .then(
            (value) => value,
            (error: unknown) => error,
          );
        await importSent.promise;
        await vi.advanceTimersByTimeAsync(35_000);
        const timeoutErr = await responding;
        expect(timeoutErr).toBeInstanceOf(OperationOutcomeUnknown);
        expect(ready2.connection.imports()).toHaveLength(1);
        // Retrying after timeout must also stay OperationOutcomeUnknown and never resend.
        await expect(
          service.respond({
            decision: { decision: "allow", sourceId: paired.sourceId },
            expectedRevision: (await store.requests.revision(postAsked.requestId))!,
            ownerId: ready2.ownerId,
            requestId: postAsked.requestId,
          }),
        ).rejects.toBeInstanceOf(OperationOutcomeUnknown);
        expect(ready2.connection.imports()).toHaveLength(1);
      } finally {
        vi.useRealTimers();
      }
    } finally {
      await chrome.close();
    }
  });

  it("B (Sol 7): a state.import that times out while queued is never sent after the queue clears", async () => {
    const ready = await scene();
    let releaseBlockedSend: (() => void) | undefined;
    const blockedSent = Promise.withResolvers<void>();
    ready.connection.onSend = (message, callback) => {
      if (message.type === "cdp.command") {
        blockedSent.resolve();
        // Sent after all, and answered as any command is: its asker does not wait out its limit.
        releaseBlockedSend = () => {
          releaseBlockedSend = undefined;
          delete ready.connection.onSend;
          ready.connection.send(JSON.stringify(message), { binary: false }, callback);
        };
        return true;
      }
      return false;
    };
    // Queue a command whose socket write stays pending, blocking `#commandTail`.
    const cdpClient = await browser.attachCdpForAgent(
      {
        agentBindingId: `run:${ready.agent.runId}`,
        ownerId: ready.ownerId,
        sessionId: ready.sessionId,
      },
      () => {},
    );
    try {
      const blocked = cdpClient.request({ method: "Target.getTargets" }).catch(() => undefined);
      await blockedSent.promise;

      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const importPromise = browser
          .applySiteCookies(ready.sessionId, "https://queued-timeout.test", [
            {
              domain: "queued-timeout.test",
              expires: Math.floor(Date.now() / 1000) + 3600,
              httpOnly: true,
              name: "sid",
              path: "/",
              secure: true,
              value: "secret-cookie",
            },
          ])
          .then(
            (value) => value,
            (error: unknown) => error,
          );
        await vi.advanceTimersByTimeAsync(35_000);
        const outcome = await importPromise;
        // Timed out BEFORE crossing the submit edge -> retryable timeout, NOT OperationOutcomeUnknown.
        expect(outcome).toBeInstanceOf(OpensteerError);
        expect(outcome).not.toBeInstanceOf(OperationOutcomeUnknown);
        expect(outcome).toMatchObject({ code: "timeout", retryable: true });
      } finally {
        vi.useRealTimers();
      }

      // Now unblock the lane. It sends in order, so the answer to a later command means that the
      // timed-out `state.import` has had its turn: it must NEVER be sent.
      releaseBlockedSend?.();
      await blocked;
      await cdpClient.request({ method: "Target.getTargets" });
      expect(ready.connection.imports()).toHaveLength(0);
    } finally {
      releaseBlockedSend?.();
      cdpClient.close();
    }
  });

  it("C (Sol 8): unknown sign-in outcome durably settles the Request as unconfirmed so cards clear and restarts never replay", async () => {
    const ready = await scene();
    const paired = await pairChrome(ready.ownerId, "Chrome on Mac");
    const chrome = await connectChrome(paired);
    let restartedService: BrowserSourceService | undefined;
    try {
      const asked = await service.agentCopyChromeCookies({
        ...ready.agent,
        callId: `c-unconfirmed-${randomUUID()}`,
        site: "https://unconfirmed.test",
      });
      expect(asked.status).toBe("pending");
      if (asked.status !== "pending") throw new Error("Expected pending Request");

      // Drop the reply after state.import is written to the runtime socket.
      ready.connection.onStateImport = () => "drop-and-close";
      const err = await service
        .respond({
          decision: { decision: "allow", sourceId: paired.sourceId },
          expectedRevision: (await store.requests.revision(asked.requestId))!,
          ownerId: ready.ownerId,
          requestId: asked.requestId,
        })
        .then(
          (value) => value,
          (error: unknown) => error,
        );
      expect(err).toBeInstanceOf(OperationOutcomeUnknown);

      // The Request is durably fulfilled as `unconfirmed` so cards clear on phone/web and Check
      // sees it as settled rather than stuck pending.
      const settled = await store.requests.get(asked.requestId);
      expect(settled?.status).toBe("fulfilled");
      expect(settled?.response).toEqual({ kind: "external", value: { outcome: "unconfirmed" } });

      // Simulate a Home restart with a brand-new BrowserSourceService (empty in-memory set).
      await chrome.close();
      restartedService = new BrowserSourceService({
        browser,
        canonicalOrigin: sourceOrigin,
        currentRoute: async () => currentRoute,
        deploymentId: ready.deploymentId,
        onError: () => {},
        requests: store.requests,
        sign: (bytes) => sign(null, bytes, hostKey.privateKey).toString("base64url"),
        store: sourceStore,
      });
      // Re-calling respond after restart still refuses as OperationOutcomeUnknown and never replays.
      await expect(
        restartedService.respond({
          decision: { decision: "allow", sourceId: paired.sourceId },
          expectedRevision: (await store.requests.revision(asked.requestId))!,
          ownerId: ready.ownerId,
          requestId: asked.requestId,
        }),
      ).rejects.toBeInstanceOf(OperationOutcomeUnknown);
      expect(ready.connection.imports()).toHaveLength(1);
    } finally {
      restartedService?.close();
      await chrome.close();
    }
  });

  it("lets the owner skip an unreachable Chrome without declining or losing site grants", async () => {
    const { agent, ownerId } = await scene();
    const paired = await pairChrome(ownerId, "Helium on Mac");
    const callId = randomUUID();
    const asked = await service.agentCopyChromeCookies({
      ...agent,
      callId,
      site: "https://capitalone.test",
      reason: "Sign in to Capital One",
    });
    expect(asked.status).toBe("pending");
    if (asked.status !== "pending") return;

    // Allow first while offline (creates the site grant), then skip to sign in another way.
    expect(
      await service.respond({
        ownerId,
        requestId: asked.requestId,
        expectedRevision: (await store.requests.revision(asked.requestId))!,
        decision: { decision: "allow", sourceId: paired.sourceId },
      }),
    ).toMatchObject({ status: "problem", problem: "chrome-offline", sourceName: "Helium on Mac" });

    const revisionBeforeSkip = (await store.requests.revision(asked.requestId))!;
    expect(
      await service.respond({
        ownerId,
        requestId: asked.requestId,
        expectedRevision: revisionBeforeSkip,
        decision: { decision: "skip" },
      }),
    ).toBeNull();

    // Replaying skip is idempotent.
    expect(
      await service.respond({
        ownerId,
        requestId: asked.requestId,
        expectedRevision: revisionBeforeSkip,
        decision: { decision: "skip" },
      }),
    ).toBeNull();

    const settled = await store.requests.get(asked.requestId);
    expect(settled?.status).toBe("fulfilled");
    expect(
      await service.agentCopyChromeCookies({
        ...agent,
        callId,
        site: "https://capitalone.test",
        reason: "Sign in to Capital One",
      }),
    ).toEqual({
      status: "unavailable",
      site: "https://capitalone.test",
      reason: "chrome-unreachable",
    });

    // Site grant survived the skip so a future call auto-delivers once Helium reconnects.
    const state = await service.listState({ ownerId });
    expect(state.sites.map((grant) => grant.site)).toContain("https://capitalone.test");
  });

  it("retires a broken source via owner-authorized replaceSourceId without its old token and drains pending Requests", async () => {
    const { agent, ownerId } = await scene();
    const broken = await pairChrome(ownerId, "Helium on Mac");
    const asked = await service.agentCopyChromeCookies({
      ...agent,
      callId: randomUUID(),
      site: "https://example.test",
      reason: "Sign in",
    });
    expect(asked.status).toBe("pending");
    if (asked.status !== "pending") return;

    await service.respond({
      ownerId,
      requestId: asked.requestId,
      expectedRevision: (await store.requests.revision(asked.requestId))!,
      decision: { decision: "allow", sourceId: broken.sourceId },
    });

    // Owner starts a targeted repair pairing; extension lost its old token (`replaces: null`).
    const repair = await service.createPairing({
      caller: thisMac,
      ownerId,
      route: null,
      replaceSourceId: broken.sourceId,
    });
    const repaired = await service.pair(
      {
        ...sourceDestination,
        code: repair.code,
        name: "Helium on Mac",
        replaces: null,
        version: browserSourceProtocolVersion,
      },
      sourceOrigin,
      "127.0.0.1",
    );

    const state = await service.listState({ ownerId });
    expect(state.sources.map((source) => source.id)).toEqual([repaired.sourceId]);
    expect(
      state.sites.find((grant) => grant.site === "https://example.test")?.preferredSourceId,
    ).toBe(repaired.sourceId);

    const chrome = await connectChrome(repaired);
    try {
      await waitFor(
        async () => (await store.requests.get(asked.requestId))?.status === "fulfilled",
      );
      expect(await store.requests.get(asked.requestId)).toMatchObject({
        status: "fulfilled",
        response: {
          kind: "external",
          value: { outcome: "applied", sourceName: "Helium on Mac" },
        },
      });
    } finally {
      await chrome.close();
    }
  });

  it("derives route-changed, records update-required only post-auth, and persists wire-5 extension metadata", async () => {
    const ownerId = personal.userId;
    const paired = await pairChrome(ownerId, "Helium on Mac");

    // 1. Unauthenticated wrong-token version mismatch must not mutate update-required.
    const badToken = await handshake(
      { sourceId: paired.sourceId, token: "x".repeat(48) },
      { query: "wire=5", version: 3 },
    );
    expect(badToken.outcome).toBe("closed");
    expect((await service.listState({ ownerId })).sources[0]?.reconnectReason).toBeUndefined();

    // 2. Authenticated version mismatch records update-required on listState and inspect.
    const outdated = await handshake(paired, { query: "wire=5", version: 3 });
    expect(outdated.outcome).toBe("closed");
    await waitFor(
      async () =>
        (await service.listState({ ownerId })).sources[0]?.reconnectReason === "update-required",
    );
    expect(
      (await service.inspect({ ownerId, url: "https://example.test" })).candidates[0],
    ).toMatchObject({
      sourceId: paired.sourceId,
      status: "offline",
      reconnectReason: "update-required",
    });

    // 3. Successful wire-5 hello clears update-required and records extensionVersion + installType.
    const socket = new WebSocket(socketUrl("wire=5"));
    await new Promise<void>((resolve, reject) => {
      socket.once("open", resolve);
      socket.once("error", reject);
    });
    const ready = new Promise<void>((resolve) => {
      socket.on("message", (raw) => {
        const frame = JSON.parse(raw.toString()) as { type: string };
        if (frame.type === "source.proof") {
          socket.send(
            JSON.stringify({
              type: "source.hello",
              sourceId: paired.sourceId,
              token: paired.token,
              version: 5,
              extensionVersion: "0.1.742",
              installType: "development",
            }),
          );
        }
        if (frame.type === "source.ready") resolve();
      });
    });
    socket.send(
      JSON.stringify({
        ...sourceDestination,
        nonce: randomUUID(),
        sourceId: paired.sourceId,
        type: "source.challenge",
      }),
    );
    await withTimeout(ready, 5_000, {
      timeoutError: () => new Error("Chrome never became ready"),
    });
    try {
      await waitFor(
        async () =>
          (await service.listState({ ownerId })).sources[0]?.extensionVersion === "0.1.742",
      );
      expect((await service.listState({ ownerId })).sources[0]).toMatchObject({
        connected: true,
        extensionVersion: "0.1.742",
        extensionInstallType: "development",
      });
      expect((await service.listState({ ownerId })).sources[0]?.reconnectReason).toBeUndefined();
    } finally {
      socket.close();
      await new Promise<void>((resolve) => socket.once("close", () => resolve()));
    }

    // 4. Remote route change derives route-changed on listState and inspect.
    const remoteOrigin = "https://remote-health.test";
    currentRoute = remoteRoute(remoteOrigin, 1);
    const remotePairing = await service.createPairing({
      caller: thisMac,
      ownerId,
      route: currentRoute,
    });
    const remoteSource = await service.pair(
      {
        origin: remoteOrigin,
        routeGeneration: 1,
        code: remotePairing.code,
        name: "Remote Chrome",
        replaces: null,
        version: browserSourceProtocolVersion,
      },
      remoteOrigin,
      "127.0.0.1",
    );
    currentRoute = remoteRoute(remoteOrigin, 2);
    expect(
      (await service.listState({ ownerId })).sources.find((s) => s.id === remoteSource.sourceId)
        ?.reconnectReason,
    ).toBe("route-changed");
    expect(
      (await service.inspect({ ownerId, url: "https://example.test" })).candidates.find(
        (c) => c.sourceId === remoteSource.sourceId,
      ),
    ).toMatchObject({
      status: "offline",
      reconnectReason: "route-changed",
    });
  });

  it("refuses cross-profile targeted reconnects and stale repair links without merging grants", async () => {
    const ownerId = personal.userId;
    const personalChrome = await pairChrome(ownerId, "Personal Chrome");
    const workChrome = await pairChrome(ownerId, "Work Chrome");
    await sourceStore.upsertGrant({
      ownerId,
      deploymentId: personal.deploymentId,
      site: "https://personal-bank.test",
      preferredSourceId: personalChrome.sourceId,
    });
    await sourceStore.upsertGrant({
      ownerId,
      deploymentId: personal.deploymentId,
      site: "https://work-app.test",
      preferredSourceId: workChrome.sourceId,
    });

    const repair = await service.createPairing({
      caller: thisMac,
      ownerId,
      route: null,
      replaceSourceId: personalChrome.sourceId,
    });

    // Opening Personal's reconnect link inside the already-connected Work profile must fail
    // and leave both profiles and their grants untouched.
    await expect(
      service.pair(
        {
          ...sourceDestination,
          code: repair.code,
          name: "Work Chrome",
          replaces: { sourceId: workChrome.sourceId, token: workChrome.token },
          version: browserSourceProtocolVersion,
        },
        sourceOrigin,
        "127.0.0.1",
      ),
    ).rejects.toMatchObject({ code: "conflict", reason: "wrong-browser-profile" });

    const afterMismatch = await service.listState({ ownerId });
    expect(afterMismatch.sources.map((s) => s.id).sort()).toEqual(
      [personalChrome.sourceId, workChrome.sourceId].sort(),
    );
    expect(
      afterMismatch.sites.find((g) => g.site === "https://personal-bank.test")?.preferredSourceId,
    ).toBe(personalChrome.sourceId);
    expect(
      afterMismatch.sites.find((g) => g.site === "https://work-app.test")?.preferredSourceId,
    ).toBe(workChrome.sourceId);

    // Revoking Personal makes any outstanding repair link stale; consuming it must fail.
    await service.revokeSource({ ownerId, sourceId: personalChrome.sourceId });
    await expect(
      service.pair(
        {
          ...sourceDestination,
          code: repair.code,
          name: "Personal Chrome",
          replaces: null,
          version: browserSourceProtocolVersion,
        },
        sourceOrigin,
        "127.0.0.1",
      ),
    ).rejects.toMatchObject({ code: "conflict", reason: "stale-pairing" });

    const afterStale = await service.listState({ ownerId });
    expect(afterStale.sources.map((s) => s.id)).toEqual([workChrome.sourceId]);

    // A fresh targeted repair on Work persists pairingId so clients can match the exact source.
    const workRepair = await service.createPairing({
      caller: thisMac,
      ownerId,
      route: null,
      replaceSourceId: workChrome.sourceId,
    });
    const repairedWork = await service.pair(
      {
        ...sourceDestination,
        code: workRepair.code,
        name: "Work Chrome",
        replaces: null,
        version: browserSourceProtocolVersion,
      },
      sourceOrigin,
      "127.0.0.1",
    );
    const finalState = await service.listState({ ownerId });
    expect(finalState.sources).toEqual([
      expect.objectContaining({
        id: repairedWork.sourceId,
        pairingId: workRepair.pairingId,
      }),
    ]);
  });

  it("never recreates a removed site grant on grant-guarded automatic retry", async () => {
    const { agent, ownerId } = await scene();
    const paired = await pairChrome(ownerId, "Chrome on Mac");
    const chrome = await connectChrome(paired);
    try {
      const asked = await service.agentCopyChromeCookies({
        ...agent,
        callId: "call-retry-guard",
        site: "https://example.test",
        reason: "Sign in to example.test",
      });
      expect(asked.status).toBe("pending");
      if (asked.status !== "pending") return;

      // Owner removes the site grant (or never granted it); automatic retry with
      // decision "retry" must refuse without upserting a grant.
      const retryOutcome = await service.respond({
        ownerId,
        requestId: asked.requestId,
        expectedRevision: (await store.requests.revision(asked.requestId))!,
        decision: { decision: "retry", sourceId: paired.sourceId },
      });
      expect(retryOutcome).toMatchObject({
        status: "problem",
        problem: "site-removed",
      });
      expect((await service.listState({ ownerId })).sites).toEqual([]);
      expect((await store.requests.get(asked.requestId))?.status).toBe("pending");
    } finally {
      await chrome.close();
    }
  });

  async function proposalDoor(ownerId: UserId) {
    const authSessionId = `ses_${randomUUID()}`;
    await database
      .insertInto("authSessions")
      .values({
        id: authSessionId as never,
        userId: ownerId,
        token: randomUUID(),
        expiresAt: new Date(Date.now() + 60 * 60_000),
        absoluteExpiresAt: new Date(Date.now() + 60 * 60_000),
        createdAt: new Date(),
        updatedAt: new Date(),
        lastSeenAt: new Date(),
        deviceLabel: "Owner Mac",
        ipAddress: null,
        userAgent: null,
      })
      .execute();
    const session = {
      id: authSessionId,
      user: { id: ownerId },
    } as unknown as AuthenticatedSession;
    const context = { session, surface: "canonical" } as unknown as HostApiServerContext;
    const connections = new AgentConnectionStore(database);
    const makeConnection = async (label: string) => {
      const record = await connections.create({
        userId: ownerId,
        label,
        clientName: label,
        accessMode: "full-access",
        resource: `${sourceOrigin}/mcp`,
        expiresAt: new Date(Date.now() + 60 * 60_000),
        grant: { scope: "everything" },
      });
      await connections.connect(record.id, { accessHash: `hash-${randomUUID()}` });
      return record;
    };
    const commandRequests = new CommandRequestService({
      store: new CommandRequestStore(database, store.requests),
      database,
      requests: store.requests,
      homeKind: "mac",
      signInSource: service.proposedSignInSource.bind(service),
    });
    const rpcOptions: BrowserSourceRpcOptions = {
      authority: {
        document: { deploymentId: personal.deploymentId },
      } as BrowserSourceRpcOptions["authority"],
      canonicalOrigin: sourceOrigin,
      currentRoute: async () => currentRoute,
      database,
      deploymentName: async () => "Test",
      passwords,
      personal: true,
      revalidateSession: async () => {},
      service,
      signInvitation: () => "",
    };
    const submit = (
      connection: Awaited<ReturnType<typeof makeConnection>>,
      command: Extract<HostApiCommand, { readonly type: "browser.session.sign-in" }>,
    ) =>
      commandRequests.propose({
        ownerUserId: ownerId,
        command,
        ask: { status: "ask", reason: "approval" },
        face: 0,
        proposer: {
          kind: "connection",
          name: connection.label,
          taskTitle: null,
          key: `connection:${connection.id}` as ProposerLineageKey,
          connectionId: connection.id,
          grantRevision: connection.grantRevision,
        },
        proposerCallerKey: `connection:${connection.id}`,
        origin: { connectionId: connection.id },
        callKey: command.idempotencyKey,
      });
    const propose = async (...args: Parameters<typeof submit>) => {
      const proposed = await submit(...args);
      expect(proposed.status).toBe("pending");
      if (proposed.status !== "pending") throw new Error("Expected pending proposal");
      return proposed.requestId;
    };
    const approve = async (requestId: RequestId, approvalKey = `approve-${requestId}`) => {
      const row = await database
        .selectFrom("requests")
        .select("revision")
        .where("id", "=", requestId)
        .executeTakeFirstOrThrow();
      return commandRequests.approve(
        personActor(context),
        {
          requestId,
          expectedRevision: String(row.revision),
          idempotencyKey: approvalKey,
        },
        (approver, approvedCommand) =>
          handleBrowserSourceCommand(
            rpcOptions,
            approvedCommand as never,
            context,
            approver.proposal,
          ),
        (proposal) => personActor(context, proposal),
      );
    };
    return { approve, context, makeConnection, propose, rpcOptions, submit };
  }

  it("leaves the original site grant untouched after a one-time copy from another Chrome", async () => {
    const { ownerId, sessionId, deploymentId } = await scene();
    const preferred = await pairChrome(ownerId, "Regular");
    const once = await pairChrome(ownerId, "One time");
    const regularChrome = await connectChrome(preferred);
    const temporaryChrome = await connectChrome(once);
    const site = "https://preference.test";
    try {
      const scope = { ownerId, deploymentId, site };
      await sourceStore.upsertGrant({ ...scope, preferredSourceId: preferred.sourceId });
      const before = await sourceStore.getGrant(scope);
      const door = await proposalDoor(ownerId);
      const who = await door.makeConnection("Copy agent");
      const id = await door.propose(who, {
        type: "browser.session.sign-in",
        sessionId,
        sourceId: once.sourceId,
        url: site,
        idempotencyKey: randomUUID(),
      });
      expect(await door.approve(id)).toMatchObject({ status: "done" });
      expect(temporaryChrome.exports).toBe(1);
      expect(regularChrome.exports).toBe(0);
      expect(await sourceStore.getGrant(scope)).toEqual(before);
    } finally {
      await regularChrome.close();
      await temporaryChrome.close();
    }
  });

  it("tracks Chrome inspection only when choosing between profiles", async () => {
    const { ownerId, sessionId } = await scene();
    const paired = await pairChrome(ownerId, "Regular");
    const chrome = await connectChrome(paired);
    try {
      const door = await proposalDoor(ownerId);
      const who = await door.makeConnection("Copy agent");
      const ask = (url: string) =>
        door.propose(who, {
          type: "browser.session.sign-in",
          sessionId,
          sourceId: null,
          url,
          idempotencyKey: randomUUID(),
        });
      const before = chrome.received.length;
      const first = await ask("https://first-frame.test");
      expect((await store.requests.get(first))?.command?.command.sourceId).toBe(paired.sourceId);
      expect(
        chrome.received.slice(before).filter(({ type }) => type.startsWith("source.")),
      ).toEqual([]);
      await door.approve(first);

      const other = await connectChrome(await pairChrome(ownerId, "Other"), "no-state");
      try {
        const attempts = () =>
          database
            .selectFrom("commandAttempts")
            .select("state")
            .where("connectionId", "=", who.id)
            .where("type", "=", "browser.source.inspect")
            .execute();
        let reply: (() => void) | undefined;
        chrome.onInspect = (send) => {
          reply = send;
        };
        const second = ask("https://two-chromes.test");
        try {
          await waitFor(() => !!reply);
          expect(await attempts()).toEqual([{ state: "running" }]);
        } finally {
          reply?.();
        }
        expect((await store.requests.get(await second))?.command?.command.sourceId).toBe(
          paired.sourceId,
        );
        expect(await attempts()).toEqual([{ state: "done" }]);
        expect(other.exports).toBe(0);
      } finally {
        await other.close();
      }
    } finally {
      await chrome.close();
    }
  });

  for (const defaultFirst of [true, false]) {
    it(`replays both calls when the same Chrome was named ${defaultFirst ? "after" : "before"} a default choice`, async () => {
      const { ownerId, sessionId } = await scene();
      const paired = await pairChrome(ownerId, "Regular");
      const chrome = await connectChrome(paired);
      try {
        const door = await proposalDoor(ownerId);
        const who = await door.makeConnection("Copy agent");
        const call = (sourceId: typeof paired.sourceId | null) => ({
          type: "browser.session.sign-in" as const,
          sessionId,
          sourceId,
          url: "https://same.test",
          idempotencyKey: randomUUID(),
        });
        const first = call(defaultFirst ? null : paired.sourceId);
        const second = call(defaultFirst ? paired.sourceId : null);
        const firstId = await door.propose(who, first);
        const secondId = await door.propose(who, second);
        const cards = new Set([firstId, secondId]);
        for (const id of cards) expect(await door.approve(id)).toMatchObject({ status: "done" });

        const restarted = await proposalDoor(ownerId);
        const answer = (requestId: RequestId) => ({
          status: "answered",
          requestId,
          outcome: { status: "done" },
        });
        expect(await restarted.submit(who, first)).toMatchObject(answer(firstId));
        expect(await restarted.submit(who, second)).toMatchObject(answer(secondId));
        expect(chrome.exports).toBe(cards.size);
        expect(cards.has(await restarted.propose(who, call(null)))).toBe(false);
      } finally {
        await chrome.close();
      }
    });
  }

  it("checks the full Chrome name even when the change is beyond the end of the heading", async () => {
    const { ownerId, sessionId } = await scene();
    const prefix =
      "Regional sales and operations team for the Pacific Northwest, Seattle headquarters · ";
    const paired = await pairChrome(ownerId, prefix + "Work");
    const chrome = await connectChrome(paired);
    try {
      const door = await proposalDoor(ownerId);
      const who = await door.makeConnection("Copy agent");
      const id = await door.propose(who, {
        type: "browser.session.sign-in",
        sessionId,
        sourceId: paired.sourceId,
        url: "https://rename.test",
        idempotencyKey: randomUUID(),
      });
      const card = (await store.requests.get(id))!.command!;
      await sourceStore.rename({ ownerId, sourceId: paired.sourceId, name: prefix + "Personal" });
      await expect(door.approve(id)).rejects.toMatchObject({ reason: "request-changed" });
      expect(chrome.exports).toBe(0);
      const revised = (await store.requests.get(id))!.command!;
      expect(revised.sentence).toBe(card.sentence);
      expect(revised.compared).not.toBe(card.compared);
      expect(revised.notes).toContainEqual({ path: "/sourceId", name: `“${prefix}Personal”` });
      expect(await door.approve(id)).toMatchObject({ status: "done" });
      expect(chrome.exports).toBe(1);
    } finally {
      await chrome.close();
    }
  });

  it("pins the Chrome on the card when an agent leaves the source open", async () => {
    const { connection, ownerId, sessionId } = await scene();
    const first = await pairChrome(ownerId, "Work");
    const second = await pairChrome(ownerId, "Work");
    const laptop = createId("device");
    await sql`insert into devices (id, deployment_id, owner_kind, owner_user_id, name, kind, access_policy)
      values (${laptop}, ${personal.deploymentId}, 'user', ${ownerId}, 'Laptop', 'computer',
        '{"reach":"nobody","use":true}'::jsonb)`.execute(database);
    await sql`update browser_sources set device_id = ${laptop} where id = ${first.sourceId}`.execute(
      database,
    );
    const home = await connectChrome(first);
    const work = await connectChrome(second, "no-state");
    try {
      const door = await proposalDoor(ownerId);
      const agent = await door.makeConnection("Copy agent");
      const command = {
        type: "browser.session.sign-in" as const,
        idempotencyKey: randomUUID(),
        sessionId,
        sourceId: null,
        url: "https://which-chrome.test",
      };
      const requestId = await door.propose(agent, command);
      const card = (await store.requests.get(requestId))!.command!;
      expect(card.sentence).toContain("“Work” on “Laptop”");
      expect(card.command.sourceId).toBe(first.sourceId);
      expect(card.governs.id).toBe(first.sourceId);
      expect(card.homeAdded).toContain("sourceId");
      expect(home.exports + work.exports).toBe(0);

      // Only the other Chrome has the sign-in now. A retry is still the same ask.
      home.status = "no-state";
      work.status = "available";
      expect(await door.propose(agent, command)).toBe(requestId);
      expect(await door.approve(requestId)).toMatchObject({ status: "failed" });
      expect(work.exports).toBe(0);
      expect(connection.imports()).toEqual([]);
    } finally {
      await home.close();
      await work.close();
    }
  });

  it("requires a fresh yes if Chrome was not available until after the card appeared", async () => {
    const { connection, ownerId, sessionId } = await scene();
    const door = await proposalDoor(ownerId);
    const agent = await door.makeConnection("Copy agent");
    const requestId = await door.propose(agent, {
      type: "browser.session.sign-in",
      idempotencyKey: randomUUID(),
      sessionId,
      sourceId: null,
      url: "https://late-chrome.test",
    });
    const paired = await pairChrome(ownerId, "New Chrome");
    const chrome = await connectChrome(paired);
    try {
      await expect(door.approve(requestId)).rejects.toMatchObject({ reason: "request-changed" });
      expect(chrome.exports).toBe(0);
      const revised = (await store.requests.get(requestId))!.command!;
      expect(revised.sentence).toContain("“New Chrome”");
      expect(revised.command.sourceId).toBe(paired.sourceId);
      expect(revised.governs.id).toBe(paired.sourceId);
      expect(revised.homeAdded).toContain("sourceId");
      await sourceStore.rename({ ownerId, sourceId: paired.sourceId, name: "Office Chrome" });
      await expect(door.approve(requestId)).rejects.toMatchObject({ reason: "request-changed" });
      expect(chrome.exports).toBe(0);
      expect((await store.requests.get(requestId))!.command!.sentence).toContain("“Office Chrome”");
      expect(await door.approve(requestId)).toMatchObject({ status: "done" });
      expect(chrome.exports).toBe(1);
      expect(connection.imports()).toHaveLength(1);
    } finally {
      await chrome.close();
    }
  });

  it("makes one copy for an approved browser.session.sign-in proposal without remembering the site, preserves existing grants and owner clicks, and replays without a second copy", async () => {
    const { agent, connection, ownerId, sessionId, deploymentId } = await scene();
    const paired = await pairChrome(ownerId, "Chrome on Mac");
    const chrome = await connectChrome(paired);
    try {
      const door = await proposalDoor(ownerId);
      const agentConn = await door.makeConnection("Copy agent");
      const onceSite = "https://once-only.test";

      // 1. Approved proposal copies once and creates no lasting site permission.
      const requestId = await door.propose(agentConn, {
        type: "browser.session.sign-in",
        idempotencyKey: randomUUID(),
        sessionId,
        sourceId: null,
        url: `${onceSite}/account`,
      });
      const approvalKey = `approve-${requestId}`;
      const approved = await door.approve(requestId, approvalKey);
      expect(approved).toMatchObject({
        status: "done",
        result: { type: "browser.session.sign-in" },
      });
      expect(chrome.exports).toBe(1);
      expect(connection.imports()).toHaveLength(1);
      expect((await service.listState({ ownerId })).sites).toEqual([]);
      expect(await sourceStore.getGrant({ ownerId, site: onceSite, deploymentId })).toBeNull();

      // Next agent copy for the same site must still ask.
      const nextAsk = await service.agentCopyChromeCookies({
        ...agent,
        callId: randomUUID(),
        site: onceSite,
      });
      expect(nextAsk).toMatchObject({ status: "pending", site: onceSite });
      if (nextAsk.status !== "pending") throw new Error("Expected pending sign-in Request");

      // Repeating with the same idempotency key makes no second copy and still creates no grant.
      expect(await door.approve(requestId, approvalKey)).toMatchObject({ status: "done" });
      expect(
        await handleBrowserSourceCommand(
          door.rpcOptions,
          {
            type: "browser.session.sign-in",
            idempotencyKey: `command-request:${requestId}`,
            sessionId,
            sourceId: null,
            url: `${onceSite}/account`,
          },
          door.context,
          {
            requestId,
            revision: "1",
            proposedBy: { kind: "connection", connectionId: agentConn.id },
            readmit: async () => {},
          },
        ),
      ).toMatchObject({
        type: "browser.session.sign-in",
        outcome: { status: "applied", site: onceSite },
      });
      expect(chrome.exports).toBe(1);
      expect(connection.imports()).toHaveLength(1);
      expect((await service.listState({ ownerId })).sites).toEqual([]);

      // 2. The person's own direct click still remembers the site.
      const rememberedSite = "https://already-allowed.test";
      expect(
        await handleBrowserSourceCommand(
          door.rpcOptions,
          {
            type: "browser.session.sign-in",
            idempotencyKey: randomUUID(),
            sessionId,
            sourceId: null,
            url: rememberedSite,
          },
          door.context,
        ),
      ).toMatchObject({
        type: "browser.session.sign-in",
        outcome: { status: "applied", site: rememberedSite },
      });
      expect((await service.listState({ ownerId })).sites).toEqual([
        expect.objectContaining({
          site: rememberedSite,
          preferredSourceId: paired.sourceId,
          deploymentId,
        }),
      ]);

      // 3. An already-allowed site stays allowed after an approved proposal for it.
      const existingReqId = await door.propose(agentConn, {
        type: "browser.session.sign-in",
        idempotencyKey: randomUUID(),
        sessionId,
        sourceId: null,
        url: rememberedSite,
      });
      expect(await door.approve(existingReqId)).toMatchObject({ status: "done" });
      expect((await service.listState({ ownerId })).sites).toEqual([
        expect.objectContaining({
          site: rememberedSite,
          preferredSourceId: paired.sourceId,
          deploymentId,
        }),
      ]);
      expect(
        await service.agentCopyChromeCookies({
          ...agent,
          callId: randomUUID(),
          site: rememberedSite,
        }),
      ).toMatchObject({ status: "copied", site: rememberedSite });

      // 4. Ordinary "Allow" on a browser.sign-in Request still remembers the site.
      expect(
        await service.respond({
          ownerId,
          requestId: nextAsk.requestId,
          expectedRevision: (await store.requests.revision(nextAsk.requestId))!,
          decision: { decision: "allow", sourceId: paired.sourceId },
        }),
      ).toMatchObject({ status: "applied", site: onceSite });
      expect((await service.listState({ ownerId })).sites.map(({ site }) => site).sort()).toEqual([
        rememberedSite,
        onceSite,
      ]);
    } finally {
      await chrome.close();
    }
  });

  it("re-admits an approved browser.session.sign-in proposal before applying cookies and ignores Chromes that do not lend to agents", async () => {
    const { connection, ownerId, sessionId } = await scene();
    const paired = await pairChrome(ownerId, "Chrome on Mac");
    const chrome = await connectChrome(paired);
    let workChrome: FakeChrome | null = null;
    try {
      const door = await proposalDoor(ownerId);
      const stoppedConn = await door.makeConnection("Stopped mid-copy");
      const site = "https://stopped-mid-export.test";

      // 1. Agent stopped after approval begins exporting and before cookies are imported: no copy.
      const stoppedReqId = await door.propose(stoppedConn, {
        type: "browser.session.sign-in",
        idempotencyKey: randomUUID(),
        sessionId,
        sourceId: null,
        url: site,
      });
      chrome.holdExports = true;
      const approval = door.approve(stoppedReqId);
      await waitFor(() => chrome.held.length === 1);
      await stopAgent(database, { userId: ownerId, connectionId: stoppedConn.id });
      chrome.holdExports = false;
      chrome.releaseExports();
      expect(await approval).toMatchObject({ status: "failed" });
      expect(connection.imports()).toEqual([]);
      expect((await service.listState({ ownerId })).sites).toEqual([]);
      expect(
        await database
          .selectFrom("browserSignIns")
          .select("id")
          .where("ownerId", "=", ownerId)
          .execute(),
      ).toEqual([]);
      expect(
        (
          await database
            .selectFrom("commandAttempts")
            .select("state")
            .where("idempotencyKey", "=", `command-request:${stoppedReqId}`)
            .executeTakeFirst()
        )?.state,
      ).toBe("failed");

      // Fail closed if a proposal reaches handleBrowserSourceCommand without readmit or database.
      const command = {
        type: "browser.session.sign-in" as const,
        idempotencyKey: randomUUID(),
        sessionId,
        sourceId: null,
        url: site,
      };
      for (const [opts, proposal] of [
        [
          { ...door.rpcOptions, database: undefined },
          {
            requestId: stoppedReqId,
            revision: "1",
            proposedBy: { kind: "connection" },
            readmit: async () => {},
          },
        ],
        [
          door.rpcOptions,
          {
            requestId: stoppedReqId,
            revision: "1",
            proposedBy: { kind: "connection" },
          },
        ],
      ] as const) {
        const err = await handleBrowserSourceCommand(opts, command, door.context, proposal).catch(
          (error: unknown) => error,
        );
        expect(err).toBeInstanceOf(OpensteerError);
        expect(err).toMatchObject({ code: "forbidden" });
        expect(isRaisedBeforeEffect(err)).toBe(true);
      }

      // 2. Only a Chrome whose device lends to agents counts for a proposed browser.session.sign-in.
      await service.revokeSource({ ownerId, sourceId: paired.sourceId });
      await chrome.close();
      const workPaired = await pairChrome(ownerId, "Chrome on Work Mac");
      workChrome = await connectChrome(workPaired);
      const workMac = createId("device");
      await sql`insert into devices (id, deployment_id, owner_kind, owner_user_id, name, kind, access_policy)
        values (${workMac}, ${personal.deploymentId}, 'user', ${ownerId}, 'Work Mac', 'computer',
          '{"reach":"nobody","use":false}'::jsonb)`.execute(database);
      await sql`update browser_sources set device_id = ${workMac} where id = ${workPaired.sourceId}`.execute(
        database,
      );
      const setUse = (use: boolean) =>
        sql`update devices set access_policy = access_policy || jsonb_build_object('use', ${use}::boolean)
          where id = ${workMac}`.execute(database);

      const agentConn = await door.makeConnection("Device switch agent");
      const noSourceReqId = await door.propose(agentConn, {
        type: "browser.session.sign-in",
        idempotencyKey: randomUUID(),
        sessionId,
        sourceId: null,
        url: "https://work-only-auto.test",
      });
      expect(await door.approve(noSourceReqId)).toMatchObject({
        status: "failed",
        result: {
          type: "browser.session.sign-in",
          outcome: { status: "problem", problem: "no-chrome" },
        },
      });
      expect(workChrome.exports).toBe(0);
      expect(connection.imports()).toEqual([]);

      const explicitSourceReqId = await door.propose(agentConn, {
        type: "browser.session.sign-in",
        idempotencyKey: randomUUID(),
        sessionId,
        sourceId: workPaired.sourceId,
        url: "https://work-only-explicit.test",
      });
      expect(await door.approve(explicitSourceReqId)).toMatchObject({ status: "failed" });
      expect(
        (
          await database
            .selectFrom("commandAttempts")
            .select("state")
            .where("idempotencyKey", "=", `command-request:${explicitSourceReqId}`)
            .executeTakeFirst()
        )?.state,
      ).toBe("failed");
      expect(workChrome.exports).toBe(0);
      expect(connection.imports()).toEqual([]);

      // Switched off while Chrome is exporting: fence stops the import before cookies land.
      await setUse(true);
      const fencedReqId = await door.propose(agentConn, {
        type: "browser.session.sign-in",
        idempotencyKey: randomUUID(),
        sessionId,
        sourceId: workPaired.sourceId,
        url: "https://work-fenced.test",
      });
      workChrome.holdExports = true;
      const fencedApproval = door.approve(fencedReqId);
      await waitFor(() => workChrome!.held.length === 1);
      await setUse(false);
      workChrome.holdExports = false;
      workChrome.releaseExports();
      expect(await fencedApproval).toMatchObject({
        status: "failed",
        result: {
          type: "browser.session.sign-in",
          outcome: { status: "problem", problem: "chrome-offline" },
        },
      });
      expect(connection.imports()).toEqual([]);

      // The person's own direct click still uses that Chrome and remembers the site.
      expect(
        await handleBrowserSourceCommand(
          door.rpcOptions,
          {
            type: "browser.session.sign-in",
            idempotencyKey: randomUUID(),
            sessionId,
            sourceId: workPaired.sourceId,
            url: "https://owner-direct-work.test",
          },
          door.context,
        ),
      ).toMatchObject({
        type: "browser.session.sign-in",
        outcome: { status: "applied", site: "https://owner-direct-work.test" },
      });
      expect((await service.listState({ ownerId })).sites).toEqual([
        expect.objectContaining({ site: "https://owner-direct-work.test" }),
      ]);
    } finally {
      chrome.releaseExports();
      workChrome?.releaseExports();
      await workChrome?.close();
      await chrome.close();
    }
  });
});
