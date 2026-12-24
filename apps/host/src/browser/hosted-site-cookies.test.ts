import { once } from "node:events";
import type { BrowserCookie } from "@opensteer/browser-profile/cookies";
import { OpensteerError } from "@opensteer/core";
import { afterEach, describe, expect, it } from "vitest";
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
});
