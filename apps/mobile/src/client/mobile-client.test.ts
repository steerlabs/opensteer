import type {
  HostApiCommandInput,
  HostApiCommandOutput,
  RpcCallOptions,
} from "@opensteer/protocol";
import { NotificationPreviews } from "../notifications/notification-preview.js";
import {
  HostSessionExchangeError,
  type HostSessionExchangeFailure,
  type NativeOAuthIdentity,
} from "@opensteer/client/auth";
import {
  HostTransportError,
  clientLoginId,
  clientScopeKey,
  connectionNotice,
  type DeploymentConnectionInput,
  type ListingPrivateFilesystem,
} from "@opensteer/client/connections";
import { presentClientIssue } from "@opensteer/client/feedback";
import { createMockHostPort } from "./mock-host-port.js";
import { mockDeploymentConnections } from "./mock-mode.js";
import {
  HostClientRequestError,
  HttpHostClient,
  hostMessageOutbox,
  createMessageOutboxStorage,
  enqueueDraft,
  messageStorageFingerprint,
  type HostClient,
} from "@opensteer/client/host";
import { readCompany } from "@opensteer/client/company";
import {
  MockDesktopUpdates,
  MockHostClient,
  MockPersonalSocket,
  mockCompanyState,
} from "@opensteer/client/mock";
import {
  buildNativeIntegrationAuthorizationCallback,
  IntegrationAuthorizationCancelledError,
  IntegrationOAuthAttemptIdSchema,
} from "@opensteer/client/integrations";
import {
  MemoryPrivateFilesystem,
  signTestDiscoveryEnvelope,
  testHostAuthorityKeys,
} from "@opensteer/client/test-support";
import {
  createId,
  type ThreadId,
  opensteerMobileAccountOAuthCallback,
  opensteerMobileHostOAuthCallback,
  opensteerMobileOAuthClientId,
} from "@opensteer/core";
import { ControlPlaneAccountIdSchema } from "@opensteer/control-plane-protocol";
import { DeploymentIdSchema } from "@opensteer/core";
import { encodeBase64Url } from "@opensteer/shared/base64url";
import {
  companyGateReason,
  SessionExchangeResponseSchema,
  sessionExchangePath,
} from "@opensteer/protocol";
import { describe, expect, it, vi } from "vitest";
import {
  asInput,
  testDeploymentConnection,
  testHomeProofAnswer,
} from "../../test-support/deployment-fixtures.js";
import { MemorySecureStore } from "../platform/memory-secure-store.js";
import { createSecureRecordStore } from "../platform/secure-record-store.js";
import { createDeploymentCredentials } from "./deployment-credentials.js";
import { getMobileMediaHost } from "../browser/media-host-registry.js";
import { createHostNetwork } from "../platform/host-network.js";
import { phoneEnrollmentHost } from "../platform/phone-enrollment-host.js";
import { threadDraftRevision } from "./thread-drafts.js";
import { offlineAttachment as fixture } from "../../test-support/offline-attachment.js";
import {
  createNetworkHostPort,
  type HostEpochAgreement,
  type MobileHostPort,
  type MobileHostPortFactory,
} from "./host-port.js";
import { MobileClient, type MobileClientOptions } from "./mobile-client.js";
import { movePhoneHere } from "../phone-setup/move-phone-here.js";
import { IphoneAppsController, type DeliverLeave } from "../iphone-apps/controller.js";
import type { IphoneAppsOwner } from "../iphone-apps/owner.js";
import { createFakeIphoneApps } from "../iphone-apps/fake-bridge.js";

const oauthIdentity: NativeOAuthIdentity = {
  accountCallback: opensteerMobileAccountOAuthCallback,
  application: "mobile",
  clientId: opensteerMobileOAuthClientId,
  hostCallback: opensteerMobileHostOAuthCallback,
};

const serverId = "dep_0192f4a1-1111-4000-8000-000000000001";
const otherId = "dep_0192f4a1-4444-4000-8000-000000000004";

/**
 * The Host, as far as this file is concerned: what was attached, what was
 * disposed, and whether a credential is held. Nothing here speaks to a network;
 * the attachment decisions are what these tests are about.
 */
function testPort(options: {
  readonly held: boolean;
  /** Makes every attachment refuse the commands it is asked to send. */
  readonly refusesCommands?: boolean;
  /**
   * Read credentials from the real OAuth manager and session store instead of
   * answering a constant, so a sign-out is observed rather than simulated.
   */
  readonly realCredentials?: boolean;
  readonly verification?: HostEpochAgreement;
  readonly configureClient?: (
    client: MockHostClient,
    authorization: Parameters<MobileHostPort["attach"]>[0]["authorization"],
  ) => void;
}) {
  const attached: { deploymentId: string; origin: string | null }[] = [];
  const scopes: Parameters<MobileHostPort["attach"]>[0]["clientScope"][] = [];
  const capabilityReaders: Parameters<MobileHostPort["attach"]>[0]["capabilities"][] = [];
  /** Every command any attachment was asked to send. */
  const commands: string[] = [];
  const credentialRequests: string[] = [];
  const disposed: string[] = [];
  /** Every route a version verification was actually asked about. */
  const verified: string[] = [];
  /** Makes the most recent attachment answer the way a refused Host does. */
  const refusals: (() => void)[] = [];
  /** Every Deployment whose saved stream state was cleared. */
  const streamCleared: string[] = [];
  const factory: MobileHostPortFactory = ({ oauth, sessions }): MobileHostPort => ({
    clearPersonalStreamCache: async (deploymentId) => {
      streamCleared.push(deploymentId);
    },
    credentials:
      options.realCredentials === true
        ? createDeploymentCredentials({ now: () => new Date(), oauth, sessions })
        : {
            authorization: async (connection) => {
              credentialRequests.push(connection.authority.document.deploymentId);
              return options.held ? "Bearer test" : null;
            },
            held: async () => options.held,
          },
    attach: ({
      connection,
      origin,
      capabilities,
      connectionController,
      clientScope,
      authorization,
    }) => {
      capabilityReaders.push(capabilities);
      scopes.push(clientScope);
      const deploymentId = connection.authority.document.deploymentId;
      attached.push({ deploymentId, origin });
      // A real client, so the attachment this port hands back is the shape
      // `MobileClient` actually owns and disposes.
      // No latency: `connected` is a real crossing these tests wait for.
      const hostClient = new MockHostClient({
        latencyMs: 0,
        ...(connectionController ? { connectionController } : {}),
        ...(clientScope ? { clientScope } : {}),
      });
      options.configureClient?.(hostClient, authorization);
      const release = hostClient.dispose.bind(hostClient);
      hostClient.dispose = () => {
        disposed.push(deploymentId);
        release();
      };
      // The Host's refusal is the one answer the in-memory client has no way
      // to give, so it is layered over the two members `MobileClient` reads:
      // everything else still runs on the real object and its private state.
      const listeners = new Set<() => void>();
      let refused = false;
      refusals.push(() => {
        refused = true;
        for (const listener of listeners) listener();
      });
      return new Proxy(hostClient, {
        get(target, property) {
          if (property === "getSnapshot") {
            return () => ({
              ...target.getSnapshot(),
              ...(refused ? { session: "authentication-required" as const } : {}),
            });
          }
          const send: SignalledDispatch = (command, call) => {
            commands.push(command.type);
            if (options.refusesCommands === true) {
              return Promise.reject(new Error("That deployment refused the command."));
            }
            return (target.dispatch as SignalledDispatch)(command, call);
          };
          if (property === "dispatch") return send;
          // Commands sent with a signal arrive through `rpc`, where tests' `dispatch` stubs answer.
          if (property === "rpc")
            return new Proxy(target.rpc, {
              get: (rpc, name) =>
                name === "commands.dispatch"
                  ? async (command: HostApiCommandInput, call?: RpcCallOptions) => ({
                      data: await send(command, call),
                      ok: true,
                    })
                  : Reflect.get(rpc, name),
            });
          if (property === "subscribe") {
            return (listener: () => void) => {
              listeners.add(listener);
              const detach = target.subscribe(listener);
              return () => {
                listeners.delete(listener);
                detach();
              };
            };
          }
          // The real instance stays the receiver, and every method it hands
          // back is bound to it: its private fields are not reachable through
          // the proxy.
          const value: unknown = Reflect.get(target, property, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    },
    desktopUpdates: () => new MockDesktopUpdates(),
    verifyEpoch: async (resolved) => {
      verified.push(resolved.origin);
      return options.verification ?? { status: "compatible", capabilities: [] };
    },
  });
  return {
    attached,
    capabilityReaders,
    commands,
    credentialRequests,
    disposed,
    factory,
    refusals,
    scopes,
    streamCleared,
    verified,
  };
}

/**
 * The Host's token endpoint, as far as an OAuth completion needs it. Every
 * other request in these tests is an empty document.
 */
let tokenSequence = 0;
const testFetch = async (input: URL | RequestInfo): Promise<Response> => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (!url.endsWith("/token")) return new Response("{}");
  tokenSequence += 1;
  return Response.json({
    access_token: `host-access-${tokenSequence}-${"a".repeat(20)}`,
    expires_in: 3_600,
    refresh_token: `host-refresh-${tokenSequence}-${"r".repeat(20)}`,
    token_type: "Bearer",
  });
};

/**
 * A filesystem that lets one catalog read be overtaken.
 *
 * The window this exists to open is real and narrow: a selection writes the
 * catalog and then reads it back through the fence, and between those two
 * moments anything else may have selected a different Deployment. Reproducing
 * that by racing two callers is a coin toss, so the read itself is the trigger
 * — the overtake runs on the first catalog read after a catalog write, which is
 * exactly the fence reading back what the selection just wrote.
 */
function overtakenCatalogReads(privateFiles: MemoryPrivateFilesystem) {
  const catalogFile = "deployments.json";
  let overtake: (() => Promise<void>) | null = null;
  let wroteCatalog = false;
  let running = false;
  const filesystem: ListingPrivateFilesystem = {
    root: privateFiles.root,
    listFiles: (path) => privateFiles.listFiles(path),
    directoryEmpty: (path) => privateFiles.directoryEmpty(path),
    ensureDirectory: (path) => privateFiles.ensureDirectory(path),
    fileExists: (path) => privateFiles.fileExists(path),
    readFile: async (path, maxBytes) => {
      const pending = overtake;
      if (pending !== null && wroteCatalog && !running && path.endsWith(catalogFile)) {
        overtake = null;
        running = true;
        try {
          await pending();
        } finally {
          running = false;
        }
      }
      return privateFiles.readFile(path, maxBytes);
    },
    removeFile: (path) => privateFiles.removeFile(path),
    writeFileAtomic: async (path, content) => {
      await privateFiles.writeFileAtomic(path, content);
      if (!running && path.endsWith(catalogFile)) wroteCatalog = true;
    },
    writeFileExclusive: (path, content) => privateFiles.writeFileExclusive(path, content),
  };
  return {
    filesystem,
    /** Runs `action` immediately before the catalog is read back after a write. */
    afterNextCatalogWrite: (action: () => Promise<void>) => {
      wroteCatalog = false;
      overtake = action;
    },
  };
}

function failingSelectionWrites(privateFiles: MemoryPrivateFilesystem) {
  let fail = false;
  const filesystem: ListingPrivateFilesystem = {
    root: privateFiles.root,
    listFiles: (path) => privateFiles.listFiles(path),
    directoryEmpty: (path) => privateFiles.directoryEmpty(path),
    ensureDirectory: (path) => privateFiles.ensureDirectory(path),
    fileExists: (path) => privateFiles.fileExists(path),
    readFile: (path, maxBytes) => privateFiles.readFile(path, maxBytes),
    removeFile: (path) => privateFiles.removeFile(path),
    writeFileAtomic: async (path, content) => {
      if (fail && path.endsWith("selection.json")) {
        fail = false;
        throw new Error("Selection storage did not answer.");
      }
      await privateFiles.writeFileAtomic(path, content);
    },
    writeFileExclusive: (path, content) => privateFiles.writeFileExclusive(path, content),
  };
  return {
    failNext: () => {
      fail = true;
    },
    filesystem,
  };
}

function blockedSignedOutWrites(privateFiles: MemoryPrivateFilesystem) {
  let blocked:
    | {
        readonly release: ReturnType<typeof deferred<void>>;
        readonly started: ReturnType<typeof deferred<void>>;
      }
    | undefined;
  const filesystem: ListingPrivateFilesystem = {
    root: privateFiles.root,
    listFiles: (path) => privateFiles.listFiles(path),
    directoryEmpty: (path) => privateFiles.directoryEmpty(path),
    ensureDirectory: (path) => privateFiles.ensureDirectory(path),
    fileExists: (path) => privateFiles.fileExists(path),
    readFile: (path, maxBytes) => privateFiles.readFile(path, maxBytes),
    removeFile: (path) => privateFiles.removeFile(path),
    writeFileAtomic: async (path, content) => {
      const pending = blocked;
      if (pending !== undefined && path.endsWith("signed-out.json")) {
        blocked = undefined;
        pending.started.resolve();
        await pending.release.promise;
      }
      await privateFiles.writeFileAtomic(path, content);
    },
    writeFileExclusive: (path, content) => privateFiles.writeFileExclusive(path, content),
  };
  return {
    blockNext: () => {
      const pending = { release: deferred<void>(), started: deferred<void>() };
      blocked = pending;
      return {
        release: () => pending.release.resolve(),
        started: pending.started.promise,
      };
    },
    filesystem,
  };
}

type SignalledDispatch = (
  command: HostApiCommandInput,
  call?: RpcCallOptions,
) => Promise<HostApiCommandOutput>;

function open(
  port: MobileHostPortFactory,
  privateFiles: ListingPrivateFilesystem = new MemoryPrivateFilesystem(),
  options: {
    readonly notificationPreviews?: NotificationPreviews;
    readonly lifecycle?: MobileClientOptions["lifecycle"];
    readonly accountOrigin?: string | null;
    readonly fetch?: MobileClientOptions["fetch"];
    readonly iphoneApps?: MobileClientOptions["iphoneApps"];
    readonly openIntegrationAuthorization?: MobileClientOptions["openIntegrationAuthorization"];
    readonly records?: MobileClientOptions["records"];
    /** A different Opensteer now answers at a saved Home's address. */
    readonly replacedHome?: () => boolean;
  } = {},
) {
  const opened: string[] = [];
  const client = new MobileClient({
    ...(options.notificationPreviews ? { notificationPreviews: options.notificationPreviews } : {}),
    ...(options.lifecycle ? { lifecycle: options.lifecycle } : {}),
    accountOrigin: options.accountOrigin ?? null,
    catalogFilePath: "/private/deployments.json",
    quietSeenFilePath: "/private/quiet-seen.json",
    draftsFilePath: "/private/drafts.json",
    usageNoticesFilePath: "/private/usage-notices.json",
    fetch: async (input, init) => {
      const url = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
      );
      if (url.pathname.includes("well-known")) {
        const home = (await client.catalog.load()).deployments.find(
          (connection) =>
            connection.authority.document.canonicalOrigin === url.origin &&
            connection.kind === "personal",
        );
        const proof = home && testHomeProofAnswer(url.href, home, options.replacedHome?.());
        if (proof) return proof;
      }
      return (options.fetch ?? testFetch)(input, init);
    },
    hostPort: port,
    ...(options.iphoneApps === undefined ? {} : { iphoneApps: options.iphoneApps }),
    oauthIdentity,
    openAuthorization: async (url) => {
      opened.push(url);
    },
    openIntegrationAuthorization:
      options.openIntegrationAuthorization ??
      (async () => {
        throw new Error("No integration authorization browser was arranged for this test.");
      }),
    privateFiles,
    randomBytes: (size) => new Uint8Array(size).fill(7),
    records:
      options.records ??
      createSecureRecordStore({ keyPrefix: "test", secureStore: new MemorySecureStore() }),
    selectionFilePath: "/private/selection.json",
    signedOutFilePath: "/private/signed-out.json",
  });
  return { client, opened, privateFiles };
}

const accountOrigin = "https://accounts.opensteer.test";
const accountSubject = ControlPlaneAccountIdSchema.parse(
  "acct_0192f4a1-7777-4000-8000-000000000007",
);

function accountFetch(subject = () => accountSubject): MobileClientOptions["fetch"] {
  return async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith("/revoke")) return new Response(null, { status: 200 });
    if (!url.endsWith("/token")) return new Response("{}");
    const form = new URLSearchParams(String(init?.body ?? ""));
    expect(form.get("grant_type")).toBe("authorization_code");
    return Response.json({
      access_token: `account-access-${"a".repeat(24)}`,
      expires_in: 3_600,
      id_token: accountIdToken(subject()),
      refresh_token: `account-refresh-${"r".repeat(24)}`,
      token_type: "Bearer",
    });
  };
}

async function signInTestAccount(client: MobileClient, opened: string[]): Promise<void> {
  await client.oauth.beginAccountSignIn();
  const authorization = new URL(opened.at(-1)!);
  const callback = new URL(opensteerMobileAccountOAuthCallback);
  callback.searchParams.set("code", "account-code");
  callback.searchParams.set("iss", accountOrigin);
  callback.searchParams.set("state", authorization.searchParams.get("state")!);
  await client.oauth.handleCallback(callback.toString());
}

function accountIdToken(subject = accountSubject): string {
  const encode = (value: unknown) =>
    encodeBase64Url(new TextEncoder().encode(JSON.stringify(value)));
  const now = Math.floor(Date.now() / 1_000);
  return `${encode({ alg: "EdDSA", typ: "JWT" })}.${encode({
    aud: opensteerMobileOAuthClientId,
    auth_time: now - 60,
    email: "mobile@opensteer.test",
    exp: now + 3_600,
    iss: accountOrigin,
    sub: subject,
  })}.${"s".repeat(86)}`;
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, reject, resolve };
}

const connectComputer = (generation: number): DeploymentConnectionInput =>
  asInput(
    testDeploymentConnection({
      deploymentId: serverId,
      kind: "personal",
      route: { generation, kind: "connect" },
    }),
  );

function legacyAccountCredential(subject = accountSubject, expiresAt = fixtureSessionExpiresAt) {
  return {
    accessToken: "legacy-account-access-0123456789",
    accessTokenExpiresAt: expiresAt,
    grantedScopes: ["openid", "profile"],
    issuerOrigin: accountOrigin,
    refreshToken: "legacy-account-refresh-0123456789",
    subject,
    updatedAt: "2026-08-01T00:00:00.000Z",
  };
}

describe("MobileClient upgrades of Account-connected computers", () => {
  it("revokes an Account Home with its stored PersonalRemote credential before forgetting it", async () => {
    const connection = testDeploymentConnection({
      deploymentId: serverId,
      route: { kind: "connect" },
      source: { kind: "account", issuer: accountOrigin, subject: accountSubject },
    });
    const request = vi.fn(async (_input: URL | RequestInfo, _init?: RequestInit) =>
      Response.json({ ok: true, data: {} }),
    );
    const { client } = open(testPort({ held: false, realCredentials: true }).factory, undefined, {
      accountOrigin,
      fetch: request,
    });
    try {
      await client.initialize();
      await client.catalog.upsert(asInput(connection));
      await client.sessions.save(personalSession());
      const cleared = vi.spyOn(client.sessions, "clear");
      await client.signOutAccount();
      expect(request).toHaveBeenCalledExactlyOnceWith(
        `${connection.preferredEndpointOrigin}/v1/rpc/auth.signOut`,
        expect.objectContaining({
          credentials: "omit",
          headers: expect.objectContaining({
            authorization: `PersonalRemote ${personalSession().token}`,
            origin: connection.preferredEndpointOrigin,
          }),
          method: "POST",
          redirect: "error",
        }),
      );
      expect(request).toHaveBeenCalledBefore(cleared);
      expect(await client.sessions.load(personalSession().deploymentId)).toBeNull();
      expect((await client.catalog.load()).deployments).toEqual([]);
    } finally {
      client.dispose();
    }
  });

  it.each(["missing", "different subject", "refused refresh"] as const)(
    "asks for Account sign-in with a %s Account credential and a valid stored Host session",
    async (account) => {
      const records = createSecureRecordStore({
        keyPrefix: "opensteer.auth",
        secureStore: new MemorySecureStore(),
      });
      await records.write(`personal.${serverId}`, JSON.stringify(personalSession()));
      if (account !== "missing") {
        await records.write(
          "account",
          JSON.stringify(
            account === "different subject"
              ? legacyAccountCredential(
                  ControlPlaneAccountIdSchema.parse("acct_0192f4a1-8888-4000-8000-000000000008"),
                )
              : legacyAccountCredential(accountSubject, "2026-08-01T01:00:00.000Z"),
          ),
        );
      }
      const port = testPort({ held: false, realCredentials: true });
      const { client } = open(port.factory, undefined, {
        accountOrigin,
        records,
        fetch: async () => Response.json({ error: "invalid_grant" }, { status: 400 }),
      });
      try {
        vi.spyOn(client.accountDirectory, "sync").mockResolvedValue({
          ownedDeploymentIds: [],
          mainComputers: [],
          syncedDeploymentIds: [],
          unavailable: [],
          destination: { kind: "where" },
        });
        await client.initialize();
        if (account === "refused refresh")
          expect(await client.oauth.accountAuthorizationHeader()).toBeNull();
        await client.catalog.upsert({
          ...connectComputer(1),
          source: { kind: "account", issuer: accountOrigin, subject: accountSubject },
        });
        await client.select(serverId);
        await vi.waitFor(() =>
          expect(client.getSnapshot().selection.session?.connection.getSnapshot().issue?.code).toBe(
            "sign-in",
          ),
        );
        expect(client.getSnapshot().selection).toMatchObject({
          hostClient: null,
          row: {
            status: "needs-sign-in",
            signIn: "account-grant",
            sessionFailure: "account-required",
          },
        });
        expect(await records.read(`personal.${serverId}`)).toContain(personalSession().token);
        expect(port.attached).toEqual([]);
      } finally {
        client.dispose();
      }
    },
  );

  it.each([false, true])(
    "finishes an interrupted Account renewal after restart with an expired reply (storage blocked: %s)",
    async (blocked) => {
      const secureStore = new MemorySecureStore();
      const initial = createSecureRecordStore({ keyPrefix: "opensteer.auth", secureStore });
      await initial.write(
        "account",
        JSON.stringify(legacyAccountCredential(accountSubject, "2020-01-01T00:00:00.000Z")),
      );
      const operations: (string | null)[] = [];
      const fetch: MobileClientOptions["fetch"] = async (_input, init) => {
        const form = new URLSearchParams(String(init?.body ?? ""));
        if (form.get("grant_type") !== "refresh_token") return Response.json({});
        operations.push(new Headers(init?.headers).get("x-opensteer-renewal"));
        if (operations.length === 1) throw new TypeError("Connection interrupted");
        const expired = operations.length === 2;
        if (!expired && form.get("refresh_token") !== "simulated-successor-1234")
          throw new Error("Expected the persisted successor");
        return Response.json({
          access_token: expired ? "expired-access-example" : "current-access-example",
          expires_in: expired ? 0 : 300,
          refresh_token: expired ? "simulated-successor-1234" : "simulated-successor-5678",
          token_type: "Bearer",
        });
      };
      const start = async (records: typeof initial) => {
        const { client } = open(testPort({ held: false }).factory, undefined, {
          accountOrigin,
          records,
          fetch,
        });
        vi.spyOn(client.accountDirectory, "sync").mockResolvedValue({
          ownedDeploymentIds: [],
          mainComputers: [],
          syncedDeploymentIds: [],
          unavailable: [],
          destination: { kind: "where" },
        });
        await client.initialize();
        return client;
      };
      const first = await start(initial);
      try {
        await expect(first.oauth.accountAuthorizationHeader()).rejects.toMatchObject({
          classification: "transient",
        });
      } finally {
        first.dispose();
      }
      // A cold start has no access to the record cache of the stopped app.
      const cold = new MemorySecureStore();
      for (const key of secureStore.keys) cold.put(key, secureStore.peek(key)!);
      const records = createSecureRecordStore({ keyPrefix: "opensteer.auth", secureStore: cold });
      const restarted = await start(records);
      try {
        if (blocked) {
          const write = records.write.bind(records);
          const interrupted = vi.spyOn(records, "write").mockImplementation(async (name, value) => {
            if (name === "account") throw new Error("Protected storage temporarily unavailable");
            return write(name, value);
          });
          try {
            await expect(restarted.oauth.accountAuthorizationHeader()).rejects.toMatchObject({
              failure: { reason: "login-storage-unavailable" },
            });
            expect(operations).toHaveLength(2);
          } finally {
            interrupted.mockRestore();
          }
        }
        const results = await Promise.all([
          restarted.oauth.accountAuthorizationHeader(),
          restarted.oauth.accountAuthorizationHeader(),
        ]);
        expect(results.every((value) => value === "Bearer current-access-example")).toBe(true);
        expect(operations).toHaveLength(3);
        expect(operations.every(Boolean)).toBe(true);
        expect(operations[0] === operations[1]).toBe(true);
        expect(operations[1] !== operations[2]).toBe(true);
      } finally {
        restarted.dispose();
      }
    },
  );

  it("opens an upgraded Account connection during a refresh and keeps its login IDs after relaunch", async () => {
    const secureStore = new MemorySecureStore();
    const records = createSecureRecordStore({ keyPrefix: "opensteer.auth", secureStore });
    const files = new MemoryPrivateFilesystem();
    await records.write(`personal.${serverId}`, JSON.stringify(personalSession()));
    await records.write(
      "account",
      JSON.stringify(legacyAccountCredential(accountSubject, "2026-08-01T01:00:00.000Z")),
    );
    const port = testPort({ held: false, realCredentials: true });
    const { client } = open(port.factory, files, {
      accountOrigin,
      records,
      fetch: async () =>
        Response.json({
          access_token: "rotated-account-access-0123456789",
          expires_in: 3600,
          refresh_token: "rotated-account-refresh-0123456789",
          token_type: "Bearer",
        }),
    });
    const writing = deferred<void>();
    const release = deferred<void>();
    const write = records.write.bind(records);
    const writes = vi.spyOn(records, "write").mockImplementation(async (name, value) => {
      if (name === "account" && value.includes("rotated-account-refresh")) {
        writing.resolve();
        await release.promise;
      }
      await write(name, value);
    });
    try {
      vi.spyOn(client.accountDirectory, "sync").mockResolvedValue({
        ownedDeploymentIds: [],
        mainComputers: [],
        syncedDeploymentIds: [],
        unavailable: [],
        destination: { kind: "where" },
      });
      await client.initialize();
      await client.catalog.upsert({
        ...connectComputer(1),
        source: { kind: "account", issuer: accountOrigin, subject: accountSubject },
      });
      const refresh = client.oauth.accountAuthorizationHeader();
      await writing.promise;
      await client.select(serverId);
      await vi.waitFor(() => expect(client.getSnapshot().selection.row?.status).toBe("connected"));
      release.resolve();
      expect(await refresh).toBe("Bearer rotated-account-access-0123456789");
      const live = client.getSnapshot().selection.hostClient?.connection.getSnapshot().scope;
      expect(live).toMatchObject({
        accountLoginId: expect.any(String),
        loginId: expect.any(String),
      });
      client.dispose();
      const reopened = open(port.factory, files, { accountOrigin, records }).client;
      try {
        vi.spyOn(reopened.accountDirectory, "sync").mockResolvedValue({
          ownedDeploymentIds: [],
          mainComputers: [],
          syncedDeploymentIds: [],
          unavailable: [],
          destination: { kind: "where" },
        });
        await reopened.initialize();
        await vi.waitFor(() =>
          expect(
            reopened.getSnapshot().selection.hostClient?.connection.getSnapshot().scope,
          ).toEqual(live),
        );
      } finally {
        reopened.dispose();
      }
    } finally {
      release.resolve();
      writes.mockRestore();
      client.dispose();
    }
  });

  it.each(["account", `personal.${serverId}`])(
    "keeps an unreadable %s manifest distinct from Account sign-in",
    async (brokenRecord) => {
      const secureStore = new MemorySecureStore();
      const records = createSecureRecordStore({ keyPrefix: "opensteer.auth", secureStore });
      await records.write("account", JSON.stringify(legacyAccountCredential()));
      await records.write(`personal.${serverId}`, JSON.stringify(personalSession()));
      const restarted = new MemorySecureStore();
      for (const key of secureStore.keys) restarted.put(key, secureStore.peek(key)!);
      restarted.put(`opensteer.auth.${brokenRecord}`, "{}");
      const port = testPort({ held: false, realCredentials: true });
      const { client } = open(port.factory, undefined, {
        accountOrigin,
        records: createSecureRecordStore({ keyPrefix: "opensteer.auth", secureStore: restarted }),
      });
      try {
        vi.spyOn(client.accountDirectory, "sync").mockResolvedValue({
          ownedDeploymentIds: [],
          mainComputers: [],
          syncedDeploymentIds: [],
          unavailable: [],
          destination: { kind: "where" },
        });
        await client.initialize();
        await client.catalog.upsert({
          ...connectComputer(1),
          source: { kind: "account", issuer: accountOrigin, subject: accountSubject },
        });
        await expect(client.openDeployment(serverId)).rejects.toMatchObject({
          cause: { message: "A stored credential record on this device is unreadable." },
        });
        expect(client.getSnapshot().selection).toMatchObject({
          hostClient: null,
          row: { signIn: null },
        });
        expect(client.getSnapshot().selection.session?.connection.getSnapshot()).toMatchObject({
          issue: { code: "login-storage-unavailable" },
          phase: "blocked",
        });
      } finally {
        client.dispose();
      }
    },
  );

  it("signs back in without a browser once a phone locked at launch is unlocked", async () => {
    const saved = new MemorySecureStore();
    await createSecureRecordStore({ keyPrefix: "opensteer.auth", secureStore: saved }).write(
      "account",
      JSON.stringify(legacyAccountCredential()),
    );
    // A new launch: the same Keychain, and nothing of it in memory yet.
    const secureStore = new MemorySecureStore();
    for (const key of saved.keys) secureStore.put(key, saved.peek(key)!);
    let locked = true;
    const read = secureStore.getItemAsync.bind(secureStore);
    vi.spyOn(secureStore, "getItemAsync").mockImplementation(async (...input) => {
      if (locked) throw new Error("User interaction is not allowed.");
      return read(...input);
    });
    const port = testPort({ held: false, realCredentials: true });
    const { client } = open(port.factory, undefined, {
      accountOrigin,
      records: createSecureRecordStore({ keyPrefix: "opensteer.auth", secureStore }),
    });
    try {
      await client.initialize();
      expect(client.getSnapshot().account.account.status).toBe("error");
      const browser = vi.spyOn(client.oauth, "beginAccountSignIn");
      // Whatever launch was still reading has met the lock.
      await client.oauth.state();
      locked = false;
      await client.signInAccount();
      expect(browser).not.toHaveBeenCalled();
      expect((await client.oauth.state()).account.status).toBe("signed-in");
    } finally {
      client.dispose();
    }
  });

  it("rechecks Account sign-in when a connection changes source on the same route", async () => {
    const port = testPort({ held: false, realCredentials: true });
    const { client } = open(port.factory, undefined, { accountOrigin });
    try {
      await client.initialize();
      await client.catalog.upsert(connectComputer(1));
      await client.sessions.save(personalSession());
      await client.select(serverId);
      await vi.waitFor(() => expect(client.getSnapshot().selection.row?.status).toBe("connected"));
      await client.catalog.upsert({
        ...connectComputer(1),
        source: { kind: "account", issuer: accountOrigin, subject: accountSubject },
      });
      await vi.waitFor(() =>
        expect(client.getSnapshot().selection).toMatchObject({
          hostClient: null,
          row: { signIn: "account-grant", sessionFailure: "account-required" },
        }),
      );
      expect(port.attached).toHaveLength(1);
      expect(port.disposed).toEqual([serverId]);
    } finally {
      client.dispose();
    }
  });
});

