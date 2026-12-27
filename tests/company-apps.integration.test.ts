import { generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { freePort } from "@opensteer/shared/test-support/loopbackPort";
import { computerName } from "@opensteer/shared/computerName";
import type { SystemFolderContent } from "@opensteer/shared/systemFolder";
import { sql } from "kysely";
import WebSocket from "ws";
import { afterEach, expect, it, vi } from "vitest";
import { asRemoteAccessStep } from "../apps/host/src/access/remote-access-operation.test-support.js";
import { fetchWithExplicitHost } from "../apps/host/src/access/session-exchange.test-support.js";
import { workAccount } from "../apps/host/src/company/company-account.test-support.js";
import {
  answeringAtTheGate,
  minuteUp,
  systemFolder,
} from "../apps/host/src/company/company-home.test-support.js";
import { CompanyService } from "../apps/host/src/company/company-service.js";
import { copiedCompanyServer } from "../apps/host/src/company/company-server.test-support.js";
import { configurePersonalRemoteAccess } from "../apps/host/src/runtime/personal-machine.test-support.js";
import {
  connectCallerMachine,
  connectPrimary,
  startPrivateMachineHost,
} from "../apps/host/src/runtime/private-machine-host.test-support.js";
import { createHostRuntime } from "../apps/host/src/runtime/runtime.js";
import {
  NativePersonalHostControl,
  NativePersonalRemoteHostControl,
} from "../apps/desktop/src/supervisor/personal-host-control.js";
import { DesktopPersonalHostRemoteAdapter } from "../apps/desktop/src/supervisor/personal-host-remote-adapter.js";
import { createDesktopHostApi } from "../apps/desktop/src/connections/desktop-host-api.js";
import { PersonalHostRuntimeRecordSchema } from "../apps/desktop/src/supervisor/personal-host-runtime.js";
import type { PersonalDeploymentManifest } from "../apps/desktop/src/secrets/personal-deployment-store.js";
import { createNetworkHostPort } from "../apps/mobile/src/client/host-port.js";
import { MobileClient } from "../apps/mobile/src/client/mobile-client.js";
import { MemorySecureStore } from "../apps/mobile/src/platform/memory-secure-store.js";
import { createSecureAuthStore } from "../apps/mobile/src/platform/secure-auth-store.js";
import { createSecureRecordStore } from "../apps/mobile/src/platform/secure-record-store.js";
import { companyGateView, readCompany } from "../packages/client/src/company/index.js";
import {
  deploymentConnectionFromVerifiedEndpoints,
  deploymentConnectionFromVerifiedPersonalRoute,
  verifyAccessEndpoint,
  verifyPersonalAccessEndpoint,
  type DeploymentConnectionInput,
  type DeploymentConnectionSource,
} from "../packages/client/src/connections/index.js";
import type { HostClient, WebSocketClient } from "../packages/client/src/host/index.js";
import { MemoryPrivateFilesystem } from "../packages/client/src/test-support/index.js";
import { parseHostConfig } from "../packages/config/src/index.js";
import {
  ConnectOperationIdSchema,
  ControlPlaneAccountIdSchema,
} from "../packages/control-plane-protocol/src/index.js";
import {
  createId,
  opensteerMobileAccountOAuthCallback,
  opensteerMobileHostOAuthCallback,
  opensteerMobileOAuthClientId,
  mainComputerDefaultName,
} from "../packages/core/src/index.js";
import {
  cloneTestDatabase,
  ownTestDatabaseProducer,
} from "../packages/database/src/test-database.test-support.js";
import {
  apiVersionHeaders,
  hostKeyFingerprint,
  personalHostAccessRouteEnvelopeSha256,
} from "../packages/deployment-authority/src/index.js";

import {
  companyGateReason,
  RunnerBootIdSchema,
  RunnerDescriptorSchema,
  runEventsCapability,
} from "../packages/protocol/src/index.js";

/*
 * The installed apps' own clients at a Home that waits for its company, over the Home's own HTTP
 * and WebSocket. Only the screens, the protected storage and the network between them are
 * stand-ins: what they ask from their first request after a cold start is what an installed app
 * asks. The web app does the same in a real browser in `company-web.integration.test.ts`.
 */
const ann = "ann@acme.example";
const rules = { name: "Acme", limits: { access: "auto" } };
const password = "correct horse battery staple";

const close: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const step of close.splice(0)) await step().catch(() => undefined);
});

