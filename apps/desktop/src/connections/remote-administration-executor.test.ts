import { withTimeout } from "@opensteer/shared/withTimeout";
import { DesktopSupervisor } from "./desktop-supervisor.js";
import { describe, expect, it, vi } from "vitest";
import { createId } from "@opensteer/core";
import type { HostNetworkSocketEvents } from "@opensteer/client/connections";
import { DesktopRemoteAdministrationExecutor } from "./remote-administration-executor.js";
import { testPersonalHostRuntime } from "../supervisor/personal-host-runtime-test-support.js";

it("executes Host intent once, reports progress, and resumes across its own socket reconnect", async () => {
  vi.useFakeTimers();
  let holdUpdate = true;
  const sockets: {
    events: HostNetworkSocketEvents;
    send: ReturnType<typeof vi.fn>;
    close: ReturnType<typeof vi.fn>;
  }[] = [];
  const runtime = testPersonalHostRuntime({
    discovery: {
      canonicalOrigin: "http://127.0.0.1:4310",
      deploymentId: createId("deployment"),
      hostInstanceId: createId("hostInstance"),
      hostKey: { algorithm: "Ed25519" },
      deploymentShape: { kind: "personal" },
    },
    localOrigin: "http://127.0.0.1:4310",
    observedAt: new Date().toISOString(),
    ownership: "desktop-personal-host-supervisor",
    state: "ready",
    verification: "signed-loopback-discovery",
  });
  let complete!: () => void;
  const work = new Promise<void>((resolve) => {
    complete = resolve;
  });
  const execute = vi.fn(
    async (
      _operation: import("@opensteer/protocol").PersonalRemoteAdministrationOperation,
      _home: unknown,
      progress: (detail: string) => void,
    ) => {
      progress("Revoking Connect");
      await work;
    },
  );
  const supervisor = new DesktopSupervisor({
    state: () => ({
      status: "idle",
      currentVersion: "1.0.0",
      channel: "stable",
      availableVersion: null,
      latestVersion: null,
      failed: null,
      downloadPercent: null,
    }),
    authorization: () => "Bearer desktop-process-capability",
    runtime: { current: async () => runtime },
    network: {
      openWebSocket: (input, events) => {
        expect(input.authorization).toBe("Bearer desktop-process-capability");
        const socket = {
          events,
          send: vi.fn((data: string) => {
            const message = JSON.parse(data) as { messageId?: string; type: string };
            if (message.messageId && !(holdUpdate && message.type === "desktop-update.progress"))
              events.message(
                JSON.stringify({ type: "ack", messageId: message.messageId, accepted: true }),
              );
          }),
          close: vi.fn(),
        };
        sockets.push(socket);
        return socket;
      },
    },
  });
  const executor = new DesktopRemoteAdministrationExecutor({ supervisor, execute });
  const id = crypto.randomUUID();
  const operation = {
    id,
    executionId: id,
    intent: { action: "unlink" },
    state: "pending",
    detail: null,
  };
  try {
    await supervisor.connect();
    const first = sockets[0]!;
    first.events.open();
    first.events.message(JSON.stringify({ type: "remote-access.operation", operation }));
    first.events.message(JSON.stringify({ type: "remote-access.operation", operation }));
    expect(execute).toHaveBeenCalledExactlyOnceWith(operation, runtime, expect.any(Function));
    expect(
      first.send.mock.calls.map(
        ([message]) => (JSON.parse(message) as { progress: unknown }).progress,
      ),
    ).toContainEqual({
      operationId: id,
      state: "running",
      detail: "Revoking Connect",
    });
    const phaseId = crypto.randomUUID();
    const phase = supervisor.acknowledge({
      type: "desktop-update.progress",
      messageId: phaseId,
      operationId: crypto.randomUUID(),
      state: "staged",
      fromVersion: "1.0.0",
      targetVersion: "1.0.1",
      detail: null,
    });
    first.events.close(1006, "route lost");
    complete();
    await vi.advanceTimersByTimeAsync(1000);
    const second = sockets[1]!;
    holdUpdate = false;
    second.events.open();
    await withTimeout(phase, 1000, {
      timeoutError: () => new Error("Reconnected supervisor never acknowledged the staged target"),
    });
    expect(second.send.mock.calls.map(([message]) => JSON.parse(message))).toContainEqual(
      expect.objectContaining({ type: "desktop-update.progress", messageId: phaseId }),
    );
    const firstHello = JSON.parse(first.send.mock.calls[0]![0]) as { incarnationId: string };
    const secondHello = JSON.parse(second.send.mock.calls[0]![0]) as { incarnationId: string };
    expect(secondHello.incarnationId).toBe(firstHello.incarnationId);
    second.events.message(JSON.stringify({ type: "remote-access.operation", operation }));
    expect(execute).toHaveBeenCalledOnce();
    expect(
      second.send.mock.calls.map(
        ([message]) => (JSON.parse(message) as { progress: unknown }).progress,
      ),
    ).toContainEqual({ operationId: id, state: "succeeded", detail: null });
  } finally {
    complete();
    executor.stop();
    supervisor.stop();
    vi.useRealTimers();
  }
});

