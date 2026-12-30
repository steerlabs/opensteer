import { sql } from "kysely";
import { standInModelAccess } from "@opensteer/database/test-support/model-access";
import type { ThreadServiceStore } from "../threads/thread-service.js";
import { injectTestResource } from "./test-host-api-request.js";
import { ComputerAppHub } from "../computer-apps/computer-app-hub.js";
import { HarnessAuthenticationCoordinator } from "../identity/harness-authentication-coordinator.js";
import {
  loadOrCreateHostKeys,
  SignedTokenClaimsSchema,
  SignedTokenService,
  signHostDiscovery,
} from "../identity/host-keys.js";
import {
  advertisedCapabilities,
  createHostServer as createProductionHostServer,
} from "../server.js";
import { unroutedShellControlStream } from "../shell/shell-control-stream.test-support.js";
import {
  hostServerTestDependencies,
  type HostServerTestOverrides,
} from "./host-server-test-harness.js";
import { hostInternalRoutePaths } from "./internal-routes.js";
import { injectRpcRequest } from "./test-host-api-request.js";
import {
  createId,
  DeviceIdSchema,
  RunnerIdSchema,
  emptyExecutionPreferences,
  OpensteerError,
  personalRemoteAuthorizationScheme,
  rememberExecutionChoice,
  ThreadAccessModeSchema,
  voiceAccountReady,
  type AuthenticatedSession,
  type EnvironmentId,
  type ExecutionChoice,
  type ExecutionPreferences,
  type Request as OpensteerRequest,
  type RunnerId,
  type ThreadAccessMode,
  type UserId,
  everythingAgentGrant,
  aiPlanMakers,
  planSignInOff,
} from "@opensteer/core";
import { allowWith } from "../mcp/connections/connection-approval.test-support.js";
import { companyOf, keepServices, stopKeptService, type OpensteerStore } from "@opensteer/database";
import { hostApiVersion, minimumServedApiVersion } from "@opensteer/deployment-authority";
import {
  machineAccessPolicyDefault,
  agentToolPayloadMaxSerializedBytes,
  HarnessInstanceCatalogSchema,
  hostApiVersionHeader,
  ShellSessionIdSchema,
  type HarnessAuthenticationState,
  type HarnessInstanceCatalog,
  type RunnerHarnessDriver,
} from "@opensteer/protocol";

import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, afterEach, describe, expect, it, vi } from "vitest";
import { threadPlacementOptions } from "@opensteer/client/host";
import { HostAuthenticator } from "../identity/auth.js";
import { LocalBootstrapService } from "../runtime/local-bootstrap.js";

type StringDriverKind<T> = T extends { readonly driverKind: unknown }
  ? Omit<T, "driverKind"> & { readonly driverKind: string }
  : never;
type TestRunnerHarnessDriver = StringDriverKind<RunnerHarnessDriver>;

const temporaryDirectories: string[] = [];
const fixtureOwnerId = createId("user");
let personalFixture: Awaited<
  ReturnType<typeof import("@opensteer/database/test-support/store").createStoreFixture>
>;
let hostingPlace: { environmentId: EnvironmentId; runnerId: RunnerId };
beforeAll(async () => {
  personalFixture = await (
    await import("@opensteer/database/test-support/store")
  ).createStoreFixture();
  const deployment = await personalFixture.store.ensureDeployment({
    canonicalOrigin: "https://opensteer.example",
    deploymentId: createId("deployment"),
    hostInstanceId: createId("hostInstance"),
    deploymentShape: { kind: "personal" },
  });
  await personalFixture.database
    .insertInto("users")
    .values({
      id: fixtureOwnerId,
      displayName: "Owner",
      email: "owner@example.test",
      emailVerified: true,
      image: null,
      disabledAt: null,
    })
    .execute();
  hostingPlace = await (
    await import("@opensteer/database/test-support/personal")
  ).seedPersonalOwnerResources(personalFixture.database, {
    deploymentId: deployment.id,
    userId: fixtureOwnerId,
    path: "/tmp/host-route-personal-home",
  });
});
afterAll(async () => {
  await personalFixture?.close();
});

function createHostServer(dependencies: HostServerTestOverrides) {
  const complete = hostServerTestDependencies(dependencies);
  const authenticator = complete.authenticator;
  const partialAuthenticator = authenticator as Pick<
    HostAuthenticator,
    "authenticateSession" | "authenticateUser" | "identity"
  >;
  const runners = Object.assign(
    {
      agentsStoppedSince: () => null,
      asleepSince: () => null,
      identityForRunner: () => undefined,
      isRunnerConnected: () => false,
      moduleReadiness: () => undefined,
    },
    complete.runners,
  ) as typeof complete.runners;
  const store = Object.assign(
    {
      countLiveThreadsByEnvironment: async () => new Map(),
      recordHarnessCatalogs: async () => [],
      company: companyOf(personalFixture.database),
      database: personalFixture.database,
      personalMessageSendKeys: personalFixture.store.personalMessageSendKeys.bind(
        personalFixture.store,
      ),
      listPendingRunnerEnrollments: async () => [],
      listRunners: async () => ({ nextCursor: null, runners: [] }),
      listActiveShellSessions: async () => [],
      requireSelfDeviceId: async (runnerId: RunnerId) => DeviceIdSchema.parse(runnerId),
      requireRunnerHomeDeviceId: async (runnerId: RunnerId) => DeviceIdSchema.parse(runnerId),
      getDevice: async () => null,
      getDeviceSelfRunnerId: async (deviceId: string) => RunnerIdSchema.parse(deviceId),
      listDevices: async (input: Parameters<OpensteerStore["listDevices"]>[0]) => ({
        nextCursor: null,
        devices: (
          await store.listRunners({
            ownerId: input.ownerId,
            includeDeployment: input.includeDeployment,
            includeOtherOwners: true,
            limit: input.limit,
            ...(input.after ? { after: RunnerIdSchema.parse(input.after) } : {}),
          })
        ).runners
          .filter((runner) => runner.revokedAt === null)
          .map((runner) => ({
            id: DeviceIdSchema.parse(runner.id),
            kind: runner.kind === "main" ? ("home" as const) : ("computer" as const),
            name: runner.name,
            platform: runner.device?.platform ?? null,
            form: runner.device?.form ?? null,
            ownerKind: runner.ownerKind,
            ownerUserId: runner.ownerUserId,
            removedAt: null,
            accessPolicy: runner.accessPolicy ?? machineAccessPolicyDefault,
            accessPolicyRevision: runner.accessPolicyRevision ?? 1,
          })),
      }),
      listDeviceDrivers: async (input: Parameters<OpensteerStore["listDeviceDrivers"]>[0] = {}) => {
        const ids = input.deviceId
          ? [RunnerIdSchema.parse(input.deviceId)]
          : input.runnerId
            ? [input.runnerId]
            : (
                await store.listRunners({
                  ownerId: fixtureOwnerId,
                  includeDeployment: true,
                  includeOtherOwners: true,
                  limit: 100,
                })
              ).runners
                .filter((runner) => runner.revokedAt === null)
                .map((runner) => runner.id);
        return ids.map((runnerId) => ({
          deviceId: DeviceIdSchema.parse(runnerId),
          runnerId,
          role: "self" as const,
          generation: 1,
          detachedAt: null,
        }));
      },
      effectiveDeviceOwners: async (ids: readonly string[]) =>
        new Map(
          await Promise.all(
            ids.map(
              async (id) =>
                [
                  DeviceIdSchema.parse(id),
                  await store.effectiveMachineOwner(RunnerIdSchema.parse(id)),
                ] as const,
            ),
          ),
        ),
    },
    complete.store,
  ) as typeof complete.store;
  const authenticateSession: HostAuthenticator["authenticateSession"] = async (headers, options) =>
    typeof partialAuthenticator.authenticateSession === "function"
      ? await partialAuthenticator.authenticateSession(headers, options)
      : testAuthenticatedSession(await partialAuthenticator.authenticateUser(headers, options));
  return createProductionHostServer({
    ...complete,
    execution: { initialized: () => true },
    authenticator:
      authenticator instanceof HostAuthenticator
        ? authenticator
        : ({
            ...partialAuthenticator,
            authenticateSession,
            authenticateSessionContext: async (headers, options) => ({
              credentialKind: "browser-cookie" as const,
              session: await authenticateSession(headers, options),
              surface: "canonical" as const,
            }),
            // As the real one does after a handler: the session that was admitted still stands.
            revalidateSession: async (headers, authenticated) => {
              const current = await authenticateSession(headers);
              if (
                current.id !== authenticated.session.id ||
                current.user.id !== authenticated.session.user.id
              )
                throw new OpensteerError({ code: "unauthorized", message: "This session ended." });
            },
          } as HostAuthenticator),
    browser: Object.assign(
      {
        withRunnerAdmission: async <T>(_runnerId: RunnerId, action: () => Promise<T>) => action(),
      },
      complete.browser,
    ),
    runners,
    computerApps: Object.assign(
      new ComputerAppHub({ knownDefinitionIds: () => new Set(), onChanged: () => undefined }),
      complete.computerApps,
    ),
    store,
  });
}

const testSessionIds = new Map<UserId, AuthenticatedSession["id"]>();
function testAuthenticatedSession(userId: UserId): AuthenticatedSession {
  const id = testSessionIds.get(userId) ?? createId("authSession");
  testSessionIds.set(userId, id);
  const now = Date.now();
  return {
    absoluteExpiresAt: new Date(now + 3_600_000).toISOString(),
    createdAt: new Date(now - 60_000).toISOString(),
    expiresAt: new Date(now + 60_000).toISOString(),
    id,
    user: {
      disabledAt: null,
      displayName: "Owner",
      email: "owner@example.com",
      emailVerified: true,
      id: userId,
      image: null,
    },
  };
}

function rpcData(response: LightMyRequestResponse): Readonly<Record<string, unknown>> {
  const body = response.json<{ data?: Readonly<Record<string, unknown>>; ok: boolean }>();
  expect(body.ok).toBe(true);
  return body.data ?? {};
}

/** The refusal an rpc call carried, which is where a message people read lives. */
function rpcError(response: LightMyRequestResponse): { readonly message: string } {
  const body = response.json<{ error?: { message: string }; ok: boolean }>();
  expect(body.ok).toBe(false);
  if (!body.error) throw new Error("The rpc response carried no error");
  return body.error;
}

type HarnessAuthenticationAction =
  "cancel" | "logout" | "read" | "remove" | "start" | "start-mcp-server" | "submit";

function injectHarnessAuthentication(
  app: FastifyInstance,
  method: "DELETE" | "GET" | "POST",
  environmentId: EnvironmentId,
  harnessInstanceId: string,
): Promise<LightMyRequestResponse> {
  if (method === "GET") {
    return injectRpcRequest(app, "harness.authentication.get", {
      environmentId,
      harnessInstanceId,
    });
  }
  return injectRpcRequest(app, "commands.dispatch", {
    environmentId,
    harnessInstanceId,
    idempotencyKey: `harness-auth-${method.toLowerCase()}`,
    ...(method === "POST" ? { connectionSlot: "primary", methodId: "subscription" } : {}),
    type: method === "POST" ? "harness.authentication.begin" : "harness.authentication.cancel",
  });
}

/**
 * Narrow realtime collaborators for a command-handler fixture.
 */
function testRealtime(overrides: Record<string, unknown> = {}) {
  return { broadcast: vi.fn(), ...overrides } as never;
}

const testDiscoveryKeys = generateKeyPairSync("ed25519");
const testDiscovery = signHostDiscovery(testDiscoveryKeys, {
  canonicalOrigin: "https://opensteer.example",
  deploymentId: createId("deployment"),
  hostInstanceId: createId("hostInstance"),
  hostKey: {
    algorithm: "Ed25519",
  },
  deploymentShape: {
    kind: "personal" as const,
  },
});
const personalDiscovery = signHostDiscovery(testDiscoveryKeys, {
  ...testDiscovery.document,
  canonicalOrigin: "http://127.0.0.1:47821",
  deploymentShape: { kind: "personal" },
});

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(
    temporaryDirectories.splice(0).map((path) => rm(path, { force: true, recursive: true })),
  );
});

/** A Home's descriptor with its features sorted: apps ask whether one is there, never where. */
const inOrder = (descriptor: { readonly capabilities: readonly string[] }) => ({
  ...descriptor,
  capabilities: [...descriptor.capabilities].sort(),
});

