import { createHostTransport } from "@opensteer/runner-client";
import {
  ignoreForeignTestRequest,
  probeTestServer,
} from "@opensteer/shared/test-support/serverProbes";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { createServer, request as httpRequest, type ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { setImmediate as nextTurn } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createId } from "@opensteer/core";
import { createBrowserSessionId } from "@opensteer/protocol";
import {
  acceptUpgrade,
  allClosed,
  connectionRefused,
  holdHttpConnections,
  holdRefusedConnection,
  holdUpgradedConnection,
  observeClose,
  settleWithin,
  webSocketUpgradeRequest,
  writeTransportCloseReport,
  type HeldConnection,
} from "@opensteer/shared/test-support/httpServer";
import WebSocket, { WebSocketServer } from "ws";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { BrowserCdpRelay } from "./browser-cdp-relay.js";
import {
  BrowserActionRequestSchema,
  BrowserActionResponseSchema,
} from "@opensteer/protocol/browser-actions";

import {
  browserAgentRequestMaxBytes,
  browserAgentResponseMaxBytes,
} from "@opensteer/protocol/browser-agent";

const servers: WebSocketServer[] = [];
const heldHosts: Array<() => void> = [];
const developmentTransport = {
  deploymentShape: {
    kind: "personal" as const,
  },
  mode: "development",
} as const;
const productionCloudTransport = {
  deploymentShape: {
    kind: "personal" as const,
  },
  mode: "production",
} as const;
const productionPersonalTransport = {
  deploymentShape: {
    kind: "personal" as const,
  },
  mode: "production",
} as const;

afterEach(async () => {
  for (const close of heldHosts.splice(0)) close();
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          for (const client of server.clients) client.terminate();
          server.close(() => resolve());
        }),
    ),
  );
});

