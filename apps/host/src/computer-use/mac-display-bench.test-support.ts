import { generateKeyPairSync, randomUUID } from "node:crypto";
import Fastify from "fastify";
import { createId } from "@opensteer/core";
import {
  MediaRecordType,
  decodeMediaRecord,
  peekMediaRecord,
  readAckRecord,
  readFrameHeader,
} from "@opensteer/media";
import {
  RunnerAuxiliaryFrameFenceSchema,
  sameRunnerAuxiliaryFence,
  type DisplayStreamId,
  type HostIntegrationsOperation,
} from "@opensteer/protocol";
import { MediaUplink } from "@opensteer/runner-client";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { rawDataBuffer } from "@opensteer/shared/webSocketFrame";
import { vi } from "vitest";
import { RunnerAuthenticator } from "../agents/runner-authenticator.js";
import { TabStills } from "../browser/tab-stills.js";
import { MediaHub } from "../media/media-hub.js";
import { registerMediaRoutes } from "../media/media-routes.js";
import { mediaRouter } from "../media/media-service.js";
import { NativeMediaProvider } from "../media/native-media-provider.js";
import { windowId } from "../media/native-media-provider.test-support.js";

export async function macHub(onCommand: (operation: HostIntegrationsOperation) => void) {
  const app = Fastify();
  const ownerId = createId("user");
  const computerId = createId("device");
  const source = { kind: "owner-view", viewId: `cvw_${randomUUID()}`, generation: 1 } as const;
  const target = { kind: "mac-window", bindingId: randomUUID() } as const;
  const window = windowId();
  const fence = {
    ...RunnerAuxiliaryFrameFenceSchema.parse({
      auxiliaryStreamId: `rax_${randomUUID()}`,
      bootId: `rbt_${randomUUID()}`,
      connectionGeneration: 1,
      connectionId: `rcn_${randomUUID()}`,
      connectionLeaseId: `rls_${randomUUID()}`,
      module: "integrations",
      runnerId: createId("runner"),
    }),
    module: "integrations" as const,
  };
  const authenticator = new RunnerAuthenticator({
    issuancePrivateKey: generateKeyPairSync("ed25519").privateKey,
    store: {} as never,
  });
  const hub = new MediaHub({
    ...mediaRouter(
      () => {
        throw new Error("Expected a display target");
      },
      () => native,
    ),
    verifyUplinkTicket: (ticket) => authenticator.verifyMediaUplinkTicket(ticket),
    isUplinkCurrent: (claims) => sameRunnerAuxiliaryFence(fence, claims),
    onLog: (event, fields) => {
      if (process.env.OPENSTEER_MAC_BENCH_TRACE) console.log(event, fields);
    },
  });
  const native = new NativeMediaProvider({
    media: hub,
    computerApps: {
      displayStream: () => ({ mac: true, fence }),
      integrationsMediaFence: () => fence,
      resolveDisplay: async () => ({ target, windowId: window }),
      sendDisplay: async (_fence, operation) => {
        if (process.env.OPENSTEER_MAC_BENCH_TRACE) console.log(operation.type);
        onCommand(operation);
        return true;
      },
      sendIntegrationsMediaControl: async (operation) => {
        onCommand(operation);
        return true;
      },
    },
    computerUse: {
      authorizeDisplay: async () => {
        throw new Error("Expected an owner view");
      },
      isDisplaySessionLive: () => false,
      currentDisplaySourceForTab: () => null,
    },
    computerViews: {
      authorizeDisplay: async (requested, actor) => {
        if (
          actor !== ownerId ||
          requested.viewId !== source.viewId ||
          requested.generation !== source.generation
        )
          throw new Error("Unknown benchmark view");
        return { deviceId: computerId };
      },
      isDisplayLive: (requested, actor) =>
        requested.viewId === source.viewId &&
        requested.generation === source.generation &&
        actor === ownerId,
      endDisplaySource: () => undefined,
    },
    tabs: { get: async () => null, singleton: async () => null },
    nativeTabs: { windowState: async () => ({ state: "open", usedBy: [] }) },
    stills: new TabStills(),
  });
  let uplink: MediaUplink | undefined;
  const ackSamples = new Map<string, { at: number; delay: number }[]>();
  const viewerStalls = new Map<string, number>();
  const attach = hub.attachViewerSocket.bind(hub);
  vi.spyOn(hub, "attachViewerSocket").mockImplementation((socket, identity) => {
    const pending = new Map<number, number>();
    const samples = ackSamples.get(identity.authSessionId) ?? [];
    ackSamples.set(identity.authSessionId, samples);
    const send = socket.send.bind(socket);
    vi.spyOn(socket, "send").mockImplementation((data, ...args) => {
      if (data instanceof Uint8Array) {
        const { type } = peekMediaRecord(data);
        if (type === MediaRecordType.FRAME)
          pending.set(readFrameHeader(data).sequence, performance.now());
        if (type === MediaRecordType.CLOSE) {
          const record = decodeMediaRecord(data);
          if (record.type === MediaRecordType.CLOSE && record.body.reason === "slow-viewer")
            viewerStalls.set(
              identity.authSessionId,
              (viewerStalls.get(identity.authSessionId) ?? 0) + 1,
            );
        }
      }
      send(data, ...args);
    });
    socket.on("message", (raw, binary) => {
      if (!binary) return;
      const bytes = rawDataBuffer(raw);
      if (peekMediaRecord(bytes).type !== MediaRecordType.ACK) return;
      const { sequence } = readAckRecord(bytes);
      const sent = pending.get(sequence);
      const at = performance.now();
      if (sent !== undefined) samples.push({ at, delay: at - sent });
      for (const seq of pending.keys()) if (seq <= sequence) pending.delete(seq);
    });
    attach(socket, identity);
  });

  const close = async () => {
    native.close();
    uplink?.deactivate();
    await withTimeout(app.close(), 10_000, {
      timeoutError: () => new Error("Mac benchmark Host did not close"),
    });
  };
  try {
    app.get("/", async (_request, reply) =>
      reply.type("text/html").send("<!doctype html><html><body></body></html>"),
    );
    registerMediaRoutes(app, {
      hub,
      authenticator: {
        authenticateSession: async (headers) => ({
          id: headers.cookie ?? "benchmark",
          user: { id: ownerId },
        }),
      },
    });
    const origin = await withTimeout(app.listen({ host: "127.0.0.1", port: 0 }), 10_000, {
      timeoutError: () => new Error("Mac benchmark Host did not listen"),
    });
    const producer = new MediaUplink({
      transport: { hostOrigin: new URL(origin), mode: "production" },
      requestTicket: async () => {
        native.uplinkRequested(fence);
        await producer.connectWithTicket(authenticator.issueMediaUplinkTicket(fence).ticket);
      },
    });
    uplink = producer;
    producer.activate();
    producer.requestTicket();
    return {
      uplink: producer,
      ackSamples,
      viewerStalls,
      source,
      origin,
      close,
      stopped: (streamId: DisplayStreamId) =>
        native.handleEvent(computerId, {
          ...fence,
          type: "runner.integrations.media.stopped",
          streamId,
        }),
    };
  } catch (error) {
    await close();
    throw error;
  }
}
