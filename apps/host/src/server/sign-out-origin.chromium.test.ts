import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { chromium, type Browser } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { applyStaticSecurityHeaders } from "./static-distribution.js";

/**
 * The web app signs a browser out of the Opensteer website with a top-level form post from its
 * own Connect address, and the website refuses a post whose Origin isn't that address. This runs
 * a real Chromium against two HTTPS origins: the page carries the Host's own document headers,
 * and the website side records the Origin it actually receives.
 */
describe("the web app's sign-out post names its Connect address to the website", () => {
  const connect = "connect-0b9a7c1e-6d43-4f0a-9c51-3a2e8f1d7b64.opensteer.test";
  const portal = "app.opensteer.test";
  let directory: string;
  let server: FastifyInstance;
  let browser: Browser;
  let port = 0;
  const received: { readonly origin: string | undefined; readonly referer: string | undefined }[] =
    [];

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), "opensteer-sign-out-origin-"));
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
    const hostOf = (header: string | undefined) => (header ?? "").split(":")[0];
    // The page and its script, as the Host serves the web app: its own security headers, and a
    // script that posts the sign-out form exactly as `leaveThroughAccountPortal` builds it.
    server.get("/account", async (request, reply) => {
      if (hostOf(request.headers.host) !== connect) return reply.code(404).send();
      applyStaticSecurityHeaders(reply);
      return reply
        .type("text/html; charset=utf-8")
        .send('<!doctype html><title>Opensteer</title><script src="/leave.js" defer></script>');
    });
    // The same page under `no-referrer`, the policy this replaced: the post leaves as `null`.
    server.get("/account-unreferred", async (request, reply) => {
      if (hostOf(request.headers.host) !== connect) return reply.code(404).send();
      applyStaticSecurityHeaders(reply);
      return reply
        .header("referrer-policy", "no-referrer")
        .type("text/html; charset=utf-8")
        .send('<!doctype html><title>Opensteer</title><script src="/leave.js" defer></script>');
    });
    server.get("/leave.js", async (request, reply) => {
      if (hostOf(request.headers.host) !== connect) return reply.code(404).send();
      applyStaticSecurityHeaders(reply);
      return reply.type("text/javascript").send(`
        const form = document.createElement("form");
        form.method = "post";
        form.action = "https://${portal}:${String(port)}/auth/sign-out";
        form.hidden = true;
        document.body.append(form);
        form.submit();
      `);
    });
    server.post("/auth/sign-out", async (request, reply) => {
      if (hostOf(request.headers.host) !== portal) return reply.code(404).send();
      received.push({ origin: request.headers.origin, referer: request.headers.referer });
      return reply.type("text/html").send("<title>Signed out</title>");
    });
    await server.listen({ host: "127.0.0.1", port: 0 });
    port = (server.server.address() as AddressInfo).port;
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

  it("sends its own origin, and nothing of its path", async () => {
    const context = await browser.newContext({ ignoreHTTPSErrors: true });
    try {
      const page = await context.newPage();
      await page.goto(`https://${connect}:${String(port)}/account`);
      await vi.waitFor(() => expect(received).toHaveLength(1), { timeout: 15_000 });
      await page.waitForURL(`https://${portal}:${String(port)}/auth/sign-out`);
      expect(received[0]).toEqual({
        origin: `https://${connect}:${String(port)}`,
        // Another site learns the origin only: never which screen the person was on.
        referer: `https://${connect}:${String(port)}/`,
      });
    } finally {
      await context.close();
    }
  });

  it("would arrive as null under no-referrer, which the website refuses", async () => {
    received.length = 0;
    const context = await browser.newContext({ ignoreHTTPSErrors: true });
    try {
      const page = await context.newPage();
      await page.goto(`https://${connect}:${String(port)}/account-unreferred`);
      await vi.waitFor(() => expect(received).toHaveLength(1), { timeout: 15_000 });
      expect(received[0]?.origin).toBe("null");
    } finally {
      await context.close();
    }
  });
});