/** The company side of the Home started next, which looks at the System folder every minute. */
const companySide = () => {
  const loaded = vi.spyOn(CompanyService.prototype, "load");
  return { look: () => minuteUp(loaded.mock.contexts.at(-1) as CompanyService) };
};

/** What an address on the internet reaches: a proxy that ends TLS and hands on who was asked. */
function network() {
  const homes = new Map<string, number>();
  const services = new Map<string, (url: URL, init?: RequestInit) => Promise<Response>>();
  const asked: string[] = [];
  const forwarded = { "x-forwarded-proto": "https", "x-forwarded-for": "203.0.113.20" };
  const fetch = async (input: URL | RequestInfo, init: RequestInit = {}) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const service = services.get(url.origin);
    if (service) return service(url, init);
    const port = homes.get(url.origin);
    if (port === undefined) throw new TypeError(`Nothing answers at ${url.origin}.`);
    const response = await fetchWithExplicitHost(
      `http://127.0.0.1:${port}${url.pathname}${url.search}`,
      {
        ...init,
        headers: {
          ...Object.fromEntries(new Headers(init.headers)),
          host: url.host,
          ...forwarded,
        },
      },
    );
    asked.push(`${init.method ?? "GET"} ${url.pathname} ${response.status}`);
    return response;
  };
  const openWebSocket = (address: string, headers: Readonly<Record<string, string>>) => {
    const url = new URL(address);
    const port = homes.get(`https://${url.host}`);
    return new WebSocket(`ws://127.0.0.1:${port}${url.pathname}${url.search}`, {
      headers: { ...headers, host: url.host, ...forwarded },
    }) as unknown as WebSocketClient;
  };
  return { asked, fetch, homes, openWebSocket, services };
}
type Network = ReturnType<typeof network>;

/** An iPhone: what it keeps outlives the app, which `launch` starts from nothing. */
function phone(
  net: Network,
  options: {
    readonly accountOrigin?: string;
    /** The system browser: takes the address the app opened, and says where it was sent back. */
    readonly browser?: (address: string) => Promise<string>;
  } = {},
) {
  const files = new MemoryPrivateFilesystem();
  const records = createSecureRecordStore({
    keyPrefix: "phone",
    secureStore: new MemorySecureStore(),
  });
  let running: MobileClient | undefined;
  const quit = () => {
    running?.dispose();
    running = undefined;
  };
  close.unshift(async () => quit());
  return {
    quit,
    credentials: createSecureAuthStore(records),
    launch: async () => {
      quit();
      const lifecycle = {
        getSnapshot: () => ({ network: "online", visibility: "foreground" }) as const,
        onNetworkChange: () => () => {},
        onBackground: () => () => {},
        onForeground: () => () => {},
      };
      const app: MobileClient = new MobileClient({
        accountOrigin: options.accountOrigin ?? null,
        catalogFilePath: "/private/deployments.json",
        draftsFilePath: "/private/drafts.json",
        fetch: net.fetch,
        hostPort: createNetworkHostPort({
          fetch: net.fetch,
          lifecycle,
          now: () => new Date(),
          openWebSocket: net.openWebSocket,
          origin: { app: "ios", device: "phone" },
        }),
        lifecycle,
        oauthIdentity: {
          accountCallback: opensteerMobileAccountOAuthCallback,
          application: "mobile",
          clientId: opensteerMobileOAuthClientId,
          hostCallback: opensteerMobileHostOAuthCallback,
        },
        openAuthorization: async (address) => {
          const back = await options.browser!(address);
          setTimeout(() => void app.oauth.handleCallback(back), 0);
        },
        openIntegrationAuthorization: async () => {
          throw new Error("The phone opens no plugin's sign-in here.");
        },
        privateFiles: files,
        quietSeenFilePath: "/private/quiet-seen.json",
        randomBytes: (size) => new Uint8Array(randomBytes(size)),
        records,
        selectionFilePath: "/private/selection.json",
        signedOutFilePath: "/private/signed-out.json",
        usageNoticesFilePath: "/private/usage-notices.json",
      });
      running = app;
      await app.initialize();
      const host = () => {
        const { hostClient } = app.getSnapshot().selection;
        if (!hostClient) throw new Error("The phone has nothing open.");
        return hostClient;
      };
      const shows = () => {
        const { hostClient, row } = app.getSnapshot().selection;
        if (!hostClient) return `nothing open (${row?.status}): ${net.asked.slice(-3).join(", ")}`;
        const { phase, issue } = hostClient.connection.getSnapshot();
        return issue?.code === "company" ? "the company's screen" : (issue?.code ?? phase);
      };
      return {
        app,
        host,
        shows: (what: string) =>
          vi.waitFor(() => expect(shows()).toBe(what), { interval: 50, timeout: 60_000 }),
        id: () => app.getSnapshot().selection.deploymentId!,
      };
    },
  };
}

