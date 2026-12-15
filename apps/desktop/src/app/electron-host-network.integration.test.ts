import Fastify from "fastify";
import { expect, it, vi } from "vitest";
import { createId, opensteerDesktopClient, opensteerAccountOAuthScopes } from "@opensteer/core";
import { AccountBrokeredHostSessions, NativeOAuthManager } from "@opensteer/client/auth";
import { DeploymentCatalogStore } from "@opensteer/client/connections";
import {
  MemoryPrivateFilesystem,
  MemoryProtectedAuthStore,
  signTestDiscoveryEnvelope,
  signTestPersonalAccessRoute,
  testHostAuthorityKeys,
} from "@opensteer/client/test-support";
import { ControlPlaneAccountIdSchema } from "@opensteer/control-plane-protocol";
import { apiVersionHeaders } from "@opensteer/deployment-authority";
import { digestSecret } from "@opensteer/shared/secretDigest";
import { createDatabase } from "../../../../packages/database/src/connection.js";
import { cloneTestDatabase } from "../../../../packages/database/src/test-database.test-support.js";
import { IdentityService } from "../../../../packages/identity/src/identity-service.js";
import { HostAuthenticator, toWebHeaders } from "../../../host/src/identity/auth.js";
import { createIdentityRpcHandlers } from "../../../host/src/identity/identity-routes.js";
// Include the Host's Fastify request augmentations in the Desktop test build.
import type {} from "../../../host/src/server.js";
import { registerHostApi } from "../../../host/src/server/host-api-registration.js";
import { ElectronHostNetwork } from "./electron-host-network.js";

const fromPartition = vi.hoisted(() => vi.fn());
vi.mock("electron", () => ({ session: { fromPartition }, net: {} }));

