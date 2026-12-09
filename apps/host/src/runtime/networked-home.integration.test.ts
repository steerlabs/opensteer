import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { parseHostConfig, type HostConfig } from "@opensteer/config";
import { PersonalHostAccountLinkProofEnvelopeSchema } from "@opensteer/control-plane-protocol";
import {
  createId,
  opensteerMobileHostOAuthCallback,
  opensteerMobileOAuthClientId,
} from "@opensteer/core";
import {
  cloneTestDatabase,
  ownTestDatabaseProducer,
} from "@opensteer/database/test-support/database";
import {
  HostDescriptorSchema,
  apiVersionHeaders,
  verifyHostIdentityProof,
} from "@opensteer/deployment-authority";
import {
  RunnerBootIdSchema,
  RunnerDescriptorSchema,
  runEventsCapability,
  runnerIntegrationsProtocolVersion,
} from "@opensteer/protocol";
import { request as httpRequest } from "node:http";
import { appOriginKey } from "@opensteer/shared/appFrame";
import { freePort } from "@opensteer/shared/test-support/loopbackPort";
import { closed, connectPrimary } from "./private-machine-host.test-support.js";
import { requireDeviceAccess } from "../administration/device-access.js";
import { createHostRuntime, type PersonalHostRuntime } from "./runtime.js";

const home = "https://home.example.test";
const setupCode = randomBytes(32).toString("base64url");
const mainToken = randomBytes(32).toString("base64url");
const password = "correct horse battery staple";
const accountIssuer = "https://accounts.opensteer.test";

function homeConfig(input: {
  readonly databaseUrl: string;
  readonly directory: string;
  readonly port: number;
  readonly environmentId: string;
  readonly mainToken: string;
  readonly appHostSuffix?: string;
}): HostConfig {
  return parseHostConfig({
    OPENSTEER_MODE: "development",
    OPENSTEER_DEPLOYMENT_KIND: "personal",
    OPENSTEER_DATABASE_URL: input.databaseUrl,
    OPENSTEER_AUTH_SECRET: "networked-home-auth-secret".padEnd(48, "s"),
    OPENSTEER_HOST_DATA_DIR: join(input.directory, "host"),
    OPENSTEER_PORT: String(input.port),
    OPENSTEER_BIND_ADDRESS: "127.0.0.1",
    OPENSTEER_CANONICAL_ORIGIN: home,
    OPENSTEER_HOSTING_ENVIRONMENT_ID: input.environmentId,
    OPENSTEER_AGENT_HOME: join(input.directory, "agent-home"),
    OPENSTEER_NATIVE_FS_HELPER: resolve("apps/runner/native-fs-helper/opensteer-native-fs"),
    OPENSTEER_INITIAL_OWNER_ENROLLMENT_TOKEN: setupCode,
    OPENSTEER_INITIAL_MAIN_RUNNER_ENROLLMENT_TOKEN: input.mainToken,
    OPENSTEER_PERSONAL_ACCOUNT_ISSUER: accountIssuer,
    ...(input.appHostSuffix ? { OPENSTEER_HOME_APP_HOST_SUFFIX: input.appHostSuffix } : {}),
  });
}

/** What the reverse proxy on the Home's own loopback interface forwards. */
const throughProxy = {
  host: "home.example.test",
  origin: home,
  "x-forwarded-proto": "https",
  "x-forwarded-for": "203.0.113.20",
  ...apiVersionHeaders(),
};

function cookies(response: { readonly cookies: readonly { name: string; value: string }[] }) {
  return response.cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join("; ");
}

async function rpc(
  host: PersonalHostRuntime,
  name: string,
  payload: object,
  cookie = "",
  origin: string = home,
): Promise<Awaited<ReturnType<PersonalHostRuntime["app"]["inject"]>>> {
  return host.app.inject({
    method: "POST",
    url: `/v1/rpc/${name}`,
    headers: { ...throughProxy, origin, ...(cookie ? { cookie } : {}) },
    payload,
  });
}

