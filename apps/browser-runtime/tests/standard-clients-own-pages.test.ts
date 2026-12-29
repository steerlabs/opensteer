import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { isLoadedAhead } from "@opensteer/shared/loadedAhead";
import { chromium, type Page as PlaywrightPage } from "playwright-core";
import puppeteer, { type Page as PuppeteerPage } from "puppeteer-core";
import { describe, expect, it, vi } from "vitest";
import { cleanup } from "../src/browser/browser-test-lifecycle.js";
import { endpoint, hosted, local, type Person } from "./standard-clients.test-support.js";

/**
 * The person's own pages stay with the person, for unchanged clients connected by address: in the
 * way each of them lists, opens, follows and listens.
 */
const secret = "the-person-only";
const refusal =
  /That page is not available here|not available|closed|detached|destroyed|Not allowed/iu;

/** What both clients can do, each in its own words. */
interface Client {
  /** Every page it lists, by every list it has. */
  list(): Promise<string[]>;
  open(): Promise<ClientPage>;
  /** The page it has at this address by now. */
  at(url: string): Promise<ClientPage | undefined>;
  /** Everything it says about cookies, or why it doesn't. */
  cookies(url: string): Promise<string>;
}
interface ClientPage {
  go(url: string): Promise<unknown>;
  run(expression: string): Promise<unknown>;
  /** What runs in each document this page loads from now on. */
  prepare(expression: string): Promise<unknown>;
  /** A session of its own on the page, as a client's tools open one. */
  session(): Promise<{ send(method: string, parameters?: object): Promise<unknown> }>;
  /** Hears of each request from now on, answering none. */
  listen(heard: string[]): Promise<unknown>;
  intercept(heard: string[]): Promise<unknown>;
  url(): string;
  press(selector: string): Promise<unknown>;
  closed(): boolean;
}

async function playwright(address: string): Promise<Client> {
  const browser = await chromium.connectOverCDP(address);
  cleanup.push(() => browser.close());
  const context = browser.contexts()[0]!;
  const wrap = (page: PlaywrightPage): ClientPage => ({
    go: (url) => page.goto(url, { timeout: 5_000 }),
    run: (expression) => page.evaluate(expression),
    prepare: (expression) => page.addInitScript(expression),
    session: async () => {
      const session = await context.newCDPSession(page);
      return { send: (method, parameters) => session.send(method as never, parameters as never) };
    },
    listen: async (heard) => {
      page.on("request", (request) => heard.push(request.url()));
      page.on("response", (response) => {
        heard.push(response.url());
        void response.body().then(
          (body) => heard.push(body.toString()),
          () => undefined,
        );
      });
    },
    intercept: (heard) =>
      page.route("**/*", async (route) => {
        heard.push(route.request().url());
        await route.continue().catch(() => undefined);
      }),
    url: () => page.url(),
    press: (selector) => page.click(selector, { timeout: 5_000 }),
    closed: () => page.isClosed(),
  });
  return {
    list: async () =>
      Promise.all(
        browser
          .contexts()
          .flatMap((each) => each.pages())
          .map(async (page) => `${page.url()} ${await page.title().catch(() => "")}`),
      ),
    open: async () => wrap(await context.newPage()),
    at: async (url) =>
      context
        .pages()
        .filter((page) => page.url() === url)
        .map(wrap)[0],
    cookies: async (url) => {
      const said = await Promise.allSettled([
        context.cookies(url),
        context.cookies(),
        context.storageState(),
      ]);
      return JSON.stringify(
        said.map((each) => (each.status === "fulfilled" ? each.value : String(each.reason))),
      );
    },
  };
}