/** Joins from an app that may, over what reaches the Home: the company's page, and back. */
async function joinFrom(
  { fetch }: { readonly fetch: (input: URL | string, init?: RequestInit) => Promise<Response> },
  { rpc }: Pick<HostClient, "rpc">,
  company: Awaited<ReturnType<typeof copiedCompanyServer>>,
) {
  const joining = await rpc["commands.dispatch"]({
    type: "company.join",
    server: company.url,
    idempotencyKey: randomUUID(),
  });
  if (!joining.ok || joining.data.type !== "company.join") throw new Error(JSON.stringify(joining));
  const launch = await fetch(joining.data.launchUrl!, { redirect: "manual" });
  const cookie = launch.headers.getSetCookie().map((one) => one.split(";")[0]!);
  const joinPage = new URL(launch.headers.get("location")!);
  const back = await company.visit(joinPage, ann);
  const page = await fetch(back, { headers: { cookie: cookie.join("; ") } });
  expect(await page.text()).toContain("Joined Acme");
  /** What the company's IT reads as this computer's name. */
  return joinPage.searchParams.get("computer");
}

it(
  "opens the company's screen on a phone at a Home's own address, joins and signs in and out there",
  { timeout: 300_000 },
  async () => {
    const origin = "https://home.example.test";
    const setupCode = randomBytes(32).toString("base64url");
    const mainToken = randomBytes(32).toString("base64url");
    const environmentId = createId("environment");
    const net = network();
    const account = workAccount();
    const side = companySide();
    let folder: SystemFolderContent = { kind: "none" };
    const company = await copiedCompanyServer();
    close.unshift(() => company.close());
    await company.rules(rules);
    const directory = await mkdtemp(join(tmpdir(), "company-phone-"));
    close.unshift(() => rm(directory, { recursive: true, force: true }));
    const database = await cloneTestDatabase("host");
    close.unshift(async () => database.drop?.());
    const port = await freePort();
    const { runtime } = await ownTestDatabaseProducer(database.url, async () => {
      const started = await createHostRuntime(
        parseHostConfig({
          OPENSTEER_MODE: "development",
          OPENSTEER_DEPLOYMENT_KIND: "personal",
          OPENSTEER_DATABASE_URL: database.url,
          OPENSTEER_AUTH_SECRET: "company-phone-auth-secret".padEnd(48, "s"),
          OPENSTEER_HOST_DATA_DIR: join(directory, "host"),
          OPENSTEER_PORT: String(port),
          OPENSTEER_BIND_ADDRESS: "127.0.0.1",
          OPENSTEER_CANONICAL_ORIGIN: origin,
          OPENSTEER_HOSTING_ENVIRONMENT_ID: environmentId,
          OPENSTEER_AGENT_HOME: join(directory, "agent-home"),
          OPENSTEER_NATIVE_FS_HELPER: resolve("apps/runner/native-fs-helper/opensteer-native-fs"),
          OPENSTEER_INITIAL_OWNER_ENROLLMENT_TOKEN: setupCode,
          OPENSTEER_INITIAL_MAIN_RUNNER_ENROLLMENT_TOKEN: mainToken,
          OPENSTEER_PERSONAL_ACCOUNT_ISSUER: account.options.personalAccountIssuer.origin,
        }),
        {
          accountDirectoryFetch: account.options.accountDirectoryFetch,
          company: { folder: { read: async () => folder } },
          logger: false,
        },
      );
      return { runtime: started, close: () => started.close() };
    });
    close.unshift(() => runtime.close());
    await runtime.listen();
    net.homes.set(origin, port);

    // The person in a browser, whose cookies it keeps.
    let cookies = "";
    const browse = async (name: string, input: object) => {
      const response = await net.fetch(`${origin}/v1/rpc/${name}`, {
        method: "POST",
        body: JSON.stringify(input),
        headers: {
          ...apiVersionHeaders(),
          "content-type": "application/json",
          cookie: cookies,
          origin,
        },
      });
      const set = response.headers.getSetCookie().map((one) => one.split(";")[0]!);
      if (set.length > 0) cookies = set.join("; ");
      const answer = (await response.json()) as { data?: Record<string, unknown> };
      expect(response.status, `${name}: ${JSON.stringify(answer)}`).toBe(200);
      return answer.data!;
    };
    await browse("auth.setup.exchange", { token: setupCode });
    await browse("auth.setup.claim", { kind: "password", email: ann, password });
    const owner = cookies;
    const check = async () => {
      cookies = owner;
      await browse("commands.dispatch", { type: "company.check", idempotencyKey: randomUUID() });
    };
    const { socket } = await connectPrimary(
      port,
      RunnerDescriptorSchema.parse({
        bootId: RunnerBootIdSchema.parse(`rbt_${randomUUID()}`),
        capabilities: [runEventsCapability],
        modules: { agents: { environmentIds: [environmentId], harnessDrivers: [] } },
        name: mainComputerDefaultName,
        runnerId: createId("runner"),
        runnerKind: "main",
        runtimeVersion: "test",
      }),
      { token: mainToken },
    );
    close.unshift(async () => socket.close());
    const { database: rows } = runtime.store;
    // A networked Home tells its Account its address, which would answer that it knows no such link.
    account.letsGo = false;
    await account.link(rows);

    const iphone = phone(net, {
      browser: async (address) => {
        cookies = "";
        const { pathname, search } = new URL(address);
        const asked = await net.fetch(`${origin}${pathname}${search}`, {
          headers: { accept: "text/html" },
        });
        expect(asked.status, await asked.clone().text()).toBe(302);
        const signIn = new URL(asked.headers.get("location")!, origin);
        const { redirectUrl } = await browse("auth.password.signIn", {
          email: ann,
          password,
          oauthQuery: signIn.search.slice(1),
        });
        const consent = await browse("auth.native.complete", {
          accept: true,
          oauthQuery: new URL(redirectUrl as string).search.slice(1),
        });
        return consent.url as string;
      },
    });
    const add = async () => {
      const verified = await verifyAccessEndpoint({ fetch: net.fetch, kind: "canonical", origin });
      return deploymentConnectionFromVerifiedEndpoints({
        endpoints: [verified],
        kind: "personal",
        name: "Bakery",
        source: { kind: "manual" },
      });
    };
    const first = await iphone.launch();
    const home = await add();
    await first.app.catalog.upsertAndSelect(home);
    await first.app.select(home.authority.document.deploymentId);
    await first.app.signIn(first.id());
    await first.shows("ready");

    // IT locks the computer while the phone looks at it.
    folder = systemFolder({ company: company.url });
    await side.look();
    await first.shows("the company's screen");

    // Beside what a Mac's own Home answers (`company-host.integration.test.ts`) only the OAuth an
    // app signs in by at this address.
    expect(await answeringAtTheGate(runtime.app)).toMatchInlineSnapshot(`
      [
        "GET /.well-known/opensteer",
        "GET /healthz",
        "GET /internal/v1/runners",
        "GET /internal/v1/runners/auxiliary/:module",
        "GET /maintenance/v1/desktop-update",
        "GET /ready",
        "GET /v1/auth/native/oauth2/authorize",
        "GET /v1/auth/oidc/callback",
        "GET /v1/auth/session",
        "GET /v1/company/callback",
        "GET /v1/integration-authorizations/:attemptId/launch",
        "GET /v1/rpc/auth.config",
        "GET /v1/rpc/company.get",
        "GET /v1/rpc/personal.accountLink.get",
        "GET /v1/rpc/personal.readiness.get",
        "GET /v1/ui/builds/:buildId/files/*",
        "GET /v1/ui/builds/:buildId/manifest",
        "POST /v1/auth/native/oauth2/revoke",
        "POST /v1/auth/native/oauth2/token",
        "POST /v1/personal-remote-access/account-link/consume",
        "POST /v1/personal-remote-access/account-link/proof",
        "POST /v1/personal-remote-access/account-link/resume",
        "POST /v1/personal-remote-access/account-unlink/remove-link",
        "POST /v1/personal-remote-access/account-unlink/revoke-sessions",
        "POST /v1/rpc/auth.native.complete",
        "POST /v1/rpc/auth.oidc.begin",
        "POST /v1/rpc/auth.password.recover",
        "POST /v1/rpc/auth.password.signIn",
        "POST /v1/rpc/auth.password.signUp",
        "POST /v1/rpc/auth.setup.claim",
        "POST /v1/rpc/auth.setup.exchange",
        "POST /v1/rpc/auth.signOut",
        "POST /v1/rpc/commands.dispatch",
        "POST /v1/runner/leave",
      ]
    `);

    // An hour later its access token is over: started anew, the app first renews it.
    const expire = async () => {
      iphone.quit();
      const { hosts } = await iphone.credentials.load();
      expect(hosts).toHaveLength(1);
      await iphone.credentials.setHost({
        ...hosts[0]!,
        accessTokenExpiresAt: new Date(Date.now() - 60_000).toISOString(),
      });
      net.asked.length = 0;
      return iphone.launch();
    };
    const second = await expire();
    await second.shows("the company's screen");
    expect(net.asked).toContain("POST /v1/auth/native/oauth2/token 200");
    const waits = await readCompany(second.host());
    expect(companyGateView(waits.company, waits.finishOn).join).toMatchObject({
      server: company.url,
    });
    // Nobody named it, and its system may be a container's: it goes by the address people know.
    expect(await joinFrom(net, second.host(), company)).toBe("home.example.test");
    second.host().connection.retry();
    await second.shows("ready");

    // The company ends it. The phone still signs out, which ends its sign-in at the Home too.
    await company.end(ann);
    await check();
    const third = await expire();
    await third.shows("the company's screen");
    const signIns = async () =>
      (await sql`select id from host_oauth_refresh_tokens where revoked is null`.execute(rows))
        .rows;
    expect(await signIns()).not.toEqual([]);
    await third.app.signOut(third.id());
    expect(net.asked).toContain("POST /v1/auth/native/oauth2/revoke 200");
    expect(await signIns()).toEqual([]);
    expect((await iphone.credentials.load()).hosts).toEqual([]);

    // And in again, at the same closed gate.
    await third.app.signIn(home.authority.document.deploymentId);
    await third.shows("the company's screen");
  },
);