describe("executor shutdown", () => {
  it("does not attach when its desktop runtime is absent", async () => {
    const openWebSocket = vi.fn();
    const supervisor = new DesktopSupervisor({
      state: () => ({
        status: "idle",
        currentVersion: "1.0.0",
        channel: "stable",
        availableVersion: null,
        latestVersion: null,
        failed: null,
        downloadPercent: null,
      }),
      authorization: () => "Bearer desktop-process-capability",
      runtime: { current: async () => null },
      network: { openWebSocket },
    });
    await supervisor.connect();
    supervisor.stop();
    expect(openWebSocket).not.toHaveBeenCalled();
  });
});

describe("waiting for an operation this app carries out", () => {
  function fakeSupervisor() {
    const listeners = new Set<(message: unknown, home: unknown) => void>();
    return {
      supervisor: {
        subscribe: (listener: (message: unknown, home: unknown) => void) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        acknowledge: vi.fn(async () => undefined),
      } as unknown as DesktopSupervisor,
      deliver(operation: unknown, home: unknown = "the Home") {
        for (const listener of listeners)
          listener({ type: "remote-access.operation", operation }, home);
      },
    };
  }
  const operationOf = (id: string) => ({
    id,
    executionId: id,
    intent: { action: "configure", mode: "connect", privateOrigin: null },
    state: "pending",
    detail: null,
  });

  it("answers how it ended once carried out, and again for a late waiter", async () => {
    const host = fakeSupervisor();
    const execute = vi.fn(async () => undefined);
    const executor = new DesktopRemoteAdministrationExecutor({
      supervisor: host.supervisor,
      execute,
    });
    const id = crypto.randomUUID();
    const waiting = executor.settled(id, 1_000);
    host.deliver(operationOf(id));
    await expect(waiting).resolves.toEqual({ operationId: id, state: "succeeded", detail: null });
    await expect(executor.settled(id, 1_000)).resolves.toMatchObject({ state: "succeeded" });
    executor.stop();
  });

  it("carries out what waited for the Home that asked for it", async () => {
    const host = fakeSupervisor();
    const first = Promise.withResolvers<void>();
    const asked: unknown[] = [];
    const executor = new DesktopRemoteAdministrationExecutor({
      supervisor: host.supervisor,
      execute: async (_operation, home) => {
        asked.push(home);
        if (asked.length === 1) await first.promise;
      },
    });
    const waited = crypto.randomUUID();
    host.deliver(operationOf(crypto.randomUUID()), "one Home");
    host.deliver(operationOf(waited), "another Home");
    first.resolve();
    await executor.settled(waited, 1_000);
    expect(asked).toEqual(["one Home", "another Home"]);
    executor.stop();
  });

  it("answers a failure in words a person can read", async () => {
    const host = fakeSupervisor();
    const executor = new DesktopRemoteAdministrationExecutor({
      supervisor: host.supervisor,
      execute: async () => {
        throw new Error("/Users/secret/path refused");
      },
    });
    const id = crypto.randomUUID();
    const waiting = executor.settled(id, 1_000);
    host.deliver(operationOf(id));
    await expect(waiting).resolves.toEqual({
      operationId: id,
      state: "failed",
      detail: "Something went wrong. Try again.",
    });
    executor.stop();
  });

  it("gives up waiting, changing nothing, when the operation never arrives", async () => {
    vi.useFakeTimers();
    try {
      const host = fakeSupervisor();
      const execute = vi.fn(async () => undefined);
      const executor = new DesktopRemoteAdministrationExecutor({
        supervisor: host.supervisor,
        execute,
      });
      const waiting = executor.settled(crypto.randomUUID(), 1_000);
      const rejected = expect(waiting).rejects.toThrow("not carried out in time");
      await vi.advanceTimersByTimeAsync(1_001);
      await rejected;
      expect(execute).not.toHaveBeenCalled();
      executor.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});