async function withPuppeteer(address: string): Promise<Client> {
  const browser = await puppeteer.connect({ browserWSEndpoint: address });
  cleanup.push(() => browser.disconnect());
  const wrap = (page: PuppeteerPage): ClientPage => ({
    go: (url) => page.goto(url, { timeout: 5_000 }),
    run: (expression) => page.evaluate(expression),
    prepare: (expression) => page.evaluateOnNewDocument(expression),
    session: async () => {
      const session = await page.createCDPSession();
      return { send: (method, parameters) => session.send(method as never, parameters as never) };
    },
    listen: async (heard) => {
      page.on("request", (request) => heard.push(request.url()));
      page.on("response", (response) => {
        heard.push(response.url());
        void response.text().then(
          (body) => heard.push(body),
          () => undefined,
        );
      });
    },
    intercept: async (heard) => {
      await page.setRequestInterception(true);
      page.on("request", (request) => {
        heard.push(request.url());
        void request.continue().catch(() => undefined);
      });
    },
    url: () => page.url(),
    press: (selector) => page.click(selector),
    closed: () => page.isClosed(),
  });
  return {
    list: async () => [
      ...browser.targets().map((target) => target.url()),
      ...(await Promise.all(
        (await browser.pages()).map(
          async (page) => `${page.url()} ${await page.title().catch(() => "")}`,
        ),
      )),
    ],
    open: async () => wrap(await browser.newPage()),
    at: async (url) => (await browser.pages()).filter((page) => page.url() === url).map(wrap)[0],
    cookies: async (url) => {
      const pages = await browser.pages();
      const said = await Promise.allSettled([
        browser.cookies(),
        ...pages.slice(0, 1).map((page) => page.cookies(url)),
      ]);
      return JSON.stringify(
        said.map((each) => (each.status === "fulfilled" ? each.value : String(each.reason))),
      );
    },
  };
}

