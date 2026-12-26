import { generateKeyPairSync, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { createId, DeviceIdSchema, OpensteerError } from "@opensteer/core";
import type { RunnerAuxiliaryStream } from "@opensteer/orchestration";
import {
  DisplayStreamIdSchema,
  displayDemandGraceMs,
  displaySlowViewerCloseMs,
  encodeDisplayMediaFrame,
  mintComputerUseSessionId,
  RunnerAuxiliaryFrameFenceSchema,
  type DisplayProducerSource,
  type HostIntegrationsDisplayStart,
  type HostIntegrationsOperation,
} from "@opensteer/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import WebSocket from "ws";
import { RunnerAuthenticator } from "../agents/runner-authenticator.js";
import { ComputerAppHub } from "../computer-apps/computer-app-hub.js";
import type { NativeCapture, NativeCaptures } from "../media/native-captures.js";
import { DisplayStreamHub } from "./display-stream-hub.js";

/**
 * The hub's own suite moves an injected clock and calls `sweep()` itself, so it cannot tell whether
 * the hub would have woken by itself. Here nobody calls `sweep()`: the sockets fall silent and each
 * deadline must come from the hub's own timers. `slackMs` is how late one may be.
 */
const slackMs = 150;
let hub: DisplayStreamHub | undefined;
beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  hub?.close();
  hub = undefined;
  vi.useRealTimers();
});

function socket() {
  const frames: { readonly data: string | Uint8Array; readonly binary: boolean }[] = [];
  let closed: { readonly code: number; readonly reason: string } | undefined;
  const raw = Object.assign(new EventEmitter(), {
    OPEN: WebSocket.OPEN,
    readyState: WebSocket.OPEN as number,
    bufferedAmount: 0,
    ping: () => {
      queueMicrotask(() => raw.emit("pong", Buffer.alloc(0)));
    },
    send: (data: string | Uint8Array, options?: unknown, done?: (error?: Error) => void) => {
      frames.push({ data, binary: typeof data !== "string" });
      const callback = typeof options === "function" ? (options as () => void) : done;
      if (callback) queueMicrotask(() => callback());
    },
    close: (code = 1005, reason = "") => {
      if (closed) return;
      closed = { code, reason };
      raw.readyState = WebSocket.CLOSED;
      raw.emit("close", code, Buffer.from(reason));
    },
    terminate: () => raw.close(1006),
  });
  return {
    ws: raw as unknown as WebSocket,
    emit: (data: Uint8Array) => raw.emit("message", Buffer.from(data), true),
    close: raw.close,
    get closed() {
      return closed;
    },
    json: () =>
      frames.flatMap(({ data }) =>
        typeof data === "string" ? [JSON.parse(data) as Record<string, unknown>] : [],
      ),
    media: () => frames.filter(({ binary }) => binary).length,
  };
}

