import { discoverOAuthServerInfo } from "@modelcontextprotocol/sdk/client/auth.js";
import { accessView } from "../access/access-view.js";
import { createHash, createPublicKey, generateKeyPairSync, randomBytes, verify } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { exportJWK, SignJWT } from "jose";
import { sql } from "kysely";
import { expect, it, vi } from "vitest";
import WebSocket from "ws";
import { parseHostConfig, type HostConfig } from "@opensteer/config";
import {
  CloudComputerClaimReceiptRequestSchema,
  CloudComputerClaimRequestSchema,
  CloudComputerIdSchema,
  cloudComputerClaimPath,
  cloudComputerClaimReceiptPath,
  ConnectProjectionRequestSchema,
  ManagedHomeClaimAuthoritySchema,
  ManagedHomeClaimReceiptSchema,
  managedWorkspaceCheckPath,
  managedWorkspaceEnrollmentPath,
  managedWorkspaceStatusPath,
  managedWorkspaceWakePath,
  workspaceTrafficRestHeader,
  WorkspacePermitCheckSchema,
  WorkspaceWakeSchema,
  personalHostAccessRouteEnvelopeSha256,
  type PersonalHostAccessRouteEnvelope,
  managedHomeClaimReceiptSigningBytes,
  type ManagedHomeClaimClaims,
  type ManagedHomeClaimReceipt,
  type ManagedHomeClaimRequest,
} from "@opensteer/control-plane-protocol";
import {
  hostLeasePath,
  HostLeaseRequestSchema,
} from "@opensteer/control-plane-protocol/main-computer";
import { hostTransferCompletePath } from "@opensteer/control-plane-protocol/main-computer-completion";
import { homeKeepsBrowsersHeader } from "@opensteer/control-plane-protocol/browser-exit";
import { createId, HarnessIdSchema, tabLayoutIds } from "@opensteer/core";
import {
  createDatabase,
  AgentConnectionStore,
  personalSettings,
  TabStore,
  TriggerStore,
} from "@opensteer/database";
import {
  cloneTestDatabase,
  ownTestDatabaseProducer,
} from "@opensteer/database/test-support/database";
import {
  testModelSelection,
  testReadyHarnessCatalog,
} from "@opensteer/database/test-support/store";
import { apiVersionHeaders, hostKeyFingerprint } from "@opensteer/deployment-authority";
import {
  homeLeavingCloseCode,
  runEventsCapability,
  runExecuteRequiredCapabilities,
  RunnerDescriptorSchema,
  runnerPowerStateCapability,
  sessionExchangePath,
} from "@opensteer/protocol";
import { freePort } from "@opensteer/shared/test-support/loopbackPort";
import { PersonalRemoteAccessService } from "../access/personal-remote-access-service.js";
import { refuseManagedAccountUnlink } from "../access/personal-remote-administration.js";
import { managedWorkspaceComputer } from "../identity/managed-workspace.js";
import {
  connectionCredentialPrefix,
  credentialHash,
} from "../mcp/connections/connection-authenticator.js";
import { mcpResourcePath } from "../mcp/connections/connection-oauth.js";
import { injectRpcRequest } from "../server/test-host-api-request.js";
import { OwnBrowserDoor } from "./own-browser-door.js";
import { PersonalResources } from "../server/personal-resources.js";
import { ResourceRevisions } from "./personal-resource-revisions.js";
import {
  closed,
  connectPrimary,
  waitForMessage,
  type PrimaryConnection,
} from "./private-machine-host.test-support.js";
import { RunnerBrowserRuntimeRouter } from "../browser/runner-browser-runtime.js";
import { startBrowserRuntime } from "../browser/browser-runtime.test-support.js";
import { createHostRuntime, type PersonalHostRuntime } from "./runtime.js";

const home = "https://cc-home.example.test";
const accountOrigin = "https://accounts.example.test";
const cloudComputerId = "cc_0192f4a1-1111-4000-8000-000000000001";
const generation = 3;
const setupCode = randomBytes(32).toString("base64url");
const hostCredential = `osc_${randomBytes(32).toString("base64url")}`;
const linkGeneration = randomBytes(32).toString("base64url");
const accountKeys = generateKeyPairSync("ed25519");

/** The Account's JWKS, the only thing the Home fetches from it to verify a claim. */
const accountFetch: typeof globalThis.fetch = async (input) => {
  if (String(input) !== `${accountOrigin}/api/auth/jwks`) throw new Error(`Unexpected ${input}`);
  return Response.json({
    keys: [{ ...(await exportJWK(accountKeys.publicKey)), alg: "EdDSA", kid: "account-key" }],
  });
};

function managedConfig(
  databaseUrl: string,
  directory: string,
  port: number,
  mainToken?: string,
  primary = false,
): HostConfig {
  return parseHostConfig({
    OPENSTEER_MODE: "development",
    OPENSTEER_DEPLOYMENT_KIND: "personal",
    OPENSTEER_DATABASE_URL: databaseUrl,
    OPENSTEER_AUTH_SECRET: "managed-home-auth-secret".padEnd(48, "s"),
    OPENSTEER_HOST_DATA_DIR: join(directory, "host"),
    OPENSTEER_PORT: String(port),
    OPENSTEER_BIND_ADDRESS: "127.0.0.1",
    OPENSTEER_CANONICAL_ORIGIN: home,
    OPENSTEER_HOSTING_ENVIRONMENT_ID: createId("environment"),
    OPENSTEER_AGENT_HOME: join(directory, "agent-home"),
    OPENSTEER_NATIVE_FS_HELPER: resolve("apps/runner/native-fs-helper/opensteer-native-fs"),
    OPENSTEER_INITIAL_OWNER_ENROLLMENT_TOKEN: setupCode,
    ...(mainToken ? { OPENSTEER_INITIAL_MAIN_RUNNER_ENROLLMENT_TOKEN: mainToken } : {}),
    OPENSTEER_LOCAL_PASSWORD_ENABLED: "false",
    ...(primary
      ? {
          OPENSTEER_MANAGED_HOME_PERSONAL_LINUX: "true",
        }
      : {}),
    OPENSTEER_SIGNUP_POLICY: "closed",
    OPENSTEER_MANAGED_HOME_ID: cloudComputerId,
    OPENSTEER_MANAGED_HOME_GENERATION: String(generation),
    OPENSTEER_MANAGED_HOME_ACCOUNT_ORIGIN: accountOrigin,
    OPENSTEER_PORTAL_ORIGIN: "https://portal.example.test",
    OPENSTEER_MANAGED_HOME_OIDC_CLIENT_ID: "occ_0192f4a1-1111-4000-8000-000000000001",
    OPENSTEER_MANAGED_HOME_OIDC_CLIENT_SECRET: `ocs_${randomBytes(32).toString("base64url")}`,
  });
}

async function discoverHome(host: PersonalHostRuntime) {
  const descriptor = await host.app.inject({ method: "GET", url: "/.well-known/opensteer" });
  const { authority, bootstrapMethods } = descriptor.json<{
    authority: {
      document: { deploymentId: string; hostInstanceId: string };
      publicKey: { spki: string };
    };
    bootstrapMethods: string[];
  }>();
  return {
    bootstrapMethods,
    authority,
    identity: {
      deploymentId: authority.document.deploymentId,
      hostInstanceId: authority.document.hostInstanceId,
      hostKeyFingerprint: hostKeyFingerprint(authority.publicKey.spki),
    },
  };
}

async function assertion(
  identity: {
    readonly deploymentId: string;
    readonly hostInstanceId: string;
    readonly hostKeyFingerprint: string;
  },
  overrides: {
    readonly subject?: string;
    readonly authority?: Partial<ManagedHomeClaimClaims["authority"]>;
    readonly generation?: number;
    readonly credential?: string;
    readonly issuedAt?: number;
  } = {},
) {
  const issuedAt = overrides.issuedAt ?? Math.floor(Date.now() / 1_000);
  return new SignJWT({
    tokenUse: "opensteer-managed-home-claim",
    authority: { canonicalOrigin: home, ...identity, ...overrides.authority },
    claim: { cloudComputerId, generation: overrides.generation ?? generation },
    owner: { displayName: "Pat Owner", email: "pat@example.test", emailVerified: true },
    link: {
      generation: linkGeneration,
      hostCredentialSha256: createHash("sha256")
        .update(overrides.credential ?? hostCredential)
        .digest("base64url"),
    },
  })
    .setProtectedHeader({ alg: "EdDSA", kid: "account-key" })
    .setIssuer(accountOrigin)
    .setAudience(home)
    .setSubject(overrides.subject ?? "acct_0192f4a1-2222-4000-8000-000000000002")
    .setIssuedAt(issuedAt)
    .setExpirationTime(issuedAt + 120)
    .setJti(`mhc_${crypto.randomUUID()}`)
    .sign(accountKeys.privateKey);
}

/**
 * The Account a Home asks for its claim. Each claim given here answers with the Home's receipt, or
 * with undefined once the Home asks again without one: it refused. The Account never confirms a
 * receipt until `done`, so the Home keeps asking.
 */
