import { EventEmitter } from "node:events";
import type { WebSocket } from "@fastify/websocket";
import { afterEach, expect, it, vi } from "vitest";
import type { ServedApiVersions } from "@opensteer/deployment-authority";
import type { RealtimeHub } from "@opensteer/orchestration";
import { unsupportedVersionCloseCode } from "@opensteer/protocol";
import type { AuthenticatedHostSession } from "../identity/auth.js";
import { attachPersonalSocket } from "./personal-socket.js";

afterEach(() => {
  vi.useRealTimers();
});

class FakeSocket extends EventEmitter {
  readonly OPEN = 1;
  readyState = 1;
  bufferedAmount = 0;
  readonly ping = vi.fn();
  readonly terminate = vi.fn();
  readonly send = vi.fn();
  readonly close = vi.fn((_code?: number, _reason?: string) => {
    this.readyState = 3;
    this.emit("close");
  });
}

const minute = 60_000;

function attach(
  expiresInMs: number,
  reauthenticate?: () => Promise<AuthenticatedHostSession["session"] | null>,
  credentialKind: AuthenticatedHostSession["credentialKind"] = "browser-cookie",
  serves?: ServedApiVersions,
  sendsParts = false,
) {
  const now = Date.now();
  const session = {
    id: "ses_0192f4a1-4444-4000-8000-000000000004",
    createdAt: new Date(now - 6 * 24 * 60 * minute).toISOString(),
    expiresAt: new Date(now + expiresInMs).toISOString(),
    absoluteExpiresAt: new Date(now + 24 * 24 * 60 * minute).toISOString(),
    user: { id: "usr_0192f4a1-5555-4000-8000-000000000005" },
  } as unknown as AuthenticatedHostSession["session"];
  const closeSession = vi.fn();
  const socket = new FakeSocket();
  const registerConnection = vi.fn<RealtimeHub["registerConnection"]>(() => () => {});
  const attached = vi.fn();
  attachPersonalSocket({
    onAttach: attached,
    socket: socket as unknown as WebSocket,
    logFailure: () => {},
    authenticated: {
      credentialKind,
      session,
      surface: "canonical",
    } as unknown as AuthenticatedHostSession,
    realtime: {
      registerConnection,
      closeSession,
      guardRead: () => ({ current: () => true, release: () => {} }),
    } as unknown as Parameters<typeof attachPersonalSocket>[0]["realtime"],
    reads: {} as Parameters<typeof attachPersonalSocket>[0]["reads"],
    resources: { revisions: () => ({}) } as unknown as Parameters<
      typeof attachPersonalSocket
    >[0]["resources"],
    refreshOwner: () => {},
    probeMachines: () => {},
    ...(reauthenticate ? { reauthenticate } : {}),
    ...(serves ? { serves } : {}),
    sendsParts,
  });
  return { session, socket, closeSession, registerConnection, attached };
}

it("attaches an app a release behind this Host, and tells one outside the window to update", () => {
  // A Host two releases on that still serves the oldest of them.
  const refused = (apiVersion: number) => {
    const { socket } = attach(minute, undefined, undefined, { minimum: 79, current: 81 });
    socket.emit(
      "message",
      Buffer.from(
        JSON.stringify({
          type: "client.attach",
          apiVersion,
          generation: 1,
          interests: [],
          installed: {},
        }),
      ),
      false,
    );
    return socket.close.mock.calls.some(([code]) => code === unsupportedVersionCloseCode);
  };
  expect([78, 79, 80, 81, 82].map(refused)).toEqual([true, false, false, false, true]);
});

it("sends a notice without compression", () => {
  const { socket, registerConnection } = attach(minute);
  const { sink } = registerConnection.mock.calls[0]![0];
  void sink.send({ type: "host.pong", nonce: "n" });
  expect(socket.send).toHaveBeenCalledExactlyOnceWith(
    expect.stringContaining("host.pong"),
    { compress: false },
    expect.any(Function),
  );
});