describe("MobileClient plugin sign-in returns", () => {
  it("requests app finish on a capable Host and deduplicates session and deep-link delivery", async () => {
    const returned = vi.fn(async (_command: { attemptId: unknown }) => ({
      type: "plugin.authorization.return" as const,
      attemptId: returnedAttemptId,
      connection: "con_1",
      account: "acc_1",
      status: "completed" as const,
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
      failureCode: null,
    }));
    const port = testPort({
      held: true,
      verification: { status: "compatible", capabilities: ["integration-app-finish-v1"] },
      configureClient: (host) => {
        const dispatch = host.dispatch.bind(host);
        host.dispatch = async (command) => {
          if (command.type === "plugin.authorization.return") return returned(command);
          return dispatch(command);
        };
      },
    });
    const { client } = open(port.factory, new MemoryPrivateFilesystem(), {
      openIntegrationAuthorization: async (url) => {
        const callback = buildNativeIntegrationAuthorizationCallback({
          deploymentId: DeploymentIdSchema.parse(serverId),
          attemptId: IntegrationOAuthAttemptIdSchema.parse(new URL(url).pathname.split("/").at(-2)),
          returnProof: "r".repeat(43),
        });
        const link = client.handleIntegrationAuthorizationCallback(callback);
        await link;
        return callback;
      },
    });
    await client.catalog.upsert(
      asInput(testDeploymentConnection({ kind: "personal", deploymentId: serverId })),
    );
    await client.initialize();
    await client.select(serverId);
    const signIn = await beginSignIn(client);
    expect(signIn.route).toMatchObject({ finish: "app" });
    await expect(signIn.done).resolves.toBeUndefined();
    expect(returned).toHaveBeenCalledOnce();
    client.dispose();
  });

  it.each(["recover", "408", "dispose", "expire", "refuse"] as const)(
    "retains a mobile redemption proof through transient failure until %s without another callback",
    async (mode) => {
      const returned = vi
        .fn(async (_command: unknown) => ({
          type: "plugin.authorization.return" as const,
          attemptId: returnedAttemptId,
          connection: "con_1",
          account: "acc_1",
          status: "completed" as const,
          failureCode: null,
          expiresAt: new Date(Date.now() + 600_000).toISOString(),
        }))
        .mockRejectedValueOnce(
          mode === "refuse"
            ? new HostClientRequestError({ code: "forbidden", message: "Wrong owner", status: 403 })
            : mode === "408"
              ? new HostClientRequestError({
                  code: "unavailable",
                  message: "Request timed out",
                  status: 408,
                })
              : new Error("offline"),
        );
      const port = testPort({
        held: true,
        verification: { status: "compatible", capabilities: ["integration-app-finish-v1"] },
        configureClient: (host) => {
          const dispatch = host.dispatch.bind(host);
          host.dispatch = async (command) =>
            command.type === "plugin.authorization.return" ? returned(command) : dispatch(command);
        },
      });
      const { client } = open(port.factory, new MemoryPrivateFilesystem(), {
        openIntegrationAuthorization: async (url) =>
          delivered(
            client,
            buildNativeIntegrationAuthorizationCallback({
              deploymentId: DeploymentIdSchema.parse(serverId),
              attemptId: IntegrationOAuthAttemptIdSchema.parse(
                new URL(url).pathname.split("/").at(-2),
              ),
              returnProof: "r".repeat(43),
            }),
          ),
      });
      await client.catalog.upsert(
        asInput(testDeploymentConnection({ kind: "personal", deploymentId: serverId })),
      );
      await client.initialize();
      await client.select(serverId);
      vi.useFakeTimers();
      try {
        const outcome = signedIn(client).catch((error: unknown) => error);
        await vi.advanceTimersByTimeAsync(0);
        expect(returned).toHaveBeenCalledOnce();
        if (mode === "dispose") client.dispose();
        if (mode === "expire") vi.setSystemTime(Date.now() + 600_001);
        await vi.advanceTimersByTimeAsync(1000);
        if (mode === "recover" || mode === "408") {
          await expect(outcome).resolves.toMatchObject({ status: "completed" });
          expect(returned).toHaveBeenCalledTimes(2);
          expect(returned.mock.calls[1]).toEqual(returned.mock.calls[0]);
        } else {
          await expect(outcome).resolves.toMatchObject(
            mode === "expire"
              ? { status: "expired" }
              : mode === "refuse"
                ? { message: "Wrong owner" }
                : { name: "Error" },
          );
          await vi.advanceTimersByTimeAsync(30_000);
          expect(returned).toHaveBeenCalledOnce();
        }
      } finally {
        client.dispose();
        vi.useRealTimers();
      }
    },
  );

  it.each([
    { failure: "discovery", mode: "recover" },
    { failure: "discovery", mode: "retry" },
    { failure: "discovery", mode: "signed-out" },
    { failure: "discovery", mode: "expire" },
    { failure: "discovery", mode: "refuse" },
    { failure: "session-exchange", mode: "recover" },
    { failure: "session-exchange", mode: "signed-out" },
    { failure: "session-exchange", mode: "refuse" },
  ] as const)(
    "retains a mobile return proof through $failure selection failure until $mode",
    async ({ failure, mode }) => {
      const records = createSecureRecordStore({
        keyPrefix: "test",
        secureStore: new MemorySecureStore(),
      });
      let unavailable = false;
      const failedSelection = vi.fn();
      const returned = vi.fn(async (_command: unknown) => ({
        type: "plugin.authorization.return" as const,
        attemptId: returnedAttemptId,
        connection: "con_1",
        account: "acc_1",
        status: "completed" as const,
        failureCode: null,
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
      }));
      const portOptions = {
        held: true,
        configureClient: (host: MockHostClient) => {
          const dispatch = host.dispatch.bind(host);
          host.dispatch = async (command) =>
            command.type === "plugin.authorization.return" ? returned(command) : dispatch(command);
        },
      };
      const port = testPort(portOptions);
      const factory: MobileHostPortFactory = (options) => {
        const host = port.factory(options);
        return {
          ...host,
          verifyEpoch: async (...args) => {
            if (unavailable && failure === "discovery") {
              failedSelection();
              return mode === "refuse" ? "identity-mismatch" : "unreachable";
            }
            return host.verifyEpoch(...args);
          },
        };
      };
      let callback = "";
      const { client } = open(factory, new MemoryPrivateFilesystem(), {
        records,
        openIntegrationAuthorization: async (url) => {
          callback = buildNativeIntegrationAuthorizationCallback({
            deploymentId: DeploymentIdSchema.parse(serverId),
            attemptId: IntegrationOAuthAttemptIdSchema.parse(
              new URL(url).pathname.split("/").at(-2),
            ),
            returnProof: "r".repeat(43),
          });
          await client.deselect();
          unavailable = true;
          if (failure === "session-exchange") portOptions.held = false;
          return delivered(client, callback);
        },
      });
      vi.spyOn(client.sessionExchange, "establish").mockImplementation(async () => {
        if (unavailable) {
          failedSelection();
          throw new HostSessionExchangeError(
            mode === "refuse" ? "blocked" : "unavailable",
            "Session exchange failed",
          );
        }
        portOptions.held = true;
        return sessionExchangeResponse();
      });
      await client.catalog.upsert(connectComputer(1));
      await client.initialize();
      await client.select(serverId);
      vi.useFakeTimers();
      try {
        let finished = false;
        const outcome = signedIn(client)
          .catch((error: unknown) => error)
          .then((result) => {
            finished = true;
            return result;
          });
        await vi.advanceTimersByTimeAsync(0);
        expect(failedSelection).toHaveBeenCalledOnce();
        // The in-memory Host starts with an authenticated shell even when discovery fails.
        if (failure === "discovery" && mode !== "refuse")
          expect(client.getSnapshot().selection.hostClient?.getSnapshot().session).toBe(
            "authenticated",
          );
        else expect(client.getSnapshot().selection.hostClient).toBeNull();
        expect(returned).not.toHaveBeenCalled();
        if (mode === "refuse") {
          await expect(outcome).resolves.toBeInstanceOf(Error);
          expect(await records.read("integration-authorization-attempts")).toBeNull();
          unavailable = false;
          await expect(client.handleIntegrationAuthorizationCallback(callback)).resolves.toBeNull();
          await vi.advanceTimersByTimeAsync(30_000);
          expect(returned).not.toHaveBeenCalled();
          return;
        }
        expect(finished, "Transient selection failure discarded the return proof").toBe(false);
        expect(await records.read("integration-authorization-attempts")).toContain("attemptId");
        unavailable = false;
        if (mode === "signed-out") await client.signOut(serverId);
        if (mode === "recover" || mode === "retry") {
          if (mode === "recover") await client.retrySelection();
          else await vi.advanceTimersByTimeAsync(1000);
          await vi.advanceTimersByTimeAsync(0);
          expect(finished, "Ready attachment never resumed the retained return proof").toBe(true);
          await expect(outcome).resolves.toMatchObject({ status: "completed" });
          expect(returned).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
              returnProof: "r".repeat(43),
              idempotencyKey: expect.stringMatching(/^plugin-auth-return:/u),
            }),
          );
          expect(failedSelection).toHaveBeenCalledOnce();
        } else {
          if (mode === "expire") vi.setSystemTime(Date.now() + 600_001);
          await vi.advanceTimersByTimeAsync(1000);
          if (mode === "expire")
            await expect(outcome).resolves.toMatchObject({ status: "expired" });
          else
            await expect(outcome).resolves.toBeInstanceOf(IntegrationAuthorizationCancelledError);
          expect(await records.read("integration-authorization-attempts")).toBeNull();
          await expect(client.handleIntegrationAuthorizationCallback(callback)).resolves.toBeNull();
        }
        await vi.advanceTimersByTimeAsync(30_000);
        expect(returned).toHaveBeenCalledTimes(mode === "recover" || mode === "retry" ? 1 : 0);
      } finally {
        client.dispose();
        vi.useRealTimers();
      }
    },
  );

  it.each([
    "complete",
    "bootstrap-failed",
    "attachment-ready",
    "owner-changed",
    "selection-changed",
    "signed-out",
    "deadline",
  ] as const)(
    "resumes a persisted return only after bounded authenticated cold-start loading: %s",
    async (mode) => {
      const records = createSecureRecordStore({
        keyPrefix: "test",
        secureStore: new MemorySecureStore(),
      });
      const files = new MemoryPrivateFilesystem();
      let callback = "";
      let cold = false;
      const loaded = deferred<void>();
      const loading = vi.fn();
      const changedUserId = createId("user");
      const port = testPort({
        held: true,
        verification: { status: "compatible", capabilities: ["integration-app-finish-v1"] },
        configureClient: (host) => {
          if (cold) {
            let ready = false;
            const snapshot = host.getSnapshot.bind(host);
            const load = host.load.bind(host);
            vi.spyOn(host, "getSnapshot").mockImplementation(() => ({
              ...snapshot(),
              ...(!ready
                ? { user: null }
                : mode === "owner-changed"
                  ? { user: { ...snapshot().user!, id: changedUserId } }
                  : {}),
            }));
            host.load = async () => {
              loading();
              if (mode === "bootstrap-failed" && loading.mock.calls.length === 1)
                throw new Error("bootstrap unavailable");
              await loaded.promise;
              ready = true;
              await load();
            };
          }
          const dispatch = host.dispatch.bind(host);
          host.dispatch = async (command) =>
            command.type === "plugin.authorization.return"
              ? {
                  type: "plugin.authorization.return",
                  attemptId: returnedAttemptId,
                  connection: "con_1",
                  account: "acc_1",
                  status: "completed",
                  expiresAt: new Date(Date.now() + 600_000).toISOString(),
                  failureCode: null,
                }
              : dispatch(command);
        },
      });
      const browserOpened = deferred<void>();
      const first = open(port.factory, files, {
        records,
        openIntegrationAuthorization: async (url) => {
          callback = buildNativeIntegrationAuthorizationCallback({
            deploymentId: DeploymentIdSchema.parse(serverId),
            attemptId: IntegrationOAuthAttemptIdSchema.parse(
              new URL(url).pathname.split("/").at(-2),
            ),
            returnProof: "r".repeat(43),
          });
          // The app is closed while the system sheet is still open.
          browserOpened.resolve();
          return new Promise<string>(() => {});
        },
      }).client;
      await first.catalog.upsert(
        asInput(testDeploymentConnection({ kind: "personal", deploymentId: serverId })),
      );
      await first.initialize();
      await first.select(serverId);
      void (await beginSignIn(first)).done;
      await browserOpened.promise;
      first.dispose();
      cold = true;
      const second = open(port.factory, files, { records }).client;
      await second.initialize();
      if (mode === "deadline" || mode === "bootstrap-failed" || mode === "attachment-ready")
        vi.useFakeTimers();
      let finished = false;
      const outcome = second
        .handleIntegrationAuthorizationCallback(callback)
        .catch((error: unknown) => error)
        .then((result) => {
          finished = true;
          return result;
        });
      await vi.waitFor(() => expect(loading, "Cold Host never began loading").toHaveBeenCalled(), {
        timeout: 1000,
      });
      expect(port.commands.filter((type) => type === "plugin.authorization.return")).toHaveLength(
        0,
      );
      try {
        if (mode === "selection-changed") {
          await second.catalog.upsert(
            asInput(testDeploymentConnection({ kind: "personal", deploymentId: otherId })),
          );
          await second.select(otherId);
        }
        if (mode === "signed-out") await second.signOut(serverId);
        if (mode === "deadline" || mode === "bootstrap-failed" || mode === "attachment-ready") {
          if (mode === "deadline" || mode === "attachment-ready")
            await vi.advanceTimersByTimeAsync(20_000);
          loaded.resolve();
          await vi.advanceTimersByTimeAsync(mode === "attachment-ready" ? 0 : 1000);
          if (mode === "attachment-ready")
            expect(finished, "Ready attachment did not resume the retained proof").toBe(true);
          await expect(outcome).resolves.toMatchObject({ status: "completed" });
          expect(loading).toHaveBeenCalledTimes(2);
          return;
        }
        loaded.resolve();
        if (mode === "complete") {
          await expect(outcome).resolves.toMatchObject({ status: "completed" });
          expect(
            port.commands.filter((type) => type === "plugin.authorization.return"),
          ).toHaveLength(1);
        } else {
          await expect(outcome).resolves.toMatchObject(
            mode === "owner-changed"
              ? { message: "That sign-in belongs to a different user." }
              : { name: "Error" },
          );
          expect(
            port.commands.filter((type) => type === "plugin.authorization.return"),
          ).toHaveLength(0);
        }
      } finally {
        loaded.resolve();
        second.dispose();
        vi.useRealTimers();
      }
    },
  );

  it("rejects a browser return for another attempt before reading its status", async () => {
    const port = testPort({ held: true });
    const { client } = open(port.factory, new MemoryPrivateFilesystem(), {
      openIntegrationAuthorization: async () =>
        buildNativeIntegrationAuthorizationCallback({
          attemptId: IntegrationOAuthAttemptIdSchema.parse(
            "ioa_00000000-0000-4000-8000-000000000099",
          ),
          deploymentId: DeploymentIdSchema.parse(serverId),
        }),
    });
    await client.catalog.upsert(
      asInput(testDeploymentConnection({ kind: "personal", deploymentId: serverId })),
    );
    await client.initialize();
    await client.select(serverId);

    await expect((await beginSignIn(client)).done).rejects.toThrow(/different sign-in/u);
    client.dispose();
  });

  it("drops an unsolicited cold callback before selection or RPC", async () => {
    const port = testPort({ held: true });
    const { client } = open(port.factory);
    await client.catalog.upsert(
      asInput(testDeploymentConnection({ kind: "personal", deploymentId: serverId })),
    );
    await client.initialize();
    await client.catalog.upsert(
      asInput(testDeploymentConnection({ kind: "personal", deploymentId: otherId })),
    );
    const previous = client.getSnapshot().selection.deploymentId;
    const commands = port.commands.length;
    const callback = buildNativeIntegrationAuthorizationCallback({
      attemptId: IntegrationOAuthAttemptIdSchema.parse("ioa_00000000-0000-4000-8000-000000000099"),
      deploymentId: DeploymentIdSchema.parse(otherId),
      returnProof: "r".repeat(43),
    });
    const select = vi.spyOn(client, "select");
    await expect(client.handleIntegrationAuthorizationCallback(callback)).resolves.toBeNull();
    expect(select).not.toHaveBeenCalled();
    expect(client.getSnapshot().selection.deploymentId).toBe(previous);
    expect(port.commands).toHaveLength(commands);
    client.dispose();
  });
  it.each(["cancel", "sign-out"] as const)("erases persisted authority on %s", async (action) => {
    const records = createSecureRecordStore({
      keyPrefix: "test",
      secureStore: new MemorySecureStore(),
    });
    let callback = "";
    const port = testPort({ held: true });
    const { client } = open(port.factory, new MemoryPrivateFilesystem(), {
      records,
      openIntegrationAuthorization: async (url) => {
        callback = buildNativeIntegrationAuthorizationCallback({
          deploymentId: DeploymentIdSchema.parse(serverId),
          attemptId: IntegrationOAuthAttemptIdSchema.parse(new URL(url).pathname.split("/").at(-2)),
          returnProof: "r".repeat(43),
        });
        if (action === "cancel") throw new IntegrationAuthorizationCancelledError();
        throw new Error("offline");
      },
    });
    await client.catalog.upsert(
      asInput(testDeploymentConnection({ kind: "personal", deploymentId: serverId })),
    );
    await client.initialize();
    await client.select(serverId);
    await expect((await beginSignIn(client)).done).rejects.toThrow();
    if (action === "sign-out") await client.signOut(serverId);
    const commands = port.commands.length;
    await expect(client.handleIntegrationAuthorizationCallback(callback)).resolves.toBeNull();
    expect(port.commands).toHaveLength(commands);
    expect(await records.read("integration-authorization-attempts")).toBeNull();
    client.dispose();
  });
});

/** The attempt a mocked Host return names; the phone checks only its own attempt's key. */
const returnedAttemptId = IntegrationOAuthAttemptIdSchema.parse(
  "ioa_00000000-0000-4000-8000-000000000001",
);

/**
 * A plugin sign-in as its screen starts one on a phone: the attempt the Host
 * began, routed and launched in the system sheet. `done` settles when launching
 * does.
 */
async function beginSignIn(client: MobileClient) {
  const handle = client.pluginSignInSurface().open();
  const route = await handle.route();
  const done = handle.launch({
    attemptId: IntegrationOAuthAttemptIdSchema.parse(`ioa_${crypto.randomUUID()}`),
    connection: "con_1",
    launchTicket: "t".repeat(43),
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
  });
  return { route, done };
}

let deliveryStarted = deferred<unknown>();
/** The browser's return also arriving as a deep link; the sign-in's own delivery joins it. */
function delivered(client: MobileClient, callback: string): string {
  deliveryStarted.resolve(client.handleIntegrationAuthorizationCallback(callback));
  return callback;
}

/** Launches a sign-in and answers with how the delivery of its return ended. */
async function signedIn(client: MobileClient): Promise<unknown> {
  deliveryStarted = deferred<unknown>();
  const signIn = await beginSignIn(client);
  return Promise.race([deliveryStarted.promise, signIn.done.then(() => deliveryStarted.promise)]);
}