/** A read, as the web app sends one: a GET with its input in the query. */
async function read(
  host: PersonalHostRuntime,
  name: string,
  input: object,
  cookie = "",
  origin: string = home,
): Promise<Awaited<ReturnType<PersonalHostRuntime["app"]["inject"]>>> {
  return host.app.inject({
    method: "GET",
    url: `/v1/rpc/${name}?input=${encodeURIComponent(JSON.stringify(input))}`,
    headers: { ...throughProxy, origin, ...(cookie ? { cookie } : {}) },
  });
}

function mainDescriptor(environmentId: string) {
  return RunnerDescriptorSchema.parse({
    bootId: RunnerBootIdSchema.parse(`rbt_${randomUUID()}`),
    capabilities: [runEventsCapability],
    modules: {
      agents: {
        environmentIds: [environmentId],
        harnessDrivers: [],
      },
    },
    name: "Hosting computer",
    runnerId: createId("runner"),
    runnerKind: "main",
    runtimeVersion: "integration",
  });
}

it("boots unclaimed, is claimed once through its setup link, and enrolls its computers", async () => {
  const database = await cloneTestDatabase("host");
  const directory = await mkdtemp(join(tmpdir(), "opensteer-networked-home-"));
  const environmentId = createId("environment");
  const port = await freePort();
  const configFor = (token: string) =>
    homeConfig({ databaseUrl: database.url, directory, port, environmentId, mainToken: token });
  const start = async (config: HostConfig) => {
    let closing: Promise<void> | undefined;
    const owned = await ownTestDatabaseProducer(database.url, async () => {
      const runtime = await createHostRuntime(config);
      if (runtime.kind !== "personal") throw new Error("Expected a Personal Home");
      return { runtime, close: () => (closing ??= runtime.close()) };
    });
    await owned.runtime.listen();
    return { host: owned.runtime, close: owned.close };
  };
  let current: Awaited<ReturnType<typeof start>> | undefined;
  const sockets: import("ws").WebSocket[] = [];
  try {
    current = await start(configFor(mainToken));
    let host = current.host;

    const descriptor = await host.app.inject({ method: "GET", url: "/.well-known/opensteer" });
    expect(descriptor.json()).toMatchObject({
      kind: "personal",
      authority: { document: { canonicalOrigin: home, deploymentShape: { kind: "personal" } } },
      bootstrapMethods: ["password"],
    });
    expect(descriptor.json<{ capabilities: string[] }>().capabilities).toContain("native-oauth");
    // A client that saved this Home asks it to sign a fresh nonce before trusting the address.
    const nonce = randomBytes(32).toString("base64url");
    const proven = HostDescriptorSchema.parse(
      (
        await host.app.inject({ method: "GET", url: `/.well-known/opensteer?proof=${nonce}` })
      ).json(),
    );
    expect(proven.identityProof?.nonce).toBe(nonce);
    expect(
      verifyHostIdentityProof({
        saved: proven.authority,
        nonce,
        signature: proven.identityProof!.signature,
      }),
    ).toBe(true);
    expect(
      verifyHostIdentityProof({
        saved: proven.authority,
        nonce: randomBytes(32).toString("base64url"),
        signature: proven.identityProof!.signature,
      }),
    ).toBe(false);
    expect(descriptor.json<{ capabilities: string[] }>().capabilities).not.toContain(
      "personal-session-header",
    );
    expect(
      (await host.app.inject({ method: "GET", url: "/.well-known/oauth-authorization-server" }))
        .statusCode,
    ).toBe(200);

    const config = await host.app.inject({
      method: "GET",
      url: "/v1/rpc/auth.config?input=%7B%7D",
      headers: throughProxy,
    });
    expect(config.json()).toMatchObject({
      data: {
        exposure: "networked",
        localPasswordEnabled: true,
        machineOwner: false,
        publicOrigin: home,
        setupState: "required",
      },
    });

    // A bring-your-own Home has no Account-bound claim.
    expect(
      (
        await host.app.inject({
          method: "POST",
          url: "/v1/managed-home/claim",
          headers: throughProxy,
          payload: {},
        })
      ).statusCode,
    ).toBe(404);

    // Nothing of the desktop's same-machine supervision answers on a networked Home.
    for (const url of ["/v1/local-bootstrap", "/v1/personal-remote-access"])
      expect(
        (
          await host.app.inject({
            method: "GET",
            url,
            headers: { ...throughProxy, authorization: `Bearer ${setupCode}` },
          })
        ).statusCode,
      ).toBe(404);
    expect(
      (await rpc(host, "auth.setup.claim", { kind: "local-machine-owner", token: setupCode }))
        .statusCode,
    ).toBe(404);

    expect(
      (await rpc(host, "auth.setup.exchange", { token: randomBytes(32).toString("base64url") }))
        .statusCode,
    ).toBe(403);

    // An expired setup code admits nobody.
    const enrollment = await host.store.database
      .selectFrom("ownerEnrollments")
      .select(["id", "expiresAt"])
      .where("kind", "=", "initial")
      .executeTakeFirstOrThrow();
    await host.store.database
      .updateTable("ownerEnrollments")
      .set({ expiresAt: new Date(Date.now() - 1_000) })
      .where("id", "=", enrollment.id)
      .execute();
    expect((await rpc(host, "auth.setup.exchange", { token: setupCode })).statusCode).toBe(403);
    await host.store.database
      .updateTable("ownerEnrollments")
      .set({ expiresAt: enrollment.expiresAt })
      .where("id", "=", enrollment.id)
      .execute();

    // The setup admission is no sign-up: it creates nobody outside the claim.
    const admitted = await rpc(host, "auth.setup.exchange", { token: setupCode });
    expect(
      (
        await rpc(
          host,
          "auth.password.signUp",
          { email: "side-door@example.test", password },
          cookies(admitted),
        )
      ).statusCode,
    ).toBe(404);
    expect(await host.store.database.selectFrom("users").select("id").execute()).toEqual([]);

    // Two browsers open the link; three claims race. Exactly one becomes the owner.
    const first = await rpc(host, "auth.setup.exchange", { token: setupCode });
    expect(first.statusCode).toBe(200);
    const second = await rpc(host, "auth.setup.exchange", { token: setupCode });
    expect(second.statusCode).toBe(200);
    const claims = await Promise.all(
      [
        [cookies(first), "first@example.test"],
        [cookies(second), "second@example.test"],
        [cookies(second), "third@example.test"],
      ].map(([cookie, email]) =>
        rpc(host, "auth.setup.claim", { email, kind: "password", password }, cookie),
      ),
    );
    const winners = claims.filter((claim) => claim.statusCode === 200);
    expect(winners).toHaveLength(1);
    for (const loser of claims.filter((claim) => claim.statusCode !== 200))
      expect([403, 409]).toContain(loser.statusCode);
    const users = await host.store.database.selectFrom("users").select(["id", "email"]).execute();
    expect(users).toHaveLength(1);
    const owner = users[0]!;
    const winnerIndex = claims.indexOf(winners[0]!);
    const winnerCookie = winnerIndex === 0 ? cookies(first) : cookies(second);

    // The same completion again answers the first result rather than a second owner.
    const replay = await rpc(
      host,
      "auth.setup.claim",
      { email: owner.email, kind: "password", password },
      winnerCookie,
    );
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toMatchObject({ data: { session: { user: { id: owner.id } } } });

    // A spent link admits nobody, and the Home reports itself claimed.
    expect((await rpc(host, "auth.setup.exchange", { token: setupCode })).statusCode).toBe(403);
    const claimed = await host.app.inject({
      method: "GET",
      url: "/v1/rpc/auth.config?input=%7B%7D",
      headers: throughProxy,
    });
    // The Home says what it is: on its own server, not a Mac and not a Cloud Computer.
    expect(claimed.json()).toMatchObject({ data: { homeKind: "server", setupState: "complete" } });

    // The sign-in library keys its limits on the address the proxy vetted:
    // never on what the client wrote into forwarding or internal headers.
    await host.store.database.deleteFrom("authRateLimits").execute();
    const spoofed = await host.app.inject({
      method: "POST",
      url: "/v1/rpc/auth.password.signIn",
      headers: {
        ...throughProxy,
        "x-forwarded-for": "198.51.100.66, 203.0.113.21",
        "x-opensteer-client-address": "198.51.100.77",
      },
      payload: { email: owner.email, password: "not-the-owner-password" },
    });
    expect(spoofed.statusCode).not.toBe(200);
    const limited = await host.store.database.selectFrom("authRateLimits").select("key").execute();
    expect(limited.map(({ key }) => key.split("|")[0])).toEqual(["203.0.113.21"]);

    const signedIn = await rpc(host, "auth.password.signIn", { email: owner.email, password });
    expect(signedIn.statusCode).toBe(200);
    const ownerCookie = cookies(signedIn);
    const session = await host.app.inject({
      method: "GET",
      url: "/v1/auth/session",
      headers: { ...throughProxy, cookie: ownerCookie },
    });
    expect(session.json()).toMatchObject({ session: { user: { id: owner.id } } });

    // G2 behind the gateway, as a Cloud Computer's Caddy forwards: the Home compares a cookie
    // request's Origin with its own configured origin, never with the Host header the gateway
    // sends. The web app's read (no Origin, same-origin), an address typed (none), its change
    // (Origin the Home's) and its socket's admission are answered; another site's page is not.
    const { origin: _origin, ...withoutOrigin } = throughProxy;
    const asWebApp = (headers: Record<string, string>, url = "/v1/auth/session") =>
      host.app.inject({ method: "GET", url, headers: { ...headers, cookie: ownerCookie } });
    for (const headers of [
      { ...withoutOrigin, "sec-fetch-site": "same-origin" },
      { ...withoutOrigin, "sec-fetch-site": "none" },
      { ...throughProxy, "sec-fetch-site": "same-origin" },
    ])
      expect((await asWebApp(headers)).json()).toMatchObject({
        session: { user: { id: owner.id } },
      });
    const change = await rpc(host, "commands.dispatch", {}, ownerCookie);
    expect(change.statusCode).not.toBe(403);
    const socket = await asWebApp(
      { ...throughProxy, "sec-fetch-site": "same-origin" },
      "/v1/realtime",
    );
    expect([401, 403]).not.toContain(socket.statusCode);
    for (const foreign of [
      { ...throughProxy, origin: "https://elsewhere.example.test" },
      { ...withoutOrigin, "sec-fetch-site": "cross-site" },
    ]) {
      expect((await asWebApp(foreign)).statusCode).toBe(403);
      expect((await asWebApp(foreign, "/v1/realtime")).statusCode).toBe(403);
    }

    // Apps never open on the signed-in Home origin.
    const app = await read(
      host,
      "plugins.page.view",
      { pluginId: `app_${randomUUID()}`, theme: "light" },
      ownerCookie,
    );
    expect(app.statusCode).toBe(409);
    expect(app.json()).toMatchObject({ error: { reason: "app-address-unavailable" } });

    // The hosting Runner enrolls with the operator's token, once.
    const main = await connectPrimary(port, mainDescriptor(environmentId), { token: mainToken });
    sockets.push(main.socket);
    await expect(
      connectPrimary(port, mainDescriptor(environmentId), { token: mainToken }),
    ).rejects.toThrow(/socket closed/u);
    const mains = await host.store.database
      .selectFrom("runners")
      .select("id")
      .where("kind", "=", "main")
      .execute();
    expect(mains).toEqual([{ id: main.fence.runnerId }]);
    // An asleep refusal names the Device, in its detail, by its display name.
    const mainDevice = await host.store.requireSelfDeviceId(main.fence.runnerId);
    const mainName = (
      await host.store.database
        .selectFrom("devices")
        .select("name")
        .where("id", "=", mainDevice)
        .executeTakeFirstOrThrow()
    ).name;
    await expect(
      requireDeviceAccess(host.store.database, mainDevice, "browser", false, { asleep: true }),
    ).rejects.toMatchObject({
      reason: "device-asleep",
      details: { machineId: mainDevice, capability: "browser", machineName: mainName },
    });

    // Another computer joins through the ordinary add-a-computer flow at the canonical origin.
    const issued = await rpc(
      host,
      "commands.dispatch",
      {
        allowedModules: ["integrations"],
        idempotencyKey: randomUUID(),
        name: "Laptop",
        type: "runner.enrollment.createLocal",
      },
      ownerCookie,
    );
    expect(issued.statusCode).toBe(200);
    const laptop = await connectPrimary(
      port,
      RunnerDescriptorSchema.parse({
        bootId: RunnerBootIdSchema.parse(`rbt_${randomUUID()}`),
        capabilities: [],
        modules: {
          integrations: {
            platform: "darwin",
            protocolVersion: runnerIntegrationsProtocolVersion,
            screenDrivers: 1,
          },
        },
        device: { platform: "macos", form: "desktop", app: "opensteer" },
        name: "Laptop",
        runnerId: createId("runner"),
        runnerKind: "local",
        runtimeVersion: "integration",
      }),
      { token: issued.json<{ data: { token: string } }>().data.token },
    );
    sockets.push(laptop.socket);
    expect(laptop.fence.runnerId).toBeDefined();

    // The phone signs in as it signs in to a team server: the Home's own native OAuth.
    const viaProxy = { host: "home.example.test", "x-forwarded-proto": "https" };
    const verifier = "home-phone-pkce-verifier-with-at-least-forty-three-characters-0123";
    const authorize = new URL("/v1/auth/native/oauth2/authorize", home);
    authorize.searchParams.set("client_id", opensteerMobileOAuthClientId);
    authorize.searchParams.set(
      "code_challenge",
      createHash("sha256").update(verifier).digest("base64url"),
    );
    authorize.searchParams.set("code_challenge_method", "S256");
    authorize.searchParams.set("redirect_uri", opensteerMobileHostOAuthCallback);
    authorize.searchParams.set("response_type", "code");
    authorize.searchParams.set("scope", "openid profile email offline_access host:access");
    authorize.searchParams.set("state", randomUUID());
    authorize.searchParams.set("resource", home);
    // A system browser states no Opensteer version.
    const prompt = await host.app.inject({
      method: "GET",
      url: `${authorize.pathname}${authorize.search}`,
      headers: { ...viaProxy, accept: "application/json" },
    });
    expect(prompt.statusCode, prompt.body).toBe(200);
    const phoneSignIn = await rpc(host, "auth.password.signIn", {
      email: owner.email,
      oauthQuery: new URL(prompt.json<{ url: string }>().url, home).search.slice(1),
      password,
    });
    expect(phoneSignIn.statusCode, phoneSignIn.body).toBe(200);
    const consentPage = new URL(
      phoneSignIn.json<{ data: { redirectUrl: string } }>().data.redirectUrl,
    );
    expect(consentPage.origin).toBe(home);
    const consent = await rpc(
      host,
      "auth.native.complete",
      { accept: true, oauthQuery: consentPage.search.slice(1) },
      cookies(phoneSignIn),
    );
    expect(consent.statusCode, consent.body).toBe(200);
    const callback = new URL(consent.json<{ data: { url: string } }>().data.url);
    expect(callback.href.startsWith(opensteerMobileHostOAuthCallback)).toBe(true);
    expect(callback.searchParams.get("state")).toBe(authorize.searchParams.get("state"));
    const token = await host.app.inject({
      method: "POST",
      url: "/v1/auth/native/oauth2/token",
      headers: { ...viaProxy, "content-type": "application/x-www-form-urlencoded" },
      payload: new URLSearchParams({
        client_id: opensteerMobileOAuthClientId,
        code: callback.searchParams.get("code") ?? "",
        code_verifier: verifier,
        grant_type: "authorization_code",
        redirect_uri: opensteerMobileHostOAuthCallback,
        resource: home,
      }).toString(),
    });
    expect(token.statusCode, token.body).toBe(200);
    const bearer = `Bearer ${token.json<{ access_token: string }>().access_token}`;
    // That bearer speaks the personal Host API, as the phone's transport does.
    const shell = await host.app.inject({
      method: "GET",
      url: "/v1/rpc/personal.shell.get?input=%7B%7D",
      headers: { ...viaProxy, authorization: bearer, ...apiVersionHeaders() },
    });
    expect(shell.statusCode, shell.body).toBe(200);
    // Who is signed in, as the Home's session says it: its owner.
    expect(shell.json()).toMatchObject({ data: { session: { role: "owner" } } });
    const bearerSessions = await host.app.inject({
      method: "GET",
      url: "/v1/rpc/sessions.list?input=%7B%7D",
      headers: { ...viaProxy, authorization: bearer, ...apiVersionHeaders() },
    });
    expect(bearerSessions.json()).toMatchObject({
      data: { sessions: expect.arrayContaining([expect.objectContaining({ current: true })]) },
    });

    // The owner links an Opensteer Account with no Remote access: the Home signs the proof
    // for its own HTTPS authority, which the Account accepts as a canonical Home.
    const challengeId = `phc_${randomUUID()}`;
    const linkProof = await rpc(
      host,
      "commands.dispatch",
      {
        challenge: {
          account: { issuer: accountIssuer, subject: `acct_${randomUUID()}` },
          authorityEnvelope: descriptor.json<{ authority: unknown }>().authority,
          challengeCredential: `olc_${"a".repeat(43)}`,
          challengeId,
          completionFormat: "sealed-v1",
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        },
        idempotencyKey: randomUUID(),
        type: "personal.accountLink.approve",
      },
      ownerCookie,
    );
    expect(linkProof.statusCode, linkProof.body).toBe(200);
    const signedProof = PersonalHostAccountLinkProofEnvelopeSchema.parse(
      linkProof.json<{ data: { proof: unknown } }>().data.proof,
    );
    expect(signedProof.document.authority.canonicalOrigin).toBe(home);
    expect(signedProof.document.challenge.id).toBe(challengeId);

    // Forwarded headers count only from the proxy on this computer's loopback interface.
    const mcp = "/internal/v1/mcp";
    const fromProxy = await host.app.inject({ method: "POST", url: mcp, headers: withoutOrigin });
    expect(fromProxy.statusCode).toBe(401);
    expect(fromProxy.headers["www-authenticate"]).toContain(home);
    const fromElsewhere = await host.app.inject({
      method: "POST",
      url: mcp,
      headers: withoutOrigin,
      remoteAddress: "203.0.113.9",
    });
    expect(fromElsewhere.statusCode).toBe(403);

    // Restarting with the token still configured, or replaced, keeps the enrolled Main.
    for (const socket of sockets.splice(0)) {
      socket.close();
      await closed(socket);
    }
    for (const token of [mainToken, randomBytes(32).toString("base64url")]) {
      await current.close();
      current = await start(configFor(token));
      host = current.host;
      expect((await rpc(host, "auth.setup.exchange", { token: setupCode })).statusCode).toBe(403);
    }
    const reconnected = await connectPrimary(
      port,
      { ...mainDescriptor(environmentId), runnerId: main.fence.runnerId },
      { privateKey: main.privateKey },
    );
    sockets.push(reconnected.socket);
  } finally {
    for (const socket of sockets) {
      socket.close();
      await closed(socket);
    }
    await current?.close();
    await database.drop();
    await rm(directory, { recursive: true, force: true });
  }
});