it("ends the Connect cookie at the Home before Account sign-out clears the Desktop partition", async () => {
  const clone = await cloneTestDatabase("host");
  const database = createDatabase({ connectionString: clone.url });
  const app = Fastify();
  const accountOrigin = "https://accounts.opensteer.test";
  const origin = "https://mac.connect.opensteer.test";
  const publicOrigin = new URL("http://127.0.0.1:4310");
  const token = "desktop-machine-owner-token-with-enough-entropy";
  const identity = new IdentityService(database, {
    deployment: { kind: "personal", name: null },
    exposure: "loopback",
    initialOwnerEnrollment: {
      expiresAt: new Date(Date.now() + 60_000),
      renewable: true,
      tokenDigest: digestSecret(token),
    },
    localMachineOwner: { displayName: "You", email: "owner@example.test" },
    localPasswordEnabled: false,
    oidcProviders: [],
    publicOrigin,
    secret: "desktop-sign-out-test-secret-at-least-thirty-two-bytes",
    signupPolicy: "invite-only",
  });
  try {
    await identity.initialize();
    await identity.claimLocalMachineOwner(token, new Headers({ origin: publicOrigin.origin }));
    const access = {
      generation: 1,
      mode: "connect" as const,
      routeOrigin: origin,
      updatedAt: new Date(),
    };
    await database
      .insertInto("personalRemoteAccess")
      .values({ singletonKey: "personal", ...access })
      .onConflict((conflict) => conflict.column("singletonKey").doUpdateSet(access))
      .execute();
    const issued = await database.transaction().execute((tx) =>
      identity.issuePersonalRemoteSession(tx, {
        delivery: "cookie",
        now: new Date(),
        routeGeneration: 1,
        routeKind: "connect",
        routeOrigin: origin,
        userAgent: null,
      }),
    );
    const copy = issued.headers.getSetCookie()[0]!.split(";", 1)[0]!;
    const authenticator = new HostAuthenticator({
      identity,
      homeOrigins: () => [publicOrigin.origin, origin],
      personalRemote: {
        authenticateRemoteCredential: (value) =>
          identity.authenticatePersonalRemoteCredential(value),
        authenticateRemoteSession: (headers, options) =>
          identity.authenticatePersonalRemoteSession(toWebHeaders(headers), options),
      },
      publicUrl: publicOrigin,
    });
    registerHostApi(app, authenticator, createIdentityRpcHandlers(authenticator));
    const useCopy = () =>
      app.inject({
        method: "GET",
        url: "/v1/rpc/sessions.list?input=%7B%7D",
        headers: { cookie: copy, origin, ...apiVersionHeaders() },
      });
    expect((await useCopy()).statusCode).toBe(200);

    const keys = testHostAuthorityKeys();
    const deploymentId = createId("deployment");
    const authority = signTestDiscoveryEnvelope(
      {
        deploymentId,
        canonicalOrigin: publicOrigin.origin,
        deploymentShape: { kind: "personal" },
        hostInstanceId: createId("hostInstance"),
        hostKey: { algorithm: "Ed25519" },
      },
      keys,
    );
    const catalog = new DeploymentCatalogStore({
      privateFiles: new MemoryPrivateFilesystem(),
      filePath: "/private/deployments.json",
    });
    const subject = ControlPlaneAccountIdSchema.parse(`acct_${crypto.randomUUID()}`);
    const now = new Date().toISOString();
    await catalog.upsertAndSelect({
      authority,
      name: "Home",
      kind: "personal",
      reachability: "routed",
      bootstrapMethods: ["connect-grant"],
      endpoints: [{ kind: "direct", origin, verifiedAt: now }],
      preferredEndpointOrigin: origin,
      personalAccessRoute: signTestPersonalAccessRoute(
        {
          documentVersion: 2,
          purpose: "opensteer-personal-access-route",
          authority: authority.document,
          route: { generation: 1, kind: "connect", origin },
        },
        keys,
      ),
      source: { kind: "account", issuer: accountOrigin, subject },
    });
    const store = new MemoryProtectedAuthStore();
    await store.setAccount({
      issuerOrigin: accountOrigin,
      subject,
      updatedAt: now,
      accessToken: "test-account-access-token",
      refreshToken: "test-account-refresh-token",
      grantedScopes: [...opensteerAccountOAuthScopes],
      accessTokenExpiresAt: new Date(Date.now() + 300_000).toISOString(),
    });

    // Stand in only for Chromium's partition. The Home authenticates and
    // revokes its real HttpOnly cookie through its normal RPC registration.
    let cookie = copy;
    const events: string[] = [];
    const partitionFetch = vi.fn(async (url: string, init: RequestInit) => {
      const response = await app.inject({
        method: "POST",
        url: new URL(url).pathname,
        headers: { ...Object.fromEntries(new Headers(init.headers)), cookie },
        payload: String(init.body),
      });
      events.push(`rpc:${response.statusCode}`);
      return new Response(response.body, {
        status: response.statusCode,
        headers: { "content-type": "application/json" },
      });
    });
    fromPartition.mockReturnValue({
      cookies: {
        get: vi.fn(async () => (cookie ? [{ name: "opensteer_session", value: "live" }] : [])),
      },
      fetch: partitionFetch,
      setPermissionCheckHandler: vi.fn(),
      setPermissionRequestHandler: vi.fn(),
      getPreloadScripts: () => [],
      on: vi.fn(),
      closeAllConnections: async () => events.push("close"),
      clearAuthCache: vi.fn(),
      clearCache: vi.fn(),
      clearStorageData: async () => {
        events.push("wipe");
        cookie = "";
      },
    });
    const network = new ElectronHostNetwork();
    const accountSessions = new AccountBrokeredHostSessions({
      catalog,
      fetch: (id, url, init) => network.partitionFetch(id, url, init),
      hasSession: (id, targetOrigin) => network.hasDeploymentCookies(id, targetOrigin),
      clearDeploymentSession: (id) => network.clearDeploymentSession(id),
    });
    const oauth = new NativeOAuthManager({
      accountOrigin,
      catalog,
      accountSessions,
      store,
      oauth: opensteerDesktopClient,
      openExternal: async () => undefined,
      fetch: async () => new Response(null),
      beforeAccountIdentityChange: async () => {
        await accountSessions.duringMembershipLeave(async () => {
          // Authenticated membership leave work still has a live Home cookie first.
          expect((await useCopy()).statusCode).toBe(200);
          events.push("leave-authenticated");
          await accountSessions.clearOrEndMembershipSession(deploymentId);
        });
      },
    });
    await oauth.initialize();
    const state = await oauth.signOutAccount();
    oauth.dispose();
    expect(state.account).toMatchObject({ status: "signed-out", detail: null });
    expect(partitionFetch).toHaveBeenCalledExactlyOnceWith(
      `${origin}/v1/rpc/auth.signOut`,
      expect.objectContaining({
        method: "POST",
        credentials: "include",
        redirect: "error",
        body: "{}",
      }),
    );
    expect(fromPartition).toHaveBeenCalledWith(`persist:opensteer-host-${deploymentId}`, {
      cache: true,
    });
    // Authenticated leave ran first, then auth.signOut, then partition cleared exactly once.
    expect(events).toEqual(["leave-authenticated", "rpc:200", "close", "wipe"]);
    expect(cookie).toBe("");
    expect((await catalog.load()).deployments).toEqual([]);
    expect((await useCopy()).statusCode).toBe(401);
  } finally {
    await app.close();
    await database.destroy();
    await clone.drop();
  }
});
