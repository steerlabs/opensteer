import { once } from "node:events";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { z } from "zod";
import { createId } from "@opensteer/core";
import {
  MediaRecordType,
  decodeMediaRecord,
  encodeAckRecord,
  type MediaFrameRecord,
} from "@opensteer/media";
import { MediaUplink } from "@opensteer/runner-client";
import { WebSocketServer } from "ws";
import { expect, it, vi } from "vitest";
import {
  ComputerUseBridgeRequestSchema,
  HostIntegrationsDisplayResolveSchema,
  HostIntegrationsMediaStartSchema,
  HostIntegrationsMediaDemandSchema,
  RunnerAuxiliaryFrameFenceSchema,
  DisplaySourceSchema,
  DisplayStreamIdSchema,
  encodeDisplayMediaFrame,
  decodeDisplayMediaFrame,
  macWindowVideoParams,
  HostIntegrationsMacOwnerInputSchema,
  HostIntegrationsMacOwnerInputResetSchema,
  type ComputerUseBridgeRequest,
} from "@opensteer/protocol";
import { ComputerUseBridgeDeadlineError } from "./computer-use-bridge-client.js";
import { ComputerUseHandler } from "./computer-use-handler.js";
import {
  MacWindowVideoRelay,
  mergeQueuedOwnerInput,
  type MacVideoEvent,
} from "./mac-window-video-relay.js";

const fence = RunnerAuxiliaryFrameFenceSchema.parse({
  runnerId: createId("runner"),
  bootId: "rbt_00000000-0000-4000-8000-000000000001",
  connectionId: "rcn_00000000-0000-4000-8000-000000000002",
  connectionLeaseId: "rls_00000000-0000-4000-8000-000000000003",
  auxiliaryStreamId: "rax_00000000-0000-4000-8000-000000000004",
  connectionGeneration: 1,
  module: "integrations",
});