it("serves its apps under the app host suffix it is told, and keeps them out of its own session", async () => {
  const database = await cloneTestDatabase("host");
  const directory = await mkdtemp(join(tmpdir(), "opensteer-networked-home-"));
  const port = await freePort();
  // The apps' domain is a site apart from the Home's.
  const suffix = "home.apps.example.net";
  const config = homeConfig({
    databaseUrl: database.url,
    directory,
    port,
    environmentId: createId("environment"),
    mainToken,
    appHostSuffix: suffix,
  });
  let close: (() => Promise<void>) | undefined;
  try {
    const owned = await ownTestDatabaseProducer(database.url, async () => {
      const runtime = await createHostRuntime(config);
      if (runtime.kind !== "personal") throw new Error("Expected a Personal Home");
      let closing: Promise<void> | undefined;
      return { runtime, close: () => (closing ??= runtime.close()) };
    });
    close = owned.close;
    await owned.runtime.listen();
    const host = owned.runtime;
    const admitted = await rpc(host, "auth.setup.exchange", { token: setupCode });
    const claimed = await rpc(
      host,
      "auth.setup.claim",
      { email: "owner@example.test", kind: "password", password },
      cookies(admitted),
    );
    expect(claimed.statusCode).toBe(200);
    const ownerCookie = cookies(claimed);
    expect(ownerCookie).toMatch(/(?:^|; )__Host-opensteer\.session=/u);
    const appId = `app_${randomUUID()}`;
    const appName = `${appOriginKey(appId)}.${suffix}`;
    const appOrigin = `https://${appName}`;
    const { origin: _origin, ...withoutOrigin } = throughProxy;

    // `plugins.page.view` is no longer refused for want of an address: this plugin does not exist.
    const view = await read(
      host,
      "plugins.page.view",
      { pluginId: appId, theme: "light" },
      ownerCookie,
    );
    expect(view.json()).not.toMatchObject({ error: { reason: "app-address-unavailable" } });
    expect(view.statusCode).toBe(404);

    // A request for a name under the suffix is the gateway's, never one of the Home's routes,
    // even with the owner's session: the Home's discovery, its API and its sign-in answer nothing.
    for (const [name, status] of [
      [appName, 403],
      [`x.${appName}`, 404],
      [`anything.${suffix}`, 404],
    ] as const)
      for (const url of [
        "/.well-known/opensteer",
        "/v1/rpc/auth.config?input=%7B%7D",
        "/v1/auth/session",
      ]) {
        const answered = await host.app.inject({
          method: "GET",
          url,
          headers: {
            ...withoutOrigin,
            host: name,
            cookie: ownerCookie,
            "sec-fetch-site": "same-origin",
          },
        });
        expect(answered.statusCode).toBe(status);
        expect(answered.headers["content-type"]).toMatch(/^text\/html/u);
        expect(answered.body).toContain("Open this app from Opensteer.");
      }

    // The Home's own API refuses an app's page, which is same-site with it and holds its cookie:
    // a read, a CORS read, a change, a preflight and a socket.
    const fromApp = (headers: Record<string, string>, url = "/v1/auth/session", method = "GET") =>
      host.app.inject({
        method: method as "GET",
        url,
        headers: { ...withoutOrigin, ...headers, cookie: ownerCookie },
      });
    for (const headers of [
      { "sec-fetch-site": "same-site" },
      { origin: appOrigin, "sec-fetch-site": "same-site" },
      { origin: appOrigin },
      // A request that says neither where it comes from, as an older browser would send it.
      {},
    ]) {
      expect((await fromApp(headers)).statusCode).toBe(403);
      expect((await fromApp(headers, "/v1/realtime")).statusCode).toBe(403);
    }
    expect(
      (
        await read(
          host,
          "plugins.page.view",
          { pluginId: appId, theme: "light" },
          ownerCookie,
          appOrigin,
        )
      ).statusCode,
    ).toBe(403);
    const preflight = await fromApp(
      {
        origin: appOrigin,
        "access-control-request-method": "POST",
        "access-control-request-headers": "content-type",
      },
      "/v1/rpc/plugins.page.view",
      "OPTIONS",
    );
    expect(preflight.headers["access-control-allow-origin"]).toBeUndefined();
    expect(preflight.headers["access-control-allow-credentials"]).toBeUndefined();

    // A Home session is exchanged only for its own one-use proof, which this Home offers none of:
    // an app's ticket is no such proof, on the Home's name or on the app's.
    for (const name of [throughProxy.host, appName]) {
      const exchanged = await host.app.inject({
        method: "POST",
        url: "/v1/auth/session-exchange",
        headers: { ...throughProxy, host: name, "content-type": "application/json" },
        payload: {
          credential: { kind: "personal-pairing-code", code: "opensteer-ticket" },
          credentialDelivery: "cookie",
        },
      });
      expect([403, 404]).toContain(exchanged.statusCode);
      expect(exchanged.headers["set-cookie"]).toBeUndefined();
    }

    // The proxy's certificate question: over the loopback listener by its own name only.
    const ask = (headers: Record<string, string>, domain = appName) =>
      new Promise<number>((resolve, reject) => {
        const sent = httpRequest(
          {
            host: "127.0.0.1",
            port,
            path: `/internal/app-certificate?domain=${encodeURIComponent(domain)}`,
            headers,
            setHost: false,
          },
          (response) => {
            response.resume();
            resolve(response.statusCode ?? 0);
          },
        );
        sent.once("error", reject);
        sent.end();
      });
    // No app of this Home has that name; neither has the Home's own.
    expect(await ask({ host: `127.0.0.1:${port}` })).toBe(404);
    expect(await ask({ host: `127.0.0.1:${port}` }, suffix)).toBe(404);
    // Through the public site it is never asked.
    const viaProxy = await host.app.inject({
      method: "GET",
      url: `/internal/app-certificate?domain=${appName}`,
      headers: throughProxy,
    });
    expect(viaProxy.statusCode).toBe(404);
  } finally {
    await close?.();
    await database.drop();
    await rm(directory, { recursive: true, force: true });
  }
});