function claimingAccount() {
  let give: ((claim: ManagedHomeClaimRequest | null) => void) | undefined;
  let asked = Promise.withResolvers<void>();
  let answer: ((receipt: ManagedHomeClaimReceipt | undefined) => void) | undefined;
  let done = false;
  const settle = (receipt?: ManagedHomeClaimReceipt) => {
    answer?.(receipt);
    answer = undefined;
  };
  return {
    done: () => {
      done = true;
      give?.(null);
    },
    /** What `next` does, with the claim's two routes in front of it. */
    fetch:
      (next: typeof globalThis.fetch): typeof globalThis.fetch =>
      async (url, init) => {
        const id = CloudComputerIdSchema.parse(cloudComputerId);
        const path = new URL(String(url)).pathname;
        if (path === cloudComputerClaimPath(id)) {
          expect(new Headers(init?.headers).get("authorization")).toMatch(/^Basic /u);
          CloudComputerClaimRequestSchema.parse(JSON.parse(String(init?.body)));
          settle();
          if (done) return Response.json({ claim: null });
          const offered = new Promise<ManagedHomeClaimRequest | null>((resolve) => {
            give = resolve;
          });
          asked.resolve();
          const claim = await Promise.race([
            offered,
            once(init!.signal!, "abort").then(() => {
              throw new Error("The Home stopped asking");
            }),
          ]);
          return Response.json({ claim });
        }
        if (path === cloudComputerClaimReceiptPath(id)) {
          const body = CloudComputerClaimReceiptRequestSchema.parse(JSON.parse(String(init?.body)));
          settle(body.receipt);
          return done ? Response.json({ recorded: true }) : new Response(null, { status: 503 });
        }
        return next(url, init);
      },
    async claim(token: string, code = setupCode, credential = hostCredential) {
      while (!give) await asked.promise;
      const receipt = new Promise<ManagedHomeClaimReceipt | undefined>((resolve) => {
        answer = resolve;
      });
      const offer = give;
      give = undefined;
      asked = Promise.withResolvers();
      offer({ schemaVersion: 1, setupCode: code, assertion: token, hostCredential: credential });
      return receipt;
    },
  };
}
it("is claimed once by its Account's signed assertion, and by nothing else", async () => {
  const database = await cloneTestDatabase("host");
  const directory = await mkdtemp(join(tmpdir(), "opensteer-managed-home-"));
  const config = managedConfig(database.url, directory, await freePort());
  const permit = {
    requestId: "00000000-1111-4111-8111-111111111111",
    proof: randomBytes(32).toString("base64url"),
  };
  let linkSubject: string | undefined;
  const account = claimingAccount();
  try {
    const { host } = await ownTestDatabaseProducer(database.url, async () => {
      const runtime = await createHostRuntime(config, {
        personalAccountGrantFetch: accountFetch,
        managedClaimRetryMs: 1,
        accountControlFetch: account.fetch(async (url, init) => {
          if (
            String(url) !==
            accountOrigin + "/v1/cloud-computers/" + cloudComputerId + "/workspace/check"
          )
            return new Response(null, { status: 404 });
          const oidc = config.managedHome!.oidc;
          expect(new Headers(init?.headers).get("authorization")).toBe(
            "Basic " + Buffer.from(oidc.clientId + ":" + oidc.clientSecret).toString("base64"),
          );
          expect(init?.redirect).toBe("manual");
          const check = WorkspacePermitCheckSchema.parse(JSON.parse(String(init?.body)));
          expect(check.authority.canonicalOrigin).toBe(home);
          expect(check.generation).toBe(generation);
          if (check.permit.proof !== permit.proof || !linkSubject)
            return new Response(null, { status: 403 });
          return Response.json({ subject: linkSubject, requestId: check.permit.requestId });
        }),
      });
      if (runtime.kind !== "personal") throw new Error("Expected a Personal Home");
      return { host: runtime, close: () => runtime.close() };
    });

    const discovery = await discoverHome(host);
    // Its owner signs in with the Opensteer Account (at its Connect address, as on a Mac, or
    // here); there is no password to set.
    expect(discovery.bootstrapMethods).toEqual(["connect-grant", "oidc"]);
    const { identity } = discovery;
    const exchange = await host.app.inject({
      method: "POST",
      url: "/v1/rpc/auth.setup.exchange",
      headers: { origin: home, ...apiVersionHeaders() },
      payload: { token: setupCode },
    });
    expect(exchange.json()).toMatchObject({
      error: { reason: "managed-home-setup-link-refused" },
    });

    // Nobody can hand this Home a claim: it takes one only from the Account it asked.
    const pushed = await host.app.inject({
      method: "POST",
      url: "/v1/managed-home/claim",
      headers: { host: "cc-home.example.test", origin: home, ...apiVersionHeaders() },
      payload: {},
    });
    expect(pushed.statusCode).toBe(404);

    const refusals: [Promise<string>, string?][] = [
      [assertion(identity, { authority: { deploymentId: createId("deployment") } })],
      [assertion(identity, { authority: { hostKeyFingerprint: `sha256:${"b".repeat(43)}` } })],
      // Built from another installation's discovery: not this Home.
      [assertion(identity, { authority: { hostInstanceId: createId("hostInstance") } })],
      [assertion(identity, { generation: generation - 1 })],
      [assertion(identity, { credential: `osc_${"x".repeat(43)}` })],
      [assertion(identity, { issuedAt: Math.floor(Date.now() / 1_000) - 600 })],
      [assertion(identity), randomBytes(32).toString("base64url")],
    ];
    for (const [token, code] of refusals)
      expect(await account.claim(await token, code)).toBeUndefined();
    expect(await host.store.database.selectFrom("users").select("id").execute()).toEqual([]);

    const subject = "acct_0192f4a1-2222-4000-8000-000000000002";
    const stranger = "acct_0192f4a1-3333-4000-8000-000000000003";
    const answered = await account.claim(await assertion(identity, { subject }));
    const receipt = ManagedHomeClaimReceiptSchema.parse(answered);
    const enroll = async (proof = permit.proof) =>
      host.app.inject({
        method: "POST",
        url: managedWorkspaceEnrollmentPath,
        headers: { host: "cc-home.example.test", "x-forwarded-proto": "https" },
        payload: { ...permit, proof },
      });
    expect((await enroll()).statusCode).toBe(403);
    linkSubject = stranger;
    expect((await enroll()).statusCode).toBe(403);
    linkSubject = subject;
    expect((await enroll("x".repeat(43))).statusCode).toBe(403);
    const originGrant = await enroll();
    expect(originGrant.statusCode, originGrant.statusCode === 200 ? "" : originGrant.body).toBe(
      200,
    );
    expect(originGrant.headers["cache-control"]).toContain("no-store");
    expect(originGrant.json().token.length).toBeGreaterThanOrEqual(32);
    expect(originGrant.body).not.toContain(permit.proof);
    expect(originGrant.body).not.toContain(config.managedHome!.oidc.clientSecret);
    expect((await enroll()).json().token).toBe(originGrant.json().token);
    expect(receipt.document).toMatchObject({
      account: { issuer: accountOrigin, subject },
      authority: { canonicalOrigin: home, ...identity },
      claim: { cloudComputerId, generation },
      linkGeneration,
    });
    // Signed by the Home's own key, so the Account can trust it read back later.
    expect(receipt.publicKey.spki).toBe(discovery.authority.publicKey.spki);
    expect(
      verify(
        null,
        managedHomeClaimReceiptSigningBytes(receipt.document),
        createPublicKey({
          key: Buffer.from(receipt.publicKey.spki, "base64url"),
          format: "der",
          type: "spki",
        }),
        Buffer.from(receipt.signature, "base64url"),
      ),
    ).toBe(true);

    // The same claim again, with a fresh assertion, answers the first receipt.
    expect(await account.claim(await assertion(identity, { subject }))).toEqual(receipt);
    // The receipt names the credential it installed; the same claim with another is refused.
    expect(receipt.document.hostCredentialSha256).toBe(
      createHash("sha256").update(hostCredential).digest("base64url"),
    );
    const otherCredential = `osc_${randomBytes(32).toString("base64url")}`;
    const swapped = await assertion(identity, { subject, credential: otherCredential });
    expect(await account.claim(swapped, setupCode, otherCredential)).toBeUndefined();
    // A Cloud Computer stays linked to the Account that owns it; nothing is written.
    await expect(refuseManagedAccountUnlink(host.store.database)).rejects.toMatchObject({
      reason: "managed-home-unlink-refused",
    });
    expect(await account.claim(await assertion(identity, { subject: stranger }))).toBeUndefined();
    account.done();

    // One owner, linked to that Account for sign-in and for push.
    await expect(
      host.store.database.selectFrom("users").select(["email", "emailVerified"]).execute(),
    ).resolves.toEqual([{ email: "pat@example.test", emailVerified: true }]);
    await expect(
      host.store.database
        .selectFrom("personalRemoteAccountLink")
        .select(["hostCredential", "issuer", "linkGeneration", "state", "subject"])
        .execute(),
    ).resolves.toEqual([
      {
        hostCredential,
        issuer: accountOrigin,
        linkGeneration,
        state: "active",
        subject,
      },
    ]);
    const configured = await host.app.inject({
      method: "GET",
      url: "/v1/rpc/auth.config?input=%7B%7D",
      headers: { origin: home, ...apiVersionHeaders() },
    });
    expect(configured.json()).toMatchObject({
      data: {
        homeKind: "cloud-computer",
        localPasswordEnabled: false,
        oidcProviders: [{ id: "opensteer-account" }],
        setupState: "complete",
      },
    });
  } finally {
    await database.drop();
    await rm(directory, { recursive: true, force: true });
  }
});