describe("MobileClient startup selection", () => {
  it("drops a selected row an older catalog recorded as a member's, with its login on this phone", async () => {
    const files = new MemoryPrivateFilesystem();
    const records = createSecureRecordStore({
      keyPrefix: "opensteer.auth",
      secureStore: new MemorySecureStore(),
    });
    await records.write(`personal.${serverId}`, JSON.stringify(personalSession()));
    const shared = testDeploymentConnection({
      deploymentId: serverId,
      kind: "personal",
      name: "Studio",
      route: { generation: 1, kind: "connect" },
    });
    files.put(
      "/private/deployments.json",
      JSON.stringify({
        deployments: [
          {
            ...shared,
            source: { kind: "account", issuer: accountOrigin, subject: accountSubject },
            accountAccess: "member",
          },
        ],
        revision: 1,
        schemaVersion: 5,
        selectedDeploymentId: serverId,
        updatedAt: "2026-08-11T10:00:00.000Z",
      }),
    );
    files.put(
      "/private/selection.json",
      JSON.stringify({ schemaVersion: 1, selectedDeploymentId: serverId }),
    );
    const { client } = open(testPort({ held: false }).factory, files, { accountOrigin, records });
    try {
      await client.initialize();

      expect(client.getSnapshot().selection).toMatchObject({ deploymentId: null, status: "ready" });
      expect(client.getSnapshot().rows).toEqual([]);
      expect(await records.read(`personal.${serverId}`)).toBeNull();
    } finally {
      client.dispose();
    }
  });

  it("lets go of a login and all it saved when this phone was removed while the app was closed", async () => {
    const files = new MemoryPrivateFilesystem();
    const records = createSecureRecordStore({
      keyPrefix: "opensteer.auth",
      secureStore: new MemorySecureStore(),
    });
    let removed: string | null = null;
    const iphoneApps: IphoneAppsOwner = {
      enrolledDeploymentId: () => null,
      removedDeploymentId: () => removed,
      stop: () => null,
      tellHost: async () => "unconfirmed",
      sessionBound: () => false,
      onRemoved: () => () => {},
    };
    for (removed of [null, serverId]) {
      await records.write(`personal.${serverId}`, JSON.stringify(personalSession()));
      const port = testPort({ held: true });
      const { client } = open(port.factory, files, { iphoneApps, records });
      try {
        await client.catalog.upsertAndSelect(connectComputer(1));
        await client.initialize();
        // The Home itself stays listed: Set up again signs this phone back in.
        expect(client.getSnapshot().rows).toHaveLength(1);
        const login = await records.read(`personal.${serverId}`);
        if (removed) expect(login).toBeNull();
        else expect(login).toContain(personalSession().token);
        expect(port.streamCleared.length > 0).toBe(removed !== null);
        if (removed) {
          expect(port.attached).toEqual([]);
          expect(files.text("/private/signed-out.json")).toContain(serverId);
        }
      } finally {
        client.dispose();
      }
    }
  });

  it("distinguishes local hydration from a settled empty selection", async () => {
    const { client } = open(testPort({ held: false }).factory);

    expect(client.getSnapshot().selection).toMatchObject({
      deploymentId: null,
      status: "loading",
    });

    await client.initialize();

    expect(client.getSnapshot().selection).toMatchObject({
      deploymentId: null,
      status: "ready",
    });
    client.dispose();
  });

  it("selects the only locally known deployment once on a new phone", async () => {
    const files = new MemoryPrivateFilesystem();
    const { client } = open(testPort({ held: false }).factory, files);
    await client.catalog.upsert(
      asInput(testDeploymentConnection({ kind: "personal", deploymentId: serverId })),
    );

    await client.initialize();

    expect(client.getSnapshot().selection).toMatchObject({
      deploymentId: serverId,
      status: "ready",
    });
    expect(files.text("/private/selection.json")).toContain(serverId);
    client.dispose();
  });

  it("auto-selects a single entry even when selection.json recorded null, while leaving multiple entries for the chooser", async () => {
    const files = new MemoryPrivateFilesystem();
    files.put(
      "/private/selection.json",
      JSON.stringify({ schemaVersion: 1, selectedDeploymentId: null }),
    );
    const { client } = open(testPort({ held: false }).factory, files);
    await client.catalog.upsert(
      asInput(testDeploymentConnection({ kind: "personal", deploymentId: serverId })),
    );

    await client.initialize();

    expect(client.getSnapshot().selection).toMatchObject({
      deploymentId: serverId,
      status: "ready",
    });
    client.dispose();

    const multiFiles = new MemoryPrivateFilesystem();
    multiFiles.put(
      "/private/selection.json",
      JSON.stringify({ schemaVersion: 1, selectedDeploymentId: null }),
    );
    const multi = open(testPort({ held: false }).factory, multiFiles);
    await multi.client.catalog.upsert(
      asInput(testDeploymentConnection({ kind: "personal", deploymentId: serverId })),
    );
    await multi.client.catalog.upsert(
      asInput(testDeploymentConnection({ kind: "personal", deploymentId: otherId })),
    );

    await multi.client.initialize();

    expect(multi.client.getSnapshot().selection).toMatchObject({
      deploymentId: null,
      status: "ready",
    });
    multi.client.dispose();
  });

  it("opens a single legacy non-account entry directly when there is no account Opensteer", async () => {
    const files = new MemoryPrivateFilesystem();
    const { client } = open(testPort({ held: false }).factory, files);
    await client.catalog.upsert(
      asInput(
        testDeploymentConnection({
          kind: "personal",
          deploymentId: serverId,
          name: "Legacy Mac",
        }),
      ),
    );

    await client.initialize();

    expect(client.getSnapshot().account.account.status).toBe("signed-out");
    expect(client.getSnapshot().selection).toMatchObject({
      deploymentId: serverId,
      status: "ready",
    });
    client.dispose();
  });

  it("opens nothing saved while this phone is signed out of its Opensteer account", async () => {
    const files = new MemoryPrivateFilesystem();
    files.put(
      "/private/selection.json",
      JSON.stringify({ schemaVersion: 1, selectedDeploymentId: serverId }),
    );
    const { client } = open(testPort({ held: false }).factory, files, {
      accountOrigin,
      fetch: accountFetch(),
    });
    await client.catalog.upsertAndSelect(
      asInput(testDeploymentConnection({ kind: "personal", deploymentId: serverId })),
    );

    await client.initialize();

    expect(client.getSnapshot().account.account.status).toBe("signed-out");
    expect(client.getSnapshot().selection).toMatchObject({ deploymentId: null, status: "ready" });
    client.dispose();
  });

  it("removes a saved entry the signed-in account does not own once it signs in", async () => {
    const { client, opened } = open(
      testPort({ held: false }).factory,
      new MemoryPrivateFilesystem(),
      {
        accountOrigin,
        fetch: accountFetch(),
      },
    );
    await client.catalog.upsertAndSelect(
      asInput(testDeploymentConnection({ kind: "personal", deploymentId: serverId })),
    );
    vi.spyOn(client.accountDirectory, "sync").mockResolvedValue({
      ownedDeploymentIds: [],
      mainComputers: [],
      syncedDeploymentIds: [],
      unavailable: [],
      destination: { kind: "where" },
    });
    await client.initialize();

    await signInTestAccount(client, opened);
    await vi.waitFor(() => expect(client.getSnapshot().directory.status).toBe("ready"));
    await settle();

    expect(client.getSnapshot().catalog.deployments).toEqual([]);
    expect(client.getSnapshot().selection.deploymentId).toBeNull();
    client.dispose();
  });

  it("publishes a remembered selection without waiting for an offline Host", async () => {
    const files = new MemoryPrivateFilesystem();
    const first = open(testPort({ held: true }).factory, files);
    await first.client.catalog.upsertAndSelect(
      asInput(testDeploymentConnection({ kind: "personal", deploymentId: serverId })),
    );
    await first.client.initialize();
    await first.client.select(serverId);
    first.client.dispose();

    const verification = deferred<HostEpochAgreement>();
    const started = deferred<void>();
    const base = testPort({ held: true });
    const relaunched = open(
      (options) => ({
        ...base.factory(options),
        verifyEpoch: async () => {
          started.resolve();
          return verification.promise;
        },
      }),
      files,
    );

    await relaunched.client.initialize();
    expect(relaunched.client.getSnapshot().selection).toMatchObject({
      deploymentId: serverId,
      status: "ready",
    });
    await started.promise;
    verification.resolve("unreachable");
    await settle();
    expect(relaunched.client.getSnapshot().selection.deploymentId).toBe(serverId);
    relaunched.client.dispose();
  });

  it("does not hold local startup on an Account directory refresh", async () => {
    const { client } = open(testPort({ held: false }).factory);
    const directory = deferred<"refreshed">();
    vi.spyOn(client.directoryRefresh, "request").mockReturnValue(directory.promise);

    await client.initialize();

    expect(client.getSnapshot().selection.status).toBe("ready");
    directory.resolve("refreshed");
    client.dispose();
  });

  it.each([false, true])(
    "auto-selects and connects the only Connect deployment when the Account directory arrives without an advertised sleeping Home (%s)",
    async (enabled) => {
      vi.stubEnv("EXPO_PUBLIC_OPENSTEER_HOME_WAKE", enabled ? "1" : "0");
      try {
        const { client, opened } = open(
          testPort({ held: false, realCredentials: true }).factory,
          new MemoryPrivateFilesystem(),
          {
            accountOrigin,
            fetch: accountFetch(),
          },
        );
        const wake = vi
          .spyOn(client.cloudComputers, "wakeHome")
          .mockImplementation(() => new Promise(() => {}));
        const establish = vi
          .spyOn(client.sessionExchange, "establish")
          .mockResolvedValue(sessionExchangeResponse());
        vi.spyOn(client.accountDirectory, "sync").mockImplementation(async () => {
          await client.catalog.upsert({
            ...connectComputer(1),
            source: { kind: "account", issuer: accountOrigin, subject: accountSubject },
          });
          return {
            ownedDeploymentIds: [],
            mainComputers: [],
            syncedDeploymentIds: [DeploymentIdSchema.parse(serverId)],
            unavailable: [],
            destination: { kind: "where" },
          };
        });
        await client.initialize();

        await signInTestAccount(client, opened);
        await settle();

        expect(client.getSnapshot().selection).toMatchObject({
          deploymentId: serverId,
          status: "ready",
        });
        expect(client.getSnapshot().selection.row?.status).toBe("connected");
        expect(establish).toHaveBeenCalledTimes(1);
        expect(wake).not.toHaveBeenCalled();
        client.dispose();
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );
});

describe("MobileClient Account directory state", () => {
  it("clears a removed Account selection without switching to another deployment", async () => {
    const port = testPort({ held: false });
    const { client } = open(port.factory);
    await client.catalog.upsertAndSelect(
      asInput(
        testDeploymentConnection({
          kind: "personal",
          deploymentId: serverId,
          source: { issuer: accountOrigin, kind: "account", subject: accountSubject },
        }),
      ),
    );
    await client.catalog.upsert(
      asInput(
        testDeploymentConnection({
          kind: "personal",
          deploymentId: otherId,
          name: "manual server",
        }),
      ),
    );
    await client.initialize();
    await client.select(serverId);

    // Push unregistration still needs the Account credential; keys leave first.
    await client.signOutAccount({
      withdraw: async () => {
        // The Account's Deployments lose their saved private stream state with it.
        expect(port.streamCleared).toContain(serverId);
        expect(port.streamCleared).not.toContain(otherId);
        expect(client.getSnapshot().selection.hostClient).toBeNull();
      },
    });
    await settle();

    expect(client.getSnapshot().catalog.deployments).toHaveLength(1);
    expect(client.getSnapshot().selection).toMatchObject({
      connection: null,
      deploymentId: null,
      hostClient: null,
      status: "ready",
    });
    expect(new Set(port.streamCleared)).toEqual(new Set([serverId]));
    expect(port.streamCleared).not.toContain(otherId);
    client.dispose();
  });

  it("does not report Account sign-in complete while authorization is still pending", async () => {
    const port = testPort({ held: false });
    const { client } = open(port.factory, new MemoryPrivateFilesystem(), {
      accountOrigin,
      fetch: accountFetch(),
    });
    await client.initialize();

    await expect(client.signInAccount()).rejects.toThrow(/authorization in your browser/u);
    await settle();
    expect(client.getSnapshot().account.account.status).toBe("authorizing");
    client.dispose();
  });

  it("distinguishes a verified empty directory from one that has not loaded", async () => {
    const port = testPort({ held: false });
    const { client, opened } = open(port.factory, new MemoryPrivateFilesystem(), {
      accountOrigin,
      fetch: accountFetch(),
    });
    const pending = deferred<{
      readonly ownedDeploymentIds: readonly never[];
      readonly mainComputers: readonly never[];
      readonly syncedDeploymentIds: readonly never[];
      readonly unavailable: readonly never[];
      readonly destination: { readonly kind: "where" };
    }>();
    vi.spyOn(client.accountDirectory, "sync").mockImplementation(() => pending.promise);
    await client.initialize();

    expect(client.getSnapshot().directory).toEqual({
      detail: null,
      status: "idle",
      unavailable: [],
    });
    await signInTestAccount(client, opened);
    await settle();
    expect(client.getSnapshot().directory).toEqual({
      detail: null,
      status: "loading",
      unavailable: [],
    });

    pending.resolve({
      ownedDeploymentIds: [],
      mainComputers: [],
      syncedDeploymentIds: [],
      unavailable: [],
      destination: { kind: "where" },
    });
    await settle();
    expect(client.getSnapshot().directory).toEqual({
      detail: null,
      status: "ready",
      unavailable: [],
      destination: { kind: "where" },
    });
    client.dispose();
  });

  it("publishes refresh failures and clears them after a successful retry", async () => {
    const port = testPort({ held: false });
    const { client, opened } = open(port.factory, new MemoryPrivateFilesystem(), {
      accountOrigin,
      fetch: accountFetch(),
    });
    const sync = vi
      .spyOn(client.accountDirectory, "sync")
      .mockRejectedValueOnce(new Error("The Account directory did not answer."))
      .mockResolvedValue({
        ownedDeploymentIds: [],
        mainComputers: [],
        syncedDeploymentIds: [],
        unavailable: [],
        destination: { kind: "where" },
      });
    await client.initialize();
    await signInTestAccount(client, opened);
    await settle();

    expect(client.getSnapshot().directory).toEqual({
      detail: "Couldn't load your computers.",
      status: "error",
      unavailable: [],
    });
    await client.refreshDirectory();
    expect(sync).toHaveBeenCalledTimes(2);
    expect(client.getSnapshot().directory).toEqual({
      detail: null,
      status: "ready",
      unavailable: [],
      destination: { kind: "where" },
    });
    client.dispose();
  });

  it("retains directory entries that failed verification in the ready result", async () => {
    const port = testPort({ held: false });
    const { client, opened } = open(port.factory, new MemoryPrivateFilesystem(), {
      accountOrigin,
      fetch: accountFetch(),
    });
    const unavailable = [
      {
        deploymentId: DeploymentIdSchema.parse(serverId),
        computer: "Mac mini",
        name: "Unavailable Host",
        reason: "host-unavailable" as const,
        kind: "computer" as const,
      },
    ];
    vi.spyOn(client.accountDirectory, "sync").mockResolvedValue({
      ownedDeploymentIds: [],
      mainComputers: [],
      syncedDeploymentIds: [],
      unavailable,
      destination: { kind: "where" },
    });
    await client.initialize();
    await signInTestAccount(client, opened);
    await settle();

    expect(client.getSnapshot().directory).toEqual({
      detail: null,
      status: "ready",
      unavailable,
      destination: { kind: "where" },
    });
    client.dispose();
  });

  it("does not publish a prior Account's late directory result after sign-out", async () => {
    const port = testPort({ held: false });
    const { client, opened } = open(port.factory, new MemoryPrivateFilesystem(), {
      accountOrigin,
      fetch: accountFetch(),
    });
    const pending = deferred<{
      readonly ownedDeploymentIds: readonly never[];
      readonly mainComputers: readonly never[];
      readonly syncedDeploymentIds: readonly never[];
      readonly unavailable: readonly {
        readonly deploymentId: ReturnType<typeof DeploymentIdSchema.parse>;
        readonly computer: string;
        readonly name: string;
        readonly reason: "host-unavailable";
        readonly kind: "computer";
      }[];
      readonly destination: { readonly kind: "where" };
    }>();
    vi.spyOn(client.accountDirectory, "sync").mockImplementation(() => pending.promise);
    await client.initialize();
    await signInTestAccount(client, opened);
    await settle();
    expect(client.getSnapshot().directory.status).toBe("loading");

    await client.signOutAccount();
    expect(client.getSnapshot().directory).toEqual({
      detail: null,
      status: "idle",
      unavailable: [],
    });
    pending.resolve({
      ownedDeploymentIds: [],
      mainComputers: [],
      syncedDeploymentIds: [],
      unavailable: [
        {
          deploymentId: DeploymentIdSchema.parse(serverId),
          computer: "Prior Account Host",
          name: "Its first computer",
          reason: "host-unavailable",
          kind: "computer",
        },
      ],
      destination: { kind: "where" },
    });
    await settle();

    expect(client.getSnapshot().account.account.status).toBe("signed-out");
    expect(client.getSnapshot().directory).toEqual({
      detail: null,
      status: "idle",
      unavailable: [],
    });
    client.dispose();
  });
});

describe("MobileClient attachment reconciliation", () => {
  it("re-reads capability evidence for a retained route and fences retired readers", async () => {
    const options: { held: boolean; verification: HostEpochAgreement } = {
      held: true,
      verification: { status: "compatible", capabilities: ["browser-target-control-v1"] },
    };
    const port = testPort(options);
    const { client } = open(port.factory);
    await client.catalog.upsertAndSelect(connectComputer(1));
    await client.initialize();
    await client.select(serverId);
    const read = port.capabilityReaders.at(-1);
    expect(typeof read).toBe("function");
    if (typeof read !== "function") throw new Error("Attachment requires a capability reader");
    expect(await read()).toEqual(["browser-target-control-v1"]);
    options.verification = {
      status: "compatible",
      capabilities: ["browser-target-control-v1", "browser-control-retarget-v1"],
    };
    expect(await read({ revalidate: true })).toEqual(options.verification.capabilities);
    expect(port.attached).toHaveLength(1);
    options.verification = "identity-mismatch";
    await expect(read({ revalidate: true })).rejects.toThrow();
    options.verification = { status: "compatible", capabilities: [] };
    client.dispose();
    await expect(read()).rejects.toThrow();
  });

  it("reuses deferred discovery for bootstrap and polling, but not a new attachment", async () => {
    const port = testPort({ held: true });
    const probe = deferred<HostEpochAgreement>();
    const started = deferred<void>();
    const verify = vi.fn(async () => {
      started.resolve();
      return probe.promise;
    });
    const { client } = open((options) => ({ ...port.factory(options), verifyEpoch: verify }));
    try {
      await client.catalog.upsertAndSelect(connectComputer(1));
      await client.initialize();
      const selecting = client.select(serverId);
      await started.promise;
      expect(port.attached).toHaveLength(1);
      expect(port.credentialRequests).toEqual([]);
      probe.resolve({ status: "compatible", capabilities: ["thread-titles-v1"] });
      await selecting;
      const read = port.capabilityReaders.at(-1);
      if (typeof read !== "function") throw new Error("Expected capability reader");
      // The initial bootstrap and periodic bootstraps ask the same attachment.
      expect(await read()).toEqual(["thread-titles-v1"]);
      expect(await read()).toEqual(["thread-titles-v1"]);
      expect(verify).toHaveBeenCalledTimes(1);
      await client.retrySelection();
      expect(verify).toHaveBeenCalledTimes(2);
      await expect(read()).rejects.toMatchObject({ code: "deployment-changed" });
    } finally {
      client.dispose();
    }
  });

  it("rejects a discovery refresh completed after its attachment generation changed", async () => {
    const port = testPort({ held: true });
    const probe = deferred<HostEpochAgreement>();
    const { client } = open((options) => ({
      ...port.factory(options),
      verifyEpoch: vi
        .fn()
        .mockResolvedValueOnce({ status: "compatible", capabilities: [] })
        .mockImplementationOnce(() => probe.promise)
        .mockResolvedValue({ status: "compatible", capabilities: [] }),
    }));
    try {
      await client.catalog.upsertAndSelect(connectComputer(1));
      await client.initialize();
      await client.select(serverId);
      const read = port.capabilityReaders.at(-1);
      if (typeof read !== "function") throw new Error("Expected capability reader");
      const reading = read({ revalidate: true });
      const rejected = expect(reading).rejects.toThrow();
      await client.catalog.upsertAndSelect(connectComputer(2));
      await client.reconcile();
      probe.resolve("identity-mismatch");
      await rejected;
      expect(client.getSnapshot().selection.row?.verification).toBeNull();
    } finally {
      client.dispose();
    }
  });

  it("does not replace a settled attachment when its row is selected again", async () => {
    const port = testPort({ held: true });
    const { client } = open(port.factory);
    await client.catalog.upsertAndSelect(connectComputer(1));
    await client.initialize();
    await client.select(serverId);
    const attached = port.attached.length;

    await client.select(serverId);

    expect(port.attached).toHaveLength(attached);
    expect(port.disposed).toEqual([]);
    client.dispose();
  });

  it("does not replace a connected attachment when its deployment is opened again", async () => {
    const port = testPort({ held: true });
    const { client } = open(port.factory);
    await client.catalog.upsertAndSelect(connectComputer(1));
    await client.initialize();
    await client.select(serverId);
    await settle();
    const attached = port.attached.length;

    await client.openDeployment(serverId);

    expect(port.attached).toHaveLength(attached);
    expect(port.disposed).toEqual([]);
    client.dispose();
  });

  it("publishes and attaches a newer selection without waiting for the prior Host probe", async () => {
    const port = testPort({ held: true });
    const firstProbe = deferred<HostEpochAgreement>();
    const firstProbeStarted = deferred<void>();
    const { client } = open((options) => ({
      ...port.factory(options),
      verifyEpoch: async (resolved) => {
        if (resolved.deploymentId !== serverId) return { status: "compatible", capabilities: [] };
        firstProbeStarted.resolve();
        return firstProbe.promise;
      },
    }));
    await client.catalog.upsertAndSelect(
      asInput(testDeploymentConnection({ kind: "personal", deploymentId: serverId })),
    );
    await client.catalog.upsert(
      asInput(
        testDeploymentConnection({ kind: "personal", deploymentId: otherId, name: "available" }),
      ),
    );
    await client.initialize();

    let firstSettled = false;
    const first = client.select(serverId);
    void first.then(
      () => {
        firstSettled = true;
      },
      () => {
        firstSettled = true;
      },
    );
    await firstProbeStarted.promise;

    await client.select(otherId);

    expect(firstSettled).toBe(true);
    expect(client.getSnapshot().selection.deploymentId).toBe(otherId);
    expect(port.attached.map(({ deploymentId }) => deploymentId)).toEqual([serverId, otherId]);
    expect(port.disposed).toEqual([serverId]);

    firstProbe.resolve("unreachable");
    await first;
    expect(client.getSnapshot().selection.deploymentId).toBe(otherId);
    expect(port.attached.map(({ deploymentId }) => deploymentId)).toEqual([serverId, otherId]);
    expect(port.disposed).toEqual([serverId]);
    client.dispose();
  });

  it("retries an offline selected deployment only when explicitly asked", async () => {
    const options: { held: boolean; verification: HostEpochAgreement } = {
      held: true,
      verification: "unreachable",
    };
    const port = testPort(options);
    const { client } = open(port.factory);
    await client.catalog.upsertAndSelect(connectComputer(1));
    await client.initialize();
    await client.select(serverId);
    expect(client.getSnapshot().selection.row?.status).toBe("offline");
    const verified = port.verified.length;

    await client.select(serverId);
    expect(port.verified).toHaveLength(verified);

    options.verification = { status: "compatible", capabilities: [] };
    await client.retrySelection();
    expect(port.attached).toHaveLength(2);
    expect(port.disposed).toEqual([serverId]);
    client.dispose();
  });

  it("adopts a deployment deliberately selected by an add flow", async () => {
    const port = testPort({ held: true });
    const { client } = open(port.factory);
    await client.catalog.upsertAndSelect(connectComputer(1));
    await client.initialize();
    await client.select(serverId);

    await client.catalog.upsertAndSelect(
      asInput(
        testDeploymentConnection({ kind: "personal", deploymentId: otherId, name: "new server" }),
      ),
    );
    await client.reconcile();
    await settle();

    expect(client.getSnapshot().selection.deploymentId).toBe(otherId);
    expect(port.attached.at(-1)?.deploymentId).toBe(otherId);
    client.dispose();
  });

  it("rejects a stale deep-link selection without dropping the current one", async () => {
    const port = testPort({ held: true });
    const { client } = open(port.factory);
    await client.catalog.upsertAndSelect(connectComputer(1));
    await client.initialize();
    await client.select(serverId);
    const attachment = client.getSnapshot().selection.hostClient;

    await expect(client.select(otherId)).rejects.toThrow(/no longer in this app's list/u);

    expect(client.getSnapshot().selection.deploymentId).toBe(serverId);
    expect(client.getSnapshot().selection.hostClient).toBe(attachment);
    client.dispose();
  });

  it("keeps the current attachment when the new selection cannot be saved", async () => {
    const port = testPort({ held: true });
    const storage = failingSelectionWrites(new MemoryPrivateFilesystem());
    const { client } = open(port.factory, storage.filesystem);
    await client.catalog.upsertAndSelect(connectComputer(1));
    await client.catalog.upsert(
      asInput(
        testDeploymentConnection({ kind: "personal", deploymentId: otherId, name: "elsewhere" }),
      ),
    );
    await client.initialize();
    await client.select(serverId);
    const attachment = client.getSnapshot().selection.hostClient;
    storage.failNext();

    await expect(client.select(otherId)).rejects.toThrow(/storage did not answer/u);

    expect(client.getSnapshot().selection.deploymentId).toBe(serverId);
    expect(client.getSnapshot().selection.hostClient).toBe(attachment);
    expect((await client.catalog.load()).selectedDeploymentId).toBe(serverId);
    client.dispose();
  });

  it("replaces the client when the route it captured rotates", async () => {
    const port = testPort({ held: true });
    const { client } = open(port.factory);
    await client.catalog.upsertAndSelect(connectComputer(1));
    await client.initialize();
    await client.select(serverId);

    expect(port.attached).toHaveLength(1);
    expect(port.disposed).toEqual([]);

    // The same computer on a newly signed route: same Host, different
    // generation, so every socket the old client holds is on a path that no
    // longer exists.
    await client.catalog.upsertAndSelect(connectComputer(2));
    await settle();

    expect(port.disposed).toEqual([serverId]);
    expect(port.attached).toHaveLength(2);
    expect(client.getSnapshot().selection.hostClient).not.toBeNull();
    client.dispose();
  });

  it("keeps the client it has when the catalog changes around it", async () => {
    const port = testPort({ held: true });
    const { client } = open(port.factory);
    await client.catalog.upsertAndSelect(connectComputer(1));
    await client.initialize();
    await client.select(serverId);

    // A row arriving from the Account directory, which never moves the
    // selection: the attachment has no reason to notice it.
    await client.catalog.upsert(
      asInput(
        testDeploymentConnection({ kind: "personal", deploymentId: otherId, name: "elsewhere" }),
      ),
    );
    await settle();

    expect(port.disposed).toEqual([]);
    expect(port.attached).toHaveLength(1);
    client.dispose();
  });

  it("returns to the deployment list when the selected row is removed", async () => {
    const port = testPort({ held: false, realCredentials: true });
    const files = new MemoryPrivateFilesystem();
    const { client } = open(port.factory, files);
    await client.catalog.upsertAndSelect(
      asInput(testDeploymentConnection({ kind: "personal", deploymentId: serverId })),
    );
    await client.catalog.upsert(
      asInput(
        testDeploymentConnection({ kind: "personal", deploymentId: otherId, name: "remaining" }),
      ),
    );
    await client.initialize();
    await client.select(serverId);

    await client.remove(serverId);
    await settle();

    expect(client.getSnapshot().catalog.deployments).toHaveLength(1);
    expect(client.getSnapshot().selection).toMatchObject({
      connection: null,
      deploymentId: null,
      hostClient: null,
      status: "ready",
    });
    expect(files.text("/private/selection.json")).not.toContain(otherId);
    client.dispose();
  });

  it("clears the selection when the attached Deployment leaves the list", async () => {
    const port = testPort({ held: true });
    const { client } = open(port.factory);
    await client.catalog.upsertAndSelect(connectComputer(1));
    await client.initialize();
    await client.select(serverId);

    await client.catalog.remove(serverId);
    await settle();

    expect(port.disposed).toEqual([serverId]);
    expect(client.getSnapshot().selection.deploymentId).toBeNull();
    expect(client.getSnapshot().selection.hostClient).toBeNull();
    client.dispose();
  });

  it("forgets a remembered selection that no longer resolves instead of failing to start", async () => {
    const port = testPort({ held: true });
    const first = open(port.factory);
    await first.client.catalog.upsertAndSelect(connectComputer(1));
    await first.client.initialize();
    await first.client.select(serverId);
    first.client.dispose();

    // The Account dropped it while this phone was closed.
    const relaunched = open(testPort({ held: true }).factory, first.privateFiles);
    await relaunched.client.catalog.remove(serverId);
    await expect(relaunched.client.initialize()).resolves.toBeUndefined();

    expect(relaunched.client.getSnapshot().selection.deploymentId).toBeNull();
    relaunched.client.dispose();
  });
});

const denialPath = (id: string) => `/private/${id}.deny`;

describe("MobileClient private state", () => {
  it.each([
    "sign out",
    "remove",
    "removed by Host",
    "clear credential",
    "Host OAuth sign-out",
    "replace credential",
    "access refused",
    "catalog removal",
    "source change",
  ] as const)("hides the selected client before clearing the stream on %s", async (trigger) => {
    const port = testPort({ held: true });
    const files = new MemoryPrivateFilesystem();
    const atClear: { id: string; host: HostClient | null; marker: string | null }[] = [];
    const { client } = open(
      (options) => ({
        ...port.factory(options),
        clearPersonalStreamCache: async (id) => {
          atClear.push({
            id,
            marker: files.text(denialPath(id)),
            host: client.getSnapshot().selection.hostClient,
          });
        },
      }),
      files,
    );
    try {
      const home = testDeploymentConnection({ home: true, deploymentId: serverId });
      await client.catalog.upsertAndSelect(
        trigger === "Host OAuth sign-out" ? asInput(home) : connectComputer(1),
      );
      await client.initialize();
      await client.select(serverId);
      expect(client.getSnapshot().selection.hostClient).not.toBeNull();
      const events: (HostClient | null)[] = [];
      client.subscribe(() => events.push(client.getSnapshot().selection.hostClient));
      const change = () => {
        switch (trigger) {
          case "sign out":
            return client.signOut(serverId);
          case "remove":
            return client.remove(serverId);
          case "removed by Host":
            return client.markRemoved(serverId);
          case "Host OAuth sign-out":
            return client.oauth.signOutHost(home);
          case "clear credential":
            return client.sessions.clear(DeploymentIdSchema.parse(serverId));
          case "replace credential":
            return client.sessions.save(personalSession());
          case "access refused":
            return port.refusals.at(-1)!();
          case "catalog removal":
            return client.catalog.remove(serverId);
          case "source change":
            return client.catalog.upsert({
              ...connectComputer(1),
              source: { kind: "account", issuer: accountOrigin, subject: accountSubject },
            });
        }
      };
      const changed = change();
      if (trigger !== "catalog removal" && trigger !== "source change") {
        expect(client.getSnapshot().selection.hostClient).toBeNull();
        expect(events[0]).toBeNull();
        expect(atClear[0]).toEqual({ id: serverId, host: null, marker: "" });
      }
      await changed;
      await settle();
      expect(events).toContain(null);
      expect(atClear[0]).toEqual({ id: serverId, host: null, marker: "" });
      expect(atClear.every(({ host, marker }) => host === null && marker === "")).toBe(true);
    } finally {
      client.dispose();
    }
  });

  it.each(["pairing", "connect"] as const)(
    "clears the previous login and replaces the live owner when %s replaces a Personal login",
    async (door) => {
      const port = testPort({
        held: false,
        realCredentials: true,
        configureClient: (host) => {
          const read = host.getSnapshot.bind(host),
            userId = createId("user");
          vi.spyOn(host, "getSnapshot").mockImplementation(() => {
            const snapshot = read();
            return { ...snapshot, user: snapshot.user ? { ...snapshot.user, id: userId } : null };
          });
        },
      });
      const { client } = open(port.factory);
      const connection = testDeploymentConnection({
        deploymentId: serverId,
        kind: "personal",
        route: { kind: door === "pairing" ? "private" : "connect" },
      });
      if (connection.reachability !== "routed" || !connection.personalAccessRoute)
        throw new Error("Expected a verified Personal access route");
      await client.initialize();
      const establish = vi.fn(async () => sessionExchangeResponse());
      vi.spyOn(client.sessionExchange, "establish").mockImplementation(establish);
      const replace = async () => {
        if (door === "connect") {
          await client.signIn(serverId);
          return;
        }
        const exchanged = await establish();
        if (exchanged.credentialDelivery !== "header")
          throw new Error("Expected header credential delivery");
        await client.catalog.upsertAndSelect(asInput(connection));
        await client.sessions.save({
          absoluteExpiresAt: exchanged.credential.absoluteExpiresAt,
          deploymentId: DeploymentIdSchema.parse(serverId),
          expiresAt: exchanged.credential.expiresAt,
          token: exchanged.credential.token,
          viewLoginId: clientLoginId(crypto.randomUUID()),
        });
        await client.reconcile();
      };
      if (door === "connect") {
        await client.catalog.upsert(asInput(connection));
        await settle();
      }
      await replace();
      await vi.waitFor(() => expect(client.getSnapshot().selection.hostClient).not.toBeNull());
      const first = client.getSnapshot().selection.hostClient!;
      const login = (await client.sessions.load(DeploymentIdSchema.parse(serverId)))!.viewLoginId;
      port.streamCleared.length = 0;
      await replace();
      await vi.waitFor(() => expect(client.getSnapshot().selection.hostClient).not.toBeNull());
      const next = client.getSnapshot().selection.hostClient!;
      expect(next).not.toBe(first);
      expect(port.disposed).toContain(serverId);
      expect(port.streamCleared).toContain(serverId);
      expect(
        (await client.sessions.load(DeploymentIdSchema.parse(serverId)))!.viewLoginId,
      ).not.toBe(login);
      expect(next.getSnapshot().user?.id).not.toBe(first.getSnapshot().user?.id);
      client.dispose();
    },
  );
  it("hides and clears Account A's tasks before Account B's consent", async () => {
    let subject = accountSubject;
    const account = accountFetch(() => subject);
    const port = testPort({ held: false, realCredentials: true });
    const files = new MemoryPrivateFilesystem();
    const { client, opened } = open(port.factory, files, {
      accountOrigin,
      fetch: (input, init) =>
        String(input).startsWith(accountOrigin) ? account(input, init) : testFetch(input),
    });
    vi.spyOn(client.accountDirectory, "sync").mockResolvedValue({
      ownedDeploymentIds: [],
      mainComputers: [],
      syncedDeploymentIds: [],
      unavailable: [],
      destination: { kind: "where" },
    });
    await client.initialize();
    await signInTestAccount(client, opened);
    const accountConnection = () =>
      testDeploymentConnection({
        kind: "personal",
        deploymentId: serverId,
        source: { kind: "account", issuer: accountOrigin, subject },
      });
    await client.catalog.upsert(asInput(accountConnection()));
    await client.select(serverId);
    await client.sessions.save(personalSession());
    await client.retrySelection();
    await vi.waitFor(() => expect(client.getSnapshot().selection.hostClient).not.toBeNull());
    const hostLogin = (await client.sessions.load(DeploymentIdSchema.parse(serverId)))?.viewLoginId;
    const accountLogin = client.oauth.accountViewLoginId();
    port.streamCleared.length = 0;
    const signing = client.oauth.beginAccountSignIn();
    expect(client.getSnapshot().selection.hostClient).toBeNull();
    expect(port.streamCleared).toContain(serverId);
    expect(files.text(denialPath(serverId))).toBe("");
    await signing;
    expect((await client.sessions.load(DeploymentIdSchema.parse(serverId)))?.viewLoginId).toBe(
      hostLogin,
    );
    subject = ControlPlaneAccountIdSchema.parse("acct_0192f4a1-8888-4000-8000-000000000008");
    const callback = new URL(opensteerMobileAccountOAuthCallback);
    callback.searchParams.set("code", "account-code");
    callback.searchParams.set("iss", accountOrigin);
    callback.searchParams.set("state", new URL(opened.at(-1)!).searchParams.get("state")!);
    await client.oauth.handleCallback(callback.toString());
    await settle();
    expect(client.oauth.accountIdentity()?.subject).toBe(subject);
    await client.catalog.upsert(asInput(accountConnection()));
    await client.select(serverId);
    await client.sessions.save(personalSession());
    await client.retrySelection();
    await vi.waitFor(() => expect(client.getSnapshot().selection.hostClient).not.toBeNull());
    expect(client.oauth.accountViewLoginId()).not.toBe(accountLogin);
    expect((await client.sessions.load(DeploymentIdSchema.parse(serverId)))?.viewLoginId).not.toBe(
      hostLogin,
    );
    port.streamCleared.length = 0;
    const signingOut = client.signOutAccount();
    expect(client.getSnapshot().selection.hostClient).toBeNull();
    expect(port.streamCleared).toContain(serverId);
    expect(files.text(denialPath(serverId))).toBe("");
    await signingOut;
    client.dispose();
  });

  it("hides an account computer before clearing a replaced authority", async () => {
    const port = testPort({ held: true });
    const cleared = vi.fn();
    const files = new MemoryPrivateFilesystem();
    const { client, opened } = open(
      (options) => ({
        ...port.factory(options),
        clearPersonalStreamCache: async (id) => {
          cleared(id, client.getSnapshot().selection.hostClient, files.text(denialPath(id)));
        },
      }),
      files,
      { accountOrigin, fetch: accountFetch() },
    );
    try {
      await client.initialize();
      await signInTestAccount(client, opened);
      await settle();
      const row = testDeploymentConnection({
        home: true,
        deploymentId: serverId,
        source: { kind: "account", issuer: accountOrigin, subject: accountSubject },
      });
      await client.catalog.upsert(asInput(row));
      await client.select(serverId);
      expect(client.getSnapshot().selection.hostClient).not.toBeNull();
      cleared.mockClear();
      await client.catalog.upsert({
        ...asInput(row),
        authority: signTestDiscoveryEnvelope(row.authority.document, testHostAuthorityKeys()),
      });
      await vi.waitFor(() => expect(cleared).toHaveBeenCalledWith(serverId, null, ""));
    } finally {
      client.dispose();
    }
  });

  it("coalesces an explicit select(sameId) during initial locally-activated startup into one attach", async () => {
    const records = createSecureRecordStore({
      keyPrefix: "test",
      secureStore: new MemorySecureStore(),
    });
    const files = new MemoryPrivateFilesystem();
    const firstPort = testPort({ held: true, realCredentials: true });
    const { client: first } = open(firstPort.factory, files, { records });
    await first.catalog.upsertAndSelect(
      asInput(testDeploymentConnection({ kind: "personal", deploymentId: serverId })),
    );
    await first.initialize();
    await first.sessions.save(personalSession());
    await first.retrySelection();
    await settle();
    first.dispose();

    const port = testPort({ held: true, realCredentials: true });
    const { client } = open(port.factory, files, { records });
    await client.initialize();
    await client.select(serverId);
    await settle();
    await client.waitForInitialShell();
    expect(port.attached).toHaveLength(1);
    client.dispose();
  });

  it("awaits an in-flight initial attachment when select(sameId) arrives during verifyEpoch", async () => {
    const records = createSecureRecordStore({
      keyPrefix: "test",
      secureStore: new MemorySecureStore(),
    });
    const files = new MemoryPrivateFilesystem();
    const firstPort = testPort({ held: true, realCredentials: true });
    const { client: first } = open(firstPort.factory, files, { records });
    await first.catalog.upsertAndSelect(
      asInput(testDeploymentConnection({ kind: "personal", deploymentId: serverId })),
    );
    await first.initialize();
    await first.sessions.save(personalSession());
    await first.retrySelection();
    await settle();
    first.dispose();

    const verifyStarted = deferred<void>();
    const verifyGate = deferred<void>();
    const base = testPort({ held: true, realCredentials: true });
    const gatedPort: MobileHostPortFactory = (input) => {
      const port = base.factory(input);
      return {
        ...port,
        verifyEpoch: async (...args) => {
          verifyStarted.resolve();
          await verifyGate.promise;
          return port.verifyEpoch(...args);
        },
      };
    };
    const { client } = open(gatedPort, files, { records });
    await client.initialize();
    await verifyStarted.promise;

    let selectedSettled = false;
    const selecting = client.select(serverId).then(() => {
      selectedSettled = true;
    });
    await settle();
    expect(selectedSettled).toBe(false);
    expect(base.attached).toHaveLength(1);

    verifyGate.resolve();
    await selecting;
    expect(selectedSettled).toBe(true);
    expect(base.attached).toHaveLength(1);
    expect(client.getSnapshot().selection.hostClient).not.toBeNull();
    client.dispose();
  });

  it("hides the client and clears tasks when a retried handshake reports HTTP 403", async () => {
    const base = testPort({ held: true });
    let status = 503;
    const diagnose = vi.fn(async () => new Response(null, { status }));
    const { client } = open((input) => ({
      ...base.factory(input),
      attach: ({ connectionController, origin }) =>
        new HttpHostClient({
          baseUrl: origin ?? "https://offline.invalid",
          ...(connectionController ? { connectionController } : {}),
          fetch: diagnose,
          webSocketFactory: () => {
            const socket = new MockPersonalSocket(() => undefined);
            queueMicrotask(() => socket.emit("error", {}));
            return socket;
          },
        }),
    }));
    try {
      await client.catalog.upsertAndSelect(connectComputer(1));
      await client.initialize();
      await vi.waitFor(() =>
        expect(client.getSnapshot().selection.session?.connection.getSnapshot().phase).toBe(
          "recovering",
        ),
      );
      expect(client.getSnapshot().selection.hostClient).not.toBeNull();
      const connection = client.getSnapshot().selection.session!.connection;
      expect(connection.getSnapshot().phase).toBe("recovering");
      const clientOnRefusal = vi.fn();
      const unsubscribe = connection.subscribe(() => {
        if (connection.getSnapshot().issue?.code === "access-lost")
          clientOnRefusal(client.getSnapshot().selection.hostClient);
      });
      status = 403;
      diagnose.mockClear();
      connection.retry();
      await vi.waitFor(() =>
        expect(connection.getSnapshot()).toMatchObject({
          phase: "blocked",
          issue: { code: "access-lost" },
        }),
      );
      unsubscribe();
      expect(clientOnRefusal.mock.calls).toEqual([[null]]);
      expect(diagnose).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ pathname: "/v1/rpc/personal.shell.get" }),
        expect.anything(),
      );
      expect(base.streamCleared).toContain(serverId);
    } finally {
      client.dispose();
    }
  });

  it("says that the Home waits for its company when the app starts at its closed gate", async () => {
    const records = createSecureRecordStore({
      keyPrefix: "gate",
      secureStore: new MemorySecureStore(),
    });
    // Signed in before, with a token that has run out by the next start.
    const fetch: MobileClientOptions["fetch"] = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname === "/v1/auth/native/oauth2/token") {
        const { access_token, refresh_token } = await (await testFetch(input)).json();
        return Response.json({ access_token, refresh_token, expires_in: 1, token_type: "Bearer" });
      }
      if (url.pathname === "/.well-known/opensteer") {
        if (!url.searchParams.has("proof")) url.searchParams.set("proof", "p".repeat(43));
        return testHomeProofAnswer(url.href, home)!;
      }
      asked.push(
        `${url.pathname} ${new Headers(init?.headers).get("authorization")?.slice(0, 18)}`,
      );
      if (url.pathname === "/v1/rpc/company.get")
        return Response.json({
          ok: true,
          data: { company: mockCompanyState("locked"), joining: null, finishOn: "Studio Mac" },
        });
      return Response.json(
        {
          ok: false,
          error: {
            code: "conflict",
            message: "This computer belongs to Acme.",
            reason: companyGateReason,
            retryable: false,
          },
        },
        { status: 409 },
      );
    };
    const asked: string[] = [];
    const home = testDeploymentConnection({ home: true, deploymentId: otherId });
    const files = new MemoryPrivateFilesystem();
    const before = open(testPort({ held: true }).factory, files, { fetch, records });
    await before.client.catalog.upsertAndSelect(asInput(home));
    await before.client.initialize();
    const signingIn = before.client.signIn(otherId);
    await vi.waitFor(() => expect(before.opened).toHaveLength(1));
    const state = new URL(before.opened[0]!).searchParams.get("state");
    await before.client.oauth.handleCallback(
      `${opensteerMobileHostOAuthCallback}?code=home-code&iss=https%3A%2F%2Fhome.example.com&state=${state}`,
    );
    await signingIn;
    before.client.dispose();

    const { client } = open(
      createNetworkHostPort({
        fetch,
        lifecycle: {
          getSnapshot: () => ({ network: "online", visibility: "foreground" }),
          onBackground: () => () => undefined,
          onForeground: () => () => undefined,
          onNetworkChange: () => () => undefined,
        },
        now: () => new Date(),
        openWebSocket: () => {
          const socket = new MockPersonalSocket(() => undefined);
          queueMicrotask(() => socket.emit("error", {}));
          return socket;
        },
        origin: { app: "ios", device: "phone" },
      }),
      files,
      { fetch, records },
    );
    try {
      await client.initialize();
      await vi.waitFor(() =>
        expect(client.getSnapshot().selection.hostClient?.connection.getSnapshot()).toMatchObject({
          issue: { code: "company" },
        }),
      );
      const answer = await readCompany(client.getSnapshot().selection.hostClient!);
      expect(answer.company?.name).toBe("Acme");
      expect(asked.at(-1)).toBe("/v1/rpc/company.get Bearer host-access");
    } finally {
      client.dispose();
    }
  });

  it("uses memory-only credentials in mock mode", async () => {
    const secure = new MemorySecureStore();
    const { client } = open(createMockHostPort(), undefined, {
      records: createSecureRecordStore({ keyPrefix: "mock-auth", secureStore: secure }),
    });
    const connection = mockDeploymentConnections()[0]!;
    expect(connection.authority.document).not.toHaveProperty("deploymentPolicy");
    await client.catalog.upsertAndSelect(connection);
    await client.initialize();
    await client.select(connection.authority.document.deploymentId);
    expect(client.getSnapshot().selection.hostClient).not.toBeNull();
    expect(secure.keys).toEqual([]);
    await client.signOutAccount();
    expect(client.getSnapshot().selection.hostClient).not.toBeNull();
    client.dispose();
  });
});

describe("MobileClient sign-in", () => {
  it("attaches a Personal session when optional local identity storage fails", async () => {
    const base = testPort({ held: false, realCredentials: true });
    const { client } = open(base.factory);
    await client.initialize();
    await client.catalog.upsert(connectComputer(1));
    await client.sessions.save(personalSession());
    const metadataRead = vi
      .spyOn(client.sessions, "load")
      .mockRejectedValue(new Error("Keychain locked"));
    await expect(client.select(serverId)).resolves.toBeUndefined();
    await settle();
    expect(metadataRead).toHaveBeenCalled();
    expect(base.attached).toHaveLength(1);
    expect(client.getSnapshot().selection.row?.status).toBe("connected");
    expect(base.scopes.at(-1)?.()).toBeNull();
    client.dispose();
  });

  it("signs in to a Home at its own address with its native OAuth, and signs out of it", async () => {
    const port = testPort({ held: true });
    const { client, opened } = open(port.factory);
    const home = testDeploymentConnection({ home: true, deploymentId: otherId });
    await client.catalog.upsert(asInput(home));
    await client.initialize();

    const signingIn = client.signIn(otherId);
    await vi.waitFor(() => expect(opened).toHaveLength(1), { timeout: 1000 });
    const authorize = new URL(opened[0]!);
    expect(authorize.origin).toBe("https://home.example.com");
    expect(authorize.pathname).toBe("/v1/auth/native/oauth2/authorize");
    expect(authorize.searchParams.has("opensteer_team_api_version")).toBe(false);
    await client.oauth.handleCallback(
      `${opensteerMobileHostOAuthCallback}?code=home-code&iss=https%3A%2F%2Fhome.example.com&state=${authorize.searchParams.get("state")}`,
    );
    await signingIn;
    expect(client.oauth.hostCredentialState(home).status).toBe("signed-in");
    expect(await client.oauth.authorizationHeader(home)).toMatch(/^Bearer host-access-/u);

    await client.signOut(otherId);
    expect(client.oauth.hostCredentialState(home).status).toBe("signed-out");
    expect(await client.oauth.authorizationHeader(home)).toBeNull();
    client.dispose();
  });

  it("sends nothing to a different Opensteer now answering at a saved Home's address", async () => {
    let replaced = true;
    const requested: string[] = [];
    const port = testPort({ held: true });
    const privateFiles = new MemoryPrivateFilesystem();
    const records = createSecureRecordStore({
      keyPrefix: "test",
      secureStore: new MemorySecureStore(),
    });
    const { client, opened } = open(port.factory, privateFiles, {
      records,
      replacedHome: () => replaced,
      fetch: async (input) => {
        requested.push(String(input));
        return testFetch(input);
      },
    });
    const home = testDeploymentConnection({ home: true, deploymentId: otherId });
    await client.catalog.upsert(asInput(home));
    await client.initialize();

    // No sign-in opens for an address that cannot prove it is the saved Home.
    await expect(client.signIn(otherId)).rejects.toThrow(
      "This address now answers as a different Opensteer.",
    );
    expect(opened).toEqual([]);

    // The real Home signs this person in.
    replaced = false;
    const signingIn = client.signIn(otherId);
    await vi.waitFor(() => expect(opened).toHaveLength(1), { timeout: 1000 });
    const authorize = new URL(opened[0]!);
    await client.oauth.handleCallback(
      `${opensteerMobileHostOAuthCallback}?code=home-code&iss=https%3A%2F%2Fhome.example.com&state=${authorize.searchParams.get("state")}`,
    );
    await signingIn;
    expect(client.oauth.hostCredentialState(home).status).toBe("signed-in");
    client.dispose();

    // A later app session finds a different server there: neither its bearer
    // nor its refresh token leaves the phone.
    replaced = true;
    requested.length = 0;
    const later = open(port.factory, privateFiles, {
      records,
      replacedHome: () => replaced,
      fetch: async (input) => {
        requested.push(String(input));
        return testFetch(input);
      },
    });
    await later.client.initialize();
    await expect(later.client.oauth.authorizationHeader(home)).rejects.toThrow(
      "This address now answers as a different Opensteer.",
    );
    expect(requested.filter((url) => !url.includes("well-known"))).toEqual([]);
    later.client.dispose();
  });

  it("establishes a missing Connect session while selecting and lands connected", async () => {
    const port = testPort({ held: false, realCredentials: true });
    const { client } = open(port.factory);
    await client.initialize();
    await client.catalog.upsert(connectComputer(1));
    const establish = vi
      .spyOn(client.sessionExchange, "establish")
      .mockResolvedValue(sessionExchangeResponse());

    await client.select(serverId);
    await settle();

    expect(establish).toHaveBeenCalledTimes(1);
    expect(port.attached).toEqual([
      { deploymentId: serverId, origin: "https://route.example.com" },
    ]);
    expect(client.getSnapshot().selection.row?.status).toBe("connected");
    client.dispose();
  });

  it("discards a Connect exchange that finishes after another deployment is selected", async () => {
    const port = testPort({ held: false, realCredentials: true });
    const { client } = open(port.factory);
    await client.initialize();
    await client.catalog.upsert(connectComputer(1));
    await client.catalog.upsert(
      asInput(
        testDeploymentConnection({ kind: "personal", deploymentId: otherId, name: "elsewhere" }),
      ),
    );
    const exchange = deferred<ReturnType<typeof sessionExchangeResponse>>();
    const started = deferred<void>();
    vi.spyOn(client.sessionExchange, "establish").mockImplementation(async () => {
      started.resolve();
      return exchange.promise;
    });

    const first = client.select(serverId);
    await started.promise;
    await client.select(otherId);
    exchange.resolve(sessionExchangeResponse());
    await first;

    expect(client.getSnapshot().selection.deploymentId).toBe(otherId);
    expect(await client.sessions.load(DeploymentIdSchema.parse(serverId))).toBeNull();
    expect(port.attached).toEqual([]);
    client.dispose();
  });

  it.each([true, false])(
    "checks a changed Connect identity against the Account before signing in (move confirmed: %s)",
    async (confirmed) => {
      const original = testDeploymentConnection({
        deploymentId: serverId,
        route: { kind: "connect" },
        source: { kind: "account", issuer: accountOrigin, subject: accountSubject },
      });
      const moved = testDeploymentConnection({
        deploymentId: serverId,
        route: { kind: "connect" },
        source: original.source,
        authorityKeys: testHostAuthorityKeys(),
      });
      const port = testPort({ held: false, realCredentials: true });
      const { client, opened } = open(
        (options) => ({
          ...port.factory(options),
          verifyEpoch: async (_resolved, connection) =>
            connection.authority.publicKey.spki === moved.authority.publicKey.spki
              ? { status: "compatible", capabilities: [] }
              : "identity-mismatch",
        }),
        undefined,
        {
          accountOrigin,
          fetch: accountFetch(),
          iphoneApps: {
            enrolledDeploymentId: () => serverId,
            stop: () => null,
            tellHost: async () => "unconfirmed",
            sessionBound: () => false,
            onRemoved: () => () => {},
          },
        },
      );
      const establish = vi
        .spyOn(client.sessionExchange, "establish")
        .mockResolvedValue(sessionExchangeResponse());
      const directory = vi.spyOn(client.accountDirectory, "sync").mockResolvedValue({
        ownedDeploymentIds: [],
        mainComputers: [],
        syncedDeploymentIds: [],
        unavailable: [],
        destination: { kind: "where" },
      });
      try {
        await client.initialize();
        await signInTestAccount(client, opened);
        await settle();
        await client.catalog.upsert(asInput(original));
        directory.mockImplementation(async () => {
          await client.catalog.upsert(asInput(confirmed ? moved : original));
          return {
            ownedDeploymentIds: [DeploymentIdSchema.parse(serverId)],
            mainComputers: [],
            syncedDeploymentIds: [DeploymentIdSchema.parse(serverId)],
            unavailable: [],
            destination: { kind: "where" },
          };
        });
        await client.signIn(serverId);
        await vi.waitFor(() =>
          expect(client.getSnapshot().selection.row?.status).toBe(
            confirmed ? "connected" : "unverified",
          ),
        );
        expect(establish).toHaveBeenCalledTimes(confirmed ? 1 : 0);
      } finally {
        client.dispose();
      }
    },
  );

  it("does not open Host OAuth when opening discovers an identity mismatch", async () => {
    const port = testPort({ held: false, verification: "identity-mismatch" });
    const { client, opened } = open(port.factory);
    await client.initialize();
    await client.catalog.upsert(
      asInput(testDeploymentConnection({ kind: "personal", deploymentId: serverId })),
    );
    await settle();

    await client.openDeployment(serverId);

    expect(opened).toEqual([]);
    expect(client.getSnapshot().selection.row).toMatchObject({
      status: "unverified",
      verification: "identity-mismatch",
    });
    await expect(client.signIn(serverId)).rejects.toThrow(/different Opensteer/u);
    expect(opened).toEqual([]);
    client.dispose();
  });

  it("does not open Host OAuth when another selection wins during verification", async () => {
    const port = testPort({ held: false });
    const verification = deferred<HostEpochAgreement>();
    const started = deferred<void>();
    const { client, opened } = open((options) => ({
      ...port.factory(options),
      verifyEpoch: async (resolved) => {
        if (resolved.deploymentId !== serverId) return { status: "compatible", capabilities: [] };
        started.resolve();
        return verification.promise;
      },
    }));
    await client.initialize();
    await client.catalog.upsert(
      asInput(testDeploymentConnection({ kind: "personal", deploymentId: serverId })),
    );
    await client.catalog.upsert(
      asInput(
        testDeploymentConnection({ kind: "personal", deploymentId: otherId, name: "newer choice" }),
      ),
    );

    const opening = client.openDeployment(serverId);
    await started.promise;
    await client.select(otherId);
    verification.resolve({ status: "compatible", capabilities: [] });
    await opening;

    expect(client.getSnapshot().selection.deploymentId).toBe(otherId);
    expect(opened).toEqual([]);
    client.dispose();
  });

  it.each<{
    readonly door: "account-grant" | null;
    readonly outcome: HostSessionExchangeFailure;
    readonly status: "needs-sign-in" | "offline";
  }>([
    { door: "account-grant", outcome: "account-required", status: "needs-sign-in" },
    { door: "account-grant", outcome: "blocked", status: "needs-sign-in" },
    { door: null, outcome: "unavailable", status: "offline" },
  ])(
    "publishes $outcome after one automatic Connect exchange attempt",
    async ({ door, outcome, status }) => {
      const port = testPort({ held: false, realCredentials: true });
      const { client } = open(port.factory);
      await client.initialize();
      await client.catalog.upsert(connectComputer(1));
      const establish = vi
        .spyOn(client.sessionExchange, "establish")
        .mockRejectedValue(new HostSessionExchangeError(outcome, `Exchange ${outcome}.`));

      await client.select(serverId);
      await settle();

      expect(establish).toHaveBeenCalledTimes(1);
      expect(client.getSnapshot().selection.row).toMatchObject({ signIn: door, status });
      expect(port.attached).toEqual([]);
      client.dispose();
    },
  );

  it("lets an explicit retry make one new Connect exchange attempt", async () => {
    const port = testPort({ held: false, realCredentials: true });
    const { client } = open(port.factory);
    await client.initialize();
    await client.catalog.upsert(connectComputer(1));
    const establish = vi
      .spyOn(client.sessionExchange, "establish")
      .mockRejectedValueOnce(
        new HostSessionExchangeError("unavailable", "The route did not answer."),
      )
      .mockResolvedValue(sessionExchangeResponse());

    await client.select(serverId);
    expect(establish).toHaveBeenCalledTimes(1);
    expect(client.getSnapshot().selection.row?.status).toBe("offline");

    await client.retrySelection();
    await settle();

    expect(establish).toHaveBeenCalledTimes(2);
    expect(client.getSnapshot().selection.row?.status).toBe("connected");
    client.dispose();
  });

  it("leaves a Connect computer offline when no Account service can issue its grant", async () => {
    // No Account service in this build, so there is nobody to sign the grant
    // the route needs. The row has to say so rather than attach without one.
    const port = testPort({ held: false });
    const { client } = open(port.factory);
    await client.catalog.upsertAndSelect(connectComputer(1));
    await client.initialize();
    await client.select(serverId);

    expect(port.attached).toEqual([]);
    expect(client.getSnapshot().selection.row?.status).toBe("offline");
    expect(client.getSnapshot().selection.row?.signIn).toBeNull();
    await expect(client.signIn(serverId)).rejects.toThrow();
    client.dispose();
  });

  it("says Needs sign-in when the attached Host refuses the credential this phone still holds", async () => {
    // A session revoked from a browser leaves this device's record untouched,
    // so the store still answers "held". Only the Host knows, and it said no.
    const port = testPort({ held: true });
    const { client } = open(port.factory);
    await client.catalog.upsertAndSelect(
      asInput(testDeploymentConnection({ kind: "personal", deploymentId: serverId })),
    );
    await client.initialize();
    await client.select(serverId);
    await settle();
    expect(client.getSnapshot().selection.row?.status).toBe("connected");

    port.refusals.at(-1)?.();
    await settle();

    expect(client.getSnapshot().selection.row?.status).toBe("needs-sign-in");
    expect(client.getSnapshot().selection.row?.signIn).toBe("account-sign-in");
    client.dispose();
  });

  it("replaces a refused personal attachment only after a new pairing session is stored", async () => {
    const port = testPort({ held: false, realCredentials: true });
    const { client } = open(port.factory);
    await client.catalog.upsert(
      asInput(testDeploymentConnection({ kind: "personal", deploymentId: serverId })),
    );
    await client.initialize();
    await client.sessions.save(personalSession());
    await client.select(serverId);
    await settle();
    port.refusals.at(-1)!();
    await settle();
    expect(port.attached).toHaveLength(1);
    await client.sessions.save(personalSession());
    await vi.waitFor(() => expect(port.attached).toHaveLength(2));
    expect(port.disposed).toEqual([serverId]);
    // The new attachment reports connected after it is made, not with it.
    await vi.waitFor(
      () =>
        expect(
          client.getSnapshot().selection.row?.status,
          "the new attachment never connected",
        ).toBe("connected"),
      { timeout: 2_000 },
    );
    client.dispose();
  });
});