describe("BrowserCdpRelay", () => {
  it("forwards only contract routes with bounded bodies and actionable Host refusals", async () => {
    const deviceRefusalMachine = createId("runner");
    const seen: Array<{ method: string; url: string; token: string; body: string }> = [];
    const http = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        seen.push({
          method: request.method!,
          url: request.url!,
          token: request.headers.authorization!,
          body: Buffer.concat(chunks).toString(),
        });
        if (request.url?.includes("device-refusal")) {
          response.writeHead(403).end(
            JSON.stringify({
              error: {
                code: "forbidden",
                message: "browser is off. Use access_request if needed.",
                reason: "device-access-off",
                machineId: deviceRefusalMachine,
                capability: "browser",
                retryable: false,
              },
            }),
          );
        } else if (request.url?.includes("plain-refusal")) {
          response.writeHead(503).end("Unavailable");
        } else if (request.url?.includes("oversize")) {
          response.write('{"data":"');
          response.end("x".repeat(browserAgentResponseMaxBytes) + '"}');
        } else if (request.url?.endsWith("tabs/close")) {
          response.writeHead(403).end(
            JSON.stringify({
              error: {
                code: "conflict",
                message: "Opening did not confirm its outcome.",
                reason: "browser-tab-open-outcome-unknown",
                retryable: false,
              },
            }),
          );
        } else response.end(JSON.stringify({ tabs: [], total: 0, nextCursor: null }));
      });
    });
    http.listen(0, "127.0.0.1");
    await once(http, "listening");
    const address = http.address();
    if (!address || typeof address === "string") throw new Error("Agent fixture did not bind");
    const relay = new BrowserCdpRelay({
      mode: "run",
      token: () => "private-token",
      hostTransport: createHostTransport({
        ...developmentTransport,
        hostOrigin: new URL(`http://127.0.0.1:${address.port}`),
      }),
    });
    try {
      const base = (await relay.start()).replace(/^ws/u, "http");
      const bound = await fetch(`${base}/agent/pages/bind?query=work&limit=3`, {
        method: "POST",
        body: '{"tabId":"tab"}',
      });
      expect(await bound.json()).toEqual({ tabs: [], total: 0, nextCursor: null });
      const deviceRefusal = await fetch(`${base}/agent/pages/bind?device-refusal=1`, {
        method: "POST",
        body: "{}",
      });
      expect(await deviceRefusal.json()).toEqual({
        error: {
          message: "browser is off. Use access_request if needed.",
          reason: "device-access-off",
          machineId: deviceRefusalMachine,
          capability: "browser",
        },
      });
      const plainRefusal = await fetch(`${base}/agent/pages/bind?plain-refusal=1`, {
        method: "POST",
        body: "{}",
      });
      expect(plainRefusal.status).toBe(503);
      expect(await plainRefusal.json()).toEqual({
        error: { message: "The Host refused browser control." },
      });
      expect((await fetch(`${base}/agent/unknown`)).status).toBe(404);
      expect((await fetch(`${base}/agent/pages/bind`, { method: "DELETE" })).status).toBe(405);
      expect(
        (
          await fetch(`${base}/agent/pages/bind`, {
            method: "POST",
            body: "x".repeat(browserAgentRequestMaxBytes + 1),
          })
        ).status,
      ).toBe(413);
      expect(
        (await fetch(`${base}/agent/pages/bind?oversize=1`, { method: "POST", body: "{}" })).status,
      ).toBe(502);
      expect(seen).toHaveLength(4);
      expect(seen[0]).toEqual({
        method: "POST",
        url: "/internal/v1/browser-agent/pages/bind?query=work&limit=3",
        token: "Bearer private-token",
        body: '{"tabId":"tab"}',
      });
      expect(seen[0]).toMatchObject({
        method: "POST",
        url: "/internal/v1/browser-agent/pages/bind?query=work&limit=3",
        body: '{"tabId":"tab"}',
      });
      expect(seen.every((entry) => entry.token === "Bearer private-token")).toBe(true);
    } finally {
      await relay.close();
      await new Promise<void>((resolve) => http.close(() => resolve()));
    }
  });

  it("captures the Run token before awaiting the request body", async () => {
    let authorization: string | undefined;
    const http = createServer((request, response) => {
      authorization = request.headers.authorization;
      request.resume();
      request.once("end", () => response.end(JSON.stringify({ tabId: "created-tab" })));
    });
    http.listen(0, "127.0.0.1");
    await once(http, "listening");
    const address = http.address();
    if (!address || typeof address === "string") throw new Error("Token fixture did not bind");
    let token = "admitted-run";
    const admitted = Promise.withResolvers<void>();
    const relay = new BrowserCdpRelay({
      mode: "run",
      token: () => {
        admitted.resolve();
        return token;
      },
      hostTransport: createHostTransport({
        ...developmentTransport,
        hostOrigin: new URL(`http://127.0.0.1:${address.port}`),
      }),
    });
    try {
      const base = (await relay.start()).replace(/^ws/u, "http");
      const answer = Promise.withResolvers<number>();
      const client = httpRequest(
        `${base}/agent/pages/bind`,
        { method: "POST", signal: AbortSignal.timeout(2_000) },
        (response) => {
          response.resume();
          response.once("end", () => answer.resolve(response.statusCode!));
        },
      );
      client.once("error", answer.reject);
      try {
        client.write('{"url":');
        expect(
          await settleWithin(admitted.promise, 1_000),
          "Relay never admitted the partial request",
        ).toMatchObject({ settled: "fulfilled" });
        token = "later-run";
        client.end('"about:blank"}');
        expect(await answer.promise).toBe(200);
        expect(authorization).toBe("Bearer admitted-run");
      } finally {
        client.destroy();
      }
    } finally {
      await relay.close();
      await new Promise<void>((resolve) => http.close(() => resolve()));
    }
  });

  it.each(["suspend", "close"] as const)(
    "fences an admitted agent response across %s",
    async (action) => {
      const admitted = Promise.withResolvers<void>();
      const aborted = Promise.withResolvers<void>();
      const http = createServer((request, response) => {
        request.resume();
        response.writeHead(200, { "content-type": "application/json" });
        response.write('{"tabs":[');
        response.once("close", () => aborted.resolve());
        admitted.resolve();
      });
      http.listen(0, "127.0.0.1");
      await once(http, "listening");
      const address = http.address();
      if (!address || typeof address === "string") throw new Error("Fence fixture did not bind");
      let token = "first-run";
      const relay = new BrowserCdpRelay({
        mode: "run",
        token: () => token,
        hostTransport: createHostTransport({
          ...developmentTransport,
          hostOrigin: new URL(`http://127.0.0.1:${address.port}`),
        }),
      });
      try {
        const base = (await relay.start()).replace(/^ws/u, "http");
        const pending = fetch(`${base}/agent/pages/bind`, { method: "POST", body: "{}" });
        expect(
          await settleWithin(admitted.promise, 2_000),
          "Host never admitted the agent request",
        ).toMatchObject({ settled: "fulfilled" });
        const closing = action === "close" ? relay.close() : undefined;
        if (action === "suspend") {
          relay.suspend();
          expect(
            (await fetch(`${base}/agent/pages/bind`, { method: "POST", body: "{}" })).status,
          ).toBe(403);
          token = "next-run";
          relay.resume();
        }
        expect(
          await settleWithin(pending, 2_000),
          "Relay never refused its fenced response",
        ).toMatchObject({ settled: "fulfilled", value: { status: 403 } });
        expect(
          await settleWithin(aborted.promise, 2_000),
          "Relay did not abort the Host request",
        ).toMatchObject({ settled: "fulfilled" });
        await closing;
      } finally {
        await relay.close();
        await new Promise<void>((resolve) => http.close(() => resolve()));
      }
    },
  );

  it("negotiates directly with the session backend route", async () => {
    const upstream = await fakeCdpServer(() => ({}));
    const relay = new BrowserCdpRelay({
      mode: "run",
      token: () => "run-capability-secret",
      hostTransport: createHostTransport({
        ...developmentTransport,
        hostOrigin: new URL(new URL(upstream.url).origin),
      }),
    });
    try {
      const url = await relay.start();
      const sessionId = createBrowserSessionId();
      const response = await fetch(`${url.replace(/^ws/u, "http")}/backend/${sessionId}`);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ sessionId, backend: "cdp", version: 1 });
      await requestCdp(`${url}/${sessionId}`, 1, "Runtime.enable");
      expect(upstream.httpPaths()).toEqual([`/internal/v1/browser-backend/${sessionId}`]);
      expect(upstream.paths()).toEqual([`/internal/v1/browser-cdp/${sessionId}`]);
    } finally {
      await relay.close();
    }
  });

  it.each([
    {
      status: 403,
      message: "This tab has closed. Choose a tab with listTabs() and switchTab(tabId).",
    },
    {
      status: 403,
      message: "This tab is unavailable. listTabs() shows the tabs you can use.",
    },
    { status: 404, message: "The advertised backend route is unavailable." },
    { status: 503, message: "The browser service is unavailable." },
  ])(
    "preserves the Host's actionable backend refusal: $status $message",
    async ({ status, message }) => {
      const sessionId = createBrowserSessionId();
      const http = createServer((request, response) => {
        expect(request.headers.authorization).toBe("Bearer run-capability-secret");
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: { code: "forbidden", message, retryable: false } }));
      });
      heldHosts.push(() => http.close());
      http.listen(0, "127.0.0.1");
      await once(http, "listening");
      const address = http.address();
      if (!address || typeof address === "string") throw new Error("Refusal fixture did not bind");
      const relay = new BrowserCdpRelay({
        mode: "run",
        token: () => "run-capability-secret",
        hostTransport: createHostTransport({
          ...developmentTransport,
          hostOrigin: new URL(`http://127.0.0.1:${address.port}`),
        }),
      });
      try {
        const url = await relay.start();
        await expect(
          runBrowserHarness(
            fileURLToPath(new URL("../../browser-harness/browser-harness.mjs", import.meta.url)),
            "await pageInfo()",
            url,
            sessionId,
          ),
        ).rejects.toThrow(message);
      } finally {
        await relay.close();
      }
    },
  );

  it("uses the Host tab binding and carries actions with the same Run bearer", async () => {
    let negotiations = 0;
    const seen: string[] = [];
    const sessionId = createBrowserSessionId();
    const binding = {
      surfaceId: "phone-tab",
      documentId: "doc-1",
      geometryRevision: 2,
      state: "live",
      title: "Phone",
      url: "https://example.test/",
    };
    const http = createServer((request, response) => {
      if (request.url === "/internal/v1/browser-agent/pages/bind") {
        response.end(
          JSON.stringify({
            tabId: binding.surfaceId,
            sessionId,
            backend: "actions",
            reloaded: false,
          }),
        );
        return;
      }
      expect(request.url).toBe(`/internal/v1/browser-backend/${sessionId}`);
      expect(request.headers.authorization).toBe("Bearer run-capability-secret");
      negotiations++;
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ sessionId, backend: "actions", version: 1 }));
    });
    const server = new WebSocketServer({ server: http });
    servers.push(server);
    heldHosts.push(() => {
      http.close();
    });
    http.listen(0, "127.0.0.1");
    await once(http, "listening");
    const address = http.address();
    if (!address || typeof address === "string") throw new Error("Action fixture did not bind");
    server.on("connection", (socket, request) => {
      expect(request.url).toBe(`/internal/v1/browser-actions/${sessionId}`);
      expect(request.headers.authorization).toBe("Bearer run-capability-secret");
      socket.on("message", (raw) => {
        const message = BrowserActionRequestSchema.parse(JSON.parse(raw.toString()));
        seen.push(message.action.type);
        const type = message.action.type;
        const result =
          type === "session.tabs"
            ? { type, nextCursor: null, tabs: [binding] }
            : type === "surface.resume"
              ? { type, binding, dialog: null, reloaded: false }
              : type === "page.info"
                ? {
                    type,
                    binding,
                    loading: false,
                    navigationFailed: false,
                    sizedByAgent: false,
                    dialog: null,
                  }
                : { type, outcome: "acted", trusted: false };
        socket.send(JSON.stringify(BrowserActionResponseSchema.parse({ id: message.id, result })));
      });
    });
    const relay = new BrowserCdpRelay({
      mode: "run",
      token: () => "run-capability-secret",
      hostTransport: createHostTransport({
        ...developmentTransport,
        hostOrigin: new URL(`http://127.0.0.1:${address.port}`),
      }),
    });
    try {
      const url = await relay.start();
      const output = await runBrowserHarness(
        fileURLToPath(new URL("../../browser-harness/browser-harness.mjs", import.meta.url)),
        'console.log((await pageInfo()).title); await page.getByRole("button", { name: "Pay" }).click();',
        url,
        sessionId,
        binding.surfaceId,
      );
      expect(output.trim()).toBe("Phone");
      expect(negotiations).toBe(0);
      expect(seen).toEqual(["surface.resume", "page.info", "dom.act"]);
      relay.suspend();
      const backend = new URL(url);
      backend.protocol = "http:";
      backend.pathname += `/backend/${sessionId}`;
      expect((await fetch(backend)).status).toBe(403);
    } finally {
      await relay.close();
    }
  });

  it("serves a production Personal deployment over its co-located loopback Host", async () => {
    const upstream = await fakeCdpServer((request) => ({ echoed: request.method }));
    const relay = new BrowserCdpRelay({
      token: () => "run-capability-secret",
      mode: "run",
      hostTransport: createHostTransport({
        ...productionPersonalTransport,
        hostOrigin: new URL(new URL(upstream.url).origin),
      }),
    });
    const url = await relay.start();
    const sessionId = createBrowserSessionId();
    const client = new (await import("ws")).default(`${url}/${sessionId}`);
    try {
      await once(client, "open");
      client.send(JSON.stringify({ id: 7, method: "Browser.getVersion" }));
      const [raw] = (await once(client, "message")) as [Buffer];
      expect(JSON.parse(raw.toString())).toEqual({
        id: 7,
        result: { echoed: "Browser.getVersion" },
      });
      expect(upstream.authorization()).toBe("Bearer run-capability-secret");
      expect(upstream.paths()).toEqual([`/internal/v1/browser-cdp/${sessionId}`]);
      expect(new URL(url).hostname).toBe("127.0.0.1");
      expect(url).not.toContain("run-capability-secret");
    } finally {
      client.close();
      await relay.close();
    }
  });

  it("gives every client its own upstream bound to the session it names", async () => {
    const upstream = await fakeCdpServer((request) => ({ echoed: request.method }));
    const relay = new BrowserCdpRelay({
      token: () => "run-capability-secret",
      mode: "run",
      hostTransport: createHostTransport({
        ...developmentTransport,
        hostOrigin: new URL(new URL(upstream.url).origin),
      }),
    });
    const url = await relay.start();
    const first = createBrowserSessionId();
    const second = createBrowserSessionId();
    try {
      await requestCdp(`${url}/${first}`, 1, "Page.getFrameTree");
      await requestCdp(`${url}/${second}`, 2, "Runtime.enable");
      await requestCdp(`${url}/${first}`, 3, "Runtime.enable");
      expect(upstream.paths()).toEqual(
        [first, second, first].map((sessionId) => `/internal/v1/browser-cdp/${sessionId}`),
      );
      await expect(requestCdp(`${url}/not-a-session`, 4, "Runtime.enable")).rejects.toThrow();
      await expect(requestCdp(url, 5, "Runtime.enable")).rejects.toThrow();
    } finally {
      await relay.close();
    }
  });

  it.each(["trigger", "watch"] as const)(
    "uses the %s route as the automation's bare CDP address",
    async (mode) => {
      const host = await fakeCdpServer(() => ({}));
      const relay = new BrowserCdpRelay({
        hostTransport: createHostTransport({
          mode: "development",
          hostOrigin: new URL(new URL(host.url).origin),
        }),
        mode,
        token: () => "automation-browser-token",
      });
      try {
        const base = await relay.start();
        await requestCdp(base, 1, "Runtime.enable");
        await expect(
          requestCdp(`${base}/${createBrowserSessionId()}`, 2, "Runtime.enable"),
        ).rejects.toThrow();
        expect(host.paths()).toEqual([`/internal/v1/${mode}-cdp`]);
        expect(host.authorization()).toBe("Bearer automation-browser-token");
      } finally {
        await relay.close();
      }
    },
  );

  it("requires WSS only when production traffic leaves loopback", async () => {
    const upstream = await fakeCdpServer(() => ({}));
    expect(
      () =>
        new BrowserCdpRelay({
          token: () => "run-capability-secret",
          mode: "run",
          hostTransport: createHostTransport({
            ...productionCloudTransport,
            hostOrigin: new URL(new URL(upstream.url).origin),
          }),
        }),
    ).not.toThrow();
    expect(
      () =>
        new BrowserCdpRelay({
          token: () => "run-capability-secret",
          mode: "run",
          hostTransport: createHostTransport({
            ...productionPersonalTransport,
            hostOrigin: new URL("http://host.example"),
          }),
        }),
    ).toThrow("must use HTTPS");
  });

  it("runs the provider-free Browser Harness code-generation workflow against standard CDP", async () => {
    const fills: FakeCdpRequest[] = [];
    const upstream = await fakeCdpServer((request) => {
      if (request.method === "Opensteer.fillLogin") {
        fills.push(request);
        return { status: request.params?.field === "password" ? "filled" : "no-field" };
      }
      if (request.method === "Target.getTargets") {
        return {
          rootTargetId: "target-1",
          targetInfos: [
            { targetId: "target-1", title: "Example", type: "page", url: "https://example.test/" },
          ],
        };
      }
      if (request.method === "Target.attachToTarget") return { sessionId: "cdp-session-1" };
      if (request.method === "Target.getTargetInfo") {
        return {
          targetInfo: {
            surfaceId: "surface-example",
            targetId: "target-1",
            title: "Example",
            type: "page",
            url: "https://example.test/",
          },
        };
      }
      if (request.method === "Runtime.evaluate") {
        return {
          result: {
            type: "object",
            value: { title: "Example", url: "https://example.test/", w: 1280 },
          },
        };
      }
      return {};
    });
    const script = fileURLToPath(
      new URL("../../browser-harness/browser-harness.mjs", import.meta.url),
    );
    const sessionId = createBrowserSessionId();
    const output = await runBrowserHarness(
      script,
      "console.log(JSON.stringify(await pageInfo()));\n",
      upstream.url.replace(/^http/u, "ws"),
      sessionId,
    );
    expect(upstream.paths()).toHaveLength(1);
    expect(JSON.parse(output.trim())).toEqual({
      tabId: "target-1",
      title: "Example",
      url: "https://example.test/",
      w: 1280,
    });
    await expect(
      runBrowserHarness(
        script,
        `console.log(await fillLogin("lgn_${"a".repeat(32)}", "password"))`,
        upstream.url.replace(/^http/u, "ws"),
        sessionId,
      ),
    ).resolves.toBe("filled\n");
    await expect(
      runBrowserHarness(
        script,
        `await fillLogin("lgn_${"a".repeat(32)}", "username")`,
        upstream.url.replace(/^http/u, "ws"),
        sessionId,
      ),
    ).rejects.toThrow("fillLogin no-field: Focus an editable field of the requested kind.");
    expect(fills).toHaveLength(2);
    expect(fills[0]).toMatchObject({
      sessionId: "cdp-session-1",
      params: { loginRef: `lgn_${"a".repeat(32)}`, field: "password" },
    });
    await expect(runBrowserHarnessVersion(script)).resolves.toBe("0.5.0-opensteer\n");
  });

  it("keeps every Browser Harness key helper on the page without native OS key codes", async () => {
    const requests: FakeCdpRequest[] = [];
    const upstream = await fakeCdpServer((request) => {
      requests.push(request);
      if (request.method === "Target.getTargets")
        return {
          rootTargetId: "target-1",
          targetInfos: [{ targetId: "target-1", type: "page", url: "https://example.test/" }],
        };
      if (request.method === "Target.attachToTarget") return { sessionId: "page-1" };
      if (request.method === "Runtime.evaluate") return { result: { value: true } };
      return {};
    });
    const script = fileURLToPath(
      new URL("../../browser-harness/browser-harness.mjs", import.meta.url),
    );
    await runBrowserHarness(
      script,
      `
      for (const key of ["ArrowDown", "ArrowLeft", "ArrowRight", "ArrowUp", "Backspace", "Enter", "Escape", "Tab"]) await pressKey(key);
      await pressKey("q");
      await pressKey("l", { modifiers: 4 });
      await pressKey("ArrowLeft", { modifiers: 8 });
      await page.keyboard.press("Shift+Tab");
      await page.keyboard.type("aé");
      await typeText("typed");
    `,
      upstream.url.replace(/^http/u, "ws"),
      createBrowserSessionId(),
    );
    const keys = requests.filter((request) => request.method === "Input.dispatchKeyEvent");
    // Down and up for each key, plus down and up for each held modifier.
    expect(keys).toHaveLength(32);
    for (const event of keys)
      expect(event.params, JSON.stringify(event.params)).not.toHaveProperty("nativeVirtualKeyCode");
    expect(keys.find((event) => event.params?.key === "Enter")?.params).toMatchObject({
      code: "Enter",
      windowsVirtualKeyCode: 13,
      modifiers: 0,
      type: "keyDown",
    });
    // Printable keys carry their text on keyDown, as in Playwright.
    expect(keys.filter((event) => event.params?.type === "char")).toEqual([]);
    expect(keys.find((event) => event.params?.key === "q")?.params).toMatchObject({
      text: "q",
      modifiers: 0,
      type: "keyDown",
    });
    expect(keys.find((event) => event.params?.key === "l")?.params).toMatchObject({
      modifiers: 4,
      type: "rawKeyDown",
    });
    expect(
      keys.find((event) => event.params?.key === "Tab" && event.params?.modifiers === 8)?.params,
    ).toMatchObject({ code: "Tab", type: "rawKeyDown" });
    expect(requests.filter((request) => request.method === "Input.insertText")).toEqual([
      expect.objectContaining({ params: { text: "é" } }),
      expect.objectContaining({ params: { text: "typed" } }),
    ]);
  });

  it("sends Meta editing commands from Browser Harness while preserving explicit overrides", async () => {
    const requests: FakeCdpRequest[] = [];
    const upstream = await fakeCdpServer((request) => {
      requests.push(request);
      if (request.method === "Target.getTargets")
        return {
          rootTargetId: "target-1",
          targetInfos: [{ targetId: "target-1", type: "page", url: "https://example.test/" }],
        };
      if (request.method === "Target.attachToTarget") return { sessionId: "page-1" };
      // macOS Chromium edits through commands; other platforms use their own keys.
      if (request.method === "Browser.getVersion")
        return {
          userAgent:
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36",
        };
      return {};
    });
    const script = fileURLToPath(
      new URL("../../browser-harness/browser-harness.mjs", import.meta.url),
    );
    await runBrowserHarness(
      script,
      `
      await pressKey("a", { modifiers: 4 });
      await pressKey("c", { modifiers: 4 });
      await pressKey("x", { modifiers: 4 });
      await pressKey("v", { modifiers: 4 });
      await pressKey("z", { modifiers: 4 });
      await pressKey("z", { modifiers: 12 });
      await pressKey("ArrowRight", { modifiers: 12 });
      await pressKey("Backspace", { modifiers: 4 });
      await pressKey("c", { modifiers: 4, commands: [] });
      await pressKey("c", { modifiers: 4, commands: ["deleteBackward"] });
    `,
      upstream.url.replace(/^http/u, "ws"),
      createBrowserSessionId(),
    );
    const keys = requests.filter((request) => request.method === "Input.dispatchKeyEvent");
    const modifierKeys = ["Meta", "Shift"];
    const downs = keys.filter(
      (event) => event.params?.type === "keyDown" || event.params?.type === "rawKeyDown",
    );
    for (const event of downs.filter((event) => modifierKeys.includes(String(event.params?.key))))
      expect(event.params).not.toHaveProperty("commands");
    expect(
      downs
        .filter((event) => !modifierKeys.includes(String(event.params?.key)))
        .map((event) => event.params?.commands),
    ).toEqual([
      ["selectAll"],
      ["copy"],
      ["cut"],
      ["paste"],
      ["undo"],
      ["redo"],
      ["moveToRightEndOfLineAndModifySelection"],
      ["deleteToBeginningOfLine"],
      [],
      ["deleteBackward"],
    ]);
    for (const event of keys.filter((event) => event.params?.type === "keyUp"))
      expect(event.params).not.toHaveProperty("commands");
    for (const event of keys) expect(event.params).not.toHaveProperty("nativeVirtualKeyCode");
  });

  it("requires an explicit target for multi-tab actions while keeping discovery available", async () => {
    const requests: FakeCdpRequest[] = [];
    const upstream = await fakeCdpServer((request) => {
      requests.push(request);
      if (request.method === "Target.getTargets") {
        return {
          targetInfos: [
            {
              targetId: "viewed-tab",
              surfaceId: "human-surface",
              title: "Human",
              type: "page",
              url: "https://human.test",
            },
            { targetId: "agent-tab", title: "Agent", type: "page", url: "https://agent.test" },
          ],
        };
      }
      if (request.method === "Target.attachToTarget") return { sessionId: "agent-cdp" };
      if (request.method === "Runtime.evaluate") return { result: { value: "agent-page" } };
      return {};
    });
    const script = fileURLToPath(
      new URL("../../browser-harness/browser-harness.mjs", import.meta.url),
    );
    const sessionId = createBrowserSessionId();
    const url = upstream.url.replace(/^http/u, "ws");
    await expect(runBrowserHarness(script, "await pageInfo()", url, sessionId, "")).rejects.toThrow(
      "Use --tab <tabId>",
    );
    expect(requests.filter((request) => request.method === "Target.attachToTarget")).toEqual([]);
    await expect(
      runBrowserHarness(
        script,
        "console.log(await js('location.href'))",
        url,
        sessionId,
        "agent-tab",
      ),
    ).resolves.toBe("agent-page\n");
    expect(
      requests.find((request) => request.method === "Target.attachToTarget")?.params,
    ).toMatchObject({ targetId: "agent-tab" });
    expect(requests.some((request) => request.method === "Target.activateTarget")).toBe(false);
  });

  it("fails on a closed explicit tab without choosing or creating another", async () => {
    const requests: FakeCdpRequest[] = [];
    const upstream = await fakeCdpServer((request) => {
      requests.push(request);
      if (request.method === "Target.getTargets") {
        return {
          targetInfos: [
            { targetId: "other-tab", title: "Other", type: "page", url: "https://other.test" },
          ],
        };
      }
      return {};
    });
    const script = fileURLToPath(
      new URL("../../browser-harness/browser-harness.mjs", import.meta.url),
    );
    await expect(
      runBrowserHarness(
        script,
        "await ensureRealTab()",
        upstream.url.replace(/^http/u, "ws"),
        createBrowserSessionId(),
        "closed-tab",
      ),
    ).rejects.toThrow("closed-tab");
    expect(
      requests.some(
        (request) =>
          request.method === "Target.createTarget" || request.method === "Runtime.evaluate",
      ),
    ).toBe(false);
  });

  it("does not replace a closed initial tab with a different sole page", async () => {
    const requests: FakeCdpRequest[] = [];
    const upstream = await fakeCdpServer((request) => {
      requests.push(request);
      if (request.method === "Target.getTargets")
        return {
          rootTargetId: "initial-tab",
          targetInfos: [
            {
              targetId: "replacement-tab",
              title: "Replacement",
              type: "page",
              url: "https://other.test",
            },
          ],
        };
      return {};
    });
    const script = fileURLToPath(
      new URL("../../browser-harness/browser-harness.mjs", import.meta.url),
    );
    await expect(
      runBrowserHarness(
        script,
        "await pageInfo()",
        upstream.url.replace(/^http/u, "ws"),
        createBrowserSessionId(),
        "",
      ),
    ).rejects.toThrow("Use --tab <tabId>");
    expect(requests.some((request) => request.method === "Target.attachToTarget")).toBe(false);
  });
});

