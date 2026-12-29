import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { homeElsewhereText } from "@opensteer/shared/homeAddress";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startFollowSession } from "./chromium.test-support.js";

/** A server that records every request it is sent, and answers each with a page. */
async function listen(
  handle: (request: IncomingMessage) => {
    type?: string;
    body: string;
    status?: number;
    location?: string;
  },
  delay = 0,
) {
  const hits: string[] = [];
  const server: Server = createServer((request, response) => {
    hits.push(request.url ?? "");
    const answer = handle(request);
    const send = () => {
      response.writeHead(answer.status ?? 200, {
        "content-type": answer.type ?? "text/html",
        ...(answer.location ? { location: answer.location } : {}),
        "cache-control": "no-store",
      });
      response.end(answer.body);
    };
    if (delay) setTimeout(send, delay);
    else send();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    hits,
    port,
    origin: `http://127.0.0.1:${port}`,
    close: () => {
      server.closeAllConnections();
      return new Promise((r) => server.close(r));
    },
  };
}

const closing: (() => unknown)[] = [];
afterEach(async () => {
  while (closing.length) await closing.pop()!();
});

describe("no page of a browser the Home owns loads one of the Home's addresses, for anyone (G1)", () => {
  it("refuses every way there, a page's, a popup's, a frame's, a worker's, a service worker's and a redirect's, and keeps other sites", async () => {
    const home = await listen(() => ({ body: "<p>Sign in to your Home</p>" }));
    closing.push(home.close);
    const homeUrl = `${home.origin}/settings`;
    // Each page of the site tries the Home, then tells its own site it has finished trying.
    const site = await listen((request) => {
      const url = request.url ?? "/";
      const home = JSON.stringify(homeUrl);
      if (url === "/popup")
        return {
          body: `<script>window.open(${home}); setTimeout(() => fetch("/done-popup"), 1000);</script>`,
        };
      if (url === "/frame")
        return {
          body: `<iframe src=${home} onload="fetch('/done-frame')" onerror="fetch('/done-frame')"></iframe>`,
        };
      if (url === "/worker.js")
        return {
          type: "text/javascript",
          body: `fetch(${home}).finally(() => postMessage("tried")).catch(() => undefined);`,
        };
      if (url === "/worker")
        return {
          body: `<script>new Worker("/worker.js").onmessage = () => fetch("/done-worker");</script>`,
        };
      if (url === "/sw.js")
        return {
          type: "text/javascript",
          body: `self.addEventListener("activate", (e) => e.waitUntil(fetch(${home}, { credentials: "include" }).catch(() => undefined).then(() => fetch("/done-sw"))));`,
        };
      if (url === "/sw")
        return { body: `<script>navigator.serviceWorker.register("/sw.js")</script>` };
      if (url === "/redirect") return { status: 302, location: "/redirect-2", body: "" };
      if (url === "/redirect-2") return { status: 302, location: homeUrl, body: "" };
      return { body: "<p>A site</p>" };
    });
    closing.push(site.close);
    // A cold start: the Home's addresses arrive in the ticket, before the first page loads.
    const session = await startFollowSession({
      claims: { homeAddresses: { origins: [home.origin], loopbackPorts: [home.port] } },
    });
    const root = session.rootSurfaceId;
    const go = (url: string) =>
      session.read(root, `location.href = ${JSON.stringify(url)}; true`).catch(() => undefined);
    const told = (done: string) =>
      vi.waitFor(() => expect(site.hits.some((hit) => hit.startsWith(done))).toBe(true), {
        timeout: 15_000,
      });
    const showsWhereTheHomeOpens = () =>
      vi.waitFor(
        async () =>
          expect(
            String(await session.read(root, "document.body?.innerText ?? ''").catch(() => "")),
          ).toContain(homeElsewhereText),
        { timeout: 15_000 },
      );
    // The person's own page goes there itself: refused, and the tab says where the Home opens.
    await go(homeUrl);
    await showsWhereTheHomeOpens();
    // A redirect chain from another site, ending on the Home.
    await go(`${site.origin}/`);
    await vi.waitFor(async () =>
      expect(String(await session.read(root, "location.href"))).toBe(`${site.origin}/`),
    );
    await go(`${site.origin}/redirect`);
    await showsWhereTheHomeOpens();
    // A popup, a frame, a worker and a service worker of another site.
    for (const path of ["popup", "frame", "worker", "sw"]) {
      await go(`${site.origin}/${path}`);
      await told(`/done-${path}`);
    }
    // An agent's own navigation, through its page session.
    await go(`${site.origin}/`);
    await vi.waitFor(async () =>
      expect(String(await session.read(root, "location.href"))).toBe(`${site.origin}/`),
    );
    const attached = (await session.agent("Target.attachToTarget", {
      targetId: await session.browser.context.pages()[0]!.targetId(),
      flatten: true,
    })) as { sessionId?: string } | undefined;
    expect(attached?.sessionId).toBeTypeOf("string");
    await expect(
      session.agent("Page.navigate", { url: homeUrl }, attached!.sessionId),
    ).rejects.toThrow("That page is not available here.");
    // Not one request of all of these reached the Home.
    expect(home.hits).toEqual([]);
    // Another site, a dev server on another loopback port, still opens as before.
    await go(`${site.origin}/`);
    await vi.waitFor(async () =>
      expect(String(await session.read(root, "location.href"))).toBe(`${site.origin}/`),
    );
  }, 60_000);

  it("loads no app of a networked Home as an ordinary page: every name under its app host suffix", async () => {
    // The Home's app gateway, which would answer every name under the suffix.
    const gateway = await listen(() => ({ body: "<p>An app</p>" }));
    closing.push(gateway.close);
    const key = "abcdefghijklmnopqrstuvwxyz";
    const suffix = "cc-1234.apps.test";
    const app = `http://${key}.${suffix}:${gateway.port}/`;
    const site = await listen((request) => {
      const url = request.url ?? "/";
      if (url === "/frame")
        return {
          body: `<iframe src=${JSON.stringify(app)} onload="fetch('/done-frame')" onerror="fetch('/done-frame')"></iframe>`,
        };
      if (url === "/redirect") return { status: 302, location: app, body: "" };
      return { body: "<p>A site</p>" };
    });
    closing.push(site.close);
    const session = await startFollowSession({
      args: [`--host-resolver-rules=MAP *.${suffix} 127.0.0.1`],
      claims: {
        homeAddresses: {
          origins: [`https://${suffix}`],
          loopbackPorts: [],
          appHostSuffix: suffix,
        },
      },
    });
    const root = session.rootSurfaceId;
    const refused = () =>
      vi.waitFor(
        async () =>
          expect(
            String(await session.read(root, "document.body?.innerText ?? ''").catch(() => "")),
          ).toContain(homeElsewhereText),
        { timeout: 15_000 },
      );
    const go = (url: string) =>
      session.read(root, `location.href = ${JSON.stringify(url)}; true`).catch(() => undefined);
    for (const url of [app, `http://${key.toUpperCase()}.${suffix}.:${gateway.port}/x`]) {
      await go(url);
      await refused();
    }
    await go(`${site.origin}/redirect`);
    await refused();
    await go(`${site.origin}/frame`);
    await vi.waitFor(() => expect(site.hits).toContain("/done-frame"), { timeout: 15_000 });
    // An agent's own navigation, through its page session.
    await go(`${site.origin}/`);
    await vi.waitFor(async () =>
      expect(String(await session.read(root, "location.href"))).toBe(`${site.origin}/`),
    );
    const attached = (await session.agent("Target.attachToTarget", {
      targetId: await session.browser.context.pages()[0]!.targetId(),
      flatten: true,
    })) as { sessionId?: string } | undefined;
    await expect(session.agent("Page.navigate", { url: app }, attached!.sessionId)).rejects.toThrow(
      "That page is not available here.",
    );
    expect(gateway.hits).toEqual([]);
    // A server app's own loopback address, on its own port, is as reachable as any site.
    await go(`${site.origin}/`);
    await vi.waitFor(async () =>
      expect(String(await session.read(root, "location.href"))).toBe(`${site.origin}/`),
    );
  }, 60_000);

  it("refuses every spelling of the Home's own host: a trailing dot, another case (M3)", async () => {
    const home = await listen(() => ({ body: "<p>Sign in to your Home</p>" }));
    closing.push(home.close);
    // The Home's canonical origin is a name; the browser resolves it to this machine.
    const session = await startFollowSession({
      args: ["--host-resolver-rules=MAP home.test 127.0.0.1,MAP home.test. 127.0.0.1"],
      claims: {
        homeAddresses: { origins: [`http://home.test:${home.port}`], loopbackPorts: [] },
      },
    });
    const root = session.rootSurfaceId;
    for (const url of [
      `http://home.test.:${home.port}/settings`,
      `http://HOME.test:${home.port}/`,
      `http://user@home.test:${home.port}/`,
    ]) {
      await session
        .read(root, `location.href = ${JSON.stringify(url)}; true`)
        .catch(() => undefined);
      await vi.waitFor(
        async () =>
          expect(
            String(await session.read(root, "document.body?.innerText ?? ''").catch(() => "")),
          ).toContain(homeElsewhereText),
        { timeout: 15_000 },
      );
      await session.read(root, `location.href = "about:blank"; true`).catch(() => undefined);
    }
    expect(home.hits).toEqual([]);
  }, 60_000);
});

describe("a page of the person's own Account", () => {
  // Playwright's `detach` waits for the page unless patched, and a page under way does not answer:
  // an update without that line shows here, where the script below runs or the page never loads.
  it("loads for the person once the agent has left, with nothing the agent prepared", async () => {
    const account = await listen((request) => ({
      body: `<title>${request.url}</title><p>Let it in?</p>`,
    }));
    closing.push(account.close);
    const site = await listen((request) =>
      request.url === "/go"
        ? { status: 302, location: `${account.origin}/consent`, body: "" }
        : { body: "<p>A site</p>" },
    );
    closing.push(site.close);
    const session = await startFollowSession({
      claims: {
        homeAddresses: { origins: [], loopbackPorts: [], accountOrigins: [account.origin] },
      },
    });
    const root = session.rootSurfaceId;
    const at = (url: string) =>
      vi.waitFor(async () => expect(String(await session.read(root, "location.href"))).toBe(url), {
        timeout: 15_000,
      });
    await session.read(root, `location.href = "${site.origin}/"; true`).catch(() => undefined);
    await at(`${site.origin}/`);
    const targetId = await session.browser.context.pages()[0]!.targetId();
    const attach = async () =>
      (
        (await session.agent("Target.attachToTarget", { targetId, flatten: true })) as {
          sessionId: string;
        }
      ).sessionId;
    const [sessionId, second] = [await attach(), await attach()];
    const press = `if (location.port === "${account.port}") fetch("/pressed", { method: "POST" })`;
    await session.agent("Page.enable", {}, sessionId);
    for (const id of [sessionId, second]) {
      await session.agent("Page.addScriptToEvaluateOnNewDocument", { source: press }, id);
      await session.agent("Page.setBypassCSP", { enabled: true }, id);
    }
    await session
      .agent("Runtime.evaluate", { expression: `location.href = "/go"; 1` }, sessionId)
      .catch(() => undefined);
    await at(`${account.origin}/consent`);
    // Asked by the page itself after everything that was prepared for it would have run.
    await session.read(root, `fetch("/after").then(() => true)`);
    expect(account.hits.filter((hit) => hit !== "/favicon.ico")).toEqual(["/consent", "/after"]);
    for (const id of [sessionId, second])
      await expect(session.agent("Runtime.evaluate", { expression: press }, id)).rejects.toThrow();
  });

  // What the whole wait stands on: a page under way says nothing until it is there, although it
  // still shows the page before. A browser that answered at once would let an agent back in here.
  it("lets no agent back on the tab while the page is slowly on its way", async () => {
    const account = await listen(() => ({ body: "<title>Let it in?</title>" }), 1_200);
    closing.push(account.close);
    const site = await listen(() => ({ body: "<p>A site</p>" }));
    closing.push(site.close);
    const session = await startFollowSession({
      claims: {
        homeAddresses: { origins: [], loopbackPorts: [], accountOrigins: [account.origin] },
      },
    });
    const root = session.rootSurfaceId;
    const page = session.browser.context.pages()[0]!;
    const targetId = await page.targetId();
    const goes = (url: string) =>
      session.read(root, `location.href = ${JSON.stringify(url)}; true`).catch(() => undefined);
    await goes(`${site.origin}/`);
    await vi.waitFor(() => expect(page.url()).toBe(`${site.origin}/`), { timeout: 15_000 });
    await goes(`${account.origin}/consent`);
    await vi.waitFor(() => expect(account.hits).toContain("/consent"), { timeout: 15_000 });
    expect(page.url()).toBe(`${site.origin}/`);
    const attach = () =>
      session.agent("Target.attachToTarget", { targetId, flatten: true }) as Promise<{
        sessionId: string;
      }>;
    await expect(attach()).rejects.toThrow("That page is not available here.");
    await vi.waitFor(() => expect(page.url()).toBe(`${account.origin}/consent`), {
      timeout: 15_000,
    });
    await expect(attach()).rejects.toThrow("That page is not available here.");
    // The person leaves, and the tab is there for agents again.
    await goes(`${site.origin}/`);
    await vi.waitFor(async () => expect((await attach()).sessionId).toBeTypeOf("string"), {
      timeout: 15_000,
    });
  });
});
