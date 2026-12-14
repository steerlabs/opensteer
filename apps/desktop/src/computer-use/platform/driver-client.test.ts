import { randomBytes } from "node:crypto";
import { getEventListeners } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { computerUseDriverMaxFrameBytes, encodeDriverFrame } from "@opensteer/protocol";
import {
  v12WireParams,
  v12WireResults,
} from "@opensteer/protocol/test-support/computer-use-driver-wire";
import { LengthPrefixedJsonReader } from "@opensteer/shared/lengthPrefixedJson";
import { ComputerUseDriverClient } from "./driver-client.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

interface Frame {
  readonly id: number;
  readonly method: string;
  readonly params: unknown;
}

/** A driver endpoint whose answer to each frame the test decides; `null` leaves it unanswered. */
async function fakeEndpoint(answer: (frame: Frame, socket: Socket) => unknown): Promise<{
  readonly endpoint: string;
  readonly sockets: Socket[];
  readonly closed: Set<Socket>;
  readonly received: Frame[];
}> {
  const root = await mkdtemp(path.join(process.platform === "darwin" ? "/tmp" : tmpdir(), "oscd-"));
  const endpoint =
    process.platform === "win32"
      ? `\\\\.\\pipe\\opensteer-driver-client-test-${randomBytes(6).toString("hex")}`
      : path.join(root, "driver.sock");
  const sockets: Socket[] = [];
  const closed = new Set<Socket>();
  const received: Frame[] = [];
  const server: Server = createServer((socket) => {
    sockets.push(socket);
    socket.on("close", () => closed.add(socket));
    socket.on("error", () => undefined);
    const reader = new LengthPrefixedJsonReader(computerUseDriverMaxFrameBytes);
    socket.on("data", (chunk: Buffer) => {
      for (const frame of reader.push(chunk) as Frame[]) {
        received.push(frame);
        const result = answer(frame, socket);
        if (result === null || socket.destroyed) continue;
        socket.write(
          encodeDriverFrame(
            result instanceof Error
              ? { id: frame.id, error: { code: result.message, message: "Refused." } }
              : { id: frame.id, result },
          ),
        );
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(endpoint, resolve));
  cleanups.push(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  });
  return { endpoint, sockets, closed, received };
}

function client(endpoint: string): ComputerUseDriverClient {
  const driver = new ComputerUseDriverClient({ endpoint, clientVersion: "0.1.219" });
  cleanups.push(() => driver.close());
  return driver;
}

const permissions = v12WireResults["permissions.get"];

describe("the v12 driver client", () => {
  it("closes a socket whose hello failed, and the next handshake opens a fresh one", async () => {
    let hellos = 0;
    const fake = await fakeEndpoint((frame) =>
      frame.method === "hello"
        ? ++hellos === 1
          ? new Error("failed")
          : v12WireResults.hello
        : permissions,
    );
    const driver = client(fake.endpoint);
    await expect(driver.handshake()).rejects.toMatchObject({ code: "failed" });
    expect(driver.connected).toBe(false);
    await vi.waitFor(() => expect(fake.closed.has(fake.sockets[0]!)).toBe(true));

    await expect(driver.request("permissions.get", {})).resolves.toMatchObject({
      remedies: permissions.remedies,
    });
    expect(fake.sockets).toHaveLength(2);
    expect(fake.closed.has(fake.sockets[1]!)).toBe(false);
  });

  it("never adopts a connection the driver cut off during its hello", async () => {
    let hellos = 0;
    const fake = await fakeEndpoint((frame, socket) => {
      if (frame.method !== "hello") return permissions;
      if (++hellos === 1) {
        socket.destroy();
        return null;
      }
      return v12WireResults.hello;
    });
    const driver = client(fake.endpoint);
    const disconnects = vi.fn();
    driver.onDisconnect(disconnects);
    await expect(driver.handshake()).rejects.toMatchObject({ code: "failed" });
    expect(driver.connected).toBe(false);
    await expect(driver.request("permissions.get", {})).resolves.toBeDefined();
    expect(driver.connected).toBe(true);
    expect(fake.sockets).toHaveLength(2);
  });

  it("closes a socket that was mid-hello when the client closed", async () => {
    const fake = await fakeEndpoint(() => null);
    const driver = client(fake.endpoint);
    const handshake = driver.handshake();
    await vi.waitFor(() => expect(fake.received).toHaveLength(1));
    await driver.close();
    await expect(handshake).rejects.toMatchObject({ code: "failed" });
    await vi.waitFor(() => expect(fake.closed.has(fake.sockets[0]!)).toBe(true));
    await expect(driver.handshake()).rejects.toMatchObject({ code: "failed" });
    expect(fake.sockets).toHaveLength(1);
  });

  it("removes its abort listener on an answer, a cancellation, a disconnect and a timeout", async () => {
    let hold = false;
    const fake = await fakeEndpoint((frame) =>
      frame.method === "hello" ? v12WireResults.hello : hold ? null : permissions,
    );
    const driver = client(fake.endpoint);
    const listeners = (signal: AbortSignal) => getEventListeners(signal, "abort").length;

    // Answered.
    const answered = new AbortController();
    await driver.request("permissions.get", {}, { signal: answered.signal });
    expect(listeners(answered.signal)).toBe(0);

    // Cancelled.
    hold = true;
    const cancelled = new AbortController();
    const pending = driver.request("permissions.get", {}, { signal: cancelled.signal });
    await vi.waitFor(() => expect(listeners(cancelled.signal)).toBe(1));
    cancelled.abort();
    await expect(pending).rejects.toMatchObject({ code: "outcome-unknown" });
    expect(listeners(cancelled.signal)).toBe(0);

    // Disconnected.
    const dropped = new AbortController();
    const cut = driver.request("permissions.get", {}, { signal: dropped.signal });
    await vi.waitFor(() => expect(listeners(dropped.signal)).toBe(1));
    for (const socket of fake.sockets) socket.destroy();
    await expect(cut).rejects.toMatchObject({ code: "failed" });
    expect(listeners(dropped.signal)).toBe(0);

    // Timed out: the deadline passed and the grace ran out with no answer.
    await driver.handshake();
    const late = new AbortController();
    const timing = driver.request(
      "permissions.get",
      {},
      { signal: late.signal, deadline: Date.now() + 10 },
    );
    await vi.waitFor(() => expect(listeners(late.signal)).toBe(1));
    await expect(timing).rejects.toMatchObject({ code: "outcome-unknown" });
    expect(listeners(late.signal)).toBe(0);
  });

  it("writes nothing for a request no longer admitted, and settles on the wire before resolving", async () => {
    const fake = await fakeEndpoint((frame) =>
      frame.method === "hello" ? v12WireResults.hello : permissions,
    );
    const driver = client(fake.endpoint);
    await driver.handshake();
    await expect(
      driver.request("permissions.get", {}, { admitted: () => false }),
    ).rejects.toMatchObject({ code: "stopped-by-user" });
    await expect(
      driver.request(
        "permissions.get",
        {},
        {
          admitted: () => {
            throw new Error("the lifecycle refused");
          },
        },
      ),
    ).rejects.toThrow("the lifecycle refused");
    expect(fake.received.map(({ method }) => method)).toEqual(["hello"]);

    const order: string[] = [];
    await driver
      .request("permissions.get", {}, { onWireSettled: () => order.push("settled") })
      .then(() => order.push("resolved"));
    expect(order).toEqual(["settled", "resolved"]);
  });

  it("calls a written act cut off by a disconnect unknown, and a cut-off read failed", async () => {
    // The peer reads the act, then closes before answering it: the act may have happened.
    const fake = await fakeEndpoint((frame, socket) => {
      if (frame.method === "hello") return v12WireResults.hello;
      if (frame.method === "session.act") {
        socket.destroy();
        return null;
      }
      return null;
    });
    const driver = client(fake.endpoint);
    await driver.handshake();
    const read = driver.request("permissions.get", {});
    await vi.waitFor(() =>
      expect(fake.received.map(({ method }) => method)).toContain("permissions.get"),
    );
    const acting = driver.request("session.act", v12WireParams["session.act"]);
    await expect(acting).rejects.toMatchObject({
      code: "outcome-unknown",
      message: expect.stringContaining("may already have happened"),
    });
    // The read that was waiting on the same connection performed nothing.
    await expect(read).rejects.toMatchObject({ code: "failed" });
    expect(driver.connected).toBe(false);
  });

  it.each([
    ["session.act", v12WireParams["session.act"], "outcome-unknown"],
    ["seat.acquire", v12WireParams["seat.acquire"], "outcome-unknown"],
    ["seat.release", v12WireParams["seat.release"], "outcome-unknown"],
    ["session.bind", v12WireParams["session.bind"], "outcome-unknown"],
    ["session.bind", { ...v12WireParams["session.bind"], noLaunch: true }, "failed"],
    ["permissions.request", v12WireParams["permissions.request"], "outcome-unknown"],
    ["display.start", v12WireParams["display.start"], "outcome-unknown"],
    ["permissions.get", {}, "failed"],
    ["apps.installed", v12WireParams["apps.installed"], "failed"],
    ["session.observe", v12WireParams["session.observe"], "failed"],
    ["display.resolve", v12WireParams["display.resolve"], "failed"],
  ] as const)("ends a written %s cut off by a disconnect as %s", async (method, params, code) => {
    const fake = await fakeEndpoint((frame, socket) => {
      if (frame.method === "hello") return v12WireResults.hello;
      socket.destroy();
      return null;
    });
    const driver = client(fake.endpoint);
    await driver.handshake();
    await expect(driver.request(method, params)).rejects.toMatchObject({ code });
  });

  it("folds the Rust driver's seat-busy error to busy and settles on the wire", async () => {
    const fake = await fakeEndpoint((frame) =>
      frame.method === "hello" ? v12WireResults.hello : new Error("seat-busy"),
    );
    const driver = client(fake.endpoint);
    await driver.handshake();
    const order: string[] = [];
    await expect(
      driver
        .request("seat.acquire", v12WireParams["seat.acquire"], {
          onWireSettled: () => order.push("settled"),
        })
        .catch((error: unknown) => {
          order.push("rejected");
          throw error;
        }),
    ).rejects.toMatchObject({ code: "busy", message: "Refused." });
    expect(order).toEqual(["settled", "rejected"]);
  });
});
