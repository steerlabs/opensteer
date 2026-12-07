import { EventEmitter } from "node:events";
import { mkdtemp, readFile, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  MediaRecordType,
  decodeMediaRecord,
  encodeAckRecord,
  encodeKeyReqRecord,
} from "@opensteer/media";
import { BrowserSurfaceIdSchema } from "@opensteer/protocol/browser";
import type { BrowserRuntime } from "@opensteer/browser-runtime-core";
import { describe, expect, it, vi } from "vitest";
import type {
  TabCaptureLease,
  TabCaptureLeaseOptions,
  TabCaptureService,
} from "../browser/capture/tab-capture-service.js";

const fakes = vi.hoisted(() => ({
  prepare: vi.fn(async () => undefined),
  nativeProfilesAvailable: true,
  close: vi.fn(),
  runtime: vi.fn(),
  shutdown: vi.fn(async () => undefined),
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
    readonly #options: { mediaCapture?: TabCaptureLease };
    constructor(options: { mediaCapture?: TabCaptureLease }) {
      this.#options = options;
      fakes.launcher(options);
    }
    get nativeProfilesAvailable() {
      return fakes.nativeProfilesAvailable;
    }
    prepare = fakes.prepare;
    close() {
      fakes.close();
      this.#options.mediaCapture?.release();
    }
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
    shutdown = fakes.shutdown;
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

function captureFixture() {
  const mediaCapture = { startCapture: vi.fn(), release: vi.fn() } satisfies TabCaptureLease;
  const lease = vi.fn((_options: TabCaptureLeaseOptions) => mediaCapture);
  return { lease, mediaCapture, tabCapture: { lease } as unknown as TabCaptureService };
}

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
  it.each([
    ["constructing the launcher", fakes.launcher],
    ["preparing the launcher", fakes.prepare],
    ["constructing the runtime", fakes.runtime],
    ["constructing the server", fakes.server],
    ["starting the server", fakes.start],
  ] as const)("releases the capture lease when startup fails while %s", async (stage, fail) => {
    const error = new Error(`Failed while ${stage}`);
    fail.mockImplementationOnce(() => {
      throw error;
    });
    const { mediaCapture, tabCapture } = captureFixture();
    const directory = await mkdtemp(path.join(tmpdir(), "local-browser-composition-"));
    try {
      await expect(
        startLocalBrowserRuntime({
          downloads: { accept: vi.fn() },
          pagePolicyPreloadPath: "/page.cjs",
          profileRoot: directory,
          runtimeId: "test",
          tabCapture,
        }),
      ).rejects.toBe(error);
      expect(mediaCapture.release).toHaveBeenCalledOnce();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("logs capture and stream diagnostics and forwards a Team lease's direct ports", async () => {
    const { lease, mediaCapture, tabCapture } = captureFixture();
    const directory = await mkdtemp(path.join(tmpdir(), "local-browser-composition-"));
    const logPath = path.join(directory, "browser.log");
    const mediaPortSink = { attachMediaStreamPort: vi.fn(() => true) };
    try {
      const handle = await startLocalBrowserRuntime({
        downloads: { accept: vi.fn() },
        logPath,
        mediaPortSink,
        pagePolicyPreloadPath: "/page.cjs",
        profileRoot: directory,
        runtimeId: "team-browser",
        tabCapture,
      });
      const captureDiagnostic = {
        event: "media.capture.capture-ended",
        owner: "team-browser",
        stream: 7,
        reason: "track-ended",
      } as const;
      const streamDiagnostic = {
        event: "browser.stream.recovered",
        stream: 7,
        surfaceId: BrowserSurfaceIdSchema.parse("bsf_00000000-0000-4000-8000-000000000001"),
        afterAttempts: 1,
      } as const;
      try {
        expect(fakes.launcher).toHaveBeenCalledWith(expect.objectContaining({ mediaCapture }));
        const [{ owner, onDiagnostic, portSink }] = lease.mock.calls[0]!;
        expect(owner).toBe("team-browser");
        onDiagnostic!(captureDiagnostic);
        const runtimeOptions = fakes.runtime.mock.calls.at(-1)![0] as ConstructorParameters<
          typeof BrowserRuntime
        >[0];
        runtimeOptions.onStreamDiagnostic!(streamDiagnostic);
        const port = {} as Electron.MessagePortMain;
        expect(portSink.attachMediaStreamPort(7, port)).toBe(true);
        expect(mediaPortSink.attachMediaStreamPort).toHaveBeenCalledExactlyOnceWith(7, port);
      } finally {
        await handle.stop();
      }
      expect(mediaCapture.release).toHaveBeenCalledOnce();
      const log = await readFile(logPath, "utf8");
      expect(log).toContain(JSON.stringify(captureDiagnostic));
      expect(log).toContain(JSON.stringify(streamDiagnostic));
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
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
    const { lease, tabCapture } = captureFixture();
    const handle = await startLocalBrowserRuntime({
      downloads: { accept: vi.fn() },
      pagePolicyPreloadPath: "/page.cjs",
      profileRoot: directory,
      runtimeId: "media-ports",
      tabCapture,
    });

    const [{ portSink }] = lease.mock.calls[0]!;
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

    expect(portSink.attachMediaStreamPort(7, port1 as never)).toBe(true);
    expect(port1.started).toBe(true);

    // Rebinding stream 7 immediately disposes port1 (sends CLOSE, closes port, unregisters control).
    expect(portSink.attachMediaStreamPort(7, port2 as never)).toBe(true);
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
    expect(portSink.attachMediaStreamPort(8, portOther as never)).toBe(true);
    await handle.stop();
    expect(port2.closed).toBe(true);
    expect(portOther.closed).toBe(true);
    expect(unregisters[1]).toHaveBeenCalledTimes(1);
    expect(unregisters[2]).toHaveBeenCalledTimes(1);
    await rm(directory, { recursive: true, force: true });
  });
});