it("sends a large message in parts to an app that asked, and whole to any other", () => {
  const nonce = "a" + "😀".repeat(20_000);
  const sent = (asked: boolean) => {
    const { socket, registerConnection } = attach(minute, undefined, undefined, undefined, asked);
    void registerConnection.mock.calls[0]![0].sink.send({ type: "host.pong", nonce });
    return socket.send.mock.calls.map(([data]) => String(data));
  };
  const whole = JSON.stringify({ type: "host.pong", nonce });
  expect(sent(false)).toEqual([whole]);
  const [head, ...parts] = sent(true);
  expect(JSON.parse(head!)).toEqual({ type: "host.parts", count: parts.length });
  expect(parts.join("")).toBe(whole);
  expect(Math.max(...parts.map((part) => part.length))).toBeLessThanOrEqual(16 * 1024);
  // Each travels as UTF-8 of its own, so none may end in the middle of a character.
  expect(parts.every((part) => Buffer.from(part).toString() === part)).toBe(true);
});

it("keeps a realtime socket open past its handshake deadline when use renewed the session", async () => {
  vi.useFakeTimers();
  const renewed = vi.fn(async () => null as AuthenticatedHostSession["session"] | null);
  const { session, closeSession } = attach(5 * minute, renewed);
  renewed.mockImplementation(async () => ({
    ...session,
    expiresAt: new Date(Date.now() + 7 * 24 * 60 * minute).toISOString(),
  }));

  await vi.advanceTimersByTimeAsync(10 * minute);

  expect(renewed).toHaveBeenCalledOnce();
  expect(closeSession).not.toHaveBeenCalled();
});

it("still ends a realtime socket at its deadline when the session was not renewed", async () => {
  vi.useFakeTimers();
  const unchanged = vi.fn(async () => null);
  const { session, closeSession } = attach(5 * minute, unchanged);

  await vi.advanceTimersByTimeAsync(5 * minute - 1_000);
  expect(unchanged).toHaveBeenCalledOnce();
  expect(closeSession).not.toHaveBeenCalled();

  await vi.advanceTimersByTimeAsync(2_000);
  expect(closeSession).toHaveBeenCalledWith(session.id);
});

it("ends a realtime socket at its deadline when the session cannot be checked again", async () => {
  vi.useFakeTimers();
  const failing = vi.fn(async () => {
    throw new Error("Personal remote session credential is invalid");
  });
  const { session, closeSession } = attach(5 * minute, failing);

  await vi.advanceTimersByTimeAsync(5 * minute + 1_000);

  expect(failing).toHaveBeenCalledOnce();
  expect(closeSession).toHaveBeenCalledWith(session.id);
});

it("ends a realtime socket at its deadline while a session check is still pending", async () => {
  vi.useFakeTimers();
  const stalled = vi.fn(() => new Promise<AuthenticatedHostSession["session"] | null>(() => {}));
  const { session, closeSession } = attach(5 * minute, stalled);

  await vi.advanceTimersByTimeAsync(5 * minute + 1_000);

  expect(stalled).toHaveBeenCalledOnce();
  expect(closeSession).toHaveBeenCalledWith(session.id);
});

it("closes a socket whose native access token ran out for a reconnect, never as its session ending", async () => {
  // A native sign-in's access token lives ten minutes; its session lives on. The app
  // reconnects with a refreshed token; were the session gone, that reconnect is refused.
  vi.useFakeTimers();
  const { socket, closeSession } = attach(10 * minute, undefined, "native-oauth");

  await vi.advanceTimersByTimeAsync(10 * minute + 1_000);

  expect(closeSession).not.toHaveBeenCalled();
  expect(socket.close).toHaveBeenCalledOnce();
  const [code, reason] = socket.close.mock.calls[0] as unknown as [number, string];
  expect(code).toBe(1001);
  expect(reason).not.toBe("Session ended");
});

it("distinguishes a notification listener from an active window after validation", () => {
  for (const passive of [true, false]) {
    const { socket, attached } = attach(minute, undefined, undefined, { minimum: 79, current: 81 });
    socket.emit(
      "message",
      Buffer.from(
        JSON.stringify({
          type: "client.attach",
          apiVersion: 81,
          generation: 1,
          interests: [],
          installed: {},
          ...(passive ? { notificationsOnly: true } : {}),
        }),
      ),
      false,
    );
    expect(attached).toHaveBeenCalledWith(passive);
  }
});
