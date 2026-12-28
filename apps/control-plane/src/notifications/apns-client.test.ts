import { maximumPreviewMessage } from "./notification-preview.test-support.js";
import { generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import { constants, createServer, type ServerHttp2Stream } from "node:http2";
import type { AddressInfo } from "node:net";
import { createId } from "@opensteer/core";
import { decodeProtectedHeader, decodeJwt } from "jose";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { ApnsClient, type ApnsTransport } from "./apns-client.js";
import { notificationMessage } from "./notification-message.js";

/** Where a client without a transport of its own connects instead of Apple. */
const apple = vi.hoisted(() => ({ origin: "" }));
vi.mock("node:http2", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:http2")>();
  return { ...original, connect: () => original.connect(apple.origin) };
});

const deploymentId = createId("deployment");
const threadId = createId("thread");
const token = "a".repeat(64);
const expiresAt = new Date("2026-09-14T12:02:00.000Z");
let privateKeyPem: string;

beforeAll(() => {
  const pair = generateKeyPairSync("ec", { namedCurve: "P-256" });
  privateKeyPem = pair.privateKey.export({ format: "pem", type: "pkcs8" }).toString();
});

function client(transport?: ApnsTransport, now = () => new Date("2026-09-14T12:00:00.000Z")) {
  return new ApnsClient({
    keyId: "ABCDE12345",
    now,
    privateKeyPem,
    teamId: "TEAM123456",
    topic: "com.opensteer.mobile",
    ...(transport ? { transport } : {}),
  });
}

function send(instance: ApnsClient, apsEnvironment: "development" | "production" = "development") {
  return instance.send({
    apsEnvironment,
    expiresAt,
    message: notificationMessage({
      deploymentId,
      kind: "request-opened",
      requestId: null,
      threadId,
    }),
    collapseKey: `${threadId}:request-opened`,
    token,
  });
}

