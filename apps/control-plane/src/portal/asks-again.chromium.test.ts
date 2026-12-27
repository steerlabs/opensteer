import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { chromium, type Browser } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { secureBrowserResponse, serializeCookie } from "./browser-http.js";
import { browserPagePolicyWithScript, sendBrowserPage } from "./pages.js";

/** Opensteer's own pages stay with the person: a browser asks for one again when they come back. */
describe("coming back to a page of Opensteer's", () => {
  let directory: string;
  let server: FastifyInstance;
  let browser: Browser;
  let origin: string;
  const asked: string[] = [];
  /** Whether the sign-in came along, for each time `/who` was asked. */
  const signedIn: boolean[] = [];

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), "opensteer-asks-again-"));
    const key = join(directory, "key.pem");
    const cert = join(directory, "cert.pem");
    const request =
      "req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=app.opensteer.test -addext subjectAltName=DNS:app.opensteer.test,DNS:elsewhere.test";
    execFileSync("openssl", [...request.split(" "), "-keyout", key, "-out", cert], {
      stdio: "pipe",
    });
    server = Fastify({ https: { key: await readFile(key), cert: await readFile(cert) } });
    server.addHook("onRequest", async ({ method, url }) => void asked.push(`${method} ${url}`));
    // As the control plane serves both of its sites.
    server.addHook("onSend", async (request, reply, payload) => {
      if (!["/kept", "/answer-before"].includes(request.url)) secureBrowserResponse(reply);
      return payload;
    });
    const page = { body: "<h1>Opensteer</h1>", fonts: undefined, title: "Opensteer" };
    server.get("/plain", async (_request, reply) => sendBrowserPage(reply, page));
    server.get("/with-a-script", async (_request, reply) =>
      sendBrowserPage(reply, {
        ...page,
        body: `<h1>Opensteer</h1><script nonce="n0">document.title = "Its script ran"</script>`,
        policy: browserPagePolicyWithScript("n0", ["connect-src 'self'"]),
      }),
    );
    server.get("/refused", async (_request, reply) => sendBrowserPage(reply.code(404), page));
    server.get("/sign-in", async (_request, reply) =>
      sendBrowserPage(reply.header("set-cookie", serializeCookie("__Host-session", "sam")), {
        ...page,
        policy: browserPagePolicyWithScript("n0", ["connect-src 'self'"]),
      }),
    );
    server.get("/answer", async () => ({ ready: true }));
    server.get("/answer-before", async () => ({ ready: true }));
    server.get("/who", async (request) => {
      signedIn.push(request.headers.cookie?.includes("__Host-session=sam") ?? false);
      return { ready: true };
    });
    // What a browser does with a page that isn't Opensteer's, though it may not be stored either.
    server.get("/kept", async (_request, reply) =>
      reply.header("cache-control", "no-store").type("text/html").send("<h1>Kept</h1>"),
    );
    server.get("/elsewhere", async (_request, reply) =>
      reply.type("text/html").send("<title>Elsewhere</title>"),
    );
    await server.listen({ host: "127.0.0.1", port: 0 });
    origin = `https://app.opensteer.test:${String((server.server.address() as AddressInfo).port)}`;
    browser = await chromium.launch({
      channel: "chromium",
      headless: true,
      // Playwright switches off what this is about.
      ignoreDefaultArgs: ["--disable-back-forward-cache"],
      args: ["--ignore-certificate-errors", "--host-resolver-rules=MAP *.test 127.0.0.1"],
    });
  }, 60_000);

  afterAll(async () => {
    await browser?.close();
    await server?.close();
    await rm(directory, { force: true, recursive: true });
  });

  /** How often a page was asked for: opened, left for another site, and come back to. */
  async function comingBackTo(path: string) {
    const context = await browser.newContext({ ignoreHTTPSErrors: true });
    const page = await context.newPage();
    await page.goto(origin + path);
    const title = await page.title();
    await page.locator("h1").click();
    await page.goto(origin.replace("app.opensteer.test", "elsewhere.test") + "/elsewhere");
    const devtools = await context.newCDPSession(page);
    const { currentIndex, entries } = await devtools.send("Page.getNavigationHistory");
    await devtools.send("Page.navigateToHistoryEntry", { entryId: entries[currentIndex - 1]!.id });
    await vi.waitFor(async () =>
      expect((await devtools.send("Page.getNavigationHistory")).currentIndex).toBe(
        currentIndex - 1,
      ),
    );
    await context.close();
    return { times: asked.filter((entry) => entry === `GET ${path}`).length, title };
  }

  it("asks for each of them again, whatever scripts it has", async () => {
    const [plain, scripted, refused, kept] = await Promise.all(
      ["/plain", "/with-a-script", "/refused", "/kept"].map(comingBackTo),
    );
    expect(plain!.times).toBe(2);
    expect(scripted).toEqual({ times: 2, title: "Its script ran" });
    expect(refused!.times).toBe(2);
    // This browser does keep pages, so the others say something.
    expect(kept!.times).toBe(1);
  }, 30_000);

  it("is nobody's page when an answer that is no page is opened as one", async () => {
    const context = await browser.newContext({ ignoreHTTPSErrors: true });
    const page = await context.newPage();
    const asks = async (path: string) => {
      await page.goto(origin + path);
      signedIn.length = 0;
      const read = await page.evaluate(async () => {
        const answer = await fetch("/who", { credentials: "include" }).catch(() => undefined);
        return { answer: await answer?.text(), origin: window.origin };
      });
      return { ...read, signedIn: [...signedIn] };
    };
    // A program on this site's own page gets the answer as ever.
    const answer = '{"ready":true}';
    expect(await asks("/sign-in")).toEqual({ answer, origin, signedIn: [true] });
    // The same answer, opened as a page: without the policy it is this site, with it nobody's.
    expect(await asks("/answer-before")).toEqual({ answer, origin, signedIn: [true] });
    expect(await asks("/answer")).toEqual({ answer: undefined, origin: "null", signedIn: [] });
    await context.close();
  }, 30_000);
});
