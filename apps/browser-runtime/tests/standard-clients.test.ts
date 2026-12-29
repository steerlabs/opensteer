import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import puppeteer, { type CDPSession, type ElementHandle, type Page } from "puppeteer-core";
import { expect, it, vi } from "vitest";
import { cleanup } from "../src/browser/browser-test-lifecycle.js";
import type { StandardCdpTransport } from "../../host/src/browser/standard-cdp-transport.js";
import { startFollowSession } from "../src/browser/chromium.test-support.js";
import { endpoint, hosted, local, type Person } from "./standard-clients.test-support.js";

// The person's own sign-in to Opensteer, and one to a shop.
const jar = [
  { name: "own", value: "person", url: "https://accounts.example/", httpOnly: true },
  { name: "shop", value: "person", url: "https://shop.example/", httpOnly: true },
];
const names = (found: { cookies: { name: string }[] }) => found.cookies.map((c) => c.name).sort();
const kept = async (person: Person) =>
  names((await person("Storage.getCookies")) as { cookies: { name: string }[] });

async function site() {
  const server = createServer((request, response) => {
    if (request.url === "/a.csv") {
      response.setHeader("Content-Disposition", "attachment; filename=a.csv");
      response.end("a,b");
      return;
    }
    response.setHeader("Content-Type", "text/html");
    response.end(
      request.url === "/frame"
        ? "<button onclick=\"document.title='frame clicked'\">Frame</button>"
        : request.url === "/popup"
          ? "<title>Popup</title>"
          : `<input><button onclick="document.title=document.querySelector('input').value">Read</button>
      <a href="/popup" target="_blank" rel="opener">Open</a><a href="/a.csv" download>Download</a>
      <iframe src="http://localhost:${(server.address() as AddressInfo).port}/frame"></iframe>`,
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanup.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
}

it("reads a finished frame document with Playwright on the person's own session", async ({
  signal,
}) => {
  const browser = await chromium.connectOverCDP(
    await endpoint((await local(signal, { whole: true })).transport),
  );
  cleanup.push(() => browser.close());
  const page = browser.contexts()[0]!.pages()[0]!;
  const frame = page.waitForResponse("**/frame");
  await page.goto(await site());
  expect(await (await frame).text()).toContain("frame clicked");
});

for (const open of [local, hosted]) {
  it(`connects Playwright to the ${open.name} session by address`, async ({ signal }) => {
    const browser = await chromium.connectOverCDP(await endpoint((await open(signal)).transport));
    cleanup.push(() => browser.close());
    const context = browser.contexts()[0]!;
    expect(context.pages()).toHaveLength(1);
    expect(await context.pages()[0]!.evaluate("6*7")).toBe(42);
    const page = await context.newPage();
    await page.goto(await site());
    await page.fill("input", "read");
    await page.click("button");
    expect(await page.title()).toBe("read");
    expect((await page.screenshot()).length).toBeGreaterThan(500);
    expect(
      Buffer.from(await page.pdf())
        .subarray(0, 5)
        .toString(),
    ).toBe("%PDF-");
    const frame = page.frames().find((f) => f.url().endsWith("/frame"))!;
    await frame.click("button");
    expect(await frame.title()).toBe("frame clicked");
    const popup = page.waitForEvent("popup");
    await page.click("a");
    await (await popup).waitForURL("**/popup");
    expect(await (await popup).title()).toBe("Popup");
    await page.route("**/data", (route) => route.fulfill({ body: "intercepted" }));
    expect(await page.evaluate("fetch('/data').then(r=>r.text())")).toBe("intercepted");
  });
  it(`connects Puppeteer to the ${open.name} session by address`, async ({ signal }) => {
    const browser = await puppeteer.connect({
      browserWSEndpoint: await endpoint((await open(signal)).transport),
    });
    cleanup.push(() => browser.disconnect());
    const pages = await browser.pages();
    expect(pages).toHaveLength(1);
    expect(await pages[0]!.evaluate("6*7")).toBe(42);
    const page = await browser.newPage();
    await page.goto(await site());
    await page.type("input", "read");
    await page.click("button");
    expect(await page.title()).toBe("read");
    expect((await page.screenshot()).length).toBeGreaterThan(500);
    expect(
      Buffer.from(await page.pdf())
        .subarray(0, 5)
        .toString(),
    ).toBe("%PDF-");
    const frame = page.frames().find((f) => f.url().endsWith("/frame"))!;
    await frame.click("button");
    expect(await frame.title()).toBe("frame clicked");
    const popup = new Promise<Page>((resolve) =>
      page.once("popup", (p) => {
        if (p) resolve(p);
      }),
    );
    await page.click("a");
    await (await popup).waitForFunction("document.title==='Popup'");
    await page.setRequestInterception(true);
    const failed = Promise.withResolvers<never>();
    page.on("request", (request) => {
      const handled = request.url().endsWith("/data")
        ? request.respond({ body: "intercepted" })
        : request.continue();
      void handled.catch(failed.reject);
    });
    const response = page.evaluate("fetch('/data').then(r=>r.text())");
    expect(await Promise.race([response, failed.promise])).toBe("intercepted");
  });
  it(`uploads what an agent sends in the ${open.name} session`, async ({ signal }) => {
    const { transport } = await open(signal);
    const browser = await puppeteer.connect({ browserWSEndpoint: await endpoint(transport) });
    cleanup.push(() => browser.disconnect());
    const page = (await browser.pages())[0]!;
    await page.setContent("<input type=file>");
    const input = (await page.$("input"))! as ElementHandle<HTMLInputElement>;
    await expect(input.uploadFile(import.meta.filename)).rejects.toThrow(
      "This browser can't read files on your computer. Send the file's contents instead: Playwright's setInputFiles does that, or set input.files in the page from a DataTransfer.",
    );
    await page.evaluate(`(() => {
      const sent = new DataTransfer();
      sent.items.add(new File(["hello"], "a.txt"));
      document.querySelector("input").files = sent.files;
    })()`);
    expect(await page.evaluate("document.querySelector('input').files[0].text()")).toBe("hello");
  });
  it(`uploads through Playwright in the ${open.name} session`, async ({ signal }) => {
    const browser = await chromium.connectOverCDP(await endpoint((await open(signal)).transport));
    cleanup.push(() => browser.close());
    const page = browser.contexts()[0]!.pages()[0]!;
    await page.setContent("<input type=file>");
    // Playwright reads the file where it runs, and sends what is in it.
    await page.setInputFiles("input", import.meta.filename);
    expect(await page.evaluate("document.querySelector('input').files[0].text()")).toBe(
      await readFile(import.meta.filename, "utf8"),
    );
  });
  it(`gives both clients the browser's sign-ins in the ${open.name} session`, async ({
    signal,
  }) => {
    const { transport, person } = await open(signal);
    await person("Storage.setCookies", { cookies: jar });
    const browser = await chromium.connectOverCDP(await endpoint(transport));
    cleanup.push(() => browser.close());
    const context = browser.contexts()[0]!;
    const seen = async () => names({ cookies: await context.cookies() });
    expect(await seen()).toEqual(["shop"]);
    expect(names(await context.storageState())).toEqual(["shop"]);
    await context.addCookies([{ name: "added", value: "agent", url: "https://shop.example/" }]);
    expect(await seen()).toEqual(["added", "shop"]);
    await expect(
      context.addCookies([{ name: "own", value: "agent", url: "https://accounts.example/" }]),
    ).rejects.toThrow("That page is not available here.");
    await context.clearCookies();
    expect(await seen()).toEqual([]);
    expect(await kept(person)).toEqual(["own"]);
  });
  it(`gives neither client a cookie in the ${open.name} session of a Home that checks no consent`, async ({
    signal,
  }) => {
    const { transport, person } = await open(signal, { signInConsent: false });
    await person("Storage.setCookies", { cookies: jar });
    const told: string[] = [];
    const address = await endpoint(transport, told);
    const browser = await chromium.connectOverCDP(address);
    cleanup.push(() => browser.close());
    const context = browser.contexts()[0]!;
    await expect(context.storageState()).rejects.toThrow("is not available in this browser.");
    // Playwright works on with what its events hold: every header but the cookies.
    const url = await site();
    await person("Storage.setCookies", { cookies: [{ name: "here", value: "here-value", url }] });
    const response = await context.pages()[0]!.goto(url);
    const headers = await response!.request().allHeaders();
    expect(headers).toHaveProperty("user-agent");
    expect(headers).not.toHaveProperty("cookie");
    expect(told.join("")).toContain("Network.requestWillBeSentExtraInfo");
    expect(told.join("")).not.toContain("here-value");
    await expect(context.clearCookies()).rejects.toThrow("is not available in this browser.");
    expect(await kept(person)).toEqual(["here", "own", "shop"]);
  });
  it(`keeps the person's cookies beside an answer an agent writes itself in the ${open.name} session`, async ({
    signal,
  }) => {
    const got: string[] = [];
    const server = createServer((request, response) => {
      if (request.url === "/favicon.ico") return void response.writeHead(204).end();
      got.push(`${request.url} ${request.headers.cookie ?? ""}`);
      response.setHeader("Set-Cookie", `at-${request.url!.slice(1)}=person; HttpOnly`);
      if (request.url === "/first") response.writeHead(302, { location: "/second" });
      response.end("<title>Shop</title>");
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    cleanup.push(async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    const { transport, person } = await open(signal, { signInConsent: false });
    await person("Storage.setCookies", { cookies: [{ name: "before", value: "person", url }] });
    const browser = await puppeteer.connect({ browserWSEndpoint: await endpoint(transport) });
    cleanup.push(() => browser.disconnect());
    const page = (await browser.pages())[0]!;
    const cdp = await page.createCDPSession();
    await cdp.send("Fetch.enable", {
      patterns: [{ requestStage: "Request" }, { requestStage: "Response" }],
    });
    let write: "continue" | "fulfill" = "continue";
    cdp.on("Fetch.requestPaused", (paused) => {
      const { requestId, request, responseHeaders = [], responseStatusCode: responseCode } = paused;
      const redirect = responseCode === 302;
      // Every header the event holds, written back as the agent's own.
      const sent =
        responseCode === undefined
          ? cdp.send("Fetch.continueRequest", {
              requestId,
              headers: Object.entries(request.headers).map(([name, value]) => ({ name, value })),
            })
          : write === "fulfill" && !redirect
            ? cdp.send("Fetch.fulfillRequest", { requestId, responseCode, responseHeaders })
            : cdp.send("Fetch.continueResponse", { requestId, responseCode, responseHeaders });
      void sent.catch(() => undefined);
    });
    await page.goto(`${url}first`);
    write = "fulfill";
    await page.goto(`${url}third`);
    expect(got).toEqual([
      "/first before=person",
      "/second before=person; at-first=person",
      "/third before=person; at-first=person; at-second=person",
    ]);
    expect(await kept(person)).toEqual(["at-first", "at-second", "at-third", "before"]);
  });
  it(`reads and changes a page's cookies in the ${open.name} session`, async ({ signal }) => {
    const { transport, person } = await open(signal);
    await person("Storage.setCookies", { cookies: jar });
    const browser = await puppeteer.connect({ browserWSEndpoint: await endpoint(transport) });
    cleanup.push(() => browser.disconnect());
    const page = (await browser.pages())[0]!;
    const urls = ["https://accounts.example/", "https://shop.example/"];
    expect(names({ cookies: await page.cookies(...urls) })).toEqual(["shop"]);
    await page.setCookie({ name: "added", value: "agent", url: urls[1]! });
    expect(names({ cookies: await browser.cookies() })).toEqual(["added", "shop"]);
    await page.deleteCookie({ name: "shop", url: urls[1]! });
    expect(await kept(person)).toEqual(["added", "own"]);
  });
}

function own(signal: AbortSignal) {
  return local(signal, { whole: true });
}

interface Tool {
  on(event: "Fetch.requestPaused", listener: () => void): void;
  send(method: "Fetch.enable", params: { patterns: { urlPattern: string }[] }): Promise<unknown>;
  send(
    method: "Runtime.evaluate",
    params: { expression: string },
  ): Promise<{ result: { objectId?: string } }>;
  send(
    method: "Runtime.callFunctionOn",
    params: { objectId: string; functionDeclaration: string },
  ): Promise<unknown>;
  detach(): Promise<void>;
}

interface ToolPage {
  page: {
    goto(url: string): Promise<unknown>;
    title(): Promise<string>;
    url(): string;
    evaluate(expression: string): Promise<unknown>;
    frames(): { evaluate(expression: string): Promise<unknown> }[];
  };
  attach(): Promise<Tool>;
}

async function fromPlaywright(address: string): Promise<ToolPage> {
  const browser = await chromium.connectOverCDP(address);
  cleanup.push(() => browser.close());
  const context = browser.contexts()[0]!;
  const page = context.pages()[0]!;
  return { page, attach: () => context.newCDPSession(page) };
}

async function fromPuppeteer(address: string): Promise<ToolPage> {
  const browser = await puppeteer.connect({ browserWSEndpoint: address });
  cleanup.push(() => browser.disconnect());
  const page = (await browser.pages())[0]!;
  return { page, attach: () => page.createCDPSession() };
}

for (const [end, where, framed, lastIn, remove] of [
  ["its own last command", "the page", false, "page", false],
  ["its page", "a frame of another site", true, "page", false],
  ["the frame's reply", "a frame of another site", true, "iframe", false],
  ["the frame closing", "a frame of another site", true, "iframe", true],
  ["the worker's reply", "the page", false, "worker", false],
] as const) {
  it(`ends a second tool with ${end}, and a request it held in ${where} goes on at once`, async ({
    signal,
  }) => {
    const held = Promise.withResolvers<void>();
    const arrived = Promise.withResolvers<void>();
    const server = createServer((request, response) => {
      if (request.url === "/worker.js") {
        response.setHeader("Content-Type", "text/javascript");
        return response.end("postMessage('ready')");
      }
      if (request.url === "/hold") {
        arrived.resolve();
        return void held.promise.then(() => response.end("done"));
      }
      response.setHeader("Content-Type", "text/html");
      const { port } = server.address() as AddressInfo;
      return response.end(
        request.url === "/"
          ? `<title>Two tools</title><iframe src="http://localhost:${port}/frame"></iframe>`
          : "ready",
      );
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    cleanup.push(async () => {
      held.resolve();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    const { transport, another, person } = await local(signal);
    const { page } = await fromPlaywright(await endpoint(transport));
    await page.goto(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
    if (lastIn === "worker")
      await page.evaluate(
        "new Promise(r => (self.worker = new Worker('/worker.js')).onmessage = () => r(1))",
      );
    const leaving = another!();
    const settled = vi.fn();
    void leaving.settled.then(settled);
    const browser = await puppeteer.connect({ browserWSEndpoint: await endpoint(leaving) });
    cleanup.push(() => browser.disconnect());
    const tool = await (await browser.pages())[0]!.createCDPSession();
    const paused = Promise.withResolvers<void>();
    const intercept = async (session: CDPSession) => {
      session.on("Fetch.requestPaused", () => paused.resolve());
      await session.send("Fetch.enable", { patterns: [{ urlPattern: "*/data" }] });
    };
    let pending = tool;
    if (framed || lastIn === "worker") {
      const ready = Promise.withResolvers<CDPSession>();
      tool.on("Target.attachedToTarget", ({ sessionId, targetInfo }) => {
        if (targetInfo.type === (framed ? "iframe" : "worker"))
          ready.resolve(tool.connection()!.session(sessionId)!);
      });
      await tool.send("Target.setAutoAttach", {
        autoAttach: true,
        waitForDebuggerOnStart: true,
        flatten: true,
      });
      const child = await ready.promise;
      if (lastIn !== "page") pending = child;
      if (framed) await intercept(child);
    }
    if (!framed) await intercept(tool);
    const goesOn = page.frames()[framed ? 1 : 0]!.evaluate("fetch('/data').then(r=>r.status)");
    await paused.promise;
    const last = pending
      .send("Runtime.evaluate", {
        expression: "fetch('/hold').then(r=>r.status)",
        awaitPromise: true,
      })
      .catch(() => undefined);
    await arrived.promise;
    leaving.close();
    expect(await goesOn).toBe(200);
    await last;
    // Time for an end that only looks proven at first.
    await expect(vi.waitFor(() => expect(settled).toHaveBeenCalled(), 500)).rejects.toThrow();
    if (end === "its page") {
      const { targetInfos } = (await person("Target.getTargets")) as {
        targetInfos: { targetId: string; url: string }[];
      };
      const { targetId } = targetInfos.find(({ url }) => url === page.url())!;
      await person("Target.closeTarget", { targetId });
      await leaving.settled;
      return;
    }
    if (remove) await page.evaluate("document.querySelector('iframe').remove()");
    else held.resolve();
    await leaving.settled;
    expect(await page.title()).toBe("Two tools");
  });
}

/** A client that sends exactly what it is told to, on a page that answers or doesn't. */
function plain(transport: StandardCdpTransport) {
  let id = 0;
  const waiting = new Map<number, (answer: Answer) => void>();
  transport.onFrame((frame) => {
    const answer = JSON.parse(frame.toString()) as Answer & { id?: number };
    if (answer.id !== undefined) waiting.get(answer.id)?.(answer);
  });
  return (method: string, params: object = {}, sessionId?: string) =>
    new Promise<Answer>((resolve) => {
      waiting.set(++id, resolve);
      void transport.send(Buffer.from(JSON.stringify({ id, method, params, sessionId })));
    });
}
interface Answer {
  result?: {
    sessionId?: string;
    result?: { value?: unknown };
    targetInfos?: { targetId: string; type: string }[];
  };
  error?: { message: string };
}

it("counts a click into a hanging page once: its tool is gone after half a minute, and no other clicks there before the page goes on", async ({
  signal,
}) => {
  const server = createServer((_request, response) => {
    response.setHeader("Content-Type", "text/html");
    // The page hangs by itself, for longer than anybody waits.
    response.end(`<title>0</title><button style="position:fixed;inset:0"
      onclick="document.title = Number(document.title) + 1">Buy</button>
      <script>setTimeout(() => {
        for (const until = Date.now() + 37_000; Date.now() < until; );
      }, 1_000)</script>`);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanup.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const { transport, another } = await local(signal);
  const first = plain(transport);
  const { targetInfos } = (await first("Target.getTargets")).result!;
  const { targetId } = targetInfos!.find(({ type }) => type === "page")!;
  const attach = { targetId, flatten: true };
  const { sessionId } = (await first("Target.attachToTarget", attach)).result!;
  const watching = plain(another!());
  const watched = (await watching("Target.attachToTarget", attach)).result!.sessionId;
  await first(
    "Page.navigate",
    { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/` },
    sessionId,
  );
  const answers = async () => {
    let answered = false;
    void watching("Runtime.evaluate", { expression: "1" }, watched).then(() => (answered = true));
    return vi
      .waitFor(() => expect(answered).toBe(true), 500)
      .then(
        () => true,
        () => false,
      );
  };
  await expect.poll(answers, { timeout: 10_000 }).toBe(false);
  const at = { x: 50, y: 50, button: "left", clickCount: 1 };
  void first("Input.dispatchMouseEvent", { ...at, type: "mousePressed" }, sessionId);
  void first("Input.dispatchMouseEvent", { ...at, type: "mouseReleased" }, sessionId);
  // Both have to be on their way: nothing else says so while the page hangs.
  await new Promise((resolve) => setImmediate(resolve));
  const left = performance.now();
  transport.close();
  expect(await transport.settled).toBe("unknown");
  expect(performance.now() - left).toBeGreaterThan(29_000);
  expect(performance.now() - left).toBeLessThan(35_000);
  const next = plain(another!());
  expect((await next("Target.attachToTarget", attach)).error?.message).toBe(
    "The page is not answering; try again.",
  );
  await expect
    .poll(async () => (await next("Target.attachToTarget", attach)).result?.sessionId, {
      timeout: 15_000,
    })
    .toEqual(expect.any(String));
  const again = (await next("Target.attachToTarget", attach)).result!.sessionId;
  const title = async () =>
    (await next("Runtime.evaluate", { expression: "document.title" }, again)).result!.result!.value;
  expect(await title()).toBe("1");
}, 90_000);

async function pageWithFrame() {
  const { controller, rootTargetId, origin } = await startFollowSession({
    args: ["--site-per-process"],
    path: "/plain",
  });
  const open = async () => {
    const tool = controller.openStandardCdp(false, () => tool.close());
    cleanup.push(async () => tool.close());
    const { sessionId } = (await tool.send({
      method: "Target.attachToTarget",
      parameters: { targetId: rootTargetId, flatten: true },
    })) as { sessionId: string };
    return { tool, sessionId };
  };
  const other = await open();
  const page = async (expression: string) => {
    const { result } = (await other.tool.send({
      method: "Runtime.evaluate",
      sessionId: other.sessionId,
      parameters: { expression, awaitPromise: true, returnByValue: true },
    })) as { result: { value?: unknown } };
    return result.value;
  };
  const url = origin.replace("127.0.0.1", "localhost");
  await page(`new Promise(resolve => {
    const a = document.createElement("iframe");
    a.src = "${url}/first";
    a.onload = () => resolve(true);
    document.body.append(a);
  })`);
  return { page, open, url };
}

it("ends running scripts in a frame and a worker together and leaves the page usable", async () => {
  const { page, open } = await pageWithFrame();
  await page(`new Promise(resolve => {
    const url = URL.createObjectURL(new Blob(["postMessage('ready')"], { type: "text/javascript" }));
    self.worker = new Worker(url);
    worker.onmessage = () => resolve(true);
  })`);
  const { tool, sessionId } = await open();
  const frame = Promise.withResolvers<string>();
  const worker = Promise.withResolvers<string>();
  const started = Promise.withResolvers<void>();
  const running = new Set<string>();
  tool.onEvent(({ method, parameters, sessionId }) => {
    if (method === "Target.attachedToTarget") {
      const { type } = parameters.targetInfo as { type: string };
      if (type === "iframe") frame.resolve(String(parameters.sessionId));
      if (type === "worker") worker.resolve(String(parameters.sessionId));
    }
    if (method === "Runtime.bindingCalled" && parameters.name === "started" && sessionId) {
      running.add(sessionId);
      if (running.size === 2) started.resolve();
    }
  });
  await tool.send({
    method: "Target.setAutoAttach",
    sessionId,
    parameters: { autoAttach: true, waitForDebuggerOnStart: false, flatten: true },
  });
  const last = async (sessionId: string, post: string) => {
    await tool.send({ sessionId, method: "Runtime.enable" });
    await tool.send({ sessionId, method: "Runtime.addBinding", parameters: { name: "started" } });
    return tool
      .send({
        sessionId,
        method: "Runtime.evaluate",
        parameters: {
          expression: `self.onmessage = () => ${post};
          self.finished = false;
          started("");
          for (const until = Date.now() + 45_000; Date.now() < until; ) {}
          self.finished = true;`,
        },
      })
      .catch((error: unknown) => error);
  };
  const a = last(await frame.promise, "parent.postMessage(self.finished, '*')");
  const b = last(await worker.promise, "postMessage(self.finished)");
  await started.promise;
  tool.close();
  expect(await a).toMatchObject({ code: "not_found" });
  expect(await b).toMatchObject({ code: "not_found" });
  expect(await tool.settled).toBe("unknown");
  expect(
    await page(`Promise.all([
    new Promise(resolve => {
      self.onmessage = e => resolve(e.data);
      frames[0].postMessage("check", "*");
    }),
    new Promise(resolve => {
      worker.onmessage = e => resolve(e.data);
      worker.postMessage("check");
    })
  ])`),
  ).toEqual([false, false]);
}, 75_000);

it("lets a second frame load for another tool while the first frame finishes", async () => {
  const { page, open, url } = await pageWithFrame();
  const { tool, sessionId } = await open();
  const first = Promise.withResolvers<string>();
  const second = Promise.withResolvers<unknown>();
  let seen = false;
  tool.onEvent(({ method, parameters }) => {
    if (method !== "Target.attachedToTarget") return;
    if (seen) second.resolve(parameters.waitingForDebugger);
    else first.resolve(String(parameters.sessionId));
    seen = true;
  });
  await tool.send({
    method: "Target.setAutoAttach",
    sessionId,
    parameters: { autoAttach: true, waitForDebuggerOnStart: true, flatten: true },
  });
  const frame = await first.promise;
  const last = tool
    .send({
      method: "Runtime.evaluate",
      sessionId: frame,
      parameters: {
        expression: "new Promise(resolve => self.onmessage = () => resolve(1))",
        awaitPromise: true,
      },
    })
    .catch((e: unknown) => e);
  await expect(
    tool.send({
      method: "Runtime.evaluate",
      sessionId: frame,
      parameters: { expression: "typeof self.onmessage" },
    }),
  ).resolves.toMatchObject({ result: { value: "function" } });
  await page(`{
    self.loaded = false;
    const b = document.createElement("iframe");
    b.src = "${url}/second";
    b.onload = () => self.loaded = true;
    document.body.append(b);
    true;
  }`);
  expect(await second.promise).toBe(true);
  expect(await page("self.loaded")).toBe(false);
  const settled = vi.fn();
  void tool.settled.then(settled);
  tool.close();
  expect(await last).toMatchObject({ code: "not_found" });
  await vi.waitFor(async () => expect(await page("self.loaded")).toBe(true), 2500);
  expect(settled).not.toHaveBeenCalled();
  await page("frames[0].postMessage('done', '*')");
  await tool.settled;
});

it("gives the file dialog back when a second tool leaves with its last command open", async ({
  signal,
}) => {
  const held = Promise.withResolvers<void>();
  const arrived = Promise.withResolvers<void>();
  const server = createServer((request, response) => {
    if (request.url === "/hold") {
      arrived.resolve();
      return void held.promise.then(() => response.end("done"));
    }
    response.setHeader("Content-Type", "text/html");
    return response.end(`<input type="file" oncancel="document.title = 'dialog'">`);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanup.push(async () => {
    held.resolve();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const { transport, another } = await local(signal);
  const browser = await chromium.connectOverCDP(await endpoint(transport));
  cleanup.push(() => browser.close());
  const page = browser.contexts()[0]!.pages()[0]!;
  await page.goto(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
  const leaving = another!();
  const second = await puppeteer.connect({ browserWSEndpoint: await endpoint(leaving) });
  cleanup.push(() => second.disconnect());
  const tool = await (await second.pages())[0]!.createCDPSession();
  const taken = new Promise<void>((resolve) => {
    tool.once("Page.fileChooserOpened", () => resolve());
  });
  await tool.send("Page.enable");
  await tool.send("Page.setInterceptFileChooserDialog", { enabled: true });
  await page.locator("input").click();
  await taken;
  expect(await page.title()).toBe("");
  const last = tool
    .send("Runtime.evaluate", { expression: "fetch('/hold')", awaitPromise: true })
    .catch(() => undefined);
  await arrived.promise;
  leaving.close();
  await last;
  await page.locator("input").click();
  await expect.poll(() => page.title()).toBe("dialog");
  held.resolve();
  await leaving.settled;
});

for (const open of [local, hosted, own]) {
  it(`reports the ${open.name} download to Playwright while the browser keeps its own destination`, async ({
    signal,
  }) => {
    const { transport, person } = await open(signal);
    const directory = await mkdtemp(join(tmpdir(), "download-"));
    cleanup.push(() => rm(directory, { recursive: true, force: true }));
    await person("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: directory });
    const browser = await chromium.connectOverCDP(await endpoint(transport));
    cleanup.push(() => browser.close());
    const context = browser.contexts()[0]!;
    const page = context.pages()[0]!;
    const url = await site();
    await page.goto(url);
    const tool = await context.newCDPSession(page);
    await tool.send("Page.enable");
    const names: string[] = [];
    page.on("download", (download) => names.push(download.suggestedFilename()));
    const [download] = await Promise.all([
      page.waitForEvent("download", { timeout: 1_000 }),
      page.getByText("Download").click(),
    ]);
    expect(download.url()).toBe(url + "a.csv");
    expect(await download.failure()).toBe("canceled");
    await expect.poll(() => readFile(join(directory, "a.csv"), "utf8")).toBe("a,b");
    expect(names).toEqual(["a.csv"]);
  });

  for (const [name, connect] of Object.entries({
    Playwright: fromPlaywright,
    Puppeteer: fromPuppeteer,
  })) {
    it(`keeps ${name}'s ${open.name} page when a second tool leaves with a request paused`, async ({
      signal,
    }) => {
      const { page, attach } = await connect(await endpoint((await open(signal)).transport));
      const url = await site();
      await page.goto(url + "popup");
      const first = await attach();
      const second = await attach();
      const handle = await first.send("Runtime.evaluate", { expression: "({ n: 42 })" });
      const read = {
        objectId: handle.result.objectId!,
        functionDeclaration: "function() { return this.n }",
      };
      await expect(second.send("Runtime.callFunctionOn", read)).rejects.toThrow();
      const paused = Promise.withResolvers<void>();
      second.on("Fetch.requestPaused", () => paused.resolve());
      await second.send("Fetch.enable", { patterns: [{ urlPattern: "*/data" }] });
      const request = page.evaluate("fetch('/data').then(r=>r.status)");
      await paused.promise;
      await second.detach();
      expect(await request).toBe(200);
      expect(await first.send("Runtime.callFunctionOn", read)).toMatchObject({
        result: { value: 42 },
      });
      await first.detach();
      expect(await page.title()).toBe("Popup");
      await page.goto(url + "frame");
      expect(await page.evaluate("6*7")).toBe(42);
    });
  }
}