describe("ApnsClient", () => {
  it("routes each device to its own origin and shares the provider token", async () => {
    const transport = vi.fn<ApnsTransport>(async () => ({ body: "", status: 200 }));
    const instance = client(transport);
    await send(instance, "development");
    await send(instance, "production");
    expect(transport.mock.calls.map(([request]) => request.origin)).toEqual([
      "https://api.sandbox.push.apple.com",
      "https://api.push.apple.com",
    ]);
    expect(transport.mock.calls[0]?.[0].headers.authorization).toBe(
      transport.mock.calls[1]?.[0].headers.authorization,
    );
    instance.close();
  });

  it("signs an ES256 provider token naming the key and team", async () => {
    const transport = vi.fn<ApnsTransport>(async () => ({ body: "", status: 200 }));

    await expect(send(client(transport))).resolves.toEqual({
      outcome: "accepted",
      status: "delivered",
    });

    const request = transport.mock.calls[0]?.[0];
    const provider = request?.headers.authorization?.replace("bearer ", "") ?? "";
    expect(decodeProtectedHeader(provider)).toEqual({ alg: "ES256", kid: "ABCDE12345" });
    expect(decodeJwt(provider).iss).toBe("TEAM123456");
  });

  it("sends an alert collapsed on its Thread and kind and expiring with the notification", async () => {
    const transport = vi.fn<ApnsTransport>(async () => ({ body: "", status: 200 }));

    await send(client(transport));

    const request = transport.mock.calls[0]?.[0];
    expect(request?.path).toBe(`/3/device/${token}`);
    expect(request?.headers["apns-topic"]).toBe("com.opensteer.mobile");
    expect(request?.headers["apns-push-type"]).toBe("alert");
    expect(request?.headers["apns-collapse-id"]).toBe(`${threadId}:request-opened`);
    expect(request?.headers["apns-expiration"]).toBe(String(expiresAt.getTime() / 1_000));
    expect(JSON.parse(request?.body ?? "{}")).toMatchObject({
      aps: {
        alert: { body: "Input needed", title: "Opensteer" },
        "thread-id": `${deploymentId}:${threadId}`,
      },
      deploymentId,
      kind: "request-opened",
      threadId,
      body: { deepLink: `com.opensteer.mobile:/deployments/${deploymentId}/threads/${threadId}` },
    });
  });

  it("sends the access alert with a link to the agent and no task", async () => {
    const transport = vi.fn<ApnsTransport>(async () => ({ body: "", status: 200 }));
    const agentConnectionId = createId("agentConnection");
    const message = notificationMessage({
      deploymentId,
      kind: "agent-access",
      agentConnectionId,
      requestId: null,
      threadId: null,
    });
    await client(transport).send({
      apsEnvironment: "development",
      expiresAt,
      message,
      collapseKey: createId("notification"),
      token,
    });
    const payload = JSON.parse(transport.mock.calls[0]![0].body);
    expect(payload.aps.alert).toEqual({ title: "Opensteer", body: "An agent got access" });
    expect(payload.body).toEqual({ deepLink: message.data.deepLink });
    expect(payload.body.deepLink).toContain(`/agents/${agentConnectionId}`);
    expect(payload).not.toHaveProperty("threadId");
  });

  it("fits a maximum preview in APNs and requests native decryption", async () => {
    const transport = vi.fn<ApnsTransport>(async () => ({ body: "", status: 200 }));
    const message = maximumPreviewMessage();
    await client(transport).send({
      apsEnvironment: "development",
      expiresAt,
      message,
      collapseKey: "osn1_" + "x".repeat(43),
      token,
    });
    const request = transport.mock.calls[0]![0];
    expect(Buffer.byteLength(request.body)).toBeLessThanOrEqual(4096);
    const payload = JSON.parse(request.body);
    expect(payload.aps).toEqual({
      alert: { body: "Input needed", title: "Opensteer" },
      sound: "default",
      "mutable-content": 1,
      "thread-id": `${message.data.deploymentId}:${message.data.threadId}`,
    });
    expect(payload.preview).toBe(message.data.preview);
    expect(payload.body).toEqual({ deepLink: message.data.deepLink });
    expect(payload.body).not.toHaveProperty("preview");
  });

  it.each([{ threadId: "thread", expected: "thread" }])(
    "groups by the most specific target: $expected",
    async ({ expected, ...target }) => {
      const transport = vi.fn<ApnsTransport>(async () => ({ body: "", status: 200 }));
      const message = notificationMessage({
        deploymentId,
        kind: "request-opened",
        requestId: null,
        threadId: null,
      });
      await client(transport).send({
        apsEnvironment: "development",
        expiresAt,
        message: { ...message, data: { ...message.data, ...target } },
        collapseKey: "group",
        token,
      });
      const payload = JSON.parse(transport.mock.calls[0]![0].body);
      expect(payload.aps["thread-id"]).toBe(`${deploymentId}:${expected}`);
    },
  );

  it("does not expose arbitrary provider or transport text", async () => {
    const secret = "private-ciphertext";
    expect(
      JSON.stringify(
        await send(
          client(async () => {
            throw new Error(secret);
          }),
        ),
      ),
    ).not.toContain(secret);
    expect(
      JSON.stringify(
        await send(client(async () => ({ body: JSON.stringify({ reason: secret }), status: 400 }))),
      ),
    ).not.toContain(secret);
  });

  it("reuses one provider token inside its lifetime and mints a new one after", async () => {
    const transport = vi.fn<ApnsTransport>(async () => ({ body: "", status: 200 }));
    let now = new Date("2026-09-14T12:00:00.000Z");
    const instance = client(transport, () => now);

    await send(instance);
    await send(instance);
    now = new Date("2026-09-14T13:00:00.000Z");
    await send(instance);

    const providers = transport.mock.calls.map(([call]) => call.headers.authorization);
    expect(providers[0]).toBe(providers[1]);
    expect(providers[2]).not.toBe(providers[0]);
  });

  it("makes one provider token for all alerts sent at once, at first and once it is old", async () => {
    const transport = vi.fn<ApnsTransport>(async () => ({ body: "", status: 200 }));
    let now = new Date("2026-09-14T12:00:00.000Z");
    const instance = client(transport, () => now);
    const tokens = () => new Set(transport.mock.calls.map(([call]) => call.headers.authorization));
    const sendTen = () => Promise.all(Array.from({ length: 10 }, () => send(instance)));

    await sendTen();
    expect(tokens().size).toBe(1);
    now = new Date("2026-09-14T13:00:00.000Z");
    await sendTen();
    expect(transport).toHaveBeenCalledTimes(20);
    expect(tokens().size).toBe(2);
  });

  it.each([
    [410, '{"reason":"Unregistered"}', "apns:Unregistered"],
    [400, '{"reason":"BadDeviceToken"}', "apns:BadDeviceToken"],
    [400, '{"reason":"DeviceTokenNotForTopic"}', "apns:DeviceTokenNotForTopic"],
  ])("ends the registration on HTTP %i %s", async (status, body, outcome) => {
    await expect(send(client(async () => ({ body, status })))).resolves.toEqual({
      outcome,
      status: "unregistered",
    });
  });

  it("retries a throttled or broken Apple", async () => {
    await expect(
      send(client(async () => ({ body: '{"reason":"TooManyRequests"}', status: 429 }))),
    ).resolves.toMatchObject({ status: "retry" });
    await expect(
      send(client(async () => ({ body: '{"reason":"InternalServerError"}', status: 500 }))),
    ).resolves.toMatchObject({ status: "retry" });
    await expect(
      send(
        client(async () => {
          throw new Error("socket hang up");
        }),
      ),
    ).resolves.toMatchObject({ status: "retry" });
  });

  it.each<[string, (stream: ServerHttp2Stream, drop: () => void) => void]>([
    ["resets the stream", (stream) => stream.close(constants.NGHTTP2_NO_ERROR)],
    ["cancels the stream", (stream) => stream.close(constants.NGHTTP2_CANCEL)],
    ["closes the connection", (stream) => stream.session?.destroy()],
    ["drops the connection", (_stream, drop) => drop()],
  ])("sends the alert again when Apple %s without an answer", async (_how, end) => {
    const server = createServer();
    // The session exposes a protected socket. Drop the test server's actual connection.
    let drop: () => void;
    server.once("connection", (socket) => {
      drop = () => socket.destroy();
    });
    let received = 0;
    server.on("stream", (stream: ServerHttp2Stream) => {
      stream.on("error", () => undefined);
      received += 1;
      if (received === 1) return end(stream, drop);
      stream.respond({ ":status": 200 });
      stream.end();
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    apple.origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const instance = client();
    try {
      await expect(send(instance)).resolves.toEqual({ outcome: "apns:transport", status: "retry" });
      await expect(send(instance)).resolves.toEqual({ outcome: "accepted", status: "delivered" });
    } finally {
      instance.close();
      server.close();
    }
  });

  it("gives up on a message Apple will keep refusing", async () => {
    await expect(
      send(client(async () => ({ body: '{"reason":"PayloadTooLarge"}', status: 413 }))),
    ).resolves.toEqual({ outcome: "apns:413:PayloadTooLarge", status: "rejected" });
  });
});
