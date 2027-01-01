import { createId } from "@opensteer/core";
import {
  apiVersionHeaders,
  hostApiVersion,
  hostApiCurrentHeader,
  hostApiVersionHeader,
} from "@opensteer/deployment-authority";
import { unsupportedVersionCloseCode } from "@opensteer/protocol";
import { RealtimeHub } from "@opensteer/orchestration";
import { ScopedHostMessageSchema } from "@opensteer/protocol/personal-sync";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo, Socket } from "node:net";
import WebSocket from "ws";
import { describe, expect, it, vi } from "vitest";
import { signHostDiscovery } from "../identity/host-keys.js";
import { createHostServer, type HostServerDependencies } from "../server.js";
import { hostServerTestDependencies } from "./host-server-test-harness.js";

const readCut = vi.hoisted(() => vi.fn());
vi.mock(import("./personal-reads.js"), async (original) => {
  const { createPersonalReads } = await original();
  return {
    createPersonalReads: (...args: Parameters<typeof createPersonalReads>) => ({
      ...createPersonalReads(...args),
      readCut,
    }),
  };
});

const deploymentId = createId("deployment");
const ownerId = createId("user");
const epoch = randomUUID();
const discovery = signHostDiscovery(generateKeyPairSync("ed25519"), {
  canonicalOrigin: "https://opensteer.example",
  deploymentId,
  deploymentShape: { kind: "personal" },
  hostInstanceId: createId("hostInstance"),
  hostKey: { algorithm: "Ed25519" },
});
const shellCursor = {
  deploymentId,
  epoch,
  viewerId: ownerId,
  scopeKey: "shell",
  afterSequence: "0",
};
const attach = {
  type: "client.attach",
  apiVersion: hostApiVersion,
  generation: 1,
  interests: [],
  installed: {},
};

