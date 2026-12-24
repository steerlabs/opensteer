import { DeviceIdSchema } from "@opensteer/core";
import { DisplayEditingSession, DisplayStreams } from "@opensteer/client/integrations";
import { OrderedInputLane, inputBytes, releaseOnly } from "@opensteer/runner";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { on, once } from "node:events";
import { createConnection } from "node:net";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import websocket from "@fastify/websocket";
import Fastify from "fastify";
import { createId, OpensteerError } from "@opensteer/core";
import type { RunnerAuxiliaryStream } from "@opensteer/orchestration";
import {
  decodeDisplayViewerFrame,
  encodeDisplayMediaFrame,
  mintComputerUseSessionId,
  DisplayStreamIdSchema,
  type DisplayInputResult,
  type DisplayProducerSource,
  type DisplayStreamReason,
  RunnerAuxiliaryFrameFenceSchema,
  type HostIntegrationsOperation,
  type HostIntegrationsDisplayStart,
  macWindowVideoParams,
} from "@opensteer/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import WebSocket from "ws";
import { normalizeHostError } from "../server/http-errors.js";
import { RunnerAuthenticator } from "../agents/runner-authenticator.js";
import { ComputerAppHub } from "../computer-apps/computer-app-hub.js";
import type { NativeCapture, NativeCaptures } from "../media/native-captures.js";
import { DisplayViewerBitrate } from "./display-viewer-bitrate.js";
import { DisplayStreamHub } from "./display-stream-hub.js";
import { ComputerUseError } from "./computer-use-service.js";
import { registerComputerUseDisplayRoutes } from "./computer-use-display-routes.js";

// Failure cases: replay/expiry/fence loss, owner/login revocation, malformed media,
// demand races, missing keys, independent credits, stale control/input and teardown.
// Cache failures: missing initial key, stale generation/protected replay, partial GOP
// after overflow, changed bytes, credit overrun/replay loops, rollover during replay,
// and slow-viewer recovery replaying old frames instead of requesting a live key.
// Review failures: unordered control/media generations; drained static viewers;
// oversize keys; unbounded cache scans/frame counts/viewers; stuck control transitions;
// premature refresh; same-nonce fence mismatch and stale stream incarnations.
// Round 5 failures: decoder loss replays without state/tail metadata, stale queued
// deltas survive a reset, old acks credit a repeated sequence, request floods reset
// the encoder or replay repeatedly, replay pays live frame credit or stalls despite
// progress, and transient fence/transport loss is mistaken for terminal access loss.
// Live-display failures: late starting erases media/cache, data loss becomes terminal or
// flashes failed, outstanding motion suppresses later decoder resets, and timeout lies
// about connection loss. Early starting must still fence old media and clear replay.
// Real sockets exercise admission, framing and independent decoder credit; the
// integrations peer records the exact fenced commands a phone would receive.
// Socket synchronization failures: phone acks precede viewer delivery, and advancing
// the test clock before Host ack handling manufactures a stalled decoder.
const serverDataSockets = new Map<string, WebSocket>();
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  try {
    for (const close of cleanups.splice(0).reverse()) await close();
  } finally {
    serverDataSockets.clear();
    vi.useRealTimers();
  }
});

function collect(socket: WebSocket) {
  const frames: { bytes: Buffer; binary: boolean }[] = [];
  const closed = new Promise<number>((resolve) => socket.once("close", resolve));
  socket.on("message", (data, binary) =>
    frames.push({ bytes: Buffer.from(data as Buffer), binary }),
  );
  socket.on("error", () => undefined);
  return {
    socket,
    frames,
    closed,
    json: () => frames.filter((f) => !f.binary).map((f) => JSON.parse(f.bytes.toString())),
    media: () => frames.filter((f) => f.binary).map((f) => decodeDisplayViewerFrame(f.bytes)),
    send: (value: unknown) => socket.send(JSON.stringify(value)),
    received: async (check: () => boolean) => {
      const messages = on(socket, "message", {
        close: ["close"],
        signal: AbortSignal.timeout(3_000),
      });
      try {
        while (!check()) {
          if ((await messages.next()).done)
            throw new Error("Display socket closed before expected frames arrived");
        }
      } catch (cause) {
        throw new Error("Display socket did not deliver the expected frames", { cause });
      } finally {
        await messages.return?.();
      }
    },
    roundTrip: async () => {
      const pongs = on(socket, "pong", {
        close: ["close"],
        signal: AbortSignal.timeout(3_000),
      });
      try {
        // Host message handlers are synchronous after admission. A pong follows
        // their processing and all preceding Host writes on this same socket.
        socket.ping();
        if ((await pongs.next()).done)
          throw new Error("Display socket closed before the Host round trip completed");
      } catch (cause) {
        throw new Error("Display socket did not complete the Host round trip", { cause });
      } finally {
        await pongs.return?.();
      }
    },
  };
}
async function until(check: () => boolean) {
  const end = performance.now() + 3_000;
  while (!check()) {
    if (performance.now() > end) throw new Error("Display socket condition did not become true");
    await delay(5);
  }
}
async function fixture(
  supported = true,
  kind: {
    clock?: () => number;
    sharedInput?: boolean;
    phoneOwnerControl?: boolean;
    displayProfile?: boolean;
    ownerViews?: boolean;
    editing?: boolean;
    displayCut?: boolean;
    mac?: boolean;
    macOwnerInput?: boolean;
    macHelperInput?: boolean;
    admitInput?: () => (() => void) | undefined;
  } = {},
) {
  const { editing = false, displayCut = false, mac = false, macOwnerInput = true } = kind;
  let macHelperInput = kind.macHelperInput ?? true;
  const app = Fastify();
  app.setErrorHandler((error, _request, reply) => {
    const normalized = normalizeHostError(error);
    return reply.status(normalized.status).send({ error: normalized.error });
  });
  await app.register(websocket);
  const owner = createId("user");
  const runnerId = createId("runner");
  const sessionId = mintComputerUseSessionId();
  const macSource = { kind: "owner-view" as const, viewId: `cvw_${randomUUID()}`, generation: 1 };
  const macTarget = {
    kind: "mac-window" as const,
    bindingId: randomUUID(),
    editingVersion: 1 as const,
  };
  let now = Date.now();
  let live = true;
  let authorized = true;
  let inputAuthorized = true;
  let signedIn = true;
  let loginExpiresAt = now + 60_000;
  let activities = 0;
  let authorizationGate: Promise<void> | undefined;
  let authorizationChecks = 0;
  let inputAuthorizationChecks = 0;
  let authorizationFailure: Error | undefined;
  const fence = RunnerAuxiliaryFrameFenceSchema.extend({ module: z.literal("integrations") }).parse(
    {
      auxiliaryStreamId: `rax_${randomUUID()}`,
      bootId: `rbt_${randomUUID()}`,
      connectionGeneration: 1,
      connectionId: `rcn_${randomUUID()}`,
      connectionLeaseId: `rls_${randomUUID()}`,
      module: "integrations",
      runnerId,
    },
  );
  const stream: RunnerAuxiliaryStream = {
    auxiliaryStreamId: fence.auxiliaryStreamId,
    fence,
    identity: {
      runnerId,
      modules: {
        integrations: {
          platform: mac ? "darwin" : "android",
          protocolVersion: mac ? 6 : 4,
          ...(!mac && kind.sharedInput !== false ? { sharedInput: 1 } : {}),
          ...(kind.displayProfile ? { displayProfile: 1 } : {}),
          ...(kind.phoneOwnerControl ? { phoneOwnerControl: 1 } : {}),
          ...(editing ? { editing: 1 } : {}),
          ...(displayCut ? { displayCut: 1 } : {}),
          ...(mac
            ? {
                computerUseVersion: 2,
                ownerViewVersion: 3,
                macWindowVideoVersion: 1,
                ...(macOwnerInput ? { macOwnerInputVersion: 2 } : {}),
              }
            : {}),
        },
      },
    } as unknown as RunnerAuxiliaryStream["identity"],
    streamLeaseExpiresAt: new Date(now + 120_000).toISOString(),
  };
  const sent: HostIntegrationsOperation[] = [];
  const peer = {
    id: "fake-phone",
    close: () => undefined,
    send: async (message: HostIntegrationsOperation) => {
      sent.push(message);
    },
  };
  // The media plane's side of a Mac window: the exact target a source resolves to, and the
  // capture of it that is live. Display control only reads and follows these.
  const captureKey = `${runnerId}:${JSON.stringify(fence)}:${macTarget.bindingId}`;
  const resolves: DisplayProducerSource[] = [];
  const captureListeners = new Set<(targetKey: string) => void>();
  let resolvable = true;
  let liveCapture: NativeCapture | null = null;
  const nativeCaptures: NativeCaptures = {
    resolve: async ({ source }) => {
      resolves.push(source);
      if (!resolvable) return null;
      return {
        targetKey: captureKey,
        runnerId,
        fence,
        target:
          macOwnerInput && macHelperInput
            ? macTarget
            : { kind: "mac-window", bindingId: macTarget.bindingId },
      };
    },
    capture: (targetKey) => (targetKey === captureKey ? liveCapture : null),
    subscribe: (listener) => {
      captureListeners.add(listener);
      return () => captureListeners.delete(listener);
    },
  };
  const setCapture = (next: NativeCapture | null) => {
    liveCapture = next;
    for (const listener of captureListeners) listener(captureKey);
  };
  const keys = generateKeyPairSync("ed25519");
  const authenticator = new RunnerAuthenticator({
    issuancePrivateKey: keys.privateKey,
    now: () => now,
    store: {} as never,
  });
  const apps = new ComputerAppHub({
    knownDefinitionIds: () => new Set(),
    onChanged: (runnerId) => hub.routeChanged(runnerId),
    onRunnerDetached: (id, reason) => hub.forgetRunner(id, reason),
    onDisplayEvent: (id, event) => hub.handlePhoneEvent(id, event),
  });
  const service = {
    authorizeDisplay: async (id: typeof sessionId, actor: typeof owner) => {
      authorizationChecks += 1;
      await authorizationGate;
      if (authorizationFailure) throw authorizationFailure;
      if (id !== sessionId || !live || !authorized || actor !== owner)
        throw new OpensteerError({ code: "forbidden", message: "Display access ended" });
      return runnerId;
    },
    isDisplaySessionLive: (id: typeof sessionId, runner: typeof runnerId) =>
      live && id === sessionId && runner === runnerId,
    noteOwnerActivity: (id: typeof sessionId) => {
      if (!live || id !== sessionId) throw new Error("Session ended");
      activities += 1;
    },
  };
  const logs: { event: string; details: Record<string, unknown> }[] = [];
  const hub = new DisplayStreamHub({
    authenticator,
    computerApps: apps,
    nativeCaptures,
    computerUse: service,
    computerViews: {
      authorizeDisplay: async () => {
        if ((mac || kind.ownerViews || kind.phoneOwnerControl) && authorized) return runnerId;
        throw new Error("No owner lease in this task fixture");
      },
      authorizeInput: async () => {
        inputAuthorizationChecks++;
        const allowed = inputAuthorized;
        await authorizationGate;
        if (!(mac || kind.phoneOwnerControl) || !allowed)
          throw new OpensteerError({ code: "forbidden", message: "Read-write approval required" });
        return runnerId;
      },
      isDisplayLive: () =>
        (mac ? live : Boolean(kind.ownerViews || kind.phoneOwnerControl)) && authorized,
      endDisplaySource: () => undefined,
    },
    log: (event, details) => {
      logs.push({ event, details });
    },
    now: kind.clock ?? (() => now),
    ...(kind.admitInput ? { admitInput: kind.admitInput } : {}),
  });
  const serverViewers: WebSocket[] = [];
  const attachViewer = hub.attachViewer.bind(hub);
  vi.spyOn(hub, "attachViewer").mockImplementation((session, actor, socket, options) => {
    serverViewers.push(socket);
    return attachViewer(session, actor, socket, options);
  });
  const attachData = hub.attachDataSocket.bind(hub);
  vi.spyOn(hub, "attachDataSocket").mockImplementation((claims, socket) => {
    serverDataSockets.set(claims.streamId, socket);
    attachData(claims, socket);
  });
  apps.attach(peer, stream);
  await apps.handleMessage(peer, stream, {
    ...fence,
    type: "runner.integrations.status",
    apps: [],
    displayAvailable: supported,
    ...(mac ? { ownerViewVersion: 3 } : {}),
  });
  registerComputerUseDisplayRoutes(app, {
    hub,
    authenticator: {
      authenticateSession: async (headers: { authorization?: string }) => {
        if (!signedIn || !headers.authorization)
          throw new OpensteerError({ code: "unauthorized", message: "Login ended" });
        return {
          id: "login",
          user: { id: headers.authorization === "Bearer owner" ? owner : createId("user") },
          expiresAt: new Date(loginExpiresAt).toISOString(),
          absoluteExpiresAt: new Date(loginExpiresAt).toISOString(),
        };
      },
    } as never,
  });
  await app.listen({ host: "127.0.0.1", port: 0 });
  const address = app.server.address();
  if (!address || typeof address === "string") throw new Error("No test listener");
  const base = `ws://127.0.0.1:${address.port}`;
  const sockets: WebSocket[] = [];
  async function connect(path: string, token: string) {
    const socket = new WebSocket(base + path, { headers: { Authorization: `Bearer ${token}` } });
    sockets.push(socket);
    const result = collect(socket);
    await once(socket, "open");
    return result;
  }
  const viewer = (editing = false, displayCut = false, displayWindow = false) =>
    connect(
      `/v1/computer-use/sessions/${sessionId}/display?sharedInput=1${editing ? "&editing=1" : ""}${displayCut ? "&displayCut=1" : ""}${displayWindow ? "&displayWindow=1" : ""}`,
      "owner",
    );
  const start = () =>
    sent.findLast(
      (f): f is HostIntegrationsDisplayStart => f.type === "host.integrations.display.start",
    )!;
  const phone = async () => {
    await until(() => Boolean(start()));
    return connect("/internal/v1/computer-use/display", start().dataTicket);
  };
  async function state(
    state: "starting" | "live" | "protected" | "screen-off" | "failed" | "stopped" = "live",
    generation = 1,
    reason?: DisplayStreamReason,
  ) {
    await apps.handleMessage(peer, stream, {
      ...fence,
      type: "runner.integrations.display.state",
      display: "main",
      streamId: start().streamId,
      state,
      generation,
      width: 360,
      height: 640,
      rotation: 0,
      ...(reason === undefined ? {} : { reason }),
    });
  }
  function frame(
    sequence: number,
    key = false,
    generation = 1,
    payload = new Uint8Array([0, 0, 0, 1, 101, 255]),
  ) {
    return encodeDisplayMediaFrame(
      {
        streamId: start().streamId,
        generation,
        sequence,
        ptsUs: sequence * 33_333,
        key,
        ...(key ? { codec: "avc1.42E01E" } : {}),
        width: 360,
        height: 640,
      },
      payload,
    );
  }
  cleanups.push(async () => {
    hub.close();
    for (const socket of sockets) socket.terminate();
    await app.close();
  });
  return {
    setMacHelperInput: (supported: boolean) => {
      macHelperInput = supported;
    },
    resolves,
    setResolvable: (value: boolean) => {
      resolvable = value;
    },
    /**
     * Makes the window's capture live at a picture generation (null: no picture yet). The same
     * capture keeps its stream unless `restart` begins a new incarnation.
     */
    capture: (
      generation: number | null = 1,
      {
        restart = false,
        sources = [macSource],
      }: { restart?: boolean; sources?: DisplayProducerSource[] } = {},
    ) => {
      setCapture({
        targetKey: captureKey,
        runnerId,
        fence,
        target: macTarget,
        streamId:
          liveCapture && !restart
            ? liveCapture.streamId
            : DisplayStreamIdSchema.parse(`dsp_${randomUUID()}`),
        sources,
        generation,
      });
      return liveCapture!.streamId;
    },
    endCapture: () => setCapture(null),
    captureStreamId: () => liveCapture!.streamId,
    macEvent: (message: DisplayInputResult) =>
      apps.handleMessage(peer, stream, {
        ...fence,
        type: "runner.integrations.mac-owner.event",
        streamId: liveCapture!.streamId,
        source: macSource,
        message,
      }),
    app,
    base,
    macSource,
    macViewer: (editing = false, phoneOwnerControl = false, displayWindow = false) =>
      connect(
        `/v1/computer-use/views/${macSource.viewId}/1/display?sharedInput=1${editing ? "&editing=1" : ""}${phoneOwnerControl ? "&phoneOwnerControl=1&displayCut=1" : ""}${displayWindow ? "&displayWindow=1" : ""}`,
        "owner",
      ),
    serverViewers,
    logs,
    hub,
    inputAuthorization: (value: boolean) => {
      inputAuthorized = value;
    },
    apps,
    peer,
    stream,
    fence,
    sessionId,
    owner,
    runnerId,
    sent,
    authenticator,
    viewer,
    phone,
    start,
    state,
    frame,
    connect,
    advance: (ms: number) => {
      now += ms;
    },
    expireSession: () => {
      live = false;
    },
    end: () => {
      live = false;
      hub.endSession(sessionId);
    },
    failAuthorization: (error: Error) => {
      authorizationFailure = error;
    },
    revoke: () => {
      authorized = false;
    },
    logout: () => {
      signedIn = false;
    },
    expireSoon: () => {
      loginExpiresAt = Date.now() + 100;
    },
    activity: () => activities,
    authorizationChecks: () => authorizationChecks,
    inputAuthorizationChecks: () => inputAuthorizationChecks,
    pauseAuthorization: () => {
      let resume: () => void = () => undefined;
      authorizationGate = new Promise<void>((resolve) => {
        resume = resolve;
      });
      return () => {
        authorizationGate = undefined;
        resume();
      };
    },
  };
}