it("refuses to start an unclaimed Home that has no setup code", async () => {
  const database = await cloneTestDatabase("host");
  const directory = await mkdtemp(join(tmpdir(), "opensteer-networked-home-"));
  try {
    const { OPENSTEER_INITIAL_OWNER_ENROLLMENT_TOKEN: _code, ...environment } = {
      OPENSTEER_MODE: "development",
      OPENSTEER_DEPLOYMENT_KIND: "personal",
      OPENSTEER_DATABASE_URL: database.url,
      OPENSTEER_AUTH_SECRET: "networked-home-auth-secret".padEnd(48, "s"),
      OPENSTEER_HOST_DATA_DIR: join(directory, "host"),
      OPENSTEER_PORT: String(await freePort()),
      OPENSTEER_BIND_ADDRESS: "127.0.0.1",
      OPENSTEER_CANONICAL_ORIGIN: home,
      OPENSTEER_HOSTING_ENVIRONMENT_ID: createId("environment"),
      OPENSTEER_AGENT_HOME: join(directory, "agent-home"),
      OPENSTEER_INITIAL_OWNER_ENROLLMENT_TOKEN: setupCode,
    };
    const config = parseHostConfig(environment);
    await expect(
      ownTestDatabaseProducer(database.url, async () => {
        const runtime = await createHostRuntime(config);
        return { close: () => runtime.close() };
      }),
    ).rejects.toMatchObject({ code: "home-setup-code-required" });
  } finally {
    await database.drop();
    await rm(directory, { recursive: true, force: true });
  }
});
