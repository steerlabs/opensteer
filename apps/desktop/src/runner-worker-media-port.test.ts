import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MediaMessagePort } from "@opensteer/runner";

const daemonState = vi.hoisted(() => {
  const attached: Array<{ readonly stream: number; readonly port: MediaMessagePort }> = [];
  let cleanupGate: PromiseWithResolvers<void> | null = null;
  let daemonStarted: PromiseWithResolvers<void> | null = null;
  return {
    attached,
    reset() {
      attached.length = 0;
      cleanupGate = Promise.withResolvers<void>();
      daemonStarted = Promise.withResolvers<void>();
    },
    get cleanupGate() {
      return cleanupGate!;
    },
    get daemonStarted() {
      return daemonStarted!;
    },
  };
});

vi.mock("@opensteer/runner", () => ({
  runRunnerDaemon: async (
    _env: NodeJS.ProcessEnv,
    signal: AbortSignal,
    options: {
      readonly control?: (control: {
        notifySleeping: () => void;
        notifyAwake: () => void;
        recheckEngines: () => void;
        wake: () => void;
        attachMediaStreamPort: (stream: number, port: MediaMessagePort) => void;
      }) => void;
    },
  ) => {
    options.control?.({
      notifySleeping: () => undefined,
      notifyAwake: () => undefined,
      recheckEngines: () => undefined,
      wake: () => undefined,
      attachMediaStreamPort: (stream, port) => {
        daemonState.attached.push({ stream, port });
      },
    });
    daemonState.daemonStarted.resolve();
    await new Promise<void>((resolve) => {
      if (signal.aborted) resolve();
      else signal.addEventListener("abort", () => resolve(), { once: true });
    });
    await daemonState.cleanupGate.promise;
  },
}));

describe("runner-worker media port shutdown boundary", () => {
  const originalParentPort = (process as unknown as { parentPort?: unknown }).parentPort;

  afterEach(() => {
    (process as unknown as { parentPort?: unknown }).parentPort = originalParentPort;
    vi.resetModules();
  });

  it("closes ports arriving after runner.worker.stop while daemon cleanup is still pending", async () => {
    daemonState.reset();
    const posted: unknown[] = [];
    const parentPort = Object.assign(new EventEmitter(), {
      postMessage: (message: unknown) => {
        posted.push(message);
      },
    });
    (process as unknown as { parentPort?: unknown }).parentPort = parentPort;

    const makePort = () => ({
      close: vi.fn<() => void>(),
      postMessage: vi.fn<(data: unknown) => void>(),
      start: vi.fn<() => void>(),
      on: vi.fn(),
    });

    await import("./runner-worker.js");

    // Queue a port before bootstrap arrives, then bootstrap and wait for control registration.
    const queuedPort = makePort();
    parentPort.emit("message", {
      data: { type: "runner.worker.media-port", stream: 1 },
      ports: [queuedPort],
    });
    parentPort.emit("message", {
      data: { type: "runner.worker.secrets", secrets: { TOKEN: "x" }, agentsStoppedSince: null },
    });
    await daemonState.daemonStarted.promise;
    expect(daemonState.attached).toEqual([{ stream: 1, port: queuedPort }]);

    // Send stop while daemon cleanup is still blocked on cleanupGate.
    parentPort.emit("message", { data: { type: "runner.worker.stop", restart: true } });

    // A port transferred during the shutdown window must be closed immediately and never attached.
    const latePort = makePort();
    parentPort.emit("message", {
      data: { type: "runner.worker.media-port", stream: 2 },
      ports: [latePort],
    });
    expect(latePort.close).toHaveBeenCalledTimes(1);
    expect(daemonState.attached).toHaveLength(1);

    daemonState.cleanupGate.resolve();
    await vi.waitFor(() => {
      expect(posted).toContainEqual({ type: "runner.worker.stopped" });
    });
  });
});