describe("MobileClient attachment identity", () => {
  it("never pairs one deployment's credential with another deployment's address", async () => {
    const port = testPort({ held: true });
    const files = new MemoryPrivateFilesystem();
    const reads = overtakenCatalogReads(files);
    const { client } = open(port.factory, reads.filesystem);
    // Two Deployments on two different addresses: the Personal computer is
    // reached on its signed route, the server on its canonical origin.
    await client.catalog.upsertAndSelect(connectComputer(1));
    await client.catalog.upsert(
      asInput(
        testDeploymentConnection({ kind: "personal", deploymentId: otherId, name: "elsewhere" }),
      ),
    );
    await client.initialize();

    // The catalog's selection moves to the server while the Personal computer
    // is being selected, in the window between its own catalog write and the
    // fence reading that write back.
    reads.afterNextCatalogWrite(async () => {
      await client.catalog.select(otherId);
    });
    await client.select(serverId);
    await settle();

    for (const attachment of port.attached) {
      expect({ deploymentId: attachment.deploymentId, origin: attachment.origin }).not.toEqual({
        deploymentId: serverId,
        origin: "https://host.example.com",
      });
      expect({ deploymentId: attachment.deploymentId, origin: attachment.origin }).not.toEqual({
        deploymentId: otherId,
        origin: "https://route.example.com",
      });
    }
    // And it settles rather than being left half selected.
    const selection = client.getSnapshot().selection;
    expect(selection.deploymentId).toBe(serverId);
    expect(port.attached.at(-1)?.origin).toBe("https://route.example.com");
    client.dispose();
  });
});

describe("MobileClient version verification", () => {
  it("asks the route the attachment uses, not the Personal computer's loopback", async () => {
    const port = testPort({ held: true });
    const { client } = open(port.factory);
    await client.catalog.upsertAndSelect(connectComputer(1));
    await client.initialize();
    await client.select(serverId);
    await settle();

    // The canonical origin of a Personal computer is its own loopback, which is
    // not an address a phone can reach at all.
    expect(port.verified).toEqual(["https://route.example.com"]);
    client.dispose();
  });

  it("sends no Host traffic after a live protocol mismatch", async () => {
    const port = testPort({ held: true, verification: "host-too-old" });
    const { client } = open(port.factory);
    await client.catalog.upsertAndSelect(connectComputer(1));
    await client.initialize();
    await client.select(serverId);
    await settle();

    expect(client.getSnapshot().selection.row).toMatchObject({
      status: "update-required",
      verification: "host-too-old",
    });
    expect(port.attached).toHaveLength(1);
    expect(port.credentialRequests).toEqual([]);
    client.dispose();
  });

  it("does not authorize when verification finishes after the client is disposed", async () => {
    const port = testPort({ held: true });
    const verdict = Promise.withResolvers<HostEpochAgreement>();
    const started = Promise.withResolvers<void>();
    const { client } = open((options) => ({
      ...port.factory(options),
      verifyEpoch: async () => {
        started.resolve();
        return verdict.promise;
      },
    }));
    await client.catalog.upsertAndSelect(connectComputer(1));
    await client.initialize();
    const selection = client.select(serverId);
    await started.promise;
    expect(port.attached).toHaveLength(1);
    expect(port.credentialRequests).toEqual([]);
    client.dispose();
    expect(port.disposed).toEqual([serverId]);
    verdict.resolve({ status: "compatible", capabilities: [] });
    await selection;
    expect(port.attached).toHaveLength(1);
    expect(port.credentialRequests).toEqual([]);
  });

  it("keeps an unreachable route offline and retries verification on foreground", async () => {
    const options: { held: boolean; verification: HostEpochAgreement } = {
      held: true,
      verification: "unreachable",
    };
    const port = testPort(options);
    const { client } = open(port.factory);
    await client.catalog.upsertAndSelect(connectComputer(1));
    await client.initialize();
    await client.select(serverId);
    expect(port.attached).toHaveLength(1);
    expect(client.getSnapshot().selection.row?.status).toBe("offline");
    options.verification = { status: "compatible", capabilities: [] };
    await client.foregrounded();
    await vi.waitFor(
      () =>
        expect(client.getSnapshot().selection.session?.connection.getSnapshot().phase).toBe(
          "ready",
        ),
      { timeout: 1000 },
    );
    expect(port.attached).toHaveLength(1);
    client.dispose();
  });
});

describe("MobileClient per-deployment sign out", () => {
  it("revokes a Personal computer's own session before discarding it", async () => {
    const port = testPort({ held: false, realCredentials: true });
    const { client } = open(port.factory);
    await client.catalog.upsertAndSelect(connectComputer(1));
    await client.initialize();
    await client.sessions.save(personalSession());
    await client.retrySelection();
    await settle();
    const attachment = client.getSnapshot().selection.hostClient;
    expect(client.getSnapshot().selection.row?.status).toBe("connected");
    const before = await attachment?.rpc["sessions.list"]({});
    const own =
      before?.ok === true ? before.data.sessions.find((session) => session.current) : null;
    if (!own) throw new Error("The phone's session was not listed");
    await client.removeHostSession(own);
    await settle();

    // The Host ended the session this phone was presenting, and the record it
    // presented is gone from the device.
    expect(port.commands).toEqual(["session.revoke"]);
    expect(attachment?.connection.getSnapshot().scope).toBeNull();
    expect(await client.sessions.load(DeploymentIdSchema.parse(serverId))).toBeNull();
    const row = client.getSnapshot().rows.find((candidate) => candidate.deploymentId === serverId);
    expect(row?.status).toBe("needs-sign-in");
    expect(row?.signIn).toBe("account-grant");
    client.dispose();
  });

  it("ends its own session at a Home that waits for its company and lists none", async () => {
    const ended = vi.fn(async () => ({ ok: true, data: {} }));
    const port = testPort({
      held: false,
      realCredentials: true,
      configureClient: (host) => {
        const { rpc } = host;
        Object.defineProperty(host, "rpc", {
          value: new Proxy(rpc, {
            get: (_target, key) =>
              key === "auth.signOut"
                ? ended
                : key === "sessions.list"
                  ? async () => ({
                      ok: false,
                      error: {
                        code: "conflict",
                        message: "This computer belongs to Acme.",
                        reason: companyGateReason,
                        retryable: false,
                      },
                    })
                  : Reflect.get(rpc, key),
          }),
        });
      },
    });
    const { client } = open(port.factory);
    await client.catalog.upsertAndSelect(connectComputer(1));
    await client.initialize();
    await client.sessions.save(personalSession());
    await client.retrySelection();
    await settle();
    await client.signOut(serverId);

    expect(ended).toHaveBeenCalledOnce();
    expect(port.commands).toEqual([]);
    expect(await client.sessions.load(DeploymentIdSchema.parse(serverId))).toBeNull();
    client.dispose();
  });

  it("discards a Connect exchange that resolves while sign-out is in progress", async () => {
    const memory = new MemoryPrivateFilesystem();
    const files = blockedSignedOutWrites(memory);
    const records = createSecureRecordStore({
      keyPrefix: "exchange-sign-out",
      secureStore: new MemorySecureStore(),
    });
    const port = testPort({ held: false, realCredentials: true });
    const { client } = open(port.factory, files.filesystem, { records });
    await client.initialize();
    await client.catalog.upsert(connectComputer(1));
    const exchange = deferred<ReturnType<typeof sessionExchangeResponse>>();
    const started = deferred<void>();
    vi.spyOn(client.sessionExchange, "establish").mockImplementation(async () => {
      started.resolve();
      return exchange.promise;
    });

    const selection = client.select(serverId);
    await started.promise;
    const blocked = files.blockNext();
    const signingOut = client.signOut(serverId);
    await blocked.started;
    exchange.resolve(sessionExchangeResponse());
    blocked.release();
    await Promise.all([selection, signingOut]);

    expect(await client.sessions.load(DeploymentIdSchema.parse(serverId))).toBeNull();
    client.dispose();

    const relaunchedPort = testPort({ held: false, realCredentials: true });
    const relaunched = open(relaunchedPort.factory, memory, { records });
    const establish = vi
      .spyOn(relaunched.client.sessionExchange, "establish")
      .mockResolvedValue(sessionExchangeResponse());
    await relaunched.client.initialize();
    await settle();

    expect(await relaunched.client.sessions.load(DeploymentIdSchema.parse(serverId))).toBeNull();
    expect(relaunched.client.getSnapshot().selection).toMatchObject({
      deploymentId: serverId,
      hostClient: null,
      row: { status: "needs-sign-in" },
    });
    expect(establish).not.toHaveBeenCalled();
    relaunched.client.dispose();
  });

  it("keeps the signed-out deployment selected without signing it straight back in", async () => {
    const port = testPort({ held: false, realCredentials: true });
    const files = new MemoryPrivateFilesystem();
    const { client } = open(port.factory, files);
    await client.catalog.upsertAndSelect(connectComputer(1));
    await client.initialize();
    await client.sessions.save(personalSession());
    await client.retrySelection();
    await settle();
    expect(files.text("/private/selection.json")).toContain(serverId);

    await client.signOut(serverId);
    await settle();

    // Catalog reconciliation and retries keep the selected context detached;
    // only a later person-initiated sign-in or open lifts the suppression.
    expect(files.text("/private/selection.json")).toContain(serverId);
    expect(client.getSnapshot().selection.deploymentId).toBe(serverId);
    expect(client.getSnapshot().selection.hostClient).toBeNull();
    expect(client.getSnapshot().selection.row?.status).toBe("needs-sign-in");
    expect(port.attached).toHaveLength(1);

    const establish = vi
      .spyOn(client.sessionExchange, "establish")
      .mockResolvedValue(sessionExchangeResponse());
    await client.retrySelection();
    expect(client.getSnapshot().selection.deploymentId).toBe(serverId);
    expect(port.attached).toHaveLength(1);
    expect(establish).not.toHaveBeenCalled();

    await client.openDeployment(serverId);
    await settle();

    expect(establish).toHaveBeenCalledTimes(1);
    expect(port.attached).toHaveLength(2);
    expect(client.getSnapshot().selection.row?.status).toBe("connected");
    client.dispose();
  });

  it("keeps a remembered deployment signed out across an app restart", async () => {
    const files = new MemoryPrivateFilesystem();
    const firstPort = testPort({ held: false, realCredentials: true });
    const first = open(firstPort.factory, files);
    await first.client.catalog.upsertAndSelect(connectComputer(1));
    await first.client.initialize();
    await first.client.sessions.save(personalSession());
    await first.client.retrySelection();
    await settle();
    await first.client.signOut(serverId);
    await settle();
    first.client.dispose();

    const relaunchedPort = testPort({ held: false, realCredentials: true });
    const relaunched = open(relaunchedPort.factory, files);
    const establish = vi
      .spyOn(relaunched.client.sessionExchange, "establish")
      .mockResolvedValue(sessionExchangeResponse());
    await relaunched.client.initialize();
    await settle();

    expect(relaunched.client.getSnapshot().selection).toMatchObject({
      deploymentId: serverId,
      hostClient: null,
      row: { status: "needs-sign-in" },
    });
    expect(establish).not.toHaveBeenCalled();
    expect(relaunchedPort.attached).toEqual([]);

    await relaunched.client.openDeployment(serverId);
    await settle();

    expect(establish).toHaveBeenCalledTimes(1);
    expect(relaunchedPort.attached).toHaveLength(1);
    expect(relaunched.client.getSnapshot().selection.row?.status).toBe("connected");
    relaunched.client.dispose();
  });

  it("serializes clearing one suppression with adding another", async () => {
    const memory = new MemoryPrivateFilesystem();
    const files = blockedSignedOutWrites(memory);
    const port = testPort({ held: false, realCredentials: true });
    const first = open(port.factory, files.filesystem);
    await first.client.initialize();
    await first.client.catalog.upsert(
      asInput(
        testDeploymentConnection({
          deploymentId: serverId,
          kind: "personal",
          route: { kind: "private" },
        }),
      ),
    );
    await first.client.catalog.upsert(
      asInput(
        testDeploymentConnection({
          deploymentId: otherId,
          kind: "personal",
          name: "other computer",
          route: { generation: 1, kind: "connect" },
        }),
      ),
    );
    await settle();
    await first.client.signOut(serverId);

    const blocked = files.blockNext();
    const clearing = first.client.openDeployment(serverId);
    await blocked.started;
    const adding = first.client.signOut(otherId);
    blocked.release();
    await Promise.all([clearing, adding]);
    first.client.dispose();

    expect(JSON.parse(memory.text("/private/signed-out.json") ?? "")).toEqual({
      deploymentIds: [otherId],
      schemaVersion: 1,
    });

    const relaunched = open(testPort({ held: false, realCredentials: true }).factory, memory);
    const establish = vi
      .spyOn(relaunched.client.sessionExchange, "establish")
      .mockResolvedValue(sessionExchangeResponse());
    await relaunched.client.initialize();
    await relaunched.client.select(otherId);
    await settle();

    expect(establish).not.toHaveBeenCalled();
    expect(relaunched.client.getSnapshot().selection.row).toMatchObject({
      deploymentId: otherId,
      status: "needs-sign-in",
    });
    relaunched.client.dispose();
  });

  it("keeps the credential when the Host refuses the revocation", async () => {
    const port = testPort({ held: false, realCredentials: true, refusesCommands: true });
    const { client } = open(port.factory);
    await client.catalog.upsertAndSelect(connectComputer(1));
    await client.initialize();
    await client.sessions.save(personalSession());
    await client.retrySelection();
    await settle();

    await expect(client.signOut(serverId)).rejects.toThrow(/refused the command/u);
    await settle();

    // Nothing was revoked, so nothing may be discarded: a phone that dropped
    // the record here could never end a credential the Host still honours.
    expect(await client.sessions.load(DeploymentIdSchema.parse(serverId))).not.toBeNull();
    const row = client.getSnapshot().rows.find((candidate) => candidate.deploymentId === serverId);
    expect(row?.status).toBe("connected");
    // The login and its live attachment remain; cached tasks stay erased.
    expect(client.getSnapshot().selection.hostClient).not.toBeNull();
    client.dispose();
  });
});

/*
 * This iPhone's own apps, as the phone's sign-out, removal and Account paths
 * must treat them. The iPhone is the labelled JS fake of the native bridge, run
 * by the real controller; the Host is the in-memory mock.
 *
 * Failure cases, written before the hooks:
 * - J1: sharing keeps running across an await of a sign-out, removal or
 *   Account sign-out of the Deployment that holds it;
 * - the Host is told only after the credential that could tell it is gone;
 * - an Account sign-out stops an iPhone whose Deployment the Account does not
 *   list, or signing out of another Deployment stops it at all;
 * - a Deployment that leaves the catalog keeps the iPhone sharing with it;
 * - J2: a Host that cannot be told holds up or undoes the sign-out, or the
 *   person is never told the Host still lists the iPhone.
 */
describe("MobileClient other computers' names", () => {
  const otherComputer = () =>
    asInput(
      testDeploymentConnection({
        deploymentId: otherId,
        kind: "personal",
        route: { kind: "connect" },
      }),
    );

  it("reads a verified computer's name", async () => {
    const input = vi.fn(async () => ({
      ok: true,
      data: { homeName: "Mac mini" },
    }));
    const port = testPort({
      held: true,
      verification: { status: "compatible", capabilities: [] },
      configureClient: (host) => {
        Object.defineProperty(host, "rpc", {
          value: new Proxy(host.rpc, {
            get: (rpc, key) => (key === "attention.get" ? input : Reflect.get(rpc, key)),
          }),
        });
      },
    });
    const { client } = open(port.factory);
    await client.catalog.upsertAndSelect(connectComputer(1));
    await client.catalog.upsert(otherComputer());
    await client.initialize();
    await client.readHomeName(otherId);
    expect(input).toHaveBeenCalledWith({});
    client.dispose();
  });

  it("reads another computer once, leaves the selection alone, and never reads the shown one", async () => {
    const port = testPort({ held: true });
    const { client } = open(port.factory);
    await client.catalog.upsertAndSelect(connectComputer(1));
    await client.catalog.upsert(otherComputer());
    await client.initialize();
    await client.select(serverId).catch(() => undefined);
    await settle();
    const selection = client.getSnapshot().selection;
    expect(selection.deploymentId).toBe(serverId);
    const before = port.attached.length;

    expect(await client.readHomeName(serverId)).toBeNull();
    expect(port.attached).toHaveLength(before);

    await expect(client.readHomeName(otherId)).resolves.toBe("Mac mini");
    expect(port.attached.slice(before).map(({ deploymentId }) => deploymentId)).toEqual([otherId]);
    expect(port.disposed).toEqual([otherId]);
    expect(client.getSnapshot().selection.deploymentId).toBe(selection.deploymentId);
    expect(client.getSnapshot().selection.hostClient).toBe(selection.hostClient);
    client.dispose();
  });

  it("shows nothing for a computer that is slow, and asks nothing of one signed out", async () => {
    const port = testPort({
      held: true,
      configureClient: (host) => {
        const rpc = host.rpc;
        Object.defineProperty(host, "rpc", {
          value: new Proxy(rpc, {
            get: (target, name) =>
              name === "attention.get"
                ? () => new Promise(() => undefined)
                : Reflect.get(target, name),
          }),
        });
      },
    });
    const { client } = open(port.factory);
    await client.catalog.upsertAndSelect(connectComputer(1));
    await client.catalog.upsert(otherComputer());
    await client.initialize();
    await settle();
    await expect(client.readHomeName(otherId, 20)).resolves.toBeNull();
    expect(port.disposed).toEqual([otherId]);
    client.dispose();

    const signedOut = testPort({ held: false });
    const second = open(signedOut.factory).client;
    await second.catalog.upsert(otherComputer());
    await second.initialize();
    await expect(second.readHomeName(otherId)).resolves.toBeNull();
    expect(signedOut.attached).toEqual([]);
    second.dispose();
  });
});

