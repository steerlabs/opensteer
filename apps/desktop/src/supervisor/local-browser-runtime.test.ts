import { EventEmitter } from "node:events";
import { mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  MediaRecordType,
  decodeMediaRecord,
  encodeAckRecord,
  encodeKeyReqRecord,
} from "@opensteer/media";
import { describe, expect, it, vi } from "vitest";
import type { MediaPortAttachSink } from "../browser/capture/tab-capture-host.js";

const fakes = vi.hoisted(() => ({
  prepare: vi.fn(async () => undefined),
  nativeProfilesAvailable: true,
  close: vi.fn(),
  runtime: vi.fn(),
  launcher: vi.fn(),
  start: vi.fn(async () => ({ host: "127.0.0.1", port: 1 })),
  serverClose: vi.fn(async () => undefined),
  server: vi.fn(),
  sendRecord: vi.fn(),
  registerControl: vi.fn((_stream: number, _handler: (record: Uint8Array) => void) => vi.fn()),
  attachStandardCdp: vi.fn(async (..._args: unknown[]) => ({
    signal: new AbortController().signal,
    close: vi.fn(),
  })),
}));
vi.mock("../browser/electron-browser-launcher.js", () => ({
  ElectronBrowserLauncher: class {
    constructor(options: unknown) {
      fakes.launcher(options);
    }
    get nativeProfilesAvailable() {
      return fakes.nativeProfilesAvailable;
    }
    prepare = fakes.prepare;
    close = fakes.close;
  },
}));
vi.mock("@opensteer/browser-runtime-core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@opensteer/browser-runtime-core")>()),
  BrowserRuntime: class {
    readonly mediaTransport = {
      sendRecord: fakes.sendRecord,
      registerControl: fakes.registerControl,
    };
    constructor(options: unknown) {
      fakes.runtime(options);
    }
    attachStandardCdp(...args: unknown[]) {
      return fakes.attachStandardCdp(...args);
    }
  },
  BrowserRuntimeServer: class {
    constructor(options: unknown) {
      fakes.server(options);
    }
    start = fakes.start;
    close = fakes.serverClose;
  },
  Ed25519AttachTicketVerifier: { create: async () => ({}) },
  HttpBrowserProfileStateClient: class {},
  defaultAttachTicketReplayLedgerPath: (root: string) => `${root}/replay`,
  sessionFilesRoot: (root: string) => `${root}/sessions`,
}));
import { startLocalBrowserRuntime } from "./local-browser-runtime.js";

