import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { WebContents, WebFrameMain } from "electron";
import type { PageMediaStartRequest } from "@opensteer/browser-runtime-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { internalEncoderScheme } from "../../app/app-protocol.js";
import {
  TabCaptureService,
  encoderPartition,
  type TabCaptureServiceOptions,
} from "./tab-capture-service.js";

const fake = await vi.hoisted(async () => {
  const { createElectronContractFake } =
    await import("../../test-support/electron-contract-fake.js");
  return createElectronContractFake();
});
vi.mock("electron", () => fake.electron);

const messageChannel = "opensteer-media-encoder:message";
const eventChannel = "opensteer-media-encoder:event";
type FakeWindow = (typeof fake.windows)[number];
type FakePort = InstanceType<typeof fake.electron.MessageChannelMain>["port1"];
type EncoderMessage = { type: string; captureId: number; stream?: number };

describe("TabCaptureService", () => {
  let distDir: string;
  let firstWindow: number;
  const services: TabCaptureService[] = [];

  beforeEach(() => {
    firstWindow = fake.windows.length;
    distDir = mkdtempSync(path.join(tmpdir(), "opensteer-capture-service-"));
    writeFileSync(path.join(distDir, "browser-media-encoder-page.js"), "// page");
    writeFileSync(path.join(distDir, "browser-media-encoder-worker.js"), "// worker");
  });

  afterEach(async () => {
    try {
      for (const service of services.splice(0)) await service.close();
      fake.assertNoLeaks();
    } finally {
      vi.useRealTimers();
      rmSync(distDir, { recursive: true, force: true });
    }
  });

  function makeService(options: Partial<TabCaptureServiceOptions> = {}) {
    const diagnostic = vi.fn();
    const service = new TabCaptureService({
      distDir,
      preloadPath: path.join(distDir, "preload.cjs"),
      onDiagnostic: diagnostic,
      ...options,
    });
    services.push(service);
    return { service, diagnostic };
  }

  function makeLease(service: TabCaptureService, owner = "home-a") {
    const portSink = {
      attachMediaStreamPort: vi.fn((_stream: number, _port: unknown) => true),
    };
    const diagnostic = vi.fn();
    const lease = service.lease({ owner, portSink, onDiagnostic: diagnostic });
    return { lease, diagnostic, attach: portSink.attachMediaStreamPort };
  }

  function target() {
    const frame = { isDestroyed: vi.fn(() => false) };
    const webContents = { mainFrame: frame, isDestroyed: vi.fn(() => false), invalidate: vi.fn() };
    return { frame, webContents };
  }

  function capture(lease: ReturnType<typeof makeLease>["lease"], tab = target()) {
    const releaseRender = vi.fn();
    const request = {
      stream: 1,
      epoch: 3,
      maxLongSide: 1920,
      maxBitrateBps: 2_000_000,
      maxFps: 30,
      config: {
        viewportWidth: 1280,
        viewportHeight: 800,
        deviceScaleFactor: 1,
        geometryRevision: 1,
      },
      onEnded: vi.fn(),
      onPicture: vi.fn(),
    } satisfies PageMediaStartRequest;
    const result = lease.startCapture(
      tab.webContents as unknown as WebContents,
      releaseRender,
      request,
    );
    return { tab, request, releaseRender, result };
  }

  function rendererEvent(window: FakeWindow, event: object) {
    window.webContents.emitRendererMessage(eventChannel, event);
  }

  function currentWindow() {
    expect(fake.windows.length).toBeGreaterThan(firstWindow);
    return fake.windows.at(-1)!;
  }

  function partition() {
    return fake.electron.session.fromPartition(encoderPartition);
  }

  async function ready(service: TabCaptureService) {
    const boot = service.start();
    await vi.waitFor(() => expect(currentWindow().navigations).toHaveLength(1));
    const window = currentWindow();
    rendererEvent(window, { type: "ready" });
    await boot;
    return window;
  }

  async function startMessage(window: FakeWindow, index = 0) {
    return vi.waitFor(() => {
      const messages = window.webContents.messages.filter(
        ({ payload }) => (payload as EncoderMessage).type === "start",
      );
      const record = messages[index];
      expect(record).toBeDefined();
      expect(record!.channel).toBe(messageChannel);
      expect(record!.ports).toHaveLength(1);
      return { payload: record!.payload as EncoderMessage, port: record!.ports[0]! };
    });
  }

  function requestFrame(frame?: object | null) {
    const callback = vi.fn();
    partition().handlers.displayMediaRequest!(
      {
        frame: frame as WebFrameMain | null | undefined,
      } as Electron.DisplayMediaRequestHandlerHandlerRequest,
      callback,
    );
    expect(callback).toHaveBeenCalledTimes(1);
    return callback.mock.calls[0]![0] as unknown;
  }

  async function settleStart(window: FakeWindow, attempt: ReturnType<typeof capture>, index = 0) {
    const { payload, port } = await startMessage(window, index);
    expect(requestFrame(window.webContents.mainFrame)).toEqual({ video: attempt.tab.frame });
    rendererEvent(window, { ...payload, type: "started" });
    return { session: await attempt.result, captureId: payload.captureId, port };
  }

  function commands(window: FakeWindow) {
    return window.webContents.messages.map(({ channel, payload }) => {
      expect(channel).toBe(messageChannel);
      return payload;
    });
  }

  it("releases and reacquires a lease in the same partition, and reuses an idle renderer", async () => {
    const { service } = makeService();
    const leaseA = makeLease(service);
    const boot = service.start();
    expect(service.start()).toBe(boot);
    expect(service.health()).toEqual({ state: "booting", respawns: 0 });
    const window = await ready(service);
    expect(window.options).toMatchObject({ show: false, focusable: false, fullscreenable: false });
    expect(service.health()).toEqual({ state: "ready", respawns: 0 });
    const session = partition();
    expect(session.protocol.isProtocolHandled(internalEncoderScheme)).toBe(true);

    const first = capture(leaseA.lease);
    const { captureId, port } = await settleStart(window, first);
    const workerClosed = vi.fn();
    const runnerPort = leaseA.attach.mock.calls[0]![1] as FakePort;
    runnerPort.on("close", workerClosed);
    leaseA.lease.release();
    leaseA.lease.release();
    expect(commands(window)).toContainEqual({ type: "stop", captureId });
    port.close(); // The page tells the worker to stop and the worker closes its transferred port.
    expect(workerClosed).toHaveBeenCalledTimes(1);
    expect(first.releaseRender).toHaveBeenCalledTimes(1);
    expect(first.request.onEnded).not.toHaveBeenCalled();

    const leaseB = makeLease(service);
    const second = capture(leaseB.lease);
    const next = await settleStart(window, second, 1);
    expect(next.captureId).toBeGreaterThan(captureId);
    expect(currentWindow()).toBe(window);
    expect(partition()).toBe(session);
  });

  it("routes equal stream handles to separate sinks and replaces only its own capture", async () => {
    const { service, diagnostic } = makeService();
    const homeA = makeLease(service);
    const homeB = makeLease(service, "home-b");
    const window = await ready(service);
    const first = capture(homeA.lease);
    const second = capture(homeB.lease);
    const firstStart = await startMessage(window);
    expect(homeA.attach).toHaveBeenCalledWith(1, expect.anything());
    expect(homeB.attach).not.toHaveBeenCalled();
    expect(requestFrame({})).toBeNull();
    expect(requestFrame(null)).toBeNull();
    expect(requestFrame(window.webContents.mainFrame)).toEqual({ video: first.tab.frame });
    expect(requestFrame(window.webContents.mainFrame)).toBeNull();
    rendererEvent(window, { ...firstStart.payload, type: "started", captureId: -1 });
    expect(homeB.attach).not.toHaveBeenCalled();
    rendererEvent(window, { ...firstStart.payload, type: "started" });
    const firstSession = await first.result;
    const other = await settleStart(window, second, 1);
    expect(homeB.attach).toHaveBeenCalledWith(1, expect.anything());
    expect(homeB.attach.mock.calls[0]![1]).not.toBe(homeA.attach.mock.calls[0]![1]);

    const replacement = capture(homeA.lease);
    const third = await settleStart(window, replacement, 2);
    expect(third.captureId).toBeGreaterThan(other.captureId);
    expect(
      commands(window).filter((command) => (command as EncoderMessage).type === "stop"),
    ).toEqual([{ type: "stop", captureId: firstStart.payload.captureId }]);
    await firstSession.close();
    expect(first.releaseRender).toHaveBeenCalledTimes(1);
    expect(second.releaseRender).not.toHaveBeenCalled();

    other.session.nudge();
    other.session.updateConfig(4, second.request.config);
    other.session.pushStill(new Uint8Array([42]));
    expect(second.tab.webContents.invalidate).toHaveBeenCalledTimes(1);
    expect(commands(window)).toContainEqual({
      type: "update-config",
      captureId: other.captureId,
      epoch: 4,
      config: second.request.config,
    });
    expect(commands(window)).toContainEqual({
      type: "still",
      captureId: other.captureId,
      jpeg: new Uint8Array([42]),
    });

    homeA.lease.release();
    expect(replacement.releaseRender).toHaveBeenCalledTimes(1);
    expect(second.releaseRender).not.toHaveBeenCalled();
    rendererEvent(window, { type: "picture", captureId: other.captureId, stream: 1, owed: true });
    expect(second.request.onPicture).toHaveBeenCalledWith(true);
    rendererEvent(window, {
      type: "diagnostic",
      kind: "constraints-failed",
      captureId: other.captureId,
      stream: 1,
      reason: "overconstrained",
    });
    const constraintsError = {
      event: "media.capture.constraints-failed",
      owner: "home-b",
      stream: 1,
      reason: "overconstrained",
    };
    expect(homeB.diagnostic).toHaveBeenCalledWith(constraintsError);
    expect(diagnostic).toHaveBeenCalledWith(constraintsError);
    expect(homeA.diagnostic).not.toHaveBeenCalled();

    rendererEvent(window, {
      type: "fatal",
      captureId: other.captureId,
      stream: 1,
      reason: "uplink-port-closed",
    });
    expect(second.request.onEnded).toHaveBeenCalledWith("uplink-port-closed");
    expect(second.releaseRender).toHaveBeenCalledTimes(1);
    const ended = {
      event: "media.capture.capture-ended",
      owner: "home-b",
      stream: 1,
      reason: "uplink-port-closed",
    };
    expect(homeB.diagnostic).toHaveBeenCalledWith(ended);
    expect(diagnostic).toHaveBeenCalledWith(ended);
  });

  it("closes the singleton handlers and transferred ports and can start a new service", async () => {
    const { service } = makeService();
    const { lease } = makeLease(service);
    const window = await ready(service);
    const live = capture(lease);
    const first = await settleStart(window, live);
    const pending = capture(makeLease(service, "home-b").lease);
    const rejected = expect(pending.result).rejects.toThrow("Tab capture lease is released.");
    await startMessage(window, 1);
    await service.close();
    await rejected;
    await service.close();
    expect(live.releaseRender).toHaveBeenCalledTimes(1);
    expect(pending.releaseRender).toHaveBeenCalledTimes(1);
    expect(service.health()).toEqual({ state: "closed", respawns: 0 });
    expect(partition().protocol.isProtocolHandled(internalEncoderScheme)).toBe(false);
    fake.assertNoLeaks();

    const next = makeService();
    const other = makeLease(next.service, "home-b");
    const nextWindow = await ready(next.service);
    expect(nextWindow).not.toBe(window);
    expect(nextWindow.options.webPreferences?.session).toBe(partition());
    expect(partition().protocol.isProtocolHandled(internalEncoderScheme)).toBe(true);
    const second = await settleStart(nextWindow, capture(other.lease));
    expect(second.captureId).toBeGreaterThan(first.captureId);
  });

  it("reports loss during boot and rejects without advancing the readiness timer", async () => {
    vi.useFakeTimers();
    const { service, diagnostic } = makeService();
    const boot = service.start();
    const rejected = expect(boot).rejects.toThrow("encoder-renderer-crashed");
    currentWindow().webContents.emit("render-process-gone");
    await rejected;
    expect(service.health()).toEqual({
      state: "degraded",
      lastLoss: "encoder-renderer-crashed",
      respawns: 0,
    });
    expect(diagnostic.mock.calls.map(([event]) => event)).toEqual([
      { event: "media.capture.boot-failed", reason: "encoder-renderer-crashed", respawns: 0 },
      { event: "media.capture.renderer-lost", reason: "encoder-renderer-crashed", respawns: 0 },
    ]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("reports missing bundles and cleans up a failed boot", async () => {
    const { service, diagnostic } = makeService({ distDir: path.join(distDir, "missing") });
    const boot = service.start();
    await expect(boot).rejects.toThrow("ENOENT");
    expect(service.health()).toEqual({
      state: "degraded",
      respawns: 0,
      lastLoss: expect.stringContaining("ENOENT"),
    });
    expect(diagnostic).toHaveBeenCalledExactlyOnceWith({
      event: "media.capture.boot-failed",
      reason: expect.stringContaining("ENOENT"),
      respawns: 0,
    });
    expect(currentWindow().isDestroyed()).toBe(true);
  });

  it("rejects a boot immediately on close while releasing capture demand", async () => {
    vi.useFakeTimers();
    const { service, diagnostic } = makeService();
    const { lease } = makeLease(service);
    const attempt = capture(lease);
    const boot = expect(service.start()).rejects.toThrow("Tab capture service is closed.");
    const rejected = expect(attempt.result).rejects.toThrow("Tab capture lease is released.");
    await service.close();
    await Promise.all([boot, rejected]);
    expect(vi.getTimerCount()).toBe(0);
    expect(attempt.releaseRender).toHaveBeenCalledTimes(1);
    expect(diagnostic).not.toHaveBeenCalled();
  });

  it("rejects acquiring captures on crash, then ignores late events from the old window", async () => {
    vi.useFakeTimers();
    const { service, diagnostic } = makeService();
    const { lease, diagnostic: leaseDiagnostic } = makeLease(service);
    const first = await ready(service);
    const lateClosed = first.listeners("closed")[0]!;
    const attempt = capture(lease);
    const rejected = expect(attempt.result).rejects.toThrow("encoder-renderer-crashed");
    const firstStart = await startMessage(first);
    first.webContents.emit("render-process-gone");
    await rejected;
    expect(attempt.releaseRender).toHaveBeenCalledTimes(1);
    expect(fake.openPorts.size).toBe(0);
    const failed = {
      event: "media.capture.start-failed",
      owner: "home-a",
      stream: 1,
      reason: "encoder-renderer-crashed",
    };
    expect(diagnostic).toHaveBeenCalledWith(failed);
    expect(leaseDiagnostic).toHaveBeenCalledWith(failed);
    expect(diagnostic).toHaveBeenCalledWith({
      event: "media.capture.renderer-lost",
      reason: "encoder-renderer-crashed",
      respawns: 0,
    });

    await vi.advanceTimersByTimeAsync(250);
    const replacement = await ready(service);
    const next = capture(lease);
    const live = await settleStart(replacement, next);
    lateClosed();
    rendererEvent(first, { ...firstStart.payload, type: "fatal", reason: "stale" });
    expect(service.health()).toEqual({
      state: "ready",
      lastLoss: "encoder-renderer-crashed",
      respawns: 1,
    });
    expect(live.captureId).toBeGreaterThan(firstStart.payload.captureId);
    expect(next.releaseRender).not.toHaveBeenCalled();

    replacement.webContents.emit("render-process-gone");
    expect(next.request.onEnded).toHaveBeenCalledWith("encoder-renderer-crashed");
    expect(next.releaseRender).toHaveBeenCalledTimes(1);
    expect(leaseDiagnostic).toHaveBeenCalledWith({
      event: "media.capture.capture-ended",
      owner: "home-a",
      stream: 1,
      reason: "encoder-renderer-crashed",
    });
  });

  it("cancels a released lease mid-acquire and waits for settlement before granting the next frame", async () => {
    const { service, diagnostic } = makeService();
    const first = makeLease(service);
    const second = makeLease(service, "home-b");
    const window = await ready(service);
    const cancelled = capture(first.lease);
    const rejected = expect(cancelled.result).rejects.toThrow("Tab capture lease is released.");
    const pending = await startMessage(window);
    const next = capture(second.lease);
    first.lease.release();
    await rejected;
    expect(cancelled.releaseRender).toHaveBeenCalledTimes(1);
    expect(commands(window)).toContainEqual({ type: "stop", captureId: pending.payload.captureId });
    expect(second.attach).not.toHaveBeenCalled();
    expect(requestFrame(window.webContents.mainFrame)).toBeNull();

    pending.port.close();
    rendererEvent(window, {
      ...pending.payload,
      type: "start-failed",
      reason: "capture-cancelled-during-acquire",
    });
    await settleStart(window, next, 1);
    expect(cancelled.request.onEnded).not.toHaveBeenCalled();
    expect(diagnostic).not.toHaveBeenCalled();
  });

  it("cancels a queued acquire before it creates a channel", async () => {
    const { service } = makeService();
    const first = makeLease(service);
    const second = makeLease(service, "home-b");
    const window = await ready(service);
    const active = capture(first.lease);
    const pending = await startMessage(window);
    const queued = capture(second.lease);
    const rejected = expect(queued.result).rejects.toThrow("Tab capture lease is released.");
    second.lease.release();
    await rejected;
    await settleStart(window, active);
    expect(queued.releaseRender).toHaveBeenCalledTimes(1);
    expect(second.attach).not.toHaveBeenCalled();
    expect(commands(window)).toEqual([pending.payload]);
  });

  it("recycles a timed-out acquire and refuses to give its frame to the old renderer", async () => {
    vi.useFakeTimers();
    const { service, diagnostic } = makeService({ acquireTimeoutMs: 300 });
    const { lease, diagnostic: leaseDiagnostic } = makeLease(service);
    const other = makeLease(service, "home-b");
    const old = await ready(service);
    const expired = capture(lease);
    const queued = capture(other.lease);
    const expiredResult = expect(expired.result).rejects.toThrow("acquire-timeout");
    const queuedResult = expect(queued.result).rejects.toThrow("acquire-timeout");
    await startMessage(old);
    await vi.advanceTimersByTimeAsync(300);
    await Promise.all([expiredResult, queuedResult]);
    expect(old.isDestroyed()).toBe(true);
    expect(other.attach).not.toHaveBeenCalled();
    expect(diagnostic).toHaveBeenCalledWith({
      event: "media.capture.renderer-lost",
      reason: "acquire-timeout",
      respawns: 0,
    });
    expect(leaseDiagnostic).toHaveBeenCalledWith({
      event: "media.capture.start-failed",
      owner: "home-a",
      stream: 1,
      reason: "acquire-timeout",
    });

    const next = capture(other.lease);
    await vi.advanceTimersByTimeAsync(250);
    const current = await ready(service);
    expect(current).not.toBe(old);
    await startMessage(current);
    expect(requestFrame(old.webContents.mainFrame)).toBeNull();
    await settleStart(current, next);
    expect(queued.releaseRender).toHaveBeenCalledTimes(1);
    expect(expired.releaseRender).toHaveBeenCalledTimes(1);
  });

  it("reports boot timeouts and backs off automatic respawns until a renderer is ready", async () => {
    vi.useFakeTimers();
    const { service, diagnostic } = makeService({ readyTimeoutMs: 80 });
    const { lease } = makeLease(service);
    const firstAttempt = capture(lease);
    const firstRejected = expect(firstAttempt.result).rejects.toThrow("encoder-ready-timeout");
    await vi.advanceTimersByTimeAsync(80);
    await firstRejected;
    expect(diagnostic).toHaveBeenCalledWith({
      event: "media.capture.boot-failed",
      reason: "encoder-ready-timeout",
      respawns: 0,
    });
    await vi.advanceTimersByTimeAsync(249);
    expect(fake.windows).toHaveLength(firstWindow + 1);
    const secondAttempt = capture(lease);
    const secondRejected = expect(secondAttempt.result).rejects.toThrow("encoder-ready-timeout");
    await vi.advanceTimersByTimeAsync(1);
    expect(fake.windows).toHaveLength(firstWindow + 2);
    await vi.advanceTimersByTimeAsync(80);
    await secondRejected;
    expect(diagnostic).toHaveBeenCalledWith({
      event: "media.capture.boot-failed",
      reason: "encoder-ready-timeout",
      respawns: 1,
    });
    await vi.advanceTimersByTimeAsync(499);
    expect(fake.windows).toHaveLength(firstWindow + 2);
    await vi.advanceTimersByTimeAsync(1);
    const third = currentWindow();
    const thirdBoot = service.start();
    rendererEvent(third, { type: "ready" });
    await thirdBoot;
    expect(service.health()).toEqual({
      state: "ready",
      lastLoss: "encoder-ready-timeout",
      respawns: 2,
    });
    await settleStart(third, capture(lease));
    await vi.advanceTimersByTimeAsync(10_000);
    third.webContents.emit("render-process-gone");
    await vi.advanceTimersByTimeAsync(250);
    expect(service.health().respawns).toBe(3);
    currentWindow().webContents.emit("render-process-gone");
    lease.release();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(fake.windows).toHaveLength(firstWindow + 4);
  });

  it("reports a start-failed settlement without recycling or ending another capture", async () => {
    const { service, diagnostic } = makeService();
    const { lease, diagnostic: leaseDiagnostic } = makeLease(service);
    const window = await ready(service);
    const attempt = capture(lease);
    const rejected = expect(attempt.result).rejects.toThrow("worker initialization failed");
    const { payload, port } = await startMessage(window);
    port.close();
    rendererEvent(window, {
      ...payload,
      type: "start-failed",
      reason: "worker initialization failed",
    });
    await rejected;
    const failed = {
      event: "media.capture.start-failed",
      owner: "home-a",
      stream: 1,
      reason: "worker initialization failed",
    };
    expect(diagnostic).toHaveBeenCalledWith(failed);
    expect(leaseDiagnostic).toHaveBeenCalledWith(failed);
    expect(attempt.releaseRender).toHaveBeenCalledTimes(1);
    expect(attempt.request.onEnded).not.toHaveBeenCalled();
    await settleStart(window, capture(lease), 1);
  });

  it("stops a renderer capture if the target closes before the worker acknowledges start", async () => {
    const { service, diagnostic } = makeService();
    const { lease } = makeLease(service);
    const window = await ready(service);
    const attempt = capture(lease);
    const rejected = expect(attempt.result).rejects.toThrow("Target page is closed.");
    const { payload } = await startMessage(window);
    expect(requestFrame(window.webContents.mainFrame)).toEqual({ video: attempt.tab.frame });
    attempt.tab.webContents.isDestroyed.mockReturnValue(true);
    rendererEvent(window, { ...payload, type: "started" });
    await rejected;
    expect(commands(window)).toContainEqual({ type: "stop", captureId: payload.captureId });
    expect(attempt.releaseRender).toHaveBeenCalledOnce();
    expect(diagnostic).toHaveBeenCalledWith({
      event: "media.capture.start-failed",
      owner: "home-a",
      stream: 1,
      reason: "Target page is closed.",
    });
  });

  it.each([false, new Error("sink threw")])(
    "closes an orphan uplink if the sink returns or throws %s",
    async (failure) => {
      const { service, diagnostic } = makeService();
      const { lease, attach } = makeLease(service);
      attach.mockImplementationOnce(() => {
        if (failure instanceof Error) throw failure;
        return failure;
      });
      const window = await ready(service);
      const attempt = capture(lease);
      const reason =
        failure instanceof Error ? failure.message : "Runner media uplink is not available.";
      await expect(attempt.result).rejects.toThrow(reason);
      expect(attempt.releaseRender).toHaveBeenCalledTimes(1);
      expect(fake.openPorts.size).toBe(0);
      expect(commands(window)).toEqual([]);
      expect(diagnostic).toHaveBeenCalledWith({
        event: "media.capture.start-failed",
        owner: "home-a",
        stream: 1,
        reason,
      });
    },
  );

  it("cancels the unresponsive grace timer on recovery and recycles a persistently hung window", async () => {
    vi.useFakeTimers();
    const { service, diagnostic } = makeService({ unresponsiveGraceMs: 40 });
    makeLease(service);
    const window = await ready(service);
    window.emit("unresponsive");
    await vi.advanceTimersByTimeAsync(39);
    window.emit("responsive");
    await vi.advanceTimersByTimeAsync(40);
    expect(service.health().state).toBe("ready");
    expect(diagnostic).not.toHaveBeenCalled();

    window.emit("unresponsive");
    await vi.advanceTimersByTimeAsync(20);
    window.emit("unresponsive");
    await vi.advanceTimersByTimeAsync(20);
    expect(window.isDestroyed()).toBe(true);
    expect(service.health().state).toBe("degraded");
    expect(diagnostic).toHaveBeenCalledWith({
      event: "media.capture.renderer-lost",
      reason: "encoder-unresponsive",
      respawns: 0,
    });
    await vi.advanceTimersByTimeAsync(250);
    expect(await ready(service)).not.toBe(window);
  });

  it("destroys the idle window but keeps the partition registered until close", async () => {
    vi.useFakeTimers();
    const { service } = makeService({ idleDestroyMs: 50 });
    const first = makeLease(service);
    const window = await ready(service);
    const handler = partition().protocolHandlers.get(internalEncoderScheme);
    first.lease.release();
    await vi.advanceTimersByTimeAsync(49);
    expect(window.isDestroyed()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(window.isDestroyed()).toBe(true);
    expect(service.health()).toEqual({ state: "idle", respawns: 0 });
    expect(partition().protocolHandlers.get(internalEncoderScheme)).toBe(handler);
    const second = makeLease(service);
    const replacement = await ready(service);
    expect(replacement).not.toBe(window);
    await settleStart(replacement, capture(second.lease));
  });

  it("denies null display-media frames without consuming the active acquire grant", async () => {
    const { service } = makeService();
    const { lease } = makeLease(service);
    const window = await ready(service);
    const pending = capture(lease);
    const started = await startMessage(window);
    expect(requestFrame(null)).toBeNull();
    expect(requestFrame(undefined)).toBeNull();
    expect(requestFrame(window.webContents.mainFrame)).toEqual({ video: pending.tab.frame });
    expect(requestFrame(window.webContents.mainFrame)).toBeNull();
    rendererEvent(window, { ...started.payload, type: "started" });
    await pending.result;
  });

  it("destroys the idle window after captures end even while a lease remains held, and does not respawn while idle", async () => {
    vi.useFakeTimers();
    const { service } = makeService({ idleDestroyMs: 50 });
    const { lease } = makeLease(service);
    expect(fake.windows).toHaveLength(firstWindow);
    expect(service.health()).toEqual({ state: "idle", respawns: 0 });

    const attempt = capture(lease);
    await vi.waitFor(() => expect(currentWindow().navigations).toHaveLength(1));
    const window = currentWindow();
    rendererEvent(window, { type: "ready" });
    const live = await settleStart(window, attempt);

    // Active capture keeps the renderer alive past idleDestroyMs.
    await vi.advanceTimersByTimeAsync(100);
    expect(window.isDestroyed()).toBe(false);

    // Stopping the capture schedules idle destruction even though the lease is still held.
    await live.session.close();
    await vi.advanceTimersByTimeAsync(49);
    expect(window.isDestroyed()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(window.isDestroyed()).toBe(true);
    expect(service.health()).toEqual({ state: "idle", respawns: 0 });

    // A later capture on the same lease lazily boots a fresh renderer.
    const secondAttempt = capture(lease);
    await vi.waitFor(() => expect(fake.windows).toHaveLength(firstWindow + 2));
    const replacement = currentWindow();
    await vi.waitFor(() => expect(replacement.navigations).toHaveLength(1));
    rendererEvent(replacement, { type: "ready" });
    const secondLive = await settleStart(replacement, secondAttempt);
    await secondLive.session.close();

    // A crash while idle (no active captures) does not respawn in the background.
    replacement.webContents.emit("render-process-gone");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(fake.windows).toHaveLength(firstWindow + 2);
    expect(service.health().respawns).toBe(0);
  });

  it("backs off across consecutive ready-then-crash cycles and resets after stability or picture delivery", async () => {
    vi.useFakeTimers();
    const { service } = makeService({ respawnStableMs: 1_000 });
    const { lease } = makeLease(service);

    const w1 = await ready(service);
    await settleStart(w1, capture(lease));
    w1.webContents.emit("render-process-gone");
    await vi.advanceTimersByTimeAsync(249);
    expect(currentWindow()).toBe(w1);
    await vi.advanceTimersByTimeAsync(1);
    const w2 = await ready(service);
    expect(w2).not.toBe(w1);

    // Crash immediately after ready (before respawnStableMs) -> backoff must double to 500 ms.
    await settleStart(w2, capture(lease));
    w2.webContents.emit("render-process-gone");
    await vi.advanceTimersByTimeAsync(499);
    expect(currentWindow()).toBe(w2);
    await vi.advanceTimersByTimeAsync(1);
    const w3 = await ready(service);
    expect(w3).not.toBe(w2);

    // Crash immediately again -> backoff doubles to 1000 ms.
    await settleStart(w3, capture(lease));
    w3.webContents.emit("render-process-gone");
    await vi.advanceTimersByTimeAsync(999);
    expect(currentWindow()).toBe(w3);
    await vi.advanceTimersByTimeAsync(1);
    const w4 = await ready(service);
    expect(w4).not.toBe(w3);

    // Delivering a real picture resets backoff back to 250 ms.
    const live = await settleStart(w4, capture(lease));
    rendererEvent(w4, { type: "picture", captureId: live.captureId, stream: 1, owed: false });
    w4.webContents.emit("render-process-gone");
    await vi.advanceTimersByTimeAsync(249);
    expect(currentWindow()).toBe(w4);
    await vi.advanceTimersByTimeAsync(1);
    const w5 = await ready(service);
    expect(w5).not.toBe(w4);

    // Staying ready past respawnStableMs also resets backoff back to 250 ms.
    await settleStart(w5, capture(lease));
    w5.webContents.emit("render-process-gone");
    await vi.advanceTimersByTimeAsync(500);
    const w6 = await ready(service);
    expect(w6).not.toBe(w5);
    await settleStart(w6, capture(lease));
    await vi.advanceTimersByTimeAsync(1_000);
    w6.webContents.emit("render-process-gone");
    await vi.advanceTimersByTimeAsync(249);
    expect(currentWindow()).toBe(w6);
    await vi.advanceTimersByTimeAsync(1);
    expect(await ready(service)).not.toBe(w6);
  });

  it("uses chromeMediaSource:'tab' via getMediaSourceId, pumps debugger-free stills while locked, and promotes seamlessly on unlock", async () => {
    vi.useFakeTimers();
    let locked = true;
    const lockListeners = new Set<(next: boolean) => void>();
    const lockState = {
      isLocked: () => locked,
      subscribe: (listener: (next: boolean) => void) => {
        lockListeners.add(listener);
        return () => lockListeners.delete(listener);
      },
    };
    const setLocked = (next: boolean) => {
      locked = next;
      for (const listener of lockListeners) listener(next);
    };

    const { service, diagnostic } = makeService({ lockState, stillPumpIntervalMs: 250 });
    const { lease, diagnostic: leaseDiagnostic } = makeLease(service);
    const window = await ready(service);

    const jpegBytes = Buffer.from([0xff, 0xd8, 0x01, 0xff, 0xd9]);
    const frame = { isDestroyed: vi.fn(() => false) };
    const capturePage = vi.fn(async () => ({
      isEmpty: () => false,
      toJPEG: vi.fn(() => jpegBytes),
    }));
    const getMediaSourceId = vi.fn(() => "web-contents-media-stream://tab-42");
    const tab = {
      frame,
      webContents: {
        mainFrame: frame,
        isDestroyed: vi.fn(() => false),
        invalidate: vi.fn(),
        capturePage,
        getMediaSourceId,
      },
    };

    // Start while OS screen is locked -> sends trackless: true, skips getMediaSourceId.
    const attempt = capture(lease, tab);
    const started = await startMessage(window);
    expect(started.payload).toMatchObject({ type: "start", trackless: true });
    expect(started.payload).not.toHaveProperty("mediaSourceId");
    expect(getMediaSourceId).not.toHaveBeenCalled();

    // Renderer reports started in still mode -> resolves session and starts debugger-free capturePage pump!
    rendererEvent(window, {
      ...started.payload,
      type: "started",
      sourceMode: "still",
      reason: "screen-locked",
    });
    const session = await attempt.result;
    await Promise.resolve();
    await Promise.resolve();

    expect(capturePage).toHaveBeenCalledWith(undefined, { stayHidden: true });
    expect(commands(window)).toContainEqual({
      type: "still",
      captureId: started.payload.captureId,
      jpeg: new Uint8Array(jpegBytes),
      forceKey: true,
    });
    expect(leaseDiagnostic).toHaveBeenCalledWith({
      event: "media.capture.still-mode-entered",
      owner: "home-a",
      stream: 1,
      reason: "screen-locked",
    });
    expect(attempt.request.onEnded).not.toHaveBeenCalled();

    // Unchanged 2nd tick at 250ms skips sending a duplicate still and backs off to 500ms!
    await vi.advanceTimersByTimeAsync(250);
    expect(capturePage).toHaveBeenCalledTimes(2);
    expect(commands(window).filter((c) => (c as EncoderMessage).type === "still")).toHaveLength(1);

    // Changing pixels at +500ms emits a delta still (forceKey: false) and resets backoff to 250ms.
    const changedBytes = Buffer.from([0xff, 0xd8, 0x02, 0xff, 0xd9]);
    capturePage.mockResolvedValueOnce({
      isEmpty: () => false,
      toJPEG: vi.fn(() => changedBytes),
    });
    await vi.advanceTimersByTimeAsync(500);
    expect(capturePage).toHaveBeenCalledTimes(3);
    expect(commands(window)).toContainEqual({
      type: "still",
      captureId: started.payload.captureId,
      jpeg: new Uint8Array(changedBytes),
      forceKey: false,
    });

    // Unlock OS -> immediately enqueues swap-source with mediaSourceId and grants video-only media permission.
    setLocked(false);
    await vi.waitFor(() =>
      expect(commands(window)).toContainEqual({
        type: "swap-source",
        captureId: started.payload.captureId,
        mediaSourceId: "web-contents-media-stream://tab-42",
        maxFps: 30,
        maxLongSide: 1920,
      }),
    );
    expect(getMediaSourceId).toHaveBeenCalledWith(window.webContents);

    // Permission check handler grants video or unspecified mediaType (Electron tab capture) and denies audio.
    expect(
      partition().handlers.permissionCheck!(
        window.webContents as unknown as WebContents,
        "media",
        "",
        { isMainFrame: true } as Electron.PermissionCheckHandlerHandlerDetails,
      ),
    ).toBe(true);
    expect(
      partition().handlers.permissionCheck!(
        window.webContents as unknown as WebContents,
        "media",
        "",
        { isMainFrame: true, mediaType: "audio" } as Electron.PermissionCheckHandlerHandlerDetails,
      ),
    ).toBe(false);

    // Permission handler grants video-only media while activeAcquire is live, denies audio.
    const mediaCb = vi.fn();
    partition().handlers.permissionRequest!(
      window.webContents as unknown as WebContents,
      "media",
      mediaCb,
      { isMainFrame: true, mediaTypes: ["video"] } as Electron.MediaAccessPermissionRequest,
    );
    expect(mediaCb).toHaveBeenCalledWith(true);
    const audioCb = vi.fn();
    partition().handlers.permissionRequest!(
      window.webContents as unknown as WebContents,
      "media",
      audioCb,
      { isMainFrame: true, mediaTypes: ["audio"] } as Electron.MediaAccessPermissionRequest,
    );
    expect(audioCb).toHaveBeenCalledWith(false);

    // First swap fails transiently (e.g. Chromium IO thread hasn't processed unlock yet) -> retries in 150ms!
    rendererEvent(window, {
      type: "source-swap-failed",
      captureId: started.payload.captureId,
      stream: 1,
      reason: "Could not start video source",
    });
    await vi.advanceTimersByTimeAsync(150);
    const swaps = commands(window).filter((cmd) => (cmd as EncoderMessage).type === "swap-source");
    expect(swaps).toHaveLength(2);

    // Second swap succeeds -> stops still pump and emits track-restored!
    rendererEvent(window, {
      type: "source-ready",
      captureId: started.payload.captureId,
      stream: 1,
    });
    expect(diagnostic).toHaveBeenCalledWith({
      event: "media.capture.track-restored",
      owner: "home-a",
      stream: 1,
    });
    const countAfterRestore = capturePage.mock.calls.length;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(capturePage).toHaveBeenCalledTimes(countAfterRestore);

    // Relays encoder-recovered diagnostic without ending the capture.
    rendererEvent(window, {
      type: "diagnostic",
      kind: "encoder-recovered",
      captureId: started.payload.captureId,
      stream: 1,
      reason: "encoder-queue-stalled",
      stalledMs: 1300,
      softwarePinned: false,
      recoveriesInWindow: 1,
      width: 1920,
      height: 1200,
    });
    expect(leaseDiagnostic).toHaveBeenCalledWith({
      event: "media.capture.encoder-recovered",
      owner: "home-a",
      stream: 1,
      reason: "encoder-queue-stalled",
      stalledMs: 1300,
      softwarePinned: false,
      recoveriesInWindow: 1,
      width: 1920,
      height: 1200,
    });

    const churn = {
      recreationsInWindow: 3,
      keyRequestsInWindow: 1,
      initialEncoders: 1,
      dimensionChanges: 3,
      recoveries: 0,
      keyRequests: 1,
      idrs: 5,
      blankIdrs: 2,
      width: 1920,
      height: 1200,
    };
    rendererEvent(window, {
      type: "diagnostic",
      kind: "stream-churn",
      captureId: started.payload.captureId,
      stream: 1,
      ...churn,
    });
    expect(leaseDiagnostic).toHaveBeenCalledWith({
      event: "media.capture.stream-churn",
      owner: "home-a",
      stream: 1,
      ...churn,
    });

    // If a live track ends unexpectedly (source-lost), enter still mode without tearing down or recycling renderer!
    rendererEvent(window, {
      type: "source-lost",
      captureId: started.payload.captureId,
      stream: 1,
      reason: "track-ended",
    });
    await Promise.resolve();
    expect(capturePage.mock.calls.length).toBeGreaterThan(countAfterRestore);
    expect(attempt.request.onEnded).not.toHaveBeenCalled();
    expect(window.isDestroyed()).toBe(false);

    await session.close();
  });

  it("keeps a pre-warmed idle encoder window alive for the 300s default lifecycle and destroys it cleanly on shutdown", async () => {
    vi.useFakeTimers();
    const { service } = makeService();
    const window = await ready(service);
    expect(window.isDestroyed()).toBe(false);

    await vi.advanceTimersByTimeAsync(299_999);
    expect(window.isDestroyed()).toBe(false);
    expect(service.health().state).toBe("ready");

    await vi.advanceTimersByTimeAsync(1);
    expect(window.isDestroyed()).toBe(true);
    expect(service.health()).toEqual({ state: "idle", respawns: 0 });

    const reopened = await ready(service);
    expect(reopened.isDestroyed()).toBe(false);
    await service.close();
    expect(reopened.isDestroyed()).toBe(true);
  });
});

it("models duplicate Electron handlers and their removal", () => {
  const session = fake.electron.session.fromPartition(encoderPartition);
  expect(fake.electron.session.fromPartition(encoderPartition)).toBe(session);
  const handler = () => new Response("Hi");
  session.protocol.handle(internalEncoderScheme, handler);
  expect(() => session.protocol.handle(internalEncoderScheme, handler)).toThrow(
    `Attempted to register a second handler for '${internalEncoderScheme}'`,
  );
  session.protocol.unhandle(internalEncoderScheme);
  expect(session.protocol.isProtocolHandled(internalEncoderScheme)).toBe(false);

  fake.electron.ipcMain.handle("contract-test", () => undefined);
  expect(() => fake.electron.ipcMain.handle("contract-test", () => undefined)).toThrow(
    "Attempted to register a second handler for 'contract-test'",
  );
  fake.electron.ipcMain.removeHandler("contract-test");
  fake.electron.ipcMain.handle("contract-test", () => undefined);
  fake.electron.ipcMain.removeHandler("contract-test");

  const { port1, port2 } = new fake.electron.MessageChannelMain();
  const onClose = vi.fn();
  port1.on("close", onClose);
  port2.close();
  expect(onClose).toHaveBeenCalledOnce();
  fake.assertNoLeaks();
});