describe("Host signing keys", () => {
  it("expires and renews capabilities across the full injected interval", () => {
    let now = 1_800_000_000_000;
    const tokens = new SignedTokenService(
      generateKeyPairSync("ed25519"),
      {
        deploymentId: createId("deployment"),
        hostInstanceId: createId("hostInstance"),
      },
      () => now,
    );
    const original = tokens.issue({ purpose: "capability-refresh" }, 4);
    expect(tokens.verify(original, SignedTokenClaimsSchema).exp).toBe(now / 1_000 + 4);
    now += 3_999;
    expect(() => tokens.verify(original, SignedTokenClaimsSchema)).not.toThrow();
    now += 2_001;
    expect(() => tokens.verify(original, SignedTokenClaimsSchema)).toThrow(/Invalid or expired/);
    const fresh = tokens.issue({ purpose: "capability-refresh" }, 4);
    expect(tokens.verify(fresh, SignedTokenClaimsSchema).exp).toBe(now / 1_000 + 4);
  });

  it("persists a matching Ed25519 pair and rejects token tampering", async () => {
    const directory = await temporaryDirectory();
    const first = await loadOrCreateHostKeys({ dataDirectory: directory });
    const second = await loadOrCreateHostKeys({ dataDirectory: directory });
    expect(second.publicKeyPem).toBe(first.publicKeyPem);
    expect(await readFile(first.privateKeyPath, "utf8")).toContain("BEGIN PRIVATE KEY");

    const authority = {
      deploymentId: createId("deployment"),
      hostInstanceId: createId("hostInstance"),
    } as const;
    const tokens = new SignedTokenService(first, authority);
    const token = tokens.issue({ purpose: "test" }, 60);
    const claims = tokens.verify(token, SignedTokenClaimsSchema);
    expect(claims.iss).toBe("opensteer-host");
    expect(claims).toMatchObject(authority);
    const segments = token.split(".");
    const tampered = `${segments[0]}.${segments[1]}x.${segments[2]}`;
    expect(() => tokens.verify(tampered, SignedTokenClaimsSchema)).toThrow(/Invalid or expired/);
    const nextAuthority = new SignedTokenService(first, {
      ...authority,
      hostInstanceId: createId("hostInstance"),
    });
    expect(() => nextAuthority.verify(token, SignedTokenClaimsSchema)).toThrow(
      /Invalid or expired/,
    );
    const attemptedOverride = tokens.issue(
      { deploymentId: createId("deployment"), purpose: "test" },
      60,
    );
    expect(tokens.verify(attemptedOverride, SignedTokenClaimsSchema)).toMatchObject(authority);
  });

  it("binds cookie sessions to the configured origin for mutations", async () => {
    const owner = fixtureOwnerId;
    const session = {
      absoluteExpiresAt: new Date(Date.now() + 60_000).toISOString(),
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      id: createId("authSession"),
      user: {
        disabledAt: null,
        displayName: "Owner",
        email: "owner@example.com",
        emailVerified: true,
        id: owner,
        image: null,
      },
    } satisfies AuthenticatedSession;
    const requireSession = vi.fn(async () => session);
    const authenticator = new HostAuthenticator({
      identity: { requireSession } as never,
      publicUrl: new URL("https://opensteer.example"),
    });
    // A read by the Home's own page says where it comes from. One that says nothing is refused
    // on an HTTPS Home: a page beside the Home (an app) could otherwise ride the cookie.
    await expect(
      authenticator.authenticateUser({ cookie: "session=test", "sec-fetch-site": "same-origin" }),
    ).resolves.toBe(owner);
    await expect(authenticator.authenticateUser({ cookie: "session=test" })).rejects.toThrow(
      /origin/,
    );
    await expect(
      authenticator.authenticateUser({ cookie: "session=test", "sec-fetch-site": "same-site" }),
    ).rejects.toThrow(/origin/);
    await expect(
      authenticator.authenticateUser(
        { cookie: "session=test", origin: "https://evil.example" },
        { mutation: true },
      ),
    ).rejects.toThrow(/origin/);
    await expect(
      authenticator.authenticateUser(
        { cookie: "session=test", origin: "https://opensteer.example" },
        { mutation: true },
      ),
    ).resolves.toBe(owner);
  });

  it("applies the exact-origin cookie boundary to realtime WebSocket handshakes", async () => {
    const ownerId = fixtureOwnerId;
    const session = testAuthenticatedSession(ownerId);
    const authenticateSession = vi.fn(async () => session);
    const app = await createHostServer({
      requestResponseVault: {} as never,

      agentTools: {} as never,
      authenticator: {
        authenticateSession,
        identity: {
          configuration: async () => ({
            localPasswordEnabled: true,
            oidcProviders: [],
          }),
          nativeOpenIdConfiguration: () => undefined,
        },
      } as never,
      browser: {} as never,
      commands: {} as never,
      credentials: {} as never,
      discovery: testDiscovery,
      realtime: testRealtime(),
      runnerAuthenticator: {} as never,
      runners: {} as never,
      store: {} as never,
    } satisfies HostServerTestOverrides);
    try {
      const discovery = await app.inject({ method: "GET", url: "/.well-known/opensteer" });
      expect(discovery.statusCode).toBe(200);
      expect(discovery.json().apiVersion).toBe(minimumServedApiVersion);
      expect(discovery.headers["cache-control"]).toBe("no-store");
      expect(inOrder(discovery.json())).toEqual({
        kind: "personal",
        apiVersion: minimumServedApiVersion,
        currentApiVersion: hostApiVersion,
        authority: testDiscovery,
        bootstrapMethods: ["password"],
        capabilities: [
          "automatic-models-v1",
          "model-access-v1",
          "voice-run-v1",
          "thread-titles-v1",
          "message-origin-v1",
          "task-marks-v1",
          "task-family-v1",
          "transcript-deferred-work-v1",
          "workspace-v1",
          "screens-v1",
          "quiet-tasks-v1",
          "task-arrangement-v1",
          "task-groups-v1",
          "task-group-order-v1",
          "task-group-pins-v1",
          "usage-limit-recovery-v1",
          "ai-setup-v1",
          "mcp-servers-v1",
          "restore-resume-v1",
          "message-execution-v1",
          "task-id-v1",
          "automation-reschedule-v1",
          "file-pieces-v1",
          "reply-folders-v1",
          "workspace-running-v1",
          "kept-services-v1",
          "work-follows-main-computer-v1",
          "chat-tasks-v1",
          "agent-access-v1",
          "sign-in-consent-v1",
          "company-v1",
          "harness-update-v1",
          "automatic-engine-updates-v1",
          "ownerViewWindows",
          "browser-target-control-v1",
          "browser-backend-v1",
          "integration-app-finish-v1",
          "integration-app-return-port-v1",
          "browser-control-retarget-v1",
          "browser-search-suggestions-v1",
          "browser-sign-in-copy-status-v1",
          "browser-sign-in-copy-v1",
          "tab-reopen-v1",
          "tab-pins-v1",
          "tab-close-generation-v1",
          "page-by-tab-v1",
          "browser-profile-manage-v1",
        ].sort(),
      });
      await app.inject({
        headers: {
          [hostApiVersionHeader]: String(hostApiVersion),
          cookie: "opensteer_session=discard; __Host-opensteer.session=test",
          host: "opensteer.example",
          origin: "https://opensteer.example",
        },
        method: "GET",
        url: `/v1/realtime?opensteer_api_version=${hostApiVersion}`,
      });
      expect(authenticateSession).toHaveBeenCalledWith(
        expect.objectContaining({
          cookie: "__Host-opensteer.session=test",
          origin: "https://opensteer.example",
        }),
        { mutation: true },
      );
    } finally {
      await app.close();
    }
  });

  it("delivers tunnel credentials only to the process-capability executor, never an owner session", async () => {
    const session = testAuthenticatedSession(fixtureOwnerId);
    const connectCredential = vi.fn(async () => ({ tunnelToken: "private-connect-token" }));
    const capability = "process-capability".padEnd(43, "x");
    const app = await createHostServer({
      authenticator: {
        authenticateSession: async () => session,
        publicOrigin: personalDiscovery.document.canonicalOrigin,
        identity: { nativeOpenIdConfiguration: () => undefined },
      } as never,
      discovery: personalDiscovery,
      localBootstrap: {
        service: new LocalBootstrapService({
          publicUrl: new URL(personalDiscovery.document.canonicalOrigin),
          requireSetupCredential: true,
          setupToken: capability,
          store: {} as never,
          runners: {} as never,
        }),
      },
      personalRemoteAccess: {
        service: {
          administration: { close: () => {}, subscribe: () => () => {} },
          accountSessionExchangeEnabled: () => false,
          connectCredentialForExecutor: connectCredential,
        } as never,
      },
    } satisfies HostServerTestOverrides);
    try {
      for (const rotate of [false, true]) {
        const path = `connect-${rotate ? "rotate" : "provision"}`;
        const payload = {
          operationId: `cop_${crypto.randomUUID()}`,
          hostInstanceId: personalDiscovery.document.hostInstanceId,
          ...(rotate ? {} : { localOrigin: personalDiscovery.document.canonicalOrigin }),
        };
        for (const authorization of [
          "PersonalRemote stolen-owner-session",
          `Bearer ${"owner-session".padEnd(43, "x")}`,
        ]) {
          const publicResponse = await app.inject({
            method: "POST",
            url: `/v1/personal-remote-access/${path}`,
            headers: { authorization, [hostApiVersionHeader]: String(hostApiVersion) },
            payload,
          });
          expect(publicResponse.statusCode, publicResponse.body).toBe(404);
          expect(publicResponse.body).not.toContain("private-connect-token");
          const privateResponse = await app.inject({
            method: "POST",
            url: `/v1/personal-remote-access/executor/${path}`,
            headers: { authorization, [hostApiVersionHeader]: String(hostApiVersion) },
            payload,
          });
          expect(privateResponse.statusCode).toBe(403);
          expect(privateResponse.body).not.toContain("private-connect-token");
        }
        expect(connectCredential).toHaveBeenCalledTimes(Number(rotate));
        const local = await app.inject({
          method: "POST",
          url: `/v1/personal-remote-access/executor/${path}`,
          headers: {
            authorization: `Bearer ${capability}`,
            [hostApiVersionHeader]: String(hostApiVersion),
          },
          payload,
        });
        expect(local.statusCode, local.body).toBe(200);
        expect(local.json()).toEqual({ tunnelToken: "private-connect-token" });
      }
    } finally {
      await app.close();
    }
  });

  it("advertises exactly the optional features whose routes it registered", async () => {
    const app = await createHostServer({
      authenticator: {
        authenticateUser: async () => fixtureOwnerId,
        identity: {
          configuration: async () => ({ localPasswordEnabled: false, oidcProviders: [] }),
          nativeOAuthAuthorizationServerMetadata: () => async () => new Response(null),
          nativeOpenIdConfiguration: () => async () => new Response(null),
        },
        publicOrigin: "https://opensteer.example",
      } as never,
      discovery: testDiscovery,
      personalRemoteAccess: {
        service: {
          administration: { close: () => {}, subscribe: () => () => {} },
          accountSessionExchangeEnabled: () => true,
        } as never,
      },
      realtime: testRealtime(),
    } satisfies HostServerTestOverrides);
    try {
      const discovery = await app.inject({ method: "GET", url: "/.well-known/opensteer" });

      expect(inOrder(discovery.json())).toMatchObject({
        apiVersion: minimumServedApiVersion,
        currentApiVersion: hostApiVersion,
        capabilities: [
          "automatic-models-v1",
          "model-access-v1",
          "voice-run-v1",
          "thread-titles-v1",
          "message-origin-v1",
          "task-marks-v1",
          "task-family-v1",
          "transcript-deferred-work-v1",
          "workspace-v1",
          "screens-v1",
          "quiet-tasks-v1",
          "task-arrangement-v1",
          "task-groups-v1",
          "task-group-order-v1",
          "task-group-pins-v1",
          "usage-limit-recovery-v1",
          "ai-setup-v1",
          "mcp-servers-v1",
          "restore-resume-v1",
          "message-execution-v1",
          "task-id-v1",
          "automation-reschedule-v1",
          "file-pieces-v1",
          "reply-folders-v1",
          "workspace-running-v1",
          "kept-services-v1",
          "work-follows-main-computer-v1",
          "chat-tasks-v1",
          "agent-access-v1",
          "sign-in-consent-v1",
          "company-v1",
          "harness-update-v1",
          "automatic-engine-updates-v1",
          "ownerViewWindows",
          "browser-target-control-v1",
          "browser-backend-v1",
          "integration-app-finish-v1",
          "integration-app-return-port-v1",
          "browser-control-retarget-v1",
          "browser-search-suggestions-v1",
          "browser-sign-in-copy-status-v1",
          "browser-sign-in-copy-v1",
          "tab-reopen-v1",
          "tab-pins-v1",
          "tab-close-generation-v1",
          "page-by-tab-v1",
          "browser-profile-manage-v1",
          "native-oauth",
          "personal-session-header",
        ].sort(),
      });
    } finally {
      await app.close();
    }
  });
});