it.each([
  [
    "wakes the offline Linux computer for the owner, a resumed watch and queued work (primary true)",
    true,
    false,
  ],
  [
    "wakes the offline Linux computer for the owner, a resumed watch and queued work (primary false)",
    false,
    false,
  ],
  ["waits for the first Guest page on the starting Cloud Browser", true, true],
] as const)(
  "%s",
  async (_, primary, ownBrowser) => {
    const browserToken = ownBrowser ? randomBytes(32).toString("hex") : undefined;
    const database = await cloneTestDatabase("host");
    const directory = await mkdtemp(join(tmpdir(), "opensteer-managed-wake-"));
    const port = await freePort();
    const mainToken = randomBytes(32).toString("base64url");
    const config = managedConfig(
      database.url,
      directory,
      port,
      primary ? undefined : mainToken,
      primary,
    );
    const id = CloudComputerIdSchema.parse(cloudComputerId);
    const subject = "acct_0192f4a1-2222-4000-8000-000000000002";
    const permit = { requestId: crypto.randomUUID(), proof: randomBytes(32).toString("base64url") };
    let personalReceipt = !primary;
    let asks = 0;
    const wakes: RequestInit[] = [];
    const sockets: PrimaryConnection["socket"][] = [];
    const claiming = claimingAccount();
    const account = claiming.fetch(async (url, init) => {
      if (!primary && String(url) === accountOrigin + "/v1/cloud-computers/browser/placement") {
        asks++;
        return Response.json({ hosted: { browserId: "without-pool" } });
      }
      if (String(url) === accountOrigin + hostLeasePath && init?.method === "POST") {
        const lease = HostLeaseRequestSchema.parse(JSON.parse(String(init.body)));
        return Response.json({
          status: "current",
          epoch: lease.epoch,
          leaseGeneration: lease.leaseGeneration ?? 1,
          leaseSeconds: 3600,
          transfer: null,
        });
      }
      if (String(url) === accountOrigin + managedWorkspaceCheckPath(id)) {
        const check = WorkspacePermitCheckSchema.parse(JSON.parse(String(init?.body)));
        if (check.permit.requestId !== permit.requestId || check.permit.proof !== permit.proof)
          return new Response(null, { status: 403 });
        return Response.json({
          subject,
          requestId: permit.requestId,
          ...(personalReceipt ? { personalLinux: true } : {}),
        });
      }
      if (String(url) === accountOrigin + managedWorkspaceWakePath(id)) {
        wakes.push(init ?? {});
        return new Response(null, { status: 204 });
      }
      return new Response(null, { status: 404 });
    });
    try {
      const { host } = await ownTestDatabaseProducer(database.url, async () => {
        const runtime = await createHostRuntime(
          browserToken ? { ...config, initialBrowserRunnerEnrollmentToken: browserToken } : config,
          {
            personalAccountGrantFetch: accountFetch,
            accountControlFetch: account,
            accountDirectoryFetch: account,
          },
        );
        if (runtime.kind !== "personal") throw new Error("Expected a Personal Home");
        return { host: runtime, close: () => runtime.close() };
      });
      await host.listen();
      const { identity } = await discoverHome(host);
      expect(await claiming.claim(await assertion(identity, { subject }))).toBeDefined();
      claiming.done();
      // The durable queue holds all new work until the linked Home has an Account lease.
      await expect
        .poll(
          async () =>
            Boolean(
              (
                await host.store.database
                  .selectFrom("mainComputer")
                  .select("leaseUntil")
                  .executeTakeFirst()
              )?.leaseUntil,
            ),
          { timeout: 10_000 },
        )
        .toBe(true);
      if (!primary) {
        expect(asks).toBe(0);
        const main = await connectPrimary(
          port,
          RunnerDescriptorSchema.parse({
            bootId: `rbt_${crypto.randomUUID()}`,
            capabilities: [runEventsCapability],
            modules: {
              agents: { environmentIds: [config.personal!.environmentId], harnessDrivers: [] },
            },
            name: "Hosting computer",
            runnerId: createId("runner"),
            runnerKind: "main",
            runtimeVersion: "integration",
          }),
          { token: mainToken },
        );
        sockets.push(main.socket);
        // Claim preceded the first main. No pool flag or restart is needed.
        await expect
          .poll(() => host.browser.hosted?.main.catalog.runnerId)
          .toBe(main.fence.runnerId);
        expect(host.browser.hosted?.main.catalog.browserId).toBe("without-pool");
        expect(asks).toBe(1);
      }
      // Exchange the owner-approved permit and consume the enrollment in a signed Runner handshake.
      const join = () =>
        host.app.inject({
          method: "POST",
          url: managedWorkspaceEnrollmentPath,
          headers: { host: "cc-home.example.test", "x-forwarded-proto": "https" },
          payload: permit,
        });
      // Either side can independently refuse a different role. The very
      // first managed main must be issued after claim and before settings.
      expect((await join()).statusCode).toBe(403);
      personalReceipt = primary;
      const enrollment = await join();
      expect(enrollment.statusCode).toBe(200);
      expect(enrollment.json().mainEnvironment).toBe(
        primary ? config.personal!.environmentId : undefined,
      );
      const environmentId = primary ? config.personal!.environmentId : createId("environment");
      const engines = [
        {
          driverKind: "native",
          accessModes: ["approval-required"],
          // Offered, but no account is made of it by itself: the test makes its own.
          readiness: "runtime-check",
          sources: [
            {
              fields: [],
              kind: "first-party",
              label: "Fixture",
              quota: "windows",
              sourceId: "openai",
              stateKinds: ["isolated"],
            },
          ],
        },
      ];
      const linux = await connectPrimary(
        port,
        RunnerDescriptorSchema.parse({
          bootId: `rbt_${crypto.randomUUID()}`,
          capabilities: [
            ...new Set([
              ...runExecuteRequiredCapabilities,
              runEventsCapability,
              runnerPowerStateCapability,
            ]),
          ],
          device: { form: "server", platform: "linux" },
          modules: { agents: { environmentIds: [environmentId], harnessDrivers: engines } },
          name: "Linux workspace",
          runnerId: createId("runner"),
          runnerKind: primary ? "main" : "local",
          runtimeVersion: "integration",
        }),
        { token: enrollment.json<{ token: string }>().token },
      );
      sockets.push(linux.socket);
      const { ownerId } = await vi.waitFor(() => personalSettings(host.store.database), {
        timeout: 10_000,
      });
      if (browserToken) {
        // The main runner has enrolled, but the Cloud Browser's stream is still starting.
        const own = await connectPrimary(
          port,
          RunnerDescriptorSchema.parse({
            bootId: `rbt_${crypto.randomUUID()}`,
            capabilities: [],
            modules: {
              browser: {
                wireVersion: 2,
                runtimeId: "browser-runtime-integration",
                cdpBoundary: 1,
                sharedControl: 1,
              },
            },
            name: "Cloud Browser",
            runnerId: createId("runner"),
            runnerKind: "local",
            runtimeVersion: "integration",
          }),
          { token: browserToken },
        );
        sockets.push(own.socket);
        const wait = vi.spyOn(RunnerBrowserRuntimeRouter.prototype, "waitForTarget");
        const opened = host.browser.openTab(ownerId, {
          type: "browser.tab.open",
          identity: { kind: "guest" },
          idempotencyKey: "first-guest",
        });
        await Promise.race([
          opened,
          vi.waitFor(() => expect(wait).toHaveBeenCalled(), { timeout: 10_000 }),
        ]);
        const runtime = await startBrowserRuntime(port, "", {
          primary: own,
          agentReady: true,
          targetedStreaming: true,
          tabCommands: true,
          uniqueTabs: true,
        });
        try {
          await expect(opened).resolves.toMatchObject({
            session: { placement: { runnerId: own.fence.runnerId } },
          });
          expect(wait.mock.calls[0]?.[0]).toBe(own.fence.runnerId);
        } finally {
          await runtime.close();
          wait.mockRestore();
        }
        return;
      }
      if (primary) {
        expect((await personalSettings(host.store.database)).agentHome.computerId).toBe(
          linux.fence.runnerId,
        );
        expect(
          await host.store.database
            .selectFrom("runners")
            .select("id")
            .where("kind", "=", "main")
            .execute(),
        ).toEqual([{ id: linux.fence.runnerId }]);
      }
      linux.socket.send(JSON.stringify({ ...linux.fence, type: "runner.power.sleeping" }));
      linux.socket.close();
      await closed(linux.socket);

      // The owner's explicit request reaches Account without admitting a task or modifying the
      // dispatch queue.
      const db = host.store.database;
      const connected = vi.fn(() => false);
      const stopped = vi.fn((): Date | null => null);
      const asleep = vi.fn(() => false);
      const startsAnew = vi.fn(() => false);
      const computerFetch = vi.fn<typeof globalThis.fetch>(account);
      const computer = managedWorkspaceComputer({
        ...config.managedHome!,
        ...(primary ? { mainEnvironment: environmentId } : {}),
        database: db,
        authority: ManagedHomeClaimAuthoritySchema.parse({
          canonicalOrigin: home,
          deploymentId: identity.deploymentId,
          hostKeyFingerprint: identity.hostKeyFingerprint,
        }),
        fetch: computerFetch,
        reread: vi.fn(),
        refused: vi.fn(),
        startsAnew: vi.fn(),
        runners: {
          agentsStoppedSince: stopped,
          isRunnerConnected: connected,
          isAttached: connected,
          areAgentsStopped: () => stopped() !== null,
        },
      });
      const wake = () => computer.request(ownerId, environmentId, AbortSignal.timeout(5_000));
      const hint = () => computer.identify(db, ownerId);
      expect(await hint()).toEqual({ environmentId, canWake: true });
      // Read the actual paginated Personal resource, including a page containing
      // only main. A new Cloud Computer can have no secondary devices at all.
      const plansOff = vi.fn((): readonly string[] => []);
      const resources = new PersonalResources(
        {
          aiPlansOff: plansOff,
          store: host.store,
          resourceRevisions: new ResourceRevisions(() => undefined),
          managedWorkspace: computer,
          runners: {
            agentsStoppedSince: stopped,
            identityForEnvironment: () => undefined,
            isRunnerConnected: connected,
            offeredAgents: () => (asleep() ? { harnessDrivers: engines } : undefined),
            startsAnew,
            takesWork: asleep,
          },
        } as never,
        async () => [],
      );
      const detail = async (id?: string) => {
        const { data } = await resources.detail(ownerId, {
          kind: "environment",
          id,
        });
        if (data.kind !== "environment") throw new Error("Expected environment detail");
        return data.environments.filter((env) => env.managedWorkspace);
      };
      // Its Runner offers no apps to control, so Settings offers no Computer Use choice for it.
      const shown = (await accessView(db, ownerId)).devices.find(
        (device) => device.main === primary,
      );
      expect(shown).toMatchObject({ apps: null, files: { rule: "allow" } });
      const offline = {
        id: environmentId,
        kind: primary ? "main" : "local",
        connected: false,
        can: { executeTasks: false, wakeWorkspace: true },
      };
      const trafficRestUntil = new Date(Date.now() + 60_000).toISOString();
      computerFetch.mockResolvedValueOnce(
        new Response(null, {
          status: 204,
          headers: { [workspaceTrafficRestHeader]: trafficRestUntil },
        }),
      );
      expect(await detail()).toMatchObject([offline]);
      expect(await detail(environmentId)).toMatchObject([{ ...offline, trafficRestUntil }]);
      // Known to be asleep, it takes a task too, with the engines it last offered.
      asleep.mockReturnValue(true);
      expect(await detail(environmentId)).toMatchObject([
        {
          connected: false,
          can: { executeTasks: true, wakeWorkspace: true },
          harnessDrivers: [{ driverKind: "native", accessModes: ["approval-required"] }],
        },
      ]);
      expect((await detail(environmentId))[0]).not.toHaveProperty("startsAnew");
      expect((await detail(environmentId))[0]).not.toHaveProperty("aiPlansOff");
      plansOff.mockReturnValueOnce(["claude"]);
      expect(await detail(environmentId)).toMatchObject([{ aiPlansOff: ["claude"] }]);
      startsAnew.mockReturnValueOnce(true);
      expect(await detail(environmentId)).toMatchObject([{ startsAnew: true }]);
      asleep.mockReturnValue(false);
      if (!primary) expect(await detail(config.personal!.environmentId)).toEqual([]);
      expect(await computer.identify(db, createId("user"))).toBeUndefined();
      await expect(
        computer.request(
          ownerId,
          primary ? createId("environment") : config.personal!.environmentId,
          AbortSignal.timeout(5_000),
        ),
      ).rejects.toMatchObject({ code: "conflict" });
      connected.mockReturnValue(true);
      // An online pick can be saved with an unsent draft but cannot issue a wake.
      expect(await hint()).toEqual({ environmentId, canWake: false });
      await expect(wake()).rejects.toMatchObject({ code: "conflict" });
      connected.mockReturnValue(false);
      stopped.mockReturnValue(new Date());
      const [paused] = await detail(environmentId);
      expect(paused?.can).toEqual({ executeTasks: false });
      expect(await hint()).toEqual({ environmentId, canWake: false });
      await expect(wake()).rejects.toMatchObject({ code: "conflict" });
      stopped.mockReturnValue(null);
      expect(computerFetch.mock.calls.map(([url]) => String(url))).toEqual([
        accountOrigin + managedWorkspaceStatusPath(id),
      ]);
      computerFetch.mockClear();

      await wake();
      expect(wakes).toHaveLength(1);
      const requested = wakes.shift()!;
      expect(WorkspaceWakeSchema.parse(JSON.parse(String(requested.body))).requestId).toBe(
        permit.requestId,
      );
      expect(await host.store.listPendingCommands()).not.toContainEqual(
        expect.objectContaining({ environmentId }),
      );

      // Stand in for the last engine catalog reported by Linux. The command, enrollment and
      // destination are all read from PostgreSQL by the running Host's dispatch coordinator.
      const harness = await host.store.createHarnessInstance({
        config: {},
        driverKind: HarnessIdSchema.parse("native"),
        environmentId,
        name: "Offline fixture",
        stateKind: "isolated",
      });
      await host.store.recordHarnessCatalogs({
        environmentId,
        catalogs: [testReadyHarnessCatalog(harness.id)],
        expectedRevisions: new Map([[harness.id, harness.runtimeRevision]]),
      });
      const { thread } = await host.store.createThread({
        createdBy: ownerId,
        environmentId,
        harnessInstanceId: harness.id,
        idempotencyKey: "managed-workspace-thread",
        modelSelection: testModelSelection,
        title: "Work on Linux",
      });
      expect(wakes).toHaveLength(0);
      // A paused watch has no queued dispatch. Resuming still needs the
      // enrolled computer, and a wake must never mint an execution lease.
      const watches = new TriggerStore(db);
      const watch = await watches.create({
        actorThreadId: null,
        anchorThreadId: thread.id,
        createdBy: ownerId,
        idempotencyKey: "managed-workspace-watch",
        name: "Continuous work on Linux",
        script: { interpreter: null, text: "setInterval(() => {}, 1000);" },
        source: { kind: "watch" },
      });
      const setStatus = (status: "paused" | "active") =>
        watches.setStatus({ actorThreadId: null, ownerId, status, triggerId: watch.trigger.id });
      const wakeWatch = () =>
        computer.wakeWatch(environmentId, AbortSignal.timeout(5_000), (target) =>
          watches.watchOwnerForWake(target),
        );
      await setStatus("paused");
      await wakeWatch();
      expect(wakes).toHaveLength(0);
      await setStatus("active");
      await wakeWatch();
      expect(wakes).toHaveLength(1);
      expect(WorkspaceWakeSchema.parse(JSON.parse(String(wakes.shift()?.body))).requestId).toBe(
        permit.requestId,
      );
      expect(
        await db
          .selectFrom("triggerWatchActivations")
          .select(["runnerId", "leaseExpiresAt"])
          .where("triggerId", "=", watch.trigger.id)
          .where("desired", "=", "active")
          .executeTakeFirstOrThrow(),
      ).toEqual({ runnerId: null, leaseExpiresAt: null });
      await setStatus("paused");
      if (primary) {
        // An agent sees the computer asleep, and that it takes tasks. Looking wakes nothing.
        const agent = async (accessMode: "approval-required" | "full-access") => {
          const connections = new AgentConnectionStore(db);
          const { id } = await connections.create({
            userId: ownerId,
            accessMode,
            grant: { scope: "everything" },
            label: "Agent",
            clientName: "Agent",
            resource: home + mcpResourcePath,
            expiresAt: new Date(Date.now() + 60 * 60_000),
          });
          const token = connectionCredentialPrefix + randomBytes(32).toString("base64url");
          await connections.connect(id, { accessHash: credentialHash(token) });
          return async (name: string, args: Record<string, unknown>) => {
            const response = await host.app.inject({
              method: "POST",
              url: mcpResourcePath,
              headers: {
                accept: "application/json, text/event-stream",
                authorization: `Bearer ${token}`,
                host: "cc-home.example.test",
                "mcp-protocol-version": "2025-11-25",
                "mcp-session-id": "detached",
                "x-forwarded-proto": "https",
              },
              payload: {
                jsonrpc: "2.0",
                id: 1,
                method: "tools/call",
                params: { name, arguments: args },
              },
            });
            expect(response.statusCode, response.body).toBe(200);
            return response.json<{
              result: { isError?: boolean; structuredContent?: Record<string, unknown> };
            }>().result;
          };
        };
        const careful = await agent("approval-required");
        const seen = await careful("opensteer_state", { area: "devices" });
        expect(seen.structuredContent, JSON.stringify(seen)).toMatchObject({
          view: { machines: [{ asleepSince: expect.any(String), canRunTasks: true }] },
        });
        // What the computer said it offers still holds: it never offered this access mode.
        const newTask = { title: "Morning work", message: "Start work", operationKey: "asleep" };
        const refused = await (await agent("full-access"))("opensteer_task_create", newTask);
        expect(refused.isError).toBe(true);
        expect(wakes).toHaveLength(0);
        // Its new task is queued there like any other work, and that wakes the computer.
        const created = await careful("opensteer_task_create", newTask);
        expect(created.isError, JSON.stringify(created)).not.toBe(true);
        const { taskId } = created.structuredContent!;
        expect(await host.store.listPendingCommands()).toContainEqual(
          expect.objectContaining({ type: "run.execute", threadId: taskId, environmentId }),
        );
        await expect.poll(() => wakes.length, { timeout: 10_000 }).toBe(1);
        const waiting = await careful("opensteer_state", { area: "devices" });
        expect(waiting.structuredContent).toMatchObject({
          view: {
            machines: [
              {
                workspaceReturn: {
                  reason: "waking",
                  expectedAt: expect.any(String),
                  expiresAt: expect.any(String),
                },
              },
            ],
          },
        });
        const sent = await careful("opensteer_task_send", {
          taskId,
          message: "Check again later",
          delivery: "queue",
        });
        expect(sent.structuredContent).toMatchObject({
          workspaceReturn: { reason: "waking", expectedAt: expect.any(String) },
          next: expect.stringMatching(/Waking.*Expected back.*opensteer_task_wait/),
        });
        const reply = await careful("opensteer_task_wait", { taskId, timeoutMs: 100 });
        expect(reply.structuredContent).toMatchObject({
          status: "timed_out",
          workspaceReturn: { reason: "waking", expectedAt: expect.any(String) },
          next: expect.stringMatching(/Waking.*Expected back.*opensteer_task_wait/),
        });
      }
      const turn = await host.store.enqueueThreadInput({
        threadId: thread.id,
        requestedBy: ownerId,
        idempotencyKey: "managed-workspace-turn",
        content: [{ type: "text", text: "Continue on Linux" }],
        policy: "queue",
        source: { kind: "human" },
      });
      if (!turn.command || !turn.run) throw new Error("Expected a queued Run on Linux");
      const pending = expect.objectContaining({
        id: turn.command.id,
        environmentId,
        runId: turn.run.id,
        status: "pending",
        type: "run.execute",
      });
      expect(await host.store.listPendingCommands()).toContainEqual(pending);
      await expect.poll(() => wakes.length, { timeout: 10_000 }).toBe(1);
      const queuedWake = wakes[0]!;
      expect(queuedWake.method).toBe("POST");
      expect(queuedWake.redirect).toBe("manual");
      const oidc = config.managedHome!.oidc;
      const authorization =
        "Basic " + Buffer.from(oidc.clientId + ":" + oidc.clientSecret).toString("base64");
      expect(new Headers(queuedWake.headers).get("authorization") === authorization).toBe(true);
      expect(WorkspaceWakeSchema.parse(JSON.parse(String(queuedWake.body)))).toEqual({
        requestId: permit.requestId,
        generation,
        authority: {
          canonicalOrigin: home,
          deploymentId: identity.deploymentId,
          hostKeyFingerprint: identity.hostKeyFingerprint,
        },
      });
      // Waking is advisory. Only the returning workspace can receive the command.
      expect(await host.store.listPendingCommands()).toContainEqual(pending);

      // A picker can outlive both permission changes and the entire enrollment.
      if (primary) {
        // A deployment-owned main is retired by a move, never by device removal.
        expect(computerFetch).toHaveBeenCalledTimes(2);
        await host.close();
        // An Account without a placement must leave the main without a browser.
        const probes: string[] = [];
        const prior = await createHostRuntime(config, {
          personalAccountGrantFetch: accountFetch,
          accountDirectoryFetch: account,
          accountControlFetch: async (url, init) => {
            const path = new URL(String(url)).pathname;
            if (path === "/v1/cloud-computers/browser/placement") {
              probes.push(path);
              return new Response(null, { status: 404 });
            }
            if (path.startsWith("/v1/cloud-computers/browser-pool/")) {
              probes.push("pool");
            }
            return account(url, init);
          },
        });
        try {
          if (prior.kind !== "personal") throw new Error("Expected a personal Home");
          expect(probes).toContain("/v1/cloud-computers/browser/placement");
          expect(probes).not.toContain("pool");
          expect(prior.browser.hosted).toBeUndefined();
          const saved = await prior.store.database
            .selectFrom("browserProfiles")
            .select("id")
            .where("hostedBrowserId", "is not", null)
            .execute();
          expect(saved).toEqual([]);
        } finally {
          await prior.close();
        }

        // Account can begin serving browsers after the Home is already up.
        for (const unavailable of [
          new Response(null, { status: 503 }),
          Response.json({ hosted: null }),
        ]) {
          let calls = 0;
          const waiting = await createHostRuntime(config, {
            personalAccountGrantFetch: accountFetch,
            accountDirectoryFetch: account,
            accountControlFetch: async (url, init) => {
              if (!String(url).endsWith("/browser/placement")) return account(url, init);
              return ++calls === 1
                ? unavailable
                : Response.json({ hosted: { browserId: "one" }, deviceExit: true });
            },
          });
          try {
            if (waiting.kind !== "personal") throw Error("Expected a personal Home");
            expect(calls).toBe(1);
            await expect
              .poll(() => waiting.browser.hosted?.exits, { timeout: 12_000 })
              .toBeDefined();
            expect(waiting.browser.hosted?.main.catalog.browserId).toBe("one");
            expect(calls).toBe(2);
          } finally {
            await waiting.close();
          }
        }

        // Account places this computer’s browser. Restart the Home
        // while Linux is asleep: the browser needs neither a Runner nor a pool slot.
        const issued = Promise.withResolvers<void>(),
          late = Promise.withResolvers<Response>();
        const ended = Promise.withResolvers<string>();
        const deviceSessionId = createId("authSession");
        const signedInAt = new Date(Date.now() - 60_000);
        const hostedFetch: typeof globalThis.fetch = async (url, init) => {
          const path = String(url).split("/browser/")[1];
          if (!path) return account(url, init);
          expect(new Headers(init?.headers).get("authorization")).toBe("Bearer " + hostCredential);
          const body = JSON.parse(String(init?.body));
          if (path === "placement") return Response.json({ hosted: { browserId: "one" } });
          if (path === "open") {
            expect(body).toEqual({
              deviceSessionId,
              // The website's own Account grant, though this Home did not issue its sign-in.
              grantId: "ahs_before-the-move",
              signedInAt: signedInAt.toISOString(),
              expiresAt: expect.any(String),
            });
            issued.resolve();
            return late.promise;
          }
          if (path === "end") {
            ended.resolve(body.deviceSessionId);
            return Response.json({ queued: true });
          }
          throw new Error("Unexpected browser request");
        };
        const reboot = await createHostRuntime(config, {
          personalAccountGrantFetch: accountFetch,
          accountControlFetch: hostedFetch,
          accountDirectoryFetch: account,
        });
        try {
          if (reboot.kind !== "personal") throw new Error("Expected a personal Home");
          const hosted = reboot.browser.hosted!;
          const boot = await reboot.browser.workspaceBootstrap(ownerId);
          expect(boot.placements).toContainEqual(
            expect.objectContaining({
              runnerId: linux.fence.runnerId,
              hosted: {
                browserId: "one",
                computerId: hosted.main.catalog.computerId,
                profileId: hosted.main.catalog.profileId,
              },
              runtimeId: null,
            }),
          );
          const sessions = reboot.store.database;
          const now = new Date(),
            expiresAt = new Date(+now + 60000);
          await sessions
            .insertInto("authSessions")
            .values({
              id: deviceSessionId,
              createdAt: signedInAt,
              updatedAt: now,
              absoluteExpiresAt: expiresAt,
              expiresAt,
              token: crypto.randomUUID(),
              deviceLabel: "Device",
              lastSeenAt: now,
              userId: ownerId,
              userAgent: null,
              ipAddress: null,
            })
            .execute();
          await sessions
            .insertInto("personalRemoteSessions")
            .values({
              authSessionId: deviceSessionId,
              createdAt: signedInAt,
              delivery: "cookie",
              routeGeneration: 1,
              routeKind: "connect",
              routeOrigin: home,
              accountGrantId: "ahs_before-the-move",
              accountGrantConfirmedAt: now,
            })
            .execute();
          const pending = hosted.open(ownerId, deviceSessionId, { browserId: "one", watch: false });
          await issued.promise;
          await sessions.deleteFrom("authSessions").where("id", "=", deviceSessionId).execute();
          late.resolve(
            Response.json({ url: "https://run.browsers.example/source/slot-1/?door=late" }),
          );
          expect(await pending).toEqual({ signedOut: true });
          expect(await ended.promise).toBe(deviceSessionId);
        } finally {
          await reboot.close();
        }

        // The placement probe runs ahead of listen. A silent Account must
        // not hold startup to the longer interactive browser-open deadline.
        const deadlines = vi.spyOn(AbortSignal, "timeout");
        let placementLimit: number | undefined;
        let timedOut = false;
        try {
          const recovered = await createHostRuntime(config, {
            personalAccountGrantFetch: accountFetch,
            accountDirectoryFetch: account,
            accountControlFetch: async (url, init) => {
              if (!String(url).endsWith("/browser/placement")) return hostedFetch(url, init);
              const signal = init?.signal;
              if (!signal) throw Error("Missing placement deadline");
              placementLimit = deadlines.mock.calls.find(
                (_, i) => deadlines.mock.results[i]?.value === signal,
              )?.[0];
              return new Promise<Response>((_, reject) => {
                signal.addEventListener(
                  "abort",
                  () => {
                    timedOut = true;
                    reject(signal.reason);
                  },
                  { once: true },
                );
              });
            },
          });
          try {
            expect(timedOut).toBe(true);
            expect(placementLimit).toBe(2000);
            if (recovered.kind !== "personal") throw Error("Expected a personal Home");
            expect(recovered.browser.hosted?.main.catalog.browserId).toBe("one");
          } finally {
            await recovered.close();
          }
        } finally {
          deadlines.mockRestore();
        }

        // A saved catalog survives an unreadable reply or denial. Opening still needs Account.
        for (const answer of [
          Response.json({ hosted: { browserId: 42 } }),
          new Response(null, { status: 403 }),
        ]) {
          const refused: string[] = [];
          const denied = await createHostRuntime(config, {
            personalAccountGrantFetch: accountFetch,
            accountDirectoryFetch: account,
            accountControlFetch: async (url, init) => {
              const path = new URL(String(url)).pathname;
              if (path === "/v1/cloud-computers/browser/placement") return answer;
              if (path.startsWith("/v1/cloud-computers/browser-pool/")) refused.push(path);
              return account(url, init);
            },
          });
          try {
            if (denied.kind !== "personal") throw new Error("Expected a personal Home");
            expect(denied.browser.hosted?.main.catalog.browserId).toBe("one");
          } finally {
            await denied.close();
          }
          expect(refused).toEqual([]);
        }
        return;
      }
      const runnerId = linux.fence.runnerId;
      const deviceId = await host.store.requireSelfDeviceId(runnerId);
      const agents = (allowed: boolean) =>
        db
          .updateTable("devices")
          .set({
            accessPolicy: sql`jsonb_set(access_policy, '{agents}', to_jsonb(${allowed}::boolean))`,
          })
          .where("id", "=", deviceId)
          .execute();
      await agents(false);
      expect(await hint()).toEqual({ environmentId, canWake: false });
      await expect(wake()).rejects.toMatchObject({ code: "conflict" });
      await agents(true);
      expect(await hint()).toEqual({ environmentId, canWake: true });
      await host.store.revokeRunner(runnerId, ownerId);
      expect(await hint()).toBeUndefined();
      await expect(wake()).rejects.toMatchObject({ code: "conflict" });
      // Owner and resumed watch used this client. The queued turn used the
      // Host's live dispatcher, and the rejected attempts sent nothing.
      expect(computerFetch).toHaveBeenCalledTimes(2);
    } finally {
      for (const socket of sockets) {
        socket.close();
        await closed(socket);
      }
      await database.drop();
      await rm(directory, { recursive: true, force: true });
    }
  },
  120_000,
);

