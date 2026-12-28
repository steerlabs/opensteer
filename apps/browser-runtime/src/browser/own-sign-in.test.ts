import { SessionCdpRouter } from "@opensteer/browser-core";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, it, onTestFinished, vi } from "vitest";
import { startFollowSession } from "./chromium.test-support.js";

/**
 * Opensteer's own sign-in, in a real browser beside an agent that may change every other cookie.
 * Each way is tried without the router as well, so that a test which reaches nothing can't pass.
 */
const account = "accounts.opensteer.test";
const name = "sign-in";
type Cookie = { name: string; value: string; domain: string };

async function open(sameSite = "Lax", args: readonly string[] = []) {
  const { browser, claims } = await startFollowSession({ path: "/press", args });
  const page = browser.context.pages()[0]!;
  const targetId = await page.targetId();
  const person = async (method: string, parameters = {}) =>
    (await browser.cdp.send(method, parameters)) as { cookies: Cookie[] };
  const signIn = () =>
    person("Storage.setCookies", {
      cookies: [
        {
          name,
          value: "person",
          url: `https://${account}/`,
          secure: true,
          httpOnly: true,
          sameSite,
        },
        ...Array.from({ length: 300 }, (_, index) => ({
          name: `shop-${index}`,
          value: "x".repeat(200),
          url: `https://shop-${index % 10}.test/`,
        })),
      ],
    });
  const jar = async () => (await person("Storage.getCookies")).cookies;
  /** What the Account would be sent: its own cookies and those of a domain above it. */
  const sent = async () =>
    (await jar())
      .filter(({ domain }) => domain === account || domain === ".opensteer.test")
      .map(({ value }) => value);
  /** The line to the browser breaks after so many of the agent's commands about cookies. */
  const agent = async (commands = Infinity) => {
    const send = async (method: string, parameters = {}) => {
      if (method.startsWith("Storage.") && commands-- <= 0) throw new Error("The line broke.");
      return browser.cdp.send(method, parameters);
    };
    const line = new Proxy(browser.cdp, {
      get: (cdp, key) => {
        const value: unknown = Reflect.get(cdp, key, cdp);
        return key === "send" ? send : typeof value === "function" ? value.bind(cdp) : value;
      },
    });
    const router = new SessionCdpRouter(line);
    router.registerSession(claims.sessionId, targetId, async (id) => id === targetId, "/files");
    await router.setHomeAddresses({
      origins: [],
      loopbackPorts: [],
      accountOrigins: [`https://${account}`],
    });
    const { sessionId } = (await router.send(claims.sessionId, {
      method: "Target.attachToTarget",
      parameters: { targetId, flatten: true },
    })) as { sessionId: string };
    const events: unknown[] = [];
    router.onEvent(claims.sessionId, (event) => events.push(event));
    const act = (method: string, parameters = {}) =>
      router.send(claims.sessionId, { method, parameters, sessionId });
    const clear = () => router.send(claims.sessionId, { method: "Storage.clearCookies" });
    return { router, act, clear, events };
  };
  await signIn();
  return { agent, jar, page, sent, signIn };
}

const planted = { name, value: "agent", secure: true };
const ways = [
  ["Network.setCookie", { ...planted, url: `https://${account}:8443/` }],
  ["Network.setCookies", { cookies: [{ ...planted, url: `https://${account}:8443/` }] }],
  ["Storage.setCookies", { cookies: [{ ...planted, url: `https://${account}:8443/` }] }],
  ["Network.setCookie", { ...planted, url: "https://opensteer.test/", domain: ".opensteer.test" }],
  ["Storage.setCookies", { cookies: [{ ...planted, domain: `%61${account.slice(1)}` }] }],
  ["Storage.setCookies", { cookies: [{ ...planted, domain: "accounts\u3002opensteer.test" }] }],
  ["Network.setCookie", { ...planted, domain: `${account}:8443` }],
  ["Storage.clearDataForOrigin", { origin: `http://${account}`, storageTypes: "cookies" }],
  ["Storage.clearDataForOrigin", { origin: `https://${account}:8443`, storageTypes: "all" }],
  ["Storage.clearDataForStorageKey", { storageKey: `http://${account}/`, storageTypes: "cookies" }],
  ["Network.deleteCookies", { name, url: `http://${account}/` }],
  ["Network.deleteCookies", { name, url: `https://${account}:8443/` }],
] as const;

it("is changed by no other address of its host or a domain above", async () => {
  const { agent, page, sent, signIn } = await open();
  const { router, act } = await agent();
  const past = await page.cdp();
  for (const [method, parameters] of ways) {
    const way = `${method} ${JSON.stringify(parameters)}`;
    await past.send(method, parameters);
    expect(await sent(), `without the router: ${way}`).not.toEqual(["person"]);
    await past.send("Storage.clearCookies");
    await signIn();
    await expect(act(method, parameters), way).rejects.toThrow("That page is not available here.");
    expect(await sent(), way).toEqual(["person"]);
  }
  await router.close();
});