describe("phone display Host sockets", () => {
  it("frees the lane when the phone refuses a press from a viewer without editing", async () => {
    const f = await fixture(true, { editing: true });
    const a = await f.viewer(false);
    const b = await f.viewer(false);
    await f.state();
    const down = (viewer: typeof a, sequence: number) =>
      viewer.send({
        type: "display.input",
        geometry: 1,
        sequence,
        events: [{ kind: "pointer", phase: "down", x: 0.5, y: 0.5, t: sequence }],
      });
    down(a, 1);
    await a.roundTrip();
    await f.apps.handleMessage(f.peer, f.stream, {
      ...f.fence,
      type: "runner.integrations.display.input-result",
      streamId: f.start().streamId,
      sessionId: f.sessionId,
      geometry: 1,
      sequence: 0,
      outcome: "refused",
      reason: "unavailable",
    });
    await a.roundTrip();
    expect(f.sent.filter((m) => m.type === "host.integrations.display.input-reset")).toHaveLength(
      1,
    );
    down(b, 1);
    await b.roundTrip();
    expect(b.json().some((m) => m.reason === "contended")).toBe(false);
  });

  it("spends replies owed while a Mac viewer had no approval, so they never use up its room", async () => {
    const f = await fixture(true, { mac: true });
    const viewer = await f.macViewer(true);
    f.capture();
    await viewer.roundTrip();
    const projected = () =>
      viewer
        .json()
        .filter((m) => m.type === "display.state")
        .at(-1)?.sharedInput;
    expect(projected()).toBe(1);
    for (let sequence = 1; sequence <= 128; sequence++)
      viewer.send({
        type: "display.input",
        geometry: 1,
        sequence,
        events: [{ kind: "text", insert: "x" }],
      });
    await viewer.roundTrip();
    f.inputAuthorization(false);
    f.advance(5001);
    f.hub.sweep();
    await until(() => projected() === undefined);
    for (let sequence = 0; sequence < 128; sequence++)
      await f.macEvent({ type: "display.input.result", sequence, outcome: "dispatched" });
    f.inputAuthorization(true);
    f.advance(5001);
    f.hub.sweep();
    await until(() => projected() === 1);
    viewer.send({
      type: "display.input",
      geometry: 1,
      sequence: 129,
      events: [{ kind: "text", insert: "y" }],
    });
    await viewer.roundTrip();
    expect(viewer.json().some((m) => m.reason === "too-large")).toBe(false);
    expect(f.sent.filter((m) => m.type === "host.integrations.mac-owner.input")).toHaveLength(129);
  });

  it("keeps room for a release when the lane's queue is full", async () => {
    const f = await fixture(true, { editing: true });
    const a = await f.viewer(true);
    await f.state();
    const send = (sequence: number, phase: string) =>
      a.send({
        type: "display.input",
        geometry: 1,
        sequence,
        events: [{ kind: "pointer", phase, x: 0.5, y: 0.5, t: sequence }],
      });
    send(1, "down");
    for (let sequence = 2; sequence <= 128; sequence++) send(sequence, "move");
    await a.roundTrip();
    send(129, "move");
    send(130, "up");
    await a.roundTrip();
    // A full lane never sent it: the viewer says so ("unavailable"), never that it was too large.
    expect(a.json()).toContainEqual({
      type: "display.input.result",
      sequence: 129,
      outcome: "refused",
      reason: "unavailable",
    });
    expect(a.json().some((m) => m.sequence === 130 && m.outcome === "refused")).toBe(false);
    const relayed = f.sent.filter((m) => m.type === "host.integrations.display.input");
    expect(relayed.at(-1)?.events).toEqual([
      { kind: "pointer", phase: "up", x: 0.5, y: 0.5, t: 130 },
    ]);
  });

  it("sends no input while this Home is sealed for a move, but still lets go of what is held", async () => {
    let sealed = false;
    let running = 0;
    const f = await fixture(true, {
      editing: true,
      admitInput: () => {
        if (sealed) return undefined;
        running += 1;
        return () => {
          running -= 1;
        };
      },
    });
    const a = await f.viewer(true);
    await f.state();
    const send = (sequence: number, phase: string) =>
      a.send({
        type: "display.input",
        geometry: 1,
        sequence,
        events: [{ kind: "pointer", phase, x: 0.5, y: 0.5, t: sequence }],
      });
    send(1, "down");
    await a.roundTrip();
    await until(() => running === 0);
    sealed = true;
    send(2, "move");
    send(3, "up");
    await a.roundTrip();
    expect(a.json()).toContainEqual({
      type: "display.input.result",
      sequence: 2,
      outcome: "refused",
      reason: "unavailable",
    });
    const relayed = f.sent
      .filter((m) => m.type === "host.integrations.display.input")
      .map((m) => (m.events as { phase: string }[])[0]?.phase);
    // The press before the seal went (counted until handed off); the move after it did not; the
    // release still goes, so nothing stays held on the computer.
    expect(relayed).toEqual(["down", "up"]);
    expect(running).toBe(0);
  });

  it("gives the release room only to releases, bounded; past it the stream takes no input and lets go once", async () => {
    // Review probe: a release bundled with anything took the release's room, without limit.
    const f = await fixture(true, { editing: true });
    const a = await f.viewer(true);
    await f.state();
    const pointer = (sequence: number, phase: string) => ({
      kind: "pointer",
      phase,
      x: 0.5,
      y: 0.5,
      t: sequence,
    });
    const send = (sequence: number, events: unknown[]) =>
      a.send({ type: "display.input", geometry: 1, sequence, events });
    // Shift stays held throughout: the overflow's reset is what lets go of it.
    send(1, [
      {
        kind: "key",
        action: "down",
        key: "Shift",
        code: "ShiftLeft",
        modifiers: [],
        location: 1,
        repeat: false,
      },
    ]);
    for (let sequence = 2; sequence <= 128; sequence++) send(sequence, [pointer(sequence, "move")]);
    send(129, [pointer(129, "move"), pointer(129, "up")]);
    for (let sequence = 130; sequence <= 161; sequence++) send(sequence, [pointer(sequence, "up")]);
    await a.roundTrip();
    const refused = (sequence: number) =>
      a.json().some((m) => m.sequence === sequence && m.outcome === "refused");
    expect(refused(129), "a release bundled with a move is an ordinary batch").toBe(true);
    expect([130, 161].map(refused)).toEqual([false, false]);
    const resets = () =>
      f.sent.filter((m) => m.type === "host.integrations.display.input-reset").length;
    expect(resets()).toBe(0);
    send(162, [pointer(162, "up")]);
    await a.roundTrip();
    expect(refused(162)).toBe(true);
    expect(resets(), "one reset lets go of everything held").toBe(1);
    send(163, [pointer(163, "down")]);
    await a.roundTrip();
    expect(a.json()).toContainEqual({
      type: "display.input.result",
      sequence: 163,
      outcome: "refused",
      reason: "unavailable",
    });
    expect(resets()).toBe(1);
  });

  it("frees the lane when the phone refuses the press holding it, never a later one", async () => {
    const f = await fixture(true, { editing: true });
    const a = await f.viewer(true);
    const b = await f.viewer(true);
    await f.state();
    const send = (viewer: typeof a, sequence: number, phase: string) =>
      viewer.send({
        type: "display.input",
        geometry: 1,
        sequence,
        events: [{ kind: "pointer", phase, x: 0.5, y: 0.5, t: sequence }],
      });
    const refuse = (sequence: number) =>
      f.apps.handleMessage(f.peer, f.stream, {
        ...f.fence,
        type: "runner.integrations.display.input-result",
        streamId: f.start().streamId,
        sessionId: f.sessionId,
        geometry: 1,
        sequence,
        outcome: "refused",
        reason: "unavailable",
      });
    const resets = () =>
      f.sent.filter((m) => m.type === "host.integrations.display.input-reset").length;
    send(a, 1, "down");
    await a.roundTrip();
    send(a, 2, "move");
    await a.roundTrip();
    // A refusal of an earlier batch must not end the press a later batch continues.
    await refuse(0);
    await a.roundTrip();
    expect(resets()).toBe(0);
    await refuse(1);
    await a.roundTrip();
    expect(resets()).toBe(1);
    // The phone has no finger down, so another viewer is not told the lane is taken.
    send(b, 1, "down");
    await b.roundTrip();
    expect(b.json().some((m) => m.reason === "contended")).toBe(false);
    expect(
      f.sent.filter((m) => m.type === "host.integrations.display.input").map((m) => m.sequence),
    ).toEqual([0, 1, 2]);
  });

  it("arbitrates held gestures, honors only holder resets and cleans up departed holders", async () => {
    const f = await fixture(true, { editing: true });
    const a = await f.viewer(true);
    const b = await f.viewer(true);
    await f.state();
    const send = (viewer: typeof a, sequence: number, phase: string) =>
      viewer.send({
        type: "display.input",
        geometry: 1,
        sequence,
        events: [{ kind: "pointer", phase, x: 0.5, y: 0.5, t: sequence }],
      });
    send(a, 10, "down");
    await a.roundTrip();
    send(b, 20, "down");
    await b.roundTrip();
    expect(b.json()).toContainEqual({
      type: "display.input.result",
      sequence: 20,
      outcome: "refused",
      reason: "contended",
    });
    b.send({ type: "display.input-reset" });
    await b.roundTrip();
    expect(f.sent.filter((m) => m.type === "host.integrations.display.input-reset")).toHaveLength(
      0,
    );
    a.send({ type: "display.input-reset" });
    await a.roundTrip();
    send(b, 21, "down");
    await b.roundTrip();
    b.socket.close();
    await b.closed;
    await until(
      () => f.sent.filter((m) => m.type === "host.integrations.display.input-reset").length === 2,
    );
    send(a, 11, "down");
    await a.roundTrip();
    await f.state("live", 2);
    await a.roundTrip();
    expect(f.sent.filter((m) => m.type === "host.integrations.display.input-reset")).toHaveLength(
      3,
    );
    expect(
      f.sent.filter((m) => m.type === "host.integrations.display.input").map((m) => m.sequence),
    ).toEqual([0, 1, 2]);
  });

  it("ends a gesture on its own releases without a reset and drops replies for departed viewers", async () => {
    const f = await fixture(true, { editing: true });
    const a = await f.viewer(true);
    const b = await f.viewer(true);
    await f.state();
    for (const [sequence, phase] of [
      [0, "down"],
      [1, "up"],
    ] as const) {
      a.send({
        type: "display.input",
        geometry: 1,
        sequence,
        events: [{ kind: "pointer", phase, x: 0.5, y: 0.5, t: sequence }],
      });
      await a.roundTrip();
    }
    b.send({
      type: "display.input",
      geometry: 1,
      sequence: 0,
      events: [{ kind: "copy", contextId: "00000000-0000-4000-8000-000000000001" }],
    });
    await b.roundTrip();
    a.socket.close();
    await a.closed;
    await f.apps.handleMessage(f.peer, f.stream, {
      ...f.fence,
      type: "runner.integrations.display.input-result",
      streamId: f.start().streamId,
      sessionId: f.sessionId,
      geometry: 1,
      sequence: 0,
      outcome: "dispatched",
    });
    await b.roundTrip();
    expect(f.sent.filter((m) => m.type === "host.integrations.display.input-reset")).toEqual([]);
    expect(b.json().filter((m) => m.type === "display.input.result")).toEqual([]);
    expect(f.sent.filter((m) => m.type === "host.integrations.display.input")).toHaveLength(3);
  });

  it("bounds outstanding receipts and keeps keys held after a pointer cancels", async () => {
    const f = await fixture(true, { editing: true });
    const a = await f.viewer(true);
    const b = await f.viewer(true);
    await f.state();
    a.send({
      type: "display.input",
      geometry: 1,
      sequence: 0,
      events: [
        {
          kind: "key",
          action: "down",
          key: "Shift",
          code: "ShiftLeft",
          modifiers: [],
          location: 1,
          repeat: false,
        },
        { kind: "pointer", phase: "down", x: 0.5, y: 0.5, t: 0 },
        { kind: "pointer", phase: "cancel", x: 0.5, y: 0.5, t: 1 },
      ],
    });
    await a.roundTrip();
    b.send({
      type: "display.input",
      geometry: 1,
      sequence: 0,
      events: [{ kind: "copy", contextId: "00000000-0000-4000-8000-000000000001" }],
    });
    await b.roundTrip();
    expect(b.json()).toContainEqual({
      type: "display.input.result",
      sequence: 0,
      outcome: "refused",
      reason: "contended",
    });
    a.send({
      type: "display.input",
      geometry: 1,
      sequence: 1,
      events: [
        {
          kind: "key",
          action: "up",
          key: "Shift",
          code: "ShiftLeft",
          modifiers: [],
          location: 1,
          repeat: false,
        },
      ],
    });
    await a.roundTrip();
    for (let sequence = 2; sequence <= 128; sequence++)
      a.send({
        type: "display.input",
        geometry: 1,
        sequence,
        events: [{ kind: "copy", contextId: "00000000-0000-4000-8000-000000000001" }],
      });
    await a.roundTrip();
    expect(f.sent.filter((m) => m.type === "host.integrations.display.input")).toHaveLength(128);
    expect(a.json()).toContainEqual({
      type: "display.input.result",
      sequence: 128,
      outcome: "refused",
      reason: "unavailable",
    });
  });

  it("routes receipts and clipboard privately while broadcasting editing, and refuses legacy acquire", async () => {
    const f = await fixture(true, { editing: true });
    const a = await f.viewer(true);
    const b = await f.viewer(true);
    const baseline = await f.connect(`/v1/computer-use/sessions/${f.sessionId}/display`, "owner");
    await f.state();
    a.send({
      type: "display.input",
      geometry: 1,
      sequence: 40,
      events: [{ kind: "copy", contextId: "00000000-0000-4000-8000-000000000001" }],
    });
    await a.roundTrip();
    const base = { ...f.fence, streamId: f.start().streamId, sessionId: f.sessionId, geometry: 1 };
    for (const event of [
      {
        ...base,
        type: "runner.integrations.display.input-result",
        sequence: 0,
        outcome: "dispatched",
      },
      {
        ...base,
        type: "runner.integrations.display.clipboard",
        sequence: 0,
        outcome: "copied",
        text: "private",
      },
      {
        ...base,
        type: "runner.integrations.display.editing",
        context: { contextId: randomUUID(), field: null, caret: null },
      },
    ])
      await f.apps.handleMessage(f.peer, f.stream, event as never);
    await Promise.all([a.roundTrip(), b.roundTrip(), baseline.roundTrip()]);
    expect(a.json()).toContainEqual({
      type: "display.clipboard",
      sequence: 40,
      outcome: "copied",
      text: "private",
    });
    expect(
      b.json().filter((m) => m.type === "display.clipboard" || m.type === "display.input.result"),
    ).toEqual([]);
    expect(
      [a, b].every((v) => v.json().some((m) => m.type === "display.editing" && m.generation === 1)),
    ).toBe(true);
    expect(
      baseline.json().every((m) => m.sharedInput === undefined && m.type !== "display.editing"),
    ).toBe(true);
    baseline.send({ type: "display.control", action: "acquire" });
    baseline.send({ type: "display.control", action: "release" });
    baseline.send({
      type: "display.input",
      controlId: `dcl_${randomUUID()}`,
      geometry: 1,
      sequence: 50,
      events: [{ kind: "copy", contextId: "00000000-0000-4000-8000-000000000001" }],
    });
    await baseline.roundTrip();
    expect(baseline.json()).toContainEqual({
      type: "display.control",
      state: "refused",
      reason: "released-by-owner",
    });
    expect(baseline.socket.readyState).toBe(WebSocket.OPEN);
  });

  it("leaves phones without shared input view-only", async () => {
    const f = await fixture(true, { sharedInput: false });
    const viewer = await f.viewer();
    await f.state();
    viewer.send({
      type: "display.input",
      geometry: 1,
      sequence: 0,
      events: [{ kind: "text", insert: "hello" }],
    });
    await viewer.roundTrip();
    expect(f.start().sharedInput).toBeUndefined();
    expect(viewer.json().every((m) => m.sharedInput === undefined)).toBe(true);
    expect(f.sent.filter((m) => m.type === "host.integrations.display.input")).toEqual([]);
  });

  // Editing failure cases are recorded before implementation in the builder evidence.
  it.each([false, true])(
    "negotiates phone editing without changing baseline viewers (phone=%s)",
    async (editing) => {
      const f = await fixture(true, { editing });
      const baseline = await f.viewer();
      const opted = await f.viewer(true);
      await f.state();
      await Promise.all([baseline.roundTrip(), opted.roundTrip()]);
      expect(f.start().editingVersion).toBe(editing ? 1 : undefined);
      expect(baseline.json().every((m) => m.editingVersion === undefined)).toBe(true);
      expect(opted.json().at(-1).editingVersion).toBe(editing ? 1 : undefined);
      opted.send({
        type: "display.input",

        geometry: 1,
        sequence: 1,
        events: [
          { kind: "paste", text: "hello", contextId: "00000000-0000-4000-8000-000000000001" },
        ],
      });
      await opted.roundTrip();
      expect(f.sent.filter((m) => m.type === "host.integrations.display.input")).toHaveLength(
        editing ? 1 : 0,
      );
      opted.send({
        type: "display.input",

        geometry: 1,
        sequence: 2,
        events: [{ kind: "mouse", phase: "down", button: "left", modifiers: [], x: 0.5, y: 0.5 }],
      });
      await opted.roundTrip();
      expect(f.sent.filter((m) => m.type === "host.integrations.display.input")).toHaveLength(
        editing ? 1 : 0,
      );
      const directory = process.env.OPENSTEER_SHARED_SURFACES_ARTIFACT_DIR;
      if (directory) {
        await mkdir(directory, { recursive: true });
        await writeFile(
          path.join(directory, `phone-editing-${editing}.json`),
          JSON.stringify({ editing, baseline: baseline.json(), opted: opted.json() }, null, 2),
        );
      }
    },
  );

  it("carries escaped input through the real Host without a 1009 close", async () => {
    const f = await fixture(true, { editing: true });
    const sockets: WebSocket[] = [];
    const streams = new DisplayStreams({
      connect: () => {
        const socket = new WebSocket(
          `${f.base}/v1/computer-use/sessions/${f.sessionId}/display?sharedInput=1`,
          {
            headers: { authorization: "Bearer owner" },
          },
        );
        sockets.push(socket);
        return socket as never;
      },
    });
    cleanups.push(async () => {
      streams.dispose();
      for (const socket of sockets) socket.terminate();
    });
    const lease = streams.retain({
      scope: "byte-batching",
      source: { kind: "task-session", sessionId: f.sessionId },
    });
    await until(() => Boolean(f.start()));
    await f.state();
    await until(() => lease.getSnapshot().connection === "open");
    await until(() => lease.getSnapshot().input === "available");
    const events = Array.from({ length: 64 }, () => ({
      kind: "text" as const,
      insert: "\u0001".repeat(1000),
    }));
    expect(lease.input(1, events)).toBe(true);
    await until(
      () => f.sent.filter((m) => m.type === "host.integrations.display.input").length === 4,
    );
    const input = f.sent.filter((m) => m.type === "host.integrations.display.input");
    expect(input.flatMap((m) => m.events)).toEqual(events);
    expect(sockets[0]!.readyState).toBe(WebSocket.OPEN);
    const directory = process.env.OPENSTEER_SHARED_SURFACES_ARTIFACT_DIR;
    if (directory) {
      await mkdir(directory, { recursive: true });
      await writeFile(
        path.join(directory, "phone-byte-batching.json"),
        JSON.stringify(
          {
            events: events.length,
            batches: input.map((m) => ({
              sequence: m.sequence,
              events: m.events.length,
              relayBytes: Buffer.byteLength(JSON.stringify(m)),
            })),
            socketOpen: true,
          },
          null,
          2,
        ),
      );
    }
  });

  it("settles stale picture input and pending batches when phone geometry changes", async () => {
    const f = await fixture(true, { editing: true });
    const viewer = await f.viewer(true);
    await f.state();
    viewer.send({
      type: "display.input",

      geometry: 1,
      sequence: 0,
      events: [{ kind: "paste", text: "hello", contextId: "00000000-0000-4000-8000-000000000001" }],
    });
    await viewer.roundTrip();
    await f.state("live", 2);
    await viewer.roundTrip();
    // The paste went to the phone and its receipt will not come: unknown, never stale (rule 4).
    // The viewer ends it as unknown on the new generation.
    expect(
      viewer.json().filter((m) => m.type === "display.input.result" && m.sequence === 0),
    ).toEqual([]);
    viewer.send({
      type: "display.input",

      geometry: 1,
      sequence: 1,
      events: [{ kind: "copy", contextId: "00000000-0000-4000-8000-000000000001" }],
    });
    await viewer.roundTrip();
    expect(viewer.json()).toContainEqual({
      type: "display.input.result",
      sequence: 1,
      outcome: "stale",
      reason: "stale",
    });
    expect(f.sent.filter((m) => m.type === "host.integrations.display.input")).toHaveLength(1);
    viewer.send({
      type: "display.input",

      geometry: 2,
      sequence: 2,
      events: [{ kind: "copy", contextId: "00000000-0000-4000-8000-000000000001" }],
    });
    await viewer.roundTrip();
    await f.apps.handleMessage(f.peer, f.stream, {
      ...f.fence,
      type: "runner.integrations.display.input-result",
      streamId: f.start().streamId,
      sessionId: f.sessionId,

      geometry: 2,
      sequence: 1,
      outcome: "dispatched",
    });
    await f.state("live", 3);
    await viewer.roundTrip();
    expect(
      viewer.json().filter((m) => m.type === "display.input.result" && m.sequence === 2),
    ).toEqual([{ type: "display.input.result", sequence: 2, outcome: "dispatched" }]);
    expect(viewer.json()).toContainEqual({
      type: "display.clipboard",
      sequence: 2,
      outcome: "refused",
    });
  });

  it("refuses image and file paste explicitly without closing a negotiated phone socket", async () => {
    const f = await fixture(true, { editing: true });
    const viewer = await f.viewer(true);
    await f.state();
    for (const [sequence, type] of ["image/png", "application/octet-stream"].entries()) {
      viewer.send({
        type: "display.input",

        geometry: 1,
        sequence,
        events: [{ kind: "paste", items: [{ type, size: 10 }] }],
      });
      await viewer.roundTrip();
      expect(viewer.json()).toContainEqual({
        type: "display.input.result",
        sequence,
        outcome: "refused",
        reason: "unsupported",
      });
    }
    expect(viewer.socket.readyState).toBe(WebSocket.OPEN);
    expect(f.sent.filter((m) => m.type === "host.integrations.display.input")).toEqual([]);
  });

  it.each([false, true])(
    "negotiates Cut separately and keeps old editing viewers on their wire (phone=%s)",
    async (displayCut) => {
      const f = await fixture(true, { editing: true, displayCut });
      const old = await f.viewer(true);
      const viewer = await f.viewer(true, true);
      await f.state();
      await old.roundTrip();
      await viewer.roundTrip();
      expect(f.start().displayCut).toBe(displayCut ? 1 : undefined);
      expect(old.json().every((m) => m.displayCut === undefined)).toBe(true);
      expect(viewer.json().at(-1).displayCut).toBe(displayCut ? 1 : undefined);
      viewer.send({
        type: "display.input",

        geometry: 1,
        sequence: 0,
        events: [{ kind: "cut", contextId: randomUUID() }],
      });
      await viewer.roundTrip();
      expect(f.sent.filter((m) => m.type === "host.integrations.display.input")).toHaveLength(
        displayCut ? 1 : 0,
      );
      if (displayCut) {
        await f.apps.handleMessage(f.peer, f.stream, {
          ...f.fence,
          streamId: f.start().streamId,
          sessionId: f.sessionId,

          geometry: 1,
          type: "runner.integrations.display.clipboard",
          sequence: 0,
          outcome: "cut",
          text: "selected",
        });
        await viewer.roundTrip();
        expect(viewer.json().filter((m) => m.type === "display.clipboard")).toEqual([
          { type: "display.clipboard", sequence: 0, outcome: "cut", text: "selected" },
        ]);
        await old.roundTrip();
        expect(old.json().some((m) => m.type === "display.clipboard")).toBe(false);
      } else
        expect(viewer.json()).toContainEqual({
          type: "display.input.result",
          sequence: 0,
          outcome: "refused",
          reason: "unsupported",
        });
    },
  );

  it("binds one-use tickets to integrations, session and stream, with a 60-second expiry", async () => {
    const f = await fixture();
    const streamId = DisplayStreamIdSchema.parse(`dsp_${randomUUID()}`);
    const issue = () =>
      f.authenticator.issueDisplayDataTicket({ fence: f.fence, display: "main", streamId });
    const first = issue();
    expect(Date.parse(first.claims.expiresAt) - Date.parse(first.claims.issuedAt)).toBe(60_000);
    expect(f.authenticator.verifyDisplayDataTicket(first.ticket)).toEqual(first.claims);
    expect(() => f.authenticator.verifyDisplayDataTicket(first.ticket)).toThrow(/already used/);
    const expired = issue();
    f.advance(60_000);
    expect(() => f.authenticator.verifyDisplayDataTicket(expired.ticket)).toThrow();
    expect(() =>
      f.authenticator.issueDisplayDataTicket({
        fence: { ...f.fence, module: "shell" },
        display: "main",
        streamId,
      }),
    ).toThrow();
    const ticket = issue().ticket;
    expect(() => f.authenticator.verifyDisplayDataTicket(ticket.slice(0, -5))).toThrow();
  });
  it("claims the bearer data route once and refuses mismatched live fences", async () => {
    const f = await fixture();
    await f.viewer();
    await f.phone();
    await expect(
      f.connect("/internal/v1/computer-use/display", f.start().dataTicket),
    ).rejects.toThrow(/403/);
  });
  it("checks the claims fence even with the waiting stream's exact nonce lineage", async () => {
    const f = await fixture();
    await f.viewer();
    const claims = f.authenticator.verifyDisplayDataTicket(f.start().dataTicket);
    const verify = vi.spyOn(f.authenticator, "verifyDisplayDataTicket");
    verify.mockReturnValueOnce({ ...claims, connectionGeneration: 9 });
    expect(() => f.hub.claimDataSocket("same-nonce-wrong-fence")).toThrow(
      "That display ticket names no waiting live stream",
    );
    verify.mockReturnValueOnce(claims);
    expect(f.hub.claimDataSocket("same-nonce-right-fence")).toEqual(claims);
  });
  it("isolates a restarted stream from old tickets, data sockets and control state", async () => {
    const f = await fixture();
    const a = await f.viewer();
    const oldStart = f.start();
    const oldClaims = f.authenticator.verifyDisplayDataTicket(oldStart.dataTicket);
    const verify = vi.spyOn(f.authenticator, "verifyDisplayDataTicket");
    verify.mockReturnValueOnce(oldClaims);
    const oldPhone = await f.phone();
    const oldServer = serverDataSockets.get(oldClaims.streamId)!;
    await f.state();
    const oldFrame = f.frame(1, true);
    f.hub.endSession(f.sessionId);
    await a.closed;
    const b = await f.viewer();
    expect(f.start().streamId).not.toBe(oldStart.streamId);
    verify.mockReturnValueOnce(oldClaims);
    expect(() => f.hub.claimDataSocket("old-lineage")).toThrow(/no waiting live stream/);
    const lateSocket = new WebSocket("ws://127.0.0.1:1");
    lateSocket.on("error", () => undefined);
    const closed = vi.spyOn(lateSocket, "close").mockImplementation(() => undefined);
    f.hub.attachDataSocket(oldClaims, lateSocket);
    expect(closed).toHaveBeenCalledWith(4003, "Display stream ended");
    lateSocket.terminate();
    const phone = await f.phone();
    f.hub.failDataSocket(oldClaims);
    await f.apps.handleMessage(f.peer, f.stream, {
      ...f.fence,
      type: "runner.integrations.display.state",
      display: "main",
      streamId: oldStart.streamId,
      generation: 99,
      rotation: 0,
      state: "failed",
      width: 360,
      height: 640,
    });
    // Exercise the old server-side message callback even after its socket closed.
    oldServer.emit("message", Buffer.from(oldFrame), true);
    await f.state();
    phone.socket.send(f.frame(1, true));
    await until(() => b.media().length === 1);
    expect(b.json().some((m) => m.type === "display.control" || m.state === "failed")).toBe(false);
    expect(oldPhone.socket.readyState).not.toBe(WebSocket.OPEN);
  });
  // Socket failures: credits cannot bound queued socket bytes; claimed tickets
  // fail before upgrade; reassembly uses the Host-wide limit instead of this route's.
  it.each(["phone", "viewer"] as const)(
    "bounds %s socket buffering independently of acknowledgements",
    async (side) => {
      const f = await fixture();
      const viewer = await f.viewer();
      const phone = await f.phone();
      await f.state();
      const server =
        side === "phone" ? serverDataSockets.get(f.start().streamId)! : f.serverViewers[0]!;
      Object.defineProperty(server, "bufferedAmount", {
        configurable: true,
        get: () => 8 * 1_024 * 1_024,
      });
      // A dishonest viewer returns credit even though previous writes are still queued.
      viewer.send({ type: "display.ack", sequence: 99 });
      phone.socket.send(f.frame(1, true));
      expect(await (side === "phone" ? phone.closed : viewer.closed)).toBe(1013);
      expect(f.apps.attached(f.runnerId)).toBe(true);
    },
  );
  it("closes an unread viewer even when it acknowledges every queued frame", async () => {
    const f = await fixture();
    const viewer = await f.viewer();
    const phone = await f.phone();
    await f.state();
    let buffered = 0;
    const server = f.serverViewers[0]!;
    Object.defineProperty(server, "bufferedAmount", { configurable: true, get: () => buffered });
    server.on("message", () => {
      buffered += 3 * 1_024 * 1_024;
    });
    for (let sequence = 1; sequence <= 3; sequence++) {
      phone.socket.send(f.frame(sequence, sequence === 1));
      await until(() => viewer.media().length === sequence);
      viewer.send({ type: "display.ack", sequence });
      await delay(10);
    }
    phone.socket.send(f.frame(4));
    expect(await viewer.closed).toBe(1013);
  });
  it.each(["viewer", "data"] as const)(
    "rejects oversized fragmented %s messages before final reassembly",
    async (side) => {
      const f = await fixture();
      const viewer = await f.viewer();
      const phone = side === "data" ? await f.phone() : undefined;
      const client = phone ?? viewer;
      client.socket.send(
        new Uint8Array(side === "data" ? 4 * 1_024 * 1_024 + 16 * 1_024 + 5 : 256 * 1_024 + 1),
        { binary: true, fin: false },
      );
      // No final fragment is sent: a message-handler length check cannot pass this.
      expect(await client.closed).toBe(1009);
    },
  );
  it("retries without a failed state when a claimed upgrade fails", async () => {
    const f = await fixture();
    const viewer = await f.viewer();
    const port = Number(new URL(f.base).port);
    const raw = createConnection({ host: "127.0.0.1", port });
    raw.on("error", () => undefined);
    const chunks: Buffer[] = [];
    raw.on("data", (chunk: Buffer) => chunks.push(chunk));
    await once(raw, "connect");
    raw.end(
      `GET /internal/v1/computer-use/display HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 12\r\nAuthorization: Bearer ${f.start().dataTicket}\r\n\r\n`,
    );
    await once(raw, "close");
    expect(Buffer.concat(chunks).toString()).toContain("400");
    expect(await viewer.closed).toBe(1013);
    expect(viewer.json().some((m) => m.state === "failed")).toBe(false);
    await expect(
      f.connect("/internal/v1/computer-use/display", f.start().dataTicket),
    ).rejects.toThrow(/403/);
    expect(f.apps.attached(f.runnerId)).toBe(true);
  });
  it.each(["data-socket-failed", "encoder-failed"] as const)(
    "handles phone-reported %s with the matching retry policy",
    async (reason) => {
      const f = await fixture();
      const viewer = await f.viewer();
      const phone = await f.phone();
      phone.socket.send(f.frame(1, true));
      await until(() => viewer.media().length === 1);
      await f.state("failed", 1, reason);
      expect(await viewer.closed).toBe(reason === "data-socket-failed" ? 1013 : 1000);
      await phone.closed;
      const failures = viewer.json().filter((m) => m.state === "failed");
      if (reason === "data-socket-failed") {
        expect(failures).toEqual([]);
        expect(viewer.json().at(-1)).toMatchObject({ state: "live" });
      } else expect(failures).toEqual([expect.objectContaining({ state: "failed", reason })]);
      expect(f.apps.attached(f.runnerId)).toBe(true);
    },
  );
  it("refuses non-owners and closes on revocation and login expiry", async () => {
    const f = await fixture();
    await expect(
      f.connect(`/v1/computer-use/sessions/${f.sessionId}/display?sharedInput=1`, "other"),
    ).rejects.toThrow(/403/);
    const viewer = await f.viewer();
    f.revoke();
    expect(await viewer.closed).toBe(4003);
    const g = await fixture();
    g.expireSoon();
    const expiring = await g.viewer();
    expect(await expiring.closed).toBe(1008);
  }, 10_000);
  it("rechecks login revocation", async () => {
    const f = await fixture();
    const viewer = await f.viewer();
    f.logout();
    expect(await viewer.closed).toBe(1008);
  }, 10_000);
  it("reports unsupported and sends no display frames to an older phone", async () => {
    const f = await fixture(false);
    const viewer = await f.viewer();
    expect(await viewer.closed).toBe(1000);
    expect(viewer.json()[0]).toMatchObject({ type: "display.state", state: "unsupported" });
    expect(f.sent).toEqual([]);
  });
  it("serves static-screen late joins from the byte-identical GOP without a phone command", async () => {
    const f = await fixture();
    const a = await f.viewer();
    const phone = await f.phone();
    await f.state();
    phone.socket.send(f.frame(1, true));
    phone.socket.send(f.frame(2));
    await until(() => a.media().length === 2);
    const commands = f.sent.length;
    const b = await f.viewer();
    const c = await f.viewer();
    await until(() => c.media().length === 2);
    expect(b.json()[0]).toMatchObject({ type: "display.state", state: "live", replayThrough: 2 });
    expect(a.json().every((state) => !("replayThrough" in state))).toBe(true);
    expect(b.frames[0]?.binary).toBe(false);
    expect(c.frames[0]?.binary).toBe(false);
    expect(b.frames.filter((frame) => frame.binary)).toEqual(
      a.frames.filter((frame) => frame.binary),
    );
    expect(c.media()).toEqual(a.media());
    expect(f.sent).toHaveLength(commands);
    phone.socket.send(f.frame(3));
    await until(() => c.media().length === 3);
    expect(b.media().map(({ header }) => header.sequence)).toEqual([1, 2, 3]);
    expect(Array.from(a.media()[0]!.payload)).toEqual([0, 0, 0, 1, 101, 255]);
    expect(phone.json()).toEqual([1, 2, 3].map((sequence) => ({ type: "display.ack", sequence })));
    expect(f.sent.filter((m) => m.type === "host.integrations.display.start")).toHaveLength(1);
    const directory = process.env.OPENSTEER_SHARED_SURFACES_ARTIFACT_DIR;
    if (directory) {
      await mkdir(directory, { recursive: true });
      await writeFile(
        path.join(directory, "phone-display-fanout.json"),
        JSON.stringify(
          {
            phoneAcks: phone.json(),
            viewerStates: [a.json(), b.json(), c.json()],
            viewerFrames: [a, b, c].map((viewer) =>
              viewer.media().map(({ header, payload }) => ({
                header,
                payloadBase64: Buffer.from(payload).toString("base64"),
              })),
            ),
            commands: f.sent.map(({ type }) => type),
          },
          null,
          2,
        ),
      );
    }
  });
  it("replays a decoder reset with a fixed tail and rate-limits completed requests", async () => {
    const f = await fixture();
    const viewer = await f.viewer();
    const phone = await f.phone();
    await f.state();
    for (let sequence = 1; sequence <= 3; sequence++)
      phone.socket.send(f.frame(sequence, sequence === 1));
    await until(() => viewer.media().length === 3);
    for (let sequence = 1; sequence <= 3; sequence++)
      viewer.send({ type: "display.ack", sequence });
    const commands = f.sent.length;
    viewer.send({ type: "display.keyframe" });
    await until(() => viewer.media().length === 6);
    expect(viewer.json().at(-1)).toMatchObject({ state: "live", replayThrough: 3 });
    expect(
      viewer
        .media()
        .slice(3)
        .map((frame) => frame.header.sequence),
    ).toEqual([1, 2, 3]);
    for (let sequence = 1; sequence <= 3; sequence++)
      viewer.send({ type: "display.ack", sequence });
    for (let index = 0; index < 100; index++) viewer.send({ type: "display.keyframe" });
    await delay(20);
    expect(viewer.media()).toHaveLength(6);
    f.advance(500);
    viewer.send({ type: "display.keyframe" });
    await until(() => viewer.media().length === 9);
    expect(f.sent).toHaveLength(commands);
  });
  it.each(["replay", "live-key"] as const)(
    "serves a second decoder reset during motion after a %s start",
    async (start) => {
      const f = await fixture();
      const viewer = await f.viewer();
      const phone = await f.phone();
      await f.state();
      if (start === "replay") {
        phone.socket.send(f.frame(1, true));
        await until(() => viewer.media().length === 1);
      }
      viewer.send({ type: "display.keyframe" });
      if (start === "live-key") {
        await until(() => f.sent.some((m) => m.type === "host.integrations.display.refresh"));
        phone.socket.send(f.frame(1, true));
      }
      const initial = start === "replay" ? 2 : 1;
      await until(() => viewer.media().length === initial);
      if (start === "replay") viewer.send({ type: "display.ack", sequence: 1 });
      // Every current-decoder ack leaves a newer frame outstanding.
      for (let sequence = 2; sequence <= 4; sequence++) {
        phone.socket.send(f.frame(sequence));
        await until(() => viewer.media().length === initial + sequence - 1);
        viewer.send({ type: "display.ack", sequence: sequence - 1 });
      }
      f.advance(501);
      viewer.send({ type: "display.keyframe" });
      await until(() => viewer.media().length === initial + 7);
      expect(viewer.json().at(-1)).toMatchObject({ state: "live", replayThrough: 4 });
      expect(
        viewer
          .media()
          .slice(-4)
          .map((m) => m.header.sequence),
      ).toEqual([1, 2, 3, 4]);
    },
  );
  it("drops an unfinished replay on reset and consumes old acks before repeated sequences", async () => {
    const f = await fixture();
    const first = await f.viewer();
    const phone = await f.phone();
    await f.state();
    for (let sequence = 1; sequence <= 3; sequence++) {
      phone.socket.send(f.frame(sequence, sequence === 1, 1, new Uint8Array(700_000)));
      await until(() => first.media().length === sequence);
      first.send({ type: "display.ack", sequence });
      await delay(5);
    }
    const viewer = await f.viewer();
    await until(() => viewer.media().length === 1);
    viewer.send({ type: "display.keyframe" });
    await until(() => viewer.media().length === 2);
    expect(viewer.json().at(-1)).toMatchObject({ replayThrough: 3 });
    viewer.send({ type: "display.ack", sequence: 1 });
    await delay(20);
    expect(viewer.media().map((m) => m.header.sequence)).toEqual([1, 1]);
    f.advance(499);
    for (let index = 0; index < 100; index++) viewer.send({ type: "display.keyframe" });
    viewer.send({ type: "display.ack", sequence: 1 });
    await until(() => viewer.media().length === 3);
    viewer.send({ type: "display.ack", sequence: 2 });
    await until(() => viewer.media().length === 4);
    viewer.send({ type: "display.ack", sequence: 3 });
    phone.socket.send(f.frame(4));
    await until(() => viewer.media().length === 5);
    expect(viewer.media().map((m) => m.header.sequence)).toEqual([1, 1, 2, 3, 4]);
    expect(viewer.json().filter((m) => "replayThrough" in m)).toHaveLength(2);
  });
  it("coalesces missing-cache reset floods until the next live keyframe", async () => {
    const f = await fixture();
    const viewer = await f.viewer();
    const phone = await f.phone();
    await f.state();
    const refreshes = () => f.sent.filter((m) => m.type === "host.integrations.display.refresh");
    viewer.send({ type: "display.keyframe" });
    await until(() => refreshes().length === 1);
    f.advance(500);
    for (let index = 0; index < 100; index++) viewer.send({ type: "display.keyframe" });
    await delay(20);
    f.hub.sweep();
    expect(refreshes()).toHaveLength(1);
    // Nothing periodic repairs a key that never arrived, so the viewer may ask again.
    f.advance(1_000);
    viewer.send({ type: "display.keyframe" });
    await until(() => refreshes().length === 2);
    phone.socket.send(f.frame(1));
    phone.socket.send(f.frame(2, true));
    await until(() => viewer.media().length === 1);
    expect(viewer.media()[0]?.header.sequence).toBe(2);
    expect(viewer.json().every((state) => !("replayThrough" in state))).toBe(true);
  });
  it.each(["starting", "protected", "screen-off"] as const)(
    "defers a missing-cache reset while %s",
    async (state) => {
      const f = await fixture();
      const viewer = await f.viewer();
      const phone = await f.phone();
      if (state !== "starting") await f.state(state);
      viewer.send({ type: "display.keyframe" });
      await delay(20);
      expect(f.sent.filter((m) => m.type === "host.integrations.display.refresh")).toHaveLength(0);
      // A protected phone resumes only in a new generation.
      const resumed = state === "protected" || state === "screen-off" ? 2 : 1;
      await f.state("live", resumed);
      await until(() => f.sent.some((m) => m.type === "host.integrations.display.refresh"));
      phone.socket.send(f.frame(1, true, resumed));
      await until(() => viewer.media().length === 1);
    },
  );
  it.each([
    { size: 6, displayWindow: false },
    { size: 30_000, displayWindow: false },
    { size: 6, displayWindow: true },
    { size: 30_000, displayWindow: true },
  ])(
    "replays 90 frames with byte credit alone and stays live while acking ($size bytes, window=$displayWindow)",
    async ({ size, displayWindow }) => {
      const f = await fixture();
      const first = await f.viewer();
      const phone = await f.phone();
      await f.state();
      for (let sequence = 1; sequence <= 90; sequence++) {
        phone.socket.send(f.frame(sequence, sequence === 1, 1, new Uint8Array(size)));
        await first.received(() => first.media().length >= sequence);
        first.send({ type: "display.ack", sequence });
        await first.roundTrip();
      }
      const joined = await f.viewer(false, false, displayWindow);
      const window = size === 6 ? 90 : 34;
      await joined.received(() => joined.media().length >= window);
      expect(joined.media()).toHaveLength(window);
      expect(joined.json()[0]).toMatchObject({ replayThrough: 90 });
      for (let sequence = 1; sequence <= 90; sequence++) {
        joined.send({ type: "display.ack", sequence });
        await joined.roundTrip();
        f.advance(9_000);
        f.hub.sweep();
      }
      expect(joined.media()).toHaveLength(90);
      phone.socket.send(f.frame(91));
      await joined.received(() => joined.media().length >= 91);
      expect(joined.media().map((m) => m.header.sequence)).toEqual(
        Array.from({ length: 91 }, (_, i) => i + 1),
      );
      expect(joined.socket.readyState).toBe(WebSocket.OPEN);
      // The large GOP already requested its byte-bound refresh, independently of joining.
      expect(f.sent.filter((m) => m.type === "host.integrations.display.refresh")).toHaveLength(
        size === 6 ? 0 : 1,
      );
    },
  );
  it.each(["detach", "expired", "command-failed", "data-lost", "start-timeout"] as const)(
    "uses try-again when the phone is unavailable: %s",
    async (cause) => {
      const f = await fixture();
      const viewer = await f.viewer();
      if (cause === "detach") f.apps.detach(f.peer, "transport-disconnected");
      if (cause === "expired") {
        f.apps.renew(f.peer, {
          ...f.stream,
          streamLeaseExpiresAt: new Date(Date.now() - 1).toISOString(),
        });
        f.hub.sweep();
      }
      if (cause === "command-failed") {
        vi.spyOn(f.apps, "sendDisplay").mockResolvedValue(false);
        await f.state();
        viewer.send({
          type: "display.input",
          geometry: 1,
          sequence: 0,
          events: [{ kind: "text", insert: "hello" }],
        });
      }
      if (cause === "data-lost") (await f.phone()).socket.close();
      if (cause === "start-timeout") {
        f.advance(60_000);
        f.hub.sweep();
      }
      expect(await viewer.closed).toBe(cause === "detach" ? 1000 : 1013);
    },
  );
  it("distinguishes an unavailable phone from an unsupported phone on admission", async () => {
    const f = await fixture();
    f.apps.detach(f.peer, "transport-disconnected");
    const viewer = await f.viewer();
    expect(await viewer.closed).toBe(1013);
    expect(viewer.json().some((m) => m.state === "unsupported")).toBe(false);
  });
  it.each(["attach", "claim", "media", "event", "sweep"] as const)(
    "uses try-again on a fence change observed by %s",
    async (site) => {
      const f = await fixture();
      const viewer = await f.viewer();
      const phone = site === "claim" ? undefined : await f.phone();
      f.apps.renew(f.peer, { ...f.stream, fence: { ...f.fence, connectionGeneration: 2 } });
      if (site === "attach") await f.viewer();
      if (site === "claim")
        await expect(
          f.connect("/internal/v1/computer-use/display", f.start().dataTicket),
        ).rejects.toThrow(/403/);
      if (site === "media") phone!.socket.send(f.frame(1, true));
      if (site === "event")
        f.hub.handlePhoneEvent(f.runnerId, {
          ...f.fence,
          type: "runner.integrations.display.state",
          display: "main",
          streamId: f.start().streamId,
          state: "live",
          generation: 1,
          width: 360,
          height: 640,
          rotation: 0,
        });
      if (site === "sweep") f.hub.sweep();
      expect(await viewer.closed).toBe(1013);
    },
  );
  it.each(["unsupported", "renewed", "session"] as const)(
    "ends a static lane on %s without a sweep",
    async (cause) => {
      const f = await fixture();
      const viewer = await f.viewer();
      await f.phone();
      await viewer.roundTrip();
      if (cause === "renewed")
        f.apps.renew(f.peer, { ...f.stream, fence: { ...f.fence, connectionGeneration: 2 } });
      else if (cause === "unsupported")
        await f.apps.handleMessage(f.peer, f.stream, {
          ...f.fence,
          type: "runner.integrations.status",
          apps: [],
          displayAvailable: false,
        });
      else f.end();
      expect(f.hub.hasStreamForDevice(DeviceIdSchema.parse(f.runnerId))).toBe(false);
      expect(await viewer.closed).toBe(cause === "renewed" ? 1013 : 1000);
    },
  );

  it("caps the timeout after a wall clock rollback", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const f = await fixture(true, { clock: () => Date.now() - 3_000_000_000 });
    const viewer = await f.viewer();
    await viewer.roundTrip();
    // A delay past the timer's range fires after a millisecond, and again after every sweep.
    // Not a spy on setTimeout: restoring it after the test would put the fake one back for good.
    const sweep = vi.spyOn(f.hub, "sweep");
    vi.advanceTimersByTime(1_000);
    expect(sweep).not.toHaveBeenCalled();
  });

  it("backs off a display deadline that remains overdue at rearm", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let reads = 0;
    let stuck = false;
    // The clock crosses the approval deadline between checking it and arming the next timer.
    const f = await fixture(true, {
      mac: true,
      clock: () => (stuck && ++reads % 2 === 0 ? 5001 : 0),
    });
    const viewer = await f.macViewer(true);
    await viewer.roundTrip();
    const sweep = vi.spyOn(f.hub, "sweep");
    stuck = true;
    vi.advanceTimersByTime(5099);
    expect(sweep).toHaveBeenCalledOnce();
  });

  it("sweeps a terminated session even if its end notification was missed", async () => {
    const f = await fixture();
    const viewer = await f.viewer();
    await f.phone();
    f.expireSession();
    f.hub.sweep();
    expect(await viewer.closed).toBe(1000);
  });

  it("ends the exact unavailable Mac owner generation before the route recheck", async () => {
    const f = await fixture(true, { mac: true });
    const viewer = await f.macViewer(true);
    await viewer.roundTrip();
    const { viewId, generation } = f.macSource;
    f.hub.ownerViewUnavailable(viewId, generation + 1, "minimized");
    expect(f.hub.hasStreamForDevice(DeviceIdSchema.parse(f.runnerId))).toBe(true);
    f.hub.ownerViewUnavailable(viewId, generation, "minimized");
    expect(await viewer.closed).toBe(1000);
    expect(viewer.json().at(-1)).toMatchObject({ state: "stopped", reason: "minimized" });
  });

  it("stays idle on a static phone and ends immediately on the session notification", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const f = await fixture();
    const sweep = vi.spyOn(f.hub, "sweep");
    const viewer = await f.viewer();
    await f.phone();
    await viewer.roundTrip();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(sweep).not.toHaveBeenCalled();
    f.end();
    expect(await viewer.closed).toBe(1000);
    expect(sweep).not.toHaveBeenCalled();
  });

  it("checks idle Mac input at five seconds and rearms after a pending check", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const f = await fixture(true, { mac: true });
    const sweep = vi.spyOn(f.hub, "sweep");
    const viewer = await f.macViewer(true);
    await viewer.roundTrip();
    const resume = f.pauseAuthorization();
    f.advance(4999);
    await vi.advanceTimersByTimeAsync(4999);
    expect(sweep).not.toHaveBeenCalled();
    f.advance(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(sweep).toHaveBeenCalledOnce();
    f.advance(10_000);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(sweep).toHaveBeenCalledOnce();
    resume();
    await vi.advanceTimersByTimeAsync(0);
    f.advance(5000);
    await vi.advanceTimersByTimeAsync(5000);
    expect(sweep).toHaveBeenCalledTimes(2);
  });

  it("matches 100 ms sweeps through randomized phone detach and rejoin", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const old = await fixture(true, { clock: Date.now });
    const next = await fixture(true, { clock: Date.now });
    const manual = old.hub.sweep.bind(old.hub);
    vi.spyOn(old.hub, "sweep").mockImplementation(() => {});
    const actions = (f: typeof old) => f.sent.map((m) => m.type);
    let seed = 49;
    for (let cycle = 0; cycle < 12; cycle++) {
      const viewers = await Promise.all([old.viewer(), next.viewer()]);
      await Promise.all(viewers.map((v) => v.roundTrip()));
      if (!cycle || actions(old).at(-1) === "host.integrations.display.start")
        await Promise.all([old.phone(), next.phone()]);
      await Promise.all(
        viewers.map(async (v) => {
          v.socket.close();
          await v.closed;
        }),
      );
      await until(() =>
        [old, next].every(
          (f) =>
            f.logs.filter((l) => l.event === "computer.display.viewer-removed").length ===
            cycle + 1,
        ),
      );
      seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
      const gap = 4000 + (seed % 2000);
      for (let ms = 0; ms < gap; ms += 100) {
        vi.advanceTimersByTime(100);
        manual();
        expect(actions(next)).toEqual(actions(old));
      }
    }
    expect(actions(next)).toContain("host.integrations.display.stop");
  });
  it("uses access-ended when the integrations authorization is revoked", async () => {
    const f = await fixture();
    const viewer = await f.viewer();
    await f.phone();
    f.apps.detach(f.peer, "revoked");
    expect(await viewer.closed).toBe(4003);
  });
  it.each(["retryable", "access", "unknown"] as const)(
    "classifies %s periodic authorization failures",
    async (kind) => {
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
      const f = await fixture();
      const viewer = await f.viewer();
      if (kind === "retryable")
        f.failAuthorization(new ComputerUseError("failed", "Authority unavailable", true));
      if (kind === "access")
        f.failAuthorization(new ComputerUseError("unsupported", "Owner changed"));
      if (kind === "unknown") f.failAuthorization(new Error("Authority unavailable"));
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await viewer.closed).toBe(kind === "access" ? 4003 : 1013);
    },
  );
  it.each(["authorized", "revoked"] as const)(
    "keeps slow authorization pending without losing or reviving viewing (%s)",
    async (outcome) => {
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
      const f = await fixture();
      const viewer = await f.viewer();
      const phone = await f.phone();
      await f.state();
      await viewer.roundTrip();
      let resume!: () => void;
      const blocked = new Promise<void>((resolve) => {
        resume = resolve;
      });
      let settled = false;
      const authorization = vi.spyOn(f.hub, "authorize").mockImplementationOnce(async () => {
        try {
          await blocked;
          return { deviceId: DeviceIdSchema.parse(f.runnerId) };
        } finally {
          settled = true;
        }
      });
      try {
        await vi.advanceTimersByTimeAsync(5_000);
        expect(authorization).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(5_000);
        expect(f.serverViewers[0]!.readyState).toBe(WebSocket.OPEN);
        expect(authorization).toHaveBeenCalledTimes(1);
        if (outcome === "revoked") {
          f.end();
          await vi.waitFor(
            () =>
              expect(viewer.socket.readyState, "revoked viewer did not close").toBe(
                WebSocket.CLOSED,
              ),
            { timeout: 2_000 },
          );
        }
        resume();
        await vi.waitFor(() => expect(settled, "delayed authorization did not settle").toBe(true), {
          timeout: 2_000,
        });
        if (outcome === "authorized") {
          await viewer.roundTrip();
          phone.socket.send(f.frame(1, true));
          await viewer.received(() => viewer.media().length === 1);
          expect(viewer.socket.readyState).toBe(WebSocket.OPEN);
        } else {
          f.hub.sweep();
          expect(viewer.socket.readyState).toBe(WebSocket.CLOSED);
          expect(f.sent.filter((m) => m.type === "host.integrations.display.start")).toHaveLength(
            1,
          );
        }
      } finally {
        resume();
        await vi.waitFor(() => expect(settled, "delayed authorization did not drain").toBe(true), {
          timeout: 2_000,
        });
      }
    },
  );
  it("bounds commands queued during admission with try-again", async () => {
    const f = await fixture();
    const attach = f.hub.attachViewer.bind(f.hub);
    let resume: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      resume = resolve;
    });
    vi.spyOn(f.hub, "attachViewer").mockImplementationOnce(async (...args) => {
      await gate;
      return attach(...args);
    });
    const viewer = await f.viewer();
    try {
      for (let index = 0; index < 65; index++) viewer.send({ type: "display.keyframe" });
      expect(await viewer.closed).toBe(1013);
    } finally {
      resume();
    }
  });
  it.each(["json", "binary"] as const)(
    "uses try-again for a failed viewer %s send",
    async (kind) => {
      const f = await fixture();
      const viewer = await f.viewer();
      const phone = await f.phone();
      await f.state();
      await until(() => viewer.json().some((m) => m.state === "live"));
      vi.spyOn(f.serverViewers[0]!, "send").mockImplementationOnce(
        (_data, optionsOrCallback, callback) => {
          const done = typeof optionsOrCallback === "function" ? optionsOrCallback : callback;
          done?.(new Error("Socket write failed"));
        },
      );
      if (kind === "json") await f.state("protected");
      else phone.socket.send(f.frame(1, true));
      expect(await viewer.closed).toBe(1013);
    },
  );
  it("withholds media overtaken by control state and still publishes the new key", async () => {
    const f = await fixture();
    const viewer = await f.viewer();
    const phone = await f.phone();
    await f.state();
    phone.socket.send(f.frame(1, true));
    await until(() => viewer.media().length === 1);
    await f.state("live", 2);
    phone.socket.send(f.frame(2, false, 1));
    phone.socket.send(f.frame(3, true, 2));
    await until(() => phone.json().length === 3);
    expect(viewer.socket.readyState).toBe(WebSocket.OPEN);
    await until(() => viewer.media().length === 2);
    expect(viewer.media().map((m) => m.header.sequence)).toEqual([1, 3]);
    phone.socket.send(f.frame(4, false, 1));
    expect(await phone.closed).toBe(4002);
  });
  it("admits a 2 MiB keyframe into an empty frame window", async () => {
    const f = await fixture();
    const viewer = await f.viewer();
    const phone = await f.phone();
    await f.state();
    phone.socket.send(f.frame(1, true, 1, new Uint8Array(2 * 1_024 * 1_024)));
    await until(() => viewer.media().length === 1);
    expect(viewer.media()[0]?.payload.byteLength).toBe(2 * 1_024 * 1_024);
    const joined = await f.viewer();
    await until(() => joined.media().length === 1);
  });
  it.each(["static", "protected", "screen-off"] as const)(
    "clears a drained viewer's stall timer on a %s screen",
    async (state) => {
      const f = await fixture();
      const viewer = await f.viewer();
      const phone = await f.phone();
      await f.state();
      for (let sequence = 1; sequence <= 5; sequence++)
        phone.socket.send(f.frame(sequence, sequence === 1));
      await until(() => phone.json().length === 5);
      expect(viewer.media()).toHaveLength(4);
      if (state !== "static") await f.state(state);
      viewer.send({ type: "display.ack", sequence: 4 });
      if (state === "static") {
        await until(() => viewer.media().length === 9);
        expect(
          viewer
            .media()
            .slice(4)
            .map((m) => m.header.sequence),
        ).toEqual([1, 2, 3, 4, 5]);
        expect(viewer.json().at(-1)).toMatchObject({ replayThrough: 5 });
        viewer.send({ type: "display.ack", sequence: 5 });
      }
      await delay(20);
      f.advance(10_001);
      f.hub.sweep();
      await delay(20);
      expect(viewer.socket.readyState).toBe(WebSocket.OPEN);
    },
  );
  it("bounds cached replay work linearly as acknowledgements return credit", async () => {
    const f = await fixture();
    await f.viewer();
    const phone = await f.phone();
    await f.state();
    for (let sequence = 1; sequence <= 80; sequence++)
      phone.socket.send(f.frame(sequence, sequence === 1));
    await until(() => phone.json().length === 80);
    // Count actual cache-array visits, not wall time: repeated prefix scans must
    // fail deterministically even on a fast machine. Other arrays are untouched.
    let visits = 0;
    const iterate = Array.prototype[Symbol.iterator];
    Array.prototype[Symbol.iterator] = function (this: unknown[]) {
      const cursor = iterate.call(this);
      const first = this[0];
      if (
        typeof first === "object" &&
        first !== null &&
        "sequence" in first &&
        "bytes" in first &&
        first.bytes instanceof Uint8Array
      ) {
        const next = cursor.next.bind(cursor);
        cursor.next = () => {
          visits++;
          return next();
        };
      }
      return cursor;
    };
    try {
      const joined = await f.viewer();
      await until(() => joined.media().length === 80);
      expect(joined.media().map((m) => m.header.sequence)).toEqual(
        Array.from({ length: 80 }, (_, i) => i + 1),
      );
      expect(visits).toBeLessThanOrEqual(160);
    } finally {
      Array.prototype[Symbol.iterator] = iterate;
    }
  });
  it("bounds the GOP to 600 frames even when its bytes are tiny", async () => {
    const f = await fixture();
    await f.viewer();
    const phone = await f.phone();
    await f.state();
    for (let sequence = 1; sequence <= 600; sequence++)
      phone.socket.send(f.frame(sequence, sequence === 1));
    await until(() => phone.json().length === 600);
    const before = await f.viewer();
    await until(() => before.media().length === 600);
    phone.socket.send(f.frame(601));
    await until(() => phone.json().length === 601);
    const after = await f.viewer();
    await delay(20);
    expect(after.media()).toEqual([]);
    phone.socket.send(f.frame(602, true));
    await until(() => after.media().length === 1);
    expect(after.media()[0]?.header.sequence).toBe(602);
  });
  it("allows eight viewers per session and refuses the ninth with try-again", async () => {
    const f = await fixture();
    const viewers = [];
    for (let index = 0; index < 8; index++) viewers.push(await f.viewer());
    const extra = await f.viewer();
    expect(await extra.closed).toBe(1013);
    expect(viewers.every((viewer) => viewer.socket.readyState === WebSocket.OPEN)).toBe(true);
    viewers[0]!.socket.close();
    await viewers[0]!.closed;
    const replacement = await f.viewer();
    await until(() => replacement.json().length === 1);
    expect(replacement.socket.readyState).toBe(WebSocket.OPEN);
  });
  it.each(["starting", "protected"] as const)(
    "does not spend a join refresh while %s",
    async (state) => {
      const f = await fixture();
      await f.viewer();
      await f.phone();
      if (state === "protected") await f.state(state);
      await f.viewer();
      expect(f.sent.filter((m) => m.type === "host.integrations.display.refresh")).toEqual([]);
      await f.state();
      await f.viewer();
      expect(f.sent.filter((m) => m.type === "host.integrations.display.refresh")).toHaveLength(1);
    },
  );
  it("restarts the cached GOP at each keyframe", async () => {
    const f = await fixture();
    await f.viewer();
    const phone = await f.phone();
    await f.state();
    for (let sequence = 1; sequence <= 4; sequence++)
      phone.socket.send(f.frame(sequence, sequence === 1 || sequence === 3));
    await until(() => phone.json().length === 4);
    const joined = await f.viewer();
    await until(() => joined.media().length === 2);
    expect(joined.media().map(({ header }) => header.sequence)).toEqual([3, 4]);
    expect(joined.media()[0]?.header.key).toBe(true);
    expect(f.sent.filter((m) => m.type === "host.integrations.display.refresh")).toEqual([]);
  });
  it.each(["state", "media"])("empties the GOP on a %s generation change", async (source) => {
    const f = await fixture();
    await f.viewer();
    const phone = await f.phone();
    await f.state();
    phone.socket.send(f.frame(1, true));
    await until(() => phone.json().length === 1);
    if (source === "state") await f.state("live", 2);
    else {
      phone.socket.send(f.frame(2, false, 2));
      await until(() => phone.json().length === 2);
    }
    const joined = await f.viewer();
    await until(() => joined.json().length === 1);
    expect(joined.media()).toEqual([]);
    expect(f.sent.filter((m) => m.type === "host.integrations.display.refresh")).toHaveLength(1);
    await f.state("live", 2);
    phone.socket.send(f.frame(3, true, 2));
    await until(() => joined.media().length === 1);
    expect(joined.media()[0]?.header.sequence).toBe(3);
  });
  it("refreshes a byte-heavy phone GOP while retaining replay for joins", async () => {
    const f = await fixture();
    const viewer = await f.viewer();
    const phone = await f.phone();
    await f.state();
    const refreshes = () => f.sent.filter((m) => m.type === "host.integrations.display.refresh");
    for (let sequence = 1; sequence <= 5; sequence++) {
      phone.socket.send(f.frame(sequence, sequence === 1, 1, new Uint8Array(70_000)));
      await viewer.received(() => viewer.media().length === sequence);
      viewer.send({ type: "display.ack", sequence });
      await viewer.roundTrip();
      expect(refreshes()).toHaveLength(sequence < 5 ? 0 : 1);
    }
    const joined = await f.viewer();
    await joined.received(() => joined.media().length === 4);
    expect(joined.json()[0]).toMatchObject({ replayThrough: 5 });
    expect(refreshes()).toHaveLength(1);
    phone.socket.send(f.frame(6, true));
    await phone.received(() => phone.json().length === 6);
    f.advance(2_000);
    f.hub.sweep();
    expect(refreshes()).toHaveLength(1);
  });

  it("keeps a small static GOP without periodic refreshes", async () => {
    const f = await fixture();
    const viewer = await f.viewer();
    const phone = await f.phone();
    await f.state();
    phone.socket.send(f.frame(1, true, 1, new Uint8Array(40_000)));
    await viewer.received(() => viewer.media().length === 1);
    viewer.send({ type: "display.ack", sequence: 1 });
    await viewer.roundTrip();
    f.advance(20_000);
    f.hub.sweep();
    const joined = await f.viewer();
    await joined.received(() => joined.media().length === 1);
    expect(f.sent.filter((m) => m.type === "host.integrations.display.refresh")).toEqual([]);
  });

  it("retains the API 36 refinement tail without forcing an idle IDR", async () => {
    const f = await fixture();
    const viewer = await f.viewer();
    const phone = await f.phone();
    await f.state();
    for (const [index, size] of [40_000, 130_400, 774].entries()) {
      if (index === 2) f.advance(6_000);
      const sequence = index + 1;
      phone.socket.send(f.frame(sequence, sequence === 1, 1, new Uint8Array(size)));
      await viewer.received(() => viewer.media().length === sequence);
      viewer.send({ type: "display.ack", sequence });
      await viewer.roundTrip();
    }
    f.advance(3_000);
    f.hub.sweep();
    const joined = await f.viewer();
    await joined.received(() => joined.media().length === 3);
    expect(f.sent.filter((m) => m.type === "host.integrations.display.refresh")).toEqual([]);
  });

  it("bounds motion after an IDR larger than the refresh budget", async () => {
    const f = await fixture();
    const viewer = await f.viewer();
    const phone = await f.phone();
    await f.state();
    const refreshes = () => f.sent.filter((m) => m.type === "host.integrations.display.refresh");
    for (let sequence = 1; sequence <= 3; sequence++) {
      phone.socket.send(
        f.frame(sequence, sequence === 1, 1, new Uint8Array(sequence === 1 ? 300_000 : 140_000)),
      );
      await viewer.received(() => viewer.media().length === sequence);
      viewer.send({ type: "display.ack", sequence });
      await viewer.roundTrip();
      expect(refreshes()).toHaveLength(sequence === 3 ? 1 : 0);
    }
  });

  it("delivers a coalesced byte refresh even when no viewer is waiting", async () => {
    const f = await fixture();
    const viewer = await f.viewer();
    const phone = await f.phone();
    await f.state();
    const refreshes = () => f.sent.filter((m) => m.type === "host.integrations.display.refresh");
    for (let sequence = 1; sequence <= 8; sequence++) {
      phone.socket.send(
        f.frame(sequence, sequence === 1 || sequence === 5, 1, new Uint8Array(100_000)),
      );
      await viewer.received(() => viewer.media().length === sequence);
      viewer.send({ type: "display.ack", sequence });
      await viewer.roundTrip();
    }
    expect(refreshes()).toHaveLength(1);
    f.advance(500);
    f.hub.sweep();
    expect(refreshes()).toHaveLength(2);
    for (let sequence = 9; sequence <= 12; sequence++) {
      phone.socket.send(f.frame(sequence, sequence === 9, 1, new Uint8Array(100_000)));
      await viewer.received(() => viewer.media().length === sequence);
      viewer.send({ type: "display.ack", sequence });
      await viewer.roundTrip();
    }
    // A fresh IDR also satisfies a deferred byte refresh, even if it is itself large.
    phone.socket.send(f.frame(13, true, 1, new Uint8Array(300_000)));
    await viewer.received(() => viewer.media().length === 13);
    f.advance(500);
    f.hub.sweep();
    expect(refreshes()).toHaveLength(2);
  });

  it("invalidates an overflowing GOP until a key and coalesces joins needing refresh", async () => {
    const f = await fixture();
    const viewer = await f.viewer();
    const phone = await f.phone();
    await f.state();
    for (let sequence = 1; sequence <= 6; sequence++) {
      phone.socket.send(f.frame(sequence, sequence === 1, 1, new Uint8Array(800_000)));
      await until(() => viewer.media().length === sequence);
      viewer.send({ type: "display.ack", sequence });
      await delay(5);
      if (sequence === 5) {
        const before = await f.viewer();
        await until(() => before.media().length === 1);
        before.socket.close();
        await before.closed;
      }
    }
    const b = await f.viewer();
    const c = await f.viewer();
    expect(b.media()).toEqual([]);
    expect(c.media()).toEqual([]);
    expect(f.sent.filter((m) => m.type === "host.integrations.display.refresh")).toHaveLength(1);
    phone.socket.send(f.frame(7));
    await until(() => phone.json().length === 7);
    const d = await f.viewer();
    expect(d.media()).toEqual([]);
    phone.socket.send(f.frame(8, true));
    await until(() => d.media().length === 1);
    f.advance(500);
    f.hub.sweep();
    expect(f.sent.filter((m) => m.type === "host.integrations.display.refresh")).toHaveLength(1);
    const recovered = await f.viewer();
    await until(() => recovered.media().length === 1);
    expect(recovered.media()[0]?.header.sequence).toBe(8);
  });
  it.each([6, 700_000])(
    "paces cached frames and concurrent live frames by credits (%i payload bytes)",
    async (size) => {
      const f = await fixture();
      const viewer = await f.viewer();
      const phone = await f.phone();
      await f.state();
      const count = size === 6 ? 7 : 4;
      const credit = size === 6 ? count : 1;
      for (let sequence = 1; sequence <= count; sequence++) {
        phone.socket.send(f.frame(sequence, sequence === 1, 1, new Uint8Array(size)));
        await until(() => viewer.media().length === sequence);
        viewer.send({ type: "display.ack", sequence });
        await delay(5);
      }
      const refreshes = f.sent.filter((m) => m.type === "host.integrations.display.refresh");
      expect(refreshes).toHaveLength(size === 6 ? 0 : 1);
      const joined = await f.viewer();
      await until(() => joined.media().length === credit);
      phone.socket.send(f.frame(count + 1, false, 1, new Uint8Array(size)));
      await until(() => phone.json().length === count + 1);
      expect(joined.media()).toHaveLength(credit);
      for (let sequence = 1; sequence <= count; sequence++) {
        joined.send({ type: "display.ack", sequence });
        await until(
          () =>
            joined.media().length ===
            (size === 6 ? (sequence >= 4 ? count + 1 : count) : sequence + 1),
        );
      }
      expect(joined.media().map(({ header }) => header.sequence)).toEqual(
        Array.from({ length: count + 1 }, (_, index) => index + 1),
      );
      expect(f.sent.filter((m) => m.type === "host.integrations.display.refresh")).toEqual(
        refreshes,
      );
    },
  );
  it.each(["key", "generation", "overflow"])(
    "abandons an unfinished replay on %s without replaying it again",
    async (cause) => {
      const f = await fixture();
      const viewer = await f.viewer();
      const phone = await f.phone();
      await f.state();
      for (let sequence = 1; sequence <= 5; sequence++) {
        phone.socket.send(f.frame(sequence, sequence === 1, 1, new Uint8Array(700_000)));
        await until(() => viewer.media().length === sequence);
        viewer.send({ type: "display.ack", sequence });
        await delay(5);
      }
      const joined = await f.viewer();
      await until(() => joined.media().length === 1);
      if (cause === "generation") await f.state("live", 2);
      if (cause === "overflow") {
        phone.socket.send(f.frame(6, false, 1, new Uint8Array(4 * 1_024 * 1_024)));
        await until(() => phone.json().length === 6);
      }
      if (cause === "key") {
        phone.socket.send(f.frame(6, true));
        await until(() => phone.json().length === 6);
      }
      joined.send({ type: "display.ack", sequence: 1 });
      await delay(20);
      expect(joined.media().map(({ header }) => header.sequence)).toEqual(
        cause === "key" ? [1, 6] : [1],
      );
      phone.socket.send(f.frame(7, true, cause === "generation" ? 2 : 1));
      await until(() => joined.media().some((m) => m.header.sequence === 7));
      expect(joined.media().at(-1)?.header.sequence).toBe(7);
    },
  );
  it("clears the GOP on sleep and resumes only with a fresh-generation keyframe", async () => {
    const f = await fixture();
    const viewer = await f.viewer();
    const phone = await f.phone();
    await f.state();
    phone.socket.send(f.frame(1, true));
    await until(() => viewer.media().length === 1);
    await f.state("screen-off");
    const joined = await f.viewer();
    await delay(20);
    expect(joined.media()).toEqual([]);
    expect(joined.json()[0]).toMatchObject({ state: "screen-off", generation: 1 });
    await f.state("live", 2);
    phone.socket.send(f.frame(2, true, 2));
    await until(() => joined.media().length === 1);
    expect(viewer.media().map(({ header }) => header.sequence)).toEqual([1, 2]);
    expect(f.sent.filter((m) => m.type === "host.integrations.display.refresh")).toHaveLength(1);
  });
  it("does not replay protected cached frames to a joining viewer", async () => {
    const f = await fixture();
    await f.viewer();
    const phone = await f.phone();
    await f.state();
    phone.socket.send(f.frame(1, true));
    await until(() => phone.json().length === 1);
    await f.state("protected");
    const joined = await f.viewer();
    expect(joined.media()).toEqual([]);
    await f.state();
    phone.socket.send(f.frame(2));
    await until(() => phone.json().length === 2);
    expect(joined.media()).toEqual([]);
  });
  it("negotiates an RTT-sized live window without widening old viewers, and bounds its age", async () => {
    const f = await fixture();
    const modern = await f.viewer(false, false, true);
    const legacy = await f.viewer();
    const phone = await f.phone();
    await f.state();
    for (let sequence = 1; sequence <= 12; sequence++) {
      phone.socket.send(f.frame(sequence, sequence === 1));
      await phone.received(() => phone.json().length === sequence);
      f.advance(33);
    }
    await modern.roundTrip();
    await legacy.roundTrip();
    expect(modern.json().find((message) => message.state === "live")).toMatchObject({
      displayWindow: 1,
    });
    expect(legacy.json().every((message) => message.displayWindow === undefined)).toBe(true);
    expect(modern.media()).toHaveLength(12);
    expect(legacy.media()).toHaveLength(4);
    // Acknowledgement includes the shaped round trip, not decoder output order.
    modern.send({ type: "display.ack", sequence: 1 });
    await modern.roundTrip();
    f.advance(1000);
    phone.socket.send(f.frame(13));
    await phone.received(() => phone.json().length === 13);
    await modern.roundTrip();
    expect(modern.media()).toHaveLength(12);
    modern.send({ type: "display.ack", sequence: 12 });
    await modern.roundTrip();
    phone.socket.send(f.frame(14, true));
    await phone.received(() => phone.json().length === 14);
    await modern.roundTrip();
    expect(modern.media().at(-1)?.header).toMatchObject({ sequence: 14, key: true });
  });

  it("expires a fast ACK baseline when the connection becomes slower", async () => {
    const f = await fixture();
    const viewer = await f.viewer(false, false, true);
    const phone = await f.phone();
    await f.state();
    const send = async (sequence: number) => {
      phone.socket.send(f.frame(sequence, sequence === 1));
      await phone.received(() => phone.json().length === sequence);
    };
    await send(1);
    f.advance(20);
    viewer.send({ type: "display.ack", sequence: 1 });
    await viewer.roundTrip();
    f.advance(10_001);
    await send(2);
    f.advance(600);
    viewer.send({ type: "display.ack", sequence: 2 });
    await viewer.roundTrip();
    await send(3);
    f.advance(600);
    await send(4);
    await viewer.roundTrip();
    expect(viewer.media()).toHaveLength(4);
    f.advance(300);
    await send(5);
    await viewer.roundTrip();
    expect(viewer.media()).toHaveLength(4);
  });

  it.each([6, 600_000])(
    "bounds negotiated viewer frame metadata and bytes (%i bytes)",
    async (size) => {
      const f = await fixture();
      const viewer = await f.viewer(false, false, true);
      const phone = await f.phone();
      await f.state();
      const limit = size === 6 ? 60 : 1;
      for (let sequence = 1; sequence <= limit + 1; sequence++) {
        phone.socket.send(f.frame(sequence, sequence === 1, 1, new Uint8Array(size).fill(1)));
        await phone.received(() => phone.json().length === sequence);
      }
      await viewer.roundTrip();
      expect(viewer.media()).toHaveLength(limit);
    },
  );

  it("enforces independent frame credit and closes viewers that stay over budget", async () => {
    const f = await fixture();
    const slow = await f.viewer();
    const fast = await f.viewer();
    const phone = await f.phone();
    await f.state();
    f.advance(500);
    for (let sequence = 1; sequence <= 5; sequence++) {
      phone.socket.send(f.frame(sequence, sequence === 1));
      await until(() => phone.json().length === sequence);
      fast.send({ type: "display.ack", sequence });
      await delay(5);
    }
    expect(slow.media()).toHaveLength(4);
    expect(fast.media()).toHaveLength(5);
    expect(f.sent.filter((m) => m.type === "host.integrations.display.refresh")).toHaveLength(0);
    slow.send({ type: "display.ack", sequence: 4 });
    phone.socket.send(f.frame(6));
    await until(() => phone.json().length === 6);
    await until(() => slow.media().length === 9);
    phone.socket.send(f.frame(7, true));
    for (let sequence = 8; sequence <= 11; sequence++) phone.socket.send(f.frame(sequence));
    await until(() => phone.json().length === 11);
    f.advance(10_001);
    f.hub.sweep();
    expect(await slow.closed).toBe(1013);
  });
  it("refreshes an expensive recovery without replaying old motion or holding back a fast viewer", async () => {
    const f = await fixture();
    const slow = await f.viewer();
    const fast = await f.viewer();
    const phone = await f.phone();
    await f.state();
    const payload = new Uint8Array(100_000);
    for (let sequence = 1; sequence <= 5; sequence++) {
      phone.socket.send(f.frame(sequence, sequence === 1, 1, payload));
      await fast.received(() => fast.media().length === sequence);
      fast.send({ type: "display.ack", sequence });
      await fast.roundTrip();
    }
    await slow.roundTrip();
    expect(slow.media()).toHaveLength(4);
    f.advance(800);
    // Four delivered frames took 800ms. Replaying the five-frame GOP would
    // consume another second before showing the current picture.
    for (let sequence = 1; sequence <= 4; sequence++) slow.send({ type: "display.ack", sequence });
    await slow.roundTrip();
    expect(slow.media()).toHaveLength(4);
    expect(f.sent.filter((m) => m.type === "host.integrations.display.refresh")).toHaveLength(1);
    phone.socket.send(f.frame(6, false, 1, payload));
    await fast.received(() => fast.media().length === 6);
    await slow.roundTrip();
    expect(slow.media()).toHaveLength(4);
    phone.socket.send(f.frame(7, true, 1, payload));
    await slow.received(() => slow.media().length === 5);
    await fast.received(() => fast.media().length === 7);
    expect(slow.media().at(-1)?.header).toMatchObject({ sequence: 7, key: true });
    expect(fast.media().map((frame) => frame.header.sequence)).toEqual([1, 2, 3, 4, 5, 6, 7]);
  });

  it("keeps a complete static keyframe usable even after slow recovery", async () => {
    const f = await fixture();
    const viewer = await f.viewer();
    const phone = await f.phone();
    await f.state();
    for (let sequence = 1; sequence <= 5; sequence++)
      phone.socket.send(f.frame(sequence, sequence === 1, 1, new Uint8Array(100_000)));
    await phone.received(() => phone.json().length === 5);
    await viewer.roundTrip();
    f.advance(800);
    viewer.send({ type: "display.ack", sequence: 4 });
    await viewer.roundTrip();
    expect(viewer.media()).toHaveLength(4);
    phone.socket.send(f.frame(6, true, 1, new Uint8Array(400_000)));
    await viewer.received(() => viewer.media().length === 5);
    viewer.send({ type: "display.ack", sequence: 6 });
    await viewer.roundTrip();
    // Its capture time is old, but a static picture is still current. A decoder
    // reset must reuse it instead of continually requesting the same large key.
    f.advance(1_000);
    viewer.send({ type: "display.keyframe" });
    await viewer.received(() => viewer.media().length === 6);
    expect(viewer.media().at(-1)?.header).toMatchObject({ sequence: 6, key: true });
    expect(f.sent.filter((m) => m.type === "host.integrations.display.refresh")).toHaveLength(1);
  });
  it("coalesces expensive recoveries across viewers without delaying a decoder reset", async () => {
    const f = await fixture();
    const a = await f.viewer();
    const b = await f.viewer();
    const phone = await f.phone();
    await f.state();
    for (let sequence = 1; sequence <= 5; sequence++)
      phone.socket.send(f.frame(sequence, sequence === 1, 1, new Uint8Array(100_000)));
    await phone.received(() => phone.json().length === 5);
    await a.roundTrip();
    await b.roundTrip();
    const refreshes = () => f.sent.filter((m) => m.type === "host.integrations.display.refresh");
    f.advance(800);
    a.send({ type: "display.ack", sequence: 4 });
    await a.roundTrip();
    expect(refreshes()).toHaveLength(1);
    f.advance(800);
    b.send({ type: "display.ack", sequence: 4 });
    await b.roundTrip();
    f.hub.sweep();
    expect(refreshes()).toHaveLength(1);
    // A decoder error has its existing shorter recovery deadline; congestion
    // recovery must not hold that urgent request behind the two-second budget.
    b.send({ type: "display.keyframe" });
    await b.roundTrip();
    expect(refreshes()).toHaveLength(2);
    phone.socket.send(f.frame(6, true));
    await a.received(() => a.media().length === 5);
    await b.received(() => b.media().length === 5);
    f.advance(2_000);
    f.hub.sweep();
    expect(refreshes()).toHaveLength(2);
  });
  it("expires a slow delivery estimate instead of retaining it across network changes", async () => {
    const f = await fixture();
    const viewer = await f.viewer();
    const phone = await f.phone();
    await f.state();
    for (let sequence = 1; sequence <= 5; sequence++)
      phone.socket.send(f.frame(sequence, sequence === 1, 1, new Uint8Array(20_000)));
    await phone.received(() => phone.json().length === 5);
    await viewer.roundTrip();
    f.advance(800);
    viewer.send({ type: "display.ack", sequence: 4 });
    await viewer.roundTrip();
    expect(viewer.media()).toHaveLength(4);
    f.advance(5_001);
    viewer.send({ type: "display.keyframe" });
    await viewer.received(() => viewer.media().length === 9);
    expect(
      viewer
        .media()
        .slice(4)
        .map((frame) => frame.header.sequence),
    ).toEqual([1, 2, 3, 4, 5]);
    expect(f.sent.filter((m) => m.type === "host.integrations.display.refresh")).toHaveLength(1);
  });
  it("enforces byte credit and ignores unknown or duplicate acknowledgements", async () => {
    const f = await fixture();
    const viewer = await f.viewer();
    const phone = await f.phone();
    await f.state();
    phone.socket.send(f.frame(1, true, 1, new Uint8Array(700_000)));
    phone.socket.send(f.frame(2, false, 1, new Uint8Array(700_000)));
    await phone.received(() => phone.json().length >= 2);
    await viewer.roundTrip();
    expect(viewer.media()).toHaveLength(1);
    viewer.send({ type: "display.ack", sequence: 999 });
    viewer.send({ type: "display.ack", sequence: 2 });
    await viewer.roundTrip();
    expect(viewer.socket.readyState).toBe(WebSocket.OPEN);
    expect(viewer.media()).toHaveLength(1);
    viewer.send({ type: "display.ack", sequence: 1 });
    await viewer.received(() => viewer.media().length >= 2);
    viewer.send({ type: "display.ack", sequence: 1 });
    await viewer.received(() => viewer.media().length >= 3);
    // Replay sent 1 then 2; another ack for 1 is now a duplicate.
    viewer.send({ type: "display.ack", sequence: 1 });
    phone.socket.send(f.frame(3, false, 1, new Uint8Array(700_000)));
    await phone.received(() => phone.json().length >= 3);
    await viewer.roundTrip();
    expect(viewer.media()).toHaveLength(3);
  });
  it("waits for a new generation key and drops protected frames", async () => {
    const f = await fixture();
    const viewer = await f.viewer();
    const phone = await f.phone();
    await f.state();
    phone.socket.send(f.frame(1, true));
    await until(() => viewer.media().length === 1);
    await f.state("protected");
    phone.socket.send(f.frame(2));
    await until(() => phone.json().length === 2);
    await f.state("live", 2);
    phone.socket.send(f.frame(3, false, 2));
    phone.socket.send(f.frame(4, true, 2));
    await until(() => viewer.media().length === 2);
    expect(viewer.media().map((m) => m.header.sequence)).toEqual([1, 4]);
  });
  it("cancels demand grace on rejoin and stops at the grace boundary", async () => {
    vi.useFakeTimers();
    const f = await fixture();
    const viewer = await f.viewer();
    const phone = await f.phone();
    const advance = async (ms: number) => {
      f.advance(ms);
      await vi.advanceTimersByTimeAsync(ms);
    };
    const stops = () => f.sent.filter((m) => m.type === "host.integrations.display.stop");
    viewer.socket.close();
    await viewer.closed;
    await until(() => f.serverViewers.every((socket) => socket.readyState === WebSocket.CLOSED));
    await advance(4_000);
    expect(stops()).toHaveLength(0);
    const joined = await f.viewer();
    await advance(2_000);
    expect(stops()).toHaveLength(0);
    joined.socket.close();
    await joined.closed;
    await until(() => f.serverViewers.every((socket) => socket.readyState === WebSocket.CLOSED));
    await advance(4_999);
    expect(stops()).toHaveLength(0);
    await advance(1);
    expect(stops()).toHaveLength(1);
    expect(await phone.closed).toBe(1000);
  });
  it("fences pre-shield frames across zero viewers, resumes modern producers, and recycles legacy ones", async () => {
    vi.useFakeTimers();
    const f = await fixture();
    const first = await f.viewer();
    const phone = await f.phone();
    await f.state("live", 1);
    phone.socket.send(f.frame(1, true, 1));
    await until(() => first.media().length === 1);

    // Last viewer leaves: Host sends empty demand, drops & ACKs 0-viewer frames, keeps the
    // generation fence intact, and reports "warming" (never a synthetic privacy shield).
    first.socket.close();
    await first.closed;
    await until(() => f.serverViewers.every((socket) => socket.readyState === WebSocket.CLOSED));
    phone.socket.send(f.frame(2, false, 1));
    await until(() => phone.json().length === 2);

    // Rejoin before a delayed privacy shield arrives: an in-flight gen-1 keyframe must be dropped.
    const rejoined = await f.viewer();
    await until(() => rejoined.json().some((m) => m.type === "display.state"));
    expect(rejoined.json()[0]).toMatchObject({
      type: "display.state",
      state: "warming",
      generation: 1,
    });
    phone.socket.send(f.frame(3, true, 1));
    await until(() => phone.json().length === 3);
    expect(rejoined.media()).toEqual([]);
    expect(rejoined.json().some((m) => m.type === "display.state" && m.state === "protected")).toBe(
      false,
    );

    // Delayed gen-2 privacy shield arrives, then gen-3 resume delivers media cleanly.
    await f.state("protected", 2, "locked-screen");
    await until(() =>
      rejoined.json().some((m) => m.type === "display.state" && m.reason === "locked-screen"),
    );
    phone.socket.send(f.frame(4, true, 3));
    await until(() => rejoined.media().length === 1);
    expect(rejoined.media()[0]?.header).toMatchObject({ generation: 3, sequence: 4, key: true });

    // Modern demand-pausing producer: protected/paused gen 4 -> gen 5 keyframe -> live.
    rejoined.socket.close();
    await rejoined.closed;
    await until(() => f.serverViewers.every((socket) => socket.readyState === WebSocket.CLOSED));
    await f.state("protected", 4, "paused");
    const third = await f.viewer();
    await until(() => third.json().some((m) => m.type === "display.state"));
    expect(third.json()[0]).toMatchObject({
      type: "display.state",
      state: "protected",
      reason: "paused",
      generation: 4,
    });
    phone.socket.send(f.frame(5, true, 5));
    await until(() => third.media().length === 1);
    expect(third.media()[0]?.header).toMatchObject({ generation: 5, sequence: 5, key: true });

    // Legacy producer that ignores demand and never bumps past gen 5: Host cleanly recycles
    // the stream with 1013 at the resume deadline so the viewer opens a fresh stream instead of wedging.
    third.socket.close();
    await third.closed;
    await until(() => f.serverViewers.every((socket) => socket.readyState === WebSocket.CLOSED));
    const fourth = await f.viewer();
    await until(() => fourth.json().some((m) => m.type === "display.state"));
    expect(fourth.json()[0]).toMatchObject({
      type: "display.state",
      state: "warming",
      generation: 5,
    });
    f.advance(2_000);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await fourth.closed).toBe(1013);
  });
  it("services coalesced refresh while a rejoining viewer is waiting in warming", async () => {
    vi.useFakeTimers();
    const f = await fixture();
    const first = await f.viewer();
    await f.phone();
    await f.state("live", 1);

    // Join a second viewer before any cached frame exists so the 500ms refresh coalescing window starts.
    const second = await f.viewer();
    const refreshes = () => f.sent.filter((m) => m.type === "host.integrations.display.refresh");
    expect(refreshes()).toHaveLength(1);
    first.socket.close();
    second.socket.close();
    await Promise.all([first.closed, second.closed]);
    await until(() => f.serverViewers.every((socket) => socket.readyState === WebSocket.CLOSED));

    // Rejoin 100ms later (inside the 500ms coalescing window) while the stream is warming.
    f.advance(100);
    await vi.advanceTimersByTimeAsync(100);
    const rejoined = await f.viewer();
    await until(() => rejoined.json().some((m) => m.type === "display.state"));
    expect(rejoined.json()[0]).toMatchObject({ state: "warming", generation: 1 });
    expect(refreshes()).toHaveLength(1);

    // Sweep must deliver the pending refresh at the 500ms coalescing boundary even in warming.
    f.advance(400);
    await vi.advanceTimersByTimeAsync(400);
    expect(refreshes()).toHaveLength(2);
  });
  it("preserves a phone-declared privacy shield across zero viewers and keeps withholding its generation", async () => {
    const f = await fixture();
    const first = await f.viewer();
    const phone = await f.phone();
    await f.state("live", 1);
    phone.socket.send(f.frame(1, true, 1));
    await until(() => first.media().length === 1);
    await f.state("protected", 1, "locked-screen");
    first.socket.close();
    await first.closed;
    await until(() => f.serverViewers.every((socket) => socket.readyState === WebSocket.CLOSED));

    const rejoined = await f.viewer();
    await until(() => rejoined.json().some((m) => m.type === "display.state"));
    expect(rejoined.json()[0]).toMatchObject({
      type: "display.state",
      state: "protected",
      reason: "locked-screen",
      generation: 1,
    });
    // Late frames from the withheld generation 1 must still be dropped.
    phone.socket.send(f.frame(2, true, 1));
    await until(() => phone.json().length === 2);
    expect(rejoined.media()).toEqual([]);
    // Only generation 2 resumes media delivery.
    phone.socket.send(f.frame(3, true, 2));
    await until(() => rejoined.media().length === 1);
    expect(rejoined.media()[0]?.header).toMatchObject({ generation: 2, sequence: 3, key: true });
  });
  it.each(["protected", "generation", "session"] as const)(
    "does not renew dropped input after %s",
    async (cause) => {
      const f = await fixture();
      const viewer = await f.viewer();
      await f.phone();
      await f.state();
      if (cause === "session") f.end();
      if (cause === "protected" || cause === "generation")
        await f.state(cause === "protected" ? "protected" : "live", cause === "generation" ? 2 : 1);
      if (viewer.socket.readyState === WebSocket.OPEN)
        viewer.send({
          type: "display.input",
          geometry: 1,
          sequence: 1,
          events: [{ kind: "nav", to: "home" }],
        });
      await delay(30);
      expect(f.activity()).toBe(0);
      expect(f.sent.filter((m) => m.type === "host.integrations.display.input")).toEqual([]);
    },
  );
  it("forwards 160 ordered inputs with interleaved acks while authorization is blocked", async () => {
    const f = await fixture();
    const viewer = await f.viewer();
    const phone = await f.phone();
    await f.state();
    for (let sequence = 1; sequence <= 4; sequence++)
      phone.socket.send(f.frame(sequence, sequence === 1));
    await until(() => viewer.media().length === 4);
    const checks = f.authorizationChecks();
    const resume = f.pauseAuthorization();
    try {
      for (let sequence = 1; sequence <= 160; sequence++) {
        viewer.send({
          type: "display.input",
          geometry: 1,
          sequence,
          events: [{ kind: "pointer", phase: "move", x: 0.5, y: 0.5, t: sequence }],
        });
        if (sequence % 40 === 0) viewer.send({ type: "display.ack", sequence: sequence / 40 });
      }
      await until(
        () => f.sent.filter((m) => m.type === "host.integrations.display.input").length === 160,
      );
      phone.socket.send(f.frame(5));
      await until(() => viewer.media().length === 5);
      expect(
        f.sent.filter((m) => m.type === "host.integrations.display.input").map((m) => m.sequence),
      ).toEqual(Array.from({ length: 160 }, (_, index) => index));
      expect(f.activity()).toBe(160);
      expect(f.authorizationChecks()).toBe(checks);
      expect(viewer.socket.readyState).toBe(WebSocket.OPEN);
    } finally {
      resume();
    }
  });
  it("tells viewers a session ended before closing them for good", async () => {
    const f = await fixture();
    const viewer = await f.viewer();
    const phone = await f.phone();
    await f.state();
    phone.socket.send(f.frame(1, true));
    await until(() => viewer.media().length === 1);
    // Pause's session end can reach the Host before the phone's own final state.
    f.hub.endSession(f.sessionId);
    expect(await viewer.closed).toBe(1000);
    expect(viewer.json().at(-1)).toMatchObject({
      type: "display.state",
      state: "stopped",
      reason: "session-ended",
      generation: 1,
    });
  });
  it("publishes a generation's key that arrives before its control-socket state", async () => {
    const f = await fixture();
    const viewer = await f.viewer();
    const phone = await f.phone();
    phone.socket.send(f.frame(1, true));
    await until(() => viewer.media().length === 1);
    expect(viewer.json().at(-1)).toMatchObject({ state: "live", generation: 1 });
    const states = viewer.json().length;
    // The phone's own announcement arrives later and changes nothing.
    await f.state("live", 1);
    await delay(20);
    expect(viewer.json()).toHaveLength(states);
    expect(f.sent.filter((m) => m.type === "host.integrations.display.refresh")).toHaveLength(0);
  });
  it("ignores late starting after media without losing deltas or cached late joins", async () => {
    const f = await fixture();
    const viewer = await f.viewer();
    const phone = await f.phone();
    phone.socket.send(f.frame(1, true));
    await until(() => viewer.media().length === 1);
    const states = viewer.json().length;
    await f.state("starting", 1);
    phone.socket.send(f.frame(2));
    await until(() => phone.json().length === 2);
    await delay(20);
    expect(viewer.json()).toHaveLength(states);
    expect(viewer.json().at(-1)).toMatchObject({ state: "live", generation: 1 });
    expect(viewer.media().map((m) => m.header.sequence)).toEqual([1, 2]);
    const joined = await f.viewer();
    await until(() => joined.media().length === 2);
    expect(joined.json()[0]).toMatchObject({ state: "live", generation: 1, replayThrough: 2 });
    expect(joined.media()).toEqual(viewer.media());
  });
  it("honors starting before the first media and before the next generation's media", async () => {
    const f = await fixture();
    const viewer = await f.viewer();
    const phone = await f.phone();
    await f.state("starting", 1);
    await until(() => viewer.json().some((m) => m.state === "starting" && m.generation === 1));
    phone.socket.send(f.frame(1, true));
    await until(() => viewer.media().length === 1);
    await f.state("starting", 2);
    const joined = await f.viewer();
    await until(() => joined.json().length === 1);
    expect(joined.json()[0]).toMatchObject({ state: "starting", generation: 2 });
    expect(joined.media()).toEqual([]);
    phone.socket.send(f.frame(2));
    phone.socket.send(f.frame(3, false, 2));
    await until(() => phone.json().length === 3);
    expect(viewer.media()).toHaveLength(1);
    expect(joined.media()).toEqual([]);
    phone.socket.send(f.frame(4, true, 2));
    await until(() => joined.media().length === 1 && viewer.media().length === 2);
    expect(joined.media()[0]?.header).toMatchObject({ generation: 2, sequence: 4, key: true });
  });
  it("withholds a protected generation's media that arrives after its protected state", async () => {
    const f = await fixture();
    const viewer = await f.viewer();
    const phone = await f.phone();
    await f.state();
    phone.socket.send(f.frame(1, true));
    await until(() => viewer.media().length === 1);
    await f.state("protected", 1);
    phone.socket.send(f.frame(2));
    phone.socket.send(f.frame(3, true));
    await until(() => phone.json().length === 3);
    expect(viewer.media()).toHaveLength(1);
    // The lift resumes in a new generation, whose key needs no announcement.
    phone.socket.send(f.frame(4, true, 2));
    await until(() => viewer.media().length === 2);
    expect(viewer.media()[1]?.header).toMatchObject({ generation: 2, key: true });
  });
  it("coalesces deferred refresh and cancels it when a key satisfies every waiter", async () => {
    vi.useFakeTimers();
    const f = await fixture();
    await f.viewer();
    const phone = await f.phone();
    await f.state();
    const b = await f.viewer();
    await f.viewer();
    const refreshes = () => f.sent.filter((m) => m.type === "host.integrations.display.refresh");
    expect(refreshes()).toHaveLength(1);
    f.advance(499);
    await vi.advanceTimersByTimeAsync(499);
    expect(refreshes()).toHaveLength(1);
    f.advance(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(refreshes()).toHaveLength(2);
    await f.viewer();
    phone.socket.send(f.frame(1, true));
    await until(() => b.media().length === 1);
    f.advance(500);
    await vi.advanceTimersByTimeAsync(500);
    expect(refreshes()).toHaveLength(2);
  });
  it.each(["fence", "lease"] as const)(
    "closes sockets and refuses commands after %s loss",
    async (cause) => {
      const f = await fixture();
      const viewer = await f.viewer();
      const phone = await f.phone();
      const changed = {
        ...f.stream,
        ...(cause === "fence"
          ? { fence: { ...f.fence, connectionGeneration: 2 } }
          : { streamLeaseExpiresAt: new Date(Date.now() - 1).toISOString() }),
      };
      f.apps.renew(f.peer, changed);
      const count = f.sent.length;
      const sent = await f.apps.sendDisplay(f.fence, {
        ...f.fence,
        type: "host.integrations.display.refresh",
        display: "main",
        streamId: f.start().streamId,
      });
      expect(sent).toBe(false);
      f.hub.sweep();
      expect(await viewer.closed).toBe(1013);
      await phone.closed;
      expect(f.sent).toHaveLength(count);
    },
  );
  it("burns a stale ticket even when claim fails and refuses expired data upgrades", async () => {
    const f = await fixture();
    await f.viewer();
    f.apps.renew(f.peer, { ...f.stream, fence: { ...f.fence, connectionGeneration: 2 } });
    await expect(
      f.connect("/internal/v1/computer-use/display", f.start().dataTicket),
    ).rejects.toThrow(/403/);
    expect(() => f.authenticator.verifyDisplayDataTicket(f.start().dataTicket)).toThrow(
      /already used/,
    );
    const g = await fixture();
    await g.viewer();
    g.advance(60_000);
    await expect(
      g.connect("/internal/v1/computer-use/display", g.start().dataTicket),
    ).rejects.toThrow(/401/);
  });
  it.each(["invalid-json", "unknown-field", "binary", "oversize"])(
    "rejects %s viewer commands",
    async (kind) => {
      const f = await fixture();
      const viewer = await f.viewer();
      if (kind === "invalid-json") viewer.socket.send("{");
      if (kind === "unknown-field")
        viewer.send({ type: "display.control", action: "acquire", extra: true });
      if (kind === "binary") viewer.socket.send(new Uint8Array([1]));
      if (kind === "oversize") viewer.socket.send("x".repeat(256 * 1_024 + 1));
      expect(await viewer.closed).toBe(kind === "oversize" ? 1009 : 4002);
      expect(f.sent.filter((m) => m.type === "host.integrations.display.input")).toEqual([]);
    },
  );
  it("refuses an upgrade whose owner authorization resolves after Host shutdown", async () => {
    const f = await fixture();
    const resume = f.pauseAuthorization();
    const connecting = f.viewer();
    const refused = expect(connecting).rejects.toThrow(/403/);
    await until(() => f.authorizationChecks() === 1);
    f.hub.close();
    resume();
    await refused;
    expect(f.sent).toEqual([]);
  });
  it.each(["session", "detach", "shutdown", "failed", "stopped"] as const)(
    "tears down viewers and data on %s",
    async (cause) => {
      const f = await fixture();
      const viewer = await f.viewer();
      const phone = await f.phone();
      await f.state();
      viewer.send({
        type: "display.input",
        geometry: 1,
        sequence: 0,
        events: [{ kind: "pointer", phase: "down", x: 0.5, y: 0.5, t: 0 }],
      });
      await viewer.roundTrip();
      if (cause === "session") f.end();
      if (cause === "detach") f.apps.detach(f.peer, "transport-disconnected");
      if (cause === "shutdown") await f.app.close();
      if (cause === "failed" || cause === "stopped") await f.state(cause);
      expect(await viewer.closed).toBe(cause === "shutdown" ? 1001 : 1000);
      await phone.closed;
      if (cause !== "detach") {
        expect(f.sent.slice(-2)).toMatchObject([
          {
            type: "host.integrations.display.input-reset",
          },
          { type: "host.integrations.display.stop" },
        ]);
      }
    },
  );
  it.each(["text", "malformed", "wrong-stream", "sequence", "oversize"])(
    "rejects %s media without affecting the integrations peer",
    async (kind) => {
      const f = await fixture();
      const viewer = await f.viewer();
      const phone = await f.phone();
      await f.state();
      if (kind === "text") phone.socket.send("{}");
      if (kind === "malformed") phone.socket.send(new Uint8Array([0, 0, 255, 255, 1]));
      if (kind === "wrong-stream")
        phone.socket.send(
          encodeDisplayMediaFrame(
            {
              streamId: DisplayStreamIdSchema.parse(`dsp_${randomUUID()}`),
              generation: 1,
              sequence: 1,
              key: true,
              codec: "avc1.42E01E",
              ptsUs: 0,
              width: 360,
              height: 640,
            },
            new Uint8Array([1]),
          ),
        );
      if (kind === "sequence") {
        phone.socket.send(f.frame(1, true));
        phone.socket.send(f.frame(1));
      }
      if (kind === "oversize")
        phone.socket.send(new Uint8Array(4 * 1_024 * 1_024 + 16 * 1_024 + 5));
      expect(await phone.closed).toBe(kind === "oversize" ? 1009 : 4002);
      expect(await viewer.closed).toBe(1013);
      expect(f.apps.attached(f.runnerId)).toBe(true);
    },
  );
});