describe("MobileClient and this iPhone's apps", () => {
  const laptopRunnerId = "rnr_33333333-3333-4333-8333-333333333333";

  /** A phone of a Home its signed leave can't reach yet, unless said otherwise. */
  function iphoneOn(deploymentId: string, deliverLeave: DeliverLeave = async () => "unreachable") {
    const fake = createFakeIphoneApps({ deviceName: "Alex's iPhone", runnerId: laptopRunnerId });
    fake.device.enrolledTo({ deploymentId, name: "Alex's iPhone" });
    const controller = new IphoneAppsController({
      bridge: fake.bridge,
      deliverLeave,
      timing: { enrollWaitMs: 50, revokeMs: 50 },
    });
    return { controller, fake };
  }

  /** As the app does, this iPhone reads the Home this phone has open; returns the unwiring. */
  function attachAsTheAppDoes(client: MobileClient, controller: IphoneAppsController): () => void {
    const attach = () => {
      const { deploymentId, hostClient } = client.getSnapshot().selection;
      controller.attachHost(
        deploymentId === null || hostClient === null ? null : { deploymentId, hostClient },
      );
    };
    attach();
    return client.subscribe(attach);
  }

  it.each(["same", "different"] as const)(
    "after Account expiry, signs into the %s Account with an enrolled iPhone",
    async (identity) => {
      const phone = iphoneOn(serverId);
      const records = createSecureRecordStore({
        keyPrefix: "opensteer.auth",
        secureStore: new MemorySecureStore(),
      });
      await records.write(
        "account",
        JSON.stringify(legacyAccountCredential(accountSubject, "2020-01-01T00:00:00.000Z")),
      );
      const subject =
        identity === "same"
          ? accountSubject
          : ControlPlaneAccountIdSchema.parse("acct_0192f4a1-8888-4000-8000-000000000008");
      const login = accountFetch(() => subject);
      const { client, opened } = open(testPort({ held: false }).factory, undefined, {
        accountOrigin,
        records,
        iphoneApps: phone.controller.owner,
        fetch: async (input, init) =>
          new URLSearchParams(String(init?.body ?? "")).get("grant_type") === "refresh_token"
            ? Response.json({ error: "invalid_grant" }, { status: 400 })
            : login(input, init),
      });
      try {
        vi.spyOn(client.accountDirectory, "sync").mockResolvedValue({
          ownedDeploymentIds: [],
          mainComputers: [],
          syncedDeploymentIds: [],
          unavailable: [],
          destination: { kind: "where" },
        });
        await client.catalog.upsertAndSelect({
          ...connectComputer(1),
          source: { kind: "account", issuer: accountOrigin, subject: accountSubject },
        });
        await client.initialize();
        expect(await client.oauth.accountAuthorizationHeader()).toBeNull();
        expect(client.oauth.accountIdentity()).toBeNull();
        expect(phone.controller.owner.enrolledDeploymentId()).toBe(serverId);
        await signInTestAccount(client, opened);
        await settle();
        expect(client.oauth.accountIdentity()?.subject).toBe(subject);
        expect(phone.fake.device.calls).toEqual(identity === "same" ? [] : ["leave"]);
        expect(phone.controller.owner.enrolledDeploymentId()).toBe(
          identity === "same" ? serverId : null,
        );
      } finally {
        phone.controller.dispose();
        client.dispose();
      }
    },
  );

  it("leaves again when the next account's leave failed to save, its Home already detached", async () => {
    const delivered = vi.fn<DeliverLeave>(async () => "removed");
    const phone = iphoneOn(serverId, delivered);
    let subject = accountSubject;
    const port = testPort({ held: true });
    const { client, opened } = open(port.factory, undefined, {
      accountOrigin,
      fetch: accountFetch(() => subject),
      iphoneApps: phone.controller.owner,
    });
    let detach = () => {};
    try {
      vi.spyOn(client.accountDirectory, "sync").mockResolvedValue({
        ownedDeploymentIds: [],
        mainComputers: [],
        syncedDeploymentIds: [DeploymentIdSchema.parse(serverId)],
        unavailable: [],
        destination: { kind: "where" },
      });
      await client.catalog.upsert({
        ...connectComputer(1),
        source: { kind: "account", issuer: accountOrigin, subject: accountSubject },
      });
      await client.initialize();
      await signInTestAccount(client, opened);
      await client.select(serverId);
      await vi.waitFor(() => expect(client.getSnapshot().selection.hostClient).not.toBeNull());
      detach = attachAsTheAppDoes(client, phone.controller);

      await client.oauth.notifyAccountCredentialRejected();
      await settle();
      expect(client.getSnapshot().selection.hostClient).toBeNull();
      // Signing in to another account: this iPhone's leave fails to save, before anything awaits.
      const stop = vi.spyOn(phone.controller.owner, "stop").mockImplementationOnce(() => {
        throw new Error("Couldn't save the leave.");
      });
      subject = ControlPlaneAccountIdSchema.parse("acct_0192f4a1-8888-4000-8000-000000000008");
      await signInTestAccount(client, opened).catch(() => undefined);
      await settle();
      expect(phone.controller.owner.enrolledDeploymentId()).toBe(serverId);

      await signInTestAccount(client, opened);
      await settle();
      expect(client.oauth.accountIdentity()?.subject).toBe(subject);
      expect(stop).toHaveBeenCalledTimes(2);
      expect(phone.fake.device.calls).toEqual(["leave", "completeLeave"]);
      expect(delivered).toHaveBeenCalledOnce();
      // Only the signed leave goes: whether the phone stays for its screen is the Home's to decide.
      expect(port.commands).not.toContain("machine.revoke");
    } finally {
      detach();
      phone.controller.dispose();
      client.dispose();
    }
  });

  it("using this phone here instead leaves the other Opensteer by its signed leave", async () => {
    const delivered = vi.fn<DeliverLeave>(async () => "refused");
    const phone = iphoneOn(serverId, delivered);
    const port = testPort({ held: true });
    const { client } = open(port.factory, undefined, { iphoneApps: phone.controller.owner });
    try {
      await client.catalog.upsertAndSelect(connectComputer(1));
      await client.initialize();
      const setup = vi.fn();
      await movePhoneHere(client, serverId, setup);
      expect(setup).toHaveBeenCalledOnce();
      expect(phone.controller.owner.enrolledDeploymentId()).toBeNull();
      expect(delivered).toHaveBeenCalled();
      expect(port.commands).not.toContain("machine.revoke");
      expect(port.commands).not.toContain("runner.enrollment.retire");
    } finally {
      phone.controller.dispose();
      client.dispose();
    }
  });

  it("stops Account sharing synchronously before push cleanup can await or fail", async () => {
    const phone = iphoneOn(serverId);
    const { client } = open(testPort({ held: false }).factory, undefined, {
      iphoneApps: phone.controller.owner,
    });
    await client.catalog.upsertAndSelect(
      asInput(
        testDeploymentConnection({
          kind: "personal",
          deploymentId: serverId,
          source: { issuer: accountOrigin, kind: "account", subject: accountSubject },
        }),
      ),
    );
    await client.initialize();
    const cleanup = client.signOutAccount({
      withdraw: async () => {
        throw new Error("offline");
      },
    });
    expect(phone.fake.device.calls).toEqual(["leave"]);
    await expect(cleanup).rejects.toThrow("offline");
    expect(phone.fake.bridge.getSnapshot().pendingLeaves).toHaveLength(1);
    phone.controller.dispose();
    client.dispose();
  });

  it("fails the account sign-out when this iPhone's leave can't be saved, and later links still open", async () => {
    const phone = iphoneOn(otherId);
    const { client, opened } = open(testPort({ held: false }).factory, undefined, {
      accountOrigin,
      fetch: accountFetch(),
      iphoneApps: phone.controller.owner,
    });
    try {
      vi.spyOn(client.accountDirectory, "sync").mockResolvedValue({
        ownedDeploymentIds: [],
        mainComputers: [],
        syncedDeploymentIds: [DeploymentIdSchema.parse(otherId)],
        unavailable: [],
        destination: { kind: "where" },
      });
      await client.catalog.upsert(
        asInput(
          testDeploymentConnection({
            kind: "personal",
            deploymentId: otherId,
            source: { issuer: accountOrigin, kind: "account", subject: accountSubject },
          }),
        ),
      );
      await client.catalog.upsert(asInput(testDeploymentConnection({ kind: "personal" })));
      await client.initialize();
      await signInTestAccount(client, opened);
      await settle();
      // The native store couldn't persist the leave, before anything awaits.
      vi.spyOn(phone.controller.owner, "stop").mockImplementation(() => {
        throw new Error("Couldn't save the leave.");
      });
      let signingOut: Promise<void> | undefined;
      expect(() => (signingOut = client.signOutAccount({ continueOpening: true }))).not.toThrow();
      await expect(signingOut).rejects.toThrow("Couldn't save the leave.");
      expect(client.oauth.accountIdentity()).not.toBeNull();
      // Nothing is left waiting on that sign-out: the next link is looked up and answered.
      client.openComputer(serverId, "google");
      await vi.waitFor(
        () =>
          expect(client.getSnapshot().pendingComputer).toEqual({
            deploymentId: serverId,
            status: "not-listed",
          }),
        { timeout: 2000 },
      );
      // And a sign-out that can save its leave still signs out.
      vi.mocked(phone.controller.owner.stop).mockRestore();
      await client.signOutAccount({ continueOpening: true });
      expect(client.oauth.accountIdentity()).toBeNull();
      expect(client.getSnapshot().pendingComputer).toEqual({
        deploymentId: serverId,
        status: "needs-sign-in",
      });
    } finally {
      phone.controller.dispose();
      client.dispose();
    }
  });

  describe("a sign-out or removal that fails", () => {
    /** Attached to `serverId`, an Opensteer the account lists, with this phone enrolled there. */
    async function attachedWithPhone() {
      const phone = iphoneOn(serverId);
      const stored = createSecureRecordStore({
        keyPrefix: "opensteer.auth",
        secureStore: new MemorySecureStore(),
      });
      let storageFails = false;
      const records = {
        ...stored,
        remove: async (name: string) => {
          if (storageFails && name === "integration-authorization-attempts")
            throw new Error("Storage didn't answer.");
          await stored.remove(name);
        },
      };
      const { client, opened } = open(testPort({ held: true }).factory, undefined, {
        accountOrigin,
        fetch: accountFetch(),
        iphoneApps: phone.controller.owner,
        records,
      });
      vi.spyOn(client.accountDirectory, "sync").mockResolvedValue({
        ownedDeploymentIds: [],
        mainComputers: [],
        syncedDeploymentIds: [DeploymentIdSchema.parse(serverId)],
        unavailable: [],
        destination: { kind: "where" },
      });
      // Listed before anything loads: a phone shared with an Opensteer the list lacks leaves it.
      await client.catalog.upsert({
        ...connectComputer(1),
        source: { kind: "account", issuer: accountOrigin, subject: accountSubject },
      });
      await client.initialize();
      await signInTestAccount(client, opened);
      await client.select(serverId);
      await vi.waitFor(() => expect(client.getSnapshot().selection.hostClient).not.toBeNull());
      const attachment = client.getSnapshot().selection.hostClient;
      expect(phone.controller.owner.enrolledDeploymentId()).toBe(serverId);
      const done = () => {
        phone.controller.dispose();
        client.dispose();
      };
      return { attachment, client, done, failStorage: () => (storageFails = true), phone };
    }
    const paths = {
      "signing out of one Opensteer": (client: MobileClient) => client.signOut(serverId),
      "removing one Opensteer": (client: MobileClient) => client.remove(serverId),
      "signing out of the account": (client: MobileClient) => client.signOutAccount(),
    } as const;
    const leaveFails = () => {
      throw new Error("Couldn't save the leave.");
    };

    it.each(Object.keys(paths) as (keyof typeof paths)[])(
      "decides this iPhone's leave while the Opensteer is still attached, %s",
      async (path) => {
        const world = await attachedWithPhone();
        try {
          const stop = world.phone.controller.owner.stop.bind(world.phone.controller.owner);
          let attachedAtStop: unknown = "never stopped";
          vi.spyOn(world.phone.controller.owner, "stop").mockImplementation(() => {
            attachedAtStop = world.client.getSnapshot().selection.hostClient;
            return stop();
          });
          await paths[path](world.client).catch(() => undefined);
          // What keeps the phone is read from that attachment, as the words that asked were.
          expect(attachedAtStop).toBe(world.attachment);
        } finally {
          world.done();
        }
      },
    );

    it.each(Object.keys(paths) as (keyof typeof paths)[])(
      "keeps the live attachment when this iPhone's leave can't be saved, %s",
      async (path) => {
        const world = await attachedWithPhone();
        try {
          vi.spyOn(world.phone.controller.owner, "stop").mockImplementation(leaveFails);
          let going: Promise<void> | undefined;
          expect(() => (going = paths[path](world.client))).not.toThrow();
          await expect(going).rejects.toThrow("Couldn't save the leave.");
          expect(world.client.getSnapshot().selection.hostClient).toBe(world.attachment);
        } finally {
          world.done();
        }
      },
    );

    it("reattaches when notifications can't be withdrawn", async () => {
      const world = await attachedWithPhone();
      try {
        const withdrawing = deferred<void>();
        const going = world.client.signOutAccount({ withdraw: () => withdrawing.promise });
        // Detached while the account signs out.
        expect(world.client.getSnapshot().selection.hostClient).toBeNull();
        withdrawing.reject(new Error("offline"));
        await expect(going).rejects.toThrow("offline");
        await vi.waitFor(() =>
          expect(world.client.getSnapshot().selection.hostClient).not.toBeNull(),
        );
        expect(world.client.getSnapshot().selection.hostClient).not.toBe(world.attachment);
        expect(world.client.getSnapshot().selection.deploymentId).toBe(serverId);
      } finally {
        world.done();
      }
    });

    it("leaves no failure unhandled when the leave and the cleanup both fail", async () => {
      const unhandled = vi.fn();
      process.on("unhandledRejection", unhandled);
      const world = await attachedWithPhone();
      try {
        world.failStorage();
        const stop = vi.spyOn(world.phone.controller.owner, "stop");
        for (const path of Object.keys(paths) as (keyof typeof paths)[]) {
          stop.mockImplementationOnce(leaveFails);
          await expect(paths[path](world.client)).rejects.toThrow("Couldn't save the leave.");
        }
        // The leave is kept; the cleanup's own failure is the sign-out's to report.
        await expect(world.client.signOutAccount()).rejects.toThrow("Storage didn't answer.");
        await settle();
        expect(unhandled).not.toHaveBeenCalled();
        await vi.waitFor(() =>
          expect(world.client.getSnapshot().selection.hostClient).not.toBeNull(),
        );
        expect(world.client.getSnapshot().selection.hostClient).not.toBe(world.attachment);
      } finally {
        process.off("unhandledRejection", unhandled);
        world.done();
      }
    });
  });

  it("stops a newly set-up phone synchronously when Account sign-out is retried", async () => {
    const phone = iphoneOn(serverId);
    const { client } = open(testPort({ held: false }).factory, undefined, {
      iphoneApps: phone.controller.owner,
    });
    for (const id of [serverId, otherId])
      await client.catalog.upsert(
        asInput(
          testDeploymentConnection({
            kind: "personal",
            deploymentId: id,
            source: { issuer: accountOrigin, kind: "account", subject: accountSubject },
          }),
        ),
      );
    await client.initialize();
    await expect(
      client.signOutAccount({
        withdraw: async () => {
          throw new Error("offline");
        },
      }),
    ).rejects.toThrow("offline");
    phone.fake.device.enrolledTo({ deploymentId: otherId, name: "Phone" });
    const signingOut = client.signOutAccount();
    expect(phone.controller.owner.enrolledDeploymentId()).toBeNull();
    expect(phone.fake.device.calls).toEqual(["leave", "leave"]);
    await signingOut;
    phone.controller.dispose();
    client.dispose();
  });

  it.each(["expired", "missing"] as const)(
    "keeps the enrolled phone identity when its Personal session is %s and waits for sign-in",
    async (session) => {
      const phone = iphoneOn(serverId);
      const port = testPort({ held: false, realCredentials: true });
      const { client } = open(port.factory, undefined, { iphoneApps: phone.controller.owner });
      await client.catalog.upsertAndSelect(connectComputer(1));
      if (session === "expired")
        await client.sessions.save({
          ...personalSession(),
          expiresAt: "2020-01-01T00:00:00.000Z",
          absoluteExpiresAt: "2020-01-01T00:00:00.000Z",
        });
      const establish = vi
        .spyOn(client.sessionExchange, "establish")
        .mockResolvedValue(sessionExchangeResponse());
      await client.initialize();
      await client.retrySelection();
      expect(establish).not.toHaveBeenCalled();
      expect(port.attached).toEqual([]);
      expect(phone.controller.owner.enrolledDeploymentId()).toBe(serverId);
      expect(phone.fake.device.calls).toEqual([]);
      expect(client.getSnapshot().selection.row?.status).toBe("needs-sign-in");
      await client.openDeployment(serverId);
      expect(establish).toHaveBeenCalledTimes(1);
      phone.controller.dispose();
      client.dispose();
    },
  );

  it("J1: stops sharing before a sign-out awaits, then tells the Host while signed in", async () => {
    const port = testPort({ held: false, realCredentials: true });
    const iphone = iphoneOn(serverId, async () => "removed");
    const { client } = open(port.factory, undefined, { iphoneApps: iphone.controller.owner });
    await client.catalog.upsertAndSelect(connectComputer(1));
    await client.initialize();
    await client.sessions.save(personalSession());
    await client.retrySelection();
    await settle();
    const unwire = attachAsTheAppDoes(client, iphone.controller);

    const signingOut = client.signOut(serverId);
    expect(iphone.fake.device.calls).toEqual(["leave"]);
    await signingOut;
    await settle();

    // Its signed leave ends the session bound to it there, leaving nothing to revoke.
    expect(port.commands).toEqual([]);
    expect(iphone.controller.getState().notice).toBeNull();
    expect(iphone.controller.owner.enrolledDeploymentId()).toBeNull();
    unwire();
    iphone.controller.dispose();
    client.dispose();
  });

  it("J1: stops sharing before removing its Deployment awaits anything", async () => {
    const port = testPort({ held: false, realCredentials: true });
    const iphone = iphoneOn(serverId, async () => "removed");
    const { client } = open(port.factory, undefined, { iphoneApps: iphone.controller.owner });
    await client.catalog.upsertAndSelect(connectComputer(1));
    await client.initialize();
    await client.sessions.save(personalSession());
    await client.retrySelection();
    await settle();
    const unwire = attachAsTheAppDoes(client, iphone.controller);

    const removing = client.remove(serverId);
    expect(iphone.fake.device.calls).toEqual(["leave"]);
    await removing;

    // Its signed leave ends the session bound to it there, leaving nothing to revoke.
    expect(port.commands).toEqual([]);
    expect(client.getSnapshot().catalog.deployments).toHaveLength(0);
    unwire();
    iphone.controller.dispose();
    client.dispose();
  });

  it("J1: an Account sign-out stops only an iPhone whose Deployment the Account lists", async () => {
    const listed = iphoneOn(serverId);
    const port = testPort({ held: false });
    const { client } = open(port.factory, undefined, { iphoneApps: listed.controller.owner });
    await client.catalog.upsertAndSelect(
      asInput(
        testDeploymentConnection({
          kind: "personal",
          deploymentId: serverId,
          source: { issuer: accountOrigin, kind: "account", subject: accountSubject },
        }),
      ),
    );
    await client.catalog.upsert(
      asInput(
        testDeploymentConnection({
          kind: "personal",
          deploymentId: otherId,
          name: "manual server",
        }),
      ),
    );
    await client.initialize();

    // Read first, by the same decision, without stopping anything: this phone leaves the
    // Opensteer the Account lists, and its devices there have not been read.
    const name = client
      .getSnapshot()
      .catalog.deployments.find(
        ({ authority }) => authority.document.deploymentId === serverId,
      )!.name;
    expect(client.accountSignOutRemoves()).toEqual({ deploymentId: serverId, name });
    expect(listed.fake.device.calls).toEqual([]);
    const signingOut = client.signOutAccount();
    expect(listed.fake.device.calls).toEqual(["leave"]);
    await signingOut;
    listed.controller.dispose();
    client.dispose();

    const manual = iphoneOn(otherId);
    const second = open(testPort({ held: false }).factory, undefined, {
      iphoneApps: manual.controller.owner,
    });
    await second.client.catalog.upsertAndSelect(
      asInput(
        testDeploymentConnection({
          kind: "personal",
          deploymentId: serverId,
          source: { issuer: accountOrigin, kind: "account", subject: accountSubject },
        }),
      ),
    );
    await second.client.catalog.upsert(
      asInput(
        testDeploymentConnection({
          kind: "personal",
          deploymentId: otherId,
          name: "manual server",
        }),
      ),
    );
    await second.client.initialize();
    // A phone shared with an Opensteer the Account doesn't list loses nothing to it.
    expect(second.client.accountSignOutRemoves()).toBeNull();
    await second.client.signOutAccount();
    await settle();

    expect(manual.fake.device.calls).toEqual([]);
    expect(manual.controller.owner.enrolledDeploymentId()).toBe(otherId);
    manual.controller.dispose();
    second.client.dispose();
  });

  it("takes nothing from a phone never added as a device when the Account signs out", async () => {
    const fake = createFakeIphoneApps({ deviceName: "Alex's iPhone", runnerId: laptopRunnerId });
    const controller = new IphoneAppsController({
      bridge: fake.bridge,
      deliverLeave: async () => "removed",
    });
    const { client } = open(testPort({ held: false }).factory, undefined, {
      iphoneApps: controller.owner,
    });
    await client.catalog.upsertAndSelect(
      asInput(
        testDeploymentConnection({
          kind: "personal",
          deploymentId: serverId,
          source: { issuer: accountOrigin, kind: "account", subject: accountSubject },
        }),
      ),
    );
    await client.initialize();
    expect(client.accountSignOutRemoves()).toBeNull();
    await client.signOutAccount();
    await settle();
    expect(fake.device.calls).toEqual([]);
    controller.dispose();
    client.dispose();
  });

  it("signs out locally when the main computer is unreachable and records unconfirmed removal instead of claiming done", async () => {
    const iphone = iphoneOn(serverId);
    const files = new MemoryPrivateFilesystem();
    const { client } = open(testPort({ held: false }).factory, files, {
      iphoneApps: iphone.controller.owner,
    });
    await client.catalog.upsertAndSelect(
      asInput(
        testDeploymentConnection({
          kind: "personal",
          deploymentId: serverId,
          source: { issuer: accountOrigin, kind: "account", subject: accountSubject },
        }),
      ),
    );
    await client.initialize();

    await client.signOutAccount();
    await settle();

    expect(client.getSnapshot().selection.deploymentId).toBeNull();
    expect(client.getSnapshot().rows).toEqual([]);
    expect(iphone.fake.device.calls).toEqual(["leave"]);
    expect(iphone.controller.owner.enrolledDeploymentId()).toBeNull();
    expect(iphone.controller.getState().notice).toMatchObject({ deploymentId: serverId });
    iphone.controller.dispose();
    client.dispose();
  });

  it("leaves the iPhone sharing when another Deployment is signed out", async () => {
    const port = testPort({ held: false, realCredentials: true });
    const iphone = iphoneOn(otherId);
    const { client } = open(port.factory, undefined, { iphoneApps: iphone.controller.owner });
    await client.catalog.upsertAndSelect(connectComputer(1));
    await client.catalog.upsert(
      asInput(
        testDeploymentConnection({
          kind: "personal",
          deploymentId: otherId,
          name: "manual server",
        }),
      ),
    );
    await client.initialize();
    await client.sessions.save(personalSession());
    await client.retrySelection();
    await settle();

    await client.signOut(serverId);
    await settle();

    expect(iphone.fake.device.calls).toEqual([]);
    expect(port.commands).toEqual(["session.revoke"]);
    iphone.controller.dispose();
    client.dispose();
  });

  it("stops an iPhone whose Deployment left the catalog, with nothing left to tell", async () => {
    const port = testPort({ held: false });
    const iphone = iphoneOn(otherId);
    const { client } = open(port.factory, undefined, { iphoneApps: iphone.controller.owner });
    await client.catalog.upsertAndSelect(connectComputer(1));
    await client.catalog.upsert(
      asInput(
        testDeploymentConnection({
          kind: "personal",
          deploymentId: otherId,
          name: "manual server",
        }),
      ),
    );
    await client.initialize();
    await settle();
    expect(iphone.fake.device.calls).toEqual([]);

    await client.catalog.remove(DeploymentIdSchema.parse(otherId));
    await settle();

    expect(iphone.fake.device.calls).toEqual(["leave"]);
    expect(port.commands).toEqual([]);
    expect(iphone.controller.getState().notice).toBeNull();
    iphone.controller.dispose();
    client.dispose();
  });

  it.each(["sign-out", "remove", "use-here", "lost-bind-receipt"] as const)(
    "finishes %s when signed leave ends the session after changing views",
    async (entry) => {
      let left = false;
      const fake = createFakeIphoneApps({ runnerId: laptopRunnerId });
      fake.device.enrolledTo({ deploymentId: serverId, name: "Phone" });
      const controller = new IphoneAppsController({
        bridge: fake.bridge,
        deliverLeave: async () => {
          left = true;
          return "removed";
        },
      });
      const binding = vi.fn(async () => undefined);
      const afterLeave = vi.fn();
      const phoneSessionId = createId("authSession");
      const port = testPort({
        held: false,
        realCredentials: true,
        configureClient: (host) => {
          const snapshot = host.getSnapshot.bind(host);
          vi.spyOn(host, "getSnapshot").mockImplementation(() => ({
            ...snapshot(),
            session: "authenticated",
            sessionId: phoneSessionId,
          }));
          host.bindDeviceSession = binding;
          Object.defineProperty(host, "rpc", {
            value: new Proxy(host.rpc, {
              get: (rpc, key) => {
                if (key !== "sessions.list") return Reflect.get(rpc, key);
                return async () => {
                  if (left) {
                    afterLeave();
                    throw new HostClientRequestError({
                      code: "unauthorized",
                      status: 401,
                      message: "Session ended",
                    });
                  }
                  return {
                    ok: true,
                    data: { sessions: [{ id: phoneSessionId, current: true, deviceId: null }] },
                  };
                };
              },
            }),
          });
        },
      });
      const { client } = open(port.factory, undefined, { iphoneApps: controller.owner });
      try {
        await client.catalog.upsertAndSelect(connectComputer(1));
        await client.catalog.upsert(
          asInput(
            testDeploymentConnection({ kind: "personal", deploymentId: otherId, name: "Studio" }),
          ),
        );
        await client.initialize();
        await client.sessions.save(personalSession());
        await client.retrySelection();
        await settle();
        await client.select(serverId);
        await vi.waitFor(
          () =>
            expect(
              client.getSnapshot().selection.hostClient,
              "Phone Host never attached",
            ).not.toBeNull(),
          { timeout: 1000 },
        );
        if (entry !== "lost-bind-receipt") {
          controller.attachHost({
            deploymentId: serverId,
            hostClient: client.getSnapshot().selection.hostClient!,
          });
          await vi.waitFor(() => expect(controller.owner.sessionBound(serverId)).toBe(true), {
            timeout: 1000,
          });
          expect(binding).toHaveBeenCalledOnce();
          controller.attachHost(null);
          expect(controller.owner.sessionBound(serverId)).toBe(true);
        }
        const setup = vi.fn(() => {
          expect(controller.owner.enrolledDeploymentId()).toBeNull();
          expect(left).toBe(true);
        });
        if (entry === "remove") await client.remove(serverId);
        else if (entry === "use-here") await movePhoneHere(client, serverId, setup);
        else await client.signOut(serverId);
        expect(setup).toHaveBeenCalledTimes(entry === "use-here" ? 1 : 0);
        expect(left).toBe(true);
        expect(afterLeave).toHaveBeenCalledOnce();
        expect(port.commands).not.toContain("session.revoke");
        expect(await client.sessions.load(DeploymentIdSchema.parse(serverId))).toBeNull();
      } finally {
        controller.dispose();
        client.dispose();
      }
    },
  );

  function boundOwner(deploymentId: string) {
    const calls: string[] = [];
    let removed: ((id: string) => void) | null = null;
    const owner: IphoneAppsOwner = {
      enrolledDeploymentId: () => deploymentId,
      stop: () => {
        calls.push("leave");
        return {
          deploymentId,
          deploymentName: "Mac mini",
          name: "Alex's iPhone",
          runnerId: laptopRunnerId,
          sessionBound: true,
        };
      },
      tellHost: async () => {
        calls.push("deliver");
        return "removed";
      },
      sessionBound: () => true,
      onRemoved: (listener) => {
        removed = listener;
        return () => undefined;
      },
    };
    return { calls, owner, removedByHost: () => removed?.(deploymentId) };
  }

  it("signs out a bound phone with its leave alone, never a second revoke", async () => {
    const port = testPort({ held: false, realCredentials: true });
    const iphone = boundOwner(serverId);
    const { client } = open(port.factory, undefined, { iphoneApps: iphone.owner });
    await client.catalog.upsertAndSelect(connectComputer(1));
    await client.initialize();
    await client.sessions.save(personalSession());
    await client.retrySelection();
    await settle();

    await client.signOut(serverId);
    await settle();

    expect(iphone.calls).toEqual(["leave", "deliver"]);
    expect(port.commands).toEqual([]);
    expect(await client.sessions.load(DeploymentIdSchema.parse(serverId))).toBeNull();
    const row = client.getSnapshot().rows.find((candidate) => candidate.deploymentId === serverId);
    expect(row?.status).toBe("needs-sign-in");
    client.dispose();
  });

  it("awaits OAuth revocation on explicit signOut of a bound phone, while markRemoved does not", async () => {
    const port = testPort({ held: false, realCredentials: true });
    const iphone = boundOwner(serverId);
    const { client } = open(port.factory, undefined, { iphoneApps: iphone.owner });
    const home = testDeploymentConnection({ home: true, deploymentId: serverId });
    await client.catalog.upsertAndSelect(asInput(home));
    await client.initialize();
    await client.select(serverId);
    await settle();

    const signOutHost = vi
      .spyOn(client.oauth, "signOutHost")
      .mockRejectedValueOnce(new Error("Revocation unconfirmed"))
      .mockResolvedValueOnce({ status: "signed-out" } as never);

    await expect(client.signOut(serverId)).rejects.toThrow("Revocation unconfirmed");
    expect(signOutHost).toHaveBeenNthCalledWith(1, expect.anything(), { removed: false });

    await client.markRemoved(serverId);
    expect(signOutHost).toHaveBeenNthCalledWith(2, expect.anything(), { removed: true });
    client.dispose();
  });

  it("drops the session when the Host removes this phone, and never signs back in by itself", async () => {
    const port = testPort({ held: false, realCredentials: true });
    const iphone = boundOwner(serverId);
    const { client } = open(port.factory, undefined, { iphoneApps: iphone.owner });
    await client.catalog.upsertAndSelect(connectComputer(1));
    await client.initialize();
    await client.sessions.save(personalSession());
    await client.retrySelection();
    await settle();
    expect(client.getSnapshot().selection.row?.status).toBe("connected");

    const establish = vi
      .spyOn(client.sessionExchange, "establish")
      .mockResolvedValue(sessionExchangeResponse());
    iphone.removedByHost();
    await settle();

    expect(port.commands).toEqual([]);
    expect(await client.sessions.load(DeploymentIdSchema.parse(serverId))).toBeNull();
    // An automatic reopen exchanges no Connect grant for a new session.
    await client.retrySelection();
    await settle();
    expect(establish).not.toHaveBeenCalled();
    const row = client.getSnapshot().rows.find((candidate) => candidate.deploymentId === serverId);
    expect(row?.status).toBe("needs-sign-in");
    client.dispose();
  });

  describe("when Opensteer switches to another computer", () => {
    /** The same Opensteer, now on a computer with a key of its own. */
    const home = (authorityKeys?: ReturnType<typeof testHostAuthorityKeys>) =>
      asInput(
        testDeploymentConnection({
          ...(authorityKeys ? { authorityKeys } : {}),
          deploymentId: serverId,
          route: { generation: authorityKeys ? 2 : 1, kind: "connect" },
          source: { kind: "account", issuer: accountOrigin, subject: accountSubject },
        }),
      );
    const switched = () => home(testHostAuthorityKeys());
    const signedIn = async (enrolled: boolean) => {
      const files = new MemoryPrivateFilesystem();
      const records = createSecureRecordStore({
        keyPrefix: "test",
        secureStore: new MemorySecureStore(),
      });
      const phone = boundOwner(serverId);
      /** What the computer at the address says of the sign-in this phone holds; null: nothing. */
      const answering: {
        stands: boolean | null | Promise<boolean>;
        readonly asked: (string | null)[];
      } = {
        stands: true,
        asked: [],
      };
      const account = accountFetch();
      const start = () => {
        const answers: { verification?: HostEpochAgreement } = {};
        const port = testPort(
          Object.assign(answers, { held: false, realCredentials: true } as const),
        );
        const { client, opened } = open(port.factory, files, {
          accountOrigin,
          fetch: async (input, init) => {
            if (!String(input).endsWith(sessionExchangePath)) return account(input, init);
            answering.asked.push(new Headers(init?.headers).get("authorization"));
            if (answering.stands === null) throw new HostTransportError("unreachable");
            return Response.json({ stands: await answering.stands });
          },
          records,
          ...(enrolled ? { iphoneApps: phone.owner } : {}),
        });
        const establish = vi
          .spyOn(client.sessionExchange, "establish")
          .mockResolvedValue(sessionExchangeResponse());
        return {
          answering,
          answers,
          client,
          establish,
          opened,
          /** The computer that answers there no longer takes this phone's session. */
          refuse: () => port.refusals.at(-1)!(),
          status: () => client.getSnapshot().rows[0]?.status,
        };
      };
      const before = start();
      await before.client.initialize();
      await signInTestAccount(before.client, before.opened);
      await settle();
      await before.client.sessions.save(personalSession());
      await before.client.catalog.upsert(home());
      await before.client.select(serverId);
      await settle();
      expect(before.status()).toBe("connected");
      expect(before.establish).not.toHaveBeenCalled();
      return { ...before, files, phone, start };
    };

    it.each([true, false])("goes on there by itself, once (a device there: %s)", async (device) => {
      const { client, establish, files, answering, status } = await signedIn(device);
      await client.catalog.upsert(switched());
      await vi.waitFor(() => expect(establish).toHaveBeenCalledOnce());
      await vi.waitFor(() => expect(status()).toBe("connected"));
      expect(files.text("/private/signed-out.json")).toBeNull();
      // Any later try at that computer uses the sign-in it has.
      await client.retrySelection();
      await settle();
      expect(establish).toHaveBeenCalledOnce();
      expect(answering.asked).toEqual([`PersonalRemote ${personalSession().token}`]);
      client.dispose();
    });

    it("goes on there by itself when the switch came while the app was closed", async () => {
      const { client, start } = await signedIn(true);
      client.dispose();
      const next = start();
      await next.client.initialize();
      await settle();
      await next.client.catalog.upsert(switched());
      await vi.waitFor(() => expect(next.establish).toHaveBeenCalledOnce());
      await vi.waitFor(() => expect(next.status()).toBe("connected"));
      next.client.dispose();
    });

    it.each([true, false])(
      "goes on there by itself when that computer refused it before the account named it (a device there: %s)",
      async (device) => {
        const { answers, client, establish, files, refuse, status } = await signedIn(device);
        vi.spyOn(client.directoryRefresh, "refreshNow").mockImplementation(async () => {
          delete answers.verification;
          await client.catalog.upsert(switched());
        });
        answers.verification = "identity-mismatch";
        refuse();
        await vi.waitFor(() => expect(establish).toHaveBeenCalledOnce());
        await vi.waitFor(() => expect(status()).toBe("connected"));
        await settle();
        expect(establish).toHaveBeenCalledOnce();
        expect(files.text("/private/signed-out.json")).toBeNull();
        client.dispose();
      },
    );

    it.each([true, false])(
      "asks the person once its sign-in was ended, there or where it was made (a device there: %s)",
      async (device) => {
        const { client, establish, files, answering, start, status } = await signedIn(device);
        answering.stands = false;
        await client.catalog.upsert(switched());
        await vi.waitFor(() => expect(status()).toBe("needs-sign-in"));
        await client.retrySelection();
        await settle();
        expect(establish).not.toHaveBeenCalled();
        expect(files.text("/private/signed-out.json")).toContain(serverId);
        client.dispose();
        // Nor does it ask again: this phone is signed out.
        const asked = answering.asked.length;
        answering.stands = true;
        const next = start();
        await next.client.initialize();
        await settle();
        expect(next.establish).not.toHaveBeenCalled();
        expect(answering.asked).toHaveLength(asked);
        // The person's own sign-in is as before.
        await next.client.signIn(serverId);
        await vi.waitFor(() => expect(next.status()).toBe("connected"));
        next.client.dispose();
      },
    );

    it.each([true, false])(
      "asks the person when its sign-in ended at the same computer (a device there: %s)",
      async (device) => {
        const { client, establish, answering, refuse, status } = await signedIn(device);
        answering.stands = false;
        refuse();
        await vi.waitFor(() => expect(status()).toBe("needs-sign-in"));
        await client.catalog.upsert(switched());
        await client.retrySelection();
        await settle();
        expect(establish).not.toHaveBeenCalled();
        expect(status()).toBe("needs-sign-in");
        client.dispose();
      },
    );

    it("signs in nowhere while nobody answers, and goes by the answer once there is one", async () => {
      for (const stands of [true, false]) {
        const { client, establish, answering, refuse, status } = await signedIn(true);
        answering.stands = null;
        refuse();
        await client.catalog.upsert(switched());
        await vi.waitFor(() => expect(answering.asked.length).toBeGreaterThan(0));
        await settle();
        expect(establish).not.toHaveBeenCalled();
        answering.stands = stands;
        await client.retrySelection();
        await vi.waitFor(() => expect(status()).toBe(stands ? "connected" : "needs-sign-in"));
        expect(establish).toHaveBeenCalledTimes(stands ? 1 : 0);
        client.dispose();
      }
    });

    it.each(["signIn", "openDeployment"] as const)(
      "ignores a refused login's late answer while %s is committing the new choice",
      async (action) => {
        const { client, answering, establish, files, status } = await signedIn(true);
        const answer = deferred<boolean>();
        answering.stands = answer.promise;
        await client.catalog.upsert(switched());
        await vi.waitFor(() => expect(answering.asked).toHaveLength(1));

        // The tap reads the row, then commits it in selection order. The previous
        // attempt still exists while that second catalog read is outstanding.
        const load = client.catalog.load.bind(client.catalog);
        const selecting = deferred<void>();
        const release = deferred<void>();
        vi.spyOn(client.catalog, "load")
          .mockImplementationOnce(load)
          .mockImplementationOnce(async () => {
            selecting.resolve();
            await release.promise;
            return load();
          });
        const signingIn = client[action](serverId);
        await selecting.promise;
        answer.resolve(false);
        await settle();
        release.resolve();
        await signingIn;
        await settle();
        expect(establish).toHaveBeenCalledOnce();
        expect(status()).toBe("connected");
        expect(files.text("/private/signed-out.json") ?? "").not.toContain(serverId);
        expect(await client.sessions.load(personalSession().deploymentId)).not.toBeNull();
        client.dispose();
      },
    );

    it("finishes clearing the refused login before saving the person's new one", async () => {
      const { client, answering, establish, status } = await signedIn(true);
      const clear = client.sessions.clear;
      const clearing = deferred<void>();
      const release = deferred<void>();
      vi.spyOn(client.sessions, "clear").mockImplementationOnce(async (id) => {
        clearing.resolve();
        await release.promise;
        await clear(id);
      });
      answering.stands = false;
      await client.catalog.upsert(switched());
      await clearing.promise;
      const signingIn = client.signIn(serverId);
      await settle();
      release.resolve();
      await signingIn;
      await settle();
      expect(establish).toHaveBeenCalledOnce();
      expect(await client.sessions.load(personalSession().deploymentId)).not.toBeNull();
      expect(status()).toBe("connected");
      client.dispose();
    });

    it("keeps the new sign-in when the old refusal's directory refresh finishes", async () => {
      const { client, refuse, establish, status } = await signedIn(true);
      const refresh = deferred<void>();
      vi.spyOn(client.directoryRefresh, "refreshNow").mockReturnValueOnce(refresh.promise);
      refuse();
      await client.signIn(serverId);
      await vi.waitFor(() => expect(status()).toBe("connected"));
      const signedInClient = client.getSnapshot().selection.hostClient;
      refresh.resolve();
      await settle();
      expect(establish).toHaveBeenCalledOnce();
      expect(client.getSnapshot().selection.hostClient).toBe(signedInClient);
      client.dispose();
    });

    it("asks for sign-in without spending a refused login while automatic sign-in is off", async () => {
      const { client, answering, establish, files, phone, status } = await signedIn(true);
      phone.owner.automaticSignInAllowed = () => false;
      await client.catalog.upsert(switched());
      await settle();
      await client.retrySelection();
      await settle();
      expect(answering.asked).toEqual([]);
      expect(establish).not.toHaveBeenCalled();
      expect(status()).toBe("needs-sign-in");
      expect(client.getSnapshot().selection.hostClient).toBeNull();
      expect(files.text("/private/signed-out.json")).toBeNull();
      phone.owner.automaticSignInAllowed = () => true;
      await client.signIn(serverId);
      await vi.waitFor(() => expect(status()).toBe("connected"));
      expect(establish).toHaveBeenCalledOnce();
      client.dispose();
    });

    it("discards the exchange if automatic sign-in switches off before it finishes", async () => {
      const { client, establish, phone, status } = await signedIn(true);
      const exchange = deferred<ReturnType<typeof sessionExchangeResponse>>();
      establish.mockReturnValueOnce(exchange.promise);
      const id = personalSession().deploymentId;
      const before = await client.sessions.load(id);
      await client.catalog.upsert(switched());
      await vi.waitFor(() => expect(establish).toHaveBeenCalledOnce());
      phone.owner.automaticSignInAllowed = () => false;
      exchange.resolve(sessionExchangeResponse());
      await settle();
      expect(await client.sessions.load(id)).toEqual(before);
      expect(status()).toBe("needs-sign-in");
      expect(client.getSnapshot().selection.hostClient).toBeNull();
      client.dispose();
    });

    it("leaves a removed phone signed out when the person opens its row before Set up again", async () => {
      const { client, establish, files, phone, status } = await signedIn(true);
      phone.owner.removedDeploymentId = () => serverId;
      phone.removedByHost();
      await settle();
      await client.openDeployment(serverId);
      await settle();
      expect(establish).not.toHaveBeenCalled();
      expect(status()).toBe("needs-sign-in");
      expect(files.text("/private/signed-out.json")).toContain(serverId);
      phone.owner.removedDeploymentId = () => null;
      await client.signIn(serverId);
      await vi.waitFor(() => expect(status()).toBe("connected"));
      client.dispose();
    });

    it("stays signed out when the person signs out before the new session is there", async () => {
      const { client, establish, status } = await signedIn(true);
      establish.mockRejectedValue(new HostSessionExchangeError("unavailable", "Not yet"));
      await client.catalog.upsert(switched());
      await vi.waitFor(() => expect(establish).toHaveBeenCalled());
      await client.signOut(serverId);
      const tried = establish.mock.calls.length;
      await client.retrySelection();
      await settle();
      expect(establish).toHaveBeenCalledTimes(tried);
      expect(status()).toBe("needs-sign-in");
      client.dispose();
    });

    it("stays signed out when the person signed out on this phone", async () => {
      const { client, establish, status } = await signedIn(true);
      await client.signOut(serverId);
      await client.catalog.upsert(switched());
      await client.retrySelection();
      await settle();
      expect(establish).not.toHaveBeenCalled();
      expect(status()).toBe("needs-sign-in");
      client.dispose();
    });

    it("stays signed out when the phone was removed there", async () => {
      const { client, establish, phone, status } = await signedIn(true);
      phone.removedByHost();
      await settle();
      await client.catalog.upsert(switched());
      await client.retrySelection();
      await settle();
      expect(establish).not.toHaveBeenCalled();
      expect(status()).toBe("needs-sign-in");
      client.dispose();
    });
  });

  it("J2: signs out even when the Host cannot be told, and says so", async () => {
    const port = testPort({ held: false, realCredentials: true });
    const iphone = iphoneOn(serverId);
    const { client } = open(port.factory, undefined, { iphoneApps: iphone.controller.owner });
    await client.catalog.upsertAndSelect(connectComputer(1));
    await client.initialize();
    await client.sessions.save(personalSession());
    await client.retrySelection();
    await settle();
    const unwire = attachAsTheAppDoes(client, iphone.controller);

    await client.signOut(serverId);
    await settle();

    expect(port.commands).toEqual(["session.revoke"]);
    expect(await client.sessions.load(DeploymentIdSchema.parse(serverId))).toBeNull();
    expect(iphone.controller.getState().notice).toEqual({
      deploymentId: serverId,
      deploymentName: "Mac mini",
      name: "Alex's iPhone",
    });
    expect(iphone.controller.owner.enrolledDeploymentId()).toBeNull();
    unwire();
    iphone.controller.dispose();
    client.dispose();
  });
});

// Session usability is relative to the real clock these integration-style
// client tests use. A calendar expiry makes otherwise healthy fixtures expire.
const fixtureSessionExpiresAt = new Date(Date.now() + 24 * 60 * 60_000).toISOString();
const fixtureAbsoluteExpiresAt = new Date(Date.now() + 30 * 24 * 60 * 60_000).toISOString();

/** A header-delivered session of the shape the exchange returns. */
function personalSession() {
  return {
    absoluteExpiresAt: fixtureAbsoluteExpiresAt,
    deploymentId: DeploymentIdSchema.parse(serverId),
    expiresAt: fixtureSessionExpiresAt,
    token: `${"a".repeat(43)}.${"b".repeat(43)}=`,
  };
}

function sessionExchangeResponse() {
  return SessionExchangeResponseSchema.parse({
    credential: {
      absoluteExpiresAt: fixtureAbsoluteExpiresAt,
      expiresAt: fixtureSessionExpiresAt,
      token: `${"a".repeat(43)}.${"b".repeat(43)}=`,
    },
    credentialDelivery: "header",
    schemaVersion: 2,
    session: {
      absoluteExpiresAt: fixtureAbsoluteExpiresAt,
      createdAt: "2026-09-01T00:00:00.000Z",
      expiresAt: fixtureSessionExpiresAt,
      id: createId("authSession"),
      user: {
        disabledAt: null,
        displayName: "Operator",
        email: "operator@opensteer.test",
        emailVerified: true,
        id: createId("user"),
        image: null,
        instanceRole: "administrator",
      },
    },
  });
}