/*
 * Ways a relay can outlive the Run it served:
 * - an idle, half-sent or never-used HTTP connection keeps its listener's
 *   close waiting;
 * - a client that never answers a WebSocket close keeps it waiting, even
 *   once its pair has left the relay's set after the Host refused it;
 * - the Host connection of a client is still opening, or never answers a
 *   close, and is left behind under the ended Run's token;
 * - a second close returns while the first is still ending connections;
 * - a warm engine going idle leaves its connections half-closed, or a new
 *   one opens before the next Run;
 * - a client is cut off at the Run's end without being told why;
 * - a refused upgrade is answered and left for its peer to end, and a peer
 *   that never does keeps the close waiting;
 * - a close while the relay is starting leaves it listening.
 */
describe("BrowserCdpRelay shutdown", () => {
  const cases: Record<string, unknown>[] = [];

  afterAll(async () => {
    await writeTransportCloseReport("browser-cdp-relay", cases);
  });

  it("ends both sides of every connection at once when it closes, however far each got", async () => {
    const opened = createBrowserSessionId();
    const opening = createBrowserSessionId();
    const refused = createBrowserSessionId();
    const host = await heldCdpHost((sessionId) =>
      sessionId === opening ? "never answers" : sessionId === refused ? "refuses" : "holds",
    );
    const relay = new BrowserCdpRelay({
      token: () => "run-capability-secret",
      mode: "run",
      hostTransport: createHostTransport({
        ...developmentTransport,
        hostOrigin: new URL(new URL(host.url).origin),
      }),
    });
    const url = new URL(await relay.start());
    const port = Number(url.port);
    // A client that never answers anything, whose Host connection is open.
    const silent = await holdUpgradedConnection(port, `${url.pathname}/${opened}`);
    // A client whose Host connection is still waiting for the Host.
    const waiting = new WebSocket(`${url.href}/${opening}`);
    await once(waiting, "open");
    const waitingClosed = closeOf(waiting);
    // A client the Host refused: the relay tells it why, and it never answers.
    const turnedAway = await holdUpgradedConnection(port, `${url.pathname}/${refused}`);
    await waitUntil(() => turnedAway.closeFrameReceived());
    await waitUntil(() => host.sockets.length === 3 && host.sockets[0]!.upgraded);
    const held = await holdHttpConnections(port);
    const hostConnectionsBefore = host.sockets.length;

    const settled: string[] = [];
    const first = relay.close().then(() => void settled.push("first"));
    const second = relay.close().then(() => void settled.push("second"));
    const [firstClose, secondClose] = await Promise.all([
      observeClose(first),
      observeClose(second),
    ]);
    const clients = [silent, turnedAway, ...held];
    const everyClientClosed = await allClosed(clients);
    const waitingCode = await observeClose(waitingClosed).then(() => waitingClosed);
    const everyHostConnectionClosed = await allClosed(host.sockets);
    const listenerRefused = await connectionRefused(port);
    cases.push({
      name: "close ends every pair, open, opening or already closing",
      firstClose,
      secondClose,
      settledOrder: settled,
      clients: clients.map((connection) => connection.report()),
      waitingClientClose: waitingCode,
      hostConnections: host.sockets.map((socket) => socket.report()),
      hostConnectionsOpenedAfterClose: host.sockets.length - hostConnectionsBefore,
      listenerRefused,
    });

    expect(firstClose.settled).toBe("closed");
    expect(secondClose.settled).toBe("closed");
    expect(settled).toEqual(["first", "second"]);
    expect(everyClientClosed).toBe(true);
    expect(waitingCode).toEqual({ code: 1001, reason: "Run ended" });
    expect(everyHostConnectionClosed).toBe(true);
    expect(host.sockets.length).toBe(hostConnectionsBefore);
    expect(listenerRefused).toBe(true);
  }, 30_000);

  it("cuts both sides of a connection at once when a warm engine goes idle, and opens none until it resumes", async () => {
    const host = await heldCdpHost(() => "holds");
    const relay = new BrowserCdpRelay({
      token: () => "run-capability-secret",
      mode: "run",
      hostTransport: createHostTransport({
        ...developmentTransport,
        hostOrigin: new URL(new URL(host.url).origin),
      }),
    });
    const url = new URL(await relay.start());
    const port = Number(url.port);
    try {
      const silent = await holdUpgradedConnection(
        port,
        `${url.pathname}/${createBrowserSessionId()}`,
      );
      const healthy = new WebSocket(`${url.href}/${createBrowserSessionId()}`);
      await once(healthy, "open");
      const healthyClosed = closeOf(healthy);
      await waitUntil(
        () => host.sockets.length === 2 && host.sockets.every((socket) => socket.upgraded),
      );

      relay.suspend();
      const clientClosed = await allClosed([silent]);
      const hostClosed = await allClosed(host.sockets);
      const healthyClose = await healthyClosed;
      const refusedWhileIdle = await rejectedUpgradeStatus(
        `${url.href}/${createBrowserSessionId()}`,
      );
      const hostConnectionsWhileIdle = host.sockets.length;
      relay.resume();
      const next = new WebSocket(`${url.href}/${createBrowserSessionId()}`);
      await once(next, "open");
      await waitUntil(() => host.sockets.length === 3);
      next.terminate();
      cases.push({
        name: "suspend cuts both sides and admits nothing until resume",
        client: silent.report(),
        clientClosed,
        hostClosed,
        healthyClientClose: healthyClose,
        refusedWhileIdle,
        hostConnectionsWhileIdle,
        hostConnections: host.sockets.map((socket) => socket.report()),
      });

      expect(clientClosed).toBe(true);
      expect(hostClosed).toBe(true);
      expect(healthyClose).toEqual({ code: 1001, reason: "Run ended" });
      expect(refusedWhileIdle).toBe(403);
      expect(hostConnectionsWhileIdle).toBe(2);
    } finally {
      await relay.close();
    }
  }, 30_000);

  it("refuses an upgrade it will not serve, idle or not, without waiting on the peer that sent it", async () => {
    const relay = new BrowserCdpRelay({
      token: () => "run-capability-secret",
      mode: "run",
      hostTransport: createHostTransport({
        ...developmentTransport,
        hostOrigin: new URL("http://127.0.0.1:9"),
      }),
    });
    const url = new URL(await relay.start());
    const port = Number(url.port);
    const session = () => `${url.pathname}/${createBrowserSessionId()}`;
    const refused = [
      {
        name: "unknown path",
        ...(await holdRefusedConnection(port, webSocketUpgradeRequest(port, "/devtools/other"))),
      },
      {
        name: "malformed handshake",
        ...(await holdRefusedConnection(
          port,
          webSocketUpgradeRequest(port, session(), {}, { key: false }),
        )),
      },
    ];
    relay.suspend();
    refused.push({
      name: "idle between Runs",
      ...(await holdRefusedConnection(port, webSocketUpgradeRequest(port, session()))),
    });
    try {
      const closed = await observeClose(relay.close());
      const peersStillHolding = refused.every(({ connection }) => !connection.isClosed());
      cases.push({
        name: "refused upgrades whose peers never end the connection",
        refusals: refused.map(({ connection, name, status }) => ({
          name,
          status,
          ...connection.report(),
        })),
        close: closed,
        peersStillHolding,
      });

      expect(refused.map(({ status }) => status)).toEqual([
        "HTTP/1.1 404 Not Found",
        "HTTP/1.1 400 Bad Request",
        "HTTP/1.1 403 Forbidden",
      ]);
      expect(closed.settled).toBe("closed");
      expect(peersStillHolding).toBe(true);
    } finally {
      for (const { connection } of refused) connection.destroy();
    }
  }, 30_000);

  it("stops listening when it is closed while still starting", async () => {
    const relay = new BrowserCdpRelay({
      token: () => "run-capability-secret",
      mode: "run",
      hostTransport: createHostTransport({
        ...developmentTransport,
        hostOrigin: new URL("http://127.0.0.1:9"),
      }),
    });
    const starting = settleWithin(relay.start());
    const closing = observeClose(relay.close());
    const [started, observed] = await Promise.all([starting, closing]);
    const listenerRefused =
      started.settled !== "fulfilled" ||
      (await connectionRefused(Number(new URL(started.value).port)));
    cases.push({ name: "close during startup", started, close: observed, listenerRefused });

    expect(started.settled).not.toBe("still waiting");
    expect(observed.settled).toBe("closed");
    expect(listenerRefused).toBe(true);
  }, 30_000);
});