describe("local browser composition", () => {
  it("prepares before advertising and passes the same durable root to engine and runtime", async () => {
    const order: string[] = [];
    fakes.prepare.mockImplementationOnce(async () => {
      order.push("prepare");
    });
    fakes.start.mockImplementationOnce(async () => {
      order.push("advertise");
      return { host: "127.0.0.1", port: 1 };
    });
    const directory = await mkdtemp(path.join(tmpdir(), "local-browser-composition-"));
    const profileRoot = path.join(directory, "alias");
    await symlink(directory, profileRoot);
    const canonical = await realpath(directory);
    const handle = await startLocalBrowserRuntime({
      downloads: { accept: vi.fn() },
      pagePolicyPreloadPath: "/page.cjs",
      profileRoot,
      runtimeId: "test",
    });
    expect(order).toEqual(["prepare", "advertise"]);
    expect(handle.personFill).toBe(false);
    expect(fakes.launcher).toHaveBeenCalledWith(
      expect.objectContaining({ localProfileRoot: canonical }),
    );
    expect(fakes.runtime).toHaveBeenCalledWith(
      expect.objectContaining({
        localProfiles: { root: canonical },
      }),
    );
    await handle.stop();
    expect(fakes.close).toHaveBeenCalled();
    await rm(directory, { recursive: true, force: true });
  });
  it("advertises Guest and legacy only when native-profile encryption is unavailable", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "local-browser-composition-"));
    fakes.nativeProfilesAvailable = false;
    try {
      const handle = await startLocalBrowserRuntime({
        downloads: { accept: vi.fn() },
        pagePolicyPreloadPath: "/page.cjs",
        profileRoot: directory,
        runtimeId: "guest-only",
      });
      try {
        expect(fakes.runtime.mock.calls.at(-1)![0]).not.toHaveProperty("localProfiles");
        expect(fakes.start).toHaveBeenCalled();
      } finally {
        await handle.stop();
      }
    } finally {
      fakes.nativeProfilesAvailable = true;
      await rm(directory, { recursive: true, force: true });
    }
  });
  it("closes preparation resources if preparing fails", async () => {
    fakes.prepare.mockRejectedValueOnce(new Error("cannot prepare"));
    const directory = await mkdtemp(path.join(tmpdir(), "local-browser-composition-"));
    await expect(
      startLocalBrowserRuntime({
        downloads: { accept: vi.fn() },
        pagePolicyPreloadPath: "/page.cjs",
        profileRoot: directory,
        runtimeId: "test",
      }),
    ).rejects.toThrow("cannot prepare");
    await rm(directory, { recursive: true, force: true });
    expect(fakes.close).toHaveBeenCalled();
  });

  it("P1-1: disposes any prior MessagePort bound to the same stream and cleans up all ports on stop", async () => {
    fakes.sendRecord.mockClear();
    fakes.registerControl.mockClear();
    const unregisters: Array<ReturnType<typeof vi.fn>> = [];
    const controlHandlers = new Map<number, (record: Uint8Array) => void>();
    fakes.registerControl.mockImplementation(
      (stream: number, handler: (record: Uint8Array) => void) => {
        controlHandlers.set(stream, handler);
        const unreg = vi.fn(() => {
          if (controlHandlers.get(stream) === handler) controlHandlers.delete(stream);
        });
        unregisters.push(unreg);
        return unreg;
      },
    );

    const directory = await mkdtemp(path.join(tmpdir(), "local-browser-media-ports-"));
    const handle = await startLocalBrowserRuntime({
      downloads: { accept: vi.fn() },
      pagePolicyPreloadPath: "/page.cjs",
      profileRoot: directory,
      runtimeId: "media-ports",
    });

    const launcherOpts = fakes.launcher.mock.calls.at(-1)![0] as {
      mediaPortSink: MediaPortAttachSink;
    };
    const makePort = () => {
      const emitter = new EventEmitter();
      const posted: Uint8Array[] = [];
      return Object.assign(emitter, {
        posted,
        closed: false,
        started: false,
        postMessage(data: Uint8Array) {
          posted.push(data);
        },
        start() {
          this.started = true;
        },
        close() {
          this.closed = true;
        },
      });
    };

    const port1 = makePort();
    const port2 = makePort();
    const portOther = makePort();

    expect(launcherOpts.mediaPortSink.attachMediaStreamPort(7, port1 as never)).toBe(true);
    expect(port1.started).toBe(true);

    // Rebinding stream 7 immediately disposes port1 (sends CLOSE, closes port, unregisters control).
    expect(launcherOpts.mediaPortSink.attachMediaStreamPort(7, port2 as never)).toBe(true);
    expect(port1.closed).toBe(true);
    expect(unregisters[0]).toHaveBeenCalledTimes(1);
    expect(port1.posted.map((b) => decodeMediaRecord(b))).toContainEqual({
      type: MediaRecordType.CLOSE,
      stream: 7,
      body: { reason: "uplink-closed" },
    });

    // Late messages emitted on disposed port1 are ignored, while port2 forwards cleanly.
    port1.emit("message", { data: encodeKeyReqRecord(7, 1) });
    expect(fakes.sendRecord).not.toHaveBeenCalled();
    const validRec = encodeAckRecord(7, 2, 1);
    port2.emit("message", { data: validRec });
    expect(fakes.sendRecord).toHaveBeenCalledWith(validRec);

    // Stopping the runtime disposes all remaining active media ports.
    expect(launcherOpts.mediaPortSink.attachMediaStreamPort(8, portOther as never)).toBe(true);
    await handle.stop();
    expect(port2.closed).toBe(true);
    expect(portOther.closed).toBe(true);
    expect(unregisters[1]).toHaveBeenCalledTimes(1);
    expect(unregisters[2]).toHaveBeenCalledTimes(1);
    await rm(directory, { recursive: true, force: true });
  });
});