/** Lets the catalog's subscribers, which reconcile asynchronously, run. */
const settle = async (): Promise<void> => {
  for (let pass = 0; pass < 8; pass += 1) await new Promise((resolve) => setTimeout(resolve, 0));
};

it("keeps previews when an Account sign-in starts and is left unfinished", async () => {
  const port = testPort({ held: true });
  const previews = new NotificationPreviews(null, {} as never, async () => null);
  const clear = vi.spyOn(previews, "clear");
  const { client } = open(port.factory, new MemoryPrivateFilesystem(), {
    accountOrigin,
    fetch: accountFetch(),
    notificationPreviews: previews,
  });
  try {
    await client.catalog.upsert(
      asInput(testDeploymentConnection({ kind: "personal", deploymentId: serverId })),
    );
    await client.initialize();
    await client.select(serverId);
    await client.oauth.beginAccountSignIn();
    expect(clear).not.toHaveBeenCalled();
  } finally {
    client.dispose();
  }
});

it("refreshes previews when Account sign-in returns on a retained manual Host", async () => {
  const port = testPort({ held: true });
  const previews = new NotificationPreviews(null, {} as never, async () => null);
  const attach = vi.spyOn(previews, "attach");
  const { client, opened } = open(port.factory, new MemoryPrivateFilesystem(), {
    accountOrigin,
    fetch: accountFetch(),
    notificationPreviews: previews,
  });
  try {
    await client.catalog.upsert(
      asInput(testDeploymentConnection({ kind: "personal", deploymentId: serverId })),
    );
    await client.initialize();
    await client.select(serverId);
    await vi.waitFor(() => expect(attach).toHaveBeenCalled());
    await client.signOutAccount();
    attach.mockClear();
    const connections = port.attached.length;
    await signInTestAccount(client, opened);
    await vi.waitFor(() => expect(attach).toHaveBeenCalled());
    expect(port.attached).toHaveLength(connections);
  } finally {
    client.dispose();
  }
});

describe("pending computer destination", () => {
  it("suppresses startup singleton selection and asks for Account sign-in", async () => {
    const { client } = open(testPort({ held: false }).factory);
    await client.catalog.upsert(asInput(testDeploymentConnection({ kind: "personal" })));
    client.openComputer(serverId);
    await client.initialize();
    expect(client.getSnapshot().selection.deploymentId).toBeNull();
    expect(client.getSnapshot().pendingComputer).toEqual({
      deploymentId: serverId,
      status: "needs-sign-in",
    });
    client.cancelOpenComputer();
    expect(client.getSnapshot().pendingComputer).toBeNull();
    client.dispose();
  });

  it("remembers the QR sign-in hint locally, forwards login_hint, and reads signInProvider from profile", async () => {
    const privateFiles = new MemoryPrivateFilesystem();
    const receipt = `${"a".repeat(24)}.${"b".repeat(24)}.${"c".repeat(24)}`;
    const baseFetch = accountFetch();
    const fetchWithProfile: MobileClientOptions["fetch"] = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === `${accountOrigin}/v1/account/profile`) {
        return Response.json({ name: "Tim", revision: 1, receipt, signInProvider: "google" });
      }
      return baseFetch(input, init);
    };
    const first = open(testPort({ held: false }).factory, privateFiles, {
      accountOrigin,
      fetch: fetchWithProfile,
    });
    first.client.openComputer(serverId, "apple");
    await first.client.initialize();
    expect(first.client.getSnapshot().signInHint).toBe("apple");
    first.client.dispose();

    // A fresh launch remembers the hint locally and sends login_hint on sign-in.
    const second = open(testPort({ held: false }).factory, privateFiles, {
      accountOrigin,
      fetch: fetchWithProfile,
    });
    await second.client.initialize();
    expect(second.client.getSnapshot().signInHint).toBe("apple");

    vi.spyOn(second.client.accountDirectory, "sync").mockResolvedValue({
      ownedDeploymentIds: [],
      mainComputers: [],
      syncedDeploymentIds: [],
      unavailable: [],
      destination: { kind: "where" },
    });
    // The test fixture's openAuthorization resolves immediately before the callback runs.
    await second.client.signInAccount().catch(() => undefined);
    expect(second.opened).toHaveLength(1);
    const authorize = new URL(second.opened[0]!);
    expect(authorize.searchParams.get("login_hint")).toBe("apple");
    // A remembered hint only orders the page's choices: it never chooses for the person.
    expect(authorize.searchParams.has("provider")).toBe(false);
    await second.client.oauth.handleCallback(
      `${oauthIdentity.accountCallback}?code=account-code&iss=${encodeURIComponent(accountOrigin)}&state=${authorize.searchParams.get("state")!}`,
    );
    await second.client.refreshDirectory();
    await vi.waitFor(() =>
      expect(second.client.getSnapshot().account.account.identity?.signInProvider).toBe("google"),
    );
    second.client.dispose();
  });

  it("sends the provider the person chose, so the account's page goes straight on to it", async () => {
    const privateFiles = new MemoryPrivateFilesystem();
    const first = open(testPort({ held: false }).factory, privateFiles, {
      accountOrigin,
      fetch: accountFetch(),
    });
    // A Mac's link hinted Apple; the person chose Google on the Welcome.
    first.client.openComputer(serverId, "apple");
    await first.client.initialize();
    await first.client.signInAccount({ provider: "google" }).catch(() => undefined);
    const chosen = new URL(first.opened.at(-1)!);
    expect(chosen.searchParams.get("provider")).toBe("google");
    expect(chosen.searchParams.get("login_hint")).toBe("google");

    // Other ways to sign in: no provider, so the page shows every choice.
    await first.client.signInAccount().catch(() => undefined);
    const every = new URL(first.opened.at(-1)!);
    expect(every.searchParams.has("provider")).toBe(false);
    expect(every.searchParams.get("login_hint")).toBe("apple");
    first.client.dispose();
  });

  it("opens the exact Account entry after sign-in without waiting for a Host", async () => {
    const verification = deferred<HostEpochAgreement>();
    const port = testPort({ held: false });
    const { client, opened } = open(
      (options) => ({ ...port.factory(options), verifyEpoch: () => verification.promise }),
      undefined,
      {
        accountOrigin,
        fetch: accountFetch(),
      },
    );
    client.openComputer(serverId, "apple");
    vi.spyOn(client.accountDirectory, "sync").mockImplementation(async () => {
      await client.catalog.upsert(
        asInput(
          testDeploymentConnection({
            kind: "personal",
            source: { kind: "account", issuer: accountOrigin, subject: accountSubject },
          }),
        ),
      );
      return {
        ownedDeploymentIds: [],
        mainComputers: [],
        syncedDeploymentIds: [DeploymentIdSchema.parse(serverId)],
        unavailable: [],
        destination: { kind: "where" },
      };
    });
    await client.initialize();
    await signInTestAccount(client, opened);
    await vi.waitFor(() => expect(client.getSnapshot().selection.deploymentId).toBe(serverId), {
      timeout: 2000,
    });
    expect(client.getSnapshot().pendingComputer).toBeNull();
    // The link is done, and the provider it hinted goes with it.
    expect(client.getSnapshot().signInHint).toBeNull();
    verification.resolve("unreachable");
    client.dispose();
  });

  it.each(["cancelled", "replaced by a link without a hint", "signed out"] as const)(
    "forgets the provider a link hinted once that link is %s, here and after a relaunch",
    async (end) => {
      const files = new MemoryPrivateFilesystem();
      const { client, opened } = open(testPort({ held: false }).factory, files, {
        accountOrigin,
        fetch: accountFetch(),
      });
      vi.spyOn(client.accountDirectory, "sync").mockResolvedValue({
        ownedDeploymentIds: [],
        mainComputers: [],
        syncedDeploymentIds: [],
        unavailable: [],
        destination: { kind: "where" },
      });
      await client.initialize();
      if (end === "signed out") await signInTestAccount(client, opened);
      client.openComputer(serverId, "apple");
      expect(client.getSnapshot().signInHint).toBe("apple");
      if (end === "cancelled") client.cancelOpenComputer();
      else if (end === "replaced by a link without a hint") client.openComputer(otherId);
      else await client.signOutAccount();
      expect(client.getSnapshot().signInHint).toBeNull();
      await settle();
      client.dispose();

      const relaunched = open(testPort({ held: false }).factory, files, { accountOrigin });
      await relaunched.client.initialize();
      expect(relaunched.client.getSnapshot().signInHint).toBeNull();
      relaunched.client.dispose();
    },
  );

  it.each(["not-listed", "offline"] as const)(
    "shows %s without selecting a manual entry",
    async (status) => {
      const { client, opened } = open(testPort({ held: false }).factory, undefined, {
        accountOrigin,
        fetch: accountFetch(),
      });
      client.openComputer(serverId);
      vi.spyOn(client.accountDirectory, "sync").mockResolvedValue({
        ownedDeploymentIds: [],
        mainComputers: [],
        syncedDeploymentIds: [DeploymentIdSchema.parse(serverId)],
        unavailable:
          status === "offline"
            ? [
                {
                  deploymentId: DeploymentIdSchema.parse(serverId),
                  computer: "Mac",
                  name: "Its first computer",
                  reason: "host-unavailable",
                  kind: "computer",
                },
              ]
            : [],
        destination: { kind: "where" },
      });
      await client.initialize();
      await client.catalog.upsert(asInput(testDeploymentConnection({ kind: "personal" })));
      await signInTestAccount(client, opened);
      await vi.waitFor(() => expect(client.getSnapshot().pendingComputer?.status).toBe(status), {
        timeout: 2000,
      });
      expect(client.getSnapshot().selection.deploymentId).toBeNull();
      client.dispose();
    },
  );
});

describe("the account sign-in under way", () => {
  it("is the client's, from the first tap until it ends, so no screen starts a second", async () => {
    const { client } = open(testPort({ held: false }).factory, undefined, {
      accountOrigin,
      fetch: accountFetch(),
    });
    await client.initialize();
    type Began = Awaited<ReturnType<typeof client.oauth.beginAccountSignIn>>;
    const first = deferred<Began>();
    const second = deferred<Began>();
    vi.spyOn(client.oauth, "beginAccountSignIn")
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    expect(client.getSnapshot().accountSignIn).toBeNull();
    const signingIn = client.signInAccount({ provider: "apple" });
    expect(client.getSnapshot().accountSignIn).toEqual({ provider: "apple" });
    // A newer one replaces it; the older one ending doesn't end the newer.
    const again = client.signInAccount({ providerHint: "google" });
    expect(client.getSnapshot().accountSignIn).toEqual({ provider: null });
    first.reject(new Error("cancelled"));
    await expect(signingIn).rejects.toThrow("cancelled");
    expect(client.getSnapshot().accountSignIn).toEqual({ provider: null });
    // Ended without signing in: nothing is under way.
    second.reject(new Error("cancelled"));
    await expect(again).rejects.toThrow("cancelled");
    expect(client.getSnapshot().accountSignIn).toBeNull();
    client.dispose();
  });
});

describe("using a different account to open a computer", () => {
  /** Signed in to an account that doesn't list the computer a link asked for. */
  async function onTheWrongAccount() {
    const { client, opened } = open(testPort({ held: false }).factory, undefined, {
      accountOrigin,
      fetch: accountFetch(),
    });
    vi.spyOn(client.accountDirectory, "sync").mockResolvedValue({
      ownedDeploymentIds: [],
      mainComputers: [],
      syncedDeploymentIds: [DeploymentIdSchema.parse(serverId)],
      unavailable: [],
      destination: { kind: "where" },
    });
    await client.initialize();
    await client.catalog.upsert(asInput(testDeploymentConnection({ kind: "personal" })));
    await signInTestAccount(client, opened);
    client.openComputer(serverId, "google");
    await vi.waitFor(
      () => expect(client.getSnapshot().pendingComputer?.status).toBe("not-listed"),
      { timeout: 2000 },
    );
    return client;
  }
  const pending = (client: MobileClient) => client.getSnapshot().pendingComputer;

  it("keeps the link through the switch and leaves it at Sign in, with its hint", async () => {
    const client = await onTheWrongAccount();
    const switching = client.signOutAccount({ continueOpening: true });
    expect(pending(client)).toEqual({ deploymentId: serverId, status: "not-listed" });
    await switching;
    expect(pending(client)).toEqual({ deploymentId: serverId, status: "needs-sign-in" });
    expect(client.getSnapshot().signInHint).toBe("google");
    expect(client.oauth.accountIdentity()).toBeNull();
    client.dispose();
  });

  it("takes a newer link delivered while notifications are withdrawn to Sign in, with its hint", async () => {
    const client = await onTheWrongAccount();
    const withdrawing = deferred<void>();
    const withdraw = vi.fn(() => withdrawing.promise);
    const switching = client.signOutAccount({ continueOpening: true, withdraw });
    await vi.waitFor(() => expect(withdraw).toHaveBeenCalled());
    client.openComputer(otherId, "apple");
    // Never looked up under the account that is signing out.
    expect(pending(client)).toEqual({ deploymentId: otherId, status: "finding" });
    withdrawing.resolve();
    await switching;
    await settle();
    expect(pending(client)).toEqual({ deploymentId: otherId, status: "needs-sign-in" });
    expect(client.getSnapshot().signInHint).toBe("apple");
    expect(client.getSnapshot().selection.deploymentId).toBeNull();
    client.dispose();
  });

  it("takes a newer link delivered while the account itself signs out to Sign in, with its hint", async () => {
    const client = await onTheWrongAccount();
    const signingOut = deferred<void>();
    const original = client.oauth.signOutAccount.bind(client.oauth);
    const oauth = vi.spyOn(client.oauth, "signOutAccount").mockImplementation(async () => {
      await signingOut.promise;
      return original();
    });
    const switching = client.signOutAccount({ continueOpening: true });
    await vi.waitFor(() => expect(oauth).toHaveBeenCalled());
    client.openComputer(otherId, "apple");
    signingOut.resolve();
    await switching;
    await settle();
    expect(pending(client)).toEqual({ deploymentId: otherId, status: "needs-sign-in" });
    expect(client.getSnapshot().signInHint).toBe("apple");
    expect(client.getSnapshot().selection.deploymentId).toBeNull();
    client.dispose();
  });

  it("never finishes a lookup begun under the old account", async () => {
    const client = await onTheWrongAccount();
    const refresh = deferred<void>();
    vi.spyOn(client.directoryRefresh, "refreshNow").mockReturnValue(refresh.promise);
    const lookup = client.retryOpenComputer();
    await client.signOutAccount({ continueOpening: true });
    refresh.resolve();
    await lookup;
    await settle();
    expect(pending(client)).toEqual({ deploymentId: serverId, status: "needs-sign-in" });
    expect(client.getSnapshot().selection.deploymentId).toBeNull();
    client.dispose();
  });

  it("ends for good when the person cancels during the switch", async () => {
    const client = await onTheWrongAccount();
    const withdrawing = deferred<void>();
    const switching = client.signOutAccount({
      continueOpening: true,
      withdraw: () => withdrawing.promise,
    });
    client.cancelOpenComputer();
    withdrawing.resolve();
    await switching;
    await settle();
    expect(pending(client)).toBeNull();
    expect(client.getSnapshot().signInHint).toBeNull();
    client.dispose();
  });

  it.each([
    ["the catalog loads", "catalog"],
    ["Home republishes", "republish"],
  ] as const)(
    "takes a newer link delivered after the account signed out, while %s, to Sign in",
    async (_, step) => {
      const client = await onTheWrongAccount();
      const gate = deferred<void>();
      const reached = vi.fn();
      const original = client.oauth.signOutAccount.bind(client.oauth);
      vi.spyOn(client.oauth, "signOutAccount").mockImplementation(async () => {
        const signedOut = await original();
        if (step === "catalog") {
          const load = client.catalog.load.bind(client.catalog);
          vi.spyOn(client.catalog, "load").mockImplementation(async () => {
            reached();
            await gate.promise;
            return load();
          });
        } else {
          const state = client.oauth.state.bind(client.oauth);
          vi.spyOn(client.oauth, "state").mockImplementation(async () => {
            reached();
            await gate.promise;
            return state();
          });
        }
        return signedOut;
      });
      const switching = client.signOutAccount({ continueOpening: true });
      await vi.waitFor(() => expect(reached).toHaveBeenCalled());
      expect(client.oauth.accountIdentity()).toBeNull();
      client.openComputer(otherId, "apple");
      expect(pending(client)).toEqual({ deploymentId: otherId, status: "finding" });
      gate.resolve();
      await switching;
      await settle();
      expect(pending(client)).toEqual({ deploymentId: otherId, status: "needs-sign-in" });
      expect(client.getSnapshot().signInHint).toBe("apple");
      expect(client.getSnapshot().selection.deploymentId).toBeNull();
      client.dispose();
    },
  );

  it("keeps the current link, still signed in, when the cleanup before signing out fails", async () => {
    const client = await onTheWrongAccount();
    await expect(
      client.signOutAccount({
        continueOpening: true,
        withdraw: async () => {
          throw new Error("offline");
        },
      }),
    ).rejects.toThrow("offline");
    // Looked up again under the account still here, which still doesn't list it.
    await vi.waitFor(() =>
      expect(pending(client)).toEqual({ deploymentId: serverId, status: "not-listed" }),
    );
    expect(client.getSnapshot().signInHint).toBe("google");
    expect(client.oauth.accountIdentity()).not.toBeNull();
    client.dispose();
  });

  it("looks up a link that waited on a failed switch under the account still signed in", async () => {
    const client = await onTheWrongAccount();
    const withdrawing = deferred<void>();
    const switching = client.signOutAccount({
      continueOpening: true,
      withdraw: () => withdrawing.promise,
    });
    client.openComputer(otherId, "apple");
    expect(pending(client)).toEqual({ deploymentId: otherId, status: "finding" });
    withdrawing.reject(new Error("offline"));
    await expect(switching).rejects.toThrow("offline");
    await vi.waitFor(() =>
      expect(pending(client)).toEqual({ deploymentId: otherId, status: "not-listed" }),
    );
    expect(client.getSnapshot().signInHint).toBe("apple");
    expect(client.oauth.accountIdentity()).not.toBeNull();
    client.dispose();
  });

  it("ends a pending link on any other account sign-out, as Settings does", async () => {
    const client = await onTheWrongAccount();
    const signingOut = client.signOutAccount();
    expect(pending(client)).toBeNull();
    expect(client.getSnapshot().signInHint).toBeNull();
    await signingOut;
    expect(pending(client)).toBeNull();
    client.dispose();
  });
});

describe("pending computer on an account with no Opensteer", () => {
  it("gives way to the empty account, keeping the provider the Mac's link hinted", async () => {
    const { client, opened } = open(testPort({ held: false }).factory, undefined, {
      accountOrigin,
      fetch: accountFetch(),
    });
    vi.spyOn(client.accountDirectory, "sync").mockResolvedValue({
      ownedDeploymentIds: [],
      mainComputers: [],
      syncedDeploymentIds: [],
      unavailable: [],
      destination: { kind: "where" },
    });
    client.openComputer(serverId, "apple");
    await client.initialize();
    await signInTestAccount(client, opened);
    await vi.waitFor(
      () =>
        expect(client.getSnapshot().pendingComputer).toEqual({
          deploymentId: serverId,
          status: "empty-account",
        }),
      { timeout: 2000 },
    );
    expect(client.getSnapshot().signInHint).toBe("apple");
    client.dispose();
  });

  it("carries the link through a switch to another sign-in, to the account that opens it", async () => {
    const { client, opened } = open(testPort({ held: false }).factory, undefined, {
      accountOrigin,
      fetch: accountFetch(),
    });
    const empty = {
      ownedDeploymentIds: [],
      mainComputers: [],
      syncedDeploymentIds: [],
      unavailable: [],
      destination: { kind: "where" },
    } as const;
    const sync = vi.spyOn(client.accountDirectory, "sync").mockResolvedValue(empty);
    client.openComputer(serverId, "apple");
    await client.initialize();
    await signInTestAccount(client, opened);
    await vi.waitFor(
      () =>
        expect(client.getSnapshot().pendingComputer).toEqual({
          deploymentId: serverId,
          status: "empty-account",
        }),
      { timeout: 2000 },
    );
    // "Sign in with Apple instead": the link waits at Sign in, keeping the Mac's hint.
    await client.signOutAccount({ continueOpening: true });
    expect(client.getSnapshot().pendingComputer).toEqual({
      deploymentId: serverId,
      status: "needs-sign-in",
    });
    expect(client.getSnapshot().signInHint).toBe("apple");
    // The account signed in next lists the computer, and it opens.
    sync.mockResolvedValue({ ...empty, syncedDeploymentIds: [DeploymentIdSchema.parse(serverId)] });
    const source = { kind: "account", issuer: accountOrigin, subject: accountSubject } as const;
    await client.catalog.upsert(
      asInput(testDeploymentConnection({ kind: "personal", deploymentId: serverId, source })),
    );
    await signInTestAccount(client, opened);
    await vi.waitFor(() => expect(client.getSnapshot().selection.deploymentId).toBe(serverId), {
      timeout: 2000,
    });
    expect(client.getSnapshot().pendingComputer).toBeNull();
    client.dispose();
  });
});

describe("pending computer fencing", () => {
  it.each(["sign-out", "newer-link", "cancel"] as const)(
    "discards directory completion after %s",
    async (action) => {
      const { client, opened } = open(testPort({ held: false }).factory, undefined, {
        accountOrigin,
        fetch: accountFetch(),
      });
      vi.spyOn(client.accountDirectory, "sync").mockResolvedValue({
        ownedDeploymentIds: [],
        mainComputers: [],
        syncedDeploymentIds: [],
        unavailable: [],
        destination: { kind: "where" },
      });
      await client.initialize();
      await signInTestAccount(client, opened);
      await client.refreshDirectory();
      const refresh = deferred<void>();
      vi.spyOn(client.directoryRefresh, "refreshNow").mockReturnValue(refresh.promise);
      client.openComputer(serverId);
      const completion = client.retryOpenComputer();
      if (action === "sign-out") {
        const signingOut = client.signOutAccount();
        expect(client.getSnapshot().pendingComputer).toBeNull();
        await signingOut;
      } else if (action === "newer-link") {
        client.openComputer(otherId);
      } else client.cancelOpenComputer();
      refresh.resolve();
      await completion;
      expect(client.getSnapshot().selection.deploymentId).toBeNull();
      if (action === "newer-link") {
        await vi.waitFor(
          () =>
            expect(client.getSnapshot().pendingComputer).toEqual({
              deploymentId: otherId,
              status: "empty-account",
            }),
          { timeout: 2000 },
        );
      } else expect(client.getSnapshot().pendingComputer).toBeNull();
      client.dispose();
    },
  );
});

it("restarts a pending computer link when an earlier selection lands mid-lookup", async () => {
  const { client, opened } = open(testPort({ held: false }).factory, undefined, {
    accountOrigin,
    fetch: accountFetch(),
  });
  const thirdId = createId("deployment");
  vi.spyOn(client.accountDirectory, "sync").mockResolvedValue({
    ownedDeploymentIds: [],
    mainComputers: [],
    syncedDeploymentIds: [DeploymentIdSchema.parse(otherId), thirdId],
    unavailable: [],
    destination: { kind: "where" },
  });
  const source = { kind: "account", issuer: accountOrigin, subject: accountSubject } as const;
  await client.catalog.upsert(
    asInput(testDeploymentConnection({ kind: "personal", deploymentId: otherId, source })),
  );
  await client.catalog.upsert(
    asInput(testDeploymentConnection({ kind: "personal", deploymentId: thirdId, source })),
  );
  await client.initialize();
  await signInTestAccount(client, opened);
  await client.refreshDirectory();
  await client.select(otherId);
  const refresh = deferred<void>();
  vi.spyOn(client.directoryRefresh, "refreshNow").mockReturnValue(refresh.promise);
  // A switch the person started before the link arrived lands mid-lookup.
  const selecting = client.select(thirdId);
  client.openComputer(serverId);
  const completion = client.retryOpenComputer();
  await selecting;
  refresh.resolve();
  await completion;
  await vi.waitFor(
    () =>
      expect(client.getSnapshot().pendingComputer).toEqual({
        deploymentId: serverId,
        status: "not-listed",
      }),
    { timeout: 2000 },
  );
  client.dispose();
});

it("retains a cold computer intent above the remembered selection", async () => {
  const files = new MemoryPrivateFilesystem();
  await files.writeFileAtomic(
    "/private/selection.json",
    JSON.stringify({ schemaVersion: 1, selectedDeploymentId: serverId }),
  );
  const { client } = open(testPort({ held: false }).factory, files);
  await client.catalog.upsert(asInput(testDeploymentConnection({ kind: "personal" })));
  client.openComputer(otherId);
  await client.initialize();
  expect(client.getSnapshot().pendingComputer).toEqual({
    deploymentId: otherId,
    status: "needs-sign-in",
  });
  expect(client.getSnapshot().selection.deploymentId).toBe(serverId);
  client.dispose();
});

it("does not let a cancelled first verification revoke the foreground attachment", async () => {
  const port = testPort({ held: true });
  const late = deferred<HostEpochAgreement>();
  let attempts = 0;
  const foreground = new Set<() => void>(),
    background = new Set<() => void>();
  const { client } = open(
    (context) => ({
      ...port.factory(context),
      verifyEpoch: async () =>
        ++attempts === 1 ? late.promise : { status: "compatible", capabilities: [] },
    }),
    undefined,
    {
      lifecycle: {
        getSnapshot: () => ({ visibility: "foreground", network: "online" }),
        onForeground: (listener) => {
          foreground.add(listener);
          return () => foreground.delete(listener);
        },
        onBackground: (listener) => {
          background.add(listener);
          return () => background.delete(listener);
        },
        onNetworkChange: () => () => {},
      },
    },
  );
  try {
    await client.catalog.upsertAndSelect(
      asInput(testDeploymentConnection({ kind: "personal", deploymentId: serverId })),
    );
    const initialized = client.initialize();
    await vi.waitFor(() => expect(attempts, "first verification never started").toBe(1));
    background.forEach((listener) => listener());
    foreground.forEach((listener) => listener());
    await vi.waitFor(() =>
      expect(
        client.getSnapshot().selection.session?.connection.getSnapshot().phase,
        "foreground attachment never became ready",
      ).toBe("ready"),
    );
    const admitted = client.getSnapshot().selection.hostClient;
    expect(admitted).not.toBeNull();
    late.resolve("identity-mismatch");
    await initialized;
    await settle();
    expect(client.getSnapshot().selection.hostClient).toBe(admitted);
    expect(client.getSnapshot().selection.session?.connection.getSnapshot().phase).toBe("ready");
  } finally {
    late.resolve("unreachable");
    client.dispose();
  }
});