it(
  "opens the company's screen on a phone that comes by the Account's address, joins and signs out there",
  { timeout: 300_000 },
  async () => {
    const route = "https://mac.connect.example.test";
    const net = network();
    const account = workAccount();
    const side = companySide();
    const issuer = account.options.personalAccountIssuer.origin;
    const keys = generateKeyPairSync("ed25519");
    let folder: SystemFolderContent = { kind: "none" };
    const company = await copiedCompanyServer();
    close.unshift(() => company.close());
    await company.rules(rules);
    const database = await cloneTestDatabase("host");
    close.unshift(async () => database.drop?.());
    const host = await startPrivateMachineHost(database.url, {
      ...account.options,
      company: { folder: { read: async () => folder } },
      logger: false,
      personalAccountGrantFetch: async (input) => {
        expect(new URL(String(input)).href).toBe(`${issuer}/api/auth/jwks`);
        const key = keys.publicKey.export({ format: "jwk" });
        return Response.json({ keys: [{ ...key, alg: "EdDSA", kid: "account", use: "sig" }] });
      },
    });
    close.unshift(() => host.close());
    const { database: rows } = host.store;
    await account.link(rows);
    const { subject } = await rows
      .selectFrom("personalRemoteAccountLink")
      .select("subject")
      .executeTakeFirstOrThrow();
    const status = await configurePersonalRemoteAccess(host, {
      schemaVersion: 1,
      mode: "connect",
      routeOrigin: route,
    });
    const accessRoute = status.route!;
    net.homes.set(route, host.hostPort);
    // The Account: it signs the phone's way in, and its list of computers can't be read just now.
    net.services.set(issuer, async (url) => {
      if (!url.pathname.endsWith("/personal-session-grants"))
        return new Response(null, { status: 503 });
      const { document } = accessRoute;
      const now = Math.floor(Date.now() / 1_000);
      const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
      const signed = `${encode({ alg: "EdDSA", kid: "account" })}.${encode({
        account: { issuer, subject },
        authority: document.authority,
        clientSurface: "native",
        deploymentId: document.authority.deploymentId,
        personalHostAccessRouteEnvelopeSha256: personalHostAccessRouteEnvelopeSha256(accessRoute),
        route: document,
        routeGeneration: document.route.generation,
        targetKind: "personal-connect",
        tokenUse: "opensteer-account-host-session",
        aud: document.authority.canonicalOrigin,
        exp: now + 120,
        iat: now,
        iss: issuer,
        jti: `ahs_${randomUUID()}`,
        sub: subject,
      })}`;
      const signature = sign(null, Buffer.from(signed), keys.privateKey).toString("base64url");
      return Response.json({
        expiresAt: new Date((now + 120) * 1_000).toISOString(),
        grant: `${signed}.${signature}`,
      });
    });
    const check = () =>
      host.api["commands.dispatch"]({ type: "company.check", idempotencyKey: randomUUID() });

    const iphone = phone(net, { accountOrigin: issuer });
    await iphone.credentials.setAccount({
      accessToken: `account-access-${"a".repeat(24)}`,
      accessTokenExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      email: ann,
      grantedScopes: ["openid"],
      issuerOrigin: issuer,
      refreshToken: `account-refresh-${"r".repeat(24)}`,
      subject: ControlPlaneAccountIdSchema.parse(subject),
      updatedAt: new Date().toISOString(),
      viewLoginId: randomUUID(),
    });
    const source: DeploymentConnectionSource = {
      kind: "account",
      issuer,
      subject: ControlPlaneAccountIdSchema.parse(subject),
    };
    const listed: DeploymentConnectionInput = deploymentConnectionFromVerifiedPersonalRoute({
      name: "Bakery Mac",
      source,
      verified: await verifyPersonalAccessEndpoint({ fetch: net.fetch, origin: route }),
    });

    // The computer is locked before this phone ever saw it.
    folder = systemFolder({ company: company.url });
    await side.look();
    const first = await iphone.launch();
    await first.app.catalog.upsertAndSelect(listed);
    await first.app.openDeployment(listed.authority.document.deploymentId);
    await first.shows("the company's screen");
    expect(net.asked).toContain("POST /v1/auth/session-exchange 200");
    const second = await iphone.launch();
    await second.shows("the company's screen");
    // Joining is done at the computer itself, and the phone says so.
    const waits = await readCompany(second.host());
    expect(waits.company).toMatchObject({ locked: true, status: "not-joined" });
    expect(companyGateView(waits.company, waits.finishOn)).toMatchObject({
      detail: expect.stringContaining(`Join in Opensteer on ${await computerName()}.`),
      join: null,
    });
    await joinFrom(globalThis, { rpc: host.api }, company);
    second.host().connection.retry();
    await second.shows("ready");

    // Ended, the phone signs out of this one Opensteer.
    await company.end(ann);
    await check();
    const third = await iphone.launch();
    await third.shows("the company's screen");
    const signIns = () =>
      rows.selectFrom("personalRemoteSessions").select("authSessionId").execute();
    expect(await signIns()).toHaveLength(1);
    await third.app.signOut(third.id());
    expect(await signIns()).toEqual([]);
  },
);

