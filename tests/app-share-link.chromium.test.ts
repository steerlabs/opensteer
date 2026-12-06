import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import Fastify, { type FastifyInstance } from "fastify";
import { chromium, type Browser } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createId } from "../packages/core/src/index.js";
import { appOriginKey } from "@opensteer/shared/appFrame";
import { AppGateway } from "../apps/host/src/apps/app-gateway.js";
import { appOriginHeaders } from "../apps/host/src/apps/app-proxy.js";
import { appShareLinks } from "../apps/host/src/apps/app-share.js";

/**
 * A share link at the real gateway, in a real Chromium: a fresh browser with no Opensteer session
 * opens the link top-level and sees the app's page; once its entry is revoked, it does not.
 */
describe("a share link opens a page app to a browser with no Opensteer session", () => {
  const suffix = "apps.test";
  const appId = "app_11111111-1111-4111-8111-111111111111";
  const appHost = `${appOriginKey(appId)}.${suffix}`;
  const owner = createId("user");
  const signingKey = Buffer.alloc(32, 9);
  const links = appShareLinks(signingKey, suffix);
  let directory: string;
  let server: FastifyInstance;
  let browser: Browser;
  /** The one decision, as the Home's table would answer it for this one app. */
  const entries = new Map<string, { revoked: boolean }>();
  const revocations = new Set<(id: string, accessIds?: readonly string[]) => void>();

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
    new AppGateway({
      apps: {
        get: async () => {
          throw new Error("No owner here");
        },
        connect: async () => {
          throw new Error("Page apps have no sockets");
        },
        onRevoked: (listener) => {
          revocations.add(listener);
          return () => revocations.delete(listener);
        },
        response: async () => {
          throw new Error("No owner here");
        },
      },
      visitors: {
        admitVisitor: async (id, accessId) => {
          const entry = entries.get(accessId);
          if (id !== appId || !entry || entry.revoked) return null;
          return { ownerId: owner, version: { version: 3, sha256: "a".repeat(64), sizeBytes: 10 } };
        },
        // The page version the decision admitted, as its owner's.
        visitorResponse: async (input) => ({
          status: 200,
          headers: {
            ...appOriginHeaders(input.originMode),
            "content-type": "text/html; charset=utf-8",
            "cache-control": "private, no-store",
          },
          body: Readable.from([
            `<!doctype html><title>Trip budget</title><h1>Trip budget, version ${input.admission.version.version}, shared by ${input.admission.ownerId === owner ? "its owner" : "someone"}</h1>`,
          ]),
        }),
      },
      identity: { isSessionCurrent: async () => false },
      signingKey,
      canonicalOrigin: "https://home.test",
      deploymentId: createId("deployment"),
      realOrigins: true,
      appHostSuffix: suffix,
    }).installHttp(server);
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
    await server?.close();
    await rm(directory, { recursive: true, force: true });
  });

  it("opens the app's page from the link, drops the link from the address, and stops at revoke", async () => {
    const accessId = randomUUID();
    entries.set(accessId, { revoked: false });
    const link = links.link(appId, accessId);
    // A fresh browser: no Opensteer session, no cookie of the app's.
    const context = await browser.newContext({ ignoreHTTPSErrors: true });
    const page = await context.newPage();
    const opened = await page.goto(link);
    expect(opened?.status()).toBe(200);
    expect(page.url()).toBe(`https://${appHost}/`);
    expect(await page.textContent("h1")).toBe("Trip budget, version 3, shared by its owner");
    // The cookie is for the app's address alone, and its name is the gateway's.
    expect((await context.cookies(`https://${appHost}`)).map(({ name }) => name)).toEqual([
      "__Host-opensteer-app",
    ]);
    // A reload, with the cookie alone, opens it again.
    expect((await page.reload())?.status()).toBe(200);

    // Revoked: the next request is refused, as for anyone the Home never saw, and so is the link.
    entries.get(accessId)!.revoked = true;
    for (const listener of revocations) listener(appId, [accessId]);
    const refused = await page.reload();
    expect(refused?.status()).toBe(403);
    expect(await page.textContent("body")).toContain("Open this app from Opensteer.");
    expect((await page.goto(link))?.status()).toBe(403);
    // A fresh browser with the link fares no better.
    const stranger = await browser.newContext({ ignoreHTTPSErrors: true });
    expect((await (await stranger.newPage()).goto(link))?.status()).toBe(403);
    await stranger.close();
    await context.close();
  }, 60_000);
});