it("goes with no request an agent holds, whichever port of its host is asked", async () => {
  const { agent, page } = await open("None");
  const { router, act, events } = await agent();
  const past = await page.cdp();
  const heard: unknown[] = [];
  past.on("Fetch.requestPaused", (event) => heard.push(event));
  const ask = { patterns: [{ urlPattern: `*${account}*` }] };
  const fetching = `fetch("https://${account}:8443/x", { mode: "no-cors", credentials: "include" }).catch(() => 0); 1`;
  // The same without the router, as the measure: a request nobody has to answer.
  await past.send("Fetch.enable", ask);
  await past.send("Runtime.evaluate", { expression: fetching });
  await vi.waitFor(() => expect(JSON.stringify(heard)).toContain(`${name}=person`));
  await past.send("Fetch.disable");
  await act("Network.enable");
  await act("Fetch.enable", ask);
  await act("Runtime.evaluate", { expression: fetching });
  await act("Runtime.evaluate", {
    expression: `fetch("/after").catch(() => 0)`,
    awaitPromise: true,
  });
  expect(JSON.stringify(events)).toContain("/after");
  expect(JSON.stringify(events)).not.toContain(`${name}=person`);
  expect(JSON.stringify(events)).not.toContain(":8443");
  for (const url of [`https://${account}:8443/`, `http://${account}/`])
    await expect(act("Page.navigate", { url }), url).rejects.toThrow(
      "That page is not available here.",
    );
  await router.close();
});

it("is read from no answer a request went on to, and changed by no request guessed", async () => {
  const seen: string[] = [];
  const server = createServer((request, response) => {
    if (request.url === "/bounce") {
      response.writeHead(302, { location: `http://${account}:${port}/session` }).end();
      return;
    }
    seen.push(`${request.headers.host} ${request.url}`);
    response.end(request.url === "/session" ? "the person's own" : "<title>Site</title>");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  onTestFinished(() => void server.close());
  const { port } = server.address() as AddressInfo;
  const { agent, page } = await open("Lax", [`--host-resolver-rules=MAP *.test 127.0.0.1`]);
  const past = await page.cdp();
  await past.send("Page.navigate", { url: `http://site.opensteer.test:${port}/` });
  await vi.waitFor(() => expect(page.url()).toContain("site.opensteer.test"));
  const { router, act, events } = await agent();
  await act("Network.enable");
  await act("Fetch.enable", { patterns: [{ urlPattern: "*/probe*" }] });
  const ask = (path: string, awaitPromise: boolean) =>
    act("Runtime.evaluate", {
      expression: `fetch("${path}", { mode: "no-cors", credentials: "include" }).then((r) => r.blob()).then(() => 1, () => 0)`,
      awaitPromise,
    });
  const all = () => events as { method: string; parameters: Record<string, unknown> }[];
  await ask("/bounce", true);
  expect(seen.join()).toContain("/session");
  await ask("/after", true);
  expect(JSON.stringify(all())).toContain("/after");
  const { requestId } = all().find((event) =>
    JSON.stringify(event).includes("/bounce"),
  )!.parameters;
  await expect(act("Network.getResponseBody", { requestId })).rejects.toThrow(
    "That request is not available here.",
  );
  await ask("/probe", false);
  await vi.waitFor(() =>
    expect(all().map(({ method }) => method)).toContain("Fetch.requestPaused"),
  );
  const held = all().find(({ method }) => method === "Fetch.requestPaused")!.parameters.requestId;
  const next = String(held).replace(/\d+/u, (number) => String(Number(number) + 1));
  await expect(act("Fetch.fulfillRequest", { requestId: next, responseCode: 200 })).rejects.toThrow(
    "That request is not available here.",
  );
  await act("Fetch.fulfillRequest", { requestId: held, responseCode: 200 });
  await router.close();
});

it("is there whenever a clearing breaks off, and after a whole one", async () => {
  const { agent, jar, page, sent, signIn } = await open();
  for (const commands of [0, 1, 2]) {
    const { router, clear } = await agent(commands);
    await clear().catch(() => undefined);
    await router.close();
    expect(await sent(), `broken after ${commands}`).toEqual(["person"]);
    await signIn();
  }
  const { router, clear } = await agent();
  expect(await jar()).toHaveLength(301);
  // One without a name goes too. One the browser stores but can't name again is told.
  const person = await page.cdp();
  await person.send("Storage.setCookies", {
    cookies: [{ name: "", value: "x", url: "https://shop.test/", secure: true }],
  });
  await clear();
  expect((await jar()).map(({ value }) => value)).toEqual(["person"]);
  await person.send("Runtime.evaluate", { expression: `document.cookie = "odd=1; path=/a b"` });
  expect(await jar()).toHaveLength(2);
  await expect(clear()).rejects.toThrow("Some cookies could not be cleared.");
  expect(await sent()).toEqual(["person"]);
  await router.close();
});
