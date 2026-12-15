import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { RunnerIdSchema } from "@opensteer/core";
import {
  IntegrationsModuleEventSchema,
  RunnerAuxiliaryStreamIdSchema,
  RunnerBootIdSchema,
  RunnerConnectionIdSchema,
  RunnerConnectionLeaseIdSchema,
  computerUseDriverMaxFrameBytes,
  encodeDriverFrame,
  type DriverCapabilities,
  type IntegrationsModuleEvent,
} from "@opensteer/protocol";
import {
  v12WireCapabilities,
  v12WireResults,
} from "@opensteer/protocol/test-support/computer-use-driver-wire";
import type { RunnerModuleStream } from "@opensteer/runner-client";
import { LengthPrefixedJsonReader } from "@opensteer/shared/lengthPrefixedJson";
import { afterEach, describe, expect, it, vi } from "vitest";
// The Runner process's own preparation and integrations module, so the desktop's bridge is
// read exactly as a Runner on a Windows or Linux computer reads it.
import { desktopAppDefinitionId } from "../../../runner/src/computer-apps/desktop-app-provider.js";
import { ComputerAppModuleHandler } from "../../../runner/src/computer-apps/module-handler.js";
import { prepareIntegrationsModule } from "../../../runner/src/computer-apps/prepare.js";
import { ComputerUseService } from "./computer-use-service.js";
import {
  PortableComputerUseDriver,
  linuxComputerUseStrategy,
  windowsComputerUseStrategy,
} from "./platform/index.js";
import type { PortableComputerUseStrategy } from "./platform/strategy.js";

/**
 * Desktop main's computer use service with its real Windows or Linux driver client, the loopback
 * bridge it mints for a slot, and the Runner's prepared integrations module with its desktop app
 * provider on the other end — against a driver that answers Driver Protocol v12 on its endpoint.
 * Every hop a Windows or Linux readiness probe crosses is the shipped code.
 */

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const runnerFence = {
  auxiliaryStreamId: RunnerAuxiliaryStreamIdSchema.parse(
    "rax_00000000-0000-4000-8000-000000000001",
  ),
  bootId: RunnerBootIdSchema.parse("rbt_00000000-0000-4000-8000-000000000002"),
  connectionGeneration: 1,
  connectionId: RunnerConnectionIdSchema.parse("rcn_00000000-0000-4000-8000-000000000003"),
  connectionLeaseId: RunnerConnectionLeaseIdSchema.parse(
    "rls_00000000-0000-4000-8000-000000000004",
  ),
  module: "integrations" as const,
  runnerId: RunnerIdSchema.parse("rnr_5d6e7f80-9a1b-4c2d-8e3f-4a5b6c7d8e9f"),
};

const sharedInput = {
  scope: "shared-desktop",
  backgroundControl: false,
  sharedDesktopInput: true,
  elevatedTargets: false,
} as const;

const computers = [
  {
    name: "Windows",
    platform: "win32",
    capabilities: v12WireCapabilities.windows,
    graphicalSessionId: "windows:1",
    strategy: (): PortableComputerUseStrategy =>
      windowsComputerUseStrategy(`e2e-${randomBytes(6).toString("hex")}`),
  },
  {
    name: "Linux on X11",
    platform: "linux",
    capabilities: {
      ...v12WireCapabilities.linuxX11ViewOnly,
      input: sharedInput,
      accessibilityTree: true,
    } satisfies DriverCapabilities,
    graphicalSessionId: "x11:0",
    strategy: (root: string): PortableComputerUseStrategy =>
      linuxComputerUseStrategy({ XDG_RUNTIME_DIR: root, XDG_SESSION_TYPE: "x11" }),
  },
] as const;

type Computer = (typeof computers)[number];

/**
 * A healthy driver: hello and every permissions read describe the same desktop, which streams
 * H.264 window video on its media pipe. It listens only once `listen` is called.
 */
