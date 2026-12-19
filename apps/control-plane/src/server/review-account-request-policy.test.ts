// Request-policy regressions at the Account and Portal boundaries.
import { runInNewContext } from "node:vm";
import { ControlPlaneAccountIdSchema } from "@opensteer/control-plane-protocol";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, expect, it, vi } from "vitest";
import { withBrowserCookies } from "@opensteer/shared/browserCookies";
import type { ControlPlaneAuth } from "../auth/auth.js";
import type { ControlPlaneConfig } from "../config.js";
import { directoryDeployment, personalDeployment } from "../portal/deployments.test-support.js";
import { createPortalRouter } from "../portal/portal.js";
import { accountCookiePolicy, takePortalReplacement } from "./browser-cookies.js";
import { workspaceDependencies, WorkspaceExtensionError } from "./workspace-extension.js";

const publicOrigin = new URL("https://accounts.example.test");
const portalOrigin = new URL("https://app.example.test");
const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

function server(stage: "prepare" | "move" | "only-new" = "prepare") {
  const getSession = vi.fn(async () => ({ session: { expiresAt: new Date("2030-01-01") } }));
  const auth = { api: { getSession } } as unknown as ControlPlaneAuth;
  const app = withBrowserCookies(
    Fastify(),
    accountCookiePolicy({ publicOrigin, portalOrigin, accountCookieStage: stage, auth }),
  );
  closers.push(() => app.close());
  return app;
}

// FINDING 1. A browser without Fetch Metadata (Safari and iOS before 16.4) sends no Origin and no
// Sec-Fetch-Site on a same-origin fetch GET, so the gate withholds the Portal cookie from the waiting
// page's poll (portal/pages.ts, credentials "same-origin"). The floor stays (Home has the same rule on
// main); what the person gets must not be a page that waits for ever. A document still carries the
// cookie, so a poll that cannot see the session reloads the page, and the page itself moves on.
const safari15 = {
  host: "portal.test",
  "user-agent":
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/15.6 Safari/605.1.15",
  cookie: "__Host-opensteer.portal=ops_token",
};
const asDocument = {
  ...safari15,
  accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
};
const asFetch = { ...safari15, accept: "*/*", referer: "https://portal.test/install" };
const asModernFetch = {
  ...asFetch,
  "sec-fetch-site": "same-origin",
  "sec-fetch-mode": "cors",
  "sec-fetch-dest": "empty",
};

function waitingPortal(setup: { ready: boolean }) {
  const accountId = ControlPlaneAccountIdSchema.parse(`acct_${crypto.randomUUID()}`);
  const ready = [directoryDeployment(personalDeployment("ready"))];
  const deployments = () => (setup.ready ? ready : []);
  const router = createPortalRouter({
    accountDeletion: {} as never,
    auth: {} as never,
    cloudComputers: { listForAccount: async () => [] } as never,
    desktopDownloadUrl: "https://download.test/app",
    portalOrigin: new URL("https://portal.test"),
    personalRemoteAccount: {
      issueSessionGrant: async () => ({
        expiresAt: "2099-01-01T00:00:00.000Z",
        grant: `${"a".repeat(32)}.${"b".repeat(32)}.${"c".repeat(32)}`,
      }),
    } as never,
    portalSessions: {
      read: async (token: string) =>
        token === "ops_token"
          ? {
              accountId,
              accountSessionCreatedAt: new Date("2026-08-21T11:59:00.000Z"),
              accountSessionId: "session-1",
              displayName: "Sam",
              email: "sam@example.test",
              expiresAt: new Date("2099-08-21T12:00:00.000Z"),
              signInProvider: "google",
            }
          : undefined,
      signOut: async () => true,
    } as never,
    publicOrigin: new URL("https://accounts.portal.test"),
    store: {
      deploymentForAccount: async (_account: unknown, id: string) =>
        deployments().find((deployment) => deployment.id === id) ?? null,
      listDeployments: async () => deployments(),
    } as never,
  });
  const auth = { api: { getSession: async () => null } } as unknown as ControlPlaneAuth;
  const app = withBrowserCookies(
    Fastify(),
    accountCookiePolicy({
      publicOrigin: new URL("https://accounts.portal.test"),
      portalOrigin: new URL("https://portal.test"),
      auth,
    }),
  );
  router.register(app);
  app.get("/", { config: { browser: "handoff" } }, (request, reply) => router.home(request, reply));
  closers.push(() => app.close());
  return app;
}