/**
 * A stand-in for `cloudflared`: it answers its metrics `/ready` as a connected tunnel does, so the
 * Host can tell the Account its connector is up.
 */
const fakeCloudflared = `#!/usr/bin/env node
const at = process.argv[process.argv.indexOf("--metrics") + 1].split(":");
require("node:fs").readFileSync(process.argv[process.argv.indexOf("--token-file") + 1], "utf8");
require("node:http")
  .createServer((request, response) => response.writeHead(request.url === "/ready" ? 200 : 404).end())
  .listen(Number(at[1]), at[0]);
process.on("SIGTERM", () => setTimeout(() => {
  require("node:fs").writeFileSync(__dirname + "/connector-gone", "");
  process.exit(0);
}, 200));
`;

function connectMain(config: HostConfig, mainToken: string) {
  return connectPrimary(
    config.port,
    RunnerDescriptorSchema.parse({
      bootId: `rbt_${crypto.randomUUID()}`,
      capabilities: [runEventsCapability],
      modules: {
        agents: { environmentIds: [config.personal!.environmentId], harnessDrivers: [] },
      },
      name: "Hosting computer",
      runnerId: createId("runner"),
      runnerKind: "main",
      runtimeVersion: "integration",
    }),
    { token: mainToken },
  );
}

it("asks for its browser once it is claimed, when its own Runner was there first", async () => {
  const database = await cloneTestDatabase("host");
  const directory = await mkdtemp(join(tmpdir(), "opensteer-managed-first-"));
  const port = await freePort();
  const mainToken = randomBytes(32).toString("base64url");
  const config = managedConfig(database.url, directory, port, mainToken);
  let main: PrimaryConnection | undefined;
  const claiming = claimingAccount();
  try {
    const { host } = await ownTestDatabaseProducer(database.url, async () => {
      const runtime = await createHostRuntime(config, {
        personalAccountGrantFetch: accountFetch,
        accountControlFetch: claiming.fetch(async (url) =>
          String(url) === accountOrigin + "/v1/cloud-computers/browser/placement"
            ? Response.json({ hosted: { browserId: "first" } })
            : new Response(null, { status: 404 }),
        ),
        accountDirectoryFetch: async () => new Response(null, { status: 404 }),
      });
      if (runtime.kind !== "personal") throw new Error("Expected a Personal Home");
      return { host: runtime, close: () => runtime.close() };
    });
    await host.listen();
    main = await connectMain(config, mainToken);
    expect(host.browser.hosted).toBeUndefined();
    const { identity } = await discoverHome(host);
    expect(await claiming.claim(await assertion(identity))).toBeDefined();
    claiming.done();
    // Nobody signs in and the Runner stays connected.
    await expect
      .poll(() => host.browser.hosted?.main.catalog.browserId, { timeout: 10_000 })
      .toBe("first");
    expect(host.browser.hosted?.main.catalog.runnerId).toBe(main.fence.runnerId);
  } finally {
    main?.socket.close();
    if (main) await closed(main.socket);
    await database.drop();
    await rm(directory, { recursive: true, force: true });
  }
});

/** A canonical OpenSSH ed25519 public key, which a shell module advertises. */
function sshHostKey(): string {
  const raw = generateKeyPairSync("ed25519")
    .publicKey.export({ format: "der", type: "spki" })
    .subarray(-32);
  const field = (value: Buffer) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(value.length);
    return Buffer.concat([length, value]);
  };
  return `ssh-ed25519 ${Buffer.concat([field(Buffer.from("ssh-ed25519")), field(raw)]).toString("base64")}`;
}

