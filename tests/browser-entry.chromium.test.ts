import Fastify, { type FastifyRequest } from "fastify";
import { chromium } from "playwright-core";
import { expect, it } from "vitest";
import { withBrowserCookies } from "@opensteer/shared/browserCookies";
import {
  accountCookiePolicy,
  takePortalReplacement,
} from "../apps/control-plane/src/server/browser-cookies.js";
import type { ControlPlaneAuth } from "../apps/control-plane/src/auth/auth.js";
import { cloudComputerBillingPortalPath } from "../apps/control-plane/src/cloud-computers/portal-pages.js";
import { registerCloudComputerPortal } from "../apps/control-plane/src/cloud-computers/portal-routes.js";
import type { CloudComputerStore } from "../apps/control-plane/src/cloud-computers/store.js";
import { ControlPlaneAccountIdSchema } from "../packages/control-plane-protocol/src/index.js";

// Separate ports give Chromium two distinct same-site origins without any
// local DNS or certificate changes. localhost supplies the cross-site sender.
// The database suite checks the real authorization code and grant transaction.
it.each([true, false])(
  "keeps browser entries direct with JavaScript enabled=%s",
  async (javaScriptEnabled) => {
    const browser = await chromium.launch();
    const context = await browser.newContext({ javaScriptEnabled });
    const start = Fastify();
    let policy: ReturnType<typeof accountCookiePolicy>;
    const surface = () => withBrowserCookies(Fastify(), (r) => policy(r));
    const portal = surface(),
      account = surface();
    const seen: {
      path: string;
      site: string | undefined;
      dest: string | undefined;
      cookie: string | undefined;
      origin: string | undefined;
    }[] = [];
    const record = (r: FastifyRequest) => {
      seen.push({
        path: r.url.split("?")[0]!,
        site: r.headers["sec-fetch-site"],
        dest: r.headers["sec-fetch-dest"],
        cookie: r.headers.cookie,
        origin: r.headers.origin,
      });
    };
    const session = "opensteer.portal=person",
      flow = "opensteer.portal-flow=bound",
      login = "account=person";
    const link = (url: string) => `<a href="${url}">Visit</a>`;
    let portalOrigin = "",
      publicOrigin = "";
    let previous: string | undefined;
    const pageConfig = { config: { browser: "page" } } as const;
    const protocol = { config: { browser: "authorization" } } as const;
    const change = { config: { browser: "action" } } as const;
    for (const server of [account, portal]) {
      server.addHook("preHandler", async (request) => record(request));
      server.addContentTypeParser(
        "application/x-www-form-urlencoded",
        { parseAs: "string" },
        (_req, body, done) => done(null, body),
      );
    }
    for (const path of [
      "/cloud-computer",
      "/account",
      "/install",
      "/cloud-computer/checkout",
      "/account/delete",
    ]) {
      portal.get(path, pageConfig, async (request, reply) =>
        reply
          .type("text/html")
          .send(request.headers.cookie?.includes(session) ? "Own page" : "Sign in"),
      );
    }
    portal.get("/", { config: { browser: "handoff" } }, async (r, reply) =>
      reply
        .type("text/html")
        .send(r.headers.cookie?.includes(session) ? "Opening Home" : "Welcome"),
    );
    portal.get("/api", { config: { browser: "api" } }, async (r) =>
      r.headers.cookie ? "private" : "anonymous",
    );
    portal.get("/auth/sign-in", protocol, async (_r, reply) =>
      reply.redirect(publicOrigin + "/api/auth/oauth2/authorize"),
    );
    account.get("/api/auth/oauth2/authorize", protocol, async (r, reply) =>
      r.headers.cookie?.includes(login)
        ? reply.redirect(portalOrigin + "/auth/callback?state=match")
        : reply.code(401).send(),
    );
    portal.get("/auth/callback", { config: { browser: "portal-return" } }, async (r, reply) => {
      if (r.url !== "/auth/callback?state=match" || r.headers.cookie !== flow)
        return reply.code(400).send("Restart");
      previous = takePortalReplacement(r);
      return reply.redirect("/account", 303);
    });
    account.get("/desktop", protocol, async (r, reply) =>
      reply.type("text/html").send(r.headers.cookie?.includes(login) ? "Open the app" : "Sign in"),
    );
    account.get(
      "/api/auth/callback/google",
      { config: { browser: "provider-return" } },
      async (r) => r.headers.cookie ?? "missing",
    );
    account.post(
      "/api/auth/callback/apple",
      { config: { browser: "provider-return" } },
      async (r, reply) =>
        !r.headers.cookie
          ? reply.type("text/html").send(form("/api/auth/callback/apple"))
          : r.headers.cookie,
    );
    const form = (path: string) =>
      `<form action="${path}" method="post"><button>Submit</button></form><script>document.forms[0].submit()</script>`;
    // Use the installed link's production handler with the payment service stubbed.
    const billingPath = "/installed" + cloudComputerBillingPortalPath;
    const owner = ControlPlaneAccountIdSchema.parse("acct_" + crypto.randomUUID());
    const billing: string[] = [];
    void portal.register(
      async (scope) => {
        registerCloudComputerPortal(scope, {
          portalOrigin: new URL("http://127.0.0.1"),
          accountPath: "/account",
          signInPath: "/auth/sign-in",
          signOutPath: "/auth/sign-out",
          guard: () => {},
          fonts: undefined,
          readSession: async (r) =>
            r.headers.cookie?.includes(session)
              ? {
                  accountId: owner,
                  accountSessionCreatedAt: new Date(),
                  accountSessionId: "session",
                  displayName: "Test",
                  email: "test@example.test",
                  expiresAt: new Date(Date.now() + 60_000),
                }
              : undefined,
          cloudComputers: {
            async billingPortal(id: string) {
              billing.push(id);
              return { url: publicOrigin + "/payment" };
            },
          } as unknown as CloudComputerStore,
        });
      },
      { prefix: "/installed" },
    );
    account.get("/payment", pageConfig, async () => "Billing opened");
    portal.get("/logout-page", pageConfig, async (_r, reply) =>
      reply.type("text/html").send(form("/auth/sign-out")),
    );
    portal.post("/auth/sign-out", change, async (r) =>
      r.headers.cookie?.includes(session) ? "Signed out" : "Refused",
    );
    const listen = { host: "127.0.0.1", port: 0 };
    try {
      publicOrigin = await account.listen(listen);
      portalOrigin = await portal.listen(listen);
      policy = accountCookiePolicy({
        publicOrigin: new URL(publicOrigin),
        portalOrigin: new URL(portalOrigin),
        auth: {} as ControlPlaneAuth,
        accountCookieStage: "only-new",
      });
      start.get("/", async (r, reply) =>
        reply.type("text/html").send(link((r.query as { url: string }).url)),
      );
      start.get("/embed", async (_r, reply) =>
        reply
          .type("text/html")
          .send(
            `<iframe src="${portalOrigin}/account"></iframe><img src="${portalOrigin}/install">`,
          ),
      );
      start.get("/apple", async (_r, reply) =>
        reply.type("text/html").send(form(publicOrigin + "/api/auth/callback/apple")),
      );
      start.get("/logout", async (_r, reply) =>
        reply.type("text/html").send(form(portalOrigin + "/auth/sign-out")),
      );
      const sender = await start.listen(listen);
      const outside = sender.replace("127.0.0.1", "localhost");
      await context.addCookies(
        [session, flow, login, "better-auth.state=proof"].map((pair) => ({
          name: pair.split("=")[0]!,
          value: pair.split("=")[1]!,
          url: portalOrigin,
          httpOnly: true,
          sameSite: "Lax" as const,
        })),
      );
      const page = await context.newPage();
      page.setDefaultTimeout(4000);
      const visit = async (from: string, url: string) => {
        await page.goto(from + "/?" + new URLSearchParams({ url }));
        seen.length = 0;
        await page.getByRole("link").click();
        await page.waitForLoadState();
      };
      const body = () => page.locator("body").innerText();
      for (const path of [
        "/cloud-computer",
        "/account",
        "/install",
        "/cloud-computer/checkout",
        "/account/delete",
        "/",
      ]) {
        await visit(sender, portalOrigin + path);
        expect(await body()).toContain(path === "/" ? "Opening Home" : "Own page");
        expect(seen).toMatchObject([{ path, site: "same-site", dest: "document" }]);
      }
      for (const path of ["/cloud-computer", "/cloud-computer?checkout=return"]) {
        await visit(outside, portalOrigin + path);
        expect(await body()).toContain("Own page");
        expect(seen).toMatchObject([{ site: "cross-site", dest: "document" }]);
      }
      for (const url of [portalOrigin + "/install", publicOrigin + "/desktop"]) {
        seen.length = 0;
        await page.goto(url);
        expect(seen).toMatchObject([{ site: "none", dest: "document" }]);
        expect(await body()).toContain(url.endsWith("desktop") ? "Open the app" : "Own page");
      }
      await visit(sender, portalOrigin + "/auth/callback?state=stale");
      expect(await body()).toContain("Restart");
      expect(previous).toBeUndefined();
      await visit(sender, portalOrigin + "/auth/sign-in");
      expect(await body()).toContain("Own page");
      expect(previous).toBe("person");
      expect(seen).toMatchObject([
        { path: "/auth/sign-in", site: "same-site" },
        { path: "/api/auth/oauth2/authorize", site: "same-site" },
        { path: "/auth/callback", site: "same-site", cookie: flow },
        { path: "/account", site: "same-site" },
      ]);
      await visit(outside, publicOrigin + "/api/auth/callback/google");
      expect(await body()).toBe("better-auth.state=proof");
      const submit = async () => {
        if (!javaScriptEnabled) await page.getByRole("button").click();
      };
      for (const [entry, expected, origin] of [
        [outside + "/apple", "better-auth.state=proof", publicOrigin],
        [portalOrigin + "/logout-page", "Signed out", portalOrigin],
        [sender + "/logout", "Refused", sender],
      ] as const) {
        seen.length = 0;
        await page.goto(entry, { waitUntil: "commit" });
        await submit();
        if (entry.endsWith("/apple")) await submit();
        await page.getByText(expected).waitFor();
        expect(seen.at(-1)?.origin).toBe(origin);
      }
      for (const entry of ["typed", "same-site"]) {
        seen.length = 0;
        billing.length = 0;
        if (entry === "typed") await page.goto(portalOrigin + billingPath);
        else await visit(sender, portalOrigin + billingPath + "?ignored=1");
        expect(await body()).toBe("Billing opened");
        expect(billing).toEqual([owner]);
        expect(seen).toMatchObject([
          { path: billingPath, site: entry === "typed" ? "none" : "same-site" },
          { path: "/payment" },
        ]);
      }
      await visit(sender, portalOrigin + "/api");
      expect(await body()).toBe("anonymous");
      seen.length = 0;
      await page.goto(sender + "/embed");
      if (javaScriptEnabled)
        await page.evaluate(async (url) => {
          await fetch(url, { credentials: "include", mode: "no-cors" });
        }, portalOrigin + "/api");
      expect(seen.map((r) => r.dest).sort()).toEqual(
        (javaScriptEnabled ? ["iframe", "image", "empty"] : ["iframe", "image"]).sort(),
      );
      expect(seen.every((r) => !r.cookie)).toBe(true);
    } finally {
      await browser.close();
      await Promise.all([account.close(), portal.close(), start.close()]);
    }
  },
  30000,
);
