import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ControlPlaneAccountIdSchema } from "@opensteer/control-plane-protocol";
import { freePort } from "@opensteer/shared/test-support/loopbackPort";
import Fastify, { type FastifyInstance } from "fastify";
import { chromium, type Browser } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { secureBrowserResponse } from "./browser-http.js";
import { directoryDeployment, personalDeployment } from "./deployments.test-support.js";
import { firstTaskKey, openingBody, sendBrowserPage } from "./pages.js";
import { createPortalRouter } from "./portal.js";

/**
 * The website opens a computer's Opensteer by posting a one-use grant to that computer's own
 * address, which takes it only from the website's origin. This runs a real Chromium against the
 * real portal routes and response hooks on one origin, and records on the other the Origin the
 * computer actually receives.
 */
describe("the website's handoff names the website to the computer", () => {
  const portal = "app.opensteer.test";
  const connect = "connect-0b9a7c1e-6d43-4f0a-9c51-3a2e8f1d7b64.opensteer.test";
  const accountId = ControlPlaneAccountIdSchema.parse(`acct_${crypto.randomUUID()}`);
  let directory: string;
  let server: FastifyInstance;
  let browser: Browser;
  let port = 0;
  let minted = 0;
  const received: { readonly grant: string; readonly origin: string | undefined }[] = [];

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), "opensteer-handoff-origin-"));
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-days",
        "1",
        "-subj",
        `/CN=${portal}`,
        "-addext",
        `subjectAltName=DNS:${portal},DNS:${connect}`,
        "-keyout",
        join(directory, "key.pem"),
        "-out",
        join(directory, "cert.pem"),
      ],
      { stdio: "pipe" },
    );
    // The portal checks its own host, port included, so the port is chosen before it is built.
    port = await freePort();
    const portalOrigin = new URL(`https://${portal}:${String(port)}`);
    const deployment = directoryDeployment(
      personalDeployment("ready", `https://${connect}:${String(port)}`),
    );
    const router = createPortalRouter({
      accountDeletion: {} as never,
      auth: {} as never,
      portalOrigin,
      personalRemoteAccount: {
        issueSessionGrant: async () => ({
          expiresAt: new Date(Date.now() + 120_000).toISOString(),
          grant: grantNumber(++minted),
        }),
      } as never,
      portalSessions: {
        read: async () => ({
          accountId,
          accountSessionCreatedAt: new Date(),
          accountSessionId: "session-1",
          displayName: "Sam",
          email: "sam@example.test",
          expiresAt: new Date(Date.now() + 3_600_000),
          signInProvider: "google",
        }),
      } as never,
      publicOrigin: new URL("https://accounts.opensteer.test"),
      store: {
        deploymentForAccount: async () => deployment,
        listDeployments: async () => [deployment],
      } as never,
    });
    server = Fastify({
      https: {
        key: await readFile(join(directory, "key.pem")),
        cert: await readFile(join(directory, "cert.pem")),
      },
    });
    server.addContentTypeParser(
      "application/x-www-form-urlencoded",
      { parseAs: "string" },
      (_request, body, done) => done(null, body),
    );
    // As the control plane serves both of its sites.
    server.addHook("onSend", async (_request, reply, payload) => {
      secureBrowserResponse(reply);
      return payload;
    });
    router.register(server);
    server.get("/", async (request, reply) => router.home(request, reply));
    // The same page under this site's default policy, the one this replaced.
    server.get("/opening-same-origin", async (_request, reply) =>
      sendBrowserPage(reply, {
        body: openingBody({
          action: `https://${connect}:${String(port)}/v1/auth/session-exchange`,
          again: "/",
          grant: grantNumber(0),
          name: "Sam’s Mac mini",
          nonce: "n0",
        }),
        fonts: undefined,
        policy: `script-src 'nonce-n0'; style-src 'unsafe-inline'; form-action https://${connect}:${String(port)}`,
        title: "Opening Opensteer",
      }),
    );
    server.get("/elsewhere", async (_request, reply) =>
      reply.type("text/html").send("<title>Elsewhere</title>Elsewhere"),
    );
    // The computer's own address: it records what arrived and shows its workspace.
    server.post("/v1/auth/session-exchange", async (request, reply) => {
      if (hostOf(request.headers.host) !== connect) return reply.code(404).send();
      received.push({
        grant: new URLSearchParams(String(request.body)).get("grant") ?? "",
        origin: request.headers.origin,
      });
      return reply.type("text/html").send("<title>Opensteer</title>Workspace");
    });
    await server.listen({ host: "127.0.0.1", port });
    browser = await chromium.launch({
      channel: "chromium",
      headless: true,
      args: ["--ignore-certificate-errors", "--host-resolver-rules=MAP *.test 127.0.0.1"],
    });
  }, 60_000);

  afterAll(async () => {
    await browser?.close();
    await server?.close();
    await rm(directory, { recursive: true, force: true });
  });

  const signedIn = async () => {
    const context = await browser.newContext({ ignoreHTTPSErrors: true });
    await context.addCookies([
      {
        name: "__Host-opensteer.portal",
        value: "signed-in",
        url: `https://${portal}:${String(port)}`,
        secure: true,
      },
    ]);
    return context;
  };

  it("sends the website's origin, and Back never posts the spent grant again", async () => {
    received.length = 0;
    const context = await signedIn();
    try {
      const page = await context.newPage();
      await page.goto(`https://${portal}:${String(port)}/elsewhere`);
      await page.goto(`https://${portal}:${String(port)}/`);
      await page.waitForURL(`https://${connect}:${String(port)}/v1/auth/session-exchange`);
      expect(received).toEqual([
        // Another site learns the website's origin only: never which page the person was on.
        { grant: grantNumber(minted), origin: `https://${portal}:${String(port)}` },
      ]);
      await page.goBack({ waitUntil: "load" });
      await page.waitForTimeout(500);
      expect(received).toHaveLength(1);
    } finally {
      await context.close();
    }
  }, 60_000);

  it("carries a first task to the computer's address where only the browser reads it", async () => {
    received.length = 0;
    const context = await signedIn();
    try {
      const page = await context.newPage();
      await page.goto(`https://${portal}:${String(port)}/elsewhere`);
      await page.evaluate(
        ([key, text]) => sessionStorage.setItem(key!, text!),
        [firstTaskKey(accountId), "News & weather"],
      );
      await page.goto(`https://${portal}:${String(port)}/`);
      await page.waitForURL(
        `https://${connect}:${String(port)}/v1/auth/session-exchange#job=News%20%26%20weather`,
      );
      expect(received).toHaveLength(1);
    } finally {
      await context.close();
    }
  }, 60_000);

  it("from the history, shows a button that asks the website for a new grant", async () => {
    received.length = 0;
    const context = await signedIn();
    try {
      const page = await context.newPage();
      // Chromium replaces the page with the computer's in the history, so Back never returns to
      // it there; other browsers can, and this is how the page arrives then.
      await page.addInitScript(`
        if (location.pathname === "/") {
          const entries = performance.getEntriesByType.bind(performance);
          performance.getEntriesByType = (type) =>
            type === "navigation" ? [{ type: "back_forward" }] : entries(type);
        }
      `);
      await page.goto(`https://${portal}:${String(port)}/`);
      const spent = grantNumber(minted);
      const again = page.getByRole("button", { name: "Open Opensteer" });
      await again.waitFor({ state: "visible", timeout: 15_000 });
      await page.waitForTimeout(500);
      expect(received).toEqual([]);
      await again.click();
      await page.waitForURL(`https://${connect}:${String(port)}/v1/auth/session-exchange`);
      expect(received).toEqual([
        { grant: grantNumber(minted), origin: `https://${portal}:${String(port)}` },
      ]);
      expect(received[0]?.grant).not.toBe(spent);
    } finally {
      await context.close();
    }
  }, 60_000);

  it("would arrive as null under the site's default policy, which the computer refuses", async () => {
    received.length = 0;
    const context = await browser.newContext({ ignoreHTTPSErrors: true });
    try {
      const page = await context.newPage();
      await page.goto(`https://${portal}:${String(port)}/opening-same-origin`);
      await vi.waitFor(() => expect(received).toHaveLength(1), { timeout: 15_000 });
      expect(received[0]).toEqual({ grant: grantNumber(0), origin: "null" });
    } finally {
      await context.close();
    }
  }, 60_000);
});

/** A grant shaped as the website signs them, numbered by when it was made. */
function grantNumber(count: number): string {
  return `${"a".repeat(32)}.${"b".repeat(32)}.${String(count).padStart(32, "c")}`;
}

function hostOf(header: string | undefined): string {
  return (header ?? "").split(":")[0] ?? "";
}
