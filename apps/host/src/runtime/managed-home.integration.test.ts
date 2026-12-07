import { createHash, createPublicKey, generateKeyPairSync, randomBytes, verify } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { exportJWK, SignJWT } from "jose";
import { expect, it } from "vitest";
import { parseHostConfig, type HostConfig } from "@opensteer/config";
import {
  ConnectProjectionRequestSchema,
  ManagedHomeClaimReceiptSchema,
  managedHomeClaimPath,
  personalHostAccessRouteEnvelopeSha256,
  type PersonalHostAccessRouteEnvelope,
  managedHomeClaimReceiptSigningBytes,
  type ManagedHomeClaimClaims,
} from "@opensteer/control-plane-protocol";
import { createId } from "@opensteer/core";
import {
  cloneTestDatabase,
  ownTestDatabaseProducer,
} from "@opensteer/database/test-support/database";
import { apiVersionHeaders, hostKeyFingerprint } from "@opensteer/deployment-authority";
import { sessionExchangePath } from "@opensteer/protocol";
import { freePort } from "@opensteer/shared/test-support/loopbackPort";
import { refuseManagedAccountUnlink } from "../access/personal-remote-administration.js";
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

function managedConfig(databaseUrl: string, directory: string, port: number): HostConfig {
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
    OPENSTEER_LOCAL_PASSWORD_ENABLED: "false",
    OPENSTEER_SIGNUP_POLICY: "closed",
    OPENSTEER_MANAGED_HOME_ID: cloudComputerId,
    OPENSTEER_MANAGED_HOME_GENERATION: String(generation),
    OPENSTEER_MANAGED_HOME_ACCOUNT_ORIGIN: accountOrigin,
    OPENSTEER_MANAGED_HOME_OIDC_CLIENT_ID: "occ_0192f4a1-1111-4000-8000-000000000001",
    OPENSTEER_MANAGED_HOME_OIDC_CLIENT_SECRET: `ocs_${randomBytes(32).toString("base64url")}`,
  });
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

function claim(
  host: PersonalHostRuntime,
  token: string,
  code = setupCode,
  credential = hostCredential,
) {
  return host.app.inject({
    method: "POST",
    url: managedHomeClaimPath,
    headers: { host: "cc-home.example.test", "x-forwarded-proto": "https" },
    payload: { schemaVersion: 1, setupCode: code, assertion: token, hostCredential: credential },
  });
}

