import { parseRunnerConfig } from "@opensteer/config";
import {
  RunnerBootIdSchema,
  RunnerToHostMessageSchema,
  runnerPlannedStopCapability,
  runnerPowerStateCapability,
  type RunnerDescriptor,
  type RunnerDevice,
  type RunnerToHostMessage,
} from "@opensteer/protocol";
import { FileRunnerIdentityStore } from "@opensteer/runner-client";
import { randomBytes, randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import { CausallyOrderedRunnerSink, ReconnectingHostConnection } from "./host-connection.js";

const tempRoots: string[] = [];

afterEach(async () => {
  while (tempRoots.length > 0) {
    const root = tempRoots.pop();
    if (root) await rm(root, { force: true, recursive: true });
  }
});

async function startMockPowerHost(acceptsPowerState: boolean, acceptsPlannedStop = false) {
  const server = createServer();
  const wss = new WebSocketServer({ noServer: true });
  const received: RunnerToHostMessage[] = [];
  const descriptors: RunnerDescriptor[] = [];
  const sockets: WebSocket[] = [];
  /** `runner.stopping` frames the test answers when it chooses. */
  const stops: { readonly socket: WebSocket; readonly frame: RunnerToHostMessage }[] = [];
  let generation = 0;

  server.on("upgrade", (request, socket, head) => {
    if (request.url !== "/internal/v1/runners") {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(request, socket, head, (ws) => {
      sockets.push(ws);
      ws.send(
        JSON.stringify({
          challengeId: `rch_${randomUUID()}`,
          expiresAt: new Date(Date.now() + 30_000).toISOString(),
          hostSessionId: randomUUID(),
          nonce: randomUUID(),
          proofFormatVersion: 2,
          runEventsVersion: 2,
          type: "host.challenge",
        }),
      );
      ws.on("message", (data) => {
        const parsed = RunnerToHostMessageSchema.parse(JSON.parse(String(data)));
        received.push(parsed);
        if (parsed.type === "runner.stopping") stops.push({ socket: ws, frame: parsed });
        if (parsed.type === "runner.enroll" || parsed.type === "runner.authenticate") {
          descriptors.push(parsed.descriptor);
          generation += 1;
          ws.send(
            JSON.stringify({
              ...(acceptsPowerState &&
              parsed.descriptor.capabilities.includes(runnerPowerStateCapability)
                ? { acceptsPowerState: true }
                : {}),
              ...(acceptsPlannedStop &&
              parsed.descriptor.capabilities.includes(runnerPlannedStopCapability)
                ? {
                    acceptsPlannedStop: true,
                    ...(parsed.descriptor.capabilities.includes("runner-update-stop-v1")
                      ? { acceptsUpdateStop: true }
                      : {}),
                  }
                : {}),
              allowedModules: ["shell"],
              bootId: parsed.descriptor.bootId,
              connectionGeneration: generation,
              connectionId: `rcn_${randomUUID()}`,
              connectionLeaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
              connectionLeaseId: `rls_${randomUUID()}`,
              environmentIds: [],
              heartbeatIntervalMs: 60_000,
              runnerId: parsed.descriptor.runnerId,
              serverTime: new Date().toISOString(),
              type: "host.welcome",
            }),
          );
        }
      });
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;

  async function flushSocket(socket: WebSocket | undefined): Promise<void> {
    if (!socket) throw new Error("Expected active WebSocket");
    const pong = once(socket, "pong");
    socket.ping();
    await pong;
  }

  return {
    /** Records every planned stop heard so far, as the Home does. */
    answerStops(): void {
      for (const { socket, frame } of stops.splice(0)) {
        if (frame.type !== "runner.stopping") continue;
        const { type: _type, ...fenced } = frame;
        const { updating: _updating, ...reply } = fenced;
        socket.send(JSON.stringify({ ...reply, type: "host.stopping.recorded" }));
      }
    },
    descriptors,
    flushSocket,
    received,
    sockets,
    url: `http://127.0.0.1:${port}`,
    async close(): Promise<void> {
      for (const ws of sockets) ws.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function createPowerConnection(input: {
  readonly device: RunnerDevice;
  readonly hostUrl: string;
  readonly platform: "darwin" | "linux";
  readonly sleepsWhenIdle?: boolean;
  readonly updateHeld?: () => boolean;
}) {
  const root = await mkdtemp(join(tmpdir(), "opensteer-runner-power-"));
  tempRoots.push(root);
  const identityStore = new FileRunnerIdentityStore({
    dataDirectory: root,
    environmentless: true,
  });
  const identity = await identityStore.loadOrCreate();
  const events = new EventEmitter();
  const connection = new ReconnectingHostConnection({
    bootId: RunnerBootIdSchema.parse(`rbt_${randomUUID()}`),
    config: parseRunnerConfig({
      OPENSTEER_DEPLOYMENT_KIND: "personal",
      OPENSTEER_HOST_URL: input.hostUrl,
      OPENSTEER_RUNNER_DATA_DIR: root,
      OPENSTEER_RUNNER_ENROLLMENT_TOKEN: randomBytes(24).toString("base64url"),
      OPENSTEER_MODE: "development",
      OPENSTEER_RUNNER_MODULES: "shell",
      OPENSTEER_RUNNER_NAME: "Test Computer",
      OPENSTEER_RUNNER_ID: identity.runnerId,
      OPENSTEER_RUNNER_KIND: "local",
    }),
    device: input.device,
    probeFullDiskAccess: async () => false,
    identity,
    identityStore,
    logger: { error: () => undefined, info: () => undefined },
    onConnected: () => {
      events.emit("connected");
    },
    platform: input.platform,
    ...(input.sleepsWhenIdle ? { sleepsWhenIdle: true } : {}),
    ...(input.updateHeld ? { updateHeld: input.updateHeld } : {}),
    runtimeVersion: "0.0.0",
    shellModule: {
      descriptor: {
        hostPublicKey:
          "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcH",
        platform: input.platform,
      },
      helperBinary: process.execPath,
      hostKeyPath: "/runner/shell_host_ed25519",
    },
  });
  return {
    connection,
    connected: () => once(events, "connected"),
  };
}

describe("ReconnectingHostConnection power sleep notification", () => {
  it("sends one fenced notice per sleep and allows another after waking on the same connection", async () => {
    const host = await startMockPowerHost(true);
    const { connection, connected } = await createPowerConnection({
      device: { app: "opensteer", form: "laptop", platform: "macos" },
      hostUrl: host.url,
      platform: "darwin",
    });
    const ready = connected();
    const abort = new AbortController();
    const running = connection.run(abort.signal);
    const notices = () => host.received.filter((frame) => frame.type === "runner.power.sleeping");

    try {
      await ready;
      expect(host.descriptors[0]?.capabilities).toContain(runnerPowerStateCapability);
      await connection.notifySleeping();
      await connection.notifySleeping();
      await host.flushSocket(host.sockets[0]);
      expect(notices().map((notice) => notice.connectionGeneration)).toEqual([1]);

      connection.notifyAwake();
      await connection.notifySleeping();
      await host.flushSocket(host.sockets[0]);
      expect(notices().map((notice) => notice.connectionGeneration)).toEqual([1, 1]);

      const reconnected = connected();
      host.sockets[0]?.terminate();
      await reconnected;
      await connection.notifySleeping();
      await host.flushSocket(host.sockets[1]);
      expect(notices().map((notice) => notice.connectionGeneration)).toEqual([1, 1, 2]);
    } finally {
      abort.abort();
      await running;
      await host.close();
    }
  });

  it.each([
    {
      platform: "linux",
      device: { form: "server", platform: "linux" },
      accepts: true,
      advertises: false,
    },
    {
      platform: "darwin",
      device: { form: "laptop", platform: "macos" },
      accepts: false,
      advertises: true,
    },
  ] as const)(
    "avoids sending a notice with $platform and Host opt-in $accepts",
    async (fixture) => {
      const host = await startMockPowerHost(fixture.accepts);
      const { connection, connected } = await createPowerConnection({
        device: fixture.device,
        hostUrl: host.url,
        platform: fixture.platform,
      });
      const ready = connected();
      const abort = new AbortController();
      const running = connection.run(abort.signal);
      try {
        await ready;
        expect(host.descriptors[0]?.capabilities.includes(runnerPowerStateCapability)).toBe(
          fixture.advertises,
        );
        await connection.notifySleeping();
        await host.flushSocket(host.sockets[0]);
        expect(
          host.received.filter((frame) => frame.type === "runner.power.sleeping"),
        ).toHaveLength(0);
      } finally {
        abort.abort();
        await running;
        await host.close();
      }
    },
  );
});

describe("ReconnectingHostConnection planned stop notification", () => {
  it.each([
    {
      name: "a Cloud Computer going to sleep",
      cloud: true,
      held: true,
      says: ["runner.power.sleeping", "runner.stopping"],
    },
    {
      name: "a Cloud Computer exchanging only its Runner",
      cloud: true,
      held: true,
      updating: true,
      says: ["runner.stopping"],
    },
    {
      name: "a Cloud Computer shut down or updated",
      cloud: true,
      held: false,
      says: ["runner.stopping"],
    },
    { name: "a Mac held for its update", cloud: false, held: true, says: ["runner.stopping"] },
  ])("says what the stop of $name is", async ({ cloud, held, updating, says }) => {
    const host = await startMockPowerHost(true, true);
    const { connection, connected } = await createPowerConnection({
      device: cloud
        ? { form: "server", platform: "linux" }
        : { app: "opensteer", form: "laptop", platform: "macos" },
      hostUrl: host.url,
      platform: cloud ? "linux" : "darwin",
      sleepsWhenIdle: cloud,
      updateHeld: () => held,
    });
    const ready = connected();
    const abort = new AbortController();
    const running = connection.run(abort.signal);
    try {
      await ready;
      expect(host.descriptors[0]?.capabilities).toContain(runnerPowerStateCapability);
      expect(connection.canPlanStop()).toBe(true);
      const stopping = connection.notifyStopping(updating);
      expect(connection.canPlanStop()).toBe(false);
      const said = () =>
        host.received
          .map((frame) => frame.type)
          .filter((type) => type === "runner.power.sleeping" || type === "runner.stopping");
      await vi.waitFor(() => expect(said()).toContain("runner.stopping"));
      host.answerStops();
      await stopping;
      expect(said()).toEqual(says);
      const stop = host.received.find((frame) => frame.type === "runner.stopping");
      // As a Home reads them, which drops every word it doesn't know.
      if (updating)
        expect(host.descriptors[0]?.capabilities).toEqual(
          expect.arrayContaining(["runner-update-stop-v1", "key-renewal-v1"]),
        );
      expect(stop?.updating).toBe(updating);
    } finally {
      abort.abort();
      await running;
      await host.close();
    }
  });

  it("waits for the Home to record the stop, once per connection", async () => {
    const host = await startMockPowerHost(false, true);
    const { connection, connected } = await createPowerConnection({
      device: { form: "server", platform: "linux" },
      hostUrl: host.url,
      platform: "linux",
    });
    const ready = connected();
    const abort = new AbortController();
    const running = connection.run(abort.signal);
    try {
      await ready;
      // Every Runner can be asked to stop, whatever its computer.
      expect(host.descriptors[0]?.capabilities).toContain(runnerPlannedStopCapability);
      let recorded = false;
      const stopping = connection.notifyStopping().then(() => {
        recorded = true;
      });
      await connection.notifyStopping();
      await host.flushSocket(host.sockets[0]);
      expect(host.received.filter((frame) => frame.type === "runner.stopping")).toHaveLength(1);
      expect(recorded).toBe(false);
      host.answerStops();
      await stopping;
      expect(recorded).toBe(true);
    } finally {
      abort.abort();
      await running;
      await host.close();
    }
  });

  it("stops without asking a Home that does not record planned stops", async () => {
    const host = await startMockPowerHost(false, false);
    const { connection, connected } = await createPowerConnection({
      device: { form: "server", platform: "linux" },
      hostUrl: host.url,
      platform: "linux",
    });
    const ready = connected();
    const abort = new AbortController();
    const running = connection.run(abort.signal);
    try {
      await ready;
      expect(connection.canPlanStop()).toBe(false);
      await connection.notifyStopping();
      await host.flushSocket(host.sockets[0]);
      expect(host.received.filter((frame) => frame.type === "runner.stopping")).toHaveLength(0);
    } finally {
      abort.abort();
      await running;
      await host.close();
    }
  });

  it("goes on stopping when the Home never answers", async () => {
    const host = await startMockPowerHost(false, true);
    const { connection, connected } = await createPowerConnection({
      device: { form: "server", platform: "linux" },
      hostUrl: host.url,
      platform: "linux",
    });
    const ready = connected();
    const abort = new AbortController();
    const running = connection.run(abort.signal);
    try {
      await ready;
      const started = performance.now();
      await connection.notifyStopping();
      // Bounded by the record timeout, never by the Home.
      expect(performance.now() - started).toBeLessThan(5_000);
      expect(host.received.filter((frame) => frame.type === "runner.stopping")).toHaveLength(1);
    } finally {
      abort.abort();
      await running;
      await host.close();
    }
  });
  it("goes on stopping when the notice itself cannot be sent", async () => {
    const host = await startMockPowerHost(false, true);
    const { connection, connected } = await createPowerConnection({
      device: { form: "server", platform: "linux" },
      hostUrl: host.url,
      platform: "linux",
    });
    const send = CausallyOrderedRunnerSink.prototype.send;
    const stalled = vi
      .spyOn(CausallyOrderedRunnerSink.prototype, "send")
      .mockImplementation(function (this: CausallyOrderedRunnerSink, message, options) {
        // Stuck behind queued data that never drains.
        return message.type === "runner.stopping"
          ? new Promise<void>(() => undefined)
          : send.call(this, message, options);
      });
    const ready = connected();
    const abort = new AbortController();
    const running = connection.run(abort.signal);
    try {
      await ready;
      const started = performance.now();
      await connection.notifyStopping();
      expect(performance.now() - started).toBeLessThan(5_000);
    } finally {
      stalled.mockRestore();
      abort.abort();
      await running;
      await host.close();
    }
  });
});
