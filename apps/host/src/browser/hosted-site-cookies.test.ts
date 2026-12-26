import { once } from "node:events";
import type { BrowserCookie } from "@opensteer/browser-profile/cookies";
import { isRaisedBeforeEffect, OpensteerError } from "@opensteer/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import { OperationOutcomeUnknown } from "../agent-work/agent-work-service.js";
import { BrowserConnectionLost, HostedCdp } from "./hosted-cdp.js";

const unknownWords = "The sign-in may have been applied. Check the page before trying again.";

function cookie(overrides: Partial<BrowserCookie> = {}): BrowserCookie {
  return {
    domain: "app.example.com",
    expires: -1,
    httpOnly: true,
    name: "sid",
    path: "/",
    sameSite: "Lax",
    secure: true,
    value: "secret-cookie-value-999",
    ...overrides,
  };
}

function guestTab(id: string, url: string, contextId = "") {
  return {
    id,
    targetId: `T-${id}`,
    url,
    title: id,
    openerId: null,
    contextId,
  };
}

interface MockMessage {
  readonly id: number;
  readonly method: string;
  readonly params?: Record<string, unknown>;
  readonly sessionId?: string;
}

describe("HostedCdp.applySiteCookies", () => {
  const servers: WebSocketServer[] = [];

  afterEach(async () => {
    for (const server of servers.splice(0)) {
      for (const client of server.clients) client.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  async function startMockGuest(
    handle: (
      msg: MockMessage,
      socket: import("ws").WebSocket,
      reply: (result: unknown) => void,
      fail: (code: number, message: string) => void,
    ) => void,
  ) {
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    servers.push(server);
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No mock port");
    const received: MockMessage[] = [];
    const closed = Promise.withResolvers<void>();
    server.on("connection", (socket) => {
      socket.on("close", () => closed.resolve());
      socket.on("message", (raw) => {
        const msg = JSON.parse(raw.toString()) as MockMessage;
        received.push(msg);
        const reply = (result: unknown) => {
          if (socket.readyState === 1) {
            socket.send(
              JSON.stringify({
                id: msg.id,
                result,
                ...(msg.sessionId ? { sessionId: msg.sessionId } : {}),
              }),
            );
          }
        };
        const fail = (code: number, message: string) => {
          if (socket.readyState === 1) {
            socket.send(
              JSON.stringify({
                id: msg.id,
                error: { code, message },
                ...(msg.sessionId ? { sessionId: msg.sessionId } : {}),
              }),
            );
          }
        };
        handle(msg, socket, reply, fail);
      });
    });
    return { url: `ws://127.0.0.1:${address.port}`, received, closed: closed.promise };
  }

  function makeCdp(url: string, stillOpen: () => boolean = () => true) {
    return new HostedCdp({
      grant: async () => url,
      authorize: async () => {
        if (!stillOpen()) throw new BrowserConnectionLost("Cloud browser closed.");
      },
      onEvent: () => {},
      targets: async () => {},
    });
  }

  it("replaces site cookies, keeps other sites, flushes via Storage.clearDataForOrigin on a default-context web tab, and closes the socket", async () => {
    const live = [
      {
        domain: "app.example.com",
        expires: -1,
        httpOnly: true,
        name: "stale",
        path: "/",
        sameSite: "Lax",
        secure: true,
        value: "old-val",
      },
      {
        domain: "other.test",
        expires: -1,
        httpOnly: true,
        name: "keep",
        path: "/",
        sameSite: "Lax",
        secure: true,
        value: "untouched",
      },
    ];
    const guest = await startMockGuest((msg, _socket, reply) => {
      if (msg.method === "Opensteer.tabs") {
        return reply({
          tabs: [
            guestTab("c1", "chrome://settings/"),
            guestTab("o1", "https://own.example/", "C9"),
            guestTab("w1", "https://app.example.com/login"),
          ],
        });
      }
      if (msg.method === "Storage.getCookies") return reply({ cookies: live });
      if (msg.method === "Target.attachToTarget") return reply({ sessionId: "flush-sess-1" });
      return reply({});
    });

    const outcome = await makeCdp(guest.url).applySiteCookies(
      "https://example.com",
      [cookie()],
      unknownWords,
    );

    expect(outcome).toBe("applied");
    await guest.closed;

    const cookieFlow = guest.received
      .map((m) => m.method)
      .filter((m) => m !== "Target.setDiscoverTargets" && m !== "Opensteer.tabs");
    expect(cookieFlow).toEqual([
      "Storage.getCookies",
      "Target.attachToTarget",
      "Storage.setCookies",
      "Storage.clearDataForOrigin",
      "Target.detachFromTarget",
    ]);

    const attach = guest.received.find((m) => m.method === "Target.attachToTarget");
    expect(attach?.params).toEqual({ targetId: "T-w1", flatten: true });

    const setCall = guest.received.find((m) => m.method === "Storage.setCookies");
    const written = (setCall?.params?.cookies ?? []) as Array<{
      name: string;
      domain: string;
      expires?: number;
      value: string;
    }>;
    expect(written).toHaveLength(2);
    expect(written.find((c) => c.name === "stale")?.expires).toBe(1);
    expect(written.find((c) => c.name === "sid")?.value).toBe("secret-cookie-value-999");
    expect(written.some((c) => c.name === "keep")).toBe(false);

    const flush = guest.received.find((m) => m.method === "Storage.clearDataForOrigin");
    expect(flush?.sessionId).toBe("flush-sess-1");
    expect(flush?.params?.storageTypes).toBe("cookies");
    expect(String(flush?.params?.origin)).toMatch(/^https:\/\/[0-9a-f-]{36}\.invalid$/u);
  });

  it("succeeds before the first web tab is open by skipping the explicit flush", async () => {
    const guest = await startMockGuest((msg, _socket, reply) => {
      if (msg.method === "Opensteer.tabs") {
        return reply({
          tabs: [
            guestTab("c1", "chrome://settings/"),
            guestTab("o1", "https://own.example/", "C9"),
          ],
        });
      }
      if (msg.method === "Storage.getCookies") return reply({ cookies: [] });
      return reply({});
    });

    const outcome = await makeCdp(guest.url).applySiteCookies(
      "https://example.com",
      [cookie()],
      unknownWords,
    );

    expect(outcome).toBe("applied");
    await guest.closed;
    expect(guest.received.some((m) => m.method === "Storage.setCookies")).toBe(true);
    expect(guest.received.some((m) => m.method === "Storage.clearDataForOrigin")).toBe(false);
    expect(guest.received.some((m) => m.method === "Target.createTarget")).toBe(false);
  });

  it("skips Storage.setCookies and flush when the replacement batch is empty", async () => {
    const guest = await startMockGuest((msg, _socket, reply) => {
      if (msg.method === "Opensteer.tabs") return reply({ tabs: [] });
      if (msg.method === "Storage.getCookies") return reply({ cookies: [] });
      return reply({});
    });

    const outcome = await makeCdp(guest.url).applySiteCookies(
      "https://example.com",
      [],
      unknownWords,
    );

    expect(outcome).toBe("applied");
    expect(guest.received.some((m) => m.method === "Storage.setCookies")).toBe(false);
  });

  it("returns runtime-outdated when an older cloud browser refuses Storage.getCookies (-32601)", async () => {
    const guest = await startMockGuest((msg, _socket, reply, fail) => {
      if (msg.method === "Opensteer.tabs") return reply({ tabs: [] });
      if (msg.method === "Storage.getCookies") {
        return fail(
          -32601,
          "Storage.getCookies without a browser context of your own is for every sign-in the person has.",
        );
      }
      return reply({});
    });

    const outcome = await makeCdp(guest.url).applySiteCookies(
      "https://example.com",
      [cookie()],
      unknownWords,
    );

    expect(outcome).toBe("runtime-outdated");
    expect(guest.received.some((m) => m.method === "Storage.setCookies")).toBe(false);
  });

  it("returns runtime-outdated if Storage.setCookies is synchronously refused (-32601) before running", async () => {
    const guest = await startMockGuest((msg, _socket, reply, fail) => {
      if (msg.method === "Opensteer.tabs")
        return reply({ tabs: [guestTab("w1", "https://app.example.com/")] });
      if (msg.method === "Storage.getCookies") return reply({ cookies: [] });
      if (msg.method === "Target.attachToTarget") return reply({ sessionId: "s1" });
      if (msg.method === "Storage.setCookies") return fail(-32601, "Storage.setCookies refused.");
      return reply({});
    });

    const outcome = await makeCdp(guest.url).applySiteCookies(
      "https://example.com",
      [cookie()],
      unknownWords,
    );

    expect(outcome).toBe("runtime-outdated");
  });

  it("throws OperationOutcomeUnknown when socket drops after Storage.setCookies crosses the wire", async () => {
    const guest = await startMockGuest((msg, socket, reply) => {
      if (msg.method === "Opensteer.tabs")
        return reply({ tabs: [guestTab("w1", "https://app.example.com/")] });
      if (msg.method === "Storage.getCookies") return reply({ cookies: [] });
      if (msg.method === "Target.attachToTarget") return reply({ sessionId: "s1" });
      if (msg.method === "Storage.setCookies") {
        socket.terminate();
        return;
      }
      return reply({});
    });

    const err = await makeCdp(guest.url)
      .applySiteCookies("https://example.com", [cookie()], unknownWords)
      .catch((error: unknown) => error);

    expect(err).toBeInstanceOf(OperationOutcomeUnknown);
    expect((err as Error).message).toBe(unknownWords);
    expect((err as Error).message).not.toContain("secret-cookie-value-999");
  });

  it("throws OperationOutcomeUnknown when Storage.setCookies times out after crossing the wire", async () => {
    const guest = await startMockGuest((msg, _socket, reply) => {
      if (msg.method === "Opensteer.tabs")
        return reply({ tabs: [guestTab("w1", "https://app.example.com/")] });
      if (msg.method === "Storage.getCookies") return reply({ cookies: [] });
      if (msg.method === "Target.attachToTarget") return reply({ sessionId: "s1" });
      if (msg.method === "Storage.setCookies") return;
      return reply({});
    });

    await expect(
      makeCdp(guest.url).applySiteCookies("https://example.com", [cookie()], unknownWords, 120),
    ).rejects.toBeInstanceOf(OperationOutcomeUnknown);
  });

  it("throws OperationOutcomeUnknown (never runtime-outdated) when flush fails after Storage.setCookies succeeded", async () => {
    const guest = await startMockGuest((msg, _socket, reply, fail) => {
      if (msg.method === "Opensteer.tabs")
        return reply({ tabs: [guestTab("w1", "https://app.example.com/")] });
      if (msg.method === "Storage.getCookies") return reply({ cookies: [] });
      if (msg.method === "Target.attachToTarget") return reply({ sessionId: "s1" });
      if (msg.method === "Storage.setCookies") return reply({});
      if (msg.method === "Storage.clearDataForOrigin") return fail(-32601, "refused during flush");
      return reply({});
    });

    await expect(
      makeCdp(guest.url).applySiteCookies("https://example.com", [cookie()], unknownWords),
    ).rejects.toBeInstanceOf(OperationOutcomeUnknown);
  });

  it("rejects with BrowserConnectionLost (not OperationOutcomeUnknown) when socket drops before Storage.setCookies", async () => {
    const guest = await startMockGuest((msg, socket, reply) => {
      if (msg.method === "Opensteer.tabs") return reply({ tabs: [] });
      if (msg.method === "Storage.getCookies") {
        socket.terminate();
        return;
      }
      return reply({});
    });

    const err = await makeCdp(guest.url)
      .applySiteCookies("https://example.com", [cookie()], unknownWords)
      .catch((error: unknown) => error);

    expect(err).toBeInstanceOf(BrowserConnectionLost);
    expect(err).not.toBeInstanceOf(OperationOutcomeUnknown);
  });

  it("times out cleanly during setup when the socket opens and answers nothing, closes it, and lets the next copy succeed", async () => {
    let connections = 0;
    const closedFirst = Promise.withResolvers<void>();
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    servers.push(server);
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No mock port");
    const url = `ws://127.0.0.1:${address.port}`;
    server.on("connection", (socket) => {
      const conn = ++connections;
      if (conn === 1) {
        socket.on("close", () => closedFirst.resolve());
        // Open the socket and answer nothing (stalls Target.setDiscoverTargets / Opensteer.tabs).
        return;
      }
      socket.on("message", (raw) => {
        const msg = JSON.parse(raw.toString()) as MockMessage;
        const reply = (result: unknown) =>
          socket.send(
            JSON.stringify({
              id: msg.id,
              result,
              ...(msg.sessionId ? { sessionId: msg.sessionId } : {}),
            }),
          );
        if (msg.method === "Opensteer.tabs")
          return reply({ tabs: [guestTab("w1", "https://app.example.com/")] });
        if (msg.method === "Storage.getCookies") return reply({ cookies: [] });
        if (msg.method === "Target.attachToTarget") return reply({ sessionId: "s2" });
        return reply({});
      });
    });

    const err = await makeCdp(url)
      .applySiteCookies("https://example.com", [cookie()], unknownWords, 120)
      .catch((error: unknown) => error);

    expect(err).toBeInstanceOf(OpensteerError);
    expect(err).not.toBeInstanceOf(OperationOutcomeUnknown);
    expect(err).toMatchObject({ code: "timeout", retryable: true });
    await closedFirst.promise;

    const second = await makeCdp(url).applySiteCookies(
      "https://example.com",
      [cookie()],
      unknownWords,
    );
    expect(second).toBe("applied");
    expect(connections).toBe(2);
  });

  it("lets go of a browser that never answers the way to a site's storage, so the next copy starts", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const silent = await startMockGuest(() => undefined);
      const run = vi.fn(async () => undefined);
      const lent = makeCdp(silent.url)
        .withStorage(run)
        .catch((error: unknown) => error);
      await vi.waitFor(() => expect(silent.received).toHaveLength(1));
      await vi.advanceTimersByTimeAsync(60_000);
      expect(await lent).toBeInstanceOf(BrowserConnectionLost);
      expect(run).not.toHaveBeenCalled();
      await silent.closed;
    } finally {
      vi.useRealTimers();
    }
  });

  it("times out cleanly before Storage.setCookies when Opensteer.tabs or Storage.getCookies stalls, or when grant hangs", async () => {
    const stalledTabs = await startMockGuest((msg, _socket, reply) => {
      if (msg.method === "Target.setDiscoverTargets") return reply({});
      // Stall Opensteer.tabs.
    });
    const tabsErr = await makeCdp(stalledTabs.url)
      .applySiteCookies("https://example.com", [cookie()], unknownWords, 120)
      .catch((error: unknown) => error);
    expect(tabsErr).toBeInstanceOf(OpensteerError);
    expect(tabsErr).not.toBeInstanceOf(OperationOutcomeUnknown);
    expect(tabsErr).toMatchObject({ code: "timeout", retryable: true });
    await stalledTabs.closed;

    const stalledGet = await startMockGuest((msg, _socket, reply) => {
      if (msg.method === "Target.setDiscoverTargets") return reply({});
      if (msg.method === "Opensteer.tabs") return reply({ tabs: [] });
      // Stall Storage.getCookies (still before Storage.setCookies).
    });
    const getErr = await makeCdp(stalledGet.url)
      .applySiteCookies("https://example.com", [cookie()], unknownWords, 120)
      .catch((error: unknown) => error);
    expect(getErr).toBeInstanceOf(OpensteerError);
    expect(getErr).not.toBeInstanceOf(OperationOutcomeUnknown);
    expect(getErr).toMatchObject({ code: "timeout", retryable: true });
    await stalledGet.closed;

    let grantAborted = false;
    const hangingGrant = new HostedCdp({
      grant: (signal) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener(
            "abort",
            () => {
              grantAborted = true;
              reject(signal.reason);
            },
            { once: true },
          );
        }),
      authorize: async () => {},
      onEvent: () => {},
      targets: async () => {},
    });
    const grantErr = await hangingGrant
      .applySiteCookies("https://example.com", [cookie()], unknownWords, 120)
      .catch((error: unknown) => error);
    expect(grantAborted).toBe(true);
    expect(grantErr).toBeInstanceOf(OpensteerError);
    expect(grantErr).not.toBeInstanceOf(OperationOutcomeUnknown);
    expect(grantErr).toMatchObject({ code: "timeout", retryable: true });
  });

  it("rejects out-of-scope cookies before calling grant", async () => {
    let granted = false;
    const cdp = new HostedCdp({
      grant: async () => {
        granted = true;
        return "ws://127.0.0.1:1";
      },
      authorize: async () => {},
      onEvent: () => {},
      targets: async () => {},
    });
    await expect(
      cdp.applySiteCookies(
        "https://example.com",
        [cookie({ domain: "other.example" })],
        unknownWords,
      ),
    ).rejects.toThrow(/outside the requested site/u);
    expect(granted).toBe(false);
  });

  it("reads the cookie jar and applies a 3,000-cookie transfer in 500-cookie chunks with one flush", async () => {
    const entries = Array.from({ length: 30 }, (_, siteIdx) => {
      const domain = `site-${siteIdx}.example`;
      return {
        site: `https://${domain}`,
        cookies: Array.from({ length: 100 }, (_, cookieIdx) =>
          cookie({ domain, name: `c_${cookieIdx}`, value: `v_${siteIdx}_${cookieIdx}` }),
        ),
      };
    });
    const setChunks: number[] = [];
    let flushes = 0;
    const guest = await startMockGuest((msg, _socket, reply) => {
      if (msg.method === "Target.setDiscoverTargets") return reply({});
      if (msg.method === "Opensteer.tabs")
        return reply({ tabs: [guestTab("w1", "https://site-0.example/")] });
      if (msg.method === "Storage.getCookies")
        return reply({
          cookies: [
            {
              domain: "site-0.example",
              expires: -1,
              httpOnly: true,
              name: "stale_on_target",
              path: "/",
              sameSite: "Lax",
              secure: true,
              value: "old",
            },
          ],
        });
      if (msg.method === "Target.attachToTarget") return reply({ sessionId: "flush-s1" });
      if (msg.method === "Storage.setCookies") {
        setChunks.push(Array.isArray(msg.params?.cookies) ? msg.params.cookies.length : 0);
        return reply({});
      }
      if (msg.method === "Storage.clearDataForOrigin") {
        flushes++;
        return reply({});
      }
      return reply({});
    });

    const readJar = await makeCdp(guest.url).readCookies();
    expect(readJar).toHaveLength(1);
    expect(readJar[0]).toMatchObject({ domain: "site-0.example", name: "stale_on_target" });

    const applied = await makeCdp(guest.url).applySitesCookies(entries, unknownWords);
    expect(applied).toEqual({ status: "applied", copied: 30, skipped: [] });
    // 3,000 source cookies + 1 deletion for stale_on_target = 3,001 across 7 site-aligned chunks.
    expect(setChunks).toEqual([401, 500, 500, 500, 500, 500, 100]);
    expect(flushes).toBe(1);
  });

  it("settles mid-transfer disconnect between chunks as OperationOutcomeUnknown and lets a second copy succeed", async () => {
    const entries = Array.from({ length: 12 }, (_, siteIdx) => {
      const domain = `chunk-${siteIdx}.example`;
      return {
        site: `https://${domain}`,
        cookies: Array.from({ length: 50 }, (_, cookieIdx) =>
          cookie({ domain, name: `k_${cookieIdx}`, value: `val_${siteIdx}_${cookieIdx}` }),
        ),
      };
    });
    let dropSecondChunk = true;
    let chunkCount = 0;
    const written = new Map<string, string>();
    const guest = await startMockGuest((msg, socket, reply) => {
      if (msg.method === "Target.setDiscoverTargets") return reply({});
      if (msg.method === "Opensteer.tabs")
        return reply({ tabs: [guestTab("w1", "https://chunk-0.example/")] });
      if (msg.method === "Storage.getCookies") return reply({ cookies: [] });
      if (msg.method === "Target.attachToTarget") return reply({ sessionId: "flush-s2" });
      if (msg.method === "Storage.setCookies") {
        chunkCount++;
        if (dropSecondChunk && chunkCount === 2) {
          dropSecondChunk = false;
          socket.terminate();
          return;
        }
        for (const c of (msg.params?.cookies ?? []) as Array<{
          domain?: string;
          url?: string;
          name: string;
          value: string;
        }>) {
          written.set(`${c.domain ?? c.url}:${c.name}`, c.value);
        }
        return reply({});
      }
      return reply({});
    });

    const dropErr = await makeCdp(guest.url)
      .applySitesCookies(entries, unknownWords)
      .catch((error: unknown) => error);
    expect(dropErr).toBeInstanceOf(OperationOutcomeUnknown);
    expect(isRaisedBeforeEffect(dropErr)).toBe(false);

    expect(await makeCdp(guest.url).applySitesCookies(entries, unknownWords)).toEqual({
      status: "applied",
      copied: 12,
      skipped: [],
    });
    expect(written.size).toBe(600);
  });

  it("skips one bad site in applySitesCookies without losing valid sites and marks pre-write errors as raisedBeforeEffect", async () => {
    const writtenDomains: string[] = [];
    const guest = await startMockGuest((msg, _socket, reply) => {
      if (msg.method === "Target.setDiscoverTargets") return reply({});
      if (msg.method === "Opensteer.tabs")
        return reply({ tabs: [guestTab("w1", "https://good.example/")] });
      if (msg.method === "Storage.getCookies") return reply({ cookies: [] });
      if (msg.method === "Target.attachToTarget") return reply({ sessionId: "flush-s3" });
      if (msg.method === "Storage.setCookies") {
        for (const c of (msg.params?.cookies ?? []) as Array<{ domain?: string; url?: string }>) {
          writtenDomains.push(c.domain ?? c.url ?? "");
        }
        return reply({});
      }
      return reply({});
    });

    const result = await makeCdp(guest.url).applySitesCookies(
      [
        { site: "https://bad.example", cookies: [cookie({ domain: "other.example" })] },
        { site: "https://good.example", cookies: [cookie({ domain: "good.example" })] },
      ],
      unknownWords,
    );
    expect(result).toEqual({
      status: "applied",
      copied: 1,
      skipped: [{ site: "https://bad.example", reason: "unsupported" }],
    });
    expect(writtenDomains).toEqual(["https://good.example/"]);

    const preWriteDrop = await startMockGuest((msg, socket, reply) => {
      if (msg.method === "Target.setDiscoverTargets") return reply({});
      if (msg.method === "Opensteer.tabs") return reply({ tabs: [] });
      if (msg.method === "Storage.getCookies") {
        socket.terminate();
        return;
      }
      return reply({});
    });
    const readErr = await makeCdp(preWriteDrop.url)
      .readCookies()
      .catch((error: unknown) => error);
    expect(isRaisedBeforeEffect(readErr)).toBe(true);

    const writePreErr = await makeCdp(preWriteDrop.url)
      .applySitesCookies(
        [{ site: "https://good.example", cookies: [cookie({ domain: "good.example" })] }],
        unknownWords,
      )
      .catch((error: unknown) => error);
    expect(isRaisedBeforeEffect(writePreErr)).toBe(true);
  });

  it("falls back site-by-site when a multi-site Storage.setCookies batch hits a synchronous CDP cookie error and reports how many sites copied before a disconnect", async () => {
    const writtenDomains: string[] = [];
    let batchCalls = 0;
    const guest = await startMockGuest((msg, _socket, reply, fail) => {
      if (msg.method === "Target.setDiscoverTargets") return reply({});
      if (msg.method === "Opensteer.tabs")
        return reply({ tabs: [guestTab("w1", "https://good1.example/")] });
      if (msg.method === "Storage.getCookies") return reply({ cookies: [] });
      if (msg.method === "Target.attachToTarget") return reply({ sessionId: "flush-s4" });
      if (msg.method === "Storage.setCookies") {
        batchCalls++;
        const cookies = (msg.params?.cookies ?? []) as Array<{ domain?: string; url?: string }>;
        if (cookies.some((c) => `${c.domain ?? ""}${c.url ?? ""}`.includes("reject-cdp.example"))) {
          return fail(-32000, "Failed to set cookie.");
        }
        for (const c of cookies) writtenDomains.push(c.domain ?? c.url ?? "");
        return reply({});
      }
      return reply({});
    });

    const result = await makeCdp(guest.url).applySitesCookies(
      [
        { site: "https://good1.example", cookies: [cookie({ domain: "good1.example" })] },
        { site: "https://reject-cdp.example", cookies: [cookie({ domain: "reject-cdp.example" })] },
        { site: "https://good2.example", cookies: [cookie({ domain: "good2.example" })] },
      ],
      unknownWords,
    );
    expect(result).toEqual({
      status: "applied",
      copied: 2,
      skipped: [{ site: "https://reject-cdp.example", reason: "unsupported" }],
    });
    expect(batchCalls).toBe(4);
    expect(writtenDomains).toEqual(["https://good1.example/", "https://good2.example/"]);

    // Mid-transfer disconnect after earlier sites succeeded reports how many sites were copied before.
    const dropAfterOne = await startMockGuest((msg, socket, reply) => {
      if (msg.method === "Target.setDiscoverTargets") return reply({});
      if (msg.method === "Opensteer.tabs") return reply({ tabs: [] });
      if (msg.method === "Storage.getCookies") return reply({ cookies: [] });
      if (msg.method === "Storage.setCookies") {
        const cookies = (msg.params?.cookies ?? []) as Array<{ domain?: string; url?: string }>;
        if (cookies.some((c) => `${c.domain ?? ""}${c.url ?? ""}`.includes("second.example"))) {
          socket.terminate();
          return;
        }
        return reply({});
      }
      return reply({});
    });
    const bigVal = "z".repeat(400 * 1_024);
    const err = await makeCdp(dropAfterOne.url)
      .applySitesCookies(
        [
          {
            site: "https://first.example",
            cookies: [cookie({ domain: "first.example", value: bigVal })],
          },
          {
            site: "https://second.example",
            cookies: [cookie({ domain: "second.example", value: bigVal })],
          },
        ],
        unknownWords,
      )
      .catch((caught: unknown) => caught);
    expect(err).toBeInstanceOf(OperationOutcomeUnknown);
    expect((err as Error).message).toContain("1 site");
  });

  it("reads a cloud cookie jar larger than 8 MiB when maxPayload is raised and keeps Storage.setCookies chunks under 1 MiB", async () => {
    const bigVal = "x".repeat(32 * 1_024);
    const largeJar = Array.from({ length: 300 }, (_, i) => ({
      domain: `huge-${i % 30}.example`,
      expires: -1,
      httpOnly: true,
      name: `c_${i}`,
      path: "/",
      sameSite: "Lax",
      secure: true,
      value: bigVal,
    }));
    const chunkBytes: number[] = [];
    const guest = await startMockGuest((msg, _socket, reply) => {
      if (msg.method === "Target.setDiscoverTargets") return reply({});
      if (msg.method === "Opensteer.tabs") return reply({ tabs: [] });
      if (msg.method === "Storage.getCookies") return reply({ cookies: largeJar });
      if (msg.method === "Storage.setCookies") {
        chunkBytes.push(Buffer.byteLength(JSON.stringify(msg)));
        return reply({});
      }
      return reply({});
    });

    const cdp = new HostedCdp({
      grant: async () => guest.url,
      authorize: async () => {},
      onEvent: () => {},
      targets: async () => {},
      maxPayload: 64 * 1_024 * 1_024,
    } as never);
    const read = await cdp.readCookies();
    expect(read).toHaveLength(300);

    const applyCdp = new HostedCdp({
      grant: async () => guest.url,
      authorize: async () => {},
      onEvent: () => {},
      targets: async () => {},
      maxPayload: 64 * 1_024 * 1_024,
    } as never);
    const applied = await applyCdp.applySitesCookies(
      [
        {
          site: "https://huge-0.example",
          cookies: read.filter((c) => c.domain === "huge-0.example"),
        },
      ],
      unknownWords,
    );
    expect(applied).toEqual({ status: "applied", copied: 1, skipped: [] });
    expect(chunkBytes.length).toBeGreaterThan(0);
    for (const size of chunkBytes) expect(size).toBeLessThan(1 * 1_024 * 1_024);
  });
});
