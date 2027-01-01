import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ControlPlaneAccountIdSchema } from "@opensteer/control-plane-protocol";
import { freePort } from "@opensteer/shared/test-support/loopbackPort";
import Fastify, { type FastifyInstance } from "fastify";
import { chromium, type Browser } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { secureBrowserResponse } from "../portal/browser-http.js";
import { createPortalRouter } from "../portal/portal.js";

/**
 * Renders the owner's /stop pages at phone width (390×844) in real Chromium:
 * checks layout overflow, touch target sizes, and the full list -> confirm -> stop flow.
 */
describe("browser portal at phone width", () => {
  const portal = "app.opensteer.test";
  const ownerId = ControlPlaneAccountIdSchema.parse("acct_11111111-1111-4111-8111-111111111111");
  const targetA = ControlPlaneAccountIdSchema.parse("acct_22222222-2222-4222-8222-222222222222");
  const targetB = ControlPlaneAccountIdSchema.parse("acct_33333333-3333-4333-8333-333333333333");
  let directory: string;
  let server: FastifyInstance;
  let browser: Browser;
  let origin: string;
  let stoppedA = false;
  let admitted = false;
  let waiting = false;

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), "opensteer-browser-stop-phone-"));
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
        `subjectAltName=DNS:${portal}`,
        "-keyout",
        join(directory, "key.pem"),
        "-out",
        join(directory, "cert.pem"),
      ],
      { stdio: "pipe" },
    );
    const port = await freePort();
    const portalOrigin = new URL(`https://${portal}:${String(port)}`);
    origin = portalOrigin.origin;
    const people = () => [
      {
        accountId: targetA,
        address: "alex.rivera.longname@example.test",
        since: new Date("2026-12-28T10:00:00Z"),
        stopped: stoppedA,
        stillRunning: stoppedA,
      },
      {
        accountId: targetB,
        address: "jordan@example.test",
        since: new Date("2026-12-27T18:30:00Z"),
        stopped: true,
        stillRunning: false,
      },
    ];
    const router = createPortalRouter({
      accountDeletion: {} as never,
      auth: {
        $context: Promise.resolve({ secret: "phone-test-secret-with-at-least-32-bytes" }),
      } as never,
      browserAppName: "Example Browser",
      googleSignIn: true,
      cloudComputers: {
        browserStopBy: [{ accountId: ownerId, provider: "google", providerAccountId: "sub-owner" }],
        now: () => new Date(),
        browserOnly: {
          signupOffer: async () => ({ open: true, terms: "v1" }),
          signup: async () => {
            waiting = true;
            return true;
          },
          line: async () => {
            waiting = false;
          },
          access: async () => ({
            label: "member@example.test",
            waiting: waiting && !admitted,
            number: 1,
            access: admitted ? "ready" : "invitation",
            canDelete: admitted,
            signup: { open: true, terms: "v1" },
          }),
          stopList: async () => people(),
          stopTarget: async (id: string) => people().find((p) => p.accountId === id) ?? null,
          stopByAccountId: async (id: string, typed: string) => {
            const person = people().find((p) => p.accountId === id);
            if (!person) return { status: "never_in" };
            if (typed.trim().toLowerCase() !== person.address.toLowerCase())
              return { status: "address_mismatch" };
            stoppedA = true;
            return { status: "stopped", accountId: id, stillRunning: true, deleting: false };
          },
        },
      } as never,
      portalOrigin,
      portalSessions: {
        read: async () => ({
          accountId: targetB,
          signInProvider: "google",
          expiresAt: new Date(Date.now() + 60_000),
        }),
        readBrowserStopActor: async () => ({
          accountId: ownerId,
          accountSessionCreatedAt: new Date(),
          accountSessionId: "acs_phone_1",
          email: "owner@example.test",
          portalSessionId: "pss_phone_1",
          provider: "google",
        }),
      } as never,
      publicOrigin: new URL("https://accounts.opensteer.test"),
      store: {} as never,
    });
    server = Fastify({
      https: {
        key: await readFile(join(directory, "key.pem")),
        cert: await readFile(join(directory, "cert.pem")),
      },
    });
    server.addContentTypeParser(
      "application/x-www-form-urlencoded",
      { parseAs: "buffer" },
      (_request, body, done) => done(null, body),
    );
    server.addHook("onSend", async (_request, reply, payload) => {
      secureBrowserResponse(reply);
      return payload;
    });
    router.register(server);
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
    await rm(directory, { force: true, recursive: true });
  });

  it("collects all three choices, shows the place, and follows admission", async () => {
    const context = await browser.newContext({
      ignoreHTTPSErrors: true,
      viewport: { width: 390, height: 844 },
      hasTouch: true,
    });
    try {
      await context.addCookies([
        {
          name: "__Host-opensteer.portal",
          value: "ops_member",
          url: origin,
          httpOnly: true,
          secure: true,
        },
      ]);
      const page = await context.newPage();
      await page.goto(origin + "/browser");
      const apply = async () => {
        const choices = page.getByRole("checkbox");
        expect(await choices.count()).toBe(3);
        expect(
          await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
        ).toBe(true);
        const submit = page.getByRole("button", { name: "Join Example Browser" });
        await submit.click();
        expect(waiting).toBe(false);
        for (const box of await choices.all()) await box.check();
        await submit.click();
        await page.getByText("You're number 1").waitFor();
      };
      await apply();
      await page.getByRole("button", { name: "Leave" }).click();
      await apply();
      admitted = true;
      await page.reload();
      await page.getByText("You're in", { exact: true }).waitFor();
    } finally {
      await context.close();
    }
  }, 30_000);

  it("fits a 390px phone screen cleanly through list, confirmation, and result", async () => {
    const context = await browser.newContext({
      ignoreHTTPSErrors: true,
      viewport: { width: 390, height: 844 },
      hasTouch: true,
    });
    await context.addCookies([
      {
        name: "__Host-opensteer.portal",
        value: "ops_phone_cookie",
        url: origin,
        httpOnly: true,
        secure: true,
      },
    ]);
    const page = await context.newPage();
    const outDir = process.env.OUT;

    const assertFitsPhone = async (label: string) => {
      const metrics = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
      }));
      expect(metrics.scrollWidth, `${label} horizontal overflow`).toBeLessThanOrEqual(
        metrics.innerWidth,
      );
    };

    const listRes = await page.goto(`${origin}/stop`);
    expect(listRes?.status()).toBe(200);
    await assertFitsPhone("list");
    if (outDir)
      await page.screenshot({ path: join(outDir, "stop-list-phone.png"), fullPage: true });

    await page.getByRole("link", { name: /alex\.rivera\.longname@example\.test/u }).click();
    await page.waitForURL(`${origin}/stop/${targetA}`);
    await assertFitsPhone("confirm");
    const stopButtonBox = await page.getByRole("button", { name: "Stop" }).boundingBox();
    expect(stopButtonBox?.height ?? 0).toBeGreaterThanOrEqual(44);
    if (outDir)
      await page.screenshot({ path: join(outDir, "stop-confirm-phone.png"), fullPage: true });

    await page.locator('input[name="address"]').fill("alex.rivera.longname@example.test");
    await page.getByRole("button", { name: "Stop" }).click();
    await page.waitForURL(`${origin}/stop`);
    await assertFitsPhone("result");
    const resultText = (await page.locator("body").textContent()) ?? "";
    expect(resultText).toContain("Their windows may still be open.");
    expect(resultText).toContain("still running, we keep asking");
    if (outDir)
      await page.screenshot({ path: join(outDir, "stop-result-phone.png"), fullPage: true });
    await context.close();
  }, 30_000);
});