async function v12Driver(
  computer: Computer,
  initialMode: "healthy" | "incompatible" | "drop-permissions" = "healthy",
) {
  let mode = initialMode;
  const root = await mkdtemp(path.join(process.platform === "darwin" ? "/tmp" : tmpdir(), "osbr-"));
  cleanups.push(async () => rm(root, { recursive: true, force: true }));
  const base = computer.strategy(root);
  // Windows names a pipe; a Unix socket stands in for it where the tests run off Windows.
  const strategy: PortableComputerUseStrategy =
    process.platform === "win32"
      ? computer.platform === "win32"
        ? base
        : { ...base, ...windowsEndpoints() }
      : { ...base, endpoint: path.join(root, "d.sock"), mediaEndpoint: path.join(root, "m.sock") };
  const seat = { ...v12WireResults.hello.seat, graphicalSessionId: computer.graphicalSessionId };
  const description = {
    capabilities: computer.capabilities,
    remedies: [],
    session: "interactive",
  } as const;
  const hello = {
    ...v12WireResults.hello,
    ...description,
    graphicalSessionId: computer.graphicalSessionId,
    seat,
    media: { wireVersion: 1, codecs: ["h264"] },
  };
  const received: string[] = [];
  const readTimes: number[] = [];
  const sockets = new Set<Socket>();
  const server: Server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    const reader = new LengthPrefixedJsonReader(computerUseDriverMaxFrameBytes);
    socket.on("data", (chunk: Buffer) => {
      for (const frame of reader.push(chunk) as { id: number; method: string }[]) {
        received.push(frame.method);
        if (frame.method === "permissions.get") readTimes.push(Date.now());
        if (mode === "incompatible" && frame.method === "hello") {
          socket.write(
            encodeDriverFrame({
              id: frame.id,
              result: { ...hello, protocolVersion: 99, minProtocolVersion: 99 },
            }),
          );
          continue;
        }
        if (mode === "drop-permissions" && frame.method === "permissions.get") {
          socket.destroy();
          return;
        }
        const result =
          frame.method === "hello"
            ? hello
            : frame.method === "permissions.get"
              ? description
              : (v12WireResults as Record<string, unknown>)[frame.method];
        socket.write(encodeDriverFrame({ id: frame.id, result }));
      }
    });
  });
  let listening: Promise<void> | undefined;
  cleanups.push(async () => {
    for (const socket of sockets) socket.destroy();
    if (listening) await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return {
    strategy,
    /** Every method the driver was asked, in order. */
    received,
    readTimes,
    reads: () => received.filter((method) => method === "permissions.get").length,
    dropAllSockets: () => {
      for (const socket of sockets) socket.destroy();
    },
    setMode: (next: "healthy" | "incompatible" | "drop-permissions") => {
      mode = next;
    },
    listen: () =>
      (listening ??= new Promise<void>((resolve) => server.listen(strategy.endpoint, resolve))),
  };
}

function windowsEndpoints() {
  const hash = randomBytes(6).toString("hex");
  return {
    endpoint: `\\\\.\\pipe\\opensteer-e2e-${hash}`,
    mediaEndpoint: `\\\\.\\pipe\\opensteer-e2e-media-${hash}`,
  };
}

/** Desktop main and one Runner on the computer, joined by the slot's real bridge. */
async function computerHarness(
  computer: Computer,
  options: {
    readonly driverUp: boolean;
    readonly mode?: "healthy" | "incompatible" | "drop-permissions";
    readonly reconnectDelaysMs?: readonly number[];
  },
) {
  const driver = await v12Driver(computer, options.mode);
  if (options.driverUp) await driver.listen();
  const portable = new PortableComputerUseDriver({
    strategy: driver.strategy,
    clientVersion: "0.1.219",
    ...(options.reconnectDelaysMs ? { reconnectDelaysMs: options.reconnectDelaysMs } : {}),
  });
  // Each announcement is one `grants.changed` to every connected Runner.
  let announced = 0;
  portable.onChanged(() => (announced += 1));
  const computerUse = new ComputerUseService({
    appBundleId: "com.opensteer.desktop",
    appVersion: "0.0.0",
    bundledHelperPath: () => "/nowhere",
    platform: computer.platform,
    portable,
    teamId: null,
  });
  cleanups.push(async () => computerUse.stop());
  const bridge = await computerUse.startForSlot("dep_2f1a2b4c-5d6e-4f80-9a1b-2c3d4e5f6071");
  if (!bridge) throw new Error("The bridge did not start");

  // The Runner: prepared as it starts on this platform, its boot probe included.
  const dataDirectory = await mkdtemp(path.join(tmpdir(), "osbr-runner-"));
  cleanups.push(async () => rm(dataDirectory, { recursive: true, force: true }));
  const prepared = await prepareIntegrationsModule({
    computerUseBridge: { token: bridge.token, url: new URL(bridge.url) },
    dataDirectory,
    platform: computer.platform,
  });
  if (!prepared?.computerUse) throw new Error("The Runner did not open the bridge");
  cleanups.push(async () => prepared.close?.());
  let descriptorChanges = 0;
  prepared.onDescriptorChanged?.(() => (descriptorChanges += 1));
  const grantsChanged = { count: 0 };
  prepared.computerUse.onGrantsChanged(() => (grantsChanged.count += 1));

  const module = new ComputerAppModuleHandler({
    computerUse: prepared.computerUse,
    ...(prepared.windowVideo ? { windowVideo: prepared.windowVideo } : {}),
    logger: { error: () => undefined, info: () => undefined },
    providers: prepared.providers,
    statusIntervalMs: 3_600_000,
  });
  cleanups.push(async () => module.detach());
  const hostStream: IntegrationsModuleEvent[] = [];
  return {
    driver,
    prepared,
    hostStream,
    announced: () => announced,
    descriptorChanges: () => descriptorChanges,
    grantsChanged: () => grantsChanged.count,
    /** The Runner's Host connection comes up, with a Host that reads v12 driver fields. */
    attach: () =>
      module.attach({
        browserAttachPublicKeys: undefined,
        computerUseDriver: 12,
        fence: runnerFence,
        send: async (payload: Buffer | string) => {
          hostStream.push(IntegrationsModuleEventSchema.parse(JSON.parse(payload.toString())));
        },
      } satisfies RunnerModuleStream),
  };
}

/** The newest desktop entry the Runner reported to its Host, or undefined before one. */
function desktopEntry(events: readonly IntegrationsModuleEvent[]) {
  const statuses = events.filter(
    (event): event is Extract<IntegrationsModuleEvent, { type: "runner.integrations.status" }> =>
      event.type === "runner.integrations.status",
  );
  return statuses.at(-1)?.apps.find((app) => app.definitionId === desktopAppDefinitionId);
}

function operationStates(events: readonly IntegrationsModuleEvent[]) {
  return Object.fromEntries(
    (desktopEntry(events)?.operations ?? []).map(({ operation, state, detail }) => [
      operation,
      { state, detail },
    ]),
  );
}

/**
 * Waits until nothing moves: every driver frame, announcement, `grants.changed`, descriptor
 * change and Host frame the same across consecutive looks. A storm never gets there.
 */
async function quiet(harness: Awaited<ReturnType<typeof computerHarness>>): Promise<void> {
  const signature = () =>
    [
      harness.driver.received.length,
      harness.announced(),
      harness.grantsChanged(),
      harness.descriptorChanges(),
      harness.hostStream.length,
    ].join("|");
  let last = signature();
  let unchanged = 0;
  await vi.waitFor(
    () => {
      const now = signature();
      unchanged = now === last ? unchanged + 1 : 0;
      last = now;
      if (unchanged < 10) throw new Error(`Still moving: ${now}`);
    },
    { interval: 20, timeout: 5_000 },
  );
}

const waitLong = { interval: 10, timeout: 10_000 };

describe.each(computers)(
  "a $name computer's desktop, through the bridge to its Runner",
  (computer) => {
    it("settles readiness from the boot probe: ready, described, and no grants.changed storm", async () => {
      const harness = await computerHarness(computer, { driverUp: true });
      // The boot probe's answer is the Runner's: its driver is described from the start, video
      // included, so the descriptor it signs never has to change for a healthy driver.
      expect(harness.prepared.computerUse?.driver()).toMatchObject({
        protocolVersion: 12,
        capabilities: { backend: computer.capabilities.backend, capture: { video: true } },
        session: "interactive",
      });
      expect(harness.prepared.descriptor).toMatchObject({
        computerUseDriver: { protocolVersion: 12, backend: computer.capabilities.backend },
        macWindowVideoVersion: 1,
      });

      harness.attach();
      await vi.waitFor(
        () =>
          expect(operationStates(harness.hostStream)).toEqual({
            observe: { state: "ready", detail: null },
            act: { state: "ready", detail: null },
          }),
        waitLong,
      );
      await quiet(harness);
      // Not one read per answer: the first connection's description is announced once, after the
      // boot probe's answer, and the one re-read it asks for finds nothing new.
      expect(harness.announced()).toBe(1);
      expect(harness.grantsChanged()).toBe(1);
      expect(harness.driver.reads()).toBeLessThan(3);
      expect(harness.driver.received.filter((method) => method === "hello")).toHaveLength(1);
      expect(harness.descriptorChanges()).toBe(0);
      expect(desktopEntry(harness.hostStream)).toMatchObject({
        desktopSession: "interactive",
        inputSeat: { state: "free", graphicalSessionId: computer.graphicalSessionId },
        desktopCapabilities: { screenshots: true, tree: true, video: true },
      });
      expect(JSON.stringify(harness.hostStream)).not.toContain(
        "Waiting for the Opensteer desktop app to describe its computer use",
      );

      // A later look reads once more and announces nothing.
      const reads = harness.driver.reads();
      await harness.prepared.computerUse?.revalidateReadiness();
      await quiet(harness);
      expect(harness.driver.reads()).toBeLessThanOrEqual(reads + 1);
      expect(harness.announced()).toBe(1);
      expect(harness.grantsChanged()).toBe(1);
    });

    it("says a driver that started after the Runner did, once, with its window video", async () => {
      const harness = await computerHarness(computer, { driverUp: false });
      // Nothing answered the boot probe: the descriptor states only what the platform always is.
      expect(harness.prepared.computerUse?.driver()).toBeUndefined();
      expect(harness.prepared.descriptor).not.toHaveProperty("macWindowVideoVersion");
      expect(harness.driver.received).toEqual([]);

      await harness.driver.listen();
      harness.attach();
      await vi.waitFor(
        () =>
          expect(operationStates(harness.hostStream)).toEqual({
            observe: { state: "ready", detail: null },
            act: { state: "ready", detail: null },
          }),
        waitLong,
      );
      await vi.waitFor(() => expect(harness.descriptorChanges()).toBe(1), waitLong);
      await quiet(harness);
      expect(harness.descriptorChanges()).toBe(1);
      expect(harness.prepared.currentDescriptor?.()).toMatchObject({
        computerUseDriver: { backend: computer.capabilities.backend },
        macWindowVideoVersion: 1,
        displayProfile: 1,
      });
      expect(harness.announced()).toBe(1);
      expect(harness.driver.reads()).toBeLessThan(3);
    });

    it("does not storm hellos or grants.changed when a driver speaks an incompatible protocol", async () => {
      const harness = await computerHarness(computer, {
        driverUp: true,
        mode: "incompatible",
      });
      harness.attach();
      await vi.waitFor(() => expect(harness.hostStream.length).toBeGreaterThanOrEqual(1), waitLong);
      await quiet(harness);
      const hellos = harness.driver.received.filter((method) => method === "hello").length;
      expect(hellos).toBeLessThanOrEqual(3);
      expect(harness.announced()).toBe(0);
      expect(harness.grantsChanged()).toBeLessThanOrEqual(1);
    });

    it("does not storm frames or grants.changed when a driver disconnects during permissions.get", async () => {
      const harness = await computerHarness(computer, {
        driverUp: true,
        mode: "drop-permissions",
      });
      harness.attach();
      await vi.waitFor(() => expect(harness.hostStream.length).toBeGreaterThanOrEqual(1), waitLong);
      await quiet(harness);
      expect(harness.driver.received.length).toBeLessThan(15);
      expect(harness.grantsChanged()).toBeLessThanOrEqual(2);
    });

    it("backs off sustained permissions.get failures after healthy startup and recovers when healthy again", async () => {
      const harness = await computerHarness(computer, {
        driverUp: true,
        reconnectDelaysMs: [40, 200, 500, 1_000],
      });
      harness.attach();
      await vi.waitFor(
        () =>
          expect(operationStates(harness.hostStream)).toEqual({
            observe: { state: "ready", detail: null },
            act: { state: "ready", detail: null },
          }),
        waitLong,
      );
      // Now drop the previously healthy connection and fail every permissions.get response.
      const readsBefore = harness.driver.reads();
      const grantsBefore = harness.grantsChanged();
      harness.driver.setMode("drop-permissions");
      harness.driver.dropAllSockets();
      // Wait for three failed reads; backoff must grow instead of retrying flat-rate.
      await vi.waitFor(
        () => expect(harness.driver.reads() - readsBefore).toBeGreaterThanOrEqual(3),
        waitLong,
      );
      await vi.waitFor(
        () => expect(harness.prepared.computerUse?.readinessProbeFailed()).toBe(true),
        waitLong,
      );
      const failureTimes = harness.driver.readTimes.slice(readsBefore);
      const spanMs = failureTimes.at(-1)! - failureTimes[0]!;
      expect(spanMs).toBeGreaterThanOrEqual(200);
      expect(harness.driver.reads() - readsBefore).toBeLessThan(8);
      expect(harness.grantsChanged() - grantsBefore).toBeLessThan(8);

      // Once the driver answers permissions.get again, readiness recovers cleanly and probe failure clears.
      harness.driver.setMode("healthy");
      await vi.waitFor(
        () => expect(harness.prepared.computerUse?.readinessProbeFailed()).toBe(false),
        waitLong,
      );
      await vi.waitFor(
        () =>
          expect(operationStates(harness.hostStream)).toEqual({
            observe: { state: "ready", detail: null },
            act: { state: "ready", detail: null },
          }),
        waitLong,
      );
    });
  },
);