describe("personal realtime negotiation", () => {
  it.each([63, 62])(
    "instructs a v%i realtime caller to update before reading any Personal state",
    async (version) => {
      readCut.mockClear();
      await using peer = await realtimeSocket();
      const closed = once(peer.socket, "close");
      peer.socket.send(JSON.stringify({ ...attach, apiVersion: version }));
      const [code, reason] = await deadline(closed);
      expect(code).toBe(unsupportedVersionCloseCode);
      expect(String(reason)).toContain("Update Opensteer");
      expect(readCut).not.toHaveBeenCalled();
    },
  );

  it("rejects main's v63 version headers before attaching", async () => {
    readCut.mockClear();
    await using peer = await realtimeSocket();
    const response = await peer.app.inject({
      method: "GET",
      url: "/v1/realtime",
      headers: { [hostApiVersionHeader]: "63", [hostApiCurrentHeader]: "63" },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({
      error: {
        reason: "unsupported-version",
        message: expect.stringContaining("Update Opensteer"),
      },
    });
    expect(readCut).not.toHaveBeenCalled();
  });

  it("passes the current version's resume cursor to the scoped reader", async () => {
    const cursor = { ...shellCursor, afterSequence: "41" };
    readCut.mockReset().mockResolvedValue({ throughSequence: "41", cursor, frames: [] });
    await using peer = await realtimeSocket();
    const message = once(peer.socket, "message");
    peer.socket.send(JSON.stringify({ ...attach, cursor }));
    const [raw] = await deadline(message);
    expect(ScopedHostMessageSchema.parse(JSON.parse(String(raw)))).toEqual({
      type: "host.synchronized",
      generation: 1,
      subscriptionId: "shell",
      throughSequence: "41",
      scope: { kind: "shell" },
    });
    expect(readCut).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ user: expect.objectContaining({ id: ownerId }) }),
      "canonical",
      { kind: "shell" },
      cursor,
      undefined,
      undefined,
      expect.objectContaining({ atLeast: expect.any(String) }),
      false,
    );
  });

  it("sends an app its first cut compressed", async () => {
    const title = "A task about the same build as every other one";
    readCut.mockReset().mockResolvedValue({
      throughSequence: "1",
      cursor: { ...shellCursor, afterSequence: "1" },
      frames: [
        {
          type: "host.snapshot",
          scope: { kind: "shell" },
          throughSequence: "1",
          snapshot: { titles: Array.from({ length: 600 }, () => title) },
        },
      ],
    });
    await using peer = await realtimeSocket();
    expect(peer.socket.extensions).toContain("permessage-deflate");
    const wire = (peer.socket as unknown as { _socket: Socket })._socket;
    const before = wire.bytesRead;
    const first = once(peer.socket, "message");
    peer.socket.send(JSON.stringify(attach));
    const [data] = await deadline(first);
    const text = String(data);
    expect(JSON.parse(text)).toMatchObject({ type: "host.snapshot" });
    expect(text.length).toBeGreaterThan(25_000);
    expect(wire.bytesRead - before).toBeLessThan(text.length / 10);
  });

  it("compresses a large batch of task changes on resume", async () => {
    const changes = Array.from({ length: 20 }, (_, ordinal) => ({
      sequence: "1",
      ordinal,
      operation: "remove",
      entityKind: "task",
      entityId: createId("thread"),
    }));
    readCut.mockReset().mockResolvedValue({
      throughSequence: "1",
      cursor: { ...shellCursor, afterSequence: "1" },
      frames: [
        {
          type: "host.changes",
          scope: { kind: "shell" },
          fromSequence: "0",
          throughSequence: "1",
          changes,
        },
      ],
    });
    await using peer = await realtimeSocket();
    const wire = (peer.socket as unknown as { _socket: Socket })._socket;
    const before = wire.bytesRead;
    const first = once(peer.socket, "message");
    peer.socket.send(JSON.stringify({ ...attach, cursor: shellCursor }));
    const [data] = await deadline(first);
    const text = String(data);
    expect(ScopedHostMessageSchema.parse(JSON.parse(text))).toMatchObject({
      type: "host.changes",
      changes,
    });
    expect(wire.bytesRead - before).toBeLessThan(text.length / 2);
  });

  it("agrees on no compression with an app that offers none", async () => {
    await using peer = await realtimeSocket({ perMessageDeflate: false });
    expect(peer.socket.extensions).toBe("");
  });

  it.each([32, 8 * 1024])(
    "rejects a %i KiB input while the scoped read is pending",
    async (size) => {
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      readCut.mockReset().mockImplementation(async () => {
        entered.resolve();
        await release.promise;
        return { throughSequence: "0", cursor: shellCursor, frames: [] };
      });
      await using peer = await realtimeSocket();
      try {
        peer.socket.send(JSON.stringify(attach));
        await deadline(entered.promise);
        const closed = once(peer.socket, "close");
        peer.socket.send(JSON.stringify({ type: "client.ping", nonce: "x".repeat(size * 1024) }));
        await expect(deadline(closed)).resolves.toEqual([1009, expect.any(Buffer)]);
      } finally {
        release.resolve();
      }
    },
  );
});

const deadline = <T>(pending: Promise<T>) =>
  withTimeout(pending, 2_000, {
    timeoutError: () => new Error("Personal realtime did not respond"),
  });

async function realtimeSocket(options: WebSocket.ClientOptions = {}) {
  const app = await createHostServer(
    hostServerTestDependencies({
      authenticator: {
        authenticateSessionContext: async () => ({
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
        }),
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
  await app.listen({ host: "127.0.0.1", port: 0 });
  const { port } = app.server.address() as AddressInfo;
  const socket = new WebSocket(`ws://127.0.0.1:${port}/v1/realtime`, {
    ...options,
    headers: apiVersionHeaders(),
  });
  try {
    await deadline(once(socket, "open"));
  } catch (error) {
    socket.terminate();
    await app.close();
    throw error;
  }
  return {
    app,
    socket,
    async [Symbol.asyncDispose]() {
      socket.terminate();
      await app.close();
    },
  };
}