it("lets in the browser beside it once it has an owner, as a browser and as nothing else", async () => {
  const database = await cloneTestDatabase("host");
  const directory = await mkdtemp(join(tmpdir(), "opensteer-managed-own-browser-"));
  const port = await freePort();
  const token = randomBytes(32).toString("hex");
  const config: HostConfig = {
    ...managedConfig(database.url, directory, port, undefined, true),
    initialBrowserRunnerEnrollmentToken: token,
  };
  const claiming = claimingAccount();
  const start = async () => {
    const { host } = await ownTestDatabaseProducer(database.url, async () => {
      const runtime = await createHostRuntime(config, {
        personalAccountGrantFetch: accountFetch,
        // Its Account gives this computer no browser at the hosted service.
        accountControlFetch: claiming.fetch(async (url) =>
          String(url) === accountOrigin + "/v1/cloud-computers/browser/placement"
            ? Response.json({ hosted: null })
            : new Response(null, { status: 404 }),
        ),
        defaultBrowserProfileName: "Personal",
        accountDirectoryFetch: async () => new Response(null, { status: 404 }),
      });
      if (runtime.kind !== "personal") throw new Error("Expected a Personal Home");
      return { host: runtime, close: () => runtime.close() };
    });
    await host.listen();
    return host;
  };
  const runnerId = createId("runner");
  // As `startBrowserRuntime` answers for it. It reports no profile storage over a given connection.
  const browserModule = {
    wireVersion: 2,
    runtimeId: "browser-runtime-integration",
    cdpBoundary: 1,
    sharedControl: 1,
  };
  const describe = (modules: object, capabilities: string[] = []) =>
    RunnerDescriptorSchema.parse({
      bootId: `rbt_${crypto.randomUUID()}`,
      capabilities,
      modules,
      name: "Whatever it calls itself",
      runnerId,
      runnerKind: "local",
      runtimeVersion: "integration",
    });
  const only = { browser: browserModule };
  const shell = { hostPublicKey: sshHostKey(), platform: "linux" };
  const agents = { environmentIds: [createId("environment")], harnessDrivers: [] };
  /** Everything it could want beside its browser, and what the Host must say to each. */
  const wider: [object, RegExp][] = [
    [{ ...only, shell }, /socket closed with 4003: .* does not allow the shell module/u],
    [{ ...only, agents }, /socket closed with 4003: .* does not allow the agents module/u],
    [{ shell }, /socket closed with 4003: .* does not allow the shell module/u],
  ];
  const sockets: PrimaryConnection["socket"][] = [];
  let runtime: Awaited<ReturnType<typeof startBrowserRuntime>> | undefined;
  const wake = vi.spyOn(OwnBrowserDoor.prototype, "wake");
  try {
    let host = await start();
    const db = () => host.store.database;
    // Nobody owns this Home yet, so there is nobody it could belong to.
    await expect(connectPrimary(port, describe(only), { token })).rejects.toThrow(/socket closed/u);
    expect(await db().selectFrom("runners").select("id").execute()).toEqual([]);
    const { identity } = await discoverHome(host);
    expect(await claiming.claim(await assertion(identity))).toBeDefined();
    claiming.done();
    const { id: ownerId } = await db().selectFrom("users").select("id").executeTakeFirstOrThrow();
    const ownBrowserDoor = wake.mock.contexts.at(-1);
    if (!(ownBrowserDoor instanceof OwnBrowserDoor)) throw new Error("Expected an own browser");
    const resources = new PersonalResources(
      {
        browser: host.browser,
        ownBrowserDoor,
        store: host.store,
        resourceRevisions: new ResourceRevisions(() => undefined),
      } as never,
      async () => [],
    );
    const availability = async () =>
      (await resources.detail(ownerId, { kind: "browser-availability" })).data;
    await expect(availability()).resolves.toEqual({
      kind: "browser-availability",
      available: false,
      ownBrowserStarting: true,
    });
    await expect
      .poll(
        async () => (await db().selectFrom("runnerEnrollments").select("name").execute()).length,
        { timeout: 10_000 },
      )
      .toBe(1);
    // The token makes a browser, and never a computer.
    for (const [modules, refusal] of wider)
      await expect(
        connectPrimary(port, describe(modules, [runEventsCapability]), { token }),
      ).rejects.toThrow(refusal);
    expect(await db().selectFrom("runners").select("id").execute()).toEqual([]);
    // Nor does it make one for anybody but the program beside the Home: not through the gateway
    // or the tunnel, whose answers come from this same address. And it is not spent by asking.
    const through = (headers: Record<string, string>) =>
      new WebSocket(`ws://127.0.0.1:${port}/internal/v1/runners`, { headers });
    const tunnels = [
      { "cf-connecting-ip": "203.0.113.7", "cf-ray": "1" },
      { "x-forwarded-for": "203.0.113.7" },
      { "x-forwarded-for": "127.0.0.1" },
    ];
    for (const headers of tunnels)
      await expect(
        connectPrimary(port, describe(only), { token }, through(headers)),
      ).rejects.toThrow(/socket closed with 4003: Runner enrollment failed/u);
    // It may call itself capable of whatever it likes.
    const primary = await connectPrimary(port, describe(only, [runnerPowerStateCapability]), {
      token,
    });
    sockets.push(primary.socket);
    await expect(availability()).resolves.toMatchObject({ ownBrowserStarting: true });
    runtime = await startBrowserRuntime(port, "", { primary });
    await expect
      .poll(async () => (await host.browser.workspaceBootstrap(ownerId)).available, {
        timeout: 10_000,
      })
      .toBe(true);
    // This fixture has only a browser. Reading available placements also needs Agent home.
    expect(ownBrowserDoor.starting).toBe(false);
    expect((await host.browser.workspaceBootstrap(ownerId)).profileHomes).toEqual([runnerId]);
    expect(
      await db()
        .selectFrom("runners")
        .select(["id", "name", "kind", "ownerUserId", "allowedModules"])
        .execute(),
    ).toEqual([
      {
        id: runnerId,
        name: "Cloud Browser",
        kind: "local",
        ownerUserId: ownerId,
        allowedModules: ["browser"],
      },
    ]);
    const { devices } = await accessView(db(), ownerId);
    expect(devices).toMatchObject([
      { name: "Cloud Browser", apps: null, files: null, features: [] },
    ]);

    // It says that it is here, and is heard.
    const heard = waitForMessage(
      primary.socket,
      (message) => message.type === "host.connection.lease-renewed",
    );
    primary.socket.send(
      JSON.stringify({
        ...primary.fence,
        activeRunIds: [],
        activeTriggerOccurrenceIds: [],
        activeWatchActivationIds: [],
        sentAt: new Date().toISOString(),
        type: "runner.heartbeat",
      }),
    );
    await heard;
    // What a computer may say, it may not: nothing comes of it, and the connection ends.
    const ended = closed(primary.socket);
    primary.socket.send(JSON.stringify({ ...primary.fence, type: "runner.power.sleeping" }));
    await ended;
    await expect(availability()).resolves.toEqual({
      kind: "browser-availability",
      available: false,
    });
    expect(await db().selectFrom("devices").select("asleepSince").execute()).toEqual([
      { asleepSince: null },
    ]);
    const { privateKey } = primary;
    // Its key alone makes no computer of it either.
    for (const [modules, refusal] of wider)
      await expect(
        connectPrimary(port, describe(modules, [runEventsCapability]), { privateKey }),
      ).rejects.toThrow(refusal);

    for (const headers of tunnels)
      await expect(
        connectPrimary(port, describe(only), { privateKey }, through(headers)),
      ).rejects.toThrow(/socket closed with 4003: Runner authentication failed/u);

    // A Home that starts again finds the same device, and makes no second one.
    await runtime.close();
    await host.close();
    host = await start();
    const again = await connectPrimary(port, describe(only), { privateKey });
    sockets.push(again.socket);
    expect(again.fence.runnerId).toBe(runnerId);
    expect(await db().selectFrom("runners").select("id").execute()).toHaveLength(1);
    expect(await db().selectFrom("runnerEnrollments").select("id").execute()).toHaveLength(1);
    const other = describe(only);
    await expect(
      connectPrimary(port, { ...other, runnerId: createId("runner") }, { token }),
    ).rejects.toThrow(/socket closed with 4003: .* already bound to another identity/u);
  } finally {
    wake.mockRestore();
    for (const socket of sockets) socket.close();
    await runtime?.close().catch(() => undefined);
    await database.drop();
    await rm(directory, { recursive: true, force: true });
  }
});

it("takes another Linux machine in the place of its main computer, and hears the first no more", async () => {
  const database = await cloneTestDatabase("host");
  const directory = await mkdtemp(join(tmpdir(), "opensteer-managed-replaced-"));
  const port = await freePort();
  const config = managedConfig(database.url, directory, port, undefined, true);
  const id = CloudComputerIdSchema.parse(cloudComputerId);
  const subject = "acct_0192f4a1-2222-4000-8000-000000000002";
  const newPermit = () => ({
    requestId: crypto.randomUUID(),
    proof: randomBytes(32).toString("base64url"),
  });
  let permit = newPermit();
  const claiming = claimingAccount();
  const sockets: PrimaryConnection["socket"][] = [];
  try {
    const account = claiming.fetch(async (url, init) => {
      if (String(url) !== accountOrigin + managedWorkspaceCheckPath(id))
        return new Response(null, { status: 404 });
      const check = WorkspacePermitCheckSchema.parse(JSON.parse(String(init?.body)));
      return check.permit.proof === permit.proof
        ? Response.json({ subject, requestId: permit.requestId, personalLinux: true })
        : new Response(null, { status: 403 });
    });
    const { host } = await ownTestDatabaseProducer(database.url, async () => {
      const runtime = await createHostRuntime(config, {
        personalAccountGrantFetch: accountFetch,
        accountControlFetch: account,
        accountDirectoryFetch: async () => new Response(null, { status: 404 }),
      });
      if (runtime.kind !== "personal") throw new Error("Expected a Personal Home");
      return { host: runtime, close: () => runtime.close() };
    });
    await host.listen();
    const { identity } = await discoverHome(host);
    expect(await claiming.claim(await assertion(identity, { subject }))).toBeDefined();
    claiming.done();
    const join = async () => {
      const answer = await host.app.inject({
        method: "POST",
        url: managedWorkspaceEnrollmentPath,
        headers: { host: "cc-home.example.test", "x-forwarded-proto": "https" },
        payload: permit,
      });
      expect(answer.statusCode, answer.body).toBe(200);
      return answer.json<{ token: string; mainEnvironment: string; runnerId?: string }>();
    };
    const descriptor = (runnerId: string) =>
      RunnerDescriptorSchema.parse({
        bootId: `rbt_${crypto.randomUUID()}`,
        capabilities: [runEventsCapability],
        modules: {
          agents: { environmentIds: [config.personal!.environmentId], harnessDrivers: [] },
        },
        name: "A name of its own",
        runnerId,
        runnerKind: "main",
        runtimeVersion: "integration",
      });
    const first = await join();
    // Nothing to replace yet: the machine chooses its own id.
    expect(first).not.toHaveProperty("runnerId");
    const runnerId = createId("runner");
    const one = await connectPrimary(port, descriptor(runnerId), { token: first.token });
    sockets.push(one.socket);
    const names = () =>
      Promise.all(
        (["runners", "executionEnvironments"] as const).map(async (table) => {
          const row = host.store.database.selectFrom(table).select("name");
          return (await row.where("kind", "=", "main").executeTakeFirstOrThrow()).name;
        }),
      );
    // Called what its person knows it as, on every screen and by agents.
    expect(await names()).toEqual(["Cloud Computer", "Cloud Computer"]);
    await host.store.database
      .updateTable("runners")
      .set({ name: "Ada's computer" })
      .where("kind", "=", "main")
      .execute();
    await host.store.database
      .updateTable("executionEnvironments")
      .set({ name: "Ada's computer" })
      .where("kind", "=", "main")
      .execute();

    permit = newPermit();
    const second = await join();
    expect(second).toMatchObject({ runnerId, mainEnvironment: config.personal!.environmentId });
    // The first works on until the other machine has come.
    expect(one.socket.readyState).toBe(1);
    const gone = closed(one.socket);
    const two = await connectPrimary(port, descriptor(runnerId), { token: second.token });
    sockets.push(two.socket);
    await gone;
    expect(two.fence.runnerId).toBe(runnerId);
    // It is the same computer, so it keeps the name its person gave it.
    expect(await names()).toEqual(["Ada's computer", "Ada's computer"]);
    // The first machine's key speaks for nobody any more, whoever holds it.
    const refused = new WebSocket(`ws://127.0.0.1:${port}/internal/v1/runners`);
    const ended = closed(refused);
    void connectPrimary(port, descriptor(runnerId), { privateKey: one.privateKey }, refused).catch(
      () => undefined,
    );
    await ended;
    expect(two.socket.readyState).toBe(1);
    // The Home wakes the machine of the newest permit, and no other.
    expect(
      await host.store.database
        .selectFrom("runnerEnrollments")
        .innerJoin("runners", "runners.enrollmentTokenHash", "runnerEnrollments.tokenHash")
        .select("runnerEnrollments.idempotencyKey")
        .where("runners.id", "=", runnerId as never)
        .execute(),
    ).toEqual([{ idempotencyKey: `managed-workspace-${permit.requestId}` }]);
  } finally {
    for (const socket of sockets) {
      socket.close();
      await closed(socket);
    }
    await database.drop();
    await rm(directory, { recursive: true, force: true });
  }
});