/** This computer's own Home as the desktop app starts it and keeps it, with its own services. */
async function desktopApp(
  host: Awaited<ReturnType<typeof startPrivateMachineHost>>,
  machine: Awaited<ReturnType<typeof connectCallerMachine>>,
) {
  // The window's partition: it keeps the session the app's own start gives it.
  let cookies = "";
  const fetch = async (_id: string, input: URL | RequestInfo, init: RequestInit) => {
    const headers = new Headers(init.headers);
    if (init.credentials !== "omit" && cookies) headers.set("cookie", cookies);
    const response = await globalThis.fetch(input, { ...init, headers });
    const set = response.headers.getSetCookie().map((one) => one.split(";")[0]!);
    if (set.length > 0) cookies = set.join("; ");
    return response;
  };
  const origin = host.origin.origin;
  const found = await verifyAccessEndpoint({ kind: "canonical", origin });
  const { deploymentId, hostInstanceId } = found.discovery;
  const manifest: PersonalDeploymentManifest = {
    createdAt: new Date().toISOString(),
    databaseInitialized: true,
    deploymentId,
    environmentId: machine.environmentId,
    hostInstanceId,
    hostKeyFingerprint: hostKeyFingerprint(found.discoveryEnvelope.publicKey.spki),
    hostPort: host.hostPort,
    name: "This Mac",
    ownerInitialized: true,
    postgresPort: 5432,
    release: {
      architecture: "arm64",
      hostVersion: "1.0.0",
      manifestSha256: "a".repeat(64),
      operatingSystem: "darwin",
      postgresMajor: 17,
      postgresVersion: "17.4.0",
      runnerVersion: "1.0.0",
    },
    revision: 1,
    runnerId: machine.runnerId,
    schemaVersion: 3,
    setupIntentId: randomUUID(),
    updatedAt: new Date().toISOString(),
  };
  const authority = PersonalHostRuntimeRecordSchema.parse({
    discovery: found.discovery,
    discoveryEnvelope: found.discoveryEnvelope,
    localOrigin: origin,
    observedAt: new Date().toISOString(),
    ownership: "desktop-personal-host-supervisor",
    schemaVersion: 2,
    state: "ready",
    verification: "signed-loopback-discovery",
  });
  const control = new NativePersonalRemoteHostControl({
    fetch,
    runtime: { current: async () => authority },
  });
  return {
    authority,
    control,
    remote: new DesktopPersonalHostRemoteAdapter(control),
    window: createDesktopHostApi({
      origin,
      fetch: (input, init) => fetch(deploymentId, input, init ?? {}),
    }),
    /** What the app's start waits for, in its order: a refusal here stops the Home again. */
    start: async () => {
      const { signal } = new AbortController();
      const { environmentId, runnerId } = machine;
      const starting = new NativePersonalHostControl({ fetch, requestTimeoutMs: 10_000 });
      await starting.waitForHost(origin, manifest, signal);
      const token = host.config.identity.localOwnerClaimToken!;
      await starting.bootstrap(origin, manifest, token, signal);
      await starting.waitForRunner(origin, deploymentId, environmentId, runnerId, signal);
      await starting.ensureAgentHome(origin, deploymentId, signal);
    },
  };
}