/** One server under three names: a site, and the person's Account. `asked` is what reached it. */
async function names() {
  const asked: string[] = [];
  const server = createServer((request, response) => {
    const host = request.headers.host!.split(":")[0]!;
    const url = request.url ?? "/";
    asked.push(`${host} ${request.method} ${url}`);
    if (host === "accounts.test" && isLoadedAhead(request.headers))
      return void response.writeHead(503).end();
    if (url === "/go")
      return void response.writeHead(302, { location: `${account}/consent` }).end();
    response.setHeader("Content-Type", "text/html");
    if (host !== "accounts.test" && url !== "/") return void response.end("mine");
    if (host !== "accounts.test") response.setHeader("Set-Cookie", "seen=of-the-site; Path=/");
    if (host === "accounts.test") {
      response.setHeader("Set-Cookie", `session=${secret}; Path=/`);
      // As the Account answers.
      response.setHeader("X-Frame-Options", "DENY");
    }
    response.end(
      host === "accounts.test"
        ? `<title>${secret}</title><p>${secret}</p>
           <script>
             addEventListener("pageshow", ({ persisted }) =>
               fetch(persisted ? "/shown-again" : "/shown", { method: "POST" }));
             if (location.pathname === "/round")
               setTimeout(() => (location.href = "http://site.test:" + location.port + "/"), 200);
           </script>`
        : `<title>A site</title><a id="link" href="${account}/consent">x</a>
           <a id="new" href="${account}/consent" target="_blank">x</a>
           <form id="form" method="post" action="${account}/consent"></form>
           <button id="press" onclick="this.textContent = 'pressed'">Press</button>`,
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanup.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const { port } = server.address() as AddressInfo;
  const account = `http://accounts.test:${port}`;
  return { account, asked, site: `http://site.test:${port}` };
}

const reached = (asked: readonly string[], line: string) =>
  vi.waitFor(() => expect(asked).toContain(line), { timeout: 8_000 });

const clients = { Playwright: playwright, Puppeteer: withPuppeteer };
const roads = {
  "this computer's": local,
  "an own agent's": (signal: AbortSignal, options: Parameters<typeof local>[1]) =>
    local(signal, { ...options, whole: true }),
  "the cloud's": hosted,
};

describe.each(Object.keys(roads) as (keyof typeof roads)[])("on %s road", (road) => {
  describe.each(Object.keys(clients) as (keyof typeof clients)[])("%s", (name) => {
    async function connect(
      signal: AbortSignal,
      before?: (person: Person, account: string) => unknown,
    ) {
      const web = await names();
      const { transport, person } = await roads[road](signal, {
        accountOrigins: [web.account],
        args: [
          "--host-resolver-rules=MAP *.test 127.0.0.1",
          `--unsafely-treat-insecure-origin-as-secure=${web.site},${web.account}`,
        ],
      });
      await before?.(person, web.account);
      const told: string[] = [];
      const client = await clients[name](await endpoint(transport, told));
      const clean = async (why: string) => {
        expect((await client.list()).join("\n"), why).not.toMatch(
          new RegExp(`${secret}|accounts\\.test`, "u"),
        );
        expect(
          told.filter((line) => line.includes(secret)),
          why,
        ).toEqual([]);
      };
      return { ...web, person, client, clean };
    }

    it("lists none the person has open, before or after it connects", async ({ signal }) => {
      const { account, asked, person, clean } = await connect(signal, async (person, account) => {
        await person("Target.createTarget", { url: `${account}/before` });
      });
      await reached(asked, "accounts.test GET /before");
      await clean("opened before");
      await person("Target.createTarget", { url: `${account}/after` });
      await reached(asked, "accounts.test GET /after");
      await clean("opened after");
    });

    it("opens none under its control, whichever way it tries", async ({ signal }) => {
      const { account, asked, site, client, clean } = await connect(signal);
      const direct = await client.open();
      for (const url of [`${account}/direct`, `view-source:${account}/direct`])
        await expect(direct.go(url), url).rejects.toThrow(refusal);
      expect(asked).not.toContain("accounts.test GET /direct");
      await clean("goto");
      const ways: Record<string, string> = {
        assign: `location.href = "${account}/consent"`,
        link: `document.getElementById("link").click()`,
        redirect: `location.href = "/go"`,
        form: `document.getElementById("form").submit()`,
        "new tab": `document.getElementById("new").click()`,
        "window.open": `window.open("${account}/consent"); 1`,
      };
      for (const [way, expression] of Object.entries(ways)) {
        const page = await client.open();
        await page.go(`${site}/`);
        expect(await client.list()).toContainEqual(expect.stringContaining(`${site}/`));
        asked.length = 0;
        // It loads for the person; the client may lose the page while its call is under way.
        await page.run(`${expression}; 0`).catch(() => undefined);
        await reached(asked, `accounts.test ${way === "form" ? "POST" : "GET"} /consent`);
        await reached(asked, "accounts.test POST /shown");
        await clean(way);
        const seen = await page
          .run("document.title + document.body.innerText + location.href + document.cookie")
          .then(String, String);
        expect(seen, way).not.toContain(secret);
        expect(seen, way).not.toContain(`${account}/consent`);
        // It lost that tab, knows so, and goes on in another at once.
        if (!["new tab", "window.open"].includes(way))
          await vi.waitFor(() => expect(page.closed(), way).toBe(true));
        const next = await client.open();
        await next.go(`${site}/`);
        await next.press("#press");
        expect(await next.run("document.getElementById('press').textContent"), way).toBe("pressed");
      }
    });

    it("runs nothing it prepared there, and holds no session on it", async ({ signal }) => {
      const { asked, site, client, clean } = await connect(signal);
      const page = await client.open();
      await page.go(`${site}/`);
      const ran = `if (location.hostname === "accounts.test") fetch("/RAN", { method: "POST" })`;
      await page.prepare(ran);
      const session = await page.session();
      await session.send("Runtime.evaluate", { expression: "1" });
      await page.run(`setTimeout(() => { location.href = "/go" }, 30); 1`);
      // One call after the other, on the page and beside it, all the way there and past it.
      const press = async (call: () => Promise<unknown>) => {
        for (let count = 0; count < 150; count++) await call().catch(() => undefined);
      };
      const pressing = [
        press(() => page.run(ran)),
        press(() => session.send("Runtime.evaluate", { expression: ran })),
        press(() => session.send("Accessibility.getFullAXTree")),
        press(() => session.send("DOM.getDocument", { depth: -1 })),
      ];
      await reached(asked, "accounts.test POST /shown");
      await expect(session.send("Page.captureScreenshot")).rejects.toThrow(refusal);
      await Promise.all(pressing);
      await clean("after the redirect");
      expect(asked.filter((line) => line.includes("RAN"))).toEqual([]);
    });

    /** What an agent sends at a page, call after call, while the page goes there. */
    const ran = `if (location.hostname === "accounts.test") fetch("/RAN", { method: "POST" })`;
    async function pressWhile(page: ClientPage, going: () => Promise<unknown>) {
      const session = await page.session();
      let there = false;
      const press = async (call: () => Promise<unknown>) => {
        while (!there) await call().catch(() => new Promise(setImmediate));
      };
      const pressing = [
        press(() => page.run(ran)),
        press(() => session.send("Runtime.evaluate", { expression: ran })),
        press(() => session.send("DOM.getDocument", { depth: -1 })),
      ];
      try {
        await going();
      } finally {
        there = true;
        await Promise.all(pressing);
      }
    }

    it("starts a tab's history anew", async ({ signal }) => {
      const { asked, account, site, client, clean } = await connect(signal);
      const first = await client.open();
      await first.go(`${site}/`);
      // The person's visit ends where it began, as a sign-in does.
      await first.run(`location.href = "${account}/round"; 1`).catch(() => undefined);
      await reached(asked, "accounts.test POST /shown");
      const page = await vi.waitFor(
        async () => {
          const found = await client.at(`${site}/`);
          expect(await found?.run("document.title")).toBe("A site");
          return found!;
        },
        { timeout: 8_000 },
      );
      await page.prepare(ran);
      await pressWhile(page, async () => {
        asked.length = 0;
        await page.run(
          `setTimeout(() => history.back(), 30); setTimeout(() => fetch("/stayed"), 400); 1`,
        );
        // It goes nowhere, or there as any page does: with a request.
        await vi.waitFor(() => expect(asked.join()).toMatch(/stayed|POST \/shown/u), {
          timeout: 8_000,
        });
      });
      await clean("after its history");
      expect(asked.filter((line) => /RAN|shown-again/u.test(line))).toEqual([]);
    });

    it.for(["prefetch", "prerender"])(
      "loads when it is opened, never ahead of that (%s)",
      async (kind, { signal }) => {
        const { asked, site, client, clean } = await connect(signal);
        const page = await client.open();
        await page.go(`${site}/`);
        const rules = { [kind]: [{ source: "list", urls: ["/go"], eagerness: "immediate" }] };
        await page.run(
          `{ const rules = document.createElement("script"); rules.type = "speculationrules";
             rules.textContent = ${JSON.stringify(JSON.stringify(rules))}; document.head.append(rules) } 1`,
        );
        await reached(asked, "accounts.test GET /consent");
        asked.length = 0;
        await pressWhile(page, async () => {
          await page.run(`setTimeout(() => { location.href = "/go" }, 30); 1`);
          await reached(asked, "accounts.test POST /shown");
        });
        await clean("after it was opened");
        expect(asked).toContain("accounts.test GET /consent");
        expect(asked.filter((line) => line.includes("RAN"))).toEqual([]);
      },
    );

    it("sees nothing of it in a frame", async ({ signal }) => {
      const { account, asked, site, client, clean } = await connect(signal);
      const page = await client.open();
      await page.go(`${site}/`);
      await page
        .run(
          `new Promise((done) => { const frame = document.createElement("iframe");
             frame.src = "${account}/framed"; frame.onload = () => done(1); document.body.append(frame) })`,
        )
        .catch(() => undefined);
      await reached(asked, "accounts.test GET /framed");
      await clean("framed");
      expect(asked).not.toContain("accounts.test POST /shown");
    });

    it.for(["listen", "intercept"] as const)(
      "hears of no request there (%s)",
      async (how, { signal }) => {
        const { account, asked, site, client, clean } = await connect(signal);
        const page = await client.open();
        await page.go(`${site}/`);
        const heard: string[] = [];
        await page[how](heard);
        await page.run(
          `fetch("${account}/asked", { mode: "no-cors", credentials: "include" }).catch(() => 0).then(() => 0)`,
        );
        await reached(asked, "accounts.test GET /asked");
        await page.run(`fetch("/go", { mode: "no-cors" }).catch(() => 0).then(() => 0)`);
        await reached(asked, "accounts.test GET /consent");
        await page.run(`fetch("/mine").then(() => 0)`);
        await vi.waitFor(() => expect(heard.join()).toContain(`${site}/mine`));
        await clean(how);
        expect(heard.join("\n")).not.toMatch(new RegExp(`${secret}|accounts\\.test`, "u"));
      },
    );

    it("is told nothing of the sign-in when it asks for cookies", async ({ signal }) => {
      const { account, asked, site, person, client, clean } = await connect(signal);
      await person("Target.createTarget", { url: `${account}/signed-in` });
      await person("Target.createTarget", { url: `${site}/` });
      await reached(asked, "accounts.test GET /signed-in");
      await reached(asked, "site.test GET /");
      const cookies = await client.cookies(account);
      expect(cookies).not.toContain(secret);
      // Those of other sites are there for whoever has the whole profile.
      if (road === "an own agent's") expect(cookies).toContain("of-the-site");
      await clean("cookies");
    });
  });
});
