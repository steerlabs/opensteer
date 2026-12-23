import { generateKeyPairSync, randomBytes } from "node:crypto";
import { once } from "node:events";
import { connect, type AddressInfo } from "node:net";
import { createId, OpensteerError } from "@opensteer/core";
import { apiVersionHeaders, hostApiVersion } from "@opensteer/deployment-authority";
import { RealtimeHub } from "@opensteer/orchestration";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { signHostDiscovery } from "../identity/host-keys.js";
import { createHostServer, type HostServerDependencies } from "../server.js";
import { hostServerTestDependencies } from "./host-server-test-harness.js";

const closers: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
});

const deadline = <T>(pending: Promise<T>, message: string, ms = 2_000) =>
  withTimeout(pending, ms, { timeoutError: () => new Error(message) });

const ownerId = createId("user");
const discovery = signHostDiscovery(generateKeyPairSync("ed25519"), {
  canonicalOrigin: "https://opensteer.example",
  deploymentId: createId("deployment"),
  deploymentShape: { kind: "personal" },
  hostInstanceId: createId("hostInstance"),
  hostKey: { algorithm: "Ed25519" },
});

interface RawReply {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  readonly ended: Promise<void>;
  readonly closed: Promise<void>;
  readonly destroy: () => void;
  readonly write: (text: string) => void;
}

async function startHost(): Promise<{ readonly port: number }> {
  const app = await createHostServer(
    hostServerTestDependencies({
      authenticator: {
        authenticateSessionContext: async (headers: Record<string, string | undefined>) => {
          if (headers.authorization !== "Bearer valid") {
            throw new OpensteerError({ code: "unauthorized", message: "Authentication required" });
          }
          if (headers.origin !== "https://opensteer.example") {
            throw new OpensteerError({ code: "forbidden", message: "Origin not allowed" });
          }
          return {
            credentialKind: "browser-cookie",
            surface: "canonical",
            session: {
              absoluteExpiresAt: "2099-09-15T00:00:00.000Z",
              createdAt: "2026-09-15T00:00:00.000Z",
              expiresAt: "2099-09-15T00:00:00.000Z",
              id: createId("authSession"),
              user: {
                disabledAt: null,
                displayName: "Owner",
                email: "owner@example.com",
                emailVerified: true,
                id: ownerId,
                image: null,
              },
            },
          };
        },
        identity: {
          configuration: async () => ({ localPasswordEnabled: true, oidcProviders: [] }),
          nativeOpenIdConfiguration: () => undefined,
        },
      } as unknown as HostServerDependencies["authenticator"],
      discovery,
      store: { recordHarnessCatalogs: vi.fn() } as unknown as HostServerDependencies["store"],
      realtime: new RealtimeHub(),
    }),
  );
  closers.push(() => app.close());
  await app.listen({ host: "127.0.0.1", port: 0 });
  return { port: (app.server.address() as AddressInfo).port };
}

function sendRawUpgrade(
  port: number,
  path: string,
  extraHeaders: Readonly<Record<string, string>> = {},
  options: { readonly includeKey?: boolean } = {},
): Promise<RawReply> {
  return new Promise((resolve, reject) => {
    const socket = connect({ allowHalfOpen: true, host: "127.0.0.1", port });
    closers.push(async () => socket.destroy());
    const ended = new Promise<void>((done) => socket.once("end", () => done()));
    const closed = new Promise<void>((done) => socket.once("close", () => done()));
    socket.on("error", () => undefined);
    let raw = Buffer.alloc(0);
    let settled = false;
    const finish = (reply: RawReply) => {
      if (settled) return;
      settled = true;
      resolve(reply);
    };
    socket.on("connect", () => {
      const lines = [
        `GET ${path} HTTP/1.1`,
        `Host: 127.0.0.1:${port}`,
        "Connection: Upgrade",
        "Upgrade: websocket",
        "Sec-WebSocket-Version: 13",
        ...(options.includeKey === false
          ? []
          : [`Sec-WebSocket-Key: ${randomBytes(16).toString("base64")}`]),
        ...Object.entries(extraHeaders).map(([name, value]) => `${name}: ${value}`),
        "",
        "",
      ];
      socket.write(lines.join("\r\n"));
    });
    socket.on("data", (chunk: Buffer) => {
      raw = Buffer.concat([raw, chunk]);
      const split = raw.indexOf("\r\n\r\n");
      if (split === -1) return;
      const head = raw.subarray(0, split).toString("latin1");
      const [statusLine, ...headerLines] = head.split("\r\n");
      const headers: Record<string, string> = {};
      for (const line of headerLines) {
        const colon = line.indexOf(":");
        if (colon !== -1) {
          headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
        }
      }
      const length = Number(headers["content-length"] ?? "0");
      const bodyBytes = raw.subarray(split + 4);
      if (Number.isFinite(length) && bodyBytes.length < length) return;
      finish({
        status: Number(statusLine?.split(" ")[1] ?? "0"),
        headers,
        body: bodyBytes.subarray(0, length).toString("utf8"),
        ended,
        closed,
        destroy: () => socket.destroy(),
        write: (text: string) => {
          if (!socket.destroyed && socket.writable) socket.write(text);
        },
      });
    });
    socket.once("close", () => {
      if (!settled) reject(new Error("Socket closed before response"));
    });
  });
}