it("keeps a browser the Account no longer names, with its tabs, until the person deletes it", async () => {
  const database = await cloneTestDatabase("host");
  const directory = await mkdtemp(join(tmpdir(), "opensteer-managed-replaced-"));
  const port = await freePort();
  const mainToken = randomBytes(32).toString("base64url");
  const config = managedConfig(database.url, directory, port, mainToken);
  let main: PrimaryConnection | undefined;
  let answer: { hosted: { browserId: string } | number; browsers?: object[] } = {
    hosted: { browserId: "first" },
  };
  const asked: (string | null)[] = [];
  let closes = "first";
  /** What the Account was asked to open, by name. */
  const opened: (string | undefined)[] = [];
  /** The sign-ins the Account was told have ended. */
  const ended: string[] = [];
  const claiming = claimingAccount();
  const start = async () =>
    (
      await ownTestDatabaseProducer(database.url, async () => {
        const runtime = await createHostRuntime(config, {
          personalAccountGrantFetch: accountFetch,
          accountControlFetch: claiming.fetch(async (url, init) => {
            const [, action] = String(url).split("/v1/cloud-computers/browser/");
            if (action === "end") {
              ended.push(JSON.parse(String(init?.body)).deviceSessionId);
              return Response.json({ queued: true });
            }
            if (action === "open") {
              const { browserId } = JSON.parse(String(init?.body));
              opened.push(browserId);
              // As an Account from before the list does.
              if (browserId && !("browsers" in answer)) return new Response(null, { status: 400 });
              return Response.json(
                (browserId ?? Object(answer.hosted).browserId) === closes
                  ? { closed: true }
                  : { url: "https://browsers.example/" },
              );
            }
            if (action !== "placement") return new Response(null, { status: 404 });
            asked.push(new Headers(init?.headers).get(homeKeepsBrowsersHeader));
            return Response.json(answer);
          }),
          accountDirectoryFetch: async () => new Response(null, { status: 404 }),
        });
        if (runtime.kind !== "personal") throw new Error("Expected a Personal Home");
        return { host: runtime, close: () => runtime.close() };
      })
    ).host;
  const open = async (host: PersonalHostRuntime, browserId: string, id: string) => {
    await expect
      .poll(() => host.browser.hosted?.main.catalog.browserId, { timeout: 10_000 })
      .toBe(browserId);
    const { catalog } = host.browser.hosted!.main;
    const url = "https://example.test/" + id;
    const tab = { id, title: id, url, openerId: null, documentId: "doc" };
    await catalog.hint({ browserId, tabs: [tab], closed: [], visits: [] });
    return catalog;
  };
  try {
    let host = await start();
    await host.listen();
    main = await connectPrimary(
      port,
      RunnerDescriptorSchema.parse({
        bootId: `rbt_${crypto.randomUUID()}`,
        capabilities: [runEventsCapability],
        modules: {
          agents: { environmentIds: [config.personal!.environmentId], harnessDrivers: [] },
        },
        name: "Hosting computer",
        runnerId: createId("runner"),
        runnerKind: "main",
        runtimeVersion: "integration",
      }),
      { token: mainToken },
    );
    const { identity } = await discoverHome(host);
    expect(await claiming.claim(await assertion(identity))).toBeDefined();
    claiming.done();
    const first = await open(host, "first", "old");
    const listed = async () => {
      const { layout, rows } = await first.tabs.snapshot(first.ownerId);
      return { rows: rows.map((row) => row.id), layout: tabLayoutIds(layout) };
    };
    expect(await listed()).toEqual({ rows: [first.id("old")], layout: [first.id("old")] });
    main.socket.close();
    await closed(main.socket);
    main = undefined;
    await host.close();

    // An Account from before the list: it names another browser, and nothing about this one.
    answer = { hosted: { browserId: "second" } };
    host = await start();
    const second = await open(host, "second", "new");
    const { ownerId } = second;
    expect(ownerId).toBe(first.ownerId);
    const shown = async () => {
      const { profiles, placements } = await host.browser.workspaceBootstrap(ownerId);
      const [place] = placements.filter((placement) => placement.hosted);
      const { layout, rows } = await new TabStore(host.store.database).snapshot(ownerId);
      expect(rows.map((row) => row.id).sort()).toEqual([...tabLayoutIds(layout)].sort());
      return {
        profiles: profiles.map(({ id }) => id).sort(),
        main: place?.hosted?.browserId,
        others: place?.hostedOthers?.map(({ browserId, missing }) => [browserId, missing]),
        available: place?.available,
        tabs: rows.map((row) => row.id).sort(),
      };
    };
    const both = {
      profiles: [first.profileId, second.profileId].sort(),
      tabs: [first.id("old"), second.id("new")].sort(),
      available: true,
    };
    expect(await shown()).toEqual({ ...both, main: "second", others: [["first", "unlisted"]] });

    // Opening one that answers "closed" asks again. This time the Account keeps a list, and the
    // first browser is there after all.
    const sessionId = createId("authSession");
    const now = new Date();
    const expiresAt = new Date(+now + 60_000);
    await host.store.database
      .insertInto("authSessions")
      .values({
        id: sessionId,
        createdAt: now,
        updatedAt: now,
        absoluteExpiresAt: expiresAt,
        expiresAt,
        token: crypto.randomUUID(),
        deviceLabel: "Device",
        lastSeenAt: now,
        userId: ownerId,
        userAgent: null,
        ipAddress: null,
      })
      .execute();
    const askAgain = async (next: typeof answer) => {
      const before = asked.length;
      answer = next;
      // It does not open, one way or the other. That is what makes the Home ask.
      await host.browser
        .hosted!.open(ownerId, sessionId, { browserId: "first", watch: false })
        .catch(() => {});
      await expect.poll(() => asked.length).toBe(before + 1);
    };
    const list = (...browsers: object[]) => ({
      hosted: { browserId: "second" },
      browsers: [{ browserId: "second", main: true }, ...browsers],
    });
    await askAgain(list({ browserId: "first", main: false }, { browserId: "third", main: false }));
    await expect
      .poll(async () => (await shown()).others)
      .toEqual([
        ["first", undefined],
        ["third", undefined],
      ]);
    // Without a word of the third, nothing was ever in it: it goes. The first is erased, and says so.
    await askAgain(
      list(
        { browserId: "first", main: false, erased: true },
        { browserId: "never-here", main: false, erased: true },
      ),
    );
    const erased = { ...both, main: "second", others: [["first", "erased"]] };
    await expect.poll(shown).toEqual(erased);

    // The Account goes back to a version from before the list. The main browser is refused once, by
    // name, and then opens as it always did.
    answer = { hosted: { browserId: "second" } };
    const openMain = () =>
      host.browser.hosted!.open(ownerId, sessionId, { browserId: "second", watch: false });
    await expect(openMain()).rejects.toMatchObject({ code: "runner_offline" });
    await expect
      .poll(() => openMain().catch(() => null))
      .toEqual({
        url: "https://browsers.example/",
      });
    // What was erased stays so, also when nobody speaks of it.
    await expect.poll(shown).toEqual(erased);
    // And comes back.
    // One that was erased is not asked for any more, so it is the main one that makes the Home ask.
    closes = "second";
    const hear = async (next: typeof answer) => {
      const before = asked.length;
      answer = next;
      await openMain().catch(() => {});
      await expect.poll(() => asked.length).toBe(before + 1);
    };
    await hear(list({ browserId: "first", main: false, erased: true }));
    await expect.poll(shown).toEqual(erased);

    // An agent that goes on asking for what does not open is no reason to go on asking the Account.
    const questions = asked.length;
    for (let i = 0; i < 50; i++)
      await expect(host.browser.hosted!.main.agent()).rejects.toMatchObject({
        code: "runner_offline",
      });
    expect(asked.length - questions).toBeLessThanOrEqual(1);

    // An Account that cannot be reached changes nothing, across a restart too.
    await hear({ hosted: 42 });
    expect(await shown()).toEqual(erased);
    await host.close();
    answer = { hosted: 42 };
    host = await start();
    // Silence says nothing against any of them: neither the tabs nor the person's right to delete
    // one depend on it. Each is asked for by name, whatever the Account calls its main one.
    expect(await shown()).toEqual({ ...both, main: "first", others: [["second", undefined]] });
    for (const { profileId } of [first, second])
      await expect(host.browser.deleteProfile({ ownerId, profileId })).rejects.toMatchObject({
        code: "conflict",
      });
    opened.length = 0;
    await host.browser
      .hosted!.open(ownerId, sessionId, { browserId: "first", watch: false })
      .catch(() => {});
    expect(opened).toEqual(["first"]);
    // What says it was erased is asked again. Only the person's word removes it.
    await host.close();
    answer = list({ browserId: "first", main: false, erased: true });
    host = await start();
    expect(await shown()).toEqual(erased);
    // The Account lists it again as there, with a new one. While the Home takes in the new one, the
    // person deletes the first: the answer on its way does not bring it back.
    const { store } = host;
    const taking = Promise.withResolvers<void>();
    const taken = Promise.withResolvers<void>();
    const returnProfile = store.returnHostedBrowserProfile.bind(store);
    const returning = vi
      .spyOn(store, "returnHostedBrowserProfile")
      .mockImplementationOnce(async (input) => {
        taking.resolve();
        await taken.promise;
        return returnProfile(input);
      });
    answer = list({ browserId: "first", main: false }, { browserId: "fifth", main: false });
    closes = "second";
    await openMain();
    await taking.promise;
    await host.browser.deleteProfile({ ownerId, profileId: first.profileId });
    taken.resolve();
    await expect.poll(async () => (await shown()).others).toEqual([["fifth", undefined]]);
    returning.mockRestore();

    // The other way round: the answer is taken in while the deletion is still ending.
    const fifth = host.browser.hosted!.ofBrowser("fifth")!;
    const kept = { id: "kept", title: "kept", url: "https://example.test/kept", openerId: null };
    await fifth.catalog.hint({
      browserId: "fifth",
      tabs: [{ ...kept, documentId: "doc" }],
      closed: [],
      visits: [],
    });
    answer = list();
    await openMain();
    await expect.poll(() => fifth.missing).toBe("unlisted");
    const deleted = Promise.withResolvers<void>();
    const ending = Promise.withResolvers<void>();
    const deleteProfile = store.deleteBrowserProfile.bind(store);
    const deleting = vi
      .spyOn(store, "deleteBrowserProfile")
      .mockImplementationOnce(async (input) => {
        const result = await deleteProfile(input);
        deleted.resolve();
        await ending.promise;
        return result;
      });
    const { profileId } = fifth.catalog;
    const deletion = host.browser.deleteProfile({ ownerId, profileId });
    await deleted.promise;
    answer = list({ browserId: "fifth", main: false });
    await openMain();
    await expect.poll(() => fifth.missing).toBeUndefined();
    ending.resolve();
    await deletion;
    expect((await shown()).others).toBeUndefined();
    deleting.mockRestore();
    const alone = {
      profiles: [second.profileId],
      main: "second",
      others: undefined,
      tabs: [second.id("new")],
      available: true,
    };
    expect(await shown()).toEqual(alone);
    // It never comes back, however often the Account names it.
    const fourth = { browserId: "fourth", main: false };
    const profile = expect.any(String);
    await hear(list({ browserId: "first", main: false }, fourth));
    const two = { ...alone, profiles: [profile, profile], others: [["fourth", undefined]] };
    await expect.poll(shown).toEqual(two);
    // Not even as the main one. What is here stays in front, and says that it cannot open.
    await hear({
      hosted: { browserId: "first" },
      browsers: [{ browserId: "first", main: true }],
    });
    await expect
      .poll(shown)
      .toEqual({ ...two, others: [["fourth", "unlisted"]], available: false });
    opened.length = 0;
    await hear(list(fourth));
    expect(opened).toEqual([]);
    await expect.poll(shown).toEqual(two);
    await hear(list());
    await expect.poll(shown).toEqual(alone);
    expect(new Set(asked)).toEqual(new Set(["1"]));

    // The person signs out in a way this process never hears of. Only the database tells it.
    expect(ended).not.toContain(sessionId);
    const other = createDatabase({ connectionString: database.url, maxConnections: 1 });
    try {
      await other.deleteFrom("authSessions").where("id", "=", sessionId).execute();
    } finally {
      await other.destroy();
    }
    await expect.poll(() => ended, { timeout: 5_000 }).toContain(sessionId);
  } finally {
    main?.socket.close();
    if (main) await closed(main.socket);
    await database.drop();
    await rm(directory, { recursive: true, force: true });
  }
});