describe("Mac window control over authenticated display sockets", () => {
  const lastState = (viewer: { json: () => Record<string, unknown>[] }) =>
    viewer
      .json()
      .filter((m) => m.type === "display.state")
      .at(-1);
  const pictureOrCapture = (m: HostIntegrationsOperation) =>
    m.type === "host.integrations.display.start" ||
    m.type === "host.integrations.display.demand" ||
    m.type === "host.integrations.display.refresh" ||
    m.type === "host.integrations.display.stop";

  it("never starts, demands, refreshes or stops a capture and sends no picture", async () => {
    const f = await fixture(true, { mac: true });
    const owner = await f.macViewer(true, false, true);
    const watch = await f.viewer();
    await until(() => lastState(owner) !== undefined && lastState(watch) !== undefined);
    expect(f.resolves).toHaveLength(2);
    expect(f.resolves).toEqual(
      expect.arrayContaining([f.macSource, { kind: "task-session", sessionId: f.sessionId }]),
    );
    expect(lastState(owner)).toMatchObject({ state: "starting", generation: 0 });
    for (const message of [
      { type: "display.viewport", maxLongSide: 640 },
      { type: "display.keyframe" },
      { type: "display.ack", sequence: 0 },
    ])
      owner.send(message);
    await owner.roundTrip();
    f.capture(7);
    await until(() => lastState(owner)?.state === "live" && lastState(watch)?.state === "live");
    expect(lastState(owner)).toMatchObject({ generation: 7, sharedInput: 1, editingVersion: 1 });
    expect(lastState(watch)).toMatchObject({ generation: 7 });
    expect(lastState(watch)?.sharedInput).toBeUndefined();
    owner.send({ type: "display.keyframe" });
    owner.send({ type: "display.viewport", maxLongSide: 320 });
    await owner.roundTrip();
    owner.socket.close();
    watch.socket.close();
    await Promise.all([owner.closed, watch.closed]);
    f.hub.sweep();
    expect(f.sent.filter(pictureOrCapture)).toEqual([]);
    expect([...owner.media(), ...watch.media()]).toEqual([]);
    expect(f.sent.some((m) => m.type === "host.integrations.display.resolve")).toBe(false);
  });

  it("forwards input to the live capture's stream at the generation of its picture", async () => {
    const f = await fixture(true, { mac: true });
    const viewer = await f.macViewer(true);
    const streamId = f.capture(5);
    await until(() => lastState(viewer)?.state === "live");
    viewer.send({
      type: "display.input",
      geometry: 5,
      sequence: 1,
      events: [{ kind: "text", insert: "a" }],
    });
    await viewer.roundTrip();
    expect(f.sent.filter((m) => m.type === "host.integrations.mac-owner.input")).toMatchObject([
      { streamId, geometry: 5, sequence: 0, source: f.macSource },
    ]);
    await f.macEvent({ type: "display.input.result", sequence: 0, outcome: "dispatched" });
    await viewer.roundTrip();
    expect(viewer.json()).toContainEqual({
      type: "display.input.result",
      sequence: 1,
      outcome: "dispatched",
    });
  });

  it("answers input at another generation stale and keeps the socket open", async () => {
    const f = await fixture(true, { mac: true });
    const viewer = await f.macViewer(true);
    f.capture(5);
    await until(() => lastState(viewer)?.state === "live");
    const text = (sequence: number, geometry: number) =>
      viewer.send({
        type: "display.input",
        geometry,
        sequence,
        events: [{ kind: "text", insert: "a" }],
      });
    text(1, 4);
    await viewer.roundTrip();
    expect(viewer.json()).toContainEqual({
      type: "display.input.result",
      sequence: 1,
      outcome: "stale",
      reason: "stale",
    });
    // A resize is a new generation of the same capture: viewers hear it, old input is stale.
    const streamId = f.capture(6);
    await until(() => lastState(viewer)?.generation === 6);
    expect(lastState(viewer)).toMatchObject({ state: "live", sharedInput: 1 });
    text(2, 5);
    text(3, 6);
    await viewer.roundTrip();
    expect(viewer.json()).toContainEqual({
      type: "display.input.result",
      sequence: 2,
      outcome: "stale",
      reason: "stale",
    });
    expect(f.sent.filter((m) => m.type === "host.integrations.mac-owner.input")).toMatchObject([
      { streamId, geometry: 6 },
    ]);
    expect(viewer.socket.readyState).toBe(WebSocket.OPEN);
  });

  it("refuses input while no capture is live and keeps the socket open", async () => {
    const f = await fixture(true, { mac: true });
    const viewer = await f.macViewer(true);
    await viewer.roundTrip();
    viewer.send({
      type: "display.input",
      geometry: 1,
      sequence: 1,
      events: [{ kind: "text", insert: "a" }],
    });
    // A capture with no picture yet takes no input either.
    f.capture(null);
    await viewer.roundTrip();
    viewer.send({
      type: "display.input",
      geometry: 1,
      sequence: 2,
      events: [{ kind: "text", insert: "b" }],
    });
    await viewer.roundTrip();
    expect(viewer.json().filter((m) => m.type === "display.input.result")).toEqual([
      { type: "display.input.result", sequence: 1, outcome: "refused", reason: "unavailable" },
      { type: "display.input.result", sequence: 2, outcome: "refused", reason: "unavailable" },
    ]);
    expect(lastState(viewer)).toMatchObject({ state: "starting" });
    expect(f.sent.some((m) => m.type === "host.integrations.mac-owner.input")).toBe(false);
    expect(viewer.socket.readyState).toBe(WebSocket.OPEN);
  });

  it("refuses input for a source the live capture does not serve", async () => {
    const f = await fixture(true, { mac: true });
    const viewer = await f.macViewer(true);
    f.capture(1, { sources: [{ kind: "task-session", sessionId: f.sessionId }] });
    await until(() => lastState(viewer)?.state === "live");
    viewer.send({
      type: "display.input",
      geometry: 1,
      sequence: 1,
      events: [{ kind: "text", insert: "a" }],
    });
    await viewer.roundTrip();
    expect(viewer.json()).toContainEqual({
      type: "display.input.result",
      sequence: 1,
      outcome: "refused",
      reason: "unavailable",
    });
    expect(f.sent.some((m) => m.type === "host.integrations.mac-owner.input")).toBe(false);
  });

  it("releases held input to the ended capture and addresses the next capture afresh", async () => {
    const f = await fixture(true, { mac: true });
    const viewer = await f.macViewer(true);
    const first = f.capture(3);
    await until(() => lastState(viewer)?.state === "live");
    const down = { kind: "mouse", phase: "down", button: "left", modifiers: [], x: 0.5, y: 0.5 };
    viewer.send({ type: "display.input", geometry: 3, sequence: 1, events: [down] });
    await viewer.roundTrip();
    f.endCapture();
    await until(() => lastState(viewer)?.state === "starting");
    expect(f.sent.filter((m) => m.type === "host.integrations.mac-owner.input-reset")).toEqual([
      expect.objectContaining({ streamId: first, source: f.macSource }),
    ]);
    expect(viewer.socket.readyState).toBe(WebSocket.OPEN);
    const second = f.capture(4, { restart: true });
    await until(() => lastState(viewer)?.generation === 4);
    viewer.send({ type: "display.input", geometry: 4, sequence: 2, events: [down] });
    await viewer.roundTrip();
    expect(
      f.sent.filter((m) => m.type === "host.integrations.mac-owner.input").map((m) => m.streamId),
    ).toEqual([first, second]);
  });

  it("releases held input when the capture's generation changes", async () => {
    const f = await fixture(true, { mac: true });
    const viewer = await f.macViewer(true);
    const streamId = f.capture(1);
    await until(() => lastState(viewer)?.state === "live");
    const shift = { kind: "key", code: "ShiftLeft", key: "Shift" };
    viewer.send({
      type: "display.input",
      geometry: 1,
      sequence: 1,
      events: [{ ...shift, action: "down", modifiers: ["shift"] }],
    });
    await viewer.roundTrip();
    f.capture(2);
    await until(() => lastState(viewer)?.generation === 2);
    expect(f.sent.filter((m) => m.type === "host.integrations.mac-owner.input-reset")).toEqual([
      expect.objectContaining({ streamId, source: f.macSource }),
    ]);
  });

  it("takes no input while its capture has no current picture, then goes live at the newer one", async () => {
    const f = await fixture(true, { mac: true });
    const viewer = await f.macViewer(true);
    f.capture(2);
    await until(() => lastState(viewer)?.state === "live");
    // Protected (say, minimized): the capture keeps its stream but has no current picture.
    f.capture(null);
    await until(() => lastState(viewer)?.state === "starting");
    viewer.send({
      type: "display.input",
      geometry: 2,
      sequence: 1,
      events: [{ kind: "text", insert: "a" }],
    });
    await viewer.roundTrip();
    expect(viewer.json()).toContainEqual({
      type: "display.input.result",
      sequence: 1,
      outcome: "refused",
      reason: "unavailable",
    });
    f.capture(3);
    await until(() => lastState(viewer)?.state === "live");
    expect(lastState(viewer)).toMatchObject({ generation: 3 });
    // The capture ends: the media plane tells viewers why; control waits for the next one.
    f.endCapture();
    await until(() => lastState(viewer)?.state === "starting");
    expect(viewer.socket.readyState).toBe(WebSocket.OPEN);
  });

  it("tells a viewer its window is unavailable when its source resolves to no target", async () => {
    const f = await fixture(true, { mac: true });
    f.setResolvable(false);
    const viewer = await f.macViewer(true);
    expect(await viewer.closed).toBe(1000);
    expect(lastState(viewer)).toMatchObject({ state: "failed", reason: "target-unavailable" });
  });

  it("keeps a task-session viewer of a Mac window control-only without input", async () => {
    const f = await fixture(true, { mac: true });
    const watch = await f.viewer(true);
    f.capture(1, { sources: [{ kind: "task-session", sessionId: f.sessionId }] });
    await until(() => lastState(watch)?.state === "live");
    expect(lastState(watch)?.sharedInput).toBeUndefined();
    watch.send({
      type: "display.input",
      geometry: 1,
      sequence: 1,
      events: [{ kind: "text", insert: "a" }],
    });
    await watch.roundTrip();
    expect(watch.json()).toContainEqual({
      type: "display.input.result",
      sequence: 1,
      outcome: "refused",
      reason: "unavailable",
    });
    f.end();
    expect(await watch.closed).toBe(1000);
    expect(f.sent.filter((m) => m.type.startsWith("host.integrations.display."))).toEqual([]);
    expect(f.sent.filter((m) => m.type.startsWith("host.integrations.mac-owner."))).toEqual([]);
  });

  it("never answers a forwarded paste stale when the window hides before its receipt (rule 4)", async () => {
    // Review finding 7: the paste reached the Mac; its receipt will not come. The viewer
    // ends it as unknown on the state change, never as "The field changed. Try again."
    const f = await fixture(true, { mac: true, macOwnerInput: true, macHelperInput: true });
    const viewer = await f.macViewer(true);
    f.capture(1);
    await until(() => lastState(viewer)?.state === "live");
    viewer.send({
      type: "display.input",
      geometry: 1,
      sequence: 4,
      events: [{ kind: "paste", text: "hello", contextId: "00000000-0000-4000-8000-000000000001" }],
    });
    await viewer.roundTrip();
    expect(f.sent.filter((m) => m.type === "host.integrations.mac-owner.input")).toHaveLength(1);
    // The window hides: its capture has no current picture.
    f.capture(null);
    await viewer.roundTrip();
    expect(
      viewer.json().filter((m) => m.type === "display.input.result" && m.sequence === 4),
    ).toEqual([]);
    expect(lastState(viewer)).toMatchObject({ state: "starting" });
  });

  it("re-resolves after its source moves and ignores a legacy Take over", async () => {
    const negotiation = { mac: true, macOwnerInput: true, macHelperInput: true };
    const f = await fixture(true, negotiation);
    const viewer = await f.macViewer(true);
    f.capture(1);
    await until(() => lastState(viewer)?.state === "live");
    expect(viewer.json().some((message) => message.editingVersion === 1)).toBe(true);
    f.setMacHelperInput(false);
    await f.apps.handleMessage(f.peer, f.stream, {
      ...f.fence,
      type: "runner.integrations.display.source-changed",
      streamId: f.captureStreamId(),
      source: f.macSource,
    });
    expect(await viewer.closed).toBe(1013);
    const passive = await f.macViewer(true);
    await passive.roundTrip();
    expect(f.resolves).toHaveLength(2);
    expect(passive.json().every((message) => message.editingVersion === undefined)).toBe(true);
    passive.send({ type: "display.control", action: "acquire" });
    await passive.roundTrip();
    expect(passive.json()).toContainEqual({
      type: "display.control",
      state: "refused",
      reason: "released-by-owner",
    });
    expect(
      f.sent.filter((message) => message.type === "host.integrations.mac-owner.input"),
    ).toHaveLength(0);
  });

  it("projects shared input per viewer and rechecks read-write approval without ending viewing", async () => {
    const f = await fixture(true, { mac: true });
    const a = await f.macViewer(true);
    const b = await f.macViewer(true);
    const baseline = await f.connect(
      `/v1/computer-use/views/${f.macSource.viewId}/1/display`,
      "owner",
    );
    f.capture();
    await Promise.all([a.roundTrip(), b.roundTrip(), baseline.roundTrip()]);
    expect(lastState(a)?.sharedInput).toBe(1);
    expect(baseline.json().at(-1).sharedInput).toBeUndefined();
    a.send({
      type: "display.input",
      geometry: 1,
      sequence: 7,
      events: [{ kind: "mouse", phase: "down", button: "left", modifiers: [], x: 0.5, y: 0.5 }],
    });
    await a.roundTrip();
    const input = f.sent.findLast((m) => m.type === "host.integrations.mac-owner.input")!;
    expect(input.sequence).toBe(0);
    await f.macEvent({ type: "display.input.result", sequence: 0, outcome: "dispatched" });
    await Promise.all([a.roundTrip(), b.roundTrip()]);
    expect(a.json()).toContainEqual({
      type: "display.input.result",
      sequence: 7,
      outcome: "dispatched",
    });
    expect(b.json().every((m) => m.type !== "display.input.result")).toBe(true);
    f.inputAuthorization(false);
    f.advance(5001);
    f.hub.sweep();
    await until(() => lastState(a)?.sharedInput === undefined);
    expect(a.socket.readyState).toBe(WebSocket.OPEN);
    expect(f.sent.filter((m) => m.type === "host.integrations.mac-owner.input-reset")).toHaveLength(
      1,
    );
    // Revoked input ends at the Home: nothing more reaches the window.
    a.send({
      type: "display.input",
      geometry: 1,
      sequence: 8,
      events: [{ kind: "mouse", phase: "up", button: "left", modifiers: [], x: 0.5, y: 0.5 }],
    });
    await a.roundTrip();
    expect(a.json()).toContainEqual({
      type: "display.input.result",
      sequence: 8,
      outcome: "refused",
      reason: "unavailable",
    });
    expect(f.sent.filter((m) => m.type === "host.integrations.mac-owner.input")).toHaveLength(1);
    f.inputAuthorization(true);
    f.advance(5001);
    f.hub.sweep();
    await until(() => lastState(a)?.sharedInput === 1);
  });

  it.each(["watcher", "legacy helper"] as const)(
    "does not reset from a %s without input rights",
    async (kind) => {
      const f = await fixture(true, { mac: true, macHelperInput: kind !== "legacy helper" });
      if (kind === "watcher") f.inputAuthorization(false);
      const viewer = await f.macViewer(true);
      f.capture();
      await viewer.roundTrip();
      expect(lastState(viewer)?.sharedInput).toBeUndefined();
      viewer.send({ type: "display.input-reset" });
      await viewer.roundTrip();
      expect(
        f.sent.filter((m) => m.type === "host.integrations.mac-owner.input-reset"),
      ).toHaveLength(0);
    },
  );

  it("does not let a second Mac viewer reset a holder sharing its source", async () => {
    const f = await fixture(true, { mac: true });
    const a = await f.macViewer(true);
    const b = await f.macViewer(true);
    f.capture();
    await Promise.all([a.roundTrip(), b.roundTrip()]);
    const send = (viewer: typeof a, sequence: number, events: unknown[]) =>
      viewer.send({ type: "display.input", geometry: 1, sequence, events });
    const shift = { kind: "key", code: "ShiftLeft", key: "Shift" };
    const hover = { kind: "mouse", phase: "move", button: "none", modifiers: [], x: 0.5, y: 0.5 };
    send(a, 0, [{ ...shift, action: "down", modifiers: ["shift"] }]);
    await a.roundTrip();
    send(b, 0, [hover]);
    await b.roundTrip();
    expect(b.json()).toContainEqual({
      type: "display.input.result",
      sequence: 0,
      outcome: "refused",
      reason: "contended",
    });
    b.send({ type: "display.input-reset" });
    await b.roundTrip();
    send(b, 1, [hover]);
    await b.roundTrip();
    expect(b.json()).toContainEqual({
      type: "display.input.result",
      sequence: 1,
      outcome: "refused",
      reason: "contended",
    });
    expect(f.sent.filter((m) => m.type === "host.integrations.mac-owner.input-reset")).toHaveLength(
      0,
    );
  });

  it("keeps the holder when Home refuses a release before forwarding", async () => {
    const f = await fixture(true, { mac: true });
    const viewer = await f.macViewer(true);
    const streamId = f.capture();
    await viewer.roundTrip();
    const shift = { kind: "key", code: "ShiftLeft", key: "Shift" };
    viewer.send({
      type: "display.input",
      geometry: 1,
      sequence: 0,
      events: [{ ...shift, action: "down", modifiers: ["shift"] }],
    });
    await viewer.roundTrip();
    viewer.send({
      type: "display.input",
      geometry: 2,
      sequence: 1,
      events: [{ ...shift, action: "up", modifiers: [] }],
    });
    await viewer.roundTrip();
    expect(viewer.json()).toContainEqual({
      type: "display.input.result",
      sequence: 1,
      outcome: "stale",
      reason: "stale",
    });
    expect(f.sent.filter((m) => m.type === "host.integrations.mac-owner.input")).toHaveLength(1);
    viewer.send({ type: "display.input-reset" });
    await viewer.roundTrip();
    expect(
      f.sent.filter((m) => m.type === "host.integrations.mac-owner.input-reset"),
    ).toMatchObject([{ source: f.macSource, streamId }]);
  });

  it("forwards a relative input budget under clock skew and answers after a late clipboard", async () => {
    let elapsed = 20;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => elapsed);
    try {
      const f = await fixture(true, { mac: true });
      f.advance(9_000);
      const viewer = await f.macViewer(true);
      f.capture();
      await viewer.roundTrip();
      viewer.send({
        type: "display.input",
        geometry: 1,
        sequence: 7,
        timeoutMs: 10_000,
        events: [{ kind: "copy", contextId: "00000000-0000-4000-8000-000000000001" }],
      });
      await viewer.roundTrip();
      expect
        .soft(f.sent.find((m) => m.type === "host.integrations.mac-owner.input"))
        .toMatchObject({ timeoutMs: 9_000, sequence: 0 });
      elapsed += 10_001;
      for (const message of [
        { type: "display.clipboard", sequence: 0, outcome: "copied", text: "selection" },
        { type: "display.input.result", sequence: 0, outcome: "dispatched" },
      ] as const) {
        await f.apps.handleMessage(f.peer, f.stream, {
          ...f.fence,
          type: "runner.integrations.mac-owner.event",
          streamId: f.captureStreamId(),
          source: f.macSource,
          message,
        });
      }
      await viewer.roundTrip();
      expect(viewer.json().filter((m) => m.type === "display.clipboard")).toEqual([]);
      expect(viewer.json().filter((m) => m.type === "display.input.result")).toEqual([
        { type: "display.input.result", sequence: 7, outcome: "unknown" },
      ]);
    } finally {
      clock.mockRestore();
    }
  });

  it("counts producer-returned refusals in viewer removal diagnostics", async () => {
    const f = await fixture(true, { mac: true });
    const viewer = await f.macViewer(true);
    f.capture();
    await viewer.roundTrip();
    const click = [{ kind: "mouse", phase: "down", button: "left", modifiers: [], x: 0.5, y: 0.5 }];
    viewer.send({ type: "display.input", geometry: 1, sequence: 10, events: click });
    viewer.send({ type: "display.input", geometry: 1, sequence: 11, events: click });
    await viewer.roundTrip();
    await f.macEvent({
      type: "display.input.result",
      sequence: 0,
      outcome: "refused",
      reason: "contended",
    });
    await f.macEvent({
      type: "display.input.result",
      sequence: 1,
      outcome: "stale",
      reason: "stale",
    });
    await viewer.roundTrip();
    const removed = once(f.serverViewers[0]!, "close", { signal: AbortSignal.timeout(3_000) });
    viewer.socket.close();
    await removed;
    const summary = f.logs.findLast((entry) => entry.event === "computer.display.viewer-removed");
    expect(summary?.details.editing).toMatchObject({
      operations: { mouse: 2 },
      refusals: { contended: 1, stale: 1 },
    });
  });

  it.each(["explicit reset", "socket close"] as const)(
    "keeps the Home reset gate closed after forwarding a self-balanced batch on %s",
    async (end) => {
      const f = await fixture(true, { mac: true });
      const viewer = await f.macViewer(true);
      f.capture();
      await viewer.roundTrip();
      const shift = { kind: "key", code: "ShiftLeft", key: "Shift" };
      viewer.send({
        type: "display.input",
        geometry: 1,
        sequence: 7,
        events: [
          { ...shift, action: "down", modifiers: ["shift"] },
          { ...shift, action: "up", modifiers: [] },
        ],
      });
      await viewer.roundTrip();
      const resets = () =>
        f.sent.filter((m) => m.type === "host.integrations.mac-owner.input-reset");
      expect(resets()).toHaveLength(0);
      if (end === "socket close") {
        viewer.socket.close();
        await viewer.closed;
      } else {
        viewer.send({ type: "display.input-reset" });
        await viewer.roundTrip();
      }
      expect(resets()).toHaveLength(0);
    },
  );

  it("tells an idle Mac viewer when its approval is granted or removed", async () => {
    const f = await fixture(true, { mac: true });
    f.inputAuthorization(false);
    const idle = await f.macViewer(true);
    f.capture();
    await idle.roundTrip();
    const projected = () => lastState(idle)?.sharedInput;
    expect(projected()).toBeUndefined();
    // The viewer never sent input: approval alone must make it usable.
    f.inputAuthorization(true);
    f.advance(5001);
    f.hub.sweep();
    await until(() => projected() === 1);
    f.inputAuthorization(false);
    f.advance(5001);
    f.hub.sweep();
    await until(() => projected() === undefined);
    expect(idle.socket.readyState).toBe(WebSocket.OPEN);
  });

  it.each([
    { macOwnerInput: false, macHelperInput: false },
    { macOwnerInput: false, macHelperInput: true },
    { macOwnerInput: true, macHelperInput: false },
  ])("keeps control passive when a Mac hop has not negotiated input: %j", async (negotiation) => {
    const f = await fixture(true, { mac: true, ...negotiation });
    const viewer = await f.macViewer(true);
    f.capture();
    await until(() => lastState(viewer)?.state === "live");
    expect(viewer.json().every((message) => message.editingVersion === undefined)).toBe(true);
    viewer.send({ type: "display.control", action: "acquire" });
    viewer.send({
      type: "display.input",
      geometry: 1,
      sequence: 0,
      events: [{ kind: "copy", contextId: "00000000-0000-4000-8000-000000000001" }],
    });
    await viewer.roundTrip();
    expect(
      f.sent.filter((message) => message.type === "host.integrations.mac-owner.input"),
    ).toHaveLength(0);
  });

  it("delivers a 200-character burst through the Home against a slow device without hitting the 128-batch bound", async () => {
    const f = await fixture(true, { mac: true });
    const received: string[] = [];
    let pendingAtDevice = 0;
    let peakPendingAtDevice = 0;
    const timers: ReturnType<typeof setTimeout>[] = [];
    const originalPeerSend = f.peer.send;
    f.peer.send = async (message: HostIntegrationsOperation) => {
      await originalPeerSend(message);
      if (message.type !== "host.integrations.mac-owner.input") return;
      pendingAtDevice += 1;
      peakPendingAtDevice = Math.max(peakPendingAtDevice, pendingAtDevice);
      const { sequence, events, streamId } = message;
      timers.push(
        setTimeout(() => {
          for (const event of events) {
            if (event.kind === "key" && event.action === "down" && event.text)
              received.push(event.text);
          }
          pendingAtDevice -= 1;
          void f.apps.handleMessage(f.peer, f.stream, {
            ...f.fence,
            type: "runner.integrations.mac-owner.event",
            streamId,
            source: f.macSource,
            message: { type: "display.input.result", sequence, outcome: "dispatched" },
          });
        }, 5),
      );
    };
    const sockets: WebSocket[] = [];
    const streams = new DisplayStreams({
      connect: () => {
        const socket = new WebSocket(
          `${f.base}/v1/computer-use/views/${f.macSource.viewId}/${f.macSource.generation}/display?sharedInput=1&editing=1`,
          { headers: { authorization: "Bearer owner" } },
        );
        sockets.push(socket);
        return socket as never;
      },
    });
    const lease = streams.retain({ scope: "burst-home", source: f.macSource, editing: 1 });
    const editing = new DisplayEditingSession(lease);
    cleanups.push(async () => {
      for (const timer of timers) clearTimeout(timer);
      editing.dispose();
      lease.release();
      streams.dispose();
      for (const socket of sockets) socket.terminate();
    });
    f.capture();
    await until(() => lease.getSnapshot().input === "available");
    editing.setGeometry(1);

    const text = Array.from({ length: 200 }, (_, i) => String.fromCharCode(97 + (i % 26))).join("");
    const calls: Promise<unknown>[] = [];
    for (const ch of text) {
      const code = `Key${ch.toUpperCase()}`;
      calls.push(
        editing.send({
          kind: "key",
          keystroke: {
            action: "down",
            key: ch,
            code,
            modifiers: [],
            location: 0,
            repeat: false,
            text: ch,
          },
        }),
      );
      calls.push(
        editing.send({
          kind: "key",
          keystroke: { action: "up", key: ch, code, modifiers: [], location: 0, repeat: false },
        }),
      );
    }
    await Promise.all(calls);
    expect(received.join("")).toBe(text);
    expect(peakPendingAtDevice).toBe(1);
    const inputBatches = f.sent.filter(
      (message) => message.type === "host.integrations.mac-owner.input",
    );
    expect(inputBatches.length).toBeLessThanOrEqual(8);
  });

  // Covers the real client DisplayEditingSession + DisplayStreams, Home DisplayStreamHub,
  // Runner OrderedInputLane, Bridge display.input Zod schema, and a local copy of the Mac
  // helper's OwnerInputAdmission bounds (maxBatches = 4, maxBytes = 131_072 on serialized
  // MacOwnerInput.InputParams). Does NOT cover the Runner's production MacWindowVideoRelay,
  // the Desktop bridge process, or the Mac helper's Swift admission and dispatch.
  async function fullHopMacFixture() {
    const f = await fixture(true, { mac: true });
    const receivedKeys: string[] = [];
    const receivedPastes: string[] = [];
    const batchKinds: string[][] = [];
    const maxWireBytes = { value: 0 };
    // Copied Mac helper OwnerInputAdmission bounds (OwnerInputState.swift:47-81,
    // HelperRuntime.swift:1343-1358): maxBatches = 4, maxBytes = 131_072 on serialized
    // MacOwnerInput.InputParams (streamId + source), 1..64 events, strictly increasing sequences.
    const helperMaxBytes = 131_072;
    let helperLastSequence = -1;
    let helperPendingBatches = 0;
    let helperPendingBytes = 0;
    const timers: ReturnType<typeof setTimeout>[] = [];

    type MacOwnerInputMsg = Extract<
      HostIntegrationsOperation,
      { type: "host.integrations.mac-owner.input" }
    >;
    const lane = new OrderedInputLane<MacOwnerInputMsg>({
      maxBatches: 128,
      maxBytes: 4 * 1_048_576,
      maxReleaseBatches: 32,
      maxReleaseBytes: 64 * 1_024,
      maxAgeMs: 8_000,
      send: async (message) => {
        const wireParams = {
          streamId: message.streamId,
          source: message.source,
          geometry: message.geometry,
          sequence: message.sequence,
          events: message.events,
        };
        // Real Desktop bridge Zod schema check.
        const parsed = macWindowVideoParams["display.input"].safeParse(wireParams);
        const paramBytes = Buffer.byteLength(JSON.stringify(wireParams), "utf8");
        maxWireBytes.value = Math.max(maxWireBytes.value, paramBytes);
        const admitted =
          parsed.success &&
          message.events.length >= 1 &&
          message.events.length <= 64 &&
          message.sequence > helperLastSequence &&
          helperPendingBatches < 4 &&
          paramBytes > 0 &&
          paramBytes <= helperMaxBytes - helperPendingBytes;
        if (!admitted) {
          void f.apps.handleMessage(f.peer, f.stream, {
            ...f.fence,
            type: "runner.integrations.mac-owner.event",
            streamId: message.streamId,
            source: f.macSource,
            message: {
              type: "display.input.result",
              sequence: message.sequence,
              outcome: "refused",
              reason: "unavailable",
            },
          });
          return;
        }
        helperLastSequence = message.sequence;
        helperPendingBatches += 1;
        helperPendingBytes += paramBytes;
        await new Promise<void>((resolve) => {
          timers.push(
            setTimeout(() => {
              batchKinds.push(
                message.events.map((event) =>
                  event.kind === "mouse"
                    ? `mouse:${event.phase}`
                    : event.kind === "key"
                      ? `key:${event.action}`
                      : event.kind,
                ),
              );
              for (const event of message.events) {
                if (event.kind === "key" && event.action === "down" && event.text)
                  receivedKeys.push(event.text);
                else if (event.kind === "paste" && "text" in event) receivedPastes.push(event.text);
              }
              helperPendingBatches -= 1;
              helperPendingBytes -= paramBytes;
              void f.apps.handleMessage(f.peer, f.stream, {
                ...f.fence,
                type: "runner.integrations.mac-owner.event",
                streamId: message.streamId,
                source: f.macSource,
                message: {
                  type: "display.input.result",
                  sequence: message.sequence,
                  outcome: "dispatched",
                },
              });
              resolve();
            }, 3),
          );
        });
      },
      reset: async () => undefined,
      notSent: (message) => {
        void f.apps.handleMessage(f.peer, f.stream, {
          ...f.fence,
          type: "runner.integrations.mac-owner.event",
          streamId: message.streamId,
          source: f.macSource,
          message: {
            type: "display.input.result",
            sequence: message.sequence,
            outcome: "refused",
            reason: "unavailable",
          },
        });
      },
    });

    const originalPeerSend = f.peer.send;
    f.peer.send = async (message: HostIntegrationsOperation) => {
      await originalPeerSend(message);
      if (message.type === "host.integrations.mac-owner.input") {
        lane.input({
          source: `owner:${message.source.viewId}:${message.source.generation}`,
          bytes: inputBytes(message.events),
          value: message,
          release: releaseOnly(message.events),
        });
      } else if (message.type === "host.integrations.mac-owner.input-reset") {
        lane.reset(`owner:${message.source.viewId}:${message.source.generation}`);
      }
    };

    const sockets: WebSocket[] = [];
    const streams = new DisplayStreams({
      connect: () => {
        const socket = new WebSocket(
          `${f.base}/v1/computer-use/views/${f.macSource.viewId}/${f.macSource.generation}/display?sharedInput=1&editing=1`,
          { headers: { authorization: "Bearer owner" } },
        );
        sockets.push(socket);
        return socket as never;
      },
    });
    const lease = streams.retain({ scope: "burst-full-hop", source: f.macSource, editing: 1 });
    const editing = new DisplayEditingSession(lease);
    cleanups.push(async () => {
      lane.end();
      for (const timer of timers) clearTimeout(timer);
      editing.dispose();
      lease.release();
      streams.dispose();
      for (const socket of sockets) socket.terminate();
    });
    f.capture();
    await until(() => lease.getSnapshot().input === "available");
    editing.setGeometry(1);
    return { editing, receivedKeys, receivedPastes, batchKinds, maxWireBytes };
  }

  it("delivers click + 200-key burst with mouse release isolated from keys through client, Home hub, Runner lane, Bridge schema and copied helper bounds (excludes relay, bridge process and Swift helper)", async () => {
    const { editing, receivedKeys, batchKinds } = await fullHopMacFixture();
    const first200 = "abcdefghijklmnopqrstuvwxyz0123456789".repeat(6).slice(0, 200);
    const clickDown = editing.input(1, [
      { kind: "mouse", phase: "move", button: "none", modifiers: [], x: 0.2, y: 0.2 },
      {
        kind: "mouse",
        phase: "down",
        button: "left",
        clickCount: 1,
        modifiers: [],
        x: 0.2,
        y: 0.2,
      },
    ]);
    const clickUp = editing.input(1, [
      { kind: "mouse", phase: "up", button: "left", clickCount: 1, modifiers: [], x: 0.2, y: 0.2 },
    ]);
    const keyCalls: Promise<unknown>[] = [];
    for (const ch of first200) {
      const code = ch >= "0" && ch <= "9" ? `Digit${ch}` : `Key${ch.toUpperCase()}`;
      keyCalls.push(
        editing.send({
          kind: "key",
          keystroke: {
            action: "down",
            key: ch,
            code,
            modifiers: [],
            location: 0,
            repeat: false,
            text: ch,
          },
        }),
        editing.send({
          kind: "key",
          keystroke: { action: "up", key: ch, code, modifiers: [], location: 0, repeat: false },
        }),
      );
    }
    await Promise.all([clickDown, clickUp, ...keyCalls]);
    expect(receivedKeys.join("")).toBe(first200);
    expect(editing.getSnapshot().receipt).toBeNull();
    // Click release settles in its own batch before the key burst begins so an older Mac helper
    // does not run per-key AX queries in the same batch as mouseup.
    expect(batchKinds[0]).toEqual(["mouse:move", "mouse:down"]);
    expect(batchKinds[1]).toEqual(["mouse:up"]);
    expect(batchKinds[2]?.every((kind) => kind.startsWith("key:"))).toBe(true);
  });

  it("keeps near-128 KiB escaped pastes within copied Mac helper OwnerInputAdmission bounds through client, Home hub and Runner lane (excludes relay, bridge process and Swift helper)", async () => {
    const { editing, receivedPastes, maxWireBytes } = await fullHopMacFixture();
    const contextId = "00000000-0000-4000-8000-000000000001";
    const escapedPaste = "\u0001".repeat(30_000);
    await editing.send({
      kind: "paste",
      items: [{ type: "text/plain", bytes: new TextEncoder().encode(escapedPaste) }],
      contextId,
    });
    expect(receivedPastes.join("")).toBe(escapedPaste);
    expect(maxWireBytes.value).toBeLessThanOrEqual(131_072);
    expect(editing.getSnapshot().receipt).toBeNull();
  });
});