async function fixture({ mac = false } = {}) {
  const owner = createId("user");
  const runnerId = createId("runner");
  const sessionId = mintComputerUseSessionId();
  const taskSource = { kind: "task-session", sessionId } as DisplayProducerSource;
  const macSource = { kind: "owner-view" as const, viewId: `cvw_${randomUUID()}`, generation: 1 };
  const target = {
    kind: "mac-window" as const,
    bindingId: randomUUID(),
    editingVersion: 1 as const,
  };
  let inputAllowed = true;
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
          ...(mac
            ? {
                computerUseVersion: 2,
                ownerViewVersion: 3,
                macWindowVideoVersion: 1,
                macOwnerInputVersion: 2,
              }
            : { sharedInput: 1 }),
        },
      },
    } as unknown as RunnerAuxiliaryStream["identity"],
    streamLeaseExpiresAt: new Date(Date.now() + 24 * 60 * 60_000).toISOString(),
  };
  const sent: HostIntegrationsOperation[] = [];
  const peer = {
    id: "device",
    close: () => undefined,
    send: async (message: HostIntegrationsOperation) => {
      sent.push(message);
    },
  };
  const targetKey = `${runnerId}:window`;
  const listeners = new Set<(key: string) => void>();
  let capture: NativeCapture | null = null;
  const nativeCaptures: NativeCaptures = {
    resolve: async () => ({ targetKey, runnerId, fence, target }),
    capture: (key) => (key === targetKey ? capture : null),
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  const authenticator = new RunnerAuthenticator({
    issuancePrivateKey: generateKeyPairSync("ed25519").privateKey,
    now: () => Date.now(),
    store: {} as never,
  });
  const apps: ComputerAppHub = new ComputerAppHub({
    knownDefinitionIds: () => new Set(),
    onChanged: () => undefined,
    onRunnerDetached: (id, reason) => made.forgetRunner(id, reason),
    onDisplayEvent: (id, event) => made.handlePhoneEvent(id, event),
  });
  const made: DisplayStreamHub = new DisplayStreamHub({
    authenticator,
    computerApps: apps,
    nativeCaptures,
    computerUse: {
      authorizeDisplay: async () => runnerId,
      isDisplaySessionLive: () => true,
      noteOwnerActivity: () => undefined,
    },
    computerViews: {
      authorizeDisplay: async () => runnerId,
      authorizeInput: async () => {
        if (!inputAllowed)
          throw new OpensteerError({ code: "forbidden", message: "Read-write approval required" });
        return runnerId;
      },
      isDisplayLive: () => true,
      endDisplaySource: () => undefined,
    },
  });
  hub = made;
  apps.attach(peer, stream);
  await apps.handleMessage(peer, stream, {
    ...fence,
    type: "runner.integrations.status",
    apps: [],
    displayAvailable: true,
    ...(mac ? { ownerViewVersion: 3 } : {}),
  });
  const start = () =>
    sent.findLast(
      (message): message is HostIntegrationsDisplayStart =>
        message.type === "host.integrations.display.start",
    )!;
  return {
    sent: (type: HostIntegrationsOperation["type"]) =>
      sent.filter((message) => message.type === type),
    allowInput: (allowed: boolean) => {
      inputAllowed = allowed;
    },
    goLive: () => {
      capture = {
        targetKey,
        runnerId,
        fence,
        target,
        streamId: DisplayStreamIdSchema.parse(`dsp_${randomUUID()}`),
        sources: [macSource],
        generation: 1,
      };
      for (const listener of listeners) listener(targetKey);
    },
    async viewer() {
      const client = socket();
      const attachment = await made.attachViewer(mac ? macSource : taskSource, owner, client.ws, {
        sharedInput: true,
        editing: mac,
      });
      return { ...client, handle: attachment.handle, state: () => client };
    },
    /** The phone's own media socket. */
    phone() {
      const client = socket();
      made.attachDataSocket(made.claimDataSocket(start().dataTicket), client.ws);
      return client;
    },
    /** What the phone says about its capture. */
    phoneState: (state: "live" | "protected", generation: number) =>
      apps.handleMessage(peer, stream, {
        ...fence,
        type: "runner.integrations.display.state",
        display: "main",
        streamId: start().streamId,
        state,
        generation,
        width: 360,
        height: 640,
        rotation: 0,
      }),
    frame: (sequence: number, options: { key?: boolean; generation?: number } = {}) =>
      encodeDisplayMediaFrame(
        {
          streamId: start().streamId,
          generation: options.generation ?? 1,
          sequence,
          ptsUs: sequence * 33_333,
          key: options.key ?? false,
          ...(options.key ? { codec: "avc1.42E01E" } : {}),
          width: 360,
          height: 640,
        },
        new Uint8Array([0, 0, 0, 1, 101, 255]),
      ),
    deviceId: DeviceIdSchema.parse(runnerId),
  };
}

/** Nothing happens before `ms`, and it has happened by `ms + slackMs`. */
async function happensAt(ms: number, happened: () => boolean) {
  await vi.advanceTimersByTimeAsync(ms - 1);
  expect(happened(), `before ${ms} ms`).toBe(false);
  await vi.advanceTimersByTimeAsync(1 + slackMs);
  expect(happened(), `by ${ms + slackMs} ms`).toBe(true);
}