describe("durable mobile connection admission", () => {
  const send = (id: string) => ({
    type: "thread.sendMessage" as const,
    threadId: createId("thread"),
    content: [{ type: "text" as const, text: id }],
    idempotencyKey: id,
    delivery: "queue" as const,
  });

  it("never acquires a replacement login's credential for a claimed send", async () => {
    const release = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const credentials: (string | null)[] = [];
    const port = testPort({
      held: false,
      realCredentials: true,
      configureClient(host, authorization) {
        const dispatch = host.dispatch.bind(host);
        host.dispatch = async (command) => {
          if (command.type === "thread.sendMessage") {
            started.resolve();
            await release.promise;
            credentials.push(await authorization.current());
          }
          return dispatch(command);
        };
      },
    });
    const { client } = open(port.factory);
    try {
      await client.initialize();
      await client.catalog.upsert(connectComputer(1));
      await client.sessions.save(personalSession());
      vi.useFakeTimers();
      await client.select(serverId);
      await vi.advanceTimersByTimeAsync(1);
      const old = client.getSnapshot().selection.hostClient!;
      // Keep the old attachment current through the credential commit, as can happen
      // while another operation holds the selection queue.
      const original = client.catalog.load.bind(client.catalog);
      const gate = Promise.withResolvers<void>();
      const load = vi.spyOn(client.catalog, "load");
      await hostMessageOutbox(old)!.enqueue(send("old-login"));
      await vi.advanceTimersByTimeAsync(0);
      expect(port.commands).toEqual(["thread.sendMessage"]);
      await started.promise;
      load.mockImplementation(async () => {
        await gate.promise;
        return original();
      });
      try {
        await client.sessions.save({
          ...personalSession(),
          token: `${"c".repeat(43)}.${"d".repeat(43)}=`,
        });
        release.resolve();
        await vi.advanceTimersByTimeAsync(0);
        expect(credentials).toEqual([]);
        expect(old.connection.getSnapshot().scope).toBeNull();
      } finally {
        load.mockRestore();
        gate.resolve();
      }
    } finally {
      release.resolve();
      client.dispose();
      vi.useRealTimers();
    }
  });

  it("opens the same durable queue on the first upgrade launch and after relaunch", async () => {
    const records = createSecureRecordStore({
      keyPrefix: "legacy-login",
      secureStore: new MemorySecureStore(),
    });
    const files = new MemoryPrivateFilesystem();
    await records.write(`personal.${serverId}`, JSON.stringify(personalSession()));
    let mock!: MockHostClient;
    const port = testPort({
      held: false,
      realCredentials: true,
      configureClient: (host) => {
        mock = host;
      },
    });
    const first = open(port.factory, files, { records }).client;
    try {
      await first.initialize();
      await first.catalog.upsert(connectComputer(1));
      vi.useFakeTimers();
      await first.select(serverId);
      await vi.advanceTimersByTimeAsync(1);
      const host = first.getSnapshot().selection.hostClient!;
      const durableLogin = (await first.sessions.load(DeploymentIdSchema.parse(serverId)))!
        .viewLoginId;
      expect(durableLogin).toBeDefined();
      expect(host.connection.getSnapshot().scope?.loginId).toBe(durableLogin);
      mock.connection.stop();
      await hostMessageOutbox(host)!.enqueue(send("upgraded-message"));
    } finally {
      first.dispose();
      vi.useRealTimers();
    }
    const reopened = open(port.factory, files, { records }).client;
    try {
      await reopened.initialize();
      vi.useFakeTimers();
      await reopened.select(serverId);
      await vi.advanceTimersByTimeAsync(1);
      const host = reopened.getSnapshot().selection.hostClient!;
      mock.connection.stop();
      await vi.advanceTimersByTimeAsync(0);
      expect(hostMessageOutbox(host)!.getSnapshot().messages).toMatchObject([
        { localId: "upgraded-message" },
      ]);
    } finally {
      reopened.dispose();
      vi.useRealTimers();
    }
  });

  it.each(["Personal", "Account"] as const)(
    "opens a stored Host session even when it cannot persist the %s local login ID",
    async (kind) => {
      vi.useFakeTimers();
      const secure = new MemorySecureStore();
      const records = createSecureRecordStore({ keyPrefix: "login-repair", secureStore: secure });
      const port = testPort({ held: false, realCredentials: true });
      const { client } = open(port.factory, undefined, { records, accountOrigin });
      try {
        const write = vi.fn();
        vi.spyOn(client.accountDirectory, "sync").mockResolvedValue({
          ownedDeploymentIds: [],
          mainComputers: [],
          syncedDeploymentIds: [],
          unavailable: [],
          destination: { kind: "where" },
        });
        await records.write(`personal.${serverId}`, JSON.stringify(personalSession()));
        if (kind === "Account")
          await records.write("account", JSON.stringify(legacyAccountCredential()));
        const failure = new Error("secure store unavailable");
        const brokenRecord = kind === "Account" ? "account" : `personal.${serverId}`;
        secure.interrupt = (step) => {
          if (step === `set:login-repair.${brokenRecord}`) {
            write();
            throw failure;
          }
        };
        await client.initialize();
        await client.catalog.upsert({
          ...connectComputer(1),
          ...(kind === "Account"
            ? { source: { kind: "account", issuer: accountOrigin, subject: accountSubject } }
            : {}),
        });
        await client.openDeployment(serverId);
        await vi.advanceTimersByTimeAsync(1);
        const attached = client.getSnapshot().selection.hostClient!;
        expect(attached.getSnapshot().session).toBe("authenticated");
        expect(port.scopes.at(-1)?.()).toBeNull();
        expect(client.getSnapshot().storageFailure).toMatchObject({
          message: expect.stringMatching(/pending messages/u),
          cause: failure,
        });
        expect(write).toHaveBeenCalledTimes(1);
      } finally {
        client.dispose();
        vi.useRealTimers();
      }
    },
  );

  it("recovers only fallback records proved by the authenticated Host session", async () => {
    vi.useFakeTimers();
    const hostSessionId = createId("authSession");
    const files = new MemoryPrivateFilesystem();
    const folder = "/private/message-outbox";
    const store = createMessageOutboxStorage({
      read: async (key) => {
        const bytes = await files.readFile(`${folder}/${key}.json`, 10 * 1024 * 1024);
        return bytes && new TextDecoder().decode(bytes);
      },
      write: async (key, value) => files.writeFileAtomic(`${folder}/${key}.json`, value),
      remove: async (key) => {
        await files.removeFile(`${folder}/${key}.json`);
      },
    });
    const base = testPort({
      held: true,
      realCredentials: true,
      configureClient(host) {
        const get = host.getSnapshot.bind(host);
        vi.spyOn(host, "getSnapshot").mockImplementation(() => ({
          ...get(),
          deploymentId: serverId,
          sessionId: hostSessionId,
        }));
      },
    });
    const { client } = open(base.factory, files);
    try {
      await client.initialize();
      await client.catalog.upsert(connectComputer(1));
      await client.sessions.save(personalSession());
      await client.select(serverId);
      await vi.advanceTimersByTimeAsync(1);
      const host = client.getSnapshot().selection.hostClient!;
      const scope = host.connection.getSnapshot().scope!;
      expect(scope).not.toBeNull();
      const fallback = {
        authorityKey: new URL(base.attached[0]!.origin!).origin,
        deploymentId: scope.deploymentId,
        viewerId: scope.viewerId,
        loginId: clientLoginId(hostSessionId),
      };
      const other = { ...fallback, loginId: clientLoginId(createId("authSession")) };
      const threadId = createId("thread");
      const record = (key: string) => ({
        command: { ...send(key), threadId },
        localId: key,
        createdAt: new Date().toISOString(),
        attempted: false,
        phase: "waiting" as const,
        order: 1,
      });
      await files.ensureDirectory(folder);
      await store.put(fallback, { ...record("never-tried"), order: 2 });
      await store.put(fallback, {
        ...record("refused"),
        phase: "rejected",
        attempted: true,
        rejection: { code: "rejected", reason: "forbidden" },
      });
      await store.put(other, record("different-session"));
      await client.retrySelection();
      await vi.advanceTimersByTimeAsync(1);
      const next = client.getSnapshot().selection.hostClient!;
      expect(hostMessageOutbox(next)!.getSnapshot().messages).toMatchObject([
        { localId: "refused", attempted: true, phase: "rejected", rejection: { code: "rejected" } },
        { localId: "never-tried", attempted: false, phase: "waiting" },
      ]);
      expect(base.commands).toEqual([]);
      expect(await store.load(fallback)).toEqual([]);
      expect(await store.load(other)).toMatchObject([{ localId: "different-session" }]);
    } finally {
      client.dispose();
      vi.useRealTimers();
    }
  });

  it("settles opening and retrying offline immediately while still probing in foreground, and suspends in background", async () => {
    vi.useFakeTimers();
    const port = testPort({ held: true });
    let visibility: "foreground" | "background" = "foreground";
    const { client } = open(port.factory, undefined, {
      lifecycle: {
        getSnapshot: () => ({ network: "offline", visibility }),
        onNetworkChange: () => () => {},
        onForeground: () => () => {},
        onBackground: () => () => {},
      },
    });
    try {
      await client.initialize();
      await client.catalog.upsert(connectComputer(1));
      let opened = false;
      const opening = client.openDeployment(serverId).then(() => {
        opened = true;
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(client.getSnapshot().selection.deploymentId).toBe(serverId);
      // OS offline does not block opening UI or prevent foreground recovery probing.
      expect(opened).toBe(true);
      expect(port.verified).toEqual(["https://route.example.com"]);
      await opening;

      // Background visibility still suspends without dialing.
      await client.deselect();
      port.verified.length = 0;
      visibility = "background";
      let retried = false;
      const retrying = client.openDeployment(serverId).then(() => {
        retried = true;
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(retried).toBe(true);
      await retrying;
      expect(port.verified).toEqual([]);
    } finally {
      client.dispose();
      vi.useRealTimers();
    }
  });

  it("propagates attempt abort signal into verifyEpoch on a network handover", async () => {
    const signals: Array<AbortSignal | undefined> = [];
    const listeners = new Set<
      (state: "online" | "offline" | "unknown", path: "changed" | "reachable" | "same") => void
    >();
    const base = testPort({ held: true });
    const { client } = open(
      (options) => ({
        ...base.factory(options),
        verifyEpoch: (_resolved, _connection, verifyOptions) => {
          signals.push(verifyOptions?.signal);
          return new Promise(() => {});
        },
      }),
      undefined,
      {
        lifecycle: {
          getSnapshot: () => ({ network: "online", visibility: "foreground" }),
          onNetworkChange: (fn) => {
            listeners.add(fn);
            return () => listeners.delete(fn);
          },
          onForeground: () => () => {},
          onBackground: () => () => {},
        },
      },
    );
    try {
      await client.initialize();
      await client.catalog.upsert(connectComputer(1));
      void client.openDeployment(serverId);
      await vi.waitFor(() => expect(signals).toHaveLength(1));
      expect(signals[0]?.aborted).toBe(false);
      for (const listener of listeners) listener("online", "changed");
      await vi.waitFor(() => expect(signals).toHaveLength(2));
      expect(signals[0]?.aborted).toBe(true);
      expect(signals[1]?.aborted).toBe(false);
    } finally {
      client.dispose();
    }
  });

  it.for(["finished", "in flight", "awaiting reachability"])(
    "retries an offline startup directory read on reconnection while the failure is %s",
    async (stage, { onTestFinished }) => {
      vi.stubEnv("EXPO_PUBLIC_OPENSTEER_HOME_WAKE", "1");
      onTestFinished(() => {
        vi.unstubAllEnvs();
      });
      const records = createSecureRecordStore({
        keyPrefix: "test",
        secureStore: new MemorySecureStore(),
      });
      const options = { accountOrigin, fetch: accountFetch(), records };
      const first = open(testPort({ held: false }).factory, undefined, options);
      await first.client.initialize();
      await signInTestAccount(first.client, first.opened);
      await settle();
      first.client.dispose();
      const listeners = new Set<
        (state: "online" | "offline" | "unknown", path: "changed" | "reachable" | "same") => void
      >();
      const { client } = open(testPort({ held: false }).factory, undefined, {
        ...options,
        lifecycle: {
          getSnapshot: () => ({ network: "offline", visibility: "foreground" }),
          onNetworkChange: (fn) => {
            listeners.add(fn);
            return () => listeners.delete(fn);
          },
          onForeground: () => () => {},
          onBackground: () => () => {},
        },
      });
      onTestFinished(() => client.dispose());
      const failure = Promise.withResolvers<never>();
      const sync = vi
        .spyOn(client.accountDirectory, "sync")
        .mockImplementationOnce(() => failure.promise)
        .mockResolvedValue({
          ownedDeploymentIds: [],
          mainComputers: [],
          syncedDeploymentIds: [],
          unavailable: [],
          destination: { kind: "where" },
        });
      await client.initialize();
      await settle();
      expect(sync).toHaveBeenCalledOnce();
      if (stage !== "in flight") {
        failure.reject(new Error("offline"));
        await settle();
        expect(client.getSnapshot().directory.status).toBe("error");
      }
      if (stage === "awaiting reachability") for (const fn of listeners) fn("unknown", "reachable");
      for (const fn of listeners) fn("online", "reachable");
      if (stage === "in flight") failure.reject(new Error("offline"));
      await settle();
      expect(sync).toHaveBeenCalledTimes(2);
      expect(client.getSnapshot().directory.status).toBe("ready");
      for (const fn of listeners) fn("online", "changed");
      await settle();
      expect(sync).toHaveBeenCalledTimes(2);
    },
  );

  it("requests directory recovery on network return when directory is not ready or connection is down", async () => {
    const listeners = new Set<
      (state: "online" | "offline" | "unknown", path: "changed" | "reachable" | "same") => void
    >();
    let network: "online" | "offline" | "unknown" = "offline";
    const port = testPort({ held: true });
    const { client } = open(port.factory, undefined, {
      accountOrigin,
      lifecycle: {
        getSnapshot: () => ({ network, visibility: "foreground" }),
        onNetworkChange: (fn) => {
          listeners.add(fn);
          return () => listeners.delete(fn);
        },
        onForeground: () => () => {},
        onBackground: () => () => {},
      },
    });
    try {
      await client.initialize();
      const request = vi.spyOn(client.directoryRefresh, "request").mockResolvedValue("refreshed");
      network = "online";
      for (const listener of listeners) listener("online", "reachable");
      expect(request).toHaveBeenCalledWith("network-online");
    } finally {
      client.dispose();
    }
  });

  it("refreshes the directory inline on explicit retry of an unroutable Account row and re-resolves", async () => {
    const port = testPort({ held: true });
    const { client, opened } = open(port.factory, undefined, {
      accountOrigin,
      fetch: accountFetch(),
    });
    let awake = false;
    vi.spyOn(client.accountDirectory, "sync").mockImplementation(async () => {
      await client.catalog.upsert(
        asInput(
          testDeploymentConnection({
            kind: "personal",
            name: "Studio Mac",
            reachable: awake,
            route: { kind: "connect" },
            source: { kind: "account", issuer: accountOrigin, subject: accountSubject },
          }),
        ),
      );
      return {
        ownedDeploymentIds: [DeploymentIdSchema.parse(serverId)],
        mainComputers: [],
        syncedDeploymentIds: [DeploymentIdSchema.parse(serverId)],
        unavailable: [],
        destination: { kind: "where" },
      };
    });
    try {
      await client.initialize();
      await signInTestAccount(client, opened);
      await vi.waitFor(() => expect(client.getSnapshot().selection.deploymentId).toBe(serverId));
      expect(client.getSnapshot().selection.hostClient).not.toBeNull();
      expect(port.attached.at(-1)?.origin).toBeNull();
      // Mac wakes up; tapping explicit retry refreshes the directory inline and attaches.
      awake = true;
      client.getSnapshot().selection.session!.connection.retry();
      await vi.waitFor(() =>
        expect(client.getSnapshot().selection.session?.connection.getSnapshot().phase).toBe(
          "ready",
        ),
      );
      expect(client.getSnapshot().selection.hostClient).not.toBeNull();
    } finally {
      client.dispose();
    }
  });

  it("requests route-recovery after repeated openConnection failures on an Account deployment", async () => {
    const port = testPort({
      held: true,
      configureClient: (host) => {
        host.openConnection = async () => {
          throw new HostTransportError("unreachable");
        };
      },
    });
    const { client, opened } = open(port.factory, undefined, {
      accountOrigin,
      fetch: accountFetch(),
    });
    vi.spyOn(client.accountDirectory, "sync").mockImplementation(async () => {
      await client.catalog.upsert(
        asInput(
          testDeploymentConnection({
            kind: "personal",
            name: "Studio Mac",
            source: { kind: "account", issuer: accountOrigin, subject: accountSubject },
          }),
        ),
      );
      return {
        ownedDeploymentIds: [DeploymentIdSchema.parse(serverId)],
        mainComputers: [],
        syncedDeploymentIds: [DeploymentIdSchema.parse(serverId)],
        unavailable: [],
        destination: { kind: "where" },
      };
    });
    try {
      await client.initialize();
      await signInTestAccount(client, opened);
      await vi.waitFor(() => expect(client.getSnapshot().selection.hostClient).not.toBeNull());
      vi.useFakeTimers();
      const request = vi.spyOn(client.directoryRefresh, "request").mockResolvedValue("refreshed");
      // Trigger a fresh failure cycle and advance through backoff retries until attempt >= 2 fails.
      client.getSnapshot().selection.session!.connection.retry();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(request).toHaveBeenCalledWith("route-recovery");
    } finally {
      vi.useRealTimers();
      client.dispose();
    }
  });
});

it("wakes the selected connection before waiting on an app-focus directory refresh", async () => {
  const { client } = open(testPort({ held: true }).factory);
  const refresh = Promise.withResolvers<void>();
  try {
    await client.catalog.upsert(asInput(testDeploymentConnection({ kind: "personal" })));
    await client.initialize();
    await vi.waitFor(() => expect(client.getSnapshot().selection.session).not.toBeNull());
    const connection = client.getSnapshot().selection.session!.connection;
    const order: string[] = [];
    if (!("wake" in connection) || typeof connection.wake !== "function")
      throw new Error("The selected connection cannot wake.");
    const controller = connection as typeof connection & { wake(): void };
    vi.spyOn(controller, "wake").mockImplementation(() => {
      order.push("wake");
    });
    const request = vi.spyOn(client.directoryRefresh, "request").mockImplementation(async () => {
      order.push("directory");
      await refresh.promise;
      return "refreshed";
    });
    const foreground = client.foregrounded();
    expect(request).toHaveBeenCalledExactlyOnceWith("app-focus");
    expect(order).toEqual(["wake", "directory"]);
    refresh.resolve();
    await foreground;
  } finally {
    refresh.resolve();
    client.dispose();
  }
});

it.each(["background", "freeze", "inactive"] as const)(
  "flushes pending drafts and checkpoints on %s without a debounce timer",
  async (event) => {
    const background = new Set<() => void>();
    const freeze = new Set<() => void>();
    const inactive = new Set<() => void>();
    const flushSavedState = vi.fn();
    const { client, privateFiles } = open(
      testPort({
        held: true,
        configureClient: (host) => {
          Object.assign(host, { flushSavedState });
        },
      }).factory,
      undefined,
      {
        lifecycle: {
          getSnapshot: () => ({ network: "online", visibility: "foreground" }),
          onNetworkChange: () => () => undefined,
          onForeground: () => () => undefined,
          onBackground: (listener) => {
            background.add(listener);
            return () => background.delete(listener);
          },
          onFreeze: (listener) => {
            freeze.add(listener);
            return () => freeze.delete(listener);
          },
          onInactive: (listener) => {
            inactive.add(listener);
            return () => inactive.delete(listener);
          },
        },
      },
    );
    try {
      await client.catalog.upsert(asInput(testDeploymentConnection({ kind: "personal" })));
      await client.initialize();
      await vi.waitFor(() => expect(client.getSnapshot().selection.hostClient).not.toBeNull());
      vi.useFakeTimers();
      const edit = client.drafts.writeDraft(
        serverId,
        "viewer",
        "thread",
        "held before suspension",
        {
          debounce: true,
        },
      );
      expect(await privateFiles.readFile("/private/drafts.json", 16_384)).toBeNull();
      for (const listener of { background, freeze, inactive }[event]) listener();
      await edit;
      const stored = (await privateFiles.readFile("/private/drafts.json", 16_384))!;
      expect(new TextDecoder().decode(stored)).toContain("held before suspension");
      expect(flushSavedState).toHaveBeenCalledTimes(1);
    } finally {
      client.dispose();
      vi.useRealTimers();
    }
  },
);

it("restores and attaches a remembered selection without rewriting its preference", async () => {
  const files = new MemoryPrivateFilesystem();
  await files.writeFileAtomic(
    "/private/selection.json",
    JSON.stringify({ schemaVersion: 1, selectedDeploymentId: serverId }),
  );
  const { client } = open(testPort({ held: true }).factory, files);
  const writes = vi.spyOn(files, "writeFileAtomic");
  try {
    await client.catalog.upsert(asInput(testDeploymentConnection({ kind: "personal" })));
    const boot = client.initialize();
    expect(client.initialize()).toBe(boot);
    await boot;
    await vi.waitFor(() => expect(client.getSnapshot().selection.hostClient).not.toBeNull());
    expect(writes.mock.calls.map(([path]) => path)).not.toContain("/private/selection.json");
  } finally {
    client.dispose();
  }
});

it("marks row.signedOut only after a real sign-out or Host refusal, not on first discovery", async () => {
  const port = testPort({ held: false });
  const { client } = open(port.factory);
  try {
    await client.catalog.upsert(
      asInput(
        testDeploymentConnection({
          kind: "personal",
          name: "Office",
          source: { kind: "account", issuer: accountOrigin, subject: accountSubject },
        }),
      ),
    );
    await client.initialize();
    const initialRow = client.getSnapshot().rows.find((row) => row.deploymentId === serverId);
    expect(initialRow).toMatchObject({ status: "needs-sign-in" });
    expect(initialRow?.signIn).not.toBeNull();
    expect(initialRow?.signedOut).toBeUndefined();

    await client.signOut(serverId);
    const afterSignOut = client.getSnapshot().rows.find((row) => row.deploymentId === serverId);
    expect(afterSignOut).toMatchObject({
      signedOut: true,
      status: "needs-sign-in",
    });
  } finally {
    client.dispose();
  }
});

/** A Home that has not said which computers it has, until `read`. */
function devicesUnread(host: MockHostClient, read = () => false): void {
  const said = host.getSnapshot.bind(host);
  let last = said();
  let unread = { ...last, machines: [] };
  vi.spyOn(host, "getSnapshot").mockImplementation(() => {
    const now = said();
    if (read()) return now;
    if (now !== last) [last, unread] = [now, { ...now, machines: [] }];
    return unread;
  });
}

it("does not re-apply stale mainComputerAsleep after wake and a network drop until a newer directory read completes", async () => {
  let connectAttempt = 0;
  const firstLeaseClosed = Promise.withResolvers<never>();
  const port = testPort({
    held: true,
    configureClient: (host) => {
      devicesUnread(host);
      host.openConnection = async () => {
        connectAttempt += 1;
        if (connectAttempt === 1) {
          return {
            closed: firstLeaseClosed.promise,
            probe: async () => {},
            close: () => {},
          };
        }
        throw new HostTransportError("unreachable");
      };
    },
  });
  const { client, opened } = open(port.factory, undefined, {
    accountOrigin,
    fetch: accountFetch(),
  });
  let directoryReportsAsleep = true;
  const syncSpy = vi.spyOn(client.accountDirectory, "sync").mockImplementation(async () => {
    await client.catalog.upsert(
      asInput({
        ...testDeploymentConnection({
          kind: "personal",
          name: "Its first computer",
          source: { kind: "account", issuer: accountOrigin, subject: accountSubject },
        }),
        ...(directoryReportsAsleep ? { mainComputerAsleep: true } : {}),
      }),
    );
    return {
      ownedDeploymentIds: [DeploymentIdSchema.parse(serverId)],
      mainComputers: [],
      syncedDeploymentIds: [DeploymentIdSchema.parse(serverId)],
      unavailable: [],
      destination: {
        kind: "open",
        opensteer: {
          cantOpen: null,
          computer: "Studio Mac",
          deploymentId: DeploymentIdSchema.parse(serverId),
          kind: "computer",
          name: "Its first computer",
        },
      },
    };
  });
  try {
    await client.initialize();
    await signInTestAccount(client, opened);
    // 1. Directory saved mainComputerAsleep: true; then Mac woke and phone connected.
    await vi.waitFor(() =>
      expect(client.getSnapshot().selection.session?.connection.getSnapshot().phase).toBe("ready"),
    );
    const connection = client.getSnapshot().selection.session!.connection;
    expect(connection.getSnapshot().asleep).toBe(false);
    // The saved catalog row still carries the stale asleep flag from before wake.
    expect(client.getSnapshot().selection.connection?.mainComputerAsleep).toBe(true);

    // 2. Network drops before any newer directory refresh; asleep must stay false.
    vi.useFakeTimers();
    firstLeaseClosed.reject(new HostTransportError("unreachable"));
    await vi.advanceTimersByTimeAsync(5_000);
    const outageState = connection.getSnapshot();
    expect(outageState.phase).toBe("recovering");
    expect(outageState.asleep).toBe(false);
    expect(presentClientIssue(connectionNotice(outageState)!).title).toBe("Can't reach Studio Mac");
    vi.useRealTimers();

    // 3. A newer directory read that observes the Mac asleep again restores asleep: true.
    directoryReportsAsleep = true;
    const callsBefore = syncSpy.mock.calls.length;
    await client.refreshDirectory();
    expect(syncSpy.mock.calls.length).toBeGreaterThan(callsBefore);
    await vi.waitFor(() => expect(connection.getSnapshot().asleep).toBe(true));
    expect(presentClientIssue(connectionNotice(connection.getSnapshot())!).title).toBe(
      "Studio Mac is asleep",
    );
  } finally {
    vi.useRealTimers();
    client.dispose();
  }
});

it("names an open connection as the account's list says, until its Home says so, and again after a switch", async () => {
  let read = false;
  const port = testPort({
    held: true,
    configureClient: (host) => devicesUnread(host, () => read),
  });
  const { client, opened } = open(port.factory, undefined, {
    accountOrigin,
    fetch: accountFetch(),
  });
  let computer: string | null = null;
  let authorityKeys: ReturnType<typeof testHostAuthorityKeys> | undefined;
  vi.spyOn(client.accountDirectory, "sync").mockImplementation(async () => {
    await client.catalog.upsert(
      asInput({
        ...testDeploymentConnection({
          ...(authorityKeys ? { authorityKeys } : {}),
          kind: "personal",
          name: "Its first computer",
          source: { kind: "account", issuer: accountOrigin, subject: accountSubject },
        }),
      }),
    );
    return {
      ownedDeploymentIds: [DeploymentIdSchema.parse(serverId)],
      mainComputers: [],
      syncedDeploymentIds: [DeploymentIdSchema.parse(serverId)],
      unavailable: [],
      destination: computer
        ? {
            kind: "open",
            opensteer: {
              cantOpen: null,
              computer,
              deploymentId: DeploymentIdSchema.parse(serverId),
              kind: "computer",
              name: "Its first computer",
            },
          }
        : { kind: "where" },
    };
  });
  try {
    await client.initialize();
    await signInTestAccount(client, opened);
    await vi.waitFor(() => expect(client.getSnapshot().selection.session).not.toBeNull());
    const { connection } = client.getSnapshot().selection.session!;
    expect(connection.getSnapshot().name).toBeNull();

    computer = "Studio Mac";
    await client.refreshDirectory();
    await vi.waitFor(() => expect(connection.getSnapshot().name).toBe("Studio Mac"));

    // The list says nothing for a moment: the name that is known stays.
    computer = null;
    await client.refreshDirectory();
    await settle();
    expect(connection.getSnapshot().name).toBe("Studio Mac");

    // Its Home's own word counts more than the list's, also while the Home says nothing.
    read = true;
    computer = "Studio Mac";
    await client.refreshDirectory();
    await vi.waitFor(() => expect(connection.getSnapshot().name).toBe("Mac mini"));
    read = false;
    await client.refreshDirectory();
    await settle();
    expect(connection.getSnapshot().name).toBe("Mac mini");

    // Opensteer runs on another computer now, which has not said its name.
    authorityKeys = testHostAuthorityKeys();
    computer = "MacBook Pro";
    await client.refreshDirectory();
    await vi.waitFor(() =>
      expect(client.getSnapshot().selection.session?.connection.getSnapshot().name).toBe(
        "MacBook Pro",
      ),
    );
  } finally {
    client.dispose();
  }
});

describe("change-driven publishing and offline retry churn", () => {
  it("does not notify listeners or reload oauth/credentials on an unchanged offline retry cycle", async () => {
    vi.useFakeTimers();
    let heldCalls = 0;
    let verifyCalls = 0;
    const base = testPort({ held: true, verification: "unreachable" });
    const { client } = open(
      (options) => {
        const port = base.factory(options);
        return {
          ...port,
          credentials: {
            ...port.credentials,
            held: async (connection) => {
              heldCalls += 1;
              return port.credentials.held(connection);
            },
          },
          verifyEpoch: async (resolved, connection, verifyOptions) => {
            verifyCalls += 1;
            return port.verifyEpoch(resolved, connection, verifyOptions);
          },
        };
      },
      undefined,
      {
        lifecycle: {
          getSnapshot: () => ({ network: "offline", visibility: "foreground" }),
          onNetworkChange: () => () => {},
          onForeground: () => () => {},
          onBackground: () => () => {},
        },
      },
    );
    try {
      await client.initialize();
      await client.catalog.upsert(connectComputer(1));
      await client.catalog.upsert(
        asInput(
          testDeploymentConnection({
            deploymentId: otherId,
            kind: "personal",
            name: "MacBook",
            route: { generation: 1, kind: "connect" },
          }),
        ),
      );
      await client.openDeployment(serverId);
      await vi.advanceTimersByTimeAsync(0);
      expect(client.getSnapshot().selection.row?.status).toBe("offline");
      const connection = client.getSnapshot().selection.session!.connection;

      // Measure one complete offline retry cycle after already offline.
      const beforeSnapshot = client.getSnapshot();
      const beforeRows = beforeSnapshot.rows;
      const beforeSelection = beforeSnapshot.selection;
      const beforeCatalog = beforeSnapshot.catalog;
      const beforeAccount = beforeSnapshot.account;
      let notifications = 0;
      let connectionEvents = 0;
      const detachClient = client.subscribe(() => {
        notifications += 1;
      });
      const detachConnection = connection.subscribe(() => {
        connectionEvents += 1;
      });
      const oauthStateSpy = vi.spyOn(client.oauth, "state");
      const catalogLoad = vi.spyOn(client.catalog, "load");
      heldCalls = 0;
      const verifiesBefore = verifyCalls;

      // Advance until one retry cycle completes.
      await vi.advanceTimersByTimeAsync(1_600);
      expect(verifyCalls).toBe(verifiesBefore + 1);
      expect(catalogLoad).not.toHaveBeenCalled();
      expect(connectionEvents).toBeGreaterThan(0);

      detachClient();
      detachConnection();
      expect(client.getSnapshot()).toBe(beforeSnapshot);
      expect(client.getSnapshot().rows).toBe(beforeRows);
      expect(client.getSnapshot().selection).toBe(beforeSelection);
      expect(client.getSnapshot().catalog).toBe(beforeCatalog);
      expect(client.getSnapshot().account).toBe(beforeAccount);
      expect(notifications).toBe(0);
      expect(oauthStateSpy).not.toHaveBeenCalled();
      expect(heldCalls).toBe(0);
    } finally {
      client.dispose();
      vi.useRealTimers();
    }
  });

  it("does not reload catalog, account, or credentials on connection controller events", async () => {
    let heldCalls = 0;
    const networkListeners = new Set<
      (state: "online" | "offline" | "unknown", path: "changed" | "reachable" | "same") => void
    >();
    const base = testPort({ held: true });
    const { client } = open(
      (options) => {
        const port = base.factory(options);
        return {
          ...port,
          credentials: {
            ...port.credentials,
            held: async (connection) => {
              heldCalls += 1;
              return port.credentials.held(connection);
            },
          },
        };
      },
      undefined,
      {
        lifecycle: {
          getSnapshot: () => ({ network: "online", visibility: "foreground" }),
          onNetworkChange: (listener) => {
            networkListeners.add(listener);
            return () => networkListeners.delete(listener);
          },
          onForeground: () => () => {},
          onBackground: () => () => {},
        },
      },
    );
    try {
      await client.initialize();
      await client.catalog.upsert(connectComputer(1));
      await client.openDeployment(serverId);
      await vi.waitFor(() =>
        expect(client.getSnapshot().selection.session?.connection.getSnapshot().phase).toBe(
          "ready",
        ),
      );

      const before = client.getSnapshot();
      let notifications = 0;
      const detach = client.subscribe(() => {
        notifications += 1;
      });
      const catalogLoadSpy = vi.spyOn(client.catalog, "load");
      const oauthStateSpy = vi.spyOn(client.oauth, "state");
      heldCalls = 0;

      // Trigger a path-change event on the live connection controller.
      for (const listener of networkListeners) listener("online", "changed");
      await settle();

      detach();
      expect(catalogLoadSpy).not.toHaveBeenCalled();
      expect(oauthStateSpy).not.toHaveBeenCalled();
      expect(heldCalls).toBe(0);
      expect(notifications).toBe(0);
      expect(client.getSnapshot()).toBe(before);
    } finally {
      client.dispose();
    }
  });

  it("keeps object identity for unchanged rows, selection, catalog, and account across publishes", async () => {
    const portOptions: { held: boolean; verification: HostEpochAgreement } = {
      held: true,
      verification: "unreachable",
    };
    const base = testPort(portOptions);
    const { client } = open(base.factory);
    try {
      await client.initialize();
      await client.catalog.upsert(connectComputer(1));
      await client.catalog.upsert(
        asInput(
          testDeploymentConnection({
            deploymentId: otherId,
            kind: "personal",
            name: "MacBook",
            route: { generation: 1, kind: "connect" },
          }),
        ),
      );
      await client.openDeployment(serverId);
      await vi.waitFor(() => expect(client.getSnapshot().selection.row?.status).toBe("offline"));

      const before = client.getSnapshot();
      const beforeOtherRow = before.rows.find((row) => row.deploymentId === otherId)!;

      // Identical cancelOpenComputer() does not allocate or notify.
      let notifications = 0;
      const detach = client.subscribe(() => {
        notifications += 1;
      });
      client.cancelOpenComputer();
      expect(notifications).toBe(0);
      expect(client.getSnapshot()).toBe(before);

      // Pending computer changes only pendingComputer; rows, selection, catalog, and account stay identical.
      client.openComputer(otherId);
      const withPending = client.getSnapshot();
      expect(withPending).not.toBe(before);
      expect(withPending.rows).toBe(before.rows);
      expect(withPending.selection).toBe(before.selection);
      expect(withPending.catalog).toBe(before.catalog);
      expect(withPending.account).toBe(before.account);
      client.cancelOpenComputer();

      // Bringing the selected deployment online changes only its row; the other row, catalog, and account keep identity.
      const beforeReconnect = client.getSnapshot();
      portOptions.verification = { capabilities: [], status: "compatible" };
      await client.retrySelection();
      await vi.waitFor(() => expect(client.getSnapshot().selection.row?.status).toBe("connected"));

      const after = client.getSnapshot();
      const afterOtherRow = after.rows.find((row) => row.deploymentId === otherId)!;
      expect(afterOtherRow).toBe(beforeOtherRow);
      expect(after.catalog).toBe(beforeReconnect.catalog);
      expect(after.account).toBe(beforeReconnect.account);
      detach();
    } finally {
      client.dispose();
    }
  });

  it("caps offline retry backoff at 60 s and resets immediately on retry, foreground, and network return", async () => {
    vi.useFakeTimers();
    const randomSpy = vi.spyOn(Math, "random").mockReturnValue(1);
    let network: "online" | "offline" | "unknown" = "offline";
    let visibility: "foreground" | "background" = "foreground";
    const networkListeners = new Set<
      (state: "online" | "offline" | "unknown", path: "changed" | "reachable" | "same") => void
    >();
    const foregroundListeners = new Set<() => void>();
    const backgroundListeners = new Set<() => void>();
    let verifyCalls = 0;
    const portOptions: { held: boolean; verification: HostEpochAgreement } = {
      held: true,
      verification: "unreachable",
    };
    const base = testPort(portOptions);
    const { client } = open(
      (options) => {
        const port = base.factory(options);
        return {
          ...port,
          verifyEpoch: async (resolved, connection, verifyOptions) => {
            verifyCalls += 1;
            return port.verifyEpoch(resolved, connection, verifyOptions);
          },
        };
      },
      undefined,
      {
        lifecycle: {
          getSnapshot: () => ({ network, visibility }),
          onNetworkChange: (listener) => {
            networkListeners.add(listener);
            return () => networkListeners.delete(listener);
          },
          onForeground: (listener) => {
            foregroundListeners.add(listener);
            return () => foregroundListeners.delete(listener);
          },
          onBackground: (listener) => {
            backgroundListeners.add(listener);
            return () => backgroundListeners.delete(listener);
          },
        },
      },
    );
    try {
      await client.initialize();
      await client.catalog.upsert(connectComputer(1));
      await client.openDeployment(serverId);
      await vi.advanceTimersByTimeAsync(0);
      expect(verifyCalls).toBe(1);

      // Exponential backoff with random() = 1: 1.5s, 3s, 6s, 12s, 24s, 48s, 60s (capped).
      const expectedDelays = [1_500, 3_000, 6_000, 12_000, 24_000, 48_000, 60_000, 60_000];
      for (const expectedDelay of expectedDelays) {
        const before = verifyCalls;
        await vi.advanceTimersByTimeAsync(expectedDelay - 1);
        expect(verifyCalls).toBe(before);
        await vi.advanceTimersByTimeAsync(1);
        expect(verifyCalls).toBe(before + 1);
      }

      // Explicit retry attempts immediately and resets backoff back to 1.5 s.
      const connection = client.getSnapshot().selection.session!.connection;
      const beforeExplicit = verifyCalls;
      connection.retry();
      await vi.advanceTimersByTimeAsync(0);
      expect(verifyCalls).toBe(beforeExplicit + 1);
      await vi.advanceTimersByTimeAsync(1_499);
      expect(verifyCalls).toBe(beforeExplicit + 1);
      await vi.advanceTimersByTimeAsync(1);
      expect(verifyCalls).toBe(beforeExplicit + 2);

      // Background then foreground attempts immediately and resets backoff back to 1.5 s.
      visibility = "background";
      for (const listener of backgroundListeners) listener();
      await vi.advanceTimersByTimeAsync(5_000);
      const beforeForeground = verifyCalls;
      visibility = "foreground";
      for (const listener of foregroundListeners) listener();
      await vi.advanceTimersByTimeAsync(0);
      expect(verifyCalls).toBe(beforeForeground + 1);
      await vi.advanceTimersByTimeAsync(1_499);
      expect(verifyCalls).toBe(beforeForeground + 1);
      await vi.advanceTimersByTimeAsync(1);
      expect(verifyCalls).toBe(beforeForeground + 2);

      // OS network returning online attempts immediately and resets backoff.
      const beforeOnline = verifyCalls;
      network = "online";
      for (const listener of networkListeners) listener("online", "reachable");
      await vi.advanceTimersByTimeAsync(0);
      expect(verifyCalls).toBe(beforeOnline + 1);

      // Stale OS "offline" flag does not block attempting or admitting a live connection.
      network = "offline";
      for (const listener of networkListeners) listener("offline", "same");
      portOptions.verification = { capabilities: [], status: "compatible" };
      connection.retry();
      await vi.advanceTimersByTimeAsync(10);
      expect(connection.getSnapshot().phase).toBe("ready");
      expect(connection.getSnapshot().network).toBe("online");
    } finally {
      randomSpy.mockRestore();
      client.dispose();
      vi.useRealTimers();
    }
  });
});

describe("mobile offline attachment", () => {
  const message = (threadId: ThreadId, id: string) => ({
    type: "thread.sendMessage" as const,
    threadId,
    content: [{ type: "text" as const, text: id }],
    delivery: "queue" as const,
    idempotencyKey: id,
  });

  it("sends a pre-upgrade reply and queue after a new Host session", async () => {
    const { client, selection, verifyEpoch, threadId, deploymentId, files } = await fixture(
      true,
      true,
      undefined,
      "session",
    );
    await client.waitForInitialShell();
    const old = selection().hostClient!;
    const { authorityKey, viewerId, loginId } = old.connection.getSnapshot().scope!;
    const saved = { authorityKey, deploymentId, viewerId, loginId };
    const key = JSON.stringify([authorityKey, deploymentId, viewerId, loginId, null]);
    const { drafts } = client;
    await drafts.writeDraft(deploymentId, viewerId, threadId, "reply");
    const revision = threadDraftRevision(drafts.readDraft(deploymentId, viewerId, threadId))!;
    await drafts.bindSend(saved, threadId, revision);
    const folder = "/private/message-outbox";
    await files.ensureDirectory(folder);
    // Write the shipped record format independently of the current scope builder.
    await files.writeFileAtomic(
      `${folder}/message-outbox-v1-${messageStorageFingerprint(key)}.json`,
      JSON.stringify({
        version: 1,
        scope: key,
        entries: [
          {
            command: message(threadId, "queued"),
            localId: "queued",
            createdAt: new Date().toISOString(),
            order: 1,
            attempted: false,
            phase: "waiting",
          },
        ],
      }),
    );
    const previousSession = old.getSnapshot().sessionId;
    await client.retrySelection();
    await vi.waitFor(() => expect(selection().hostClient).not.toBeNull());
    const host = selection().hostClient!;
    const outbox = hostMessageOutbox(host)!;
    const dispatch = vi.spyOn(host, "dispatch");
    await vi.waitFor(() =>
      expect(outbox.getSnapshot().messages).toMatchObject([{ localId: "queued" }]),
    );
    await outbox.enqueue(message(threadId, "offline"));
    expect(dispatch).not.toHaveBeenCalled();
    verifyEpoch.mockResolvedValue({ status: "compatible", capabilities: [] });
    host.connection.retry();
    await vi.waitFor(() => expect(host.connection.getSnapshot().phase).toBe("ready"));
    expect(host.getSnapshot().sessionId).not.toBe(previousSession);
    const scope = host.connection.getSnapshot().scope!;
    const reply = await enqueueDraft(outbox, scope, message(threadId, "reply"), {
      target: threadId,
      revision,
      assertCurrent: () => expect(clientScopeKey(host.connection.getSnapshot().scope)).toBe(key),
      bindDraft: () => drafts.bindSend(scope, threadId, revision),
    });
    await vi.waitFor(() => expect(outbox.getSnapshot().messages).toEqual([]));
    expect(
      dispatch.mock.calls.map(
        ([command]) => command.type === "thread.sendMessage" && command.idempotencyKey,
      ),
    ).toEqual(["queued", "offline", reply]);
  });

  it("shows what waited before the Opensteer moved, and sends it only when asked", async () => {
    const { client, selection, verifyEpoch, threadId, deploymentId, files } = await fixture();
    await client.waitForInitialShell();
    const { viewerId } = selection().hostClient!.connection.getSnapshot().scope!;
    const folder = "/private/message-outbox";
    await files.ensureDirectory(folder);
    const write = async (viewer: string, id: string) => {
      const key = JSON.stringify([
        JSON.stringify(["the Home before the move", "its key"]),
        deploymentId,
        viewer,
        "login",
        null,
      ]);
      const path = `${folder}/message-outbox-v1-${messageStorageFingerprint(key)}.json`;
      const entry = {
        command: message(threadId, id),
        localId: id,
        createdAt: new Date().toISOString(),
        order: 1,
        attempted: true,
        uncertain: true,
        phase: "waiting",
      };
      await files.writeFileAtomic(
        path,
        JSON.stringify({ version: 1, scope: key, entries: [entry] }),
      );
      return path;
    };
    const mine = await write(viewerId, "mine");
    const theirs = await write("someone else", "theirs");
    await client.retrySelection();
    await vi.waitFor(() => expect(selection().hostClient).not.toBeNull());
    const host = selection().hostClient!;
    const outbox = hostMessageOutbox(host)!;
    const dispatch = vi.spyOn(host, "dispatch");
    verifyEpoch.mockResolvedValue({ status: "compatible", capabilities: [] });
    host.connection.retry();
    await vi.waitFor(() => expect(host.connection.getSnapshot().phase).toBe("ready"));
    await vi.waitFor(() =>
      expect(outbox.getSnapshot().messages).toMatchObject([
        { localId: "mine", phase: "rejected", rejection: { code: "unconfirmed" } },
      ]),
    );
    expect(dispatch).not.toHaveBeenCalled();
    expect(await files.readFile(mine, 1024 * 1024)).toBeNull();
    expect(await files.readFile(theirs, 1024 * 1024)).not.toBeNull();
    await outbox.retry("mine");
    await vi.waitFor(() => expect(outbox.getSnapshot().messages).toEqual([]));
    expect(dispatch).toHaveBeenCalledOnce();
  });

  it("lets go of a start's files where the draft it was written in keeps them", async () => {
    const { client, deploymentId, forgetMessageFiles, selection } = await fixture();
    await client.waitForInitialShell();
    const host = selection().hostClient!;
    const outbox = hostMessageOutbox(host)!;
    const { viewerId: userId } = host.connection.getSnapshot().scope!;
    for (const chat of [false, true]) {
      const id = `start-${chat}`;
      await outbox.enqueue(
        {
          type: "thread.start",
          environmentId: createId("environment"),
          content: [{ type: "text", text: "Hello" }],
          ...(chat ? { chat } : {}),
          idempotencyKey: id,
        },
        { localAttachmentUris: [`file:///${id}.draft`] },
      );
      await outbox.discard(id);
    }
    expect(forgetMessageFiles.mock.calls).toEqual([
      [{ deploymentId, draftId: "home", kind: "new-task", userId }, ["file:///start-false.draft"]],
      [
        { deploymentId, draftId: "manager", kind: "new-task", userId },
        ["file:///start-true.draft"],
      ],
    ]);
  });

  it.each(["connection", "sidebar", "open"] as const)(
    "rebuilds after access lost on %s retry",
    async (retry) => {
      const {
        client,
        selection,
        verifyEpoch,
        openWebSocket,
        threadId,
        deploymentId,
        clearPhoneBrowser,
      } = await fixture();
      verifyEpoch.mockResolvedValue({ status: "compatible", capabilities: [] });
      const connection = selection().session!.connection;
      connection.retry();
      await vi.waitFor(() => expect(connection.getSnapshot().phase).toBe("ready"));
      const old = selection().hostClient!;
      expect(clearPhoneBrowser).not.toHaveBeenCalled();
      openWebSocket.mock.results.at(-1)!.value.emit("close", { code: 4403 });
      await vi.waitFor(() => expect(connection.getSnapshot().issue?.code).toBe("access-lost"));
      expect(clearPhoneBrowser).toHaveBeenCalledWith(deploymentId);
      expect(selection().hostClient).toBeNull();
      expect(connection.getSnapshot().scope).toBeNull();
      if (retry === "connection") connection.retry();
      else if (retry === "sidebar") await client.retrySelection();
      else await client.openDeployment(deploymentId);
      await vi.waitFor(() =>
        expect(selection().session!.connection.getSnapshot().phase).toBe("ready"),
      );
      const fresh = selection().hostClient!;
      expect(fresh).not.toBeNull();
      expect(fresh).not.toBe(old);
      expect(fresh.connection.getSnapshot().scope).not.toBeNull();
      const dispatch = vi.spyOn(fresh, "dispatch");
      const outbox = hostMessageOutbox(fresh)!;
      await outbox.enqueue(message(threadId, "restored"));
      await vi.waitFor(() => expect(outbox.getSnapshot().messages).toEqual([]));
      expect(dispatch).toHaveBeenCalledOnce();
    },
  );

  it("keeps a refused login hidden offline across a failed wipe and restart", async () => {
    const first = await fixture();
    const { files, deploymentId } = first;
    first.verifyEpoch.mockResolvedValue({ status: "compatible", capabilities: [] });
    const connection = first.selection().session!.connection;
    connection.retry();
    await vi.waitFor(() => expect(connection.getSnapshot().phase).toBe("ready"));
    const write = files.writeFileAtomic.bind(files);
    const remove = files.removeFile.bind(files);
    const blocked = new Error("Checkpoint storage unavailable");
    const writes = vi.spyOn(files, "writeFileAtomic").mockImplementation(async (path, content) => {
      if (path.startsWith("/checkpoints/")) throw blocked;
      return write(path, content);
    });
    const removals = vi.spyOn(files, "removeFile").mockImplementation(async (path) => {
      if (path.startsWith("/checkpoints/")) throw blocked;
      return remove(path);
    });
    first.openWebSocket.mock.results.at(-1)!.value.emit("close", { code: 4403 });
    await vi.waitFor(() => expect(connection.getSnapshot().issue?.code).toBe("access-lost"));
    expect(first.selection().hostClient).toBeNull();
    expect(await first.cache.latestShell(deploymentId)).toBeNull();
    first.client.dispose();
    const marker = denialPath(deploymentId);
    writes.mockClear();
    const next = await fixture(false, true, undefined, undefined, undefined, files);
    await next.client.waitForInitialShell();
    expect(next.selection().hostClient).toBeNull();
    expect(next.attached.at(-1)!.getSnapshot().tasks).toBeNull();
    expect(await next.cache.latestShell(deploymentId)).toBeNull();
    expect(files.text(marker)).toBe("");
    expect(writes).toHaveBeenCalledWith("/checkpoints/fences.json", expect.any(String));
    writes.mockClear();
    await next.client.foregrounded();
    expect(writes).toHaveBeenCalledWith("/checkpoints/fences.json", expect.any(String));
    expect(files.text(marker)).toBe("");
    writes.mockRestore();
    removals.mockRestore();
    await next.client.foregrounded();
    expect(files.text(marker)).toBeNull();
    expect(await next.cache.latestShell(deploymentId)).toBeNull();
    next.verifyEpoch.mockResolvedValue({ status: "compatible", capabilities: [] });
    next.selection().session!.connection.retry();
    await vi.waitFor(() =>
      expect(next.selection().session!.connection.getSnapshot().phase).toBe("ready"),
    );
    (next.selection().hostClient as HttpHostClient).flushSavedState();
    await vi.waitFor(async () => expect(await next.cache.latestShell(deploymentId)).not.toBeNull());
  });

  /** A phone that listed its tabs from the Home, then was killed; and its files. */
  async function usedPhone() {
    const first = await fixture();
    first.verifyEpoch.mockResolvedValue({ status: "compatible", capabilities: [] });
    first.selection().session!.connection.retry();
    const host = () => first.selection().hostClient as HttpHostClient;
    await vi.waitFor(() => expect(host()?.getSnapshot().tabs.complete).toBe(true));
    const { rows, strip } = host().getSnapshot().tabs;
    const ordered = strip.ordered.filter((id) => rows.get(id)!.profile !== null);
    const { user } = host().getSnapshot();
    host().flushSavedState();
    await vi.waitFor(async () => expect(await savedTabs(first.files)).toHaveLength(1));
    first.client.dispose();
    return { files: first.files, ordered, userId: user!.id };
  }
  type Files = Awaited<ReturnType<typeof fixture>>["files"];
  /** The header of each saved list of tabs, which names whose it is. */
  const savedTabs = async (files: Files) =>
    (await files.listFiles("/checkpoints"))
      .map((name) => files.text(`/checkpoints/${name}`)!.split("\n")[0]!)
      .filter((header) => header.includes('\\"tabs\\"'));
  const restarted = (files: Files) => fixture(false, true, undefined, undefined, undefined, files);

  it("lists this phone's tabs after a restart that reaches no Home", async () => {
    const { files, ordered } = await usedPhone();
    const next = await restarted(files);
    await next.client.waitForInitialShell();
    const { tabs, user } = next.selection().hostClient!.getSnapshot();
    expect(user).not.toBeNull();
    expect(tabs.strip.ordered).toEqual(ordered);
    expect(next.fetch).not.toHaveBeenCalled();
    expect(next.openWebSocket).not.toHaveBeenCalled();
    // Kept under the checkpoint root, outside backups, and nowhere among the phone's documents.
    for (const name of await files.listFiles(files.root))
      expect(files.text(`${files.root}/${name}`)).not.toContain(ordered[0]);
  });

  it.each(["signs out", "removes the Home"] as const)(
    "erases its tabs when the person %s, though one was closed as they did",
    async (how) => {
      const { files, ordered } = await usedPhone();
      const next = await restarted(files);
      await next.client.waitForInitialShell();
      const host = next.selection().hostClient as HttpHostClient;
      const write = files.writeFileAtomic.bind(files);
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      vi.spyOn(files, "writeFileAtomic").mockImplementation(async (path, content) => {
        if (path.startsWith("/checkpoints/") && !path.endsWith("fences.json")) {
          entered.resolve();
          await release.promise;
        }
        return write(path, content);
      });
      const tabs = host.getSnapshot().tabs;
      tabs.updateDeviceTabs((d) => d.close(tabs.get(ordered[0]!)!));
      host.flushSavedState();
      await entered.promise;
      const leaving =
        how === "signs out"
          ? next.client.signOut(next.deploymentId)
          : next.client.remove(next.deploymentId);
      // The phone can't reach the Home to end the session there; here it ends all the same.
      tabs.updateDeviceTabs((d) => d.close(tabs.get(ordered[1]!)!));
      host.flushSavedState();
      release.resolve();
      await leaving.catch(() => undefined);
      await vi.waitFor(async () => expect(await savedTabs(files)).toEqual([]));
      next.client.dispose();
      const after = await restarted(files);
      await after.client.waitForInitialShell();
      expect(await savedTabs(files)).toEqual([]);
      expect(after.attached.at(-1)?.getSnapshot().tabs.rows.size ?? 0).toBe(0);
    },
  );

  it("shows nobody the tabs of the person before them", async () => {
    const { files, userId } = await usedPhone();
    const next = await restarted(files);
    await next.client.waitForInitialShell();
    const host = next.selection().hostClient!;
    expect(host.getSnapshot().tabs.rows.size).toBeGreaterThan(0);
    const other = createId("user");
    const shell = next.home.client.scopedShell.bind(next.home.client);
    vi.spyOn(next.home.client, "scopedShell").mockImplementation((through) => {
      const cut = shell(through)!;
      return {
        ...cut,
        viewerId: other,
        session: { ...cut.session!, user: { ...cut.session!.user, id: other } },
      };
    });
    next.home.publish("999999");
    const seen: { user: string | undefined; tabs: number }[] = [];
    host.subscribe(() => {
      const { tabs, user } = host.getSnapshot();
      seen.push({ user: user?.id, tabs: tabs.rows.size });
    });
    next.verifyEpoch.mockResolvedValue({ status: "compatible", capabilities: [] });
    host.connection.retry();
    await vi.waitFor(() => expect(host.getSnapshot().user?.id).toBe(other));
    const arrived = seen.find(({ user }) => user === other);
    expect(arrived?.tabs).toBe(0);
    await vi.waitFor(async () =>
      expect((await savedTabs(files)).some((header) => header.includes(userId))).toBe(false),
    );
  });

  it("keeps an offline client hidden during a slow sign-out even on reconnect", async () => {
    const { client, selection, verifyEpoch, fetch, openWebSocket, threadId, deploymentId } =
      await fixture();
    await client.waitForInitialShell();
    const old = selection().hostClient!;
    const connection = old.connection;
    await hostMessageOutbox(old)!.enqueue(message(threadId, "waiting"));
    verifyEpoch.mockResolvedValue({ status: "compatible", capabilities: [] });
    const pending = deferred<Response>();
    fetch.mockImplementationOnce(() => pending.promise);
    const signingOut = client.signOut(deploymentId);
    expect(connection.getSnapshot().scope).toBeNull();
    try {
      await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
      connection.retry();
      await vi.waitFor(() => expect(connection.getSnapshot().trying).toBe(false));
      expect(connection.getSnapshot().phase).not.toBe("ready");
      expect(connection.getSnapshot().scope).toBeNull();
      expect(selection().hostClient).toBeNull();
      expect(openWebSocket).not.toHaveBeenCalled();
    } finally {
      pending.resolve(Response.json({ ok: true, data: { sessions: [] } }));
      await signingOut;
    }
  });

  it("withholds native tab previews, cached assets and avatars until verification", async () => {
    const { client, selection, verifyEpoch } = await fixture();
    await client.waitForInitialShell();
    const host = selection().hostClient!;
    expect(host.getSnapshot().user!.image).toBeNull();
    const preview = () => host.tabPreviewSource!("tab", { ref: "image", width: 100, height: 100 });
    expect(preview()).toBeNull();
    const id = host.getSnapshot().deploymentId!;
    host.assetUrls!.seed(id, null, "/photo.png", "preview", {
      status: "ok",
      url: "/media/token/photo.png",
      width: 10,
      height: 10,
      revision: "1",
      mediaType: "image/png",
      expiresAt: new Date(Date.now() + 3600000).toISOString(),
    });
    const image = () => host.assetUrls!.image(id, null, "/photo.png", "preview");
    await expect(image()).rejects.toMatchObject({ code: "unreachable" });
    verifyEpoch.mockResolvedValue({ status: "compatible", capabilities: [] });
    host.connection.retry();
    await vi.waitFor(() => expect(host.connection.getSnapshot().phase).toBe("ready"));
    expect(host.getSnapshot().user!.image).toBe("https://route.example.com/avatar");
    expect(preview()?.headers).toEqual({ Authorization: "Bearer local-login" });
    await expect(image()).resolves.toMatchObject({
      source: expect.stringContaining("/media/token/photo.png"),
    });
  });

  it("resumes checkpointing after a refused sign-out", async () => {
    const { client, selection, verifyEpoch, deploymentId, cache } = await fixture();
    verifyEpoch.mockResolvedValue({ status: "compatible", capabilities: [] });
    selection().session!.connection.retry();
    await vi.waitFor(() =>
      expect(selection().session?.connection.getSnapshot().phase).toBe("ready"),
    );
    const old = selection().hostClient!;
    vi.spyOn(old, "dispatch").mockRejectedValueOnce(new Error("revocation refused"));
    await expect(client.signOut(deploymentId)).rejects.toThrow("revocation refused");
    await vi.waitFor(() =>
      expect(selection().session?.connection.getSnapshot().phase).toBe("ready"),
    );
    const fresh = selection().hostClient as HttpHostClient;
    fresh.flushSavedState();
    await vi.waitFor(async () => expect(await cache.latestShell(deploymentId)).not.toBeNull());
    expect(fresh).not.toBe(old);
  });

  it("rebuilds a verified route on retry after a credential write fails", async () => {
    const { client, selection, verifyEpoch, deploymentId, records, attached } = await fixture();
    verifyEpoch.mockResolvedValue({ status: "compatible", capabilities: [] });
    selection().session!.connection.retry();
    await vi.waitFor(() =>
      expect(selection().session?.connection.getSnapshot().phase).toBe("ready"),
    );
    const old = selection().hostClient!;
    vi.spyOn(records, "write").mockRejectedValueOnce(new Error("disk full"));
    await expect(client.sessions.save({ ...personalSession(), deploymentId })).rejects.toThrow();
    old.connection.retry();
    await vi.waitFor(() => expect(attached).toHaveLength(2));
    await vi.waitFor(() =>
      expect(selection().session?.connection.getSnapshot().phase).toBe("ready"),
    );
    expect(selection().hostClient).not.toBe(old);
  });

  it("reloads the previous outbox offline and delivers only after matching admission", async () => {
    const { client, selection, verifyEpoch, threadId, fetch } = await fixture();
    await client.waitForInitialShell();
    const old = selection().hostClient!;
    const savedScope = old.connection.getSnapshot().scope!;
    expect(savedScope).toMatchObject({
      viewerId: old.getSnapshot().user!.id,
      loginId: "saved-login",
    });
    await hostMessageOutbox(old)!.enqueue({
      type: "thread.sendMessage",
      threadId,
      content: [{ type: "text", text: "Saved offline" }],
      delivery: "queue",
      idempotencyKey: "saved-offline",
    });
    await client.retrySelection();
    await vi.waitFor(() =>
      expect(selection().hostClient?.connection.getSnapshot().scope).toEqual(savedScope),
    );
    const next = selection().hostClient!;
    expect(next).not.toBe(old);
    const outbox = hostMessageOutbox(next)!;
    await vi.waitFor(() =>
      expect(outbox.getSnapshot().messages).toMatchObject([
        { localId: "saved-offline", attempted: false },
      ]),
    );
    expect(fetch).not.toHaveBeenCalled();
    const dispatch = vi.spyOn(next, "dispatch");
    verifyEpoch.mockResolvedValue({ status: "compatible", capabilities: [] });
    next.connection.retry();
    await vi.waitFor(() =>
      expect(dispatch).toHaveBeenCalledWith(
        expect.objectContaining({ idempotencyKey: "saved-offline" }),
        expect.objectContaining({ expectedLogin: savedScope }),
      ),
    );
    expect(next.connection.getSnapshot().phase).toBe("ready");
    expect(next.connection.getSnapshot().scope).toEqual(savedScope);
    await vi.waitFor(() => expect(outbox.getSnapshot().messages).toEqual([]));
  });

  it("withdraws the provisional scope as soon as sign-out starts", async () => {
    const { client, selection, deploymentId } = await fixture();
    await client.waitForInitialShell();
    const host = selection().hostClient!;
    expect(host.connection.getSnapshot().scope).not.toBeNull();
    const signingOut = client.signOut(deploymentId);
    expect(host.connection.getSnapshot().scope).toBeNull();
    expect(selection().hostClient).toBeNull();
    await expect(signingOut).rejects.toMatchObject({ code: "unreachable" });
  });

  it.each(["viewer", "login", "account login"] as const)(
    "keeps provisional messages private with a different %s",
    async (difference) => {
      const { client, selection, verifyEpoch, threadId, files, viewLoginId, fetch } = await fixture(
        true,
        true,
        undefined,
        difference === "viewer" ? "viewer" : undefined,
        difference === "account login"
          ? { issuer: accountOrigin, subject: accountSubject }
          : undefined,
      );
      await client.waitForInitialShell();
      const host = selection().hostClient!;
      const scope = host.connection.getSnapshot().scope;
      expect(scope).not.toBeNull();
      const outbox = hostMessageOutbox(host)!;
      const dispatch = vi.spyOn(host, "dispatch");
      await outbox.enqueue({
        type: "thread.sendMessage",
        threadId,
        content: [{ type: "text", text: "private" }],
        delivery: "queue",
        idempotencyKey: "private",
      });
      expect(outbox.getSnapshot().messages).toHaveLength(1);
      expect(dispatch).not.toHaveBeenCalled();
      verifyEpoch.mockResolvedValue({ status: "compatible", capabilities: [] });
      if (difference === "viewer") host.connection.retry();
      else {
        if (difference === "login") viewLoginId.mockResolvedValue("new-login");
        else vi.spyOn(client.oauth, "accountViewLoginId").mockReturnValue("new-account-login");
        await client.retrySelection();
      }
      const next = selection().hostClient!;
      const nextOutbox = hostMessageOutbox(next)!;
      await vi.waitFor(() => expect(next.connection.getSnapshot().phase).toBe("ready"));
      await vi.waitFor(() => expect(nextOutbox.getSnapshot().loading).toBe(false));
      expect(next.connection.getSnapshot().scope).not.toBeNull();
      expect(next.connection.getSnapshot().scope).not.toEqual(scope);
      expect(nextOutbox.getSnapshot().messages).toEqual([]);
      expect(dispatch).not.toHaveBeenCalled();
      expect(fetch.mock.calls.some(([url]) => String(url).includes("commands.dispatch"))).toBe(
        false,
      );
      const storage = createMessageOutboxStorage({
        read: async (key) => {
          const bytes = await files.readFile(`/private/message-outbox/${key}.json`, 1024 * 1024);
          return bytes && new TextDecoder().decode(bytes);
        },
        write: async () => {},
        remove: async () => {},
      });
      expect(await storage.load(scope!)).toMatchObject([{ localId: "private", attempted: false }]);
    },
  );

  it("releases the splash without any shell or network wait when no credential applies", async () => {
    const port = testPort({ held: false });
    const probe = deferred<HostEpochAgreement>();
    const { client } = open((options) => ({
      ...port.factory(options),
      verifyEpoch: () => probe.promise,
    }));
    try {
      await client.catalog.upsertAndSelect(connectComputer(1));
      await client.initialize();
      vi.useFakeTimers();
      await client.waitForInitialShell();
      expect(port.attached).toHaveLength(0);
    } finally {
      probe.resolve("unreachable");
      client.dispose();
      vi.useRealTimers();
    }
  });

  it.each([true, false])(
    "waits for the first shell read before showing Home (saved=%s)",
    async (saved) => {
      const read = deferred<void>();
      const { client, selection, reads } = await fixture(saved, true, read.promise);
      vi.useFakeTimers();
      try {
        const ready = vi.fn();
        const splash = client.waitForInitialShell().then(ready);
        await vi.advanceTimersByTimeAsync(10);
        expect(ready).not.toHaveBeenCalled();
        expect(selection().hostClient).toBeNull();
        read.resolve();
        await splash;
        expect(reads).toHaveBeenCalledOnce();
        expect(Boolean(selection().hostClient?.getSnapshot().user)).toBe(saved);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("releases the splash at 150 ms without cancelling a late shell", async () => {
    const read = deferred<void>();
    const { client, selection } = await fixture(true, true, read.promise);
    vi.useFakeTimers();
    try {
      const ready = vi.fn();
      void client.waitForInitialShell().then(ready);
      await vi.advanceTimersByTimeAsync(149);
      expect(ready).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(ready).toHaveBeenCalledOnce();
      expect(selection().hostClient).toBeNull();
    } finally {
      vi.useRealTimers();
    }
    read.resolve();
    await vi.waitFor(() => expect(selection().hostClient).not.toBeNull());
  });

  it.each(["sign out", "deselect"])("does not publish a late shell after %s", async (trigger) => {
    const read = deferred<void>();
    const { client, selection, deploymentId } = await fixture(true, true, read.promise);
    const shown: HostClient[] = [];
    client.subscribe(() => {
      const host = selection().hostClient;
      if (host) shown.push(host);
    });
    if (trigger === "sign out") await client.markRemoved(deploymentId);
    else await client.deselect();
    read.resolve();
    await settle();
    expect(shown).toEqual([]);
    expect(selection().hostClient).toBeNull();
  });

  it("restores saved tasks and a transcript before any credential leaves, then opens the same client on retry", async () => {
    const {
      selection,
      attached,
      authorization,
      fetch,
      openWebSocket,
      verifyEpoch,
      threadId,
      deploymentId,
    } = await fixture();
    await vi.waitFor(() =>
      expect(selection().hostClient?.getSnapshot().tasks?.entries.length).toBeGreaterThan(0),
    );
    const host = selection().hostClient!;
    expect(host).toBeInstanceOf(HttpHostClient);
    expect(host.getSnapshot().session).toBe("authenticated");
    expect(host.connection.getSnapshot().phase).not.toBe("ready");
    host.activateThread(threadId);
    const transcript = host.getThreadTranscript(threadId)!;
    await vi.waitFor(() => expect(transcript.getSnapshot().entries.length).toBeGreaterThan(0));
    expect(transcript.getSnapshot().synchronized).toBe(false);
    const binding = getMobileMediaHost(host)!;
    const network = createHostNetwork({ ...binding, fetch, openWebSocket });
    const unreachable = { code: "unreachable", retryable: true };
    await expect(network.fetch(binding.origin)).rejects.toMatchObject(unreachable);
    expect(() => network.webSocketFactory(binding.origin.replace("https:", "wss:"))).toThrowError(
      expect.objectContaining(unreachable),
    );
    await expect(phoneEnrollmentHost(host, deploymentId)).rejects.toMatchObject(unreachable);
    await expect(host.rpc["sessions.list"]({})).resolves.toMatchObject({
      ok: false,
      error: { reason: "transport-unreachable", retryable: true },
    });
    expect(authorization).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(openWebSocket).not.toHaveBeenCalled();
    verifyEpoch.mockResolvedValue({ status: "compatible", capabilities: [] });
    host.connection.retry();
    await vi.waitFor(() => expect(host.connection.getSnapshot().phase).toBe("ready"));
    expect(verifyEpoch.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(openWebSocket).toHaveBeenCalledWith(expect.any(String), {
      Authorization: "Bearer local-login",
    });
    expect(selection().hostClient).toBe(host);
    expect(attached).toHaveLength(1);
  });

  it.each(["host-too-old", "client-too-old", "identity-mismatch"] as const)(
    "retains the saved shell on disk only for an update after %s",
    async (verdict) => {
      const { selection, verifyEpoch, cache, deploymentId, authorization, clearPhoneBrowser } =
        await fixture();
      await vi.waitFor(() => expect(selection().hostClient).not.toBeNull());
      const old = selection().hostClient!;
      const atClear: (HostClient | null)[] = [];
      const remove = cache.removeDeployment.bind(cache);
      vi.spyOn(cache, "removeDeployment").mockImplementation(async (id) => {
        atClear.push(selection().hostClient);
        return remove(id);
      });
      verifyEpoch.mockResolvedValue(verdict);
      selection().session!.connection.retry();
      await vi.waitFor(() => expect(selection().row?.verification).toBe(verdict));
      expect(selection().hostClient).toBeNull();
      expect(authorization).not.toHaveBeenCalled();
      expect(old.connection.getSnapshot().scope).toBeNull();
      const shell = await cache.latestShell(deploymentId);
      expect(shell === null).toBe(verdict === "identity-mismatch");
      expect(atClear).toEqual(verdict === "identity-mismatch" ? [null] : []);
      expect(clearPhoneBrowser.mock.calls).toEqual(
        verdict === "identity-mismatch" ? [[deploymentId]] : [],
      );
    },
  );

  it("keeps a first connection without a saved shell behind the gate until verified", async () => {
    const { selection, attached, verifyEpoch, authorization } = await fixture(false);
    expect(attached).toHaveLength(1);
    expect(selection().hostClient).toBeNull();
    expect(authorization).not.toHaveBeenCalled();
    verifyEpoch.mockResolvedValue({ status: "compatible", capabilities: [] });
    selection().session!.connection.retry();
    await vi.waitFor(() => expect(selection().hostClient).toBe(attached[0]));
  });

  it("replaces a local-only client on the first route and restores it when the route disappears", async () => {
    const {
      client,
      selection,
      computer,
      fetch,
      openWebSocket,
      verifyEpoch,
      authorization,
      deploymentId,
    } = await fixture(true, false);
    await vi.waitFor(() => expect(selection().hostClient).not.toBeNull());
    const offline = selection().hostClient!;
    expect(getMobileMediaHost(offline)).toBeNull();
    await expect(phoneEnrollmentHost(offline, deploymentId)).rejects.toThrow("Open the Opensteer");
    await expect(offline.rpc["sessions.list"]({})).resolves.toMatchObject({
      ok: false,
      error: { reason: "transport-unreachable", retryable: true },
    });
    expect(verifyEpoch).not.toHaveBeenCalled();
    expect(authorization).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(openWebSocket).not.toHaveBeenCalled();
    const first = offline.getSnapshot().tasks!.entries[0]!.thread.id;
    verifyEpoch.mockResolvedValue({ status: "compatible", capabilities: [] });
    await client.catalog.upsert(computer(true));
    await vi.waitFor(() =>
      expect(selection().session?.connection.getSnapshot().phase).toBe("ready"),
    );
    const online = selection().hostClient!;
    expect(online).not.toBe(offline);
    expect(getMobileMediaHost(online)).not.toBeNull();
    await client.catalog.upsert(computer(false));
    await vi.waitFor(() => {
      const restored = selection().hostClient;
      expect(restored).not.toBe(online);
      expect(restored?.getSnapshot().tasks?.entries[0]?.thread.id).toBe(first);
      expect(getMobileMediaHost(restored!)).toBeNull();
      expect(restored?.connection.getSnapshot().phase).not.toBe("ready");
    });
  });
});

describe("mobile verification boundary", () => {
  it.each(["host-too-old", "client-too-old", "identity-mismatch"] as const)(
    "disposes on %s and only erases a mismatched identity, including re-verification",
    async (refusal) => {
      for (const revalidate of [false, true]) {
        const options: { held: boolean; verification: HostEpochAgreement } = {
          held: true,
          verification: revalidate ? { status: "compatible", capabilities: [] } : refusal,
        };
        const port = testPort(options);
        const { client, privateFiles } = open(port.factory);
        const mark = vi.spyOn(privateFiles, "writeFileExclusive");
        try {
          await client.catalog.upsertAndSelect(connectComputer(1));
          await client.initialize();
          await client.select(serverId);
          if (revalidate) {
            options.verification = refusal;
            const read = port.capabilityReaders[0];
            if (typeof read !== "function") throw new Error("Expected a capability reader");
            await expect(read({ revalidate: true })).rejects.toMatchObject({ reason: refusal });
          }
          expect(mark.mock.calls.filter(([path]) => path === denialPath(serverId))).toHaveLength(
            refusal === "identity-mismatch" ? 1 : 0,
          );
          expect(port.disposed).toEqual([serverId]);
          expect(port.streamCleared).toEqual(refusal === "identity-mismatch" ? [serverId] : []);
          expect(client.getSnapshot().selection.hostClient).toBeNull();
          expect(client.getSnapshot().selection.row?.verification).toBe(refusal);
        } finally {
          client.dispose();
        }
      }
    },
  );

  it("keeps a verified route's authorization and socket through an unreachable recheck", async () => {
    let gate: Parameters<MobileHostPort["attach"]>[0]["authorization"] | undefined;
    const options = {
      held: true,
      verification: { status: "compatible", capabilities: [] } as HostEpochAgreement,
      configureClient: (
        _host: MockHostClient,
        authorization: Parameters<MobileHostPort["attach"]>[0]["authorization"],
      ) => {
        gate = authorization;
      },
    };
    const port = testPort(options);
    const { client } = open(port.factory);
    try {
      await client.catalog.upsertAndSelect(connectComputer(1));
      await client.initialize();
      await client.select(serverId);
      const read = port.capabilityReaders[0];
      if (typeof read !== "function") throw new Error("Expected a capability reader");
      expect(await gate!.current()).toBe("Bearer test");
      expect(gate!.cached()).toBe("Bearer test");
      const host = client.getSnapshot().selection.hostClient!;
      await vi.waitFor(() => expect(host.connection.getSnapshot().phase).toBe("ready"));
      const readyRevision = host.connection.getSnapshot().readyRevision;
      options.verification = "unreachable";
      // A Host that did not answer has said nothing: its identity is as proven as it was.
      await expect(read({ revalidate: true })).rejects.toMatchObject({ reason: "unreachable" });
      expect(await gate!.current()).toBe("Bearer test");
      expect(gate!.cached()).toBe("Bearer test");
      expect(host.connection.getSnapshot()).toMatchObject({ phase: "ready", readyRevision });
      expect(client.getSnapshot().selection.hostClient).toBe(host);
      expect(port.disposed).toEqual([]);
      // The recheck is still owed: the next read asks again, and a Host that answers settles it.
      await expect(read()).rejects.toMatchObject({ reason: "unreachable" });
      options.verification = { status: "compatible", capabilities: [] };
      expect(await read()).toEqual([]);
    } finally {
      client.dispose();
    }
  });

  it("verifies before asking for authorization or constructing a client without a held credential", async () => {
    const port = testPort({ held: false });
    const probe = deferred<HostEpochAgreement>();
    const verifyEpoch = vi.fn(() => probe.promise);
    const { client } = open((input) => ({ ...port.factory(input), verifyEpoch }));
    try {
      await client.catalog.upsertAndSelect(
        asInput(testDeploymentConnection({ home: true, deploymentId: serverId })),
      );
      await client.initialize();
      const selecting = client.select(serverId);
      await vi.waitFor(() => expect(verifyEpoch).toHaveBeenCalledOnce());
      expect(port.attached).toEqual([]);
      expect(port.credentialRequests).toEqual([]);
      probe.resolve({ status: "compatible", capabilities: [] });
      await selecting;
      expect(port.credentialRequests).toEqual([serverId]);
      expect(port.attached).toEqual([]);
      expect(client.getSnapshot().selection.row?.status).toBe("needs-sign-in");
    } finally {
      client.dispose();
    }
  });

  it("withholds the separate Account sign-out header from an unverified route", async () => {
    const port = testPort({
      held: false,
      realCredentials: true,
      verification: "identity-mismatch",
    });
    const fetch = vi.fn(testFetch);
    const { client } = open(port.factory, undefined, { accountOrigin, fetch });
    try {
      await client.initialize();
      await client.catalog.upsert({
        ...connectComputer(1),
        source: { kind: "account", issuer: accountOrigin, subject: accountSubject },
      });
      await client.sessions.save(personalSession());
      await client.signOutAccount();
      expect(port.verified).toEqual(["https://route.example.com"]);
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      client.dispose();
    }
  });

  it.each(["revoke", "attention"] as const)(
    "verifies before an unattached %s can acquire a credential",
    async (path) => {
      const port = testPort({ held: true, verification: "identity-mismatch" });
      const { client } = open(port.factory);
      try {
        await client.catalog.upsert(connectComputer(1));
        await client.catalog.upsert(asInput(testDeploymentConnection({ deploymentId: otherId })));
        await client.initialize();
        if (path === "attention") expect(await client.readHomeName(serverId)).toBeNull();
        else if (path === "revoke")
          await expect(client.signOut(serverId)).rejects.toMatchObject({
            reason: "identity-mismatch",
          });
        expect(port.verified).toEqual(["https://route.example.com"]);
        expect(port.credentialRequests).toEqual([]);
        expect(port.attached).toEqual([]);
      } finally {
        client.dispose();
      }
    },
  );

  it.each(["offline-saved", "offline-empty"] as const)(
    "launches the %s mock through the real driver",
    async (offline) => {
      const hosts = new Map<string, MockHostClient>();
      const { client } = open(createMockHostPort({ hosts, offline }));
      try {
        const computer = mockDeploymentConnections()[0]!;
        const id = computer.authority.document.deploymentId;
        await client.catalog.upsert(computer);
        await client.initialize();
        await client.select(id);
        const { hostClient, row, session } = client.getSnapshot().selection;
        expect(hosts.get(id)?.getSnapshot().connection).toBe("offline");
        expect(row?.status).toBe("offline");
        expect(session?.connection.getSnapshot().phase).not.toBe("ready");
        if (offline === "offline-saved")
          expect(hostClient?.getSnapshot().tasks?.entries.length).toBeGreaterThan(0);
        else expect(hostClient).toBeNull();
      } finally {
        client.dispose();
        for (const host of hosts.values()) host.dispose();
      }
    },
  );
});