describe("phone owner input and power", () => {
  it("routes source input without a task and keeps owner authority after task close", async () => {
    const h = await fixture(true, { phoneOwnerControl: true, editing: true, displayCut: true });
    const owner = await h.macViewer(true, true);
    await owner.received(() => owner.json().some((m) => m.phoneOwnerControl === 1));
    expect(h.start()).toMatchObject({ phoneOwnerControl: 1, inputSources: [h.macSource] });
    await h.state("live");
    await owner.received(() => owner.json().some((m) => m.state === "live"));
    const task = await h.viewer(true);
    await task.received(() => task.json().some((m) => m.state === "live"));
    owner.send({
      type: "display.input",
      geometry: 1,
      sequence: 0,
      events: [{ kind: "copy", contextId: "00000000-0000-4000-8000-000000000001" }],
    });
    await owner.roundTrip();
    const command = h.sent.findLast((m) => m.type === "host.integrations.display.input")!;
    expect(command).toMatchObject({ source: h.macSource });
    expect(command).not.toHaveProperty("sessionId");
    if (command.type !== "host.integrations.display.input") throw Error("Missing input");
    await h.apps.handleMessage(h.peer, h.stream, {
      ...h.fence,
      type: "runner.integrations.display.clipboard",
      streamId: h.start().streamId,
      source: h.macSource,
      geometry: 1,
      sequence: command.sequence,
      outcome: "copied",
      text: "selection",
    });
    await owner.received(() => owner.json().some((m) => m.type === "display.clipboard"));
    await task.roundTrip();
    expect(task.json().some((m) => m.type === "display.clipboard")).toBe(false);
    h.end();
    await task.closed;
    owner.send({
      type: "display.input",
      geometry: 1,
      sequence: 1,
      events: [{ kind: "nav", to: "home" }],
    });
    await owner.roundTrip();
    expect(h.sent.findLast((m) => m.type === "host.integrations.display.input")).toMatchObject({
      source: h.macSource,
      events: [{ kind: "nav", to: "home" }],
    });
    expect(h.activity()).toBe(0);
  });

  it("withdraws held input immediately, fences stale reads, and keeps the read-only view", async () => {
    const h = await fixture(true, { phoneOwnerControl: true });
    const owner = await h.macViewer(false, true);
    await owner.received(() => owner.json().some((m) => m.phoneOwnerControl === 1));
    await h.state("live");
    await owner.received(() => owner.json().some((m) => m.state === "live"));
    owner.send({
      type: "display.input",
      geometry: 1,
      sequence: 0,
      events: [{ kind: "pointer", phase: "down", x: 0.5, y: 0.5, t: 0 }],
    });
    await owner.roundTrip();
    const resume = h.pauseAuthorization();
    h.advance(5001);
    h.hub.sweep();
    h.inputAuthorization(false);
    h.hub.withdrawOwnerInput(h.runnerId);
    resume();
    await owner.roundTrip();
    expect(
      h.sent.findLast((m) => m.type === "host.integrations.display.input-reset"),
    ).toMatchObject({ source: h.macSource });
    expect(h.sent.findLast((m) => m.type === "host.integrations.display.demand")).toMatchObject({
      sources: [h.macSource],
      inputSources: [],
    });
    expect(owner.json().at(-1)).not.toHaveProperty("sharedInput");
    expect(owner.json().at(-1)).not.toHaveProperty("phoneOwnerControl");
    owner.send({ type: "display.power", sequence: 1, action: "wake" });
    await owner.received(() => owner.json().some((m) => m.type === "display.power.result"));
    expect(owner.json().at(-1)).toMatchObject({ outcome: "refused" });
    expect(h.sent.some((m) => m.type === "host.integrations.display.power")).toBe(false);
    expect(owner.socket.readyState).toBe(WebSocket.OPEN);
  });

  it("admits power before geometry and delivers its private receipt after protection", async () => {
    const h = await fixture(true, { phoneOwnerControl: true });
    const owner = await h.macViewer(false, true);
    const other = await h.macViewer(false, true);
    await owner.received(() => owner.json().some((m) => m.phoneOwnerControl === 1));
    owner.send({ type: "display.power", sequence: 0, action: "lock" });
    await owner.roundTrip();
    const command = h.sent.findLast((m) => m.type === "host.integrations.display.power");
    expect(command).toMatchObject({ source: h.macSource, action: "lock" });
    if (command?.type !== "host.integrations.display.power") throw Error("Missing power");
    await h.state("protected", 1, "locked-screen");
    await h.apps.handleMessage(h.peer, h.stream, {
      ...h.fence,
      type: "runner.integrations.display.power-result",
      streamId: h.start().streamId,
      source: h.macSource,
      sequence: command.sequence,
      outcome: "dispatched",
    });
    await owner.received(() => owner.json().some((m) => m.type === "display.power.result"));
    await other.roundTrip();
    expect(other.json().some((m) => m.type === "display.power.result")).toBe(false);
    expect(owner.json().at(-1)).toMatchObject({ sequence: 0, outcome: "dispatched" });
  });

  it("keeps old phones and non-opted-in viewers on the baseline wire", async () => {
    const old = await fixture(true, { ownerViews: true });
    const owner = await old.macViewer(false, true);
    await owner.received(() => owner.json().length > 0);
    expect(old.start()).not.toHaveProperty("phoneOwnerControl");
    expect(old.start()).not.toHaveProperty("inputSources");
    expect(owner.json().at(-1)).not.toHaveProperty("sharedInput");
    const current = await fixture(true, { phoneOwnerControl: true });
    const legacy = await current.macViewer();
    await legacy.received(() => legacy.json().length > 0);
    expect(legacy.json().at(-1)).not.toHaveProperty("phoneOwnerControl");
    expect(legacy.json().at(-1)).not.toHaveProperty("sharedInput");
  });
});