describe("refused WebSocket upgrades close their connection", () => {
  it.each([
    {
      name: "400 when protocol version is missing",
      path: "/v1/realtime",
      headers: {},
      status: 400,
      message: "Update Opensteer",
    },
    {
      name: "401 when credentials are missing",
      path: `/v1/realtime?opensteer_api_version=${hostApiVersion}`,
      headers: { origin: "https://opensteer.example" },
      status: 401,
      message: "Authentication required",
    },
    {
      name: "403 when Origin is not allowed",
      path: `/v1/realtime?opensteer_api_version=${hostApiVersion}`,
      headers: { authorization: "Bearer valid", origin: "https://other.example" },
      status: 403,
      message: "Origin not allowed",
    },
    {
      name: "404 when the path does not exist",
      path: `/v1/no-such-socket?opensteer_api_version=${hostApiVersion}`,
      headers: { authorization: "Bearer valid", origin: "https://opensteer.example" },
      status: 404,
      message: undefined,
    },
  ])("answers Connection: close and ends the socket on $name", async (scenario) => {
    const { port } = await startHost();
    const reply = await deadline(
      sendRawUpgrade(port, scenario.path, scenario.headers),
      `No response to ${scenario.name}`,
    );
    try {
      expect(reply.status).toBe(scenario.status);
      expect(reply.headers.connection?.toLowerCase()).toBe("close");
      if (scenario.message) expect(reply.body).toContain(scenario.message);
      // Even if a proxy attempts to keep or reuse the socket, the server ends it immediately.
      reply.write(`GET /healthz HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`);
      // It may have closed first, and then this write is answered with a reset rather than an end.
      await deadline(
        Promise.race([reply.ended, reply.closed]),
        `Server left socket open after ${scenario.status} refusal`,
        1_500,
      );
    } finally {
      reply.destroy();
    }
  });

  it("answers Connection: close and ends the socket on a malformed WebSocket handshake", async () => {
    const { port } = await startHost();
    const reply = await deadline(
      sendRawUpgrade(
        port,
        `/v1/realtime?opensteer_api_version=${hostApiVersion}`,
        { authorization: "Bearer valid", origin: "https://opensteer.example" },
        { includeKey: false },
      ),
      "No response to malformed upgrade",
    );
    try {
      expect(reply.status).toBe(400);
      expect(reply.headers.connection?.toLowerCase()).toBe("close");
      await deadline(reply.ended, "Server left socket open after malformed upgrade", 1_500);
    } finally {
      reply.destroy();
    }
  });

  it("still accepts valid WebSocket upgrades and keeps ordinary HTTP keep-alive working", async () => {
    const { port } = await startHost();
    const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/realtime`, {
      headers: {
        ...apiVersionHeaders(),
        authorization: "Bearer valid",
        origin: "https://opensteer.example",
      },
    });
    ws.on("error", () => undefined);
    try {
      await deadline(once(ws, "open"), "Valid WebSocket did not open");
    } finally {
      ws.terminate();
    }

    // Two ordinary HTTP requests over one keep-alive connection both succeed.
    const answers = await deadline(
      new Promise<string>((resolve, reject) => {
        const socket = connect({ host: "127.0.0.1", port });
        let data = "";
        socket.on("error", reject);
        socket.on("connect", () => {
          socket.write(`GET /healthz HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`);
        });
        let sentSecond = false;
        socket.on("data", (chunk) => {
          data += chunk.toString("utf8");
          if (!sentSecond && data.includes('"ok":true')) {
            sentSecond = true;
            socket.write(
              `GET /healthz HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`,
            );
          }
        });
        socket.on("end", () => resolve(data));
      }),
      "HTTP keep-alive requests did not finish",
    );
    expect(answers.match(/HTTP\/1\.1 200 OK/g)).toHaveLength(2);
  });
});