it("is claimed once by its Account's signed assertion, and by nothing else", async () => {
  const database = await cloneTestDatabase("host");
  const directory = await mkdtemp(join(tmpdir(), "opensteer-managed-home-"));
  const config = managedConfig(database.url, directory, await freePort());
  try {
    const { host } = await ownTestDatabaseProducer(database.url, async () => {
      const runtime = await createHostRuntime(config, { personalAccountGrantFetch: accountFetch });
      if (runtime.kind !== "personal") throw new Error("Expected a Personal Home");
      return { host: runtime, close: () => runtime.close() };
    });

    const descriptor = await host.app.inject({ method: "GET", url: "/.well-known/opensteer" });
    const discovery = descriptor.json<{
      authority: {
        document: { deploymentId: string; hostInstanceId: string };
        publicKey: { spki: string };
      };
      bootstrapMethods: string[];
    }>();
    // Its owner signs in with the Opensteer Account (at its Connect address, as on a Mac, or
    // here); there is no password to set.
    expect(discovery.bootstrapMethods).toEqual(["connect-grant", "oidc"]);
    const identity = {
      deploymentId: discovery.authority.document.deploymentId,
      hostInstanceId: discovery.authority.document.hostInstanceId,
      hostKeyFingerprint: hostKeyFingerprint(discovery.authority.publicKey.spki),
    };
    const exchange = await host.app.inject({
      method: "POST",
      url: "/v1/rpc/auth.setup.exchange",
      headers: { origin: home, ...apiVersionHeaders() },
      payload: { token: setupCode },
    });
    expect(exchange.json()).toMatchObject({
      error: { reason: "managed-home-setup-link-refused" },
    });

    const refusals: [Promise<string>, string | undefined, number][] = [
      [
        assertion(identity, { authority: { deploymentId: createId("deployment") } }),
        undefined,
        403,
      ],
      [
        assertion(identity, { authority: { hostKeyFingerprint: `sha256:${"b".repeat(43)}` } }),
        undefined,
        403,
      ],
      // Built from another installation's discovery: not this Home.
      [
        assertion(identity, { authority: { hostInstanceId: createId("hostInstance") } }),
        undefined,
        403,
      ],
      [assertion(identity, { generation: generation - 1 }), undefined, 409],
      [assertion(identity, { credential: `osc_${"x".repeat(43)}` }), undefined, 403],
      [assertion(identity, { issuedAt: Math.floor(Date.now() / 1_000) - 600 }), undefined, 403],
      [assertion(identity), randomBytes(32).toString("base64url"), 403],
    ];
    for (const [token, code, status] of refusals)
      expect((await claim(host, await token, code)).statusCode).toBe(status);
    expect(await host.store.database.selectFrom("users").select("id").execute()).toEqual([]);

    // Two Accounts race for the same code: exactly one becomes the owner.
    const subjects = [
      "acct_0192f4a1-2222-4000-8000-000000000002",
      "acct_0192f4a1-3333-4000-8000-000000000003",
    ];
    const raced = await Promise.all(
      subjects.map(async (subject) => claim(host, await assertion(identity, { subject }))),
    );
    expect(raced.map((response) => response.statusCode).sort()).toEqual([200, 409]);
    const winner = raced.findIndex((response) => response.statusCode === 200);
    const receipt = ManagedHomeClaimReceiptSchema.parse(raced[winner]!.json());
    expect(receipt.document).toMatchObject({
      account: { issuer: accountOrigin, subject: subjects[winner] },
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
    const replay = await claim(host, await assertion(identity, { subject: subjects[winner]! }));
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toEqual(receipt);
    // The receipt names the credential it installed; the same claim with another is refused.
    expect(receipt.document.hostCredentialSha256).toBe(
      createHash("sha256").update(hostCredential).digest("base64url"),
    );
    const otherCredential = `osc_${randomBytes(32).toString("base64url")}`;
    const swapped = await claim(
      host,
      await assertion(identity, { subject: subjects[winner]!, credential: otherCredential }),
      setupCode,
      otherCredential,
    );
    expect(swapped.statusCode).toBe(409);
    // A Cloud Computer stays linked to the Account that owns it; nothing is written.
    await expect(refuseManagedAccountUnlink(host.store.database)).rejects.toMatchObject({
      reason: "managed-home-unlink-refused",
    });
    expect(
      (await claim(host, await assertion(identity, { subject: subjects[1 - winner]! }))).statusCode,
    ).toBe(409);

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
        subject: subjects[winner],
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
process.on("SIGTERM", () => process.exit(0));
`;

it("is reached at its Opensteer's stable address, and the route survives the Host that made it", async () => {
  const database = await cloneTestDatabase("host");
  const directory = await mkdtemp(join(tmpdir(), "opensteer-managed-connect-"));
  const config = managedConfig(database.url, directory, await freePort());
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
    return Response.json({ error: { code: "not_found" } }, { status: 404 });
  };
  let identity = { deploymentId: "", hostInstanceId: "", hostKeyFingerprint: "" };
  const start = async () =>
    (
      await ownTestDatabaseProducer(database.url, async () => {
        const runtime = await createHostRuntime(config, {
          personalAccountGrantFetch: account,
          accountDirectoryFetch: account,
          managedConnectorBinary: binary,
        });
        if (runtime.kind !== "personal") throw new Error("Expected a Personal Home");
        return { host: runtime, close: () => runtime.close() };
      })
    ).host;
  try {
    let host = await start();
    const discovery = (
      await host.app.inject({ method: "GET", url: "/.well-known/opensteer" })
    ).json<{
      authority: {
        document: { deploymentId: string; hostInstanceId: string };
        publicKey: { spki: string };
      };
    }>();
    identity = {
      deploymentId: discovery.authority.document.deploymentId,
      hostInstanceId: discovery.authority.document.hostInstanceId,
      hostKeyFingerprint: hostKeyFingerprint(discovery.authority.publicKey.spki),
    };
    stable = `https://connect-${identity.deploymentId.slice("dep_".length)}.connect.example.test`;
    const subject = "acct_0192f4a1-2222-4000-8000-000000000002";
    expect((await claim(host, await assertion(identity, { subject }))).statusCode).toBe(200);
    // Claimed, it turns its Connect route on by itself, once its Account link is active.
    await host.close();
    host = await start();
    const connected = async () =>
      expect
        .poll(() => projections.filter(({ state }) => state === "ready").length, {
          timeout: 60_000,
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
    const grant = await new SignJWT({
      account: { issuer: accountOrigin, subject },
      authority: route.document.authority,
      clientSurface: "desktop",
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
      .setJti(`ahs_${crypto.randomUUID()}`)
      .setSubject(subject)
      .sign(accountKeys.privateKey);
    const atRoute = { host: new URL(stable).host, "x-forwarded-proto": "https" };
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

    // A Host that finds the route already on (a restart, or a Home that arrived from a Mac with
    // it): the Account answers the same address, so the generation, and every session, stay.
    const before = projections.length;
    await host.close();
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
    await host.close();
  } finally {
    await database.drop();
    await rm(directory, { recursive: true, force: true });
  }
}, 300_000);
