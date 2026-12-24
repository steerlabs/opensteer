import { parseRunnerConfig } from "@opensteer/config";
import type { DeviceFacts, DevicePermissionsMap } from "@opensteer/core";
import {
  RunnerBootIdSchema,
  RunnerToHostMessageSchema,
  type RunnerConnectionFence,
  type RunnerDescriptor,
} from "@opensteer/protocol";
import { FileRunnerIdentityStore } from "@opensteer/runner-client";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import { LocalMcpServers } from "../computer-apps/local-mcp-servers.js";
import { ReconnectingHostConnection } from "./host-connection.js";

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A Home that welcomes one Runner, keeps the facts it reports, and can ask it to look again. */
async function home() {
  const server = createServer();
  const webSockets = new WebSocketServer({ path: "/internal/v1/runners", server });
  const facts: DeviceFacts[] = [];
  const reports: DevicePermissionsMap[] = [];
  const descriptors: RunnerDescriptor[] = [];
  const welcomed: { readonly fence: RunnerConnectionFence; readonly socket: WebSocket }[] = [];
  webSockets.on("connection", (socket) => {
    socket.send(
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
    socket.on("message", (data) => {
      const message = RunnerToHostMessageSchema.parse(JSON.parse(String(data)));
      if (message.type === "runner.device.facts") {
        reports.push(message.facts.permissions);
        facts.push(message.facts);
      }
      if (message.type !== "runner.enroll" && message.type !== "runner.authenticate") return;
      descriptors.push(message.descriptor);
      const fence = {
        bootId: message.descriptor.bootId,
        connectionGeneration: welcomed.length + 1,
        connectionId: `rcn_${randomUUID()}`,
        connectionLeaseId: `rls_${randomUUID()}`,
        runnerId: message.descriptor.runnerId,
      } as RunnerConnectionFence;
      welcomed.push({ fence, socket });
      socket.send(
        JSON.stringify({
          ...fence,
          acceptsDeviceFacts: true,
          allowedModules: ["integrations", "shell"],
          connectionLeaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
          environmentIds: [],
          heartbeatIntervalMs: 60_000,
          serverTime: new Date().toISOString(),
          type: "host.welcome",
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(async () => {
    for (const client of webSockets.clients) client.terminate();
    await new Promise<void>((resolve) => webSockets.close(() => resolve()));
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return {
    descriptors,
    facts,
    drop: (): void => welcomed.at(-1)!.socket.close(1001, "Host restarting"),
    look: (options?: { readonly force?: boolean }): void => {
      const { fence, socket } = welcomed.at(-1)!;
      socket.send(
        JSON.stringify({
          ...fence,
          ...(options?.force ? { force: true } : {}),
          type: "host.device.look",
        }),
      );
    },
    reports,
    /** Every frame sent either way before this has been handled. */
    settled: async (): Promise<void> => {
      const { socket } = welcomed.at(-1)!;
      const pong = once(socket, "pong");
      socket.ping();
      await pong;
      await new Promise<void>((resolve) => setImmediate(resolve));
    },
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
  };
}

const off = { accessibility: "denied", screenRecording: "denied" } as const;
const messages = "com.opensteer.plugin.apple-messages";
const pluginApps = {
  [messages]: {
    name: "Opensteer Messages",
    permissions: { automation: "requestable", contacts: "granted", "full-disk-access": "granted" },
  },
} as const;

async function connect(platform: "darwin" | "linux" | "win32") {
  const host = await home();
  const root = await mkdtemp(join(tmpdir(), "opensteer-runner-facts-"));
  const identityStore = new FileRunnerIdentityStore({ dataDirectory: root, environmentless: true });
  const identity = await identityStore.loadOrCreate();
  const probeFullDiskAccess = vi.fn(async () => false);
  const computerUse = {
    pluginApps: vi.fn(async (_options?: unknown): Promise<unknown> => pluginApps),
    onGrantsChanged: vi.fn((_listener: () => void) => () => undefined),
    permissions: vi.fn(async (_options?: unknown): Promise<unknown> => off),
  };
  const connection = new ReconnectingHostConnection({
    bootId: RunnerBootIdSchema.parse(`rbt_${randomUUID()}`),
    config: parseRunnerConfig({
      OPENSTEER_DEPLOYMENT_KIND: "personal",
      OPENSTEER_HOST_URL: host.url,
      OPENSTEER_RUNNER_DATA_DIR: root,
      OPENSTEER_RUNNER_ENROLLMENT_TOKEN: randomBytes(24).toString("base64url"),
      OPENSTEER_MODE: "development",
      OPENSTEER_RUNNER_MODULES: "shell",
      OPENSTEER_RUNNER_NAME: "Test Computer",
      OPENSTEER_RUNNER_ID: identity.runnerId,
      OPENSTEER_RUNNER_KIND: "local",
    }),
    identity,
    identityStore,
    integrationsModule: {
      computerUse: computerUse as never,
      descriptor: { platform },
      localMcp: new LocalMcpServers(),
      providers: [],
    },
    logger: { error: () => undefined, info: () => undefined },
    platform,
    probeFullDiskAccess,
    runtimeVersion: "0.0.0",
    shellModule: {
      descriptor: {
        hostPublicKey:
          "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcH",
        platform,
      },
      helperBinary: process.execPath,
      hostKeyPath: "/runner/shell_host_ed25519",
    },
  });
  const stop = new AbortController();
  const running = connection.run(stop.signal);
  cleanups.push(async () => {
    stop.abort(new Error("test complete"));
    await running.catch(() => undefined);
    await rm(root, { force: true, recursive: true });
  });
  return { ...host, computerUse, probeFullDiskAccess };
}

describe("what a Runner reports of its device", () => {
  it("reads every permission again when asked to look, and reports only a change", async () => {
    const mac = await connect("darwin");
    await vi.waitFor(() => expect(mac.reports).toHaveLength(1));
    // The hello waits for no helper app, so it says only what the Runner reads by itself.
    expect(mac.descriptors[0]?.deviceFacts?.permissions).toEqual({ "full-disk-access": "denied" });
    expect(mac.reports[0]).toEqual({
      accessibility: "denied",
      "full-disk-access": "denied",
      "screen-recording": "denied",
    });
    // Each plugin's app has its own, and Messages' Full Disk Access is never Opensteer's.
    expect(mac.facts[0]?.plugins).toEqual({ [messages]: pluginApps[messages].permissions });

    mac.look();
    await vi.waitFor(() => expect(mac.computerUse.permissions).toHaveBeenCalledTimes(2));
    // Only the Home's look has the desktop ask its helpers again.
    for (const read of [mac.computerUse.permissions, mac.computerUse.pluginApps])
      expect(read.mock.calls).toEqual([[{}], [{ fresh: true }]]);
    await mac.settled();
    expect(mac.reports).toHaveLength(1);

    mac.probeFullDiskAccess.mockResolvedValue(true);
    mac.look();
    await vi.waitFor(() => expect(mac.reports).toHaveLength(2));
    expect(mac.reports[1]).toMatchObject({ "full-disk-access": "granted" });

    // An explicit forced look reports even when unchanged (e.g. after a Host-side refusal downgrade).
    mac.look({ force: true });
    await vi.waitFor(() => expect(mac.reports).toHaveLength(3));
    expect(mac.reports[2]).toMatchObject({ "full-disk-access": "granted" });
  });

  it("reads again when the person at the Mac answers macOS", async () => {
    const mac = await connect("darwin");
    await vi.waitFor(() => expect(mac.reports).toHaveLength(1));
    mac.computerUse.permissions.mockResolvedValue({ ...off, screenRecording: "granted" });
    const [grantsChanged] = mac.computerUse.onGrantsChanged.mock.calls[0]!;
    grantsChanged();
    await vi.waitFor(() => expect(mac.reports).toHaveLength(2));
    expect(mac.reports[1]).toMatchObject({ "screen-recording": "granted" });
  });

  it("says what is on now when it connects again", async () => {
    const mac = await connect("darwin");
    await vi.waitFor(() => expect(mac.reports).toHaveLength(1));
    mac.probeFullDiskAccess.mockResolvedValue(true);
    mac.computerUse.permissions.mockResolvedValue({ ...off, accessibility: "granted" });
    mac.drop();
    await vi.waitFor(() => expect(mac.reports).toHaveLength(2), { timeout: 4_000 });
    expect(mac.descriptors[1]?.deviceFacts?.permissions).toEqual({ "full-disk-access": "granted" });
    expect(mac.reports[1]).toMatchObject({
      accessibility: "granted",
      "full-disk-access": "granted",
    });
  });

  it("looks once more, however often it is asked while it is reading", async () => {
    const mac = await connect("darwin");
    await vi.waitFor(() => expect(mac.reports).toHaveLength(1));
    const slow = Promise.withResolvers<unknown>();
    mac.computerUse.permissions.mockReturnValueOnce(slow.promise);
    mac.look();
    await vi.waitFor(() => expect(mac.computerUse.permissions).toHaveBeenCalledTimes(2));

    mac.computerUse.permissions.mockResolvedValue({ ...off, accessibility: "granted" });
    for (let asked = 0; asked < 5; asked += 1) mac.look();
    await mac.settled();
    expect(mac.computerUse.permissions).toHaveBeenCalledTimes(2);

    slow.resolve(off);
    await vi.waitFor(() => expect(mac.reports).toHaveLength(2));
    await mac.settled();
    expect(mac.reports[1]).toMatchObject({ accessibility: "granted" });
    expect(mac.computerUse.permissions).toHaveBeenCalledTimes(3);
  });

  it("leaves out a permission it could not read, and says nothing when that is all that changed", async () => {
    const mac = await connect("darwin");
    await vi.waitFor(() => expect(mac.reports).toHaveLength(1));
    mac.computerUse.permissions.mockRejectedValue(new Error("the helper is not running"));
    mac.computerUse.pluginApps.mockRejectedValue(new Error("the helper is not running"));
    mac.look();
    await vi.waitFor(() => expect(mac.computerUse.permissions).toHaveBeenCalledTimes(2));
    await mac.settled();
    expect(mac.reports).toHaveLength(1);

    mac.probeFullDiskAccess.mockResolvedValue(true);
    mac.look();
    await vi.waitFor(() => expect(mac.reports).toHaveLength(2));
    expect(mac.reports[1]).toEqual({ "full-disk-access": "granted" });
  });

  it("says of a plugin's app only what macOS can say now, so the Home keeps what it said before", async () => {
    const mac = await connect("darwin");
    await vi.waitFor(() => expect(mac.reports).toHaveLength(1));
    const says = (automation: "granted" | "unknown") => {
      const app = pluginApps[messages];
      const permissions = { ...app.permissions, automation };
      mac.computerUse.pluginApps.mockResolvedValue({ [messages]: { ...app, permissions } });
    };
    says("granted");
    mac.look();
    await vi.waitFor(() => expect(mac.facts).toHaveLength(2));
    expect(mac.facts[1]?.plugins?.[messages]?.automation).toBe("granted");

    // Messages is closed: nothing changed, and one that never said is not said to be allowed.
    says("unknown");
    mac.look();
    await vi.waitFor(() => expect(mac.computerUse.pluginApps).toHaveBeenCalledTimes(3));
    await mac.settled();
    expect(mac.facts).toHaveLength(2);
    mac.look({ force: true });
    await vi.waitFor(() => expect(mac.facts).toHaveLength(3));
    expect(mac.facts[2]?.plugins?.[messages]).toEqual({
      contacts: "granted",
      "full-disk-access": "granted",
    });
  });

  it.each(["linux", "win32"] as const)("reports no macOS permission from %s", async (platform) => {
    const computer = await connect(platform);
    await vi.waitFor(() => expect(computer.descriptors).toHaveLength(1));
    expect(computer.descriptors[0]?.deviceFacts?.permissions).toEqual({});
    await vi.waitFor(() =>
      expect(computer.computerUse.onGrantsChanged).toHaveBeenCalledWith(expect.any(Function)),
    );
    computer.look();
    await computer.settled();
    expect(computer.reports).toEqual([]);
    expect(computer.probeFullDiskAccess).not.toHaveBeenCalled();
    expect(computer.computerUse.permissions).not.toHaveBeenCalled();
    expect(computer.computerUse.pluginApps).not.toHaveBeenCalled();
  });
});