it(
  "starts this computer's own Home in the desktop app at the closed gate, and joins from there",
  { timeout: 300_000 },
  async () => {
    const company = await copiedCompanyServer();
    close.unshift(() => company.close());
    await company.rules(rules);
    let folder: SystemFolderContent = { kind: "none" };
    const side = companySide();
    const account = workAccount();
    const { personalAccountIssuer, accountDirectoryFetch } = account.options;
    const heard: string[] = [];
    const database = await cloneTestDatabase("host");
    close.unshift(async () => database.drop?.());
    const host = await startPrivateMachineHost(database.url, {
      personalAccountIssuer,
      // The Account hears where this computer is reached.
      accountDirectoryFetch: async (input, init) => {
        if (new URL(String(input)).pathname !== "/v1/host/connect")
          return accountDirectoryFetch(input, init);
        const { accessRoute, generation, origin, state } = JSON.parse(String(init?.body));
        heard.push(state ?? init?.method);
        if (init?.method === "DELETE") return Response.json({ generation: 1, revoked: true });
        return Response.json({
          accessRoute,
          generation,
          lastSeenAt: new Date().toISOString(),
          origin,
          state,
        });
      },
      company: { folder: { read: async () => folder } },
      logger: false,
    });
    close.unshift(() => host.close());
    // Locked before anybody opened it: its Runner comes to a closed gate too.
    folder = systemFolder({ company: company.url });
    await side.look();
    const machine = await connectCallerMachine(host, {
      name: "This Mac",
      token: host.hostingRunnerEnrollmentToken,
    });
    close.unshift(() => machine.close());
    const { database: rows } = host.store;
    const app = await desktopApp(host, machine);
    const standing = async () => (await readCompany({ rpc: app.window })).company;
    const join = () =>
      app.window["commands.dispatch"]({
        type: "company.join",
        server: company.url,
        idempotencyKey: randomUUID(),
      });

    // Signed in to no Account.
    await app.start();
    expect(await standing()).toMatchObject({ locked: true, status: "not-joined" });
    expect(await join()).toMatchObject({
      ok: false,
      error: { message: "Sign in to Opensteer with your work account first." },
    });

    // Signed in, it is asked to be reached from elsewhere too. That waits, by the name of the gate.
    await account.link(rows);
    await app.start();
    expect(await app.control.status(app.authority)).toMatchObject({
      accountLink: { state: "active" },
    });
    await expect(app.control.requestReach(app.authority, randomUUID())).rejects.toMatchObject({
      reason: companyGateReason,
    });
    await joinFrom(globalThis, { rpc: app.window }, company);
    await app.start();
    expect(await app.window["personal.shell.get"]({})).toMatchObject({ ok: true });

    // Then the person's other devices reach it, and the company ends it.
    const route = "https://mac.connect.example.test";
    await configurePersonalRemoteAccess(host, {
      schemaVersion: 1,
      mode: "connect",
      routeOrigin: route,
    });
    await company.end(ann);
    await host.api["commands.dispatch"]({ type: "company.check", idempotencyKey: randomUUID() });
    expect(await standing()).toMatchObject({ locked: true, status: "ended" });

    // Started anew it still says where it is reached, so they find the gate there. No other way in.
    await app.start();
    const accessRoute = await app.remote.configureConnect(app.authority, route);
    await app.remote.publish({ accessRoute, authority: app.authority, state: "ready" });
    expect(heard).toEqual(["ready"]);
    await expect(
      app.remote.configureConnect(app.authority, "https://other.example.test"),
    ).rejects.toThrow("This changes only as part of a change you asked for in Opensteer.");
    expect(await app.control.status(app.authority)).toMatchObject({
      mode: "connect",
      route: accessRoute,
    });
    // Taking it away, which the person asked for before the gate closed, is finished behind it.
    await asRemoteAccessStep(rows, "off", () => app.remote.disableConnect(app.authority));
    await app.remote.revokeConnectResource(
      app.authority,
      ConnectOperationIdSchema.parse(`cop_${randomUUID()}`),
    );
    await app.remote.publish({ accessRoute: null, authority: app.authority, state: "disabled" });
    expect(heard).toEqual(["ready", "DELETE", "disabled"]);

    // And it joins again from the same screen.
    await joinFrom(globalThis, { rpc: app.window }, company);
    expect(await app.window["personal.shell.get"]({})).toMatchObject({ ok: true });
  },
);