/** Runs the page's own script against the server, as that browser would, until it navigates. */
async function runWaitingPage(app: FastifyInstance, body: string, headers: Record<string, string>) {
  const source = [...body.matchAll(/<script nonce="[^"]+">([\s\S]*?)<\/script>/gu)]
    .map((match) => match[1]!)
    .find((text) => text.includes("fetch("));
  expect(source).toBeDefined();
  const timers: (() => unknown)[] = [];
  const went: { to?: string } = {};
  const location = {
    replace: (to: string) => void (went.to = to),
    reload: () => void (went.to = "reload"),
  };
  const fetch = async (path: string) => {
    const response = await app.inject({ method: "GET", url: path, headers });
    return { ok: response.statusCode === 200, json: async () => response.json() };
  };
  runInNewContext(source!, {
    document: {
      hidden: false,
      addEventListener: () => {},
      getElementById: () => ({ addEventListener: () => {} }),
    },
    fetch,
    location,
    setTimeout: (callback: () => unknown) => void timers.push(callback),
  });
  for (let step = 0; step < 6 && timers.length && !went.to; step++) await timers.shift()!();
  return went.to;
}

it("keeps install instructions on a second computer when another is already ready", async () => {
  const app = waitingPortal({ ready: true });
  for (const headers of [
    asDocument,
    {
      ...asDocument,
      "sec-fetch-site": "none",
      "sec-fetch-mode": "navigate",
      "sec-fetch-dest": "document",
    },
  ]) {
    const install = await app.inject({ url: "/install", headers });
    expect(install.statusCode).toBe(200);
    expect(install.body).toContain("Install Opensteer on this Mac");
    expect(install.body).toContain("Download again");
    expect(install.body).not.toContain("Waiting for Opensteer to open");
    expect(install.body).not.toContain('fetch("/state"');
  }
});

it("reloads the waiting phone page at the root without sending it to the install page", async () => {
  const app = waitingPortal({ ready: false });
  const phone = await app.inject({
    url: "/",
    headers: { ...asDocument, "user-agent": "Mozilla/5.0 (iPhone)" },
  });
  expect(await runWaitingPage(app, phone.body, asFetch)).toBe("reload");
});

it("moves an already waiting install page on when setup finishes, with or without Fetch Metadata", async () => {
  // Opensteer is not set up yet. The page reloads itself as a document and is still signed in.
  const setup = { ready: false };
  const app = waitingPortal(setup);
  const install = await app.inject({ url: "/install", headers: asDocument });
  expect(install.statusCode).toBe(200);
  expect(install.body).toContain("Waiting for Opensteer to open");
  const recheck = await runWaitingPage(app, install.body, asFetch);
  expect(recheck).toBe("/install?waiting=1");
  const again = await app.inject({ url: recheck!, headers: asDocument });
  expect(again.body).toContain("Waiting for Opensteer to open");
  const signedOut = await app.inject({ url: recheck!, headers: { ...asDocument, cookie: "" } });
  expect(signedOut.statusCode).toBe(303);
  expect(signedOut.headers.location).toContain("return=%2Finstall");
  // A browser with Fetch Metadata keeps polling quietly and never reloads.
  expect(await runWaitingPage(app, install.body, asModernFetch)).toBeUndefined();

  // Opensteer becomes ready while the page waits. The reloaded page goes on to `/`, which opens it.
  setup.ready = true;
  expect(await runWaitingPage(app, again.body, asFetch)).toBe(recheck);
  const reloaded = await app.inject({ url: recheck!, headers: asDocument });
  expect(reloaded.statusCode).toBe(303);
  expect(reloaded.headers.location).toBe("/");
  const opening = await app.inject({ url: "/", headers: asDocument });
  expect(opening.statusCode).toBe(200);
  expect(opening.body).toContain("Opening Opensteer");
  // With Fetch Metadata, the poll itself moves the page on.
  expect(await runWaitingPage(app, again.body, asModernFetch)).toBe("/");
});

// FINDING 2. The gate removes `request.headers.cookie`, but Node keeps the original field in
// `request.raw.rawHeaders`. Nothing in the control plane reads it today; nothing stops a handler from
// doing so, and the boundary script does not look for it.
it("FINDING 2: a handler cannot recover a cookie the gate withheld from a cross-origin request", async () => {
  const app = server();
  app.post("/v1/account/profile", { config: { browser: "action" } }, async (request) => {
    const raw = request.raw.rawHeaders;
    const index = raw.findIndex((name, i) => i % 2 === 0 && name.toLowerCase() === "cookie");
    return { parsed: request.headers.cookie ?? null, raw: index < 0 ? null : raw[index + 1] };
  });
  const result = await app.inject({
    method: "POST",
    url: "/v1/account/profile",
    headers: {
      host: publicOrigin.host,
      origin: "https://evil.browser.example.test",
      cookie: "__Secure-__Host-opensteer.account=victim",
    },
  });
  expect(result.json().parsed).toBeNull();
  expect(result.json().raw).toBeNull();
});

// FINDING 3. The startup check only asks that a declaration exist. A misspelt kind starts, and the
// route silently gets the narrowest treatment (or, for any name ending in "-return", the callback one).
it("FINDING 3: an unknown route kind stops startup like a missing one, and says which", async () => {
  const app = server();
  expect(() =>
    app.get("/account", { config: { browser: "pages" as never } }, async () => "ok"),
  ).toThrow('Unknown browser policy "pages" on GET /account');
  expect(() =>
    app.get("/flow", { config: { browser: "made-up-return" as never } }, async () => "ok"),
  ).toThrow('Unknown browser policy "made-up-return" on GET /flow');
  // From the workspace extension too: the operator sees the route and the misspelt kind.
  const workspace = await extensionRegistering((scope) =>
    scope.get("/workspace/:id", { config: { browser: "pages" as never } }, async () => "ok"),
  );
  expect(() => workspace.register!(server())).toThrow(
    'Could not register Account workspace routes: Unknown browser policy "pages" on GET /workspace/:id',
  );
});

// FINDING 0. An extension route without a declaration stops Account from starting. The error at
// this boundary must name the route (method and path, nothing else) so an operator sees at once what
// to fix. It must still never repeat the module's own messages, even one that imitates the gate.
async function extensionRegistering(register: (app: FastifyInstance) => void) {
  const dependencies = workspaceDependencies(
    { publicOrigin, cloudComputers: { stripeKey: "sk_test_example" } } as ControlPlaneConfig,
    "1",
    async () => ({
      apiVersion: 1,
      open: async () => ({ views: async () => new Map(), change: async () => {}, register }),
    }),
  );
  return dependencies.workspaces!({} as never);
}

it("FINDING 0: an undeclared extension route stops startup and the error names only that route", async () => {
  const undeclared = await extensionRegistering((app) => {
    app.get("/workspace/ok", { config: { browser: "api" } }, async () => "ok");
    app.post("/workspace/:id/wake", async () => "ok");
  });
  expect(() => undeclared.register!(server())).toThrow(
    new WorkspaceExtensionError(
      "Could not register Account workspace routes: Declare the browser policy on POST /workspace/:id/wake",
    ),
  );
  // A module that throws its own look-alike gets the plain refusal.
  const imitation = await extensionRegistering(() => {
    throw new Error("Declare the browser policy on GET /secret-token-abc");
  });
  expect(() => imitation.register!(server())).toThrow(
    new WorkspaceExtensionError("Could not register Account workspace routes."),
  );
  // A module that wraps the gate's refusal still names the route, never its own words.
  const wrapped = await extensionRegistering((app) => {
    try {
      app.get("/workspace/wrapped", async () => "ok");
    } catch (cause) {
      throw new Error("private detail", { cause });
    }
  });
  expect(() => wrapped.register!(server())).toThrow(
    new WorkspaceExtensionError(
      "Could not register Account workspace routes: Declare the browser policy on GET /workspace/wrapped",
    ),
  );
});

// CHECK A. A provider callback never sees the Account session, under either spelling, in any stage;
// it does see its own state cookie under either spelling.
it.each(["prepare", "move", "only-new"] as const)(
  "CHECK A (%s): the provider callback gets state cookies only",
  async (stage) => {
    const app = server(stage);
    app.get(
      "/api/auth/callback/:provider",
      { config: { browser: "provider-return" } },
      async (r) => ({
        cookie: r.headers.cookie ?? null,
      }),
    );
    const result = await app.inject({
      method: "GET",
      url: "/api/auth/callback/google?code=c&state=s",
      headers: {
        host: publicOrigin.host,
        "sec-fetch-site": "cross-site",
        "sec-fetch-mode": "navigate",
        "sec-fetch-dest": "document",
        cookie:
          "__Secure-__Host-opensteer.account=old; __Host-opensteer.account=new; __Secure-better-auth.state=st",
      },
    });
    const cookie: string = result.json().cookie ?? "";
    expect(cookie).not.toMatch(/opensteer\.account=/u);
    expect(cookie).toBe(stage === "only-new" ? "" : "__Secure-better-auth.state=st");
  },
);

// CHECK B. The Portal callback receives only its flow cookie; the previous Portal session is held aside
// for replacement only on a navigation (or same-origin) return, never on a cross-site fetch or frame.
it("CHECK B: the previous Portal session is never a credential and is held only on a navigation", async () => {
  const app = server();
  const seen: { cookie: string | null; previous: string | undefined }[] = [];
  app.get("/auth/callback", { config: { browser: "portal-return" } }, async (request) => {
    seen.push({ cookie: request.headers.cookie ?? null, previous: takePortalReplacement(request) });
    return "ok";
  });
  const cookie = "__Host-opensteer.portal=ops_before; __Host-opensteer.portal-flow=flow";
  for (const [mode, dest] of [
    ["navigate", "document"],
    ["no-cors", "image"],
    ["navigate", "iframe"],
  ])
    await app.inject({
      method: "GET",
      url: "/auth/callback?code=c&state=s",
      headers: {
        host: portalOrigin.host,
        "sec-fetch-site": "cross-site",
        "sec-fetch-mode": mode!,
        "sec-fetch-dest": dest!,
        cookie,
      },
    });
  expect(seen).toEqual([
    { cookie: "__Host-opensteer.portal-flow=flow", previous: "ops_before" },
    { cookie: null, previous: undefined },
    { cookie: null, previous: undefined },
  ]);
});
