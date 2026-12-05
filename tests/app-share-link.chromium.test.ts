import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { chromium, type Browser } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  HostedAppIdSchema,
  HostedAppKeySchema,
  hostedAppShareLink,
} from "../packages/control-plane-protocol/src/index.js";
import { MemoryHostedAppsEventBus } from "../apps/hosted-apps/src/database/connection.js";
import { HostedAppsEdgeGateway } from "../apps/hosted-apps/src/edge/gateway.js";
import { MemoryObjectStorage } from "../apps/hosted-apps/src/storage/object-storage.js";

/**
 * A share link at the real gateway, in a real Chromium: a fresh browser with no Opensteer session
 * opens the link top-level and sees the app's page; once its entry is revoked, it does not.
 */
describe("a share link opens a page app to a browser with no Opensteer session", () => {
  const suffix = "apps.test";
  const hostedAppId = HostedAppIdSchema.parse("had_11111111-1111-4111-8111-111111111111");
  const appKey = HostedAppKeySchema.parse("tripbudgetabc123");
  const appHost = `${appKey}.${suffix}`;
  const staticPrefix = "static/trip-budget/";
  const eventBus = new MemoryHostedAppsEventBus();
  const storage = new MemoryObjectStorage();
  const fastToken = "f".repeat(43);
  const cookieMac = "e".repeat(43);
  let directory: string;
  let server: FastifyInstance;
  let gateway: HostedAppsEdgeGateway;
  let browser: Browser;
  const entries = new Set<string>();

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), "opensteer-share-link-"));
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
        `/CN=${appHost}`,
        "-addext",
        `subjectAltName=DNS:*.${suffix}`,
        "-keyout",
        join(directory, "key.pem"),
        "-out",
        join(directory, "cert.pem"),
      ],
      { stdio: "pipe" },
    );
    server = Fastify({
      https: {
        key: await readFile(join(directory, "key.pem")),
        cert: await readFile(join(directory, "cert.pem")),
      },
    });
    await storage.put(`${staticPrefix}index.html`, Buffer.from("<h1>Trip budget</h1>"), {
      contentType: "text/html; charset=utf-8",
    });
    gateway = new HostedAppsEdgeGateway({
      store: {
        async resolveEdgeAdmission(key, accessId, mac, purpose) {
          if (
            key !== appKey ||
            !entries.has(accessId) ||
            mac !== (purpose === "link" ? fastToken : cookieMac)
          )
            return null;
          return {
            kind: "admitted-static",
            hostedAppId,
            appKey,
            accessId,
            staticPrefix,
            cookieValue: `${accessId}.${cookieMac}`,
            expiresAt: null,
          };
        },
        async recordVisitsBatch() {},
      },
      storage,
      eventBus,
      hostedAppsDomain: suffix,
    });
    server.addHook("onRequest", async (request, reply) => {
      reply.hijack();
      await gateway.handleHttp(request.raw, reply.raw);
    });
    await server.listen({ port: 0, host: "127.0.0.1" });
    const port = (server.server.address() as AddressInfo).port;
    browser = await chromium.launch({
      channel: "chromium",
      headless: true,
      // The app's own name, at HTTPS's default port, as a visitor's browser reaches it.
      args: [
        "--ignore-certificate-errors",
        `--host-resolver-rules=MAP *.${suffix}:443 127.0.0.1:${port}`,
      ],
    });
  }, 60_000);

  afterAll(async () => {
    await browser?.close();
    gateway?.close();
    await server?.close();
    await rm(directory, { recursive: true, force: true });
  });

  it("opens the app's page from the link, drops the link from the address, and stops at revoke", async () => {
    const accessId = randomUUID();
    entries.add(accessId);
    const link = hostedAppShareLink(`https://${appHost}`, accessId, fastToken);
    // A fresh browser: no Opensteer session, no cookie of the app's.
    const context = await browser.newContext({ ignoreHTTPSErrors: true });
    const page = await context.newPage();
    const opened = await page.goto(link);
    expect(opened?.status()).toBe(200);
    expect(page.url()).toBe(`https://${appHost}/`);
    expect(await page.textContent("h1")).toBe("Trip budget");
    // The cookie is for the app's address alone, and its name is the gateway's.
    expect((await context.cookies(`https://${appHost}`)).map(({ name }) => name)).toEqual([
      "__Host-opensteer-app-share",
    ]);
    // A reload, with the cookie alone, opens it again.
    expect((await page.reload())?.status()).toBe(200);

    // Revoked: the next request is refused, as for anyone the Home never saw, and so is the link.
    entries.delete(accessId);
    await eventBus.publish({ type: "access.revoked", hostedAppId, appKey, accessId });
    const refused = await page.reload();
    expect(refused?.status()).toBe(403);
    expect(await page.textContent("body")).toContain("This link isn't active.");
    expect((await page.goto(link))?.status()).toBe(403);
    // A fresh browser with the link fares no better.
    const stranger = await browser.newContext({ ignoreHTTPSErrors: true });
    expect((await (await stranger.newPage()).goto(link))?.status()).toBe(403);
    await stranger.close();
    await context.close();
  }, 60_000);
});