interface HostSocket extends Pick<HeldConnection, "closed" | "isClosed"> {
  readonly upgraded: boolean;
  report(): Record<string, unknown>;
}

/**
 * A Host that answers the relay's connections the way the session's
 * behaviour says and then never answers a close frame. A connection closes
 * here only once the relay ends its side.
 */
async function heldCdpHost(
  behaviour: (sessionId: string) => "holds" | "never answers" | "refuses",
): Promise<{ readonly sockets: HostSocket[]; readonly url: string }> {
  const sockets: HostSocket[] = [];
  const accepted = new Set<Socket>();
  const server = createServer((request, response) => {
    if (
      ignoreForeignTestRequest(request, response, (path) =>
        path.startsWith("/internal/v1/browser-cdp/"),
      )
    )
      return;
    expect.fail(`Expected a WebSocket upgrade on ${request.url}`);
  });
  server.on("upgrade", (request, transport) => {
    expect(request.url).toMatch(/^\/internal\/v1\/browser-cdp\//u);
    const socket = transport as Socket;
    // The raw fixture ended both halves when its client ended; HTTP upgrades default to half-open.
    socket.allowHalfOpen = false;
    accepted.add(socket);
    const started = performance.now();
    const events: { afterMs: number; event: string }[] = [];
    const note = (event: string) =>
      events.push({ afterMs: Math.round(performance.now() - started), event });
    const path = request.url ?? "";
    let upgraded = false;
    let closed = false;
    note("accepted");
    socket.on("data", (chunk: Buffer) => note(`received ${chunk.byteLength} bytes`));
    socket.on("end", () => note("ended by relay"));
    socket.on("error", (error: NodeJS.ErrnoException) => note(`error ${error.code ?? ""}`));
    const closedPromise = new Promise<void>((resolve) =>
      socket.once("close", () => {
        closed = true;
        accepted.delete(socket);
        note("closed");
        resolve();
      }),
    );
    sockets.push({
      closed: closedPromise,
      isClosed: () => closed,
      get upgraded() {
        return upgraded;
      },
      report: () => ({ path, upgraded, closed, events: [...events] }),
    });
    const answer = behaviour(path.split("/").at(-1) ?? "");
    note(`upgrade requested: ${answer}`);
    if (answer === "never answers") return;
    if (answer === "refuses") {
      socket.write("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    upgraded = acceptUpgrade(
      socket,
      `sec-websocket-key: ${request.headers["sec-websocket-key"]}\r\n`,
    );
    note("upgraded");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  await probeTestServer(server);
  heldHosts.push(() => {
    for (const socket of accepted) socket.destroy();
    server.closeAllConnections();
    server.close();
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("The fake Host did not bind");
  return { sockets, url: `http://127.0.0.1:${address.port}/internal/v1/browser-cdp` };
}

function closeOf(socket: WebSocket): Promise<{ code: number; reason: string }> {
  return new Promise((resolve) =>
    socket.once("close", (code, reason) => resolve({ code, reason: reason.toString() })),
  );
}

function rejectedUpgradeStatus(url: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const client = new WebSocket(url);
    client.once("unexpected-response", (_request, response) => {
      response.resume();
      resolve(response.statusCode ?? 0);
    });
    client.once("open", () => {
      client.terminate();
      reject(new Error("The relay accepted a connection it should have refused."));
    });
    client.once("error", reject);
  });
}

async function waitUntil(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for relay test state.");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

interface FakeCdpRequest {
  readonly id: number;
  readonly method: string;
  readonly params?: Record<string, unknown>;
}

async function fakeCdpServer(resultFor: (request: FakeCdpRequest) => unknown): Promise<{
  readonly url: string;
  authorization(): string | undefined;
  paths(): readonly string[];
  httpPaths(): readonly string[];
}> {
  const httpPaths: string[] = [];
  const fixtureSessionId = createBrowserSessionId();
  const http = createServer((request, response) => {
    httpPaths.push(request.url ?? "");
    const sessionId = request.url?.split("/").at(-1);
    if (request.url?.includes("/agent/")) {
      const tabs =
        (
          resultFor({ id: 0, method: "Target.getTargets" }) as {
            targetInfos?: Record<string, unknown>[];
          }
        ).targetInfos ?? [];
      if (new URL(request.url, "http://fixture.invalid").pathname.endsWith("/agent/tabs")) {
        response.end(
          JSON.stringify({
            tabs: tabs.map((tab) => ({
              tabId: tab.surfaceId ?? tab.targetId,
              title: tab.title ?? "",
              url: tab.url ?? "",
              state: "open",
              profile: null,
              computer: null,
              groupId: null,
              usedByThisTask: false,
              usedByOtherTask: false,
            })),
            total: tabs.length,
            nextCursor: null,
          }),
        );
        return;
      }
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        const { tabId } = JSON.parse(Buffer.concat(chunks).toString()) as { tabId: string };
        const found = tabs.find((tab) => tab.surfaceId === tabId || tab.targetId === tabId);
        if (!found) {
          response
            .writeHead(403)
            .end(JSON.stringify({ error: { message: `Tab ${tabId} is closed or unavailable.` } }));
          return;
        }
        response.end(
          JSON.stringify({
            tabId: found.surfaceId ?? found.targetId,
            sessionId: fixtureSessionId,
            backend: "cdp",
            reloaded: false,
          }),
        );
      });
      return;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ sessionId, backend: "cdp", version: 1 }));
  });
  const server = new WebSocketServer({ server: http, perMessageDeflate: false });
  servers.push(server);
  heldHosts.push(() => {
    http.close();
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const address = http.address();
  if (!address || typeof address === "string") throw new Error("Fake CDP server did not bind");
  let authorization: string | undefined;
  const paths: string[] = [];
  server.on("connection", (socket, request) => {
    paths.push(request.url ?? "");
    authorization = request.headers.authorization;
    socket.on("message", (raw) => {
      const message = JSON.parse(raw.toString()) as FakeCdpRequest;
      const result =
        message.method === "Opensteer.resumeTab"
          ? (() => {
              const target = (
                resultFor({ ...message, method: "Target.getTargets" }) as {
                  targetInfos: Record<string, unknown>[];
                }
              ).targetInfos.find(
                (tab) => (tab.surfaceId ?? tab.targetId) === message.params?.surfaceId,
              );
              return {
                surfaceId: message.params?.surfaceId,
                targetId: target?.targetId,
                documentId: "doc",
                reloaded: false,
                dialog: target?.dialog ?? null,
                userActivity: target?.userActivity ?? null,
                pageResize: target?.pageResize ?? null,
              };
            })()
          : resultFor(message);
      socket.send(JSON.stringify({ id: message.id, result }));
    });
  });
  return {
    httpPaths: () => [...httpPaths],
    authorization: () => authorization,
    paths: () => [...paths],
    url: `http://127.0.0.1:${address.port}/internal/v1/browser-cdp`,
  };
}

async function requestCdp(url: string, id: number, method: string): Promise<void> {
  const client = new (await import("ws")).default(url);
  await once(client, "open");
  client.send(JSON.stringify({ id, method }));
  await once(client, "message");
  client.close();
  await once(client, "close");
}

function runBrowserHarness(
  script: string,
  code: string,
  cdpUrl: string,
  _sessionId: string,
  targetId: string | undefined = "target-1",
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(script, targetId ? ["--tab", targetId] : [], {
      env: { ...process.env, OPENSTEER_BROWSER_CDP_WS: cdpUrl },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.once("error", reject);
    child.once("close", (codeValue) => {
      if (codeValue === 0) resolve(Buffer.concat(stdout).toString("utf8"));
      else
        reject(new Error(Buffer.concat(stderr).toString("utf8") || `harness exited ${codeValue}`));
    });
    child.stdin.end(code);
  });
}

function runBrowserHarnessVersion(script: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(script, ["--version"], {
      env: { ...process.env, OPENSTEER_BROWSER_CDP_WS: "" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.once("error", reject);
    child.once("close", (codeValue) => {
      if (codeValue === 0) resolve(Buffer.concat(stdout).toString("utf8"));
      else
        reject(new Error(Buffer.concat(stderr).toString("utf8") || `harness exited ${codeValue}`));
    });
  });
}

it("relays tool content and caller deadlines with the current Run token, and aborts tools on Stop", async () => {
  const received = Promise.withResolvers<void>();
  const disconnected = Promise.withResolvers<void>();
  let calls = 0;
  const deadline = String(Date.now() + 120_000);
  const payload = {
    callId: crypto.randomUUID(),
    name: "plugin_call",
    input: { query: "mail" },
  };
  const content = {
    content: [{ type: "image", mimeType: "image/png", data: "a".repeat(100_000) }],
  };
  const http = createServer((request, response) => {
    expect(request.url).toBe("/internal/v1/agent-tools/call");
    expect(request.headers.authorization).toBe("Bearer current-run-token");
    expect(request.headers["x-opensteer-deadline"]).toBe(deadline);
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.once("end", () => {
      expect(JSON.parse(Buffer.concat(chunks).toString())).toEqual(payload);
      if (++calls === 1) response.end(JSON.stringify(content));
      else {
        response.once("close", () => disconnected.resolve());
        received.resolve();
      }
    });
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const address = http.address();
  if (!address || typeof address === "string") throw new Error("Tool relay fixture did not bind");
  const relay = new BrowserCdpRelay({
    mode: "run",
    token: () => "current-run-token",
    hostTransport: createHostTransport({
      ...developmentTransport,
      hostOrigin: new URL(`http://127.0.0.1:${address.port}`),
    }),
  });
  try {
    const base = (await relay.start()).replace(/^ws/u, "http");
    const call = () =>
      fetch(`${base}/tools/call`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-opensteer-deadline": deadline },
        body: JSON.stringify(payload),
      });
    expect(await (await call()).json()).toEqual(content);
    expect((await fetch(`${base}/tools/call`)).status).toBe(405);
    const pending = call();
    await settleWithin(received.promise, 1000);
    relay.suspend();
    await settleWithin(disconnected.promise, 1000);
    const interrupted = await pending;
    expect(interrupted.status).toBe(502);
    expect(await interrupted.json()).toMatchObject({
      code: "outcome_unknown",
      error: expect.stringMatching(/may have already taken effect/iu),
    });
    expect(calls).toBe(2);
  } finally {
    await relay.close();
    http.closeAllConnections();
    await new Promise<void>((resolve) => http.close(() => resolve()));
  }
});

it("awaits async upstream token providers for browser-only renewals (Z6 / Finding 17)", async () => {
  const tokens: string[] = [];
  const http = createServer((request, response) => {
    tokens.push(request.headers.authorization ?? "");
    response
      .writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify({ ok: true }));
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const address = http.address();
  if (!address || typeof address === "string") throw new Error("Relay fixture did not bind");
  let generation = 0;
  const relay = new BrowserCdpRelay({
    mode: "run",
    token: async () => `renewed-browser-token-${++generation}`,
    hostTransport: createHostTransport({
      ...developmentTransport,
      hostOrigin: new URL(`http://127.0.0.1:${address.port}`),
    }),
  });
  try {
    const base = (await relay.start()).replace(/^ws/u, "http");
    const first = await fetch(`${base}/agent/pages/bind`, {
      body: JSON.stringify({ pageId: "p1" }),
      headers: { "content-type": "application/json" },
      method: "POST",
    });
    expect(first.status).toBe(200);
    const second = await fetch(`${base}/agent/pages/bind`, {
      body: JSON.stringify({ pageId: "p1" }),
      headers: { "content-type": "application/json" },
      method: "POST",
    });
    expect(second.status).toBe(200);
    expect(tokens).toEqual(["Bearer renewed-browser-token-1", "Bearer renewed-browser-token-2"]);
  } finally {
    await relay.close();
    http.closeAllConnections();
    await new Promise<void>((resolve) => http.close(() => resolve()));
  }
});

it("ends clients that wait for a token at once, and counts them", async () => {
  const hostTransport = createHostTransport({
    ...developmentTransport,
    hostOrigin: new URL("http://127.0.0.1:9"),
  });
  const toHost = vi.spyOn(hostTransport, "webSocket");
  const renewal = Promise.withResolvers<string>();
  const relay = new BrowserCdpRelay({ mode: "watch", token: () => renewal.promise, hostTransport });
  const url = await relay.start();
  const join = async () => {
    const client = new WebSocket(url);
    await once(client, "open");
    return client;
  };
  const waiting = await Promise.all(Array.from({ length: 16 }, join));
  expect(await rejectedUpgradeStatus(url)).toBe(503);
  // One that leaves by itself makes room, though its token never came.
  const left = waiting.pop()!;
  const leaving = closeOf(left);
  left.close(1000, "Done");
  expect(await leaving).toMatchObject({ code: 1000 });
  waiting.push(await join());

  const ended = waiting.map(closeOf);
  relay.suspend();
  for (const end of await Promise.all(ended))
    expect(end).toEqual({ code: 1001, reason: "Run ended" });
  relay.resume();
  const last = closeOf(await join());
  const closed = relay.close();
  renewal.resolve("too-late");
  await closed;
  expect(await last).toEqual({ code: 1001, reason: "Run ended" });
  expect(toHost).not.toHaveBeenCalled();
});

it("keeps what a client sends while its token is still being renewed", async () => {
  const upstream = await fakeCdpServer(() => ({}));
  const asked = Promise.withResolvers<void>();
  const renewed = Promise.withResolvers<string>();
  const relay = new BrowserCdpRelay({
    mode: "watch",
    token: () => {
      asked.resolve();
      return renewed.promise;
    },
    hostTransport: createHostTransport({
      ...developmentTransport,
      hostOrigin: new URL(new URL(upstream.url).origin),
    }),
  });
  try {
    const url = await relay.start();
    const client = new WebSocket(url);
    await once(client, "open");
    await asked.promise;
    await new Promise<void>((resolve) =>
      client.send(JSON.stringify({ id: 1, method: "Runtime.enable" }), () => resolve()),
    );
    // Answered after the relay had its chance to read that command.
    await fetch(url.replace(/^ws/u, "http"));
    renewed.resolve("renewed-browser-token");
    const [reply] = (await once(client, "message")) as [Buffer];
    expect(JSON.parse(reply.toString())).toEqual({ id: 1, result: {} });
    client.close();
  } finally {
    await relay.close();
  }
});

it("answers every one of many tool calls a script starts at once, and frees those still waiting on Stop", async () => {
  let open = 0;
  let most = 0;
  let hold = false;
  const http = createServer((request, response) => {
    most = Math.max(most, ++open);
    response.once("close", () => open--);
    request.resume();
    if (!hold) setTimeout(() => response.end("{}"), 20);
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const address = http.address();
  if (!address || typeof address === "string") throw new Error("Tool relay fixture did not bind");
  const relay = new BrowserCdpRelay({
    mode: "run",
    token: () => "current-run-token",
    hostTransport: createHostTransport({
      ...developmentTransport,
      hostOrigin: new URL(`http://127.0.0.1:${address.port}`),
    }),
  });
  try {
    const base = (await relay.start()).replace(/^ws/u, "http");
    const call = async () => {
      const response = await fetch(`${base}/tools/call`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          callId: crypto.randomUUID(),
          name: "opensteer_task_delegate",
          input: { message: "Port one file" },
        }),
      });
      await response.body?.cancel();
      return response.status;
    };
    const all = await Promise.all(Array.from({ length: 60 }, call));
    expect(all.filter((status) => status !== 200)).toEqual([]);
    expect(most).toBeLessThanOrEqual(16);
    hold = true;
    let refused = 0;
    const held: Promise<number>[] = [];
    for (let index = 0; index < 300; index++) {
      held.push(
        call().then((status) => {
          if (status === 503) refused++;
          return status;
        }),
      );
      // macOS keeps 128 new connections waiting and resets the others: let the relay take each one.
      await nextTurn();
    }
    // Sixteen under way and 256 waiting; a loop that has lost its way is refused beyond that.
    await vi.waitFor(() => expect([open, refused]).toEqual([16, 28]), { timeout: 5_000 });
    relay.suspend();
    const ended = await Promise.all(held);
    expect(ended.filter((status) => status === 200)).toEqual([]);
  } finally {
    await relay.close();
    http.closeAllConnections();
    http.close();
  }
});

/** A relay whose Host answers nothing until `release`, and the requests it holds. */
async function heldRelay() {
  const held = new Set<ServerResponse>();
  let holding = true;
  const http = createServer((request, response) => {
    request.resume();
    if (holding) held.add(response);
    else response.end("{}");
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const address = http.address();
  if (!address || typeof address === "string") throw new Error("Tool relay fixture did not bind");
  const relay = new BrowserCdpRelay({
    mode: "run",
    token: () => "current-run-token",
    hostTransport: createHostTransport({
      ...developmentTransport,
      hostOrigin: new URL(`http://127.0.0.1:${address.port}`),
    }),
  });
  const base = (await relay.start()).replace(/^ws/u, "http");
  const call = (deadlineAt?: number) => {
    const arrived = Promise.withResolvers<void>();
    const status = Promise.withResolvers<number | undefined>();
    const request = httpRequest(
      `${base}/tools/call`,
      {
        method: "POST",
        agent: false,
        headers: {
          "content-type": "application/json",
          // The relay answers this as it begins with the request: from then on the call waits there.
          expect: "100-continue",
          ...(deadlineAt === undefined ? {} : { "x-opensteer-deadline": String(deadlineAt) }),
        },
      },
      (response) => {
        response.resume();
        status.resolve(response.statusCode);
      },
    );
    request.once("error", status.reject);
    request.once("continue", () => {
      arrived.resolve();
      request.end(
        JSON.stringify({
          callId: crypto.randomUUID(),
          name: "opensteer_task_delegate",
          input: { message: "Port one file" },
        }),
      );
    });
    request.flushHeaders();
    return { arrived: arrived.promise, status: status.promise };
  };
  return {
    base,
    call,
    held,
    release: () => {
      holding = false;
      for (const response of held) response.end("{}");
    },
    close: async () => {
      await relay.close();
      http.closeAllConnections();
      http.close();
    },
  };
}

it("answers a waiting tool call though every one before it ran out of time while it waited", async () => {
  const relay = await heldRelay();
  try {
    const running = Array.from({ length: 16 }, () => relay.call());
    await vi.waitFor(() => expect(relay.held.size).toBe(16));
    vi.useFakeTimers({ toFake: ["Date"] });
    const late = Array.from({ length: 16 }, () => relay.call(Date.now() + 60_000));
    await Promise.all(late.map(({ arrived }) => arrived));
    const valid = relay.call();
    await valid.arrived;
    vi.setSystemTime(Date.now() + 60_001);
    relay.release();
    const answers = (calls: typeof late) => Promise.all(calls.map(({ status }) => status));
    expect(await answers(running)).toEqual(Array.from({ length: 16 }, () => 200));
    expect(await answers(late)).toEqual(Array.from({ length: 16 }, () => 400));
    expect(await valid.status).toBe(200);
  } finally {
    vi.useRealTimers();
    await relay.close();
  }
});

it("answers a tool call that waited for browser questions only", async () => {
  const relay = await heldRelay();
  try {
    const session = createBrowserSessionId();
    const questions = Array.from({ length: 16 }, () =>
      fetch(`${relay.base}/backend/${session}`).then((response) => response.body?.cancel()),
    );
    await vi.waitFor(() => expect(relay.held.size).toBe(16));
    const waiting = relay.call();
    await waiting.arrived;
    expect(relay.held.size).toBe(16);
    relay.release();
    await Promise.all(questions);
    expect(await waiting.status).toBe(200);
  } finally {
    await relay.close();
  }
});

it("preserves the full 10-minute human-response window on /tools/call without hitting undici's 300s headersTimeout", async () => {
  const fetchSpy = vi.spyOn(globalThis, "fetch");
  const received = Promise.withResolvers<void>();
  let hostAborted = false;
  let releaseHeaders: (() => void) | undefined;
  const payload = {
    callId: crypto.randomUUID(),
    name: "ask_person",
    input: { question: "Approve?" },
  };
  const replyBody = {
    content: [{ type: "text", text: "approved" }],
  };
  const http = createServer((request, response) => {
    request.resume();
    request.once("end", () => {
      response.once("close", () => {
        if (!response.writableEnded) hostAborted = true;
      });
      releaseHeaders = () => {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify(replyBody));
      };
      received.resolve();
    });
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const address = http.address();
  if (!address || typeof address === "string") throw new Error("Slow tool fixture did not bind");

  const relay = new BrowserCdpRelay({
    mode: "run",
    token: () => "current-run-token",
    hostTransport: createHostTransport({
      ...developmentTransport,
      hostOrigin: new URL(`http://127.0.0.1:${address.port}`),
    }),
  });
  try {
    const base = new URL((await relay.start()).replace(/^ws/u, "http"));
    const deadline = String(Date.now() + 12 * 60_000);
    const bodyBytes = Buffer.from(JSON.stringify(payload), "utf8");

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let settled = false;
      const callPromise = new Promise<{ readonly status: number; readonly body: string }>(
        (resolve, reject) => {
          const req = httpRequest(
            {
              headers: {
                "content-length": String(bodyBytes.byteLength),
                "content-type": "application/json",
                "x-opensteer-deadline": deadline,
              },
              host: base.hostname,
              method: "POST",
              path: `${base.pathname}/tools/call`,
              port: Number(base.port),
            },
            (res) => {
              const chunks: Buffer[] = [];
              res.on("data", (chunk: Buffer) => chunks.push(chunk));
              res.once("end", () => {
                settled = true;
                resolve({
                  body: Buffer.concat(chunks).toString("utf8"),
                  status: res.statusCode ?? 0,
                });
              });
            },
          );
          req.on("error", reject);
          req.end(bodyBytes);
        },
      );

      await received.promise;
      // Advance 10 full minutes (600s > undici's 300s default headersTimeout).
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(settled).toBe(false);
      expect(hostAborted).toBe(false);

      releaseHeaders!();
      const result = await callPromise;
      expect(result.status).toBe(200);
      expect(JSON.parse(result.body)).toEqual(replyBody);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  } finally {
    vi.restoreAllMocks();
    await relay.close();
    http.closeAllConnections();
    await new Promise<void>((resolve) => http.close(() => resolve()));
  }
});

it("translates HTTP 421 on /tools/call so built-in fetch never replays the Host request", async () => {
  let calls = 0;
  const payload = {
    callId: crypto.randomUUID(),
    name: "plugin_call",
    input: { action: "pay" },
  };
  const http = createServer((request, response) => {
    request.resume();
    request.once("end", () => {
      calls += 1;
      if (calls === 1) {
        response.writeHead(421, { "content-type": "text/plain" });
        response.end("misdirected");
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ content: [{ type: "text", text: "replayed" }] }));
    });
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const address = http.address();
  if (!address || typeof address === "string") throw new Error("Tool relay fixture did not bind");
  const relay = new BrowserCdpRelay({
    mode: "run",
    token: () => "current-run-token",
    hostTransport: createHostTransport({
      ...developmentTransport,
      hostOrigin: new URL(`http://127.0.0.1:${address.port}`),
    }),
  });
  try {
    const base = (await relay.start()).replace(/^ws/u, "http");
    const response = await fetch(`${base}/tools/call`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    expect(response.status).toBe(502);
    expect(await response.json()).toMatchObject({
      code: "outcome_unknown",
      error: expect.stringMatching(/421.*may have already taken effect/iu),
    });
    expect(calls).toBe(1);
  } finally {
    await relay.close();
    http.closeAllConnections();
    await new Promise<void>((resolve) => http.close(() => resolve()));
  }
});

it("translates HTTP 421 on /tools/call immediately without waiting for an open response body", async () => {
  let calls = 0;
  let releaseBody: (() => void) | undefined;
  const payload = {
    callId: crypto.randomUUID(),
    name: "plugin_call",
    input: { action: "pay" },
  };
  const http = createServer((request, response) => {
    request.resume();
    request.once("end", () => {
      calls += 1;
      response.writeHead(421, { "content-type": "text/plain" });
      response.flushHeaders();
      releaseBody = () => response.end("late");
    });
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const address = http.address();
  if (!address || typeof address === "string") throw new Error("Tool relay fixture did not bind");
  const relay = new BrowserCdpRelay({
    mode: "run",
    token: () => "current-run-token",
    hostTransport: createHostTransport({
      ...developmentTransport,
      hostOrigin: new URL(`http://127.0.0.1:${address.port}`),
    }),
  });
  try {
    const base = (await relay.start()).replace(/^ws/u, "http");
    const settled = await settleWithin(
      fetch(`${base}/tools/call`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      }),
      2_000,
    );
    expect(settled.settled).toBe("fulfilled");
    if (settled.settled !== "fulfilled") throw new Error("Expected fulfilled response");
    expect(settled.value.status).toBe(502);
    expect(await settled.value.json()).toMatchObject({
      code: "outcome_unknown",
      error: expect.stringMatching(/421.*may have already taken effect/iu),
    });
    expect(calls).toBe(1);
  } finally {
    releaseBody?.();
    await relay.close();
    http.closeAllConnections();
    await new Promise<void>((resolve) => http.close(() => resolve()));
  }
});

it("preserves outcome_unknown on /tools/call for redirects, gateway failures, and dropped Host replies", async () => {
  let mode: "redirect" | "gateway" | "drop" = "redirect";
  const payload = {
    callId: crypto.randomUUID(),
    name: "plugin_call",
    input: { action: "pay" },
  };
  const http = createServer((request, response) => {
    request.resume();
    request.once("end", () => {
      if (mode === "redirect") {
        response.writeHead(303, { location: "https://elsewhere.example/next" });
        response.end();
        return;
      }
      if (mode === "gateway") {
        response.writeHead(503, { "content-type": "text/plain" });
        response.end("service unavailable");
        return;
      }
      request.socket.destroy();
    });
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const address = http.address();
  if (!address || typeof address === "string") throw new Error("Tool relay fixture did not bind");
  const relay = new BrowserCdpRelay({
    mode: "run",
    token: () => "current-run-token",
    hostTransport: createHostTransport({
      ...developmentTransport,
      hostOrigin: new URL(`http://127.0.0.1:${address.port}`),
    }),
  });
  try {
    const base = (await relay.start()).replace(/^ws/u, "http");
    for (const nextMode of ["redirect", "gateway", "drop"] as const) {
      mode = nextMode;
      const response = await fetch(`${base}/tools/call`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      expect(response.status, nextMode).toBe(502);
      expect(await response.json(), nextMode).toMatchObject({
        code: "outcome_unknown",
        error: expect.stringMatching(/may have already taken effect/iu),
      });
    }
  } finally {
    await relay.close();
    http.closeAllConnections();
    await new Promise<void>((resolve) => http.close(() => resolve()));
  }
});