it("makes, names and erases cloud browsers with its Account, whatever answer is lost", async () => {
  const database = await cloneTestDatabase("host");
  const directory = await mkdtemp(join(tmpdir(), "opensteer-managed-profiles-"));
  const port = await freePort();
  const mainToken = randomBytes(32).toString("base64url");
  const config = managedConfig(database.url, directory, port, mainToken);
  let main: PrimaryConnection | undefined;
  // The Account as it will be: a list, its limit, and one browser for each key.
  type Kept = { name?: string; key?: string; erasing?: number; byPerson?: true };
  const account = new Map<string, Kept>([["main", {}]]);
  const limit = 3;
  const calls: [string, Record<string, string>][] = [];
  /** The next call of this kind is done, and its answer never arrives. */
  let lost: string | undefined;
  /** An answer about a name waits for this. */
  let hold: PromiseWithResolvers<void> | undefined;
  const live = () => [...account.values()].filter(({ erasing }) => erasing === undefined).length;
  const shape = ([browserId, { name, erasing, byPerson }]: [string, Kept]) => ({
    browserId,
    main: browserId === "main",
    colour: browserId === "main" ? 0 : 3,
    ...(name ? { name } : {}),
    ...(erasing === undefined ? {} : { erased: true }),
    ...(byPerson ? { erasedByPerson: byPerson } : {}),
  });
  const answerTo = (action: string, body: Record<string, string>): object => {
    const kept = account.get(body.browserId ?? "");
    switch (action) {
      case "placement":
        return {
          hosted: { browserId: "main" },
          browsers: [...account].map(shape),
          room: limit - live(),
        };
      case "make": {
        const known = [...account].find(([, { key }]) => key === body.key);
        if (known) return { browser: shape(known) };
        if (live() >= limit) return { noRoom: true, limit };
        const made: [string, Kept] = ["x-" + account.size, { name: body.name!, key: body.key! }];
        account.set(...made);
        return { browser: shape(made) };
      }
      case "name":
        if (!kept || kept.erasing !== undefined) return { closed: true };
        kept.name = body.name!;
        if (kept.name === "Personal") account.get("main")!.name = "Personal 2";
        return { browser: shape([body.browserId!, kept]) };
      case "erase":
        if (!kept) return { closed: true };
        if (kept.name === "Personal") {
          account.get("main")!.name = "Personal";
          kept.erasing = 0;
          return { erased: true };
        }
        // It takes a moment.
        kept.erasing = (kept.erasing ?? 3) - 1;
        return kept.erasing > 0 ? { erasing: true } : { erased: true };
      default:
        return { queued: true };
    }
  };
  const claiming = claimingAccount();
  const start = async () =>
    (
      await ownTestDatabaseProducer(database.url, async () => {
        const runtime = await createHostRuntime(config, {
          personalAccountGrantFetch: accountFetch,
          accountControlFetch: claiming.fetch(async (url, init) => {
            const [, action] = String(url).split("/v1/cloud-computers/browser/");
            if (!action) return new Response(null, { status: 404 });
            const body = JSON.parse(String(init?.body));
            if (action !== "placement") calls.push([action, body]);
            const answer = answerTo(action, body);
            if (action === "name") await hold?.promise;
            if (lost === action) {
              lost = undefined;
              throw new TypeError("The answer was lost");
            }
            return Response.json(answer);
          }),
          accountDirectoryFetch: async () => new Response(null, { status: 404 }),
        });
        if (runtime.kind !== "personal") throw new Error("Expected a Personal Home");
        return { host: runtime, close: () => runtime.close() };
      })
    ).host;
  try {
    let host = await start();
    await host.listen();
    main = await connectPrimary(
      port,
      RunnerDescriptorSchema.parse({
        bootId: `rbt_${crypto.randomUUID()}`,
        capabilities: [runEventsCapability],
        modules: {
          agents: { environmentIds: [config.personal!.environmentId], harnessDrivers: [] },
        },
        name: "Hosting computer",
        runnerId: createId("runner"),
        runnerKind: "main",
        runtimeVersion: "integration",
      }),
      { token: mainToken },
    );
    const { identity } = await discoverHome(host);
    expect(await claiming.claim(await assertion(identity))).toBeDefined();
    claiming.done();
    await expect.poll(() => host.browser.hosted?.room, { timeout: 10_000 }).toBe(2);
    const { ownerId, runnerId } = host.browser.hosted!.main.catalog;
    const make = (name: string, idempotencyKey: string = crypto.randomUUID()) =>
      host.browser.createProfile({ ownerId, name, homeRunnerId: runnerId, idempotencyKey });
    const shown = async () => {
      const { profiles, placements, profileDeletions } =
        await host.browser.workspaceBootstrap(ownerId);
      const place = placements.find((placement) => placement.hosted);
      return {
        profiles: profiles.map(({ name }) => name).sort(),
        room: place?.hostedRoom,
        erasing: profileDeletions?.length ?? 0,
      };
    };
    const names = () => [...account.values()].map(({ name }) => name);

    // Made once, however often it is asked for.
    const work = await make("Work", "make-work");
    expect(work).toMatchObject({ name: "Work", homeRunnerId: runnerId, colour: 3 });
    expect((await host.browser.workspaceBootstrap(ownerId)).profiles).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ colour: 0 }),
        expect.objectContaining({ id: work.id, colour: 3 }),
      ]),
    );
    expect(await make("Work", "make-work")).toEqual(work);
    expect(await shown()).toEqual({ profiles: ["Cloud Computer", "Work"], room: 1, erasing: 0 });
    // Its answer is lost: that is said, never that it failed. The list brings it, and the same
    // request finds it.
    lost = "make";
    await expect(make("Shop", "make-shop")).rejects.toMatchObject({
      reason: "outcome-unknown",
      message: "Couldn’t confirm the new profile. It appears here if it was made.",
    });
    await expect.poll(async () => (await shown()).profiles, { timeout: 4_000 }).toContain("Shop");
    expect((await make("Shop", "make-shop")).name).toBe("Shop");
    expect(account.size).toBe(3);
    await expect(make("More")).rejects.toMatchObject({
      code: "conflict",
      message: "This Cloud Computer has room for 3 browser profiles.",
    });

    // A name given here reaches the Account. When the answer to that is lost, the next list has it.
    lost = "name";
    await host.browser.renameProfile({ ownerId, profileId: work.id, name: "Office" });
    await expect.poll(names, { timeout: 10_000 }).toEqual([undefined, "Office", "Shop"]);
    await host.browser.hosted!.refresh!();
    const told = () => calls.filter(([action]) => action === "name").length;
    expect(told()).toBe(1);
    // One given in another app of the person's arrives here, and is not sent back.
    account.get("x-1")!.name = "Studio";
    await host.browser.hosted!.refresh!();
    expect((await shown()).profiles).toEqual(["Cloud Computer", "Shop", "Studio"]);
    // Given here and heard there, and at once given anew there: the later one counts.
    const { id: shop } = await make("Shop", "make-shop");
    await host.browser.renameProfile({ ownerId, profileId: shop, name: "Store" });
    await expect.poll(told, { timeout: 10_000 }).toBe(2);
    account.get("x-2")!.name = "Shop";
    await host.browser.hosted!.refresh!();
    expect((await shown()).profiles).toEqual(["Cloud Computer", "Shop", "Studio"]);
    // Given and taken back while the Account is hearing of it.
    const hearing = (hold = Promise.withResolvers<void>());
    await host.browser.renameProfile({ ownerId, profileId: shop, name: "Kiosk" });
    await expect.poll(told, { timeout: 10_000 }).toBe(3);
    await host.browser.renameProfile({ ownerId, profileId: shop, name: "Shop" });
    hold = undefined;
    hearing.resolve();
    await expect.poll(told, { timeout: 10_000 }).toBe(4);
    await host.browser.hosted!.refresh!();
    expect((await shown()).profiles).toEqual(["Cloud Computer", "Shop", "Studio"]);
    expect(names()).toEqual([undefined, "Studio", "Shop"]);
    // The Account's own word for a main one that nobody has named takes the place of the Home's.
    account.get("main")!.name = "Personal";
    await host.browser.hosted!.refresh!();
    expect((await shown()).profiles).toEqual(["Personal", "Shop", "Studio"]);
    // A name given here can also change another browser's name on the Account list.
    await host.browser.renameProfile({ ownerId, profileId: shop, name: "Personal" });
    await expect
      .poll(async () => (await shown()).profiles, { timeout: 4_000 })
      .toEqual(["Personal", "Personal 2", "Studio"]);
    account.get("main")!.name = "Personal";
    account.get("x-2")!.name = "Shop";
    await host.browser.hosted!.refresh!();
    expect((await shown()).profiles).toEqual(["Personal", "Shop", "Studio"]);
    account.get("main")!.name = "Mail";
    await host.browser.hosted!.refresh!();
    expect((await shown()).profiles).toEqual(["Mail", "Shop", "Studio"]);
    expect(told()).toBe(5);

    // Deleted here: gone at once, and shown as not erased until the Account says that it is, also
    // when the Home starts again in between.
    await expect(
      host.browser.deleteProfile({
        ownerId,
        profileId: host.browser.hosted!.main.catalog.profileId,
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    lost = "erase";
    await host.browser.deleteProfile({ ownerId, profileId: work.id });
    expect(await shown()).toMatchObject({ profiles: ["Mail", "Shop"], erasing: 1 });
    // The Home goes on asking by itself.
    const erases = () => calls.filter(([action]) => action === "erase").length;
    await expect.poll(erases, { timeout: 10_000 }).toBe(2);
    expect((await shown()).erasing).toBe(1);
    // No computer is asked to erase it.
    expect(await host.store.listBrowserProfileErasureJobs(runnerId)).toEqual([]);
    main.socket.close();
    await closed(main.socket);
    main = undefined;
    await host.close();
    host = await start();
    await expect.poll(async () => (await shown()).erasing, { timeout: 20_000 }).toBe(0);
    expect(account.get("x-1")!.erasing).toBeLessThanOrEqual(0);
    // It is still on the Account's list, as erased, and does not come back.
    await host.browser.hosted!.refresh!();
    expect(await shown()).toEqual({ profiles: ["Mail", "Shop"], room: 1, erasing: 0 });
    expect((await make("Again")).name).toBe("Again");

    // Erased, and nobody says that it was the person: it stays, and says so.
    const asked = account.get("x-2")!;
    asked.erasing = 0;
    await host.browser.hosted!.refresh!();
    expect(host.browser.hosted!.ofBrowser("x-2")!.missing).toBe("erased");
    expect((await shown()).profiles).toEqual(["Again", "Mail", "Shop"]);
    // They erased it in another app of theirs: it goes here, too, as if they had said so here.
    asked.byPerson = true;
    await host.browser.hosted!.refresh!();
    await expect
      .poll(shown, { timeout: 10_000 })
      .toEqual({ profiles: ["Again", "Mail"], room: 1, erasing: 0 });
    expect(host.browser.hosted!.ofBrowser("x-2")).toBeUndefined();
    // A completed erasure frees a name, too.
    account.get("main")!.name = "Personal 2";
    const personal = await make("Personal");
    expect((await shown()).profiles).toEqual(["Again", "Personal", "Personal 2"]);
    await host.browser.deleteProfile({ ownerId, profileId: personal.id });
    await expect
      .poll(async () => (await shown()).profiles, { timeout: 4_000 })
      .toEqual(["Again", "Personal"]);
    account.get("main")!.name = "Mail";
    // An empty further browser has an explicit name, even if it matches a default for the main one.
    account.set("x-5", { name: "Cloud Computer" });
    account.get("x-3")!.name = "Personal";
    await host.browser.hosted!.refresh!();
    account.delete("x-3");
    account.delete("x-5");
    await host.browser.hosted!.refresh!();
    expect((await shown()).profiles).toEqual(["Cloud Computer", "Mail", "Personal"]);
    expect(host.browser.hosted!.ofBrowser("x-3")!.missing).toBe("unlisted");
  } finally {
    main?.socket.close();
    if (main) await closed(main.socket);
    await database.drop();
    await rm(directory, { recursive: true, force: true });
  }
}, 120_000);