describe("phone display deadlines when both ends fall silent", () => {
  it("ends a viewer retryably when the phone never opens its media socket", async () => {
    const f = await fixture();
    const viewer = await f.viewer();
    await vi.advanceTimersByTimeAsync(50_000);
    expect(viewer.state().closed).toBeUndefined();
    await vi.advanceTimersByTimeAsync(12_000);
    expect(viewer.state().closed).toMatchObject({ code: 1013 });
  });

  it("tells the phone to stop when its last viewer stayed away, and not when one came back", async () => {
    const f = await fixture();
    const first = await f.viewer();
    const phone = f.phone();
    await f.phoneState("live", 1);
    phone.emit(f.frame(1, { key: true }));
    first.close();
    await vi.advanceTimersByTimeAsync(displayDemandGraceMs - 1_000);
    const back = await f.viewer();
    await f.phoneState("live", 2);
    phone.emit(f.frame(2, { key: true, generation: 2 }));
    back.handle({ type: "display.ack", sequence: 2 });
    await vi.advanceTimersByTimeAsync(displayDemandGraceMs * 4);
    expect(f.sent("host.integrations.display.stop")).toEqual([]);
    expect(back.state().closed).toBeUndefined();
    back.close();
    await happensAt(
      displayDemandGraceMs,
      () => f.sent("host.integrations.display.stop").length > 0,
    );
  });

  it("tells the phone to stop within a minute, though the clock was set back meanwhile", async () => {
    const f = await fixture();
    const viewer = await f.viewer();
    f.phone();
    await f.phoneState("live", 1);
    viewer.close();
    const wrongMs = 60 * 60_000;
    vi.setSystemTime(Date.now() - wrongMs);
    await vi.advanceTimersByTimeAsync(displayDemandGraceMs + slackMs);
    vi.setSystemTime(Date.now() + wrongMs);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(f.sent("host.integrations.display.stop")).toHaveLength(1);
  });

  it("ends a returned viewer retryably when no new picture follows within 2 s", async () => {
    const f = await fixture();
    const first = await f.viewer();
    const phone = f.phone();
    await f.phoneState("live", 1);
    phone.emit(f.frame(1, { key: true }));
    first.close();
    await vi.advanceTimersByTimeAsync(1_000);
    const back = await f.viewer();
    await happensAt(2_000, () => back.state().closed !== undefined);
    expect(back.state().closed).toMatchObject({ code: 1013 });
  });

  it("closes a viewer that stopped acknowledging, though the screen went still", async () => {
    const f = await fixture();
    const viewer = await f.viewer();
    const phone = f.phone();
    await f.phoneState("live", 1);
    for (let sequence = 1; sequence <= 12; sequence++)
      phone.emit(f.frame(sequence, { key: sequence === 1 }));
    await happensAt(displaySlowViewerCloseMs, () => viewer.state().closed !== undefined);
    expect(viewer.state().closed).toMatchObject({ code: 1013 });
  });

  it("asks for the key a second joiner still needs, with no further frame to prompt it", async () => {
    const f = await fixture();
    await f.viewer();
    f.phone();
    await f.phoneState("live", 1);
    // No key was cached, so each joiner needs one; the first request was just sent.
    await f.viewer();
    const before = f.sent("host.integrations.display.refresh").length;
    expect(before).toBe(1);
    await vi.advanceTimersByTimeAsync(500);
    await f.viewer();
    await vi.advanceTimersByTimeAsync(2_000 + slackMs);
    expect(f.sent("host.integrations.display.refresh").length).toBeGreaterThan(before);
  });

  it("keeps no timer once its streams have ended", async () => {
    const f = await fixture();
    const viewer = await f.viewer();
    viewer.close();
    await vi.advanceTimersByTimeAsync(displayDemandGraceMs + slackMs);
    expect(hub!.hasStreamForDevice(f.deviceId)).toBe(false);
    hub!.close();
    const idle = vi.getTimerCount();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(vi.getTimerCount()).toBe(idle);
  });
});

describe("Mac window control when both ends fall silent", () => {
  it("tells an idle viewer within 5 s that its approval to type was removed, or given", async () => {
    const f = await fixture({ mac: true });
    const viewer = await f.viewer();
    f.goLive();
    await vi.advanceTimersByTimeAsync(0);
    const typing = () =>
      viewer
        .state()
        .json()
        .findLast((message) => message.type === "display.state")?.sharedInput;
    expect(typing()).toBe(1);
    f.allowInput(false);
    await vi.advanceTimersByTimeAsync(5_000 + 2 * slackMs);
    expect(typing()).toBeUndefined();
    f.allowInput(true);
    await vi.advanceTimersByTimeAsync(5_000 + 2 * slackMs);
    expect(typing()).toBe(1);
    expect(viewer.state().closed).toBeUndefined();
  });
});