it("ends an owner view with a typed reason for a planned device restart", async () => {
  const h = await fixture(true, { phoneOwnerControl: true });
  const owner = await h.macViewer(false, true);
  await owner.received(() => owner.json().some((m) => m.phoneOwnerControl === 1));
  h.apps.detach(h.peer, "device-restarting");
  await owner.closed;
  expect(owner.json()).toContainEqual(
    expect.objectContaining({
      type: "display.state",
      state: "stopped",
      reason: "device-restarting",
    }),
  );
});

it("starts the producer before demand when concurrent owner authorization finishes out of order", async () => {
  const h = await fixture(true, { phoneOwnerControl: true });
  const resumeFirst = h.pauseAuthorization();
  const first = await h.macViewer(false, true);
  await vi.waitFor(() => expect(h.inputAuthorizationChecks()).toBe(1));
  const resumeSecond = h.pauseAuthorization();
  const second = await h.macViewer(false, true);
  await vi.waitFor(() => expect(h.inputAuthorizationChecks()).toBe(2));
  resumeSecond();
  await second.received(() => second.json().some((m) => m.phoneOwnerControl === 1));
  resumeFirst();
  await first.received(() => first.json().some((m) => m.phoneOwnerControl === 1));
  expect(
    h.sent.filter(
      (m) =>
        m.type === "host.integrations.display.start" ||
        m.type === "host.integrations.display.demand",
    )[0]?.type,
  ).toBe("host.integrations.display.start");
});