it("is reached at its Opensteer's stable address, and the route survives the Host that made it", async () => {
  const database = await cloneTestDatabase("host");
  const directory = await mkdtemp(join(tmpdir(), "opensteer-managed-connect-"));
  const mainToken = randomBytes(32).toString("base64url");
  const config = managedConfig(database.url, directory, await freePort(), mainToken);
  let main: PrimaryConnection | undefined;
  const binary = join(directory, "cloudflared");
  await writeFile(binary, fakeCloudflared, { mode: 0o755 });
  const projections: ReturnType<typeof ConnectProjectionRequestSchema.parse>[] = [];
  const provisions: unknown[] = [];
  let stable = "";
  // The Account: its JWKS, the Connect credential for this Deployment's one address, and the
  // projection the Home publishes with it.
  const account: typeof globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url === `${accountOrigin}/api/auth/jwks`) return accountFetch(input, init);
    if (url === `${accountOrigin}/v1/host/browser-sessions`) return Response.json({ ended: [] });
    if (url === `${accountOrigin}/v1/host/connect/provision`) {
      const body = JSON.parse(String(init?.body)) as {
        hostInstanceId: string;
        localOrigin: string;
      };
      provisions.push(body);
      return Response.json({
        canonicalOrigin: home,
        deploymentId: identity.deploymentId,
        connectorCredentialGeneration: 1,
        hostInstanceId: body.hostInstanceId,
        hostKeyFingerprint: identity.hostKeyFingerprint,
        routeOrigin: stable,
        tunnelToken: randomBytes(48).toString("base64url"),
      });
    }
    if (url === `${accountOrigin}/v1/host/connect` && init?.method === "PUT") {
      const body = ConnectProjectionRequestSchema.parse(JSON.parse(String(init.body)));
      projections.push(body);
      return Response.json({
        accessRoute: body.accessRoute,
        generation: body.generation,
        lastSeenAt: null,
        origin: body.origin,
        state: body.state,
      });
    }
    if (url === accountOrigin + hostTransferCompletePath(transferId)) {
      await confirmed.promise;
      return Response.json({
        deploymentCredential: `osc_${randomBytes(32).toString("base64url")}`,
        epoch: 2,
      });
    }
    return Response.json({ error: { code: "not_found" } }, { status: 404 });
  };
  const transferId = `dtr_${crypto.randomUUID()}`;
  const confirmed = Promise.withResolvers<void>();
  const claiming = claimingAccount();
  let identity = { deploymentId: "", hostInstanceId: "", hostKeyFingerprint: "" };
  const start = async (initialBrowserRunnerEnrollmentToken?: string) =>
    (
      await ownTestDatabaseProducer(database.url, async () => {
        const runtime = await createHostRuntime(
          { ...config, initialBrowserRunnerEnrollmentToken },
          {
            personalAccountGrantFetch: account,
            accountControlFetch: claiming.fetch(account),
            accountDirectoryFetch: account,
            managedConnectorBinary: binary,
          },
        );
        if (runtime.kind !== "personal") throw new Error("Expected a Personal Home");
        return { host: runtime, close: () => runtime.close() };
      })
    ).host;
  try {
    let host = await start();
    await host.listen();
    main = await connectMain(config, mainToken);
    identity = (await discoverHome(host)).identity;
    stable = `https://connect-${identity.deploymentId.slice("dep_".length)}.connect.example.test`;
    const subject = "acct_0192f4a1-2222-4000-8000-000000000002";
    expect(await claiming.claim(await assertion(identity, { subject }))).toBeDefined();
    claiming.done();
    // Claimed, it turns its Connect route on by itself and at once: its owner is waiting for it, and
    // the next check of the connector is a minute away.
    const connected = async () =>
      expect
        .poll(() => projections.filter(({ state }) => state === "ready").length, {
          timeout: 15_000,
        })
        .toBeGreaterThan(0);
    await connected();
    expect(provisions).toEqual([
      {
        hostInstanceId: identity.hostInstanceId,
        localOrigin: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+$/u),
        operationId: expect.any(String),
      },
    ]);
    const access = () =>
      host.store.database
        .selectFrom("personalRemoteAccess")
        .select(["generation", "mode", "routeOrigin"])
        .executeTakeFirstOrThrow();
    await expect(access()).resolves.toEqual({
      generation: "1",
      mode: "connect",
      routeOrigin: stable,
    });
    const route = projections.at(-1)!.accessRoute as PersonalHostAccessRouteEnvelope;
    expect(route.document).toMatchObject({
      authority: { canonicalOrigin: home, deploymentId: identity.deploymentId },
      route: { generation: 1, kind: "connect", origin: stable },
    });

    // The Account signs an app in at that address exactly as it does for a Mac.
    const issuedAt = Math.floor(Date.now() / 1_000);
    const accountGrantId = `ahs_${crypto.randomUUID()}`;
    const signGrant = (clientSurface: "browser" | "desktop" | "native") =>
      new SignJWT({
        account: { issuer: accountOrigin, subject },
        authority: route.document.authority,
        clientSurface,
        ...(clientSurface === "browser" ? { portalOrigin: accountOrigin } : {}),
        deploymentId: identity.deploymentId,
        personalHostAccessRouteEnvelopeSha256: personalHostAccessRouteEnvelopeSha256(route),
        route: route.document,
        routeGeneration: route.document.route.generation,
        targetKind: "personal-connect",
        tokenUse: "opensteer-account-host-session",
      })
        .setProtectedHeader({ alg: "EdDSA", kid: "account-key" })
        .setAudience(home)
        .setExpirationTime(issuedAt + 120)
        .setIssuedAt(issuedAt)
        .setIssuer(accountOrigin)
        .setJti(clientSurface === "desktop" ? accountGrantId : `ahs_${crypto.randomUUID()}`)
        .setSubject(subject)
        .sign(accountKeys.privateKey);
    const grant = await signGrant("desktop");
    const atRoute = { host: new URL(stable).host, "x-forwarded-proto": "https" };
    // Agents falling back to discovery at the root must get the same Connect
    // endpoints as those following the MCP resource's authorization server.
    for (const fallback of [false, true]) {
      const info = await discoverOAuthServerInfo(stable + "/mcp", {
        fetchFn: async (url) => {
          const path = new URL(url).pathname;
          if (fallback && path.startsWith("/.well-known/oauth-protected-resource"))
            return new Response(null, { status: 404 });
          const result = await host.app.inject({ method: "GET", url: path, headers: atRoute });
          return new Response(result.body, { status: result.statusCode });
        },
      });
      expect(info.authorizationServerMetadata).toMatchObject({
        issuer: stable + "/oauth/mcp",
        authorization_endpoint: stable + "/oauth/mcp/authorize",
        token_endpoint: stable + "/oauth/mcp/token",
        registration_endpoint: stable + "/oauth/mcp/register",
      });
    }

    const exchanged = await host.app.inject({
      method: "POST",
      url: sessionExchangePath,
      headers: { ...atRoute, "content-type": "application/json", ...apiVersionHeaders() },
      payload: {
        credential: { expectedRoute: route, grant, kind: "account-connect-grant" },
        credentialDelivery: "cookie",
        schemaVersion: 2,
      },
    });
    expect(exchanged.statusCode, exchanged.body).toBe(200);
    expect(
      await host.store.database
        .selectFrom("authSessions as a")
        .innerJoin("personalRemoteSessions as r", "r.authSessionId", "a.id")
        .select(["a.grantId", "r.accountGrantId", "r.accountGrantConfirmedAt"])
        .where("a.grantId", "=", accountGrantId)
        .executeTakeFirst(),
    ).toEqual({ grantId: accountGrantId, accountGrantId: null, accountGrantConfirmedAt: null });
    const cookie = exchanged.cookies.map(({ name, value }) => `${name}=${value}`).join("; ");
    const signedIn = () =>
      host.app.inject({
        method: "GET",
        url: "/v1/auth/session",
        headers: { ...atRoute, cookie, "sec-fetch-site": "same-origin", ...apiVersionHeaders() },
      });
    expect((await signedIn()).json()).toMatchObject({
      session: { user: { email: "pat@example.test" } },
    });

    // The portal posts a browser form, the desktop holds a cookie and a phone uses a header.
    // All three talk to the same Cloud Computer through its connection address.
    const web = await host.app.inject({
      method: "POST",
      url: sessionExchangePath,
      headers: {
        ...atRoute,
        origin: accountOrigin,
        "sec-fetch-site": "cross-site",
        "sec-fetch-mode": "navigate",
        "sec-fetch-dest": "document",
        "content-type": "application/x-www-form-urlencoded",
      },
      payload: new URLSearchParams({ grant: await signGrant("browser") }).toString(),
    });
    expect(web.statusCode).toBe(200);
    expect(web.body).toContain('<meta http-equiv="refresh" content="0; url=/">');
    const native = await host.app.inject({
      method: "POST",
      url: sessionExchangePath,
      headers: { ...atRoute, "content-type": "application/json", ...apiVersionHeaders() },
      payload: {
        credential: {
          expectedRoute: route,
          grant: await signGrant("native"),
          kind: "account-connect-grant",
        },
        credentialDelivery: "header",
        schemaVersion: 2,
      },
    });
    expect(native.statusCode).toBe(200);
    const doors: Record<string, Record<string, string>> = {
      desktop: { cookie, origin: stable },
      browser: {
        cookie: web.cookies.map(({ name, value }) => `${name}=${value}`).join("; "),
        "sec-fetch-site": "same-origin",
      },
      phone: {
        authorization: `PersonalRemote ${native.json<{ credential: { token: string } }>().credential.token}`,
      },
    };
    for (const [door, credentials] of Object.entries(doors)) {
      const headers = { ...atRoute, ...credentials };
      for (const name of [
        "personal.shell.get",
        "tabs.state",
        "browser.sources.get",
        "ui.get",
        "mainComputer.change.preview",
        "agentPhone.target.get",
      ] as const) {
        const response = await injectRpcRequest(host.app, name, {}, headers);
        expect(response.statusCode, `${door} ${name} ${response.body}`).toBe(200);
        if (name === "agentPhone.target.get")
          expect(response.json()).toMatchObject({ data: { hostUrl: stable } });
      }
      // A browser sends Origin for a POST, but ordinarily omits it on a same-origin GET.
      const writeHeaders = door === "browser" ? { ...headers, origin: stable } : headers;
      for (const path of ["/v1/realtime", "/v1/media"]) {
        const socket = new WebSocket(`ws://127.0.0.1:${config.port}${path}`, {
          headers: { ...writeHeaders, ...apiVersionHeaders() },
          handshakeTimeout: 10_000,
        });
        await once(socket, "open");
        socket.close();
        await closed(socket);
      }
      const payload = Buffer.from("Hello from " + door);
      const reserved = await injectRpcRequest(
        host.app,
        "commands.dispatch",
        {
          type: "attachment.upload.create",
          name: "hello.txt",
          mediaType: "text/plain",
          idempotencyKey: crypto.randomUUID(),
          sizeBytes: payload.length,
        },
        writeHeaders,
      );
      expect(reserved.statusCode, reserved.body).toBe(200);
      const { attachment } = reserved.json<{ data: { attachment: { id: string } } }>().data;
      const attachmentId = attachment.id;
      const uploaded = await host.app.inject({
        method: "POST",
        url:
          "/v1/rpc/attachment.upload?input=" + encodeURIComponent(JSON.stringify({ attachmentId })),
        headers: {
          ...writeHeaders,
          ...apiVersionHeaders(),
          "content-type": "application/octet-stream",
        },
        payload,
      });
      expect(uploaded.statusCode, uploaded.body).toBe(200);
      const downloaded = await injectRpcRequest(
        host.app,
        "attachment.content",
        { attachmentId },
        headers,
      );
      expect(downloaded.rawPayload).toEqual(payload);
    }

    // No desktop app runs beside a Cloud Computer's Home, so it never offers to update one.
    const desktopUpdate = await host.app.inject({
      method: "GET",
      url: "/maintenance/v1/desktop-update",
      headers: { ...atRoute, cookie, "sec-fetch-site": "same-origin", ...apiVersionHeaders() },
    });
    expect(desktopUpdate.statusCode, desktopUpdate.body).toBe(200);
    expect(desktopUpdate.json()).toMatchObject({ supported: false, state: null });

    // A Host that finds the route already on (a restart, or a Home that arrived from a Mac with
    // it): the Account answers the same address, so the generation, and every session, stay.
    main.socket.close();
    await closed(main.socket);
    main = undefined;
    const before = projections.length;
    // Told that it stops for an update, it says so to every app while the way to them is open.
    const app = new WebSocket(`ws://127.0.0.1:${config.port}/v1/realtime`, {
      headers: { ...atRoute, cookie, origin: stable, ...apiVersionHeaders() },
      handshakeTimeout: 10_000,
    });
    await once(app, "open");
    const heard = once(app, "close").then(([code, why]) => ({
      code: Number(code),
      why: String(why),
      connectorGone: existsSync(join(directory, "connector-gone")),
    }));
    host.leaveToUpdate();
    await host.close();
    await expect(heard).resolves.toEqual({
      code: homeLeavingCloseCode,
      why: "updating",
      connectorGone: false,
    });
    expect(existsSync(join(directory, "connector-gone"))).toBe(true);
    host = await start();
    await expect.poll(() => projections.length, { timeout: 60_000 }).toBeGreaterThan(before);
    await expect(access()).resolves.toEqual({
      generation: "1",
      mode: "connect",
      routeOrigin: stable,
    });
    expect((await signedIn()).json()).toMatchObject({
      session: { user: { email: "pat@example.test" } },
    });

    // A backup from before this Home had a browser. Resume must open the door immediately,
    // even when the person takes longer to decide than the browser normally takes to start.
    const restoreId = crypto.randomUUID();
    await host.store.database
      .updateTable("mainComputer")
      .set({ restoreId, pausedAt: new Date(), leaseUntil: null })
      .execute();
    await host.close();
    const browserWake = vi.spyOn(OwnBrowserDoor.prototype, "wake");
    host = await start(randomBytes(32).toString("hex"));
    expect(browserWake).not.toHaveBeenCalled();
    const resumed = await injectRpcRequest(
      host.app,
      "commands.dispatch",
      { type: "mainComputer.restore.resume", restoreId, idempotencyKey: crypto.randomUUID() },
      { ...atRoute, ...doors.desktop },
    );
    expect(resumed.statusCode, resumed.body).toBe(200);
    expect(browserWake).toHaveBeenCalledOnce();
    const door = browserWake.mock.contexts[0];
    browserWake.mockRestore();
    if (!(door instanceof OwnBrowserDoor)) throw new Error("Expected an own browser");
    await door.idle();
    expect(door.starting).toBe(true);
    expect(
      await host.store.database
        .selectFrom("runnerEnrollments")
        .select("id")
        .where("name", "=", "Cloud Browser")
        .execute(),
    ).toHaveLength(1);

    // As a Home that has just moved here starts (`awaitAccountConfirmation`). The Account confirms
    // the move once the way to the former computer is gone, and the Host doesn't wait for that.
    const { database: rows } = host.store;
    await rows.updateTable("deployments").set({ epoch: 2 }).execute();
    await rows
      .updateTable("mainComputer")
      .set({
        pendingCompletionTransferId: transferId,
        pendingCompletionToken: `otc_${randomBytes(32).toString("base64url")}`,
      })
      .executeTakeFirstOrThrow();
    await rows
      .updateTable("personalRemoteAccountLink")
      .set({ hostCredential: "", state: "activating" })
      .execute();
    await host.close();
    const asked = provisions.length;
    const ready = () => projections.filter(({ state }) => state === "ready").length;
    const told = ready();
    const asks = vi.spyOn(PersonalRemoteAccessService.prototype, "ensureManagedConnect");
    host = await start();
    // Its connector has asked, and in vain.
    await vi.waitFor(async () => expect(await asks.mock.results[0]?.value).toBeNull());
    expect(provisions).toHaveLength(asked);
    confirmed.resolve();
    // At once, though its next look is a minute away, and only one connector.
    await expect.poll(ready, { timeout: 15_000 }).toBeGreaterThan(told);
    expect(provisions).toHaveLength(asked + 1);
    await host.close();
  } finally {
    main?.socket.close();
    if (main) await closed(main.socket);
    await database.drop();
    await rm(directory, { recursive: true, force: true });
  }
}, 300_000);