const source = DisplaySourceSchema.parse({
  kind: "owner-view",
  viewId: "cvw_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  generation: 1,
});
const streamId = DisplayStreamIdSchema.parse("dsp_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
const bindingId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const attachmentToken = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

it.each([
  "unconfirmed-profile",
  "previous-desktop",
  "previous-helper",
  "current",
  "unsupported",
  "lost",
  "timeout",
  "owner-budget",
  "readiness",
  "warm-readiness",
  "unchanged-readiness",
  "warm-unchanged-readiness",
  "readiness-failed",
  "readiness-revoked",
  "uncached-readiness-revoked",
  "uncached-unchanged-readiness",
  "previous-desktop-unchanged-readiness",
  "previous-helper-unchanged-readiness",
] as const)(
  "negotiates %s before extended resolution and streams passive Mac media",
  async (peer) => {
    const desktop = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    const host = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    let handler: ComputerUseHandler | undefined;
    let relay: MacWindowVideoRelay | undefined;
    const requests: ComputerUseBridgeRequest[] = [];
    const events: MacVideoEvent[] = [];
    const received: MediaFrameRecord[] = [];
    let uplink: MediaUplink | undefined;
    const credits: unknown[] = [];
    const waitingInputs: { timeout: number | undefined; reply: () => void }[] = [];
    let now = 10;
    const wallOffset = Date.now() + 9_000;
    const clock =
      peer === "owner-budget"
        ? vi.spyOn(performance, "now").mockImplementation(() => now)
        : undefined;
    const wallClock =
      peer === "owner-budget"
        ? vi.spyOn(Date, "now").mockImplementation(() => wallOffset)
        : undefined;
    let supported = true;
    let readinessFailed = false;
    let permissionRevoked = false;
    const unchangedReadiness = peer.endsWith("unchanged-readiness");
    const legacy = peer.startsWith("previous-");
    let sendMedia = (_sequence: number) => {};
    let changeReadiness = () => {};
    let ownerEvent = (_source: typeof source) => {};
    const media = encodeDisplayMediaFrame(
      {
        streamId,
        generation: 1,
        sequence: 0,
        ptsUs: 0,
        key: true,
        codec: "avc1.42E01E",
        width: 320,
        height: 240,
      },
      peer === "current"
        ? new Uint8Array(2 * 1_048_576).fill(255)
        : new Uint8Array([0, 0, 0, 1, 101, 255]),
    );
    const oldResolve = z.strictObject({ source: DisplaySourceSchema });
    try {
      await Promise.all([once(desktop, "listening"), once(host, "listening")]);
      const desktopAddress = desktop.address();
      const hostAddress = host.address();
      if (
        !desktopAddress ||
        typeof desktopAddress === "string" ||
        !hostAddress ||
        typeof hostAddress === "string"
      )
        throw Error("Missing test ports");
      desktop.on("connection", (socket, request) => {
        if (request.url?.startsWith("/computer-use/display/")) {
          expect(request.url).toBe(`/computer-use/display/${attachmentToken}`);
          socket.on("message", (raw) => credits.push(JSON.parse(String(raw))));
          sendMedia = (sequence) =>
            socket.send(
              encodeDisplayMediaFrame(
                {
                  ...decodeDisplayMediaFrame(media).header,
                  sequence,
                },
                decodeDisplayMediaFrame(media).payload,
              ),
              { binary: true },
            );
          socket.send(media, { binary: true });
          return;
        }
        ownerEvent = (source) =>
          socket.send(
            JSON.stringify({
              kind: "event",
              event: "display.owner-input",
              params: {
                streamId,
                source,
                message: {
                  type: "display.editing",
                  generation: 1,
                  context: {
                    contextId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
                    field: null,
                    caret: null,
                  },
                },
              },
            }),
          );
        changeReadiness = () => {
          if (peer === "readiness-failed") readinessFailed = true;
          else if (peer === "readiness-revoked" || peer === "uncached-readiness-revoked")
            permissionRevoked = true;
          else if (!unchangedReadiness) supported = false;
          socket.send(JSON.stringify({ kind: "event", event: "grants.changed" }));
        };
        socket.on("message", (raw) => {
          const frame = ComputerUseBridgeRequestSchema.parse(JSON.parse(String(raw)));
          requests.push(frame);
          const answer = (result: unknown) =>
            socket.send(
              JSON.stringify({
                kind: "response",
                id: frame.id,
                result,
              }),
            );
          if (frame.method === "permissions.get") {
            if (readinessFailed) {
              socket.send(
                JSON.stringify({
                  kind: "response",
                  id: frame.id,
                  error: { code: "failed", message: "Readiness could not be verified" },
                }),
              );
              return;
            }
            answer({
              ...(peer === "current" || peer === "unconfirmed-profile" ? { videoProfile: 1 } : {}),
              computerUseVersion: 2,
              ownerViewVersion: 3,
              ...(supported && !legacy && request.headers["x-opensteer-mac-owner-input"] === "2"
                ? { ownerInputVersion: 2 }
                : {}),
              permissions: {
                accessibility: "granted",
                screenRecording: permissionRevoked ? "denied" : "granted",
              },
            });
          } else if (frame.method === "display.resolve") {
            const parsed = (
              peer.startsWith("previous-desktop")
                ? oldResolve
                : macWindowVideoParams["display.resolve"]
            ).safeParse(frame.params);
            if (!parsed.success) {
              socket.send(
                JSON.stringify({
                  kind: "response",
                  id: frame.id,
                  error: { code: "failed", message: "Previous Desktop requires baseline resolve" },
                }),
              );
              return;
            }
            answer({
              target: {
                kind: "mac-window",
                bindingId,
                ...(supported && !legacy ? { editingVersion: 1 } : {}),
              },
              windowId: "win_00000000-0000-4000-8000-000000000042",
            });
          } else if (frame.method === "display.start") answer({ attachmentToken });
          else if (frame.method === "display.input") {
            if (peer === "owner-budget") {
              const { sequence } = macWindowVideoParams["display.input"].parse(frame.params);
              // The fake helper may have delivered a prefix while its next read is stalled.
              waitingInputs.push({
                timeout: frame.timeoutMs,
                reply: () => answer({ sequence, outcome: "dispatched" }),
              });
            } else if (peer === "lost") socket.terminate();
            else
              socket.send(
                JSON.stringify({
                  kind: "response",
                  id: frame.id,
                  error: {
                    code: peer === "timeout" ? "outcome-unknown" : "unsupported",
                    message: "fixture refusal",
                  },
                }),
              );
          } else answer({});
        });
      });
      host.on("connection", (socket, request) => {
        expect(request.url).toBe("/internal/v1/media");
        expect(request.headers.authorization).toBe("Bearer fixture.ticket.value");
        socket.on("message", (raw, binary) => {
          expect(binary).toBe(true);
          const record = decodeMediaRecord(new Uint8Array(raw as Buffer));
          if (record.type !== MediaRecordType.FRAME) return;
          received.push(record);
          socket.send(
            encodeAckRecord(record.header.stream, record.header.epoch, record.header.sequence),
            { binary: true },
          );
        });
      });
      handler = new ComputerUseHandler({
        bridge: {
          token: "fixture-only",
          url: new URL(`http://127.0.0.1:${desktopAddress.port}/computer-use`),
        },
      });
      uplink = new MediaUplink({
        transport: {
          hostOrigin: new URL(`http://127.0.0.1:${hostAddress.port}`),
          mode: "development",
        },
        requestTicket: async () => undefined,
      });
      uplink.activate();
      await uplink.connectWithTicket("fixture.ticket.value");
      await expect.poll(() => uplink!.connected).toBe(true);
      relay = new MacWindowVideoRelay(handler, uplink, async (event) => {
        events.push(event);
      });
      relay.handle(
        HostIntegrationsDisplayResolveSchema.parse({
          ...fence,
          type: "host.integrations.display.resolve",
          requestId: "resolve",
          source,
          ownerInputVersion: 2,
          timeoutMs: 5_000,
        }),
      );
      await expect
        .poll(() => events.find((e) => e.type === "runner.integrations.display.resolved"))
        .toMatchObject({ target: { kind: "mac-window", bindingId } });
      const resolved = events.find(
        (event) => event.type === "runner.integrations.display.resolved",
      );
      expect(resolved?.target).toEqual({
        kind: "mac-window",
        bindingId,
        ...(supported && !legacy ? { editingVersion: 1 } : {}),
      });
      expect(requests.slice(0, 2).map((r) => r.method)).toEqual([
        "permissions.get",
        "display.resolve",
      ]);
      expect(requests.find((r) => r.method === "display.resolve")?.params).toEqual({
        source,
        ...(supported && !legacy ? { ownerInputVersion: 2 } : {}),
      });
      if (peer.startsWith("uncached-")) handler.releaseSessions();
      relay.handle(
        HostIntegrationsMediaStartSchema.parse({
          ...fence,
          type: "host.integrations.media.start",
          stream: 7,
          streamId,
          target: { kind: "mac-window", bindingId },
          sources: [source],
          maxLongSide: 1280,
          maxFps: 60,
          maxBitrate: null,
          timeoutMs: 5_000,
        }),
      );
      await expect.poll(() => received.length).toBe(1);
      const helperFrame = decodeDisplayMediaFrame(media);
      expect(received[0]?.header).toMatchObject({
        stream: 7,
        epoch: 1,
        sequence: 0,
        keySequence: 0,
        width: 320,
        height: 240,
      });
      expect(Buffer.from(received[0]!.payload).equals(Buffer.from(helperFrame.payload))).toBe(true);
      // The bridge negotiates the rate profile: a helper without it gets 30 fps and no cap.
      const profile = peer === "current" || peer === "unconfirmed-profile";
      const started = requests.find((r) => r.method === "display.start");
      expect(started?.params).toMatchObject({ maxFps: profile ? 60 : 30 });
      if (profile) expect(started?.params).toHaveProperty("maxBitrate", null);
      else expect(started?.params).not.toHaveProperty("maxBitrate");
      for (const [index, maxBitrate] of [900_000, null].entries()) {
        const count = requests.filter((r) => r.method === "display.demand").length;
        relay.handle(
          HostIntegrationsMediaDemandSchema.parse({
            ...fence,
            type: "host.integrations.media.demand",
            streamId,
            revision: index + 1,
            sources: [source],
            maxBitrate,
          }),
        );
        await vi.waitFor(
          () =>
            expect(requests.filter((r) => r.method === "display.demand")).toHaveLength(count + 1),
          { timeout: 2_000 },
        );
        const params = requests.filter((r) => r.method === "display.demand").at(-1)?.params;
        if (profile) expect(params).toHaveProperty("maxBitrate", maxBitrate);
        else expect(params).not.toHaveProperty("maxBitrate");
      }
      await expect.poll(() => credits).toEqual([{ type: "display.ack", sequence: 0 }]);
      if (peer.startsWith("uncached-")) expect(handler.ownerViewVersion()).toBeUndefined();
      if (peer === "current") {
        const otherSource = DisplaySourceSchema.parse({
          kind: "owner-view",
          viewId: "cvw_bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
          generation: 1,
        });
        ownerEvent(otherSource);
        ownerEvent(source);
        await expect
          .poll(() =>
            events.filter((event) => event.type === "runner.integrations.mac-owner.event"),
          )
          .toHaveLength(1);
        expect(
          events.find((event) => event.type === "runner.integrations.mac-owner.event"),
        ).toMatchObject({ source });
        relay.handle(
          HostIntegrationsMacOwnerInputSchema.parse({
            ...fence,
            type: "host.integrations.mac-owner.input",
            streamId,
            source: otherSource,
            geometry: 1,
            sequence: 0,
            events: [{ kind: "copy", contextId: "00000000-0000-4000-8000-000000000001" }],
          }),
        );
        relay.handle(
          HostIntegrationsMacOwnerInputResetSchema.parse({
            ...fence,
            type: "host.integrations.mac-owner.input-reset",
            streamId,
            source,
          }),
        );
        await expect
          .poll(() => requests.filter((request) => request.method === "display.input-reset"))
          .toHaveLength(1);
        expect(requests.filter((request) => request.method === "display.input")).toHaveLength(0);
      }
      if (peer === "owner-budget") {
        const began = now;
        const input = (sequence: number, timeoutMs = 9_000) =>
          relay!.handle(
            HostIntegrationsMacOwnerInputSchema.parse({
              ...fence,
              type: "host.integrations.mac-owner.input",
              streamId,
              source,
              geometry: 1,
              sequence,
              timeoutMs,
              events: [
                { kind: "key", action: "down", key: "a", code: "KeyA", modifiers: [], text: "a" },
                { kind: "key", action: "up", key: "a", code: "KeyA", modifiers: [] },
              ],
            }),
          );
        const results = () =>
          events.flatMap((event) =>
            event.type === "runner.integrations.mac-owner.event" &&
            event.message.type === "display.input.result"
              ? [event.message]
              : [],
          );
        input(0);
        await vi.waitFor(() => expect(waitingInputs).toHaveLength(1));
        input(1);
        now = began + 3_000;
        waitingInputs[0]!.reply();
        await vi.waitFor(() => expect(waitingInputs).toHaveLength(2));
        const timeouts = waitingInputs.map(({ timeout }) => timeout);
        now = began + 11_000;
        waitingInputs[1]!.reply();
        await vi.waitFor(() => expect(results()).toHaveLength(2));
        expect.soft(timeouts).toEqual([8_500, 5_500]);
        expect(results()).toMatchObject([
          { sequence: 0, outcome: "dispatched" },
          { sequence: 1, outcome: "unknown" },
        ]);
        await vi.waitFor(() =>
          expect(requests.filter(({ method }) => method === "display.input-reset")).toHaveLength(1),
        );

        input(2);
        await vi.waitFor(() => expect(waitingInputs).toHaveLength(3));
        relay.handle(
          HostIntegrationsMacOwnerInputResetSchema.parse({
            ...fence,
            type: "host.integrations.mac-owner.input-reset",
            streamId,
            source,
          }),
        );
        await vi.waitFor(() =>
          expect(requests.filter(({ method }) => method === "display.input-reset")).toHaveLength(2),
        );
        expect(results()).toHaveLength(2);
        waitingInputs[2]!.reply();
        await vi.waitFor(() => expect(results()).toHaveLength(3));

        input(3);
        await vi.waitFor(() => expect(waitingInputs).toHaveLength(4));
        input(4, 1_000);
        now += 2_000;
        waitingInputs[3]!.reply();
        await vi.waitFor(() => expect(results()).toHaveLength(5));
        expect(results().at(-1)).toMatchObject({ sequence: 4, outcome: "refused" });
        expect(waitingInputs).toHaveLength(4);
        await vi.waitFor(() =>
          expect(requests.filter(({ method }) => method === "display.input-reset")).toHaveLength(3),
        );
      }
      if (["unsupported", "lost", "timeout"].includes(peer)) {
        if (peer === "timeout")
          vi.spyOn(handler, "videoRequest").mockRejectedValueOnce(
            new ComputerUseBridgeDeadlineError("display.input", true),
          );
        relay.handle(
          HostIntegrationsMacOwnerInputSchema.parse({
            ...fence,
            type: "host.integrations.mac-owner.input",
            streamId,
            source,
            sequence: 0,
            geometry: 1,
            events: [{ kind: "copy", contextId: "00000000-0000-4000-8000-000000000001" }],
          }),
        );
        await expect
          .poll(() =>
            events.find(
              (event) =>
                event.type === "runner.integrations.mac-owner.event" &&
                event.message.type === "display.input.result",
            ),
          )
          .toMatchObject({
            message: {
              outcome: peer === "unsupported" ? "refused" : "unknown",
              reason: peer === "unsupported" ? "unsupported" : "unavailable",
            },
          });
      }
      if (unchangedReadiness || peer === "readiness-failed") {
        if (peer === "warm-unchanged-readiness")
          relay.handle(
            HostIntegrationsMediaDemandSchema.parse({
              ...fence,
              type: "host.integrations.media.demand",
              streamId,
              revision: 3,
              sources: [],
              warm: { sources: [source], durationMs: 1000 },
            }),
          );
        const reads = () => requests.filter(({ method }) => method === "permissions.get").length;
        const repeats = peer === "unchanged-readiness" ? 10 : 1;
        for (let index = 0; index < repeats; index++) {
          const before = reads();
          changeReadiness();
          await vi.waitFor(() =>
            expect(reads(), "A grants hint must revalidate active or warm media").toBeGreaterThan(
              before,
            ),
          );
          if (peer === "readiness-failed") {
            await vi.waitFor(() =>
              expect(
                events.some((event) => event.type === "runner.integrations.display.source-changed"),
              ).toBe(true),
            );
            await vi.waitFor(() =>
              expect(requests.some(({ method }) => method === "display.stop")).toBe(true),
            );
          } else {
            await handler.permissions();
            sendMedia(index + 1);
            await vi.waitFor(() =>
              expect(received, "The same media attachment must carry the next frame").toHaveLength(
                index + 2,
              ),
            );
            expect(
              events.filter((event) => event.type === "runner.integrations.display.source-changed"),
            ).toEqual([]);
            expect(requests.filter(({ method }) => method === "display.stop")).toEqual([]);
            expect(requests.filter(({ method }) => method === "display.start")).toHaveLength(1);
          }
        }
      }
      if (peer === "lost") {
        expect(
          events.some((event) => event.type === "runner.integrations.display.source-changed"),
        ).toBe(true);
      }
      if (peer === "readiness-revoked" || peer === "uncached-readiness-revoked") {
        changeReadiness();
        await vi.waitFor(() =>
          expect(
            events.some((event) => event.type === "runner.integrations.display.source-changed"),
          ).toBe(true),
        );
        await vi.waitFor(() =>
          expect(requests.some(({ method }) => method === "display.stop")).toBe(true),
        );
      }
      if (peer === "readiness" || peer === "warm-readiness") {
        if (peer === "warm-readiness")
          relay.handle(
            HostIntegrationsMediaDemandSchema.parse({
              ...fence,
              type: "host.integrations.media.demand",
              streamId,
              revision: 3,
              sources: [],
              warm: { sources: [source], durationMs: 1000 },
            }),
          );
        changeReadiness();
        await expect
          .poll(() =>
            events.some(
              (event) =>
                event.type === "runner.integrations.display.source-changed" &&
                event.source.kind === "owner-view",
            ),
          )
          .toBe(true);
        relay.handle(
          HostIntegrationsDisplayResolveSchema.parse({
            ...fence,
            type: "host.integrations.display.resolve",
            requestId: "after-readiness-loss",
            source,
            ownerInputVersion: 2,
            timeoutMs: 5_000,
          }),
        );
        await expect
          .poll(() =>
            events.find(
              (event) =>
                event.type === "runner.integrations.display.resolved" &&
                event.requestId === "after-readiness-loss",
            ),
          )
          .toMatchObject({ target: { kind: "mac-window", bindingId } });
        const baseline = events.find(
          (event) =>
            event.type === "runner.integrations.display.resolved" &&
            event.requestId === "after-readiness-loss",
        );
        expect(
          baseline?.type === "runner.integrations.display.resolved" ? baseline.target : null,
        ).toEqual({ kind: "mac-window", bindingId });
      }
      const out =
        process.env.OPENSTEER_MAC_BRIDGE_COMPAT_ARTIFACT_DIR ??
        (await mkdtemp(path.join(tmpdir(), "opensteer-mac-bridge-compat-")));
      await mkdir(out, { recursive: true });
      await writeFile(
        path.join(out, `${peer}.json`),
        JSON.stringify(
          {
            peer,
            passed: true,
            requests,
            events,
            exactMediaBytes: received[0]?.payload.byteLength,
            credits,
            boundary: "real Runner and loopback sockets; previous Desktop strict resolve schema",
          },
          null,
          2,
        ),
      );
      console.info(`Mac bridge compatibility evidence: ${out}/${peer}.json`);
    } finally {
      clock?.mockRestore();
      wallClock?.mockRestore();
      void relay?.close();
      uplink?.deactivate();
      handler?.close();
      for (const server of [desktop, host]) {
        for (const socket of server.clients) socket.terminate();
        await new Promise<void>((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        );
      }
    }
  },
);

it("coalesces queued Mac moves and same-anchor scrolls while refusing cross-anchor or stale-interval merges and fanning out receipts", async () => {
  const makeScroll = (
    seq: number,
    x: number,
    y: number,
    dx: number,
    dy: number,
    arrivedAt: number,
    deadline = arrivedAt + 10_000,
  ) => ({
    source: "owner:a",
    bytes: 64,
    value: {
      ...HostIntegrationsMacOwnerInputSchema.parse({
        ...fence,
        type: "host.integrations.mac-owner.input",
        streamId,
        source,
        geometry: 1,
        sequence: seq,
        events: [{ kind: "scroll", x, y, dx, dy }],
      }),
      arrivedAt,
      inputDeadline: deadline,
    },
  });

  // Same-anchor scroll within gesture interval merges and keeps initial anchor + charges overhead.
  const merged = mergeQueuedOwnerInput(
    makeScroll(1, 0.25, 0.5, 0, 0.1, 1_000, 11_000),
    makeScroll(2, 0.252, 0.501, 0, 0.15, 1_016, 11_016),
  );
  expect(merged).not.toBeNull();
  expect(merged!.logicalCount).toBe(2);
  expect(merged!.value.events[0]).toEqual({ kind: "scroll", x: 0.25, y: 0.5, dx: 0, dy: 0.25 });
  expect(merged!.value.mergedSequences).toEqual([1]);
  expect(merged!.value.sequence).toBe(2);
  expect(merged!.value.arrivedAt).toBe(1_000);
  expect(merged!.value.inputDeadline).toBe(11_000);

  // Different-anchor scroll (another pane/popup) MUST NOT merge.
  expect(
    mergeQueuedOwnerInput(
      makeScroll(1, 0.25, 0.5, 0, 0.1, 1_000),
      makeScroll(2, 0.75, 0.5, 0, 0.1, 1_016),
    ),
  ).toBeNull();

  // Scroll outside the bounded 250 ms arrival interval MUST NOT merge even when deadlines match
  // (e.g. arriving 500 ms apart with remaining timeouts of 9,000 and 8,500 ms).
  expect(
    mergeQueuedOwnerInput(
      makeScroll(1, 0.25, 0.5, 0, 0.1, 1_000, 10_000),
      makeScroll(2, 0.25, 0.5, 0, 0.1, 1_500, 10_000),
    ),
  ).toBeNull();

  // Perpendicular horizontal -> vertical scroll MUST NOT merge into diagonal.
  expect(
    mergeQueuedOwnerInput(
      makeScroll(1, 0.25, 0.5, 0.1, 0, 1_000),
      makeScroll(2, 0.25, 0.5, 0, 0.1, 1_016),
    ),
  ).toBeNull();

  // End-to-end relay check: queued moves coalesce into one helper RPC and fan out individual receipts.
  const desktop = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  const host = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  let handler: ComputerUseHandler | undefined;
  let relay: MacWindowVideoRelay | undefined;
  let uplink: MediaUplink | undefined;
  const dispatchedInputs: Array<{ sequence: number; events: unknown[] }> = [];
  const waiting: Array<() => void> = [];
  const events: MacVideoEvent[] = [];
  let startCount = 0;
  try {
    await Promise.all([once(desktop, "listening"), once(host, "listening")]);
    const desktopAddress = desktop.address();
    const hostAddress = host.address();
    if (
      !desktopAddress ||
      typeof desktopAddress === "string" ||
      !hostAddress ||
      typeof hostAddress === "string"
    )
      throw Error("Missing test ports");
    desktop.on("connection", (socket, request) => {
      if (request.url?.startsWith("/computer-use/display/")) return;
      socket.on("message", (raw) => {
        const req = ComputerUseBridgeRequestSchema.parse(JSON.parse(String(raw)));
        const answer = (result: unknown) =>
          socket.send(JSON.stringify({ kind: "response", id: req.id, result }));
        if (req.method === "permissions.get") {
          answer({
            videoProfile: 1,
            computerUseVersion: 2,
            ownerViewVersion: 3,
            ownerInputVersion: 2,
            permissions: { accessibility: "granted", screenRecording: "granted" },
          });
        } else if (req.method === "display.start") {
          startCount += 1;
          answer({ attachmentToken });
        } else if (req.method === "display.input") {
          const params = macWindowVideoParams["display.input"].parse(req.params);
          dispatchedInputs.push({ sequence: params.sequence, events: params.events });
          waiting.push(() => answer({ sequence: params.sequence, outcome: "dispatched" }));
        } else if (req.method === "display.stop") {
          answer({ stopped: true });
        }
      });
    });
    handler = new ComputerUseHandler({
      bridge: {
        token: "test-token",
        url: new URL(`http://127.0.0.1:${desktopAddress.port}/computer-use`),
      },
    });
    uplink = new MediaUplink({
      transport: {
        hostOrigin: new URL(`http://127.0.0.1:${hostAddress.port}`),
        mode: "development",
      },
      requestTicket: async () => undefined,
    });
    uplink.activate();
    await uplink.connectWithTicket("fixture.ticket.value");
    await expect.poll(() => uplink!.connected).toBe(true);
    relay = new MacWindowVideoRelay(handler, uplink, async (event) => {
      events.push(event);
    });
    relay.handle(
      HostIntegrationsMediaStartSchema.parse({
        ...fence,
        type: "host.integrations.media.start",
        streamId,
        stream: 7,
        target: { kind: "mac-window", bindingId },
        sources: [source],
        maxLongSide: 1280,
        maxFps: 60,
        maxBitrate: 4_000_000,
        timeoutMs: 5_000,
      }),
    );
    await expect.poll(() => startCount).toBe(1);

    // Send 4 rapid pointer moves while #1 is in flight -> #2, #3, #4 coalesce into one RPC (#4)
    // and fan out receipts for sequences 1, 2, 3, and 4.
    for (const [seq, x] of [
      [1, 0.1],
      [2, 0.2],
      [3, 0.3],
      [4, 0.4],
    ] as const) {
      relay.handle(
        HostIntegrationsMacOwnerInputSchema.parse({
          ...fence,
          type: "host.integrations.mac-owner.input",
          streamId,
          source,
          geometry: 1,
          sequence: seq,
          events: [{ kind: "mouse", phase: "move", x, y: 0.5, button: "none", modifiers: [] }],
        }),
      );
    }
    await vi.waitFor(() => expect(waiting.length).toBe(1));
    waiting.shift()!();
    await vi.waitFor(() => expect(waiting.length).toBe(1));
    waiting.shift()!();

    const receipts = () =>
      events
        .filter((e) => e.type === "runner.integrations.mac-owner.event")
        .map((e) => (e.message.type === "display.input.result" ? e.message : null))
        .filter((m): m is NonNullable<typeof m> => m !== null);

    await vi.waitFor(() => expect(receipts()).toHaveLength(4));
    expect(dispatchedInputs).toHaveLength(2);
    expect(dispatchedInputs[0]!.sequence).toBe(1);
    expect(dispatchedInputs[1]!.sequence).toBe(4);
    expect(receipts().map((r) => [r.sequence, r.outcome])).toEqual([
      [1, "dispatched"],
      [2, "dispatched"],
      [3, "dispatched"],
      [4, "dispatched"],
    ]);
  } finally {
    void relay?.close();
    uplink?.deactivate();
    handler?.close();
    for (const server of [desktop, host]) {
      for (const socket of server.clients) socket.terminate();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  }
});