describe("rpc envelope", () => {
  const testIdentity = {
    announceSessionsEnded: vi.fn(),
    configuration: async () => ({ deployment: { kind: "hosted", name: "Test" } }),
    nativeOpenIdConfiguration: () => undefined,
  };

  function machinesServer(
    overrides: {
      readonly authenticateSession?: () => Promise<AuthenticatedSession>;
      readonly managedWorkspace?: HostServerTestOverrides["managedWorkspace"];
      readonly listPendingRunnerEnrollments?: OpensteerStore["listPendingRunnerEnrollments"];
      readonly listRunners?: OpensteerStore["listRunners"];
      readonly identityForEnvironment?: (environmentId: string) => unknown;
    } = {},
  ) {
    const ownerId = fixtureOwnerId;
    return createHostServer({
      ...(overrides.managedWorkspace ? { managedWorkspace: overrides.managedWorkspace } : {}),
      authenticator: {
        authenticateSession:
          overrides.authenticateSession ?? (async () => testAuthenticatedSession(ownerId)),
        identity: testIdentity,
      } as never,
      channels: { relay: {}, service: {} } as never,
      discovery: testDiscovery,
      runners: {
        identityForEnvironment: overrides.identityForEnvironment ?? (() => undefined),
        identityForRunner: () => undefined,
        isRunnerConnected: () => false,
        moduleReadiness: () => undefined,
      } as never,
      store: {
        countLiveThreadsByEnvironment: async () => new Map(),
        recordHarnessCatalogs: async () => [],
        database: personalFixture.database,
        stopKeptService: (input: Parameters<typeof stopKeptService>[1]) =>
          stopKeptService(personalFixture.database, input),
        listPendingRunnerEnrollments: overrides.listPendingRunnerEnrollments ?? (async () => []),
        listRunners: overrides.listRunners ?? (async () => ({ runners: [] })),
      } as never,
    } satisfies HostServerTestOverrides);
  }

  it("admits only an owner wake with an exact environment and a managed Home", async () => {
    const environmentId = createId("environment");
    const local = await machinesServer();
    try {
      const response = await injectRpcRequest(local, "machines.wakeWorkspace", { environmentId });
      expect(response.json()).toMatchObject({ ok: false, error: { code: "not_found" } });
    } finally {
      await local.close();
    }
    const request = vi.fn(async () => {});
    const authenticateSession = vi.fn(async () => testAuthenticatedSession(fixtureOwnerId));
    const app = await machinesServer({
      authenticateSession,
      managedWorkspace: { identify: async () => ({ environmentId, canWake: true }), request },
    });
    try {
      const ask = (extra = {}) =>
        injectRpcRequest(app, "machines.wakeWorkspace", { environmentId, ...extra });
      expect((await ask({ environmentId: "invalid" })).statusCode).toBe(400);
      authenticateSession.mockResolvedValueOnce(testAuthenticatedSession(createId("user")));
      expect((await ask()).statusCode).toBe(403);
      expect(request).not.toHaveBeenCalled();
      authenticateSession.mockClear();
      // A newer caller's extra field does not become part of the wake request.
      expect((await ask({ requestId: crypto.randomUUID() })).json()).toEqual({
        ok: true,
        data: {},
      });
      expect(request).toHaveBeenCalledExactlyOnceWith(
        fixtureOwnerId,
        environmentId,
        expect.any(AbortSignal),
      );
      // The Host also revalidates the session before releasing the response.
      expect(authenticateSession).toHaveBeenNthCalledWith(1, expect.anything(), { mutation: true });
      expect(authenticateSession.mock.invocationCallOrder[0]!).toBeLessThan(
        request.mock.invocationCallOrder[0]!,
      );
    } finally {
      await app.close();
    }
  });

  it("names what runs on the Cloud Computer's own Linux only while that is connected", async () => {
    const environmentId = createId("environment");
    const authenticateSession = vi.fn(async () => testAuthenticatedSession(fixtureOwnerId));
    const identityForEnvironment = vi.fn((_environmentId: string): unknown => ({
      capabilities: ["left-work-v1"],
    }));
    const managedWorkspace = {
      identify: async () => ({ environmentId, canWake: true }),
      request: async () => {},
    };
    const ask = async (overrides: Parameters<typeof machinesServer>[0]) => {
      const app = await machinesServer({ authenticateSession, ...overrides });
      try {
        return (await injectRpcRequest(app, "machines.workspaceRunning", {})).json();
      } finally {
        await app.close();
      }
    };
    const connected = { managedWorkspace, identityForEnvironment };
    expect(await ask(connected)).toEqual({ ok: true, data: { tasks: [] } });
    expect(identityForEnvironment).toHaveBeenCalledWith(environmentId);
    // Nobody can say it: it is away, or this Home has none, whatever its main computer runs.
    expect(await ask({ managedWorkspace })).toEqual({ ok: true, data: {} });
    expect(await ask({ identityForEnvironment })).toEqual({ ok: true, data: {} });
    // Nor can a computer that doesn't list what an agent detached. A list without it would read as
    // if nothing else ended.
    expect(
      await ask({ managedWorkspace, identityForEnvironment: () => ({ capabilities: [] }) }),
    ).toEqual({ ok: true, data: {} });
    authenticateSession.mockResolvedValue(testAuthenticatedSession(createId("user")));
    expect(await ask(connected)).toMatchObject({ ok: false });
  });

  it("lists what tasks set up as services to their owner alone, who can end one", async () => {
    const { database } = personalFixture;
    const environmentId = createId("environment");
    const threadId = createId("thread");
    await database
      .insertInto("executionEnvironments")
      .values({
        id: environmentId,
        name: "Linux",
        kind: "managed",
        runnerId: null,
        capabilities: sql`'[]'::jsonb`,
        createdAt: new Date(),
      })
      .execute();
    const service = { name: "site.service", threadId, label: "node in ~/site, port 3000" };
    await keepServices(database, [environmentId], { environmentId, services: [service] });
    const authenticateSession = vi.fn(async () => testAuthenticatedSession(fixtureOwnerId));
    const app = await machinesServer({
      authenticateSession,
      identityForEnvironment: () => ({ capabilities: ["left-work-v1", "kept-services-v1"] }),
      managedWorkspace: {
        identify: async () => ({ environmentId, canWake: true }),
        request: async () => {},
      },
    });
    const list = async () => (await injectRpcRequest(app, "machines.services.list", {})).json();
    const stop = async (name: string) =>
      (
        await injectRpcRequest(app, "commands.dispatch", {
          type: "machine.service.stop",
          idempotencyKey: crypto.randomUUID(),
          environmentId,
          threadId,
          name,
        })
      ).json();
    try {
      const shown = { ...service, environmentId, runnerId: null, title: null };
      expect(await list()).toEqual({ ok: true, data: { services: [shown] } });
      // Linux starting again ends it as well.
      expect((await injectRpcRequest(app, "machines.workspaceRunning", {})).json()).toMatchObject({
        data: { tasks: [], services: [{ name: service.name, label: service.label }] },
      });
      authenticateSession.mockResolvedValue(testAuthenticatedSession(createId("user")));
      expect(await list()).toMatchObject({ ok: false });
      expect(await stop(service.name)).toMatchObject({ ok: false });
      authenticateSession.mockResolvedValue(testAuthenticatedSession(fixtureOwnerId));
      expect(await list()).toEqual({ ok: true, data: { services: [shown] } });
      expect(await stop("other.service")).toMatchObject({ ok: true });
      expect(await list()).toEqual({ ok: true, data: { services: [shown] } });
      expect(await stop(service.name)).toMatchObject({ ok: true });
      // Its computer's next list says when it has ended.
      expect(await list()).toEqual({
        ok: true,
        data: { services: [{ ...shown, stopping: true }] },
      });
    } finally {
      await app.close();
      await database.deleteFrom("executionEnvironments").where("id", "=", environmentId).execute();
    }
  });

  it("refuses an unauthenticated call inside the envelope the client parses", async () => {
    const app = await machinesServer({
      authenticateSession: async () => {
        throw new OpensteerError({ code: "unauthorized", message: "Authentication required" });
      },
    });
    try {
      const response = await injectRpcRequest(app, "machines.list", {});
      expect(response.statusCode).toBe(401);
      expect(response.json()).toEqual({
        error: { code: "unauthorized", message: "Authentication required", retryable: false },
        ok: false,
      });
      expect(response.headers["cache-control"]).toBe("no-store");
    } finally {
      await app.close();
    }
  });

  it("refuses a caller on another protocol epoch before it authenticates or dispatches", async () => {
    const authenticateSession = vi.fn(async () => testAuthenticatedSession(fixtureOwnerId));
    const listRunners = vi.fn(async () => ({ nextCursor: null, runners: [] as const }));
    const app = await machinesServer({ authenticateSession, listRunners });
    try {
      // Every version below the window; the window itself is served.
      for (const legacyHostApiVersion of Array.from(
        { length: minimumServedApiVersion - 1 },
        (_, index) => index + 1,
      )) {
        const legacyEpoch = await injectRpcRequest(
          app,
          "machines.list",
          {},
          { [hostApiVersionHeader]: String(legacyHostApiVersion) },
        );
        expect(legacyEpoch.statusCode).toBe(400);
        expect(legacyEpoch.json()).toMatchObject({
          error: { code: "bad_request", reason: "unsupported-version", retryable: false },
          ok: false,
        });
      }

      const wrongVersion = await injectRpcRequest(
        app,
        "machines.list",
        {},
        { [hostApiVersionHeader]: String(hostApiVersion + 1) },
      );
      expect(wrongVersion.statusCode).toBe(400);
      expect(wrongVersion.json()).toMatchObject({
        error: { code: "bad_request", reason: "unsupported-version", retryable: false },
        ok: false,
      });

      // A caller that states no epoch is a client from before negotiation, and
      // gets the same answer rather than a silent pass.
      const noVersion = await app.inject({
        method: "GET",
        url: `/v1/rpc/machines.list?input=${encodeURIComponent("{}")}`,
      });
      expect(noVersion.statusCode).toBe(400);
      expect(noVersion.json()).toMatchObject({
        error: { code: "bad_request", reason: "unsupported-version" },
        ok: false,
      });

      expect(authenticateSession).not.toHaveBeenCalled();
      expect(listRunners).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it("serves a newer app's call without the field this Home does not know", async () => {
    const listRunners = vi.fn(async () => ({ nextCursor: null, runners: [] as const }));
    const app = await machinesServer({ listRunners });
    try {
      const response = await injectRpcRequest(app, "machines.list", {
        futureClientField: true,
      });
      expect(response.statusCode, response.body).toBe(200);
      expect(rpcData(response)).toEqual({ machines: [] });
      expect(listRunners).toHaveBeenCalled();
      expect(JSON.stringify(listRunners.mock.calls)).not.toContain("futureClientField");
    } finally {
      await app.close();
    }
  });

  it("keeps an unexpected failure's own words out of the response", async () => {
    const app = await machinesServer({
      listRunners: async () => {
        throw new Error("postgres://opensteer:hunter2@db.internal/opensteer");
      },
    });
    try {
      const response = await injectRpcRequest(app, "machines.list", {});
      expect(response.statusCode).toBe(500);
      expect(response.json()).toEqual({
        error: { code: "internal", message: "Internal server error", retryable: false },
        ok: false,
      });
      expect(response.body).not.toContain("hunter2");
    } finally {
      await app.close();
    }
  });

  it("answers a request it cannot read as invalid-request, through its own HTTP mapping", async () => {
    const app = await machinesServer();
    try {
      // A body the declared schema refuses: a person's app never draws what follows.
      const response = await injectRpcRequest(app, "personal.readiness.get", { kind: "unknown" });
      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({
        error: { code: "bad_request", reason: "invalid-request", retryable: false },
        ok: false,
      });
      expect(response.json().error.message).toMatch(/^Request is invalid: /u);
    } finally {
      await app.close();
    }
  });

  it("forbids storing a per-user read", async () => {
    const app = await machinesServer();
    try {
      const response = await injectRpcRequest(app, "machines.list", {});
      expect(response.statusCode).toBe(200);
      expect(response.headers["cache-control"]).toBe("no-store");
    } finally {
      await app.close();
    }
  });

  it("lets a signed-in member list only their own computers and pending additions", async () => {
    const ownerId = fixtureOwnerId;
    const session = {
      ...testAuthenticatedSession(ownerId),
      user: testAuthenticatedSession(ownerId).user,
    };
    const listRunners = vi.fn(async () => ({ nextCursor: null, runners: [] as const }));
    const listPendingRunnerEnrollments = vi.fn(async () => [
      {
        deviceProfile: null,
        allowedModules: ["agents"] as const,
        expiresAt: new Date("2026-08-12T00:10:00.000Z"),
        id: "ren_pending",
        name: "Office computer",
        ownerKind: "user" as const,
        runnerKind: "local" as const,
      },
    ]);
    const app = await machinesServer({
      authenticateSession: async () => session,
      listPendingRunnerEnrollments,
      listRunners,
    });
    try {
      const response = await injectRpcRequest(app, "machines.list", {});
      expect(response.statusCode, response.body).toBe(200);
      expect(rpcData(response)).toMatchObject({
        machines: [
          {
            expiresAt: "2026-08-12T00:10:00.000Z",
            name: "Office computer",
            ownership: "mine",
            status: "pending",
          },
        ],
      });
      expect(listRunners).toHaveBeenCalledWith({
        includeDeployment: true,
        includeOtherOwners: true,
        limit: 100,
        ownerId,
      });
      expect(listPendingRunnerEnrollments).toHaveBeenCalledWith({
        includeDeployment: true,
        limit: 100,
        ownerId,
      });
    } finally {
      await app.close();
    }
  });

  it("lets owners revoke their own computer without deployment administration", async () => {
    const ownerId = fixtureOwnerId;
    const session = {
      ...testAuthenticatedSession(ownerId),
      user: testAuthenticatedSession(ownerId).user,
    };
    const runnerId = createId("runner");
    const removeDevice = vi.fn(async () => ({
      removedDeviceIds: [],
      detachedDeviceBindings: [],
      endedSessionIds: [],
      cancelledRequestIds: [],
      closedBrowserSessions: [],
      deletedBrowserProfiles: [],
      events: [],
      requestEvents: [],
      revokedComputerConnectionIds: [],
      revokedRunnerIds: [runnerId],
    }));
    const revokeLiveRunner = vi.fn(async () => undefined);
    const app = await createHostServer({
      authenticator: {
        authenticateSession: async () => session,
        identity: testIdentity,
      } as never,
      discovery: testDiscovery,
      channels: { relay: { forget: vi.fn() }, service: {} } as never,
      browser: { abandonSession: vi.fn(), profilesRemoved: vi.fn(async () => undefined) } as never,
      runners: { revoke: revokeLiveRunner } as never,
      store: { removeDevice } as never,
    });
    try {
      const response = await injectRpcRequest(app, "commands.dispatch", {
        idempotencyKey: "member-revokes-own-computer",
        machineId: runnerId,
        type: "machine.revoke",
      });
      expect(response.statusCode, response.body).toBe(200);
      expect(removeDevice).toHaveBeenCalledWith(runnerId, ownerId, {
        administration: undefined,
      });
      expect(revokeLiveRunner).toHaveBeenCalledWith(runnerId);
    } finally {
      await app.close();
    }
  });

  it("tells the person's other devices when a connected agent is approved or revoked", async () => {
    const ownerId = fixtureOwnerId;
    const connectionId = `mcn_${crypto.randomUUID()}`;
    const revoke = vi.fn(async () => undefined);
    const decide = vi.fn(async () => ({
      type: "connection.authorize" as const,
      completionPath: "/oauth/mcp/complete?request=r",
    }));
    const publishConnectionsChanged = vi.fn();
    const app = await createHostServer({
      authenticator: { authenticateUser: async () => ownerId, identity: testIdentity } as never,
      connections: { close: () => undefined, decide, store: { revoke } } as never,
      discovery: testDiscovery,
      realtime: { broadcast: () => undefined, publishConnectionsChanged } as never,
    });
    try {
      const revoked = await injectRpcRequest(app, "commands.dispatch", {
        connectionId,
        idempotencyKey: "revoke-agent",
        type: "connection.revoke",
      });
      expect(revoked.statusCode, revoked.body).toBe(200);
      expect(revoke).toHaveBeenCalledWith(ownerId, connectionId, { dismissNotices: true });
      expect(publishConnectionsChanged).toHaveBeenCalledExactlyOnceWith(ownerId);
      const approved = await injectRpcRequest(app, "commands.dispatch", {
        decision: allowWith(everythingAgentGrant, { accessMode: "auto" }),
        idempotencyKey: "approve-agent",
        requestId: "r".repeat(43),
        type: "connection.authorize",
      });
      expect(approved.statusCode, approved.body).toBe(200);
      expect(publishConnectionsChanged).toHaveBeenCalledTimes(2);
      expect(publishConnectionsChanged).toHaveBeenLastCalledWith(ownerId);
    } finally {
      await app.close();
    }
  });

  it("surfaces the refusal to retire the computer a Personal Deployment runs on", async () => {
    const ownerId = fixtureOwnerId;
    const runnerId = createId("runner");
    const removeDevice = vi.fn(async () => {
      throw new OpensteerError({
        code: "forbidden",
        message: "Your agents run on this computer, so it can’t be removed.",
      });
    });
    const revokeLiveRunner = vi.fn(async () => undefined);
    const app = await createHostServer({
      authenticator: {
        authenticateSession: async () => testAuthenticatedSession(ownerId),
        identity: testIdentity,
      } as never,
      discovery: testDiscovery,
      channels: { relay: { forget: vi.fn() }, service: {} } as never,
      browser: { abandonSession: vi.fn() } as never,
      runners: { revoke: revokeLiveRunner } as never,
      store: { removeDevice } as never,
    });
    try {
      const response = await injectRpcRequest(app, "commands.dispatch", {
        idempotencyKey: "administrator-revokes-personal-main",
        machineId: runnerId,
        type: "machine.revoke",
      });
      expect(response.statusCode).toBe(403);
      expect(response.json()).toMatchObject({
        error: { message: "Your agents run on this computer, so it can’t be removed." },
      });
      // Nothing live is torn down when the durable refusal stands.
      expect(revokeLiveRunner).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it("shows a computer's access with its live byte totals and whether owner reach is real", async () => {
    const ownerId = fixtureOwnerId;
    const withShell = createId("runner");
    const withoutShell = createId("runner");
    const sessionId = ShellSessionIdSchema.parse(`shs_${globalThis.crypto.randomUUID()}`);
    const runnerRow = (id: RunnerId, shell: boolean) => ({
      accessPolicy: { commands: true, forwarding: false, reach: "owner", shares: [] },
      accessRules: { preset: "ask", files: "allow", kept: {} },
      accessPolicyRevision: 3,
      // The grant, which a row reports whether or not the computer is
      // advertising the module right now.
      allowedModules: shell ? ["agents", "shell"] : ["agents"],
      enrollmentId: `ren_${id}`,
      environmentIds: [],
      id,
      kind: "local" as const,
      lastSeenAt: null,
      moduleDescriptors: shell
        ? { shell: { hostPublicKey: `ssh-ed25519 ${"A".repeat(68)}`, platform: "linux" } }
        : {},
      name: shell ? "example-mac" : "old-mac",
      ownerKind: "user" as const,
      ownerUserId: ownerId,
      revokedAt: null,
    });
    const app = await createHostServer({
      authenticator: {
        authenticateSession: async () => testAuthenticatedSession(ownerId),
        identity: testIdentity,
      } as never,
      channels: { relay: {}, service: {} } as never,
      discovery: testDiscovery,
      shellControl: {
        ...unroutedShellControlStream,
        liveSessionBytes: () => new Map([[sessionId, { bytesIn: 4_096, bytesOut: 512 }]]),
      } as never,
      store: {
        effectiveMachineOwners: async () =>
          new Map(
            [withShell, withoutShell].map((id) => [
              id,
              { effectiveOwner: ownerId, ownerKind: "user" },
            ]),
          ),
        listActiveShellSessions: async (runnerId: RunnerId) =>
          runnerId === withShell
            ? [
                {
                  bytesIn: 0,
                  bytesOut: 0,
                  callerMachineName: "cloud-1",
                  id: sessionId,
                  requestedBy: ownerId,
                  runId: createId("run"),
                  startedAt: new Date().toISOString(),
                  threadId: createId("thread"),
                  threadTitle: "Fix the deploy",
                },
              ]
            : [],
        listRunners: async () => ({
          nextCursor: null,
          runners: [runnerRow(withShell, true), runnerRow(withoutShell, false)],
        }),
      } as never,
    });
    try {
      const response = await injectRpcRequest(app, "machines.list", {});

      expect(response.statusCode, response.body).toBe(200);
      const machines = (rpcData(response) as { machines: { id: string; access: unknown }[] })
        .machines;
      expect(machines.find((machine) => machine.id === withShell)?.access).toMatchObject({
        // The row stores zeroes until the session ends; what it has actually
        // moved is only known to the hub.
        activeSessions: [{ bytesIn: 4_096, bytesOut: 512, id: sessionId }],
        ownerReachAvailable: true,
        preset: "ask",
        revision: 3,
      });
      const old = machines.find((machine) => machine.id === withoutShell) as unknown as {
        readonly capabilities: readonly { readonly id: string }[];
      };
      expect(old).toMatchObject({
        access: { activeSessions: [], ownerReachAvailable: true, revision: 3 },
      });
      // A computer that does not report Files has no entry for it.
      expect(old.capabilities.map(({ id }) => id)).not.toContain("files");
    } finally {
      await app.close();
    }
  });

  it.each([
    ["hosting computer", "personal", "deployment", "main", "administrator", true],
    ["attached computer", "personal", "user", "local", "administrator", true],
  ] as const)(
    "projects apps for the %s according to effective ownership",
    async (_label, deploymentKind, ownerKind, runnerKind, instanceRole, expected) => {
      const viewerId = fixtureOwnerId;
      const otherOwnerId = fixtureOwnerId;
      const runnerId = createId("runner");
      const apps = [
        {
          definitionId: "apple-messages",
          operations: [
            {
              operation: "query_messages",
              detail: "Messages needs Full access.",
              remedy: "full-disk-access" as const,
              state: "permission-required" as const,
            },
            {
              operation: "export_attachment",
              detail: "Messages needs Full access.",
              remedy: "full-disk-access" as const,
              state: "permission-required" as const,
            },
            {
              operation: "send_message",
              detail: "Messages needs Full access.",
              remedy: "full-disk-access" as const,
              state: "permission-required" as const,
            },
          ],
        },
      ];
      const session = testAuthenticatedSession(viewerId);
      const app = await createHostServer({
        authenticator: {
          authenticateSession: async () => ({
            ...session,
            user: { ...session.user, instanceRole },
          }),
          identity: testIdentity,
        } as never,
        computerApps: {
          displayStream: vi.fn(() => null),
          captureSupported: vi.fn(() => false),
          status: vi.fn(() => apps),
        } as never,
        discovery: deploymentKind === "personal" ? personalDiscovery : testDiscovery,
        store: {
          effectiveMachineOwners: async () =>
            new Map([
              [
                runnerId,
                {
                  effectiveOwner: viewerId,
                  ownerKind,
                },
              ],
            ]),
          listRunners: async () => ({
            nextCursor: null,
            runners: [
              {
                accessPolicy: { commands: false, forwarding: false, reach: "nobody", shares: [] },
                accessRules: { preset: "ask", kept: {} },
                accessPolicyRevision: 1,
                allowedModules: ["integrations"],
                enrollmentId: `ren_${runnerId}`,
                environmentIds: [],
                id: runnerId,
                kind: runnerKind,
                lastSeenAt: null,
                moduleDescriptors: { integrations: { platform: "darwin" } },
                name: "Studio Mac",
                ownerKind,
                ownerUserId: ownerKind === "user" ? otherOwnerId : null,
                revokedAt: null,
              },
            ],
          }),
        } as never,
      });
      try {
        const response = await injectRpcRequest(app, "machines.list", {});
        expect(response.statusCode, response.body).toBe(200);
        const machines = (
          rpcData(response) as {
            machines: { apps: unknown; id: string }[];
          }
        ).machines;
        const machine = machines.find((candidate) => candidate.id === runnerId);
        expect(machine?.apps).toEqual(expected ? apps : null);
        expect(machine).not.toHaveProperty("tabOpenedAt");
      } finally {
        await app.close();
      }
    },
  );

  it("claims the revoked reason between the durable write and the stream teardown", async () => {
    const ownerId = fixtureOwnerId;
    const runnerId = createId("runner");
    const order: string[] = [];
    const shellControl = {
      ...unroutedShellControlStream,
      endMachineSessions: vi.fn(async (_runnerId: RunnerId, reason: string) => {
        order.push(`sessions:${reason}`);
      }),
      withMachineAdmission: vi.fn(async (_runnerId: RunnerId, task: () => Promise<unknown>) =>
        task(),
      ),
    };
    const computerApps = {
      detachRunner: vi.fn(() => {
        order.push("apps-stream");
      }),
      withRunnerAdmission: vi.fn(async (_runnerId: RunnerId, task: () => Promise<unknown>) => {
        order.push("apps-admission");
        return task();
      }),
    };
    const app = await createHostServer({
      authenticator: {
        authenticateSession: async () => testAuthenticatedSession(ownerId),
        identity: testIdentity,
      } as never,
      browser: { abandonSession: vi.fn(), profilesRemoved: vi.fn(async () => undefined) } as never,
      channels: { relay: { forget: () => order.push("relay") }, service: {} } as never,
      computerApps: computerApps as never,
      discovery: testDiscovery,
      runners: {
        revoke: vi.fn(async () => {
          order.push("stream");
        }),
      } as never,
      shellControl: shellControl as never,
      store: {
        removeDevice: vi.fn(async () => {
          order.push("durable");
          return {
            removedDeviceIds: [],
            detachedDeviceBindings: [],
            endedSessionIds: [],
            cancelledRequestIds: [],
            closedBrowserSessions: [],
            deletedBrowserProfiles: [],
            events: [],
            requestEvents: [],
            revokedComputerConnectionIds: [],
            revokedRunnerIds: [runnerId],
          };
        }),
      } as never,
    });
    try {
      const response = await injectRpcRequest(app, "commands.dispatch", {
        idempotencyKey: "revoke-records-revocation",
        machineId: runnerId,
        type: "machine.revoke",
      });

      expect(response.statusCode, response.body).toBe(200);
      // The sessions are claimed as revoked before the stream is torn down, so
      // the generic loss hook cannot record them as a disconnection first.
      expect(order).toEqual([
        "apps-admission",
        "durable",
        "sessions:machine-revoked",
        "stream",
        "relay",
        "apps-stream",
      ]);
      expect(shellControl.withMachineAdmission).toHaveBeenCalledWith(
        runnerId,
        expect.any(Function),
      );
      expect(computerApps.withRunnerAdmission).toHaveBeenCalledWith(runnerId, expect.any(Function));
    } finally {
      await app.close();
    }
  });

  it("carries the idempotency key of a stopped shell session into its recorded result", async () => {
    const ownerId = fixtureOwnerId;
    const runnerId = createId("runner");
    const sessionId = ShellSessionIdSchema.parse(`shs_${globalThis.crypto.randomUUID()}`);
    const end = vi.fn(async () => ({ ended: true }));
    const app = await createHostServer({
      authenticator: {
        authenticateSession: async () => testAuthenticatedSession(ownerId),
        identity: testIdentity,
      } as never,
      discovery: testDiscovery,
      shellControl: { ...unroutedShellControlStream, end } as never,
      store: {
        effectiveMachineOwner: async () => ({ effectiveOwner: ownerId, ownerKind: "user" }),
        getShellSession: async () => ({ id: sessionId, runnerId }),
      } as never,
    });
    try {
      const stopped = await injectRpcRequest(app, "commands.dispatch", {
        idempotencyKey: "stop-session-key",
        sessionId,
        type: "machine.access.session.stop",
      });
      expect(stopped.statusCode, stopped.body).toBe(200);
      expect(end).toHaveBeenCalledWith(sessionId, "stopped-by-owner", {
        idempotency: { key: "stop-session-key", requestedBy: ownerId },
      });
    } finally {
      await app.close();
    }
  });

  it("repeats the consent endpoint's own refusal instead of a generic rejection", async () => {
    const app = await createHostServer({
      authenticator: {
        identity: {
          ...testIdentity,
          handleNativeOAuthRequest: async () =>
            new Response(JSON.stringify({ message: "Consent request has expired" }), {
              headers: { "content-type": "application/json" },
              status: 401,
            }),
        },
        publicOrigin: "https://opensteer.example",
        requireExactOrigin: () => undefined,
      } as never,
      discovery: testDiscovery,
    } satisfies HostServerTestOverrides);
    try {
      const refused = await injectRpcRequest(app, "auth.native.complete", {
        accept: true,
        oauthQuery: "client_id=opensteer-desktop",
      });
      expect(refused.statusCode).toBe(401);
      expect(refused.json()).toMatchObject({
        error: { code: "unauthorized", message: "Consent request has expired" },
        ok: false,
      });
    } finally {
      await app.close();
    }
  });

  it("allows header session revocation and protects cookie mutations", async () => {
    const session = testAuthenticatedSession(fixtureOwnerId);
    const revokeDeviceSession = vi.fn(async (input: { sessionId: string }) => ({
      runnerId: null,
      removed: null,
      endedSessionIds: [input.sessionId],
    }));
    const authenticator = new HostAuthenticator({
      identity: {
        ...testIdentity,
        authenticateNativeAccessToken: async () => ({
          absoluteExpiresAt: new Date(session.absoluteExpiresAt),
          application: "desktop",
          clientId: "opensteer-desktop",
          createdAt: new Date(session.createdAt),
          expiresAt: new Date(session.expiresAt),
          sessionId: session.id,
          subject: session.user.id,
        }),
        requireSession: async () => session,
        userSessionProfile: async () => session.user,
      } as never,
      publicUrl: new URL("https://opensteer.example"),
    });
    const app = await createHostServer(
      hostServerTestDependencies({
        authenticator,
        discovery: testDiscovery,
        store: { revokeDeviceSession } as never,
      }),
    );
    const command = {
      idempotencyKey: "revoke-a-session",
      sessionId: createId("authSession"),
      type: "session.revoke",
    };
    try {
      // A native access token authenticates without ever meeting the origin
      // comparison, which is exactly the caller this gate exists for.
      const bearer = await injectRpcRequest(app, "commands.dispatch", command, {
        authorization: "Bearer header.payload.signature",
      });
      expect(bearer.statusCode, bearer.body).toBe(200);
      const hostile = await injectRpcRequest(app, "commands.dispatch", command, {
        cookie: "opensteer.session=test",
        origin: "https://hostile.example",
      });
      expect(hostile.statusCode).toBe(403);
      expect(revokeDeviceSession).toHaveBeenCalledOnce();

      const fromBrowser = await injectRpcRequest(app, "commands.dispatch", command, {
        cookie: "opensteer.session=test",
        origin: "https://opensteer.example",
      });
      expect(fromBrowser.statusCode, fromBrowser.body).toBe(200);
      expect(revokeDeviceSession).toHaveBeenCalledWith(
        expect.objectContaining({ sessionId: command.sessionId, userId: session.user.id }),
      );
    } finally {
      await app.close();
    }
  });

  it("lets a header credential end its own session without a browser origin", async () => {
    const session = testAuthenticatedSession(fixtureOwnerId);
    const revokeDeviceSession = vi.fn(async (input: { sessionId: string }) => ({
      runnerId: null,
      removed: null,
      endedSessionIds: [input.sessionId],
    }));
    const authenticator = new HostAuthenticator({
      identity: {
        ...testIdentity,
        authenticateNativeAccessToken: async () => ({
          absoluteExpiresAt: new Date(session.absoluteExpiresAt),
          application: "mobile",
          clientId: "opensteer-mobile",
          createdAt: new Date(session.createdAt),
          expiresAt: new Date(session.expiresAt),
          sessionId: session.id,
          subject: session.user.id,
        }),
        requireSession: async () => session,
        userSessionProfile: async () => session.user,
      } as never,
      publicUrl: new URL("https://opensteer.example"),
    });
    const app = await createHostServer(
      hostServerTestDependencies({
        authenticator,
        discovery: testDiscovery,
        store: { revokeDeviceSession } as never,
      }),
    );
    try {
      // A phone has no page and therefore no Origin to send. Holding this to
      // one would make signing out of a deployment impossible from a phone.
      const own = await injectRpcRequest(
        app,
        "commands.dispatch",
        {
          idempotencyKey: "revoke-my-own-session",
          sessionId: session.id,
          type: "session.revoke",
        },
        { authorization: "Bearer header.payload.signature" },
      );

      expect(own.statusCode, own.body).toBe(200);
      expect(revokeDeviceSession).toHaveBeenCalledWith(
        expect.objectContaining({ sessionId: session.id, userId: session.user.id }),
      );
    } finally {
      await app.close();
    }
  });

  it("lets a Personal remote session end itself, which is how a phone signs out", async () => {
    const session = testAuthenticatedSession(fixtureOwnerId);
    const revokeDeviceSession = vi.fn(async (input: { sessionId: string }) => ({
      runnerId: null,
      removed: null,
      endedSessionIds: [input.sessionId],
    }));
    const authenticator = new HostAuthenticator({
      identity: { ...testIdentity, requireSession: async () => session } as never,
      personalRemote: {
        authenticateRemoteCredential: async () => session,
        authenticateRemoteSession: async () => null,
      },
      publicUrl: new URL("https://opensteer.example"),
    });
    const app = await createHostServer(
      hostServerTestDependencies({
        authenticator,
        discovery: testDiscovery,
        store: { revokeDeviceSession } as never,
      }),
    );
    try {
      const own = await injectRpcRequest(
        app,
        "commands.dispatch",
        {
          idempotencyKey: "revoke-my-own-personal-session",
          sessionId: session.id,
          type: "session.revoke",
        },
        {
          authorization: `${personalRemoteAuthorizationScheme} ${"a".repeat(43)}.${"b".repeat(43)}=`,
        },
      );

      expect(own.statusCode, own.body).toBe(200);
      expect(revokeDeviceSession).toHaveBeenCalledWith(
        expect.objectContaining({ sessionId: session.id, userId: session.user.id }),
      );
    } finally {
      await app.close();
    }
  });

  it("allows a header credential to request removal of another session owned by its user", async () => {
    const session = testAuthenticatedSession(fixtureOwnerId);
    const revokeDeviceSession = vi.fn(async (input: { sessionId: string }) => ({
      runnerId: null,
      removed: null,
      endedSessionIds: [input.sessionId],
    }));
    const authenticator = new HostAuthenticator({
      identity: {
        ...testIdentity,
        authenticateNativeAccessToken: async () => ({
          absoluteExpiresAt: new Date(session.absoluteExpiresAt),
          application: "mobile",
          clientId: "opensteer-mobile",
          createdAt: new Date(session.createdAt),
          expiresAt: new Date(session.expiresAt),
          sessionId: session.id,
          subject: session.user.id,
        }),
        requireSession: async () => session,
        userSessionProfile: async () => session.user,
      } as never,
      publicUrl: new URL("https://opensteer.example"),
    });
    const app = await createHostServer(
      hostServerTestDependencies({
        authenticator,
        discovery: testDiscovery,
        store: { revokeDeviceSession } as never,
      }),
    );
    try {
      const other = await injectRpcRequest(
        app,
        "commands.dispatch",
        {
          idempotencyKey: "revoke-another-session",
          sessionId: createId("authSession"),
          type: "session.revoke",
        },
        { authorization: "Bearer header.payload.signature" },
      );

      // Signing this device out is one thing; ending another device's access
      // is the owner's move and still wants the owner's browser.
      expect(other.statusCode, other.body).toBe(200);
      expect(revokeDeviceSession).toHaveBeenCalledOnce();
    } finally {
      await app.close();
    }
  });

  it("lets a Personal remote session stop a live app session from wherever it is", async () => {
    const session = testAuthenticatedSession(fixtureOwnerId);
    const authenticator = new HostAuthenticator({
      identity: { ...testIdentity, requireSession: async () => session } as never,
      personalRemote: {
        authenticateRemoteCredential: async () => session,
        authenticateRemoteSession: async () => null,
      },
      publicUrl: new URL("http://127.0.0.1:43101"),
    });
    const stopComputerUseSession = vi.fn(async () => undefined);
    const app = await createHostServer(
      hostServerTestDependencies({
        authenticator,
        discovery: testDiscovery,
        integrations: {
          authAttempts: {} as never,
          continuations: {} as never,
          devices: { appResolver: { stopComputerUseSession } } as never,
          settings: {} as never,
          skills: {} as never,
        },
      }),
    );
    try {
      const sessionId = "cus_00000000-0000-4000-8000-000000000001";
      const stopped = await injectRpcRequest(
        app,
        "commands.dispatch",
        { idempotencyKey: "remote-stop", sessionId, type: "computer.session.stop" },
        // A remote session arrives on its signed route, never on the canonical
        // loopback origin, so that route is the only origin it can honestly state.
        {
          authorization: `${personalRemoteAuthorizationScheme} ${"a".repeat(43)}.${"b".repeat(43)}=`,
          origin: "https://personal.route.example",
        },
      );
      expect(stopped.statusCode, stopped.body).toBe(200);
      expect(stopComputerUseSession).toHaveBeenCalledWith({
        actorUserId: session.user.id,
        sessionId,
      });
    } finally {
      await app.close();
    }
  });
});

/*
 * Where a phone reaches this Deployment, read without minting. Failure modes:
 * an anonymous caller learns the route; a Personal Deployment hands out its
 * loopback canonical origin, which no phone can reach, or answers with remote
 * access off instead of refusing by reason; a server answers anything but its
 * canonical origin, or an origin no phone may dial; the phone is told an
 * address, or nothing, to call a Deployment that has a name — and an unnamed
 * one is called anything but the address its own Settings page shows.
 */
describe("Agent Phone pairing target", () => {
  async function targetServer(input: {
    readonly authenticated?: boolean;
    readonly canonicalOrigin?: string;
    readonly deploymentName?: string | null;
    readonly personalRoute?: string | null;
  }) {
    const ownerId = fixtureOwnerId;
    const document = {
      ...(input.personalRoute === undefined ? testDiscovery : personalDiscovery).document,
      ...(input.canonicalOrigin ? { canonicalOrigin: input.canonicalOrigin } : {}),
    };
    const accessRoute = vi.fn(async () =>
      input.personalRoute ? { document: { route: { origin: input.personalRoute } } } : null,
    );
    const app = await createHostServer({
      authenticator: {
        authenticateSession: async () => {
          if (input.authenticated === false) {
            throw new OpensteerError({ code: "unauthorized", message: "Authentication required" });
          }
          return testAuthenticatedSession(ownerId);
        },
        identity: {
          configuration: async () => ({
            deployment: {
              kind: "hosted",
              name: input.deploymentName === undefined ? "Test" : input.deploymentName,
            },
          }),
          nativeOpenIdConfiguration: () => undefined,
        },
      } as never,
      discovery: signHostDiscovery(testDiscoveryKeys, document),
      ...(input.personalRoute === undefined
        ? {}
        : {
            personalRemoteAccess: {
              service: {
                administration: { close: () => {}, subscribe: () => () => {} },
                accessRoute,
                accountSessionExchangeEnabled: () => false,
              } as never,
            },
          }),
    } satisfies HostServerTestOverrides);
    return { accessRoute, app };
  }

  it("answers a Personal Deployment's live route, never its loopback origin", async () => {
    const { accessRoute, app } = await targetServer({
      deploymentName: "Mac mini",
      personalRoute: "https://mac.route.example",
    });
    try {
      const response = await injectRpcRequest(app, "agentPhone.target.get", {});
      expect(rpcData(response)).toMatchObject({
        deploymentName: "Mac mini",
        hostUrl: "https://mac.route.example",
      });
      expect(accessRoute).toHaveBeenCalledTimes(1);
    } finally {
      await app.close();
    }
  });

  it("refuses by reason while a Personal Deployment's remote access is off", async () => {
    const { app } = await targetServer({ personalRoute: null });
    try {
      const response = await injectRpcRequest(app, "agentPhone.target.get", {});
      expect(response.statusCode).toBe(403);
      expect(response.json()).toMatchObject({
        error: { code: "forbidden", reason: "personal-remote-access-off" },
        ok: false,
      });
    } finally {
      await app.close();
    }
  });

  it("refuses an origin no phone may dial, and an anonymous caller", async () => {
    const plain = await targetServer({ canonicalOrigin: "http://opensteer.example" });
    try {
      const response = await injectRpcRequest(plain.app, "agentPhone.target.get", {});
      expect(response.statusCode).toBe(409);
      expect(rpcError(response).message).toBe(
        "A phone reaches Opensteer only over HTTPS, and this Deployment is at http://opensteer.example.",
      );
    } finally {
      await plain.app.close();
    }
    const anonymous = await targetServer({ authenticated: false });
    try {
      const response = await injectRpcRequest(anonymous.app, "agentPhone.target.get", {});
      expect(response.statusCode).toBe(401);
    } finally {
      await anonymous.app.close();
    }
  });
});

describe("Request routes", () => {
  it("seals a live form response and queues the one Runner control command", async () => {
    const ownerId = fixtureOwnerId;
    const request = pendingRequestFixture("harness.input");
    const sendControl = vi.fn(async () => ({
      commandId: createId("command"),
      wasDuplicate: false,
    }));
    const seal = vi.fn(async () => ({ envelope: Buffer.from("encrypted"), keyVersion: 3 }));
    const app = await requestRouteServer({
      ownerId,
      request,
      requestResponseVault: {
        fingerprint: vi.fn(async () => "hmac-sha256-v1:3:fingerprint"),
        open: vi.fn(),
        seal,
      },
      sendControl,
    });
    const responseBody = {
      response: { answers: { password: ["only-in-the-sealed-envelope"] }, kind: "form" },
    } as const;
    try {
      const response = await injectRpcRequest(app, "commands.dispatch", {
        idempotencyKey: "resolve-secret-request",
        expectedRevision: "1",
        requestId: request.id,
        response: responseBody.response,
        type: "request.respond",
      });
      expect(response.statusCode).toBe(200);
      expect(seal).toHaveBeenCalledWith(
        { response: JSON.stringify(responseBody.response) },
        expect.objectContaining({
          binding: request.originatingRunId,
          recordId: request.id,
          scope: request.originatingThreadId,
        }),
      );
      expect(sendControl).toHaveBeenCalledWith(
        expect.objectContaining({
          idempotencyKey: "resolve-secret-request",
          requestId: request.id,
          response: responseBody.response,
          sealedResponse: expect.objectContaining({
            envelope: Buffer.from("encrypted"),
            keyVersion: 3,
          }),
          type: "request.respond",
        }),
      );
    } finally {
      await app.close();
    }
  });

  it("settles a reviewed question an agent asked the person", async () => {
    const asked = pendingRequestFixture("harness.input");
    const request = {
      ...asked,
      kind: "person.question",
      mode: "durable",
      payload: { kind: "person.question" },
    } as const;
    const answerPersonQuestion = vi.fn(async () => ({ replayed: false, request }));
    const app = await requestRouteServer({
      ownerId: fixtureOwnerId,
      request,
      store: { requests: { answerPersonQuestion } },
    });
    const answer = { answers: { password: ["Friday"] }, kind: "form" } as const;
    try {
      const response = await injectRpcRequest(app, "commands.dispatch", {
        idempotencyKey: "answer-question",
        expectedRevision: "1",
        requestId: request.id,
        response: answer,
        type: "request.respond",
      });
      expect(response.statusCode).toBe(200);
      expect(answerPersonQuestion).toHaveBeenCalledWith(
        expect.objectContaining({
          requestId: request.id,
          expectedRevision: "1",
          resolvedBy: fixtureOwnerId,
          response: answer,
        }),
      );
    } finally {
      await app.close();
    }
  });
});

describe("Optional subsystem registration", () => {
  it("rejects oversized MCP bodies before handing them to the transport", async () => {
    const handle = vi.fn();
    const app = await createHostServer({
      requestResponseVault: {} as never,

      agentTools: {
        handle,
        options: {
          callers: {
            authenticate: async () => {
              throw new Error("Unexpected agent call");
            },
          },
        },
      } as never,
      authenticator: { authenticateUser: async () => fixtureOwnerId } as never,
      browser: {} as never,
      commands: {} as never,
      credentials: {} as never,
      discovery: testDiscovery,
      realtime: testRealtime(),
      runnerAuthenticator: {} as never,
      runners: {} as never,
      store: {} as never,
    } satisfies HostServerTestOverrides);
    try {
      const response = await app.inject({
        method: "POST",
        url: hostInternalRoutePaths.mcp,
        headers: { authorization: "Bearer test", "content-type": "application/json" },
        payload: JSON.stringify({
          value: "x".repeat(agentToolPayloadMaxSerializedBytes + 32 * 1024),
        }),
      });
      expect(response.statusCode).toBe(413);
      expect(handle).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it("no longer answers on any of the replaced session-establishment paths", async () => {
    const app = await createHostServer({
      requestResponseVault: {} as never,

      agentTools: {} as never,
      authenticator: { authenticateUser: async () => fixtureOwnerId } as never,
      browser: {} as never,
      commands: {} as never,
      credentials: {} as never,
      discovery: testDiscovery,
      realtime: testRealtime(),
      runnerAuthenticator: {} as never,
      runners: {} as never,
      store: {} as never,
    } satisfies HostServerTestOverrides);
    try {
      for (const url of [
        "/v1/auth/deployment-session",
        "/v1/personal-remote-access/account-session",
        "/v1/personal-remote-access/pair",
      ]) {
        const response = await app.inject({
          method: "POST",
          payload: {},
          url,
          headers: { [hostApiVersionHeader]: String(hostApiVersion) },
        });
        expect(response.statusCode, url).toBe(404);
      }
    } finally {
      await app.close();
    }
  });
});

describe("thread Request history route", () => {
  it("projects settlement provenance in raw request list responses", async () => {
    const request = {
      ...pendingRequestFixture("browser.access"),
      status: "declined" as const,
      resolvedAt: new Date().toISOString(),
      resolvedBy: fixtureOwnerId,
      response: { kind: "external" as const, value: { decision: "declined" } },
      settlementProvenance: { sessionId: "PRIVATE-SETTLEMENT-SESSION", deviceLabel: "iPhone" },
    };
    const app = await requestRouteServer({ ownerId: request.requestedBy, request });
    try {
      const response = await injectRpcRequest(app, "thread.requests.list", {
        threadId: request.originatingThreadId,
        requestId: request.id,
      });
      expect(response.statusCode, response.body).toBe(200);
      expect(response.body).not.toContain("PRIVATE-SETTLEMENT-SESSION");
      expect(response.json().data.requests[0].settlementProvenance).toEqual({
        deviceLabel: "iPhone",
      });
    } finally {
      await app.close();
    }
  });
});

describe("browser start command attribution", () => {
  it("attributes only an authenticated person's explicit start", async () => {
    const ownerId = fixtureOwnerId;
    const profileId = "bpr_00000000-0000-4000-8000-000000000001";
    const start = vi
      .fn()
      .mockRejectedValue(new OpensteerError({ code: "conflict", message: "test start" }));
    const app = await createHostServer({
      authenticator: { authenticateUser: async () => ownerId } as never,
      browser: { start } as never,
      discovery: testDiscovery,
    });
    try {
      const response = await injectRpcRequest(app, "commands.dispatch", {
        type: "browser.session.start",
        idempotencyKey: "person-browser-start",
        input: { profileId, initialUrl: "https://person.example/" },
      });
      expect(response.statusCode).toBe(409);
      expect(start).toHaveBeenCalledExactlyOnceWith(
        {
          ownerId,
          profileId,
          initialUrl: "https://person.example/",
          reuseExisting: false,
        },
        { typed: false },
      );
    } finally {
      await app.close();
    }
  });
});

describe("Thread input command boundary", () => {
  const identity = {
    configuration: async () => ({ deployment: { kind: "hosted", name: "Test" } }),
    nativeOpenIdConfiguration: () => undefined,
  };
  const ownerId = fixtureOwnerId;
  const threadId = createId("thread");
  const environmentId = createId("environment");
  const now = "2026-09-15T09:00:00.000Z";

  const thread = {
    accessMode: "full-access" as const,
    continuationIdentity: null,
    createdAt: now,
    createdBy: ownerId,
    environmentId,
    harnessInstanceId: createId("harnessInstance"),
    id: threadId,
    inputQueuePaused: false,
    lineageRootThreadId: threadId,
    modelSelection: { modelId: "gpt-5.6-sol", options: {}, providerId: "openai" },
    listed: true,
    parentThreadId: null,
    pendingRequests: 0,
    status: "idle" as const,
    title: "Boundary",
    updatedAt: now,
    purpose: "task" as const,
  };

  function messageResult(policy: "queue" | "steer") {
    const messageId = createId("message");
    return {
      command: null,
      disposition: policy === "steer" ? ("steering" as const) : ("pending" as const),
      events: [],
      input: {
        assignmentId: null,
        cancelReason: null,
        causalChainId: createId("causalChain"),
        createdAt: now,
        deliveredAt: null,
        messageId,
        policy,
        replyTarget: null,
        runId: null,
        state: "pending" as const,
        threadId,
        updatedAt: now,
      },
      message: {
        author: {
          displayName: "Owner",
          kind: "human" as const,
          principalId: "pri_00000000-0000-4000-8000-000000000099",
          userId: ownerId,
        },
        content: [{ text: "hello", type: "text" as const }],
        createdAt: now,
        id: messageId,
        kind: "input" as const,
        runId: null,
        sequence: "1",
        threadId,
      },
      run: null,
      wasDuplicate: false,
    };
  }

  async function boundaryServer(
    commands: Record<string, unknown>,
    store?: Pick<OpensteerStore, "personalMessageSendKeys">,
  ) {
    return createHostServer({
      authenticator: {
        authenticateSession: async () => testAuthenticatedSession(ownerId),
        identity,
      } as never,
      commands: commands as never,
      discovery: testDiscovery,
      ...(store ? { store: store as OpensteerStore } : {}),
    });
  }

  it("queues a message that says no delivery, as released apps send it, and forwards auto and steer", async () => {
    const enqueueThreadInput = vi.fn(
      async (input: { readonly policy: "auto" | "queue" | "steer" }) =>
        messageResult(input.policy === "auto" ? "queue" : input.policy),
    );
    const app = await boundaryServer({ enqueueThreadInput });
    try {
      const unsaid = await injectRpcRequest(app, "commands.dispatch", {
        content: [{ text: "hello", type: "text" }],
        idempotencyKey: "human-default",
        threadId,
        type: "thread.sendMessage",
      });
      const joining = await injectRpcRequest(app, "commands.dispatch", {
        content: [{ text: "hello", type: "text" }],
        delivery: "auto",
        idempotencyKey: "human-auto",
        threadId,
        type: "thread.sendMessage",
      });
      const steered = await injectRpcRequest(app, "commands.dispatch", {
        content: [{ text: "hello", type: "text" }],
        delivery: "steer",
        idempotencyKey: "human-explicit-steer",
        threadId,
        type: "thread.sendMessage",
      });

      expect(unsaid.statusCode, unsaid.body).toBe(200);
      expect(joining.statusCode, joining.body).toBe(200);
      expect(steered.statusCode, steered.body).toBe(200);
      expect(enqueueThreadInput).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ policy: "queue", requestedBy: ownerId }),
      );
      expect(enqueueThreadInput).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ policy: "auto", requestedBy: ownerId }),
      );
      expect(enqueueThreadInput).toHaveBeenNthCalledWith(
        3,
        expect.objectContaining({ policy: "steer", requestedBy: ownerId }),
      );
    } finally {
      await app.close();
    }
  });

  it("acknowledges the accepted message when its send key cannot be read", async () => {
    const accepted = messageResult("queue");
    const app = await boundaryServer(
      { enqueueThreadInput: async () => accepted },
      {
        personalMessageSendKeys: async () => {
          throw new Error("Send-key lookup unavailable");
        },
      },
    );
    try {
      const response = await injectRpcRequest(app, "commands.dispatch", {
        content: accepted.message.content,
        idempotencyKey: "send-key-lookup-unavailable",
        threadId,
        type: "thread.sendMessage",
      });

      expect(response.statusCode, response.body).toBe(200);
      expect(rpcData(response)).toEqual({
        input: accepted.input,
        message: accepted.message,
        run: null,
        type: "thread.sendMessage",
        wasDuplicate: false,
      });
    } finally {
      await app.close();
    }
  });

  it("rejects human report delivery at the protocol boundary", async () => {
    const enqueueThreadInput = vi.fn();
    const app = await boundaryServer({ enqueueThreadInput });
    try {
      const response = await app.inject({
        headers: { [hostApiVersionHeader]: String(hostApiVersion) },
        method: "POST",
        payload: {
          content: [{ text: "hello", type: "text" }],
          delivery: "report",
          idempotencyKey: "human-report-refused",
          threadId,
          type: "thread.sendMessage",
        },
        url: "/v1/rpc/commands.dispatch",
      });

      expect(response.statusCode).toBe(400);
      expect(enqueueThreadInput).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it("reads the authoritative queue with owner identity", async () => {
    const session = testAuthenticatedSession(ownerId);
    const getThreadForOwner = vi.fn(async () => thread);
    const getThreadInputQueue = vi.fn(async (input: { readonly threadId: typeof threadId }) => ({
      items: [],
      revision: "0",
      paused: false,
      steerRunId: null,
      threadId: input.threadId,
    }));
    const app = await createHostServer({
      authenticator: {
        authenticateSession: async () => session,
        identity,
      } as never,
      commands: {} as never,
      discovery: testDiscovery,
      store: { getThreadForOwner, getThreadInputQueue } as never,
    });
    try {
      const response = await injectRpcRequest(app, "thread.inputQueue.get", { threadId });
      expect(response.statusCode, response.body).toBe(200);
      expect(rpcData(response)).toEqual({
        items: [],
        revision: "0",
        paused: false,
        steerRunId: null,
        threadId,
      });
      expect(getThreadForOwner).toHaveBeenCalledWith(threadId, ownerId);
      expect(getThreadInputQueue).toHaveBeenCalledWith({
        requestedBy: ownerId,
        sessionId: session.id,
        threadId,
      });
    } finally {
      await app.close();
    }
  });

  it("requires a session before reading a queue", async () => {
    const getThreadForOwner = vi.fn();
    const app = await createHostServer({
      authenticator: {
        authenticateSession: async () => {
          throw new OpensteerError({ code: "unauthorized", message: "Authentication required" });
        },
        identity,
      } as never,
      commands: {} as never,
      discovery: testDiscovery,
      store: { getThreadForOwner } as never,
    });
    try {
      const response = await injectRpcRequest(app, "thread.inputQueue.get", { threadId });
      expect(response.statusCode).toBe(401);
      expect(getThreadForOwner).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });
});

describe("durable harness catalogs", () => {
  const ownerId = fixtureOwnerId;
  const environmentId = createId("environment");
  const harnessInstanceId = createId("harnessInstance");
  const threadId = createId("thread");
  const modelSelection = { modelId: "gpt-5.6-sol", options: {}, providerId: "openai" };
  const readyCatalog = HarnessInstanceCatalogSchema.parse({
    continuationIdentity: {
      continuationKey: "runner:v1:gloDaTsWIkNBQ7kNDmrhYJ4LgXV9NgDqGfcuVjZ08-Y",
      driverKind: "native",
    },
    driverKind: "native",
    harnessInstanceId,
    models: [
      {
        displayName: "GPT-5.6 Sol",
        isDefault: true,
        modelId: "gpt-5.6-sol",
        options: [],
        providerId: "openai",
      },
    ],
    status: "ready",
    steering: false,
  });
  // A compatible endpoint spells the same model its own way and answers to
  // nothing else.
  const gatewayCatalog = HarnessInstanceCatalogSchema.parse({
    continuationIdentity: {
      continuationKey: "runner:v1:gloDaTsWIkNBQ7kNDmrhYJ4LgXV9NgDqGfcuVjZ08-Y",
      driverKind: "native",
    },
    driverKind: "native",
    harnessInstanceId,
    models: [
      {
        displayName: "GPT 5.6 Sol",
        isDefault: true,
        modelId: "gpt-5.6-sol",
        nativeModelId: "openai/gpt-5.6-sol",
        options: [],
        providerId: "openai",
      },
    ],
    status: "ready",
    steering: false,
  });
  const authenticationRequiredCatalog = HarnessInstanceCatalogSchema.parse({
    connections: [
      {
        connectionSlot: "primary",
        label: "Opensteer",
        status: "authentication-required",
      },
    ],
    detail: "Sign in to Opensteer on this Runner",
    driverKind: "native",
    harnessInstanceId,
    models: [],
    setupMethods: [
      {
        connectionSlot: "primary",
        kind: "device-code",
        label: "Subscription",
        methodId: "subscription",
      },
    ],
    status: "authentication-required",
  });

  function harnessCatalogServer(options: {
    /** A non-terminal Run still bound to this profile. */
    readonly activeRun?: boolean;
    readonly authenticationState?: (
      action: HarnessAuthenticationAction,
    ) => HarnessAuthenticationState;
    /** What the engine on this work location says it can enforce. Defaults to all four. */
    readonly accessModes?: readonly ThreadAccessMode[];
    readonly catalog?: HarnessInstanceCatalog;
    readonly connected: boolean;
    readonly environmentKind: "main" | "local" | "managed";
    readonly inspectHarnesses?: () => Promise<readonly unknown[]>;
    readonly reconcileHarnesses?: () => Promise<readonly HarnessInstanceCatalog[]>;
    readonly harnessDrivers?: readonly TestRunnerHarnessDriver[];
    /** What the Runner advertises; defaults to a current Runner. */
    readonly runnerCapabilities?: readonly string[];
    readonly resourcePlace?: typeof hostingPlace;
    /** Defaults to the Deployment administrator the older cases assume. */
    readonly instanceRole?: "administrator" | "user";
    /** A managed Runner outside this person's listing is not disclosed. */
    readonly visibleToUser?: boolean;
    /** Who the work location's Runner is bound to. Absent is an unbound managed
     * Runner — what a self-hosted Deployment's administrator enrolls. */
    readonly runnerOwner?: UserId;
    /** An existing-CLI profile belongs to the machine; a private one does not. */
    readonly stateKind?: "ambient" | "isolated";
    /** The company's key of the profile, when it gave it. */
    readonly providedBy?: string;
    /** Makers whose plan is off, as the Account last said. */
    readonly aiPlansOff?: readonly string[];
    /** This Home's Cloud Computer, where it runs on one. */
    readonly cloudComputer?: EnvironmentId;
  }) {
    const runnerId = options.resourcePlace?.runnerId ?? createId("runner");
    const environment = {
      capabilities: [],
      id: environmentId,
      kind: options.environmentKind,
      name: "Work location",
      runnerId,
    };
    const harness = {
      config: {},
      driverKind: "native",
      enabled: true,
      environmentId,
      id: harnessInstanceId,
      isDefault: true,
      name: "Opensteer",
      providedBy: options.providedBy ?? null,
      runtimeRevision: 1,
      sourceId: "native",
      stateKind: options.stateKind ?? ("isolated" as const),
    };
    const messageId = createId("message");
    const startThread = vi.fn(
      async ({ creation: input }: { creation: { readonly modelSelection: unknown } }) => ({
        run: null,

        input: {
          assignmentId: null,
          cancelReason: null,
          causalChainId: createId("causalChain"),
          createdAt: "2026-09-15T09:00:00.000Z",
          deliveredAt: null,
          messageId,
          policy: "queue",
          replyTarget: null,
          runId: null,
          state: "pending",
          threadId,
          updatedAt: "2026-09-15T09:00:00.000Z",
        },
        message: {
          author: { kind: "human", displayName: "Person", principalId: "person", userId: ownerId },
          content: [{ type: "text", text: "Hello" }],
          createdAt: "2026-09-15T09:00:00.000Z",
          id: messageId,
          kind: "input",
          runId: null,
          sequence: "1",
          threadId,
        },

        thread: {
          accessMode: "full-access" as const,
          continuationIdentity: null,
          createdAt: "2026-09-15T09:00:00.000Z",
          createdBy: ownerId,
          environmentId,
          harnessInstanceId,
          id: createId("thread"),
          lineageRootThreadId: createId("thread"),
          modelSelection: input.modelSelection,
          listed: true,
          parentThreadId: null,
          pendingRequests: 0,
          inputQueuePaused: false,
          status: "idle" as const,
          title: "Created",
          updatedAt: "2026-09-15T09:00:00.000Z",
          purpose: "task" as const,
        },
        asOfSequence: "0",
        wasDuplicate: false,
      }),
    );
    const stored = options.catalog
      ? [
          {
            capturedAt: new Date(),
            catalog: options.catalog,
            environmentId,
            harnessInstanceId,
          },
        ]
      : [];
    // A Runner is never consulted on a request path, so a fake that answers
    // would hide the very dependency these tests exist to forbid.
    const refuseInspection = () => {
      throw new Error("A request path asked a Runner for its harness catalog");
    };
    const inspectHarnesses = vi.fn(options.inspectHarnesses ?? refuseInspection);
    const listHarnessCatalogs = vi.fn(async () => stored);
    const manageHarnessAuthentication = vi.fn(
      async (_asked: EnvironmentId, request: { readonly action: HarnessAuthenticationAction }) =>
        options.authenticationState?.(request.action) ?? { status: "not-started" as const },
    );
    const recordHarnessCatalogs = vi.fn(
      async ({ catalogs }: { readonly catalogs: readonly HarnessInstanceCatalog[] }) => catalogs,
    );
    const reconcileHarnesses = vi.fn(options.reconcileHarnesses ?? (async () => []));
    const mcpServers = vi.fn(async (_asked: EnvironmentId, request: { change?: unknown }) =>
      request.change ? [] : [{ name: "natural", status: "sign-in" as const, title: "natural" }],
    );
    const dispatch = vi.fn(
      async (_command: { readonly commandId: string }, _signal: AbortSignal) => ({
        commandId: createId("command"),
        correlationId: "harness-update",
        type: "runner.command-accepted" as const,
      }),
    );
    const runners = {
      canRunHarness: () => options.connected,
      // A Runner that is away has declared nothing, which is not the same as
      // declaring nothing is enforceable.
      harnessAccessModes: () =>
        options.connected ? (options.accessModes ?? ThreadAccessModeSchema.options) : undefined,
      identityForEnvironment: (id: EnvironmentId) =>
        options.connected && id === (options.resourcePlace?.environmentId ?? environmentId)
          ? {
              runnerId,
              bootId: "rbt_aaf63132-64ab-4d94-b6c4-a8a46c881cd9",
              capabilities: options.runnerCapabilities ?? ["agent-tools-plan-v1"],
              modules: {
                agents: {
                  harnessDrivers: options.harnessDrivers ?? [],
                },
              },
            }
          : undefined,
      dispatch,
      inspectHarnesses,
      // The registry answers a generation only for a connected Runner.
      connectionGenerationFor: () => (options.connected ? 1 : undefined),
      isAvailable: () => options.connected,
      startsAnew: () => false,
      isAgentHomeArriving: () => false,
      offeredAgents: () =>
        options.connected ? { harnessDrivers: options.harnessDrivers ?? [] } : undefined,
      takesWork: () => options.connected,
      manageHarnessAuthentication,
      mcpServers,
      reconcileHarnesses,
    };
    const discardHarnessCatalog = vi.fn(async () => undefined);
    const updateThreadExecutionSelection = vi.fn(
      async (input: { readonly harnessInstanceId: string; readonly modelSelection: unknown }) => ({
        asOfSequence: "0",
        thread: {
          accessMode: "full-access" as const,
          continuationIdentity: null,
          createdAt: "2026-09-15T09:00:00.000Z",
          createdBy: ownerId,
          environmentId,
          harnessInstanceId: input.harnessInstanceId,
          id: threadId,
          lineageRootThreadId: threadId,
          modelSelection: input.modelSelection,
          listed: true,
          parentThreadId: null,
          pendingRequests: 0,
          inputQueuePaused: false,
          status: "idle" as const,
          title: "Moved",
          updatedAt: "2026-09-15T09:00:00.000Z",
          purpose: "task" as const,
        },
      }),
    );
    // The Host owns one execution-preference record per person, so the fake
    // holds it the same way: what a remember writes is what the next bootstrap
    // reads back.
    let executionPreferences: ExecutionPreferences = emptyExecutionPreferences;
    const rememberChoice = vi.fn(async (_userId: UserId, choice: ExecutionChoice) => {
      executionPreferences = rememberExecutionChoice(executionPreferences, choice);
      return executionPreferences;
    });
    const removeHarnessInstance = vi.fn(async () => ({ ...harness, enabled: false }));
    const updateHarnessInstance = vi.fn(
      async (input: { readonly enabled?: boolean; readonly name?: string }) => {
        // The store settles the idle check and the write in one transaction, so
        // a busy profile refuses the disable from in there. The route's own job
        // is to carry that conflict out and reconcile nothing.
        if (input.enabled === false && (options.activeRun ?? false)) {
          throw new OpensteerError({
            code: "conflict",
            message:
              "This AI engine is still running work; wait for it to finish before turning it off",
            retryable: true,
          });
        }
        return {
          ...harness,
          ...(input.enabled === undefined ? {} : { enabled: input.enabled }),
          ...(input.name === undefined ? {} : { name: input.name }),
        };
      },
    );
    const store = {
      createHarnessInstance: vi.fn(async () => harness),
      discardHarnessCatalog,
      // The enrollment creator is the person a user-owned Runner belongs to;
      // a Deployment-owned Runner names nobody.
      environmentRunnerOwner: async () => options.runnerOwner ?? null,
      listEnvironments: async () => [environment],
      getEnvironment: async () => environment,
      getExecutionPreferences: async () => executionPreferences,
      getAgentHomeSettings: async () => ({ settings: {}, file: { status: "missing" as const } }),
      hasActiveRunForHarness: async () => options.activeRun ?? false,
      getHarnessCatalog: async () => options.catalog ?? null,
      getHarnessInstance: async () => harness,
      getThreadForOwner: async () => ({
        accessMode: "full-access" as const,
        environmentId,
        harnessInstanceId,
        id: threadId,
      }),
      hasAcceptedThreadInput: async () => false,
      // A command on a task reads it with `readTask`, as the real store does.
      readTask: async () => ({
        accessMode: "full-access" as const,
        environmentId,
        harnessInstanceId,
        id: threadId,
      }),
      notificationState: {
        quietTaskDaysFor: async () => 3,
        listWorkspacePreferences: async () => [
          { purpose: "task" as const, muted: false, revision: "0" },
        ],
      },
      ...standInModelAccess(),
      listEnvironmentsForUser: async () => (options.visibleToUser === false ? [] : [environment]),
      listHarnessCatalogs,
      listHarnessInstances: async () => [harness],
      // Ownership lives on the Runner row, and the inventory listing is where
      // the Host reads it.
      listRunners: async () => ({
        nextCursor: null,
        runners: [
          {
            environmentIds: [environmentId],
            id: runnerId,
            moduleDescriptors: {},
            ownerUserId: options.runnerOwner ?? null,
          },
        ],
      }),
      recordHarnessCatalogs,
      clearThreadStartHold: async () => false,
      stopBackgroundWork: async () => undefined,
      activeAgentTasks: async () => [],
      confirmThreadUnconfirmedStop: async () => false,
      readThreadUnconfirmedStop: async () => null,
      findThreadCreationByIdempotency: async () => undefined,
      rememberExecutionChoice: rememberChoice,
      removeHarnessInstance,
      updateHarnessInstance,
      updateThreadExecutionSelection,
      workspacePageForOwner: async () => ({
        notificationPreferences: [],
        window: { byteCount: 2, hasMore: false, itemCount: 0, nextBefore: null, totalItems: 0 },
      }),
    };
    // A ThreadService runs on this stand-in: it has every method the service reads.
    const threadStore: {
      readonly [Name in keyof ThreadServiceStore]: Name extends "company"
        ? ThreadServiceStore[Name]
        : (...args: never[]) => unknown;
    } = store;
    void threadStore;
    const authenticateSession = vi.fn(
      async () =>
        ({
          absoluteExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
          createdAt: new Date(Date.now() - 60_000).toISOString(),
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          id: "ses_00000000-0000-4000-8000-000000000001",
          user: {
            disabledAt: null,
            displayName: "Owner",
            email: "owner@example.com",
            emailVerified: true,
            id: ownerId,
            image: null,
          },
        }) as const,
    );
    const lowerStandardCdpTaskMode = vi.fn();
    const updateThreadAccessMode = vi.fn(
      async (input: { readonly accessMode: ThreadAccessMode }) => ({
        asOfSequence: "0",
        thread: {
          accessMode: input.accessMode,
          continuationIdentity: null,
          createdAt: "2026-09-15T09:00:00.000Z",
          createdBy: ownerId,
          environmentId,
          harnessInstanceId,
          id: threadId,
          lineageRootThreadId: threadId,
          modelSelection,
          listed: true,
          parentThreadId: null,
          pendingRequests: 0,
          inputQueuePaused: false,
          status: "idle" as const,
          title: "Access",
          updatedAt: "2026-09-15T09:00:00.000Z",
          purpose: "task" as const,
        },
      }),
    );
    return {
      authenticateSession,
      createHarnessInstance: store.createHarnessInstance,
      startThread,
      lowerStandardCdpTaskMode,
      rememberExecutionChoice: rememberChoice,
      updateThreadAccessMode,
      updateThreadExecutionSelection,
      discardHarnessCatalog,
      dispatch,
      inspectHarnesses,
      listHarnessCatalogs,
      manageHarnessAuthentication,
      mcpServers,
      reconcileHarnesses,
      removeHarnessInstance,
      recordHarnessCatalogs,
      updateHarnessInstance,
      server: createHostServer({
        requestResponseVault: {} as never,
        ...(options.aiPlansOff ? { aiPlansOff: () => options.aiPlansOff! } : {}),
        ...(options.cloudComputer
          ? {
              managedWorkspace: {
                identify: async () => ({ environmentId: options.cloudComputer!, canWake: false }),
              } as never,
            }
          : {}),

        agentTools: {} as never,
        authenticator: {
          authenticateSession,
          authenticateUser: async () => ownerId,
          identity: {
            configuration: async () => ({
              deployment: { kind: "personal", name: null },
              emailDeliveryAvailable: false,
              exposure: "networked",
              localPasswordEnabled: true,
              machineOwner: false,
              oidcProviders: [],
              passkeysEnabled: false,
              portalOrigin: null,
              publicOrigin: "https://opensteer.example",
              setupState: "complete",
              signupPolicy: "invite-only",
            }),
            nativeOpenIdConfiguration: () => undefined,
          },
          publicOrigin: new URL("https://opensteer.example"),
          requireExactOrigin: () => undefined,
        } as never,
        browser: {
          latestPlaces: async () => [],
          lowerStandardCdpTaskMode,
          workspaceBootstrap: async () => ({
            available: false,
            placements: [],
            profileGrants: [],
            profiles: [],
            groups: { rows: [], complete: true },
            tabs: [],
          }),
        } as never,
        commands: {
          withInputAdmission: (_user: unknown, _key: string, run: () => Promise<unknown>) => run(),
          startThread,
          updateThreadAccessMode,
        } as never,
        credentials: {} as never,
        discovery: testDiscovery,
        harnessAuthenticationCoordinator: new HarnessAuthenticationCoordinator({
          harnesses: store as never,
          runners: runners as never,
        }),
        realtime: testRealtime(),
        runnerAuthenticator: {} as never,
        runners: runners as never,
        // Cast for the rest of the server; checked below for every method a ThreadService reads.
        store: store as never,
      } satisfies HostServerTestOverrides),
    };
  }

  it("explicitly refreshes only the requested account and records its revision", async () => {
    const fixture = harnessCatalogServer({
      catalog: readyCatalog,
      connected: true,
      environmentKind: "main",
      inspectHarnesses: async () => [gatewayCatalog],
    });
    const app = await fixture.server;
    try {
      const response = await injectRpcRequest(app, "harness.catalog.refresh", {
        environmentId,
        harnessInstanceId,
      });
      expect(response.statusCode).toBe(200);
      expect(fixture.inspectHarnesses).toHaveBeenCalledTimes(1);
      expect(fixture.inspectHarnesses).toHaveBeenCalledWith(
        environmentId,
        [expect.objectContaining({ id: harnessInstanceId, runtimeRevision: 1 })],
        expect.any(AbortSignal),
        { fresh: true },
      );
      expect(fixture.recordHarnessCatalogs).toHaveBeenCalledWith({
        catalogs: [gatewayCatalog],
        inspectedAt: expect.any(Number),
        // Written under the connection that answered.
        connectionGeneration: 1,
        environmentId,
        expectedRevisions: new Map([[harnessInstanceId, 1]]),
      });
      expect(fixture.reconcileHarnesses).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it.each([
    {
      connected: false,
      visibleToUser: true,
      expected: 409,
    },
    {
      connected: true,
      visibleToUser: false,
      expected: 404,
    },
  ])("refuses unauthorized or offline catalog refresh ($expected)", async (scenario) => {
    const fixture = harnessCatalogServer({
      ...scenario,
      catalog: readyCatalog,
      environmentKind: "main",
    });
    const app = await fixture.server;
    try {
      const response = await injectRpcRequest(app, "harness.catalog.refresh", {
        environmentId,
        harnessInstanceId,
      });
      expect(response.statusCode).toBe(scenario.expected);
      expect(fixture.inspectHarnesses).not.toHaveBeenCalled();
      expect(fixture.recordHarnessCatalogs).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it("reports a refresh transport failure instead of claiming the old catalog was refreshed", async () => {
    const fixture = harnessCatalogServer({
      catalog: readyCatalog,
      connected: true,
      environmentKind: "main",
      inspectHarnesses: async () => {
        throw new Error("Runner stopped");
      },
    });
    const app = await fixture.server;
    try {
      const response = await injectRpcRequest(app, "harness.catalog.refresh", {
        environmentId,
        harnessInstanceId,
      });
      expect(response.statusCode).toBe(500);
      expect(fixture.recordHarnessCatalogs).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it("refuses a Thread the engine cannot be held to, naming the engine and the mode", async () => {
    const { startThread, server } = harnessCatalogServer({
      accessModes: ["approval-required", "full-access"],
      catalog: readyCatalog,
      connected: true,
      environmentKind: "main",
    });
    const app = await server;
    try {
      const refused = await injectRpcRequest(app, "commands.dispatch", {
        environmentId,
        idempotencyKey: "mode-the-engine-refuses",
        title: "Auto on an engine that cannot",
        type: "thread.start" as const,
        content: [{ type: "text" as const, text: "Start task" }],
        execution: { accessMode: "auto", harnessInstanceId, modelSelection },
      });

      expect(refused.statusCode).toBe(400);
      expect(refused.json()).toMatchObject({
        error: {
          message:
            "Native cannot enforce the auto access mode. Available modes: approval-required, full-access",
        },
      });
      expect(startThread).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it("admits a mode the engine advertises", async () => {
    const { startThread, server } = harnessCatalogServer({
      accessModes: ["approval-required", "full-access"],
      catalog: readyCatalog,
      connected: true,
      environmentKind: "main",
    });
    const app = await server;
    try {
      const created = await injectRpcRequest(app, "commands.dispatch", {
        environmentId,
        idempotencyKey: "mode-the-engine-enforces",
        title: "Supervised",
        type: "thread.start" as const,
        content: [{ type: "text" as const, text: "Start task" }],
        execution: { accessMode: "approval-required", harnessInstanceId, modelSelection },
      });

      expect(created.statusCode).toBe(200);
      expect(startThread).toHaveBeenCalledWith(
        expect.objectContaining({
          creation: expect.objectContaining({ accessMode: "approval-required" }),
        }),
      );
    } finally {
      await app.close();
    }
  });

  it("refuses moving an existing Thread to a mode its engine cannot enforce", async () => {
    const { server, updateThreadAccessMode } = harnessCatalogServer({
      accessModes: ["approval-required", "full-access"],
      catalog: readyCatalog,
      connected: true,
      environmentKind: "main",
    });
    const app = await server;
    try {
      const refused = await injectRpcRequest(app, "commands.dispatch", {
        accessMode: "auto-accept-edits",
        idempotencyKey: "access-update-refused",
        threadId,
        type: "thread.access.update",
      });

      expect(refused.statusCode).toBe(400);
      expect(refused.json()).toMatchObject({
        error: {
          message:
            "Native cannot enforce the auto-accept-edits access mode. Available modes: approval-required, full-access",
        },
      });
      expect(updateThreadAccessMode).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it("refuses moving a Thread onto an engine that cannot enforce its access mode", async () => {
    // The Thread keeps its mode across an engine change, so the engine it
    // lands on is held to the same declaration a new Thread would be.
    const { server, updateThreadExecutionSelection } = harnessCatalogServer({
      accessModes: ["approval-required"],
      catalog: readyCatalog,
      connected: true,
      environmentKind: "main",
    });
    const app = await server;
    try {
      const refused = await injectRpcRequest(app, "commands.dispatch", {
        harnessInstanceId,
        idempotencyKey: "execution-update-refused",
        modelSelection: { modelId: "gpt-5.6-sol", options: {}, providerId: "openai" },
        threadId,
        type: "thread.execution.update",
      });

      expect(refused.statusCode).toBe(400);
      expect(refused.json()).toMatchObject({
        error: {
          message:
            "Native cannot enforce the full-access access mode. Available modes: approval-required",
        },
      });
      expect(updateThreadExecutionSelection).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it("leaves an access-mode change alone while the work location is away", async () => {
    // Silence is not a declaration: an engine that has not advertised its modes
    // refuses none of them, and a Thread nobody can run is already blocked.
    const { server, updateThreadAccessMode, lowerStandardCdpTaskMode } = harnessCatalogServer({
      catalog: readyCatalog,
      connected: false,
      environmentKind: "main",
    });
    const app = await server;
    try {
      const applied = await injectRpcRequest(app, "commands.dispatch", {
        accessMode: "auto",
        idempotencyKey: "access-update-while-away",
        threadId,
        type: "thread.access.update",
      });

      expect(applied.statusCode).toBe(200);
      expect(updateThreadAccessMode).toHaveBeenCalledWith(
        expect.objectContaining({ accessMode: "auto" }),
      );
      expect(lowerStandardCdpTaskMode).toHaveBeenCalledWith(threadId, "auto");
    } finally {
      await app.close();
    }
  });

  it("refuses a disconnected hosting computer despite its durable catalog", async () => {
    const { startThread, server } = harnessCatalogServer({
      catalog: readyCatalog,
      connected: false,
      environmentKind: "main",
    });
    const app = await server;
    try {
      const created = await injectRpcRequest(app, "commands.dispatch", {
        environmentId,
        idempotencyKey: "managed-while-disconnected",
        title: "Disconnected Runner",
        type: "thread.start" as const,
        content: [{ type: "text" as const, text: "Start task" }],
        execution: { harnessInstanceId, modelSelection },
      });
      expect(created.statusCode).toBe(409);
      expect(startThread).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it("refuses a hosting computer that has never reported a catalog", async () => {
    const { startThread, server } = harnessCatalogServer({
      connected: false,
      environmentKind: "main",
    });
    const app = await server;
    try {
      const refused = await injectRpcRequest(app, "commands.dispatch", {
        environmentId,
        idempotencyKey: "managed-never-seen",
        title: "Never seen",
        type: "thread.start" as const,
        content: [{ type: "text" as const, text: "Start task" }],
        execution: { harnessInstanceId, modelSelection },
      });
      expect(refused.statusCode).toBe(409);
      expect(startThread).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it("keeps the hosting computer closed while its Runner is away", async () => {
    const { startThread, server } = harnessCatalogServer({
      catalog: readyCatalog,
      connected: false,
      environmentKind: "main",
    });
    const app = await server;
    try {
      const refused = await injectRpcRequest(app, "commands.dispatch", {
        environmentId,
        idempotencyKey: "self-host-while-away",
        title: "Laptop is closed",
        type: "thread.start" as const,
        content: [{ type: "text" as const, text: "Start task" }],
        execution: { harnessInstanceId, modelSelection },
      });
      expect(refused.statusCode).toBe(409);
      expect(refused.json()).toMatchObject({ error: { retryable: true } });
      expect(startThread).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it("answers a Home without a company as it always did, and refuses the company commands", async () => {
    const { server } = harnessCatalogServer({ connected: false, environmentKind: "main" });
    const app = await server;
    try {
      expect(await injectTestResource(app, "settings")).not.toHaveProperty("company");
      const state = await injectRpcRequest(app, "company.get", {});
      const nothing = { company: null, joining: null, finishOn: null };
      expect(state.json()).toEqual({ ok: true, data: nothing });
      const refused = await injectRpcRequest(app, "commands.dispatch", {
        idempotencyKey: "company-leave",
        type: "company.leave",
      });
      expect(refused.statusCode).toBe(409);
      expect(refused.json()).toMatchObject({
        error: { message: "This Opensteer doesn't belong to a company.", retryable: false },
      });
    } finally {
      await app.close();
    }
  });

  it("serves the committed catalog resource without asking a Runner", async () => {
    const harness = await createCatalogResourceHarness("Committed catalog");
    const { inspectHarnesses, reconcileHarnesses, server } = harnessCatalogServer({
      connected: false,
      environmentKind: "main",
    });
    const app = await server;
    const settings = personalFixture.store.notificationState;
    const prior = await settings.quietTaskDaysFor(fixtureOwnerId);
    try {
      await settings.setQuietTaskDays({ userId: fixtureOwnerId, quietTaskDays: 3 });
      expect(await injectTestResource(app, "settings")).toMatchObject({ quietTaskDays: 3 });
      expect((await injectTestResource(app, "harness-catalog")).environments).toContainEqual(
        expect.objectContaining({
          id: harness.environmentId,
          status: "disconnected",
          harnessCatalogs: expect.arrayContaining([
            expect.objectContaining({
              harnessInstanceId: harness.id,
              status: "ready",
            }),
          ]),
        }),
      );
      expect(inspectHarnesses).not.toHaveBeenCalled();
      expect(reconcileHarnesses).not.toHaveBeenCalled();
    } finally {
      await app.close();
      await settings.setQuietTaskDays({ userId: fixtureOwnerId, quietTaskDays: prior });
    }
  });

  it("marks every engine on a Runner without the tool plan as needing an update", async () => {
    const harness = await createCatalogResourceHarness("Unavailable engine");
    const fixture = harnessCatalogServer({
      connected: true,
      environmentKind: "main",
      resourcePlace: hostingPlace,
      harnessDrivers: [
        {
          accessModes: [...ThreadAccessModeSchema.options],
          driverKind: "native",
          readiness: "configured",
          sources: [
            {
              fields: [],
              kind: "first-party",
              label: "Native",
              quota: "none",
              sourceId: "native",
              stateKinds: ["ambient", "isolated"],
            },
          ],
        },
      ],
      runnerCapabilities: [],
      runnerOwner: ownerId,
    });
    const app = await fixture.server;
    try {
      const { environments } = await injectTestResource(app, "harness-catalog");
      const { harnesses } = await injectTestResource(app, "harness");
      expect(environments.find(({ id }) => id === harness.environmentId)?.harnessDrivers).toEqual([
        {
          driverKind: "native",
          readiness: "unavailable",
          reason: "Update this computer to use Opensteer tools.",
        },
      ]);
      // The shared client's picker says so before anything is sent.
      const placement = threadPlacementOptions(environments, harnesses).find(
        ({ harnessInstanceId }) => harnessInstanceId === harness.id,
      );
      expect(placement).toMatchObject({
        available: false,
        detail: "Update this computer to use Opensteer tools.",
      });
    } finally {
      await app.close();
    }
  });

  it.each([false, true])(
    "offers Voice only on a computer that can relay a call (voice-run-v1: %s)",
    async (canRelay) => {
      const legacyCodex: TestRunnerHarnessDriver = {
        accessModes: [...ThreadAccessModeSchema.options],
        driverKind: "codex",
        readiness: "configured",
        sources: [
          {
            fields: [],
            kind: "first-party",
            label: "AI account",
            quota: "none",
            sourceId: "default",
            stateKinds: ["ambient"],
          },
        ],
      };
      const realtime = { ...legacyCodex, driverKind: "native", voiceCalls: true };
      const textOnly = { ...legacyCodex, driverKind: "claude" };
      const app = await harnessCatalogServer({
        connected: true,
        environmentKind: "main",
        resourcePlace: hostingPlace,
        runnerOwner: ownerId,
        runnerCapabilities: ["agent-tools-plan-v1", ...(canRelay ? ["voice-run-v1"] : [])],
        harnessDrivers: [legacyCodex, realtime, textOnly],
      }).server;
      try {
        const { environments } = await injectTestResource(app, "environment");
        const computer = environments.find(({ id }) => id === hostingPlace.environmentId)!;
        expect(computer.can.executeTasks).toBe(true);
        expect(computer.harnessDrivers).toEqual([
          canRelay ? legacyCodex : { ...legacyCodex, voiceCalls: false },
          { ...realtime, voiceCalls: canRelay },
          textOnly,
        ]);
        for (const engine of computer.harnessDrivers) {
          expect(engine.readiness).toBe("configured");
          expect(
            voiceAccountReady(
              {
                driverKind: engine.driverKind,
                status: "ready",
                models: [{}],
                connections: [{ status: "connected", authKind: "subscription" }],
              },
              engine,
            ),
          ).toBe(canRelay && engine.driverKind !== textOnly.driverKind);
        }
      } finally {
        await app.close();
      }
    },
  );

  async function createCatalogResourceHarness(name: string) {
    const harness = await personalFixture.store.createHarnessInstance({
      config: {},
      driverKind: readyCatalog.driverKind,
      environmentId: hostingPlace.environmentId,
      name,
      stateKind: "isolated",
    });
    await personalFixture.store.recordHarnessCatalogs({
      catalogs: [{ ...readyCatalog, harnessInstanceId: harness.id }],
      environmentId: harness.environmentId,
      expectedRevisions: new Map([[harness.id, harness.runtimeRevision]]),
    });
    return harness;
  }

  it("keeps the hosting computer's status two-valued", async () => {
    // No lifecycle service exists on a self-hosted Host, so an away Runner is
    // exactly what it looks like: disconnected.
    const away = await harnessCatalogServer({
      catalog: readyCatalog,
      connected: false,
      environmentKind: "main",
    }).server;
    try {
      expect(await injectTestResource(away, "environment")).toMatchObject({
        environments: [{ connected: false, status: "disconnected" }],
      });
    } finally {
      await away.close();
    }

    // A managed work location on a self-hosted Deployment is read the same way.
    const unmanaged = await harnessCatalogServer({
      catalog: readyCatalog,
      connected: false,
      environmentKind: "main",
    }).server;
    try {
      expect(await injectTestResource(unmanaged, "environment")).toMatchObject({
        environments: [{ connected: false, status: "disconnected" }],
      });
    } finally {
      await unmanaged.close();
    }
  });

  it("keeps all auth routes safe on a Host with a lifecycle-less managed work location", async () => {
    const fixture = harnessCatalogServer({
      catalog: authenticationRequiredCatalog,
      connected: false,
      environmentKind: "main",
    });
    const app = await fixture.server;
    try {
      for (const method of ["POST", "GET", "DELETE"] as const) {
        const response = await injectHarnessAuthentication(
          app,
          method,
          environmentId,
          harnessInstanceId,
        );
        expect(response.statusCode).toBe(200);
        expect(rpcData(response)).toMatchObject({
          authentication: { status: "not-started" },
          environmentStatus: "disconnected",
        });
      }
      expect(fixture.manageHarnessAuthentication).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  /** A profile the driver reports as signed in and willing to sign out. */
  const signedInCatalog = HarnessInstanceCatalogSchema.parse({
    connections: [
      {
        connectionSlot: "primary",
        label: "Opensteer",
        logoutSupported: true,
        status: "connected",
      },
    ],
    continuationIdentity: {
      continuationKey: "runner:v1:gloDaTsWIkNBQ7kNDmrhYJ4LgXV9NgDqGfcuVjZ08-Y",
      driverKind: "native",
    },
    driverKind: "native",
    harnessInstanceId,
    models: [
      {
        displayName: "GPT-5.6 Sol",
        isDefault: true,
        modelId: "gpt-5.6-sol",
        options: [],
        providerId: "openai",
      },
    ],
    status: "ready",
    steering: false,
  });

  it("refuses to turn an AI engine off while it is still running work", async () => {
    const fixture = harnessCatalogServer({
      activeRun: true,
      catalog: readyCatalog,
      connected: true,
      environmentKind: "main",
      runnerOwner: ownerId,
    });
    const app = await fixture.server;
    try {
      const refused = await injectRpcRequest(app, "commands.dispatch", {
        enabled: false,
        environmentId,
        harnessInstanceId,
        idempotencyKey: "disable-harness",
        type: "harness.enabled.set",
      });
      expect(refused.statusCode).toBe(409);
      expect(refused.json()).toMatchObject({ error: { code: "conflict", retryable: true } });
      // Nothing may be half-applied: the store's transaction leaves the record
      // untouched, and the Runner never hears a desired set that would close
      // the live adapter.
      expect(fixture.updateHarnessInstance).toHaveBeenCalledTimes(1);
      expect(fixture.reconcileHarnesses).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it("turns an idle AI engine off and reconciles the remaining desired set", async () => {
    const fixture = harnessCatalogServer({
      catalog: readyCatalog,
      connected: true,
      environmentKind: "main",
      runnerOwner: ownerId,
    });
    const app = await fixture.server;
    try {
      const patched = await injectRpcRequest(app, "commands.dispatch", {
        enabled: false,
        environmentId,
        harnessInstanceId,
        idempotencyKey: "disable-harness",
        type: "harness.enabled.set",
      });
      expect(patched.statusCode).toBe(200);
      expect(fixture.updateHarnessInstance).toHaveBeenCalledTimes(1);
      expect(fixture.reconcileHarnesses).toHaveBeenCalledTimes(1);
    } finally {
      await app.close();
    }
  });

  it("admits an account only against the source its engine declared", async () => {
    const fixture = harnessCatalogServer({
      connected: true,
      environmentKind: "main",
      harnessDrivers: [
        {
          accessModes: [...ThreadAccessModeSchema.options],
          driverKind: "native",
          readiness: "configured",
          sources: [
            {
              fields: [],
              kind: "first-party",
              label: "Native",
              quota: "none",
              sourceId: "native",
              stateKinds: ["ambient", "isolated"],
            },
            {
              fields: [{ id: "baseUrl", kind: "url", label: "Base URL" }],
              kind: "compatible-endpoint",
              label: "Compatible endpoint",
              quota: "none",
              sourceId: "compatible",
              stateKinds: ["isolated"],
            },
          ],
        },
      ],
      runnerOwner: ownerId,
    });
    const app = await fixture.server;
    const create = (
      input: Readonly<Record<string, unknown>>,
    ): ReturnType<typeof injectRpcRequest> =>
      injectRpcRequest(app, "commands.dispatch", {
        driverKind: "native",
        environmentId,
        name: "Account",
        stateKind: "isolated",
        type: "harness.create",
        ...input,
      });
    try {
      // A source nobody declared is not a source, whatever the person typed.
      const unknownSource = await create({
        idempotencyKey: "source-unknown",
        sourceId: "gateway",
      });
      expect(unknownSource.statusCode).toBe(409);
      expect(rpcError(unknownSource).message).toBe(
        "This AI engine does not offer that source here",
      );

      // The declaration also says where an account of it may live.
      const wrongState = await create({
        idempotencyKey: "source-state",
        sourceId: "compatible",
        config: { baseUrl: "https://openrouter.ai/api/v1" },
        stateKind: "ambient",
      });
      expect(wrongState.statusCode).toBe(409);
      expect(rpcError(wrongState).message).toBe(
        "Compatible endpoint accounts only support isolated AI engine state",
      );

      // A declared field is not optional, and a url field has to be reachable.
      const missingField = await create({ idempotencyKey: "source-field", sourceId: "compatible" });
      expect(missingField.statusCode).toBe(400);
      expect(rpcError(missingField).message).toBe("Base URL is required");
      const badUrl = await create({
        config: { baseUrl: "openrouter.ai" },
        idempotencyKey: "source-url",
        sourceId: "compatible",
      });
      expect(badUrl.statusCode).toBe(400);
      expect(rpcError(badUrl).message).toBe("Base URL must be an http:// or https:// address");

      // The parts of a url a driver's request would drop are the parts a secret
      // can be hidden in: neither reaches the endpoint, and the credential
      // would be stored and logged in clear.
      const embeddedCredentials = await create({
        config: { baseUrl: "https://user:pass@host/v1" },
        idempotencyKey: "source-url-credentials",
        sourceId: "compatible",
      });
      expect(embeddedCredentials.statusCode).toBe(400);
      expect(rpcError(embeddedCredentials).message).toBe(
        "Base URL must not carry credentials, a query, or a fragment",
      );
      const fragment = await create({
        config: { baseUrl: "https://host/v1#x" },
        idempotencyKey: "source-url-fragment",
        sourceId: "compatible",
      });
      expect(fragment.statusCode).toBe(400);
      expect(rpcError(fragment).message).toBe(
        "Base URL must not carry credentials, a query, or a fragment",
      );

      // A value the source never asked for would reach the driver as a setting
      // it cannot parse, so it is refused here rather than stored.
      const strayKey = await create({
        config: { baseUrl: "https://openrouter.ai/api/v1", region: "us-east-1" },
        idempotencyKey: "source-stray",
        sourceId: "compatible",
      });
      expect(strayKey.statusCode).toBe(400);
      expect(rpcError(strayKey).message).toBe("Compatible endpoint has no region setting");

      // What survives is the declared record, and the source the row now names.
      const created = await create({
        config: { baseUrl: "  https://openrouter.ai/api/v1  " },
        idempotencyKey: "source-accepted",
        sourceId: "compatible",
      });
      expect(created.statusCode).toBe(200);
      expect(fixture.createHarnessInstance).toHaveBeenCalledWith(
        expect.objectContaining({
          config: { baseUrl: "https://openrouter.ai/api/v1" },
          sourceId: "compatible",
        }),
      );

      // A source with no fields stores nothing at all.
      const firstParty = await create({ idempotencyKey: "source-first-party", sourceId: "native" });
      expect(firstParty.statusCode).toBe(200);
      expect(fixture.createHarnessInstance).toHaveBeenLastCalledWith(
        expect.objectContaining({ config: {}, sourceId: "native" }),
      );
    } finally {
      await app.close();
    }
  });

  it("dispatches an installed-engine update and refuses it while an affected Run is active", async () => {
    const driver: TestRunnerHarnessDriver = {
      accessModes: ["full-access"],
      driverKind: "native",
      installation: {
        latestVersion: "2.0.0",
        scope: "all",
        update: "available",
        version: "1.0.0",
      },
      readiness: "configured",
      sources: [
        {
          fields: [],
          kind: "first-party",
          label: "Native",
          quota: "none",
          sourceId: "native",
          stateKinds: ["ambient", "isolated"],
        },
      ],
    };
    const idle = harnessCatalogServer({
      connected: true,
      environmentKind: "main",
      harnessDrivers: [driver],
      runnerOwner: ownerId,
    });
    const idleApp = await idle.server;
    try {
      const response = await injectRpcRequest(idleApp, "commands.dispatch", {
        driverKind: "native",
        environmentId,
        idempotencyKey: "update-native",
        type: "harness.update",
      });
      expect(response.statusCode).toBe(200);
      expect(idle.dispatch).toHaveBeenCalledWith(
        expect.objectContaining({ driverKind: "native", type: "harness.update" }),
        expect.any(AbortSignal),
      );
      const repeated = await injectRpcRequest(idleApp, "commands.dispatch", {
        driverKind: "native",
        environmentId,
        idempotencyKey: "update-native",
        type: "harness.update",
      });
      expect(repeated.statusCode).toBe(200);
      expect(idle.dispatch.mock.calls[1]?.[0].commandId).toBe(
        idle.dispatch.mock.calls[0]?.[0].commandId,
      );
      const unsupported = await injectRpcRequest(idleApp, "commands.dispatch", {
        driverKind: "native",
        environmentId,
        idempotencyKey: "unsupported-toggle",
        type: "harness.update",
        automaticUpdates: true,
      });
      expect(unsupported.statusCode).toBe(409);
      expect(idle.dispatch).toHaveBeenCalledTimes(2);
    } finally {
      await idleApp.close();
    }

    const busy = harnessCatalogServer({
      activeRun: true,
      connected: true,
      environmentKind: "main",
      harnessDrivers: [
        { ...driver, installation: { ...driver.installation!, automaticUpdates: false } },
      ],
      runnerOwner: ownerId,
    });
    const busyApp = await busy.server;
    try {
      const response = await injectRpcRequest(busyApp, "commands.dispatch", {
        driverKind: "native",
        environmentId,
        idempotencyKey: "update-busy-native",
        type: "harness.update",
      });
      expect(response.statusCode).toBe(409);
      expect(busy.dispatch).not.toHaveBeenCalled();
      // Changing a preference never invokes the installer, so it is safe during a run.
      const toggled = await injectRpcRequest(busyApp, "commands.dispatch", {
        driverKind: "native",
        environmentId,
        idempotencyKey: "enable-updates",
        type: "harness.update",
        automaticUpdates: true,
      });
      expect(toggled.statusCode).toBe(200);
      expect(busy.dispatch).toHaveBeenCalledWith(
        expect.objectContaining({ type: "harness.update", automaticUpdates: true }),
        expect.any(AbortSignal),
      );
    } finally {
      await busyApp.close();
    }
  });

  it("changes a computer's automatic updates only where its Runner keeps the one preference", async () => {
    const driver: TestRunnerHarnessDriver = {
      accessModes: ["full-access"],
      driverKind: "native",
      installation: {
        automaticUpdates: false,
        latestVersion: "2.0.0",
        scope: "all",
        update: "available",
        version: "1.0.0",
      },
      readiness: "configured",
      sources: [
        {
          fields: [],
          kind: "first-party",
          label: "Native",
          quota: "none",
          sourceId: "native",
          stateKinds: ["ambient", "isolated"],
        },
      ],
    };
    const set = (enabled: boolean, idempotencyKey: string) => ({
      enabled,
      environmentId,
      idempotencyKey,
      type: "harness.automaticUpdates.set",
    });
    // An older Runner's strict commands would refuse this one, so it never reaches it.
    const older = harnessCatalogServer({
      connected: true,
      environmentKind: "main",
      harnessDrivers: [driver],
      runnerOwner: ownerId,
    });
    const olderApp = await older.server;
    try {
      const refused = await injectRpcRequest(olderApp, "commands.dispatch", set(true, "older"));
      expect(refused.statusCode).toBe(409);
      expect(rpcError(refused).message).toBe(
        "Update Opensteer on that computer before changing its automatic updates",
      );
      expect(older.dispatch).not.toHaveBeenCalled();
    } finally {
      await olderApp.close();
    }

    const current = harnessCatalogServer({
      activeRun: true,
      connected: true,
      environmentKind: "main",
      harnessDrivers: [driver],
      runnerCapabilities: ["agent-tools-plan-v1", "automatic-engine-updates-v1"],
      runnerOwner: ownerId,
    });
    const currentApp = await current.server;
    try {
      // A preference never runs an installer, so a Run in progress does not hold it.
      const enabled = await injectRpcRequest(currentApp, "commands.dispatch", set(true, "on"));
      expect(enabled.statusCode).toBe(200);
      expect(rpcData(enabled)).toEqual({ enabled: true, type: "harness.automaticUpdates.set" });
      expect(current.dispatch).toHaveBeenCalledWith(
        {
          commandId: expect.any(String),
          correlationId: expect.any(String),
          enabled: true,
          environmentId,
          type: "harness.automatic-updates.set",
        },
        expect.any(AbortSignal),
      );
      const repeated = await injectRpcRequest(currentApp, "commands.dispatch", set(true, "on"));
      expect(repeated.statusCode).toBe(200);
      const disabled = await injectRpcRequest(currentApp, "commands.dispatch", set(false, "on"));
      expect(disabled.statusCode).toBe(200);
      const [first, second, third] = current.dispatch.mock.calls.map(([command]) => command);
      expect(second?.commandId).toBe(first?.commandId);
      expect(third?.commandId).not.toBe(first?.commandId);
    } finally {
      await currentApp.close();
    }
  });

  it("answers profile creation after the durable write while cold catalog startup continues", async () => {
    const coldCatalog = Promise.withResolvers<readonly HarnessInstanceCatalog[]>();
    const fixture = harnessCatalogServer({
      connected: true,
      environmentKind: "main",
      harnessDrivers: [
        {
          accessModes: [...ThreadAccessModeSchema.options],
          driverKind: "native",
          readiness: "configured",
          sources: [
            {
              fields: [],
              kind: "first-party",
              label: "Native",
              quota: "none",
              sourceId: "native",
              stateKinds: ["ambient", "isolated"],
            },
          ],
        },
      ],
      reconcileHarnesses: async () => await coldCatalog.promise,
      runnerOwner: ownerId,
    });
    const app = await fixture.server;
    try {
      const created = await injectRpcRequest(app, "commands.dispatch", {
        driverKind: "native",
        environmentId,
        idempotencyKey: "create-cold-harness",
        name: "Cold account",
        sourceId: "native",
        stateKind: "isolated",
        type: "harness.create",
      });

      expect(created.statusCode).toBe(200);
      await vi.waitFor(() => expect(fixture.reconcileHarnesses).toHaveBeenCalledTimes(1));
      expect(fixture.createHarnessInstance).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ name: "Cold account", environmentId }),
      );
      expect(rpcData(created)).toMatchObject({ harness: { id: harnessInstanceId } });
      coldCatalog.resolve([]);
    } finally {
      coldCatalog.resolve([]);
      await app.close();
    }
  });

  it("reconciles every explicit enabled-state request", async () => {
    const fixture = harnessCatalogServer({
      catalog: readyCatalog,
      connected: true,
      environmentKind: "main",
      runnerOwner: ownerId,
    });
    const app = await fixture.server;
    try {
      const patched = await injectRpcRequest(app, "commands.dispatch", {
        // This matches the route's initial read. A concurrent mutation can still
        // make the store transaction change state, so the route must not use
        // that read to decide whether reconciliation is necessary.
        enabled: true,
        environmentId,
        harnessInstanceId,
        idempotencyKey: "enable-harness",
        type: "harness.enabled.set",
      });
      expect(patched.statusCode).toBe(200);
      expect(fixture.updateHarnessInstance).toHaveBeenCalledTimes(1);
      expect(fixture.reconcileHarnesses).toHaveBeenCalledTimes(1);
    } finally {
      await app.close();
    }
  });

  it("refuses to sign an AI engine out while it is still running work", async () => {
    const fixture = harnessCatalogServer({
      activeRun: true,
      catalog: signedInCatalog,
      connected: true,
      environmentKind: "main",
      runnerOwner: ownerId,
    });
    const app = await fixture.server;
    try {
      const refused = await injectRpcRequest(app, "commands.dispatch", {
        environmentId,
        harnessInstanceId,
        idempotencyKey: "logout-harness",
        type: "harness.authentication.logout",
      });
      expect(refused.statusCode).toBe(409);
      expect(refused.json()).toMatchObject({ error: { code: "conflict", retryable: true } });
      expect(fixture.manageHarnessAuthentication).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it("drops the stale catalog when signing an idle AI engine out", async () => {
    const fixture = harnessCatalogServer({
      catalog: signedInCatalog,
      connected: true,
      environmentKind: "main",
      reconcileHarnesses: async () => {
        throw new Error("Runner went away");
      },
      runnerOwner: ownerId,
    });
    const app = await fixture.server;
    try {
      const signedOut = await injectRpcRequest(app, "commands.dispatch", {
        environmentId,
        harnessInstanceId,
        idempotencyKey: "logout-harness",
        type: "harness.authentication.logout",
      });
      // The re-inspection failed, which is exactly when the stale "connected"
      // catalog would otherwise survive the sign-out.
      expect(signedOut.statusCode).toBe(200);
      expect(fixture.discardHarnessCatalog).toHaveBeenCalledWith(environmentId, harnessInstanceId);
    } finally {
      await app.close();
    }
  });

  it("removes an existing-CLI profile without touching the machine's provider files", async () => {
    const fixture = harnessCatalogServer({
      catalog: readyCatalog,
      connected: true,
      environmentKind: "main",
      runnerOwner: ownerId,
      stateKind: "ambient",
    });
    const app = await fixture.server;
    try {
      const removed = await injectRpcRequest(app, "commands.dispatch", {
        environmentId,
        harnessInstanceId,
        idempotencyKey: "remove-harness",
        type: "harness.delete",
      });
      expect(removed.statusCode).toBe(200);
      expect(fixture.removeHarnessInstance).toHaveBeenCalledWith(environmentId, harnessInstanceId);
      expect(
        fixture.manageHarnessAuthentication.mock.calls.map(([, request]) => request.action),
      ).toEqual(["remove"]);
      expect(fixture.reconcileHarnesses).toHaveBeenCalledTimes(1);
    } finally {
      await app.close();
    }
  });

  it("starts authentication only from an explicit catalog action", async () => {
    for (const catalog of [readyCatalog, { ...authenticationRequiredCatalog, setupMethods: [] }]) {
      const fixture = harnessCatalogServer({
        catalog,
        connected: true,
        environmentKind: "main",
      });
      const app = await fixture.server;
      try {
        const response = await injectHarnessAuthentication(
          app,
          "POST",
          environmentId,
          harnessInstanceId,
        );
        expect(response.statusCode).toBe(409);
        expect(response.json()).toMatchObject({ error: { code: "conflict" } });
        expect(fixture.manageHarnessAuthentication).not.toHaveBeenCalled();
      } finally {
        await app.close();
      }
    }
  });

  it("starts no plan sign-in that is off on its Cloud Computer, and every other as ever", async () => {
    const start = async (options: Partial<Parameters<typeof harnessCatalogServer>[0]>) => {
      const fixture = harnessCatalogServer({
        authenticationState: () => ({ status: "ready" }),
        catalog: authenticationRequiredCatalog,
        connected: true,
        environmentKind: "main",
        reconcileHarnesses: async () => [readyCatalog],
        ...options,
      });
      const app = await fixture.server;
      try {
        const response = await injectHarnessAuthentication(
          app,
          "POST",
          environmentId,
          harnessInstanceId,
        );
        return { asked: fixture.manageHarnessAuthentication.mock.calls.length, response };
      } finally {
        await app.close();
      }
    };
    const everyMaker = [...aiPlanMakers];
    const refused = await start({ aiPlansOff: everyMaker, cloudComputer: environmentId });
    expect(refused.response.statusCode).toBe(409);
    expect(refused.response.json()).toMatchObject({ error: { message: planSignInOff } });
    expect(refused.asked).toBe(0);

    const key = HarnessInstanceCatalogSchema.parse({
      ...authenticationRequiredCatalog,
      setupMethods: [
        {
          connectionSlot: "primary",
          inputLabel: "API key",
          kind: "secret-input",
          label: "API key",
          methodId: "subscription",
        },
      ],
    });
    for (const untouched of [
      // Nothing is off: the owner's own Cloud Computer hears of no maker.
      { cloudComputer: environmentId },
      // A key, where every plan is off.
      { aiPlansOff: everyMaker, catalog: key, cloudComputer: environmentId },
      // A Mac or somebody's own server, and a Mac joined to a Cloud Computer.
      { aiPlansOff: everyMaker },
      { aiPlansOff: everyMaker, cloudComputer: createId("environment") },
    ]) {
      const { asked, response } = await start(untouched);
      expect(response.statusCode).toBe(200);
      expect(asked).toBeGreaterThan(0);
    }
  });

  it("passes all auth operations through while connected and recaptures on ready", async () => {
    const fixture = harnessCatalogServer({
      authenticationState: (action) =>
        action === "start"
          ? {
              challenge: {
                kind: "device-code",
                userCode: "OPEN-STEER",
                verificationUrl: "https://example.test/device",
              },
              status: "pending",
            }
          : action === "read"
            ? { status: "ready" }
            : { status: "not-started" },
      catalog: authenticationRequiredCatalog,
      connected: true,
      environmentKind: "main",
      reconcileHarnesses: async () => [readyCatalog],
    });
    const app = await fixture.server;
    try {
      const started = await injectHarnessAuthentication(
        app,
        "POST",
        environmentId,
        harnessInstanceId,
      );
      expect(started.statusCode).toBe(200);
      expect(rpcData(started)).toMatchObject({
        authentication: { challenge: { userCode: "OPEN-STEER" }, status: "pending" },
        environmentStatus: "connected",
      });

      const read = await injectHarnessAuthentication(app, "GET", environmentId, harnessInstanceId);
      expect(read.statusCode).toBe(200);
      expect(rpcData(read)).toEqual({
        authentication: { status: "ready" },
        environmentStatus: "connected",
      });
      await vi.waitFor(() => expect(fixture.reconcileHarnesses).toHaveBeenCalledTimes(1));
      expect(fixture.reconcileHarnesses).toHaveBeenCalledWith(
        environmentId,
        [expect.objectContaining({ id: harnessInstanceId })],
        expect.any(AbortSignal),
        [harnessInstanceId],
      );
      expect(fixture.recordHarnessCatalogs).toHaveBeenCalledExactlyOnceWith({
        catalogs: [readyCatalog],
        inspectedAt: expect.any(Number),
        // Written under the connection that answered.
        connectionGeneration: 1,
        environmentId,
        expectedRevisions: new Map([[harnessInstanceId, 1]]),
      });

      const cancelled = await injectHarnessAuthentication(
        app,
        "DELETE",
        environmentId,
        harnessInstanceId,
      );
      expect(cancelled.statusCode).toBe(200);
      expect(rpcData(cancelled)).toMatchObject({
        authentication: { status: "not-started" },
        environmentStatus: "connected",
      });
      expect(
        fixture.manageHarnessAuthentication.mock.calls.map(([, request]) => request.action),
      ).toEqual(["start", "read", "cancel"]);
    } finally {
      await app.close();
    }
  });

  it("lists, switches and signs in to an account's MCP servers without touching the account", async () => {
    const authorizationUrl = "https://service.example/authorize?state=s";
    const fixture = harnessCatalogServer({
      authenticationState: (action) =>
        action === "start-mcp-server"
          ? {
              challenge: {
                authorizationUrl,
                inputPrompt: "Paste the address",
                kind: "browser-code",
              },
              status: "pending",
            }
          : { status: "ready" },
      // An account whose own sign-in needs nothing, and offers no way to do it here.
      catalog: { ...readyCatalog, setupMethods: [] },
      connected: true,
      environmentKind: "main",
    });
    const app = await fixture.server;
    const account = { environmentId, harnessInstanceId };
    const harness = expect.objectContaining({ id: harnessInstanceId });
    const command = (input: Record<string, unknown>) =>
      injectRpcRequest(app, "commands.dispatch", {
        ...account,
        idempotencyKey: createId("command"),
        ...input,
      });
    try {
      const listed = await injectRpcRequest(app, "harness.mcpServers.list", account);
      expect(rpcData(listed)).toEqual({
        servers: [{ name: "natural", status: "sign-in", title: "natural" }],
      });
      expect(fixture.mcpServers).toHaveBeenLastCalledWith(
        environmentId,
        { harness },
        expect.any(AbortSignal),
      );

      const switched = await command({
        enabled: false,
        mcpServer: "natural",
        type: "harness.mcpServer.set",
      });
      expect(rpcData(switched)).toEqual({ enabled: false, type: "harness.mcpServer.set" });
      expect(fixture.mcpServers).toHaveBeenLastCalledWith(
        environmentId,
        { change: { enabled: false, name: "natural" }, harness },
        expect.any(AbortSignal),
      );

      const started = await command({ mcpServer: "natural", type: "harness.mcpServer.signIn" });
      expect(rpcData(started)).toMatchObject({
        authentication: { challenge: { authorizationUrl }, status: "pending" },
        type: "harness.mcpServer.signIn",
      });
      const submitted = await command({
        type: "harness.authentication.submit",
        value: "http://localhost:4100/callback?code=1&state=s",
      });
      expect(rpcData(submitted)).toMatchObject({ authentication: { status: "ready" } });
      expect(
        fixture.manageHarnessAuthentication.mock.calls.map(([, request]) => request.action),
      ).toEqual(["start-mcp-server", "submit"]);
      // The account's models are neither forgotten nor read again.
      expect(fixture.reconcileHarnesses).not.toHaveBeenCalled();
      expect(fixture.discardHarnessCatalog).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it("neither lists nor changes the MCP servers of an account the company gave", async () => {
    const fixture = harnessCatalogServer({
      catalog: readyCatalog,
      connected: true,
      environmentKind: "main",
      providedBy: "ai",
    });
    const app = await fixture.server;
    const account = { environmentId, harnessInstanceId };
    const server = { ...account, idempotencyKey: createId("command"), mcpServer: "natural" };
    try {
      for (const asked of [
        injectRpcRequest(app, "harness.mcpServers.list", account),
        ...[
          { ...server, type: "harness.mcpServer.signIn" as const },
          { ...server, enabled: false, type: "harness.mcpServer.set" as const },
        ].map((command) => injectRpcRequest(app, "commands.dispatch", command)),
      ])
        expect((await asked).json()).toMatchObject({
          ok: false,
          error: { message: expect.stringMatching(/ manages this AI account\.$/u) },
        });
      expect(fixture.mcpServers).not.toHaveBeenCalled();
      expect(fixture.manageHarnessAuthentication).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it("lets the Personal owner sign an AI engine in on the hosting computer", async () => {
    const app = await harnessCatalogServer({
      catalog: readyCatalog,
      connected: false,
      environmentKind: "main",
    }).server;
    try {
      expect(await injectTestResource(app, "environment")).toMatchObject({
        environments: [{ harnessAuthenticationAllowed: true }],
      });
    } finally {
      await app.close();
    }
  });

  it("refuses a selection whose account belongs to another work location", async () => {
    // The account fixes the work location, so a pair that disagrees is not a
    // choice anybody could have made in a picker.
    const fixture = harnessCatalogServer({
      catalog: readyCatalog,
      connected: true,
      environmentKind: "main",
    });
    const app = await fixture.server;
    try {
      const refused = await injectRpcRequest(app, "commands.dispatch", {
        idempotencyKey: "remember-a-mismatch",
        selection: {
          environmentId: createId("environment"),
          harnessInstanceId,
          modelSelection,
        },
        type: "execution.preferences.remember",
      });

      expect(refused.statusCode).toBe(409);
      expect(refused.json()).toMatchObject({
        error: { code: "conflict", message: "The selected AI engine is not available" },
      });
      expect(fixture.rememberExecutionChoice).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });
});

async function requestRouteServer(options: {
  readonly browser?: object;
  readonly continuations?: object;
  readonly ownerId: UserId;
  readonly request: OpensteerRequest;
  readonly requestResponseVault?: NonNullable<HostServerTestOverrides["requestResponseVault"]>;
  readonly sendControl?: (...args: never[]) => Promise<unknown>;
  readonly store?: {
    readonly getThreadForOwner?: (...args: never[]) => Promise<unknown>;
    readonly requests?: Record<string, unknown>;
  };
}) {
  const requests = {
    get: vi.fn(async () => options.request),
    referenceForOwner: vi.fn(async () => ({ request: options.request, revision: "1" })),
    originatingPendingPage: vi.fn(async () => ({
      requests: [options.request],
      reviewedRevisions: { [options.request.id]: "1" },
      window: { byteCount: 1, hasMore: false, itemCount: 1, nextBefore: null, totalItems: 1 },
    })),
    ...options.store?.requests,
  };
  return createHostServer({
    requestResponseVault:
      options.requestResponseVault ??
      ({
        fingerprint: vi.fn(async () => "hmac-sha256-v1:1:test"),
        open: vi.fn(),
        seal: vi.fn(async () => ({ envelope: Buffer.from("encrypted"), keyVersion: 1 })),
      } as never),

    agentTools: {} as never,
    authenticator: { authenticateUser: async () => options.ownerId } as never,
    browser: { ...options.browser } as never,
    commands: { sendControl: options.sendControl ?? vi.fn() } as never,
    integrations: {
      ...hostServerTestDependencies().integrations,
      ...(options.continuations ? { continuations: options.continuations as never } : {}),
    },
    credentials: {} as never,
    discovery: testDiscovery,
    realtime: testRealtime(),
    runnerAuthenticator: {} as never,
    runners: {} as never,
    store: {
      getThreadForOwner: vi.fn(async () => ({ id: options.request.originatingThreadId })),
      ...options.store,
      requests,
    } as never,
  } satisfies HostServerTestOverrides);
}

function pendingRequestFixture(
  kind: "browser.access" | "harness.input",
): Extract<OpensteerRequest, { status: "pending" }> {
  return {
    callId: crypto.randomUUID(),
    cancellationReason: null,
    createdAt: new Date().toISOString(),
    id: createId("request"),
    kind,
    mode: kind === "harness.input" ? "live" : "durable",
    originatingOccurrenceId: null,
    originatingRunId: createId("run"),
    originatingThreadId: createId("thread"),
    payload:
      kind === "harness.input"
        ? { kind }
        : { kind, reason: "Use the signed-in portal", suggestion: { kind: "user_choice" } },
    presentation:
      kind === "harness.input"
        ? {
            fields: [
              {
                custom: false,
                id: "password",
                multiSelect: false,
                prompt: "Enter the password",
                secret: true,
              },
            ],
            kind: "form",
            title: "Input needed",
          }
        : {
            kind: "external",
            subject: { id: createId("thread"), kind: "thread" },
            title: "Browser access",
          },
    requestedBy: createId("user"),
    requiredActor: "requester",
    resolvedAt: null,
    resolvedBy: null,
    response: null,
    status: "pending",
  };
}

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "opensteer-host-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

it("registers phone previews as a session mutation without durable command admission", async () => {
  const session = testAuthenticatedSession(fixtureOwnerId);
  const register = vi.fn(async () => undefined);
  const authenticator = new HostAuthenticator({
    identity: {
      nativeOpenIdConfiguration: () => undefined,
      authenticateNativeAccessToken: async () => ({
        absoluteExpiresAt: new Date(session.absoluteExpiresAt),
        application: "mobile",
        clientId: "opensteer-mobile",
        createdAt: new Date(session.createdAt),
        expiresAt: new Date(session.expiresAt),
        sessionId: session.id,
        subject: session.user.id,
      }),
      requireSession: async () => session,
      userSessionProfile: async () => session.user,
    } as never,
    publicUrl: new URL("https://opensteer.example"),
  });
  const previews = {
    register,
  } as unknown as import("../notifications/notification-preview-service.js").NotificationPreviewService;
  const app = await createHostServer(
    hostServerTestDependencies({
      authenticator,
      discovery: testDiscovery,
      notificationPreviews: previews,
    }),
  );
  try {
    const capabilityDependencies = {
      authenticator,
      notificationPreviews: previews,
    };
    expect(advertisedCapabilities(capabilityDependencies)).toContain("notification-preview-v1");
    expect(advertisedCapabilities({ authenticator })).not.toContain("notification-preview-v1");
    const command = {
      type: "notification.preview.register",
      installationId: "phone-installation",
      accountId: `acct_${crypto.randomUUID()}`,
      keyId: Buffer.alloc(16).toString("base64url"),
      key: Buffer.alloc(32).toString("base64url"),
    };
    const headers = { authorization: "Bearer native-phone" };
    const response = await injectRpcRequest(app, "commands.dispatch", command, headers);
    expect(rpcData(response)).toEqual({
      type: command.type,
      installationId: command.installationId,
      keyId: command.keyId,
      registered: true,
    });
    expect(register).toHaveBeenCalledWith({
      ...command,
      userId: session.user.id,
      authSessionId: session.id,
    });
    expect(response.body).not.toContain(command.key);
    const invalid = await injectRpcRequest(
      app,
      "commands.dispatch",
      { ...command, key: "secret-invalid-key" },
      headers,
    );
    expect(invalid.statusCode).toBe(400);
    expect(invalid.body).not.toContain("secret-invalid-key");
    expect(register).toHaveBeenCalledTimes(1);
    const spoof = await injectRpcRequest(
      app,
      "commands.dispatch",
      { ...command, userId: createId("user"), authSessionId: "another-session" },
      headers,
    );
    // Fields the command does not have are left out, so only the session says whose key this is.
    expect(spoof.statusCode, spoof.body).toBe(200);
    expect(register).toHaveBeenLastCalledWith({
      ...command,
      userId: session.user.id,
      authSessionId: session.id,
    });
  } finally {
    await app.close();
  }
});
