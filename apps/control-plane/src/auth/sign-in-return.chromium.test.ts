import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { opensteerDesktopClient, opensteerMobileClient } from "@opensteer/core";
import { chromium, type Browser } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createControlPlaneServer } from "../server/server.js";

/**
 * Where a real browser is left when a provider sends it back and the Account answers with the
 * address of whoever asked. The Account's own server answers the provider here; only the sign-in
 * it checks with Better Auth is stood in for.
 */
describe("a browser coming back from a provider", () => {
  const account = "accounts.opensteer.test";
  const website = "app.opensteer.test";
  const answer = "?code=one%2Buse&state=request-state";
  let directory: string;
  let listener: Server;
  let server: Awaited<ReturnType<typeof createControlPlaneServer>>;
  let browser: Browser;
  let accountOrigin: URL;
  let websiteAddress: string;
  /** The address of whoever asked, which signing in answers with. */
  let asked = "";

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), "opensteer-sign-in-return-"));
    const key = join(directory, "key.pem");
    const cert = join(directory, "cert.pem");
    const names = `subjectAltName=DNS:${account},DNS:${website}`;
    const request = `req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=${account} -addext ${names}`;
    execFileSync("openssl", [...request.split(" "), "-keyout", key, "-out", cert], {
      stdio: "pipe",
    });
    listener = createServer(
      { cert: await readFile(cert), key: await readFile(key) },
      (request, response) => {
        if (!request.headers.host?.startsWith(website)) return server.routing(request, response);
        response.setHeader("content-type", "text/html").end("<h1>The website</h1>");
      },
    );
    await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
    const { port } = listener.address() as AddressInfo;
    accountOrigin = new URL(`https://${account}:${String(port)}`);
    websiteAddress = `https://${website}:${String(port)}/auth/callback${answer}`;
    server = await createControlPlaneServer({
      appleSignIn: { clientId: "apple", keyId: "key", privateKeyPem: "unused", teamId: "team" },
      auth: {
        handler: async () => new Response(null, { headers: { location: asked }, status: 302 }),
      } as never,
      authenticator: {} as never,
      connectLifecycle: {} as never,
      portalOrigin: new URL(websiteAddress),
      publicOrigin: accountOrigin,
      store: {} as never,
    });
    await server.ready();
    // The headless shell never hands an address to this computer's own apps.
    browser = await chromium.launch({
      args: ["--ignore-certificate-errors", "--host-resolver-rules=MAP *.test 127.0.0.1"],
    });
  }, 60_000);

  afterAll(async () => {
    await browser?.close();
    await server?.close();
    await new Promise((resolve) => (listener ? listener.close(resolve) : resolve(undefined)));
    await rm(directory, { force: true, recursive: true });
  });

  /** The browser on a provider's page, where the person then picks who they are. */
  async function atProvider(provider: "apple" | "google") {
    const context = await browser.newContext({ ignoreHTTPSErrors: true });
    const page = await context.newPage();
    // Playwright doesn't report a redirect to an address the browser can't load itself.
    const requested: { readonly redirected: boolean; readonly url: string }[] = [];
    const devtools = await context.newCDPSession(page);
    await devtools.send("Network.enable");
    devtools.on("Network.requestWillBeSent", ({ redirectResponse, request }) =>
      requested.push({ redirected: redirectResponse !== undefined, url: request.url }),
    );
    const callback = new URL(`/api/auth/callback/${provider}`, accountOrigin).toString();
    const address =
      provider === "apple" ? "https://appleid.apple.com/" : "https://accounts.google.com/";
    const body =
      provider === "apple"
        ? `<form method="post" action="${callback}"><input name="code" value="c"><input name="state" value="s"><button>Sam</button></form>`
        : `<a href="${callback}?code=c&amp;state=s">Sam</a>`;
    await context.route(address, (route) =>
      route.fulfill({ body: `<h1>Choose an account</h1>${body}`, contentType: "text/html" }),
    );
    await page.goto(address);
    return {
      heading: () => page.locator("h1").textContent(),
      page,
      /** Waits until the browser went to the app's address so many times: redirected, or not. */
      openedApp: (...redirected: boolean[]) =>
        vi.waitFor(
          () =>
            expect(
              requested.filter(({ url }) => url === asked).map((request) => request.redirected),
            ).toEqual(redirected),
          { timeout: 10_000 },
        ),
      pick: () => page.getByText("Sam", { exact: true }).click({ noWaitAfter: true }),
    };
  }

  describe.each(["google", "apple"] as const)("%s", (provider) => {
    it("stays on Opensteer's own page while the desktop app opens", async () => {
      asked = `${opensteerDesktopClient.accountCallback}${answer}`;
      const { heading, openedApp, page, pick } = await atProvider(provider);
      await pick();
      await openedApp(false);
      expect(new URL(page.url()).origin).toBe(accountOrigin.origin);
      expect(await heading()).toBe("You’re signed in");
      // The button asks for the same address, for a browser that didn't open it by itself.
      await page.getByRole("link", { name: "Open desktop app" }).click();
      await openedApp(false, false);
      expect(await heading()).toBe("You’re signed in");
      await page.context().close();
    });

    it("gives a phone's sign-in sheet the app's address itself", async () => {
      asked = `${opensteerMobileClient.accountCallback}${answer}`;
      const { openedApp, page, pick } = await atProvider(provider);
      await pick();
      await openedApp(true);
      await page.context().close();
    });

    it("goes on to the website", async () => {
      asked = websiteAddress;
      const { heading, page, pick } = await atProvider(provider);
      await pick();
      await page.waitForURL(asked);
      expect(await heading()).toBe("The website");
      await page.context().close();
    });
  });
});