it("does not create a phone producer when owner input authorization finishes after shutdown", async () => {
  const h = await fixture(true, { phoneOwnerControl: true });
  const resume = h.pauseAuthorization();
  const owner = await h.macViewer(false, true);
  await vi.waitFor(() => expect(h.inputAuthorizationChecks()).toBe(1));
  h.hub.close();
  resume();
  await vi.waitFor(() => expect(owner.socket.readyState).toBe(WebSocket.CLOSED));
  expect(h.start()).toBeUndefined();
});

describe("viewer-driven phone bitrate", () => {
  it("sends small decreases immediately while gating increases", async () => {
    let cap: number | null = 2_000_000;
    const ack = vi.spyOn(DisplayViewerBitrate.prototype, "ack").mockImplementation(function (
      this: DisplayViewerBitrate,
    ) {
      this.cap = cap;
    });
    try {
      const f = await fixture(true, { displayProfile: true });
      const viewer = await f.viewer(false, false, true);
      const phone = await f.phone();
      await f.state();
      let sequence = 0;
      const deliver = async (next: number | null, expected: number | null) => {
        cap = next;
        sequence++;
        phone.socket.send(f.frame(sequence, sequence === 1));
        await viewer.received(() => viewer.media().length === sequence);
        f.advance(10);
        viewer.send({ type: "display.ack", sequence });
        await viewer.roundTrip();
        expect(
          f.sent.filter((m) => m.type === "host.integrations.display.demand").at(-1),
        ).toMatchObject({ maxBitrate: expected });
      };
      await deliver(2_000_000, 2_000_000);
      await deliver(1_900_000, 1_900_000);
      await deliver(2_500_000, 1_900_000);
      f.advance(2_000);
      await deliver(2_000_000, 1_900_000);
      await deliver(2_500_000, 2_500_000);
      await deliver(null, 2_500_000);
      f.advance(2_000);
      await deliver(null, null);
    } finally {
      ack.mockRestore();
    }
  });
  it.each([650, 1_200])(
    "does not cap a %i ms receiver pause through credit age, sweep or the late ACK burst",
    async (pause) => {
      const f = await fixture(true, { displayProfile: true });
      const viewer = await f.viewer(false, false, true);
      const phone = await f.phone();
      await f.state();
      const uncapped = () =>
        expect(
          f.sent
            .filter((m) => m.type === "host.integrations.display.demand")
            .every((m) => m.maxBitrate === null),
        ).toBe(true);
      for (let sequence = 1; sequence <= 8; sequence++) {
        phone.socket.send(f.frame(sequence, sequence === 1, 1, new Uint8Array(1_000)));
        await viewer.received(() => viewer.media().length === sequence);
        if (sequence <= 5) {
          f.advance(100);
          viewer.send({ type: "display.ack", sequence });
          await viewer.roundTrip();
        } else if (sequence < 8) f.advance(100);
      }
      f.advance(200);
      phone.socket.send(f.frame(9));
      await phone.received(() => phone.json().length === 9);
      uncapped();
      f.advance(200);
      f.hub.sweep();
      uncapped();
      f.advance(pause - 600);
      f.hub.sweep();
      uncapped();
      for (const sequence of [6, 7, 8]) {
        viewer.send({ type: "display.ack", sequence });
        await viewer.roundTrip();
        uncapped();
      }
      phone.socket.send(f.frame(10, true));
      await viewer.received(() => viewer.media().at(-1)?.header.sequence === 10);
      f.advance(100);
      viewer.send({ type: "display.ack", sequence: 10 });
      await viewer.roundTrip();
      f.hub.sweep();
      uncapped();
    },
  );

  it("counts existing queue age when a later keyframe confirms sustained credit pressure", async () => {
    const f = await fixture(true, { displayProfile: true });
    const viewer = await f.viewer(false, false, true);
    const phone = await f.phone();
    await f.state();
    for (let sequence = 1; sequence <= 6; sequence++) {
      phone.socket.send(f.frame(sequence, sequence === 1, 1, new Uint8Array(1_000)));
      await viewer.received(() => viewer.media().length === sequence);
      if (sequence === 6) break;
      f.advance(100);
      viewer.send({ type: "display.ack", sequence });
      await viewer.roundTrip();
    }
    f.advance(599);
    phone.socket.send(f.frame(7));
    await phone.received(() => phone.json().length === 7);
    const demands = () => f.sent.filter((m) => m.type === "host.integrations.display.demand");
    expect(demands().every((m) => m.maxBitrate === null)).toBe(true);
    f.advance(1);
    f.hub.sweep();
    expect(demands().every((m) => m.maxBitrate === null)).toBe(true);
    viewer.send({ type: "display.ack", sequence: 6 });
    await viewer.roundTrip();
    expect(demands().every((m) => m.maxBitrate === null)).toBe(true);
    f.advance(1);
    phone.socket.send(f.frame(8, true));
    await viewer.received(() => viewer.media().at(-1)?.header.sequence === 8);
    f.advance(599);
    phone.socket.send(f.frame(9));
    await phone.received(() => phone.json().length === 9);
    f.hub.sweep();
    expect(demands().at(-1)?.maxBitrate).not.toBeNull();
    expect(demands().at(-1)?.maxBitrate).toBeLessThanOrEqual(1_000_000);
  });

  it("recovers a brief live credit stall without reducing the phone bitrate", async () => {
    const f = await fixture(true, { displayProfile: true });
    const viewer = await f.viewer(false, false, true);
    const phone = await f.phone();
    await f.state();
    for (let sequence = 1; sequence <= 6; sequence++) {
      phone.socket.send(f.frame(sequence, sequence === 1, 1, new Uint8Array(1_000)));
      await viewer.received(() => viewer.media().length === sequence);
      if (sequence === 6) break;
      f.advance(100);
      viewer.send({ type: "display.ack", sequence });
      await viewer.roundTrip();
    }
    f.advance(385);
    phone.socket.send(f.frame(7));
    await phone.received(() => phone.json().length === 7);
    viewer.send({ type: "display.ack", sequence: 6 });
    await viewer.roundTrip();
    phone.socket.send(f.frame(8, true));
    await viewer.received(() => viewer.media().at(-1)?.header.sequence === 8);
    f.advance(100);
    viewer.send({ type: "display.ack", sequence: 8 });
    await viewer.roundTrip();
    expect(
      f.sent
        .filter((m) => m.type === "host.integrations.display.demand")
        .every((m) => m.maxBitrate === null),
    ).toBe(true);
  });

  it("ignores healthy jitter, reduces sustained queueing and recovers during healthy flow", async () => {
    const f = await fixture(true, { displayProfile: true });
    const viewer = await f.viewer(false, false, true);
    const phone = await f.phone();
    await f.state();
    const pending: { sequence: number; due: number }[] = [];
    const caps = () =>
      f.sent.flatMap((m) =>
        m.type === "host.integrations.display.demand" && m.maxBitrate !== undefined
          ? [m.maxBitrate]
          : [],
      );
    let reduced: number | null = null;
    let previousDue = 0;
    for (let elapsed = 50; elapsed <= 16_000; elapsed += 50) {
      f.advance(50);
      const sequence = elapsed / 50;
      phone.socket.send(f.frame(sequence, sequence === 1, 1, new Uint8Array(1_000)));
      await phone.received(() => phone.json().length === sequence);
      const delay =
        (elapsed >= 600 && elapsed <= 800) || (elapsed >= 2_500 && elapsed <= 5_000)
          ? 300
          : 100 + (sequence % 3) * 20;
      previousDue = Math.max(previousDue, elapsed + delay);
      pending.push({ sequence, due: previousDue });
      while (pending[0] && pending[0].due <= elapsed)
        viewer.send({ type: "display.ack", sequence: pending.shift()!.sequence });
      await viewer.roundTrip();
      if (elapsed === 2_000) expect(caps().every((cap) => cap === null)).toBe(true);
      if (elapsed === 5_500) {
        reduced = caps().at(-1) ?? null;
        expect(reduced).not.toBeNull();
      }
    }
    expect(caps().at(-1)).toBeGreaterThan(reduced!);
  });

  it("does not turn a cache rollover into viewer congestion", async () => {
    const f = await fixture(true, { displayProfile: true });
    const fast = await f.viewer(false, false, true);
    const phone = await f.phone();
    await f.state();
    for (let sequence = 1; sequence <= 4; sequence++) {
      phone.socket.send(f.frame(sequence, sequence === 1, 1, new Uint8Array(900_000)));
      await fast.received(() => fast.media().length === sequence);
      f.advance(100);
      fast.send({ type: "display.ack", sequence });
      await fast.roundTrip();
    }
    const joining = await f.viewer(false, false, true);
    await joining.received(() => joining.media().length === 1);
    phone.socket.send(f.frame(5, false, 1, new Uint8Array(900_000)));
    await fast.received(() => fast.media().length === 5);
    expect(
      f.sent
        .filter((m) => m.type === "host.integrations.display.demand")
        .every((m) => m.maxBitrate === null),
    ).toBe(true);
  });

  it("negotiates only with capable phones and clears the slowest attached viewer cap", async () => {
    const old = await fixture();
    await old.viewer(false, false, true);
    expect(old.start()).not.toHaveProperty("maxBitrate");
    expect(old.start()).not.toHaveProperty("displayProfile");
    const f = await fixture(true, { displayProfile: true });
    const slow = await f.viewer(false, false, true);
    const fast = await f.viewer(false, false, true);
    const legacy = await f.viewer();
    expect(f.start()).toMatchObject({ displayProfile: 1, maxBitrate: null });
    const phone = await f.phone();
    await f.state();
    const updates: { at: number; cap: number | null }[] = [];
    let observedDemands = 0;
    for (let sequence = 1; sequence <= 70; sequence++) {
      phone.socket.send(f.frame(sequence, sequence % 10 === 1, 1, new Uint8Array(8_000)));
      await phone.received(() => phone.json().length === sequence);
      f.advance(100);
      fast.send({ type: "display.ack", sequence });
      legacy.send({ type: "display.ack", sequence });
      if (sequence <= 5) slow.send({ type: "display.ack", sequence });
      else if (sequence > 11) slow.send({ type: "display.ack", sequence: sequence - 6 });
      await fast.roundTrip();
      await slow.roundTrip();
      f.hub.sweep();
      const demands = f.sent.filter(
        (message) => message.type === "host.integrations.display.demand",
      );
      for (const demand of demands.slice(observedDemands)) {
        if (demand.maxBitrate !== undefined)
          updates.push({ at: sequence * 100, cap: demand.maxBitrate });
      }
      observedDemands = demands.length;
    }
    const demands = () => f.sent.filter((m) => m.type === "host.integrations.display.demand");
    expect(demands().some((m) => m.maxBitrate !== undefined && m.maxBitrate !== null)).toBe(true);
    for (let index = 1; index < updates.length; index++) {
      const previous = updates[index - 1]!;
      const next = updates[index]!;
      const decreasing = next.cap !== null && (previous.cap === null || next.cap < previous.cap);
      if (!decreasing) expect(next.at - previous.at).toBeGreaterThanOrEqual(2_000);
      if (!decreasing && previous.cap !== null && next.cap !== null)
        expect(Math.abs(next.cap - previous.cap) / previous.cap).toBeGreaterThanOrEqual(0.15);
    }
    expect(updates.every(({ cap }) => cap === null || cap <= 4_000_000)).toBe(true);
    const removed = once(f.serverViewers[0]!, "close", { signal: AbortSignal.timeout(3_000) });
    slow.socket.close();
    await removed;
    f.advance(2_001);
    f.hub.sweep();
    expect(demands().at(-1)).toMatchObject({ maxBitrate: null });
  });
});
