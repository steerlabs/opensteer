import { createId } from "@opensteer/core";
import { describe, expect, it } from "vitest";
import {
  HostIntegrationsDisplayStartSchema,
  HostIntegrationsDisplayDemandSchema,
  HostToIntegrationsModuleMessageSchema,
  IntegrationsModuleEventSchema,
  computerAppMaxStatusEntries,
} from "./computer-apps.js";
import { hostApi } from "./host-api.js";
import { MachineAppStatusSchema } from "./machines.js";

const fence = {
  auxiliaryStreamId: "rax_00000000-0000-4000-8000-000000000001",
  bootId: "rbt_00000000-0000-4000-8000-000000000002",
  connectionGeneration: 1,
  connectionId: "rcn_00000000-0000-4000-8000-000000000003",
  connectionLeaseId: "rls_00000000-0000-4000-8000-000000000004",
  module: "integrations",
  runnerId: createId("runner"),
} as const;

describe("computer app auxiliary frames", () => {
  it("bounds owner window picker frames and keeps them independent of sessions and leases", () => {
    const app = { bundleId: "com.apple.Notes", displayName: "Notes", teamId: null };
    const request = {
      ...fence,
      type: "host.integrations.computer-app-windows",
      requestId: "windows-1",
      app,
      timeoutMs: 30_000,
    };
    expect(HostToIntegrationsModuleMessageSchema.parse(request)).toEqual(request);
    for (const patch of [
      { timeoutMs: 0 },
      { timeoutMs: 30_001 },
      { sessionId: "session" },
      { leaseDurationMs: 30_000 },
      { app: { ...app, extra: true } },
    ])
      expect(
        HostToIntegrationsModuleMessageSchema.safeParse({ ...request, ...patch }).success,
      ).toBe(false);
    const window = { windowId: "win_00000000-0000-4000-8000-000000000042", title: "List" };
    const response = {
      ...fence,
      type: "runner.integrations.computer-app-windows-result",
      requestId: "windows-1",
      result: { kind: "ok", value: { windows: [window] } },
    };
    expect(IntegrationsModuleEventSchema.parse(response)).toEqual(response);
    for (const windows of [Array(65).fill(window), [{ ...window, ref: "private" }]])
      expect(
        IntegrationsModuleEventSchema.safeParse({
          ...response,
          result: { kind: "ok", value: { windows } },
        }).success,
      ).toBe(false);
    expect(
      IntegrationsModuleEventSchema.parse({
        ...response,
        result: { kind: "error", code: "app-not-allowed", message: "That app is not allowed." },
      }),
    ).toMatchObject({
      result: { kind: "error", code: "app-not-allowed", message: "That app is not allowed." },
    });
    const rpc = hostApi["computer.app.windows"];
    const machineId = fence.runnerId;
    expect(rpc.payload.parse({ machineId, app })).toEqual({ machineId, app });
    expect(rpc.payload.safeParse({ machineId, app, extra: true }).success).toBe(false);
    expect(rpc.success.parse({ windows: [{ ...window, future: true }], future: true })).toEqual({
      windows: [window],
    });
  });

  it("round-trips invoke, cancel, status, and result frames", () => {
    const invoke = {
      ...fence,
      access: "read-write",
      arguments: { text: "Hello", to: { address: "person@example.com" } },
      contract: "a".repeat(43),
      definitionId: "apple-messages",
      operation: "send_message",
      requestId: "invoke-1",
      timeoutMs: 30_000,
      type: "host.integrations.invoke",
    } as const;
    const cancel = {
      ...fence,
      requestId: "invoke-1",
      type: "host.integrations.cancel",
    } as const;
    const status = {
      ...fence,
      apps: [
        {
          definitionId: "apple-messages",
          operations: [
            {
              detail: null,
              operation: "send_message",
              remedy: null,
              state: "ready",
            },
          ],
        },
      ],
      type: "runner.integrations.status",
    } as const;
    const result = {
      ...fence,
      requestId: "invoke-1",
      result: { kind: "ok", value: { accepted: true } },
      type: "runner.integrations.result",
    } as const;

    expect(HostToIntegrationsModuleMessageSchema.parse(invoke)).toEqual(invoke);
    expect(HostToIntegrationsModuleMessageSchema.parse(cancel)).toEqual(cancel);
    expect(IntegrationsModuleEventSchema.parse(status)).toEqual(status);
    expect(IntegrationsModuleEventSchema.parse(result)).toEqual(result);
  });

  it("rejects unknown result codes and oversized status inventories", () => {
    expect(
      IntegrationsModuleEventSchema.safeParse({
        ...fence,
        requestId: "invoke-1",
        result: { code: "offline", kind: "error", message: "No stream" },
        type: "runner.integrations.result",
      }).success,
    ).toBe(false);

    expect(
      IntegrationsModuleEventSchema.safeParse({
        ...fence,
        apps: Array.from({ length: computerAppMaxStatusEntries + 1 }, (_, index) => ({
          definitionId: `app-${index}`,
          operations: [],
        })),
        type: "runner.integrations.status",
      }).success,
    ).toBe(false);
  });

  it("keeps Runner status strict and Host machine status forward tolerant at every level", () => {
    const operation = {
      detail: null,
      operation: "send_message",
      remedy: "automation",
      state: "permission-required",
    } as const;
    expect(
      IntegrationsModuleEventSchema.safeParse({
        ...fence,
        apps: [
          {
            definitionId: "apple-messages",
            operations: [{ ...operation, futureOperationFact: true }],
          },
        ],
        type: "runner.integrations.status",
      }).success,
    ).toBe(false);
    expect(
      MachineAppStatusSchema.parse({
        definitionId: "apple-messages",
        futureAppFact: true,
        operations: [{ ...operation, futureOperationFact: true }],
      }),
    ).toEqual({ definitionId: "apple-messages", operations: [operation] });
  });

  it("defaults and bounds the installed-app query", () => {
    const schema = hostApi["computer.apps.installed"].payload;
    expect(schema.parse({ runnerId: fence.runnerId })).toEqual({
      runnerId: fence.runnerId,
      query: "",
      limit: 50,
      offset: 0,
      icons: false,
    });
    expect(
      schema.parse({ runnerId: fence.runnerId, query: "Notes", limit: 1, offset: 20, icons: true })
        .icons,
    ).toBe(true);
    for (const input of [{ limit: 0 }, { limit: 101 }, { offset: -1 }, { offset: 0.5 }]) {
      expect(schema.safeParse({ runnerId: fence.runnerId, ...input }).success).toBe(false);
    }
  });
});

it.each([null, 149_999, 150_000, 4_000_000, 20_000_000, 20_000_001])(
  "bounds profile bitrate %s",
  (maxBitrate) => {
    const streamId = "dsp_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const valid = maxBitrate === null || (maxBitrate >= 150_000 && maxBitrate <= 20_000_000);
    const start = {
      ...fence,
      type: "host.integrations.display.start",
      streamId,
      display: "main",
      revision: 0,
      sources: [],
      maxLongSide: 1280,
      maxFps: 60,
      dataTicket: "fixture.ticket.value",
      displayProfile: 1,
      maxBitrate,
    };
    expect(HostIntegrationsDisplayStartSchema.safeParse(start).success).toBe(valid);
    expect(
      HostIntegrationsDisplayStartSchema.safeParse({ ...start, displayProfile: undefined }).success,
    ).toBe(false);
    expect(
      HostIntegrationsDisplayDemandSchema.safeParse({
        ...fence,
        type: "host.integrations.display.demand",
        streamId,
        display: "main",
        revision: 1,
        sources: [],
        maxBitrate,
      }).success,
    ).toBe(valid);
  },
);

describe("screen driver routing tuples", () => {
  it("preserves target generations on owner, display, cancellation and Stop frames", () => {
    const route = { deviceId: "dev_00000000-0000-4000-8000-000000000005", driverGeneration: 3 };
    const sessionId = "cus_00000000-0000-4000-8000-000000000006";
    const streamId = "dsp_00000000-0000-4000-8000-000000000007";
    const viewId = "cvw_00000000-0000-4000-8000-000000000008";
    const source = { kind: "owner-view", viewId, generation: 2 };
    const display = { display: "main", streamId };
    const requests = [
      { type: "host.integrations.cancel", requestId: "request-1" },
      { type: "host.integrations.computer-use-stop-recorded", runId: createId("run"), sessionId },
      {
        type: "host.integrations.computer-view",
        version: 1,
        viewId,
        generation: 2,
        leaseDurationMs: 30000,
        target: { kind: "phone", display: "main" },
        operation: "open",
        requestId: "view-1",
        timeoutMs: 10000,
      },
      {
        type: "host.integrations.display.start",
        ...display,
        dataTicket: "fixture.ticket.value",
        revision: 1,
        sources: [source],
        maxLongSide: 1280,
        maxFps: 30,
      },
      { type: "host.integrations.display.demand", ...display, revision: 2, sources: [source] },
      { type: "host.integrations.display.stop", ...display },
      { type: "host.integrations.display.refresh", ...display },
      {
        type: "host.integrations.display.input",
        streamId,
        source,
        geometry: 1,
        sequence: 1,
        events: [{ kind: "text", insert: "fixture" }],
      },
      { type: "host.integrations.display.input-reset", streamId, source },
      { type: "host.integrations.display.power", streamId, source, sequence: 2, action: "wake" },
    ];
    const events = [
      {
        type: "runner.integrations.computer-use-event",
        event: {
          event: "session.stopped",
          params: { reason: "user", runId: createId("run"), sessionId },
        },
      },
      {
        type: "runner.integrations.computer-view-result",
        requestId: "view-1",
        result: {
          kind: "ok",
          value: { viewId, generation: 2, state: "ready", captureTargetId: null },
        },
      },
      {
        type: "runner.integrations.display.state",
        ...display,
        state: "live",
        generation: 1,
        width: 390,
        height: 844,
        rotation: 0,
      },
      {
        type: "runner.integrations.display.source-ended",
        ...display,
        source,
        reason: "owner-ended",
      },
      {
        type: "runner.integrations.display.input-result",
        streamId,
        source,
        geometry: 1,
        sequence: 1,
        outcome: "dispatched",
      },
      {
        type: "runner.integrations.display.power-result",
        streamId,
        source,
        sequence: 2,
        outcome: "dispatched",
      },
      {
        type: "runner.integrations.display.clipboard",
        streamId,
        source,
        geometry: 1,
        sequence: 3,
        outcome: "empty",
      },
    ];
    for (const [schema, frames] of [
      [HostToIntegrationsModuleMessageSchema, requests],
      [IntegrationsModuleEventSchema, events],
    ] as const) {
      for (const frame of frames) {
        const routed = { ...fence, ...route, ...frame };
        expect(schema.parse(routed)).toEqual(routed);
        expect(schema.safeParse({ ...routed, deviceId: undefined }).success).toBe(false);
        expect(schema.safeParse({ ...routed, driverGeneration: undefined }).success).toBe(false);
        expect(schema.parse({ ...fence, ...frame })).toEqual({ ...fence, ...frame });
      }
    }
  });
});

describe("native media integrations frames", () => {
  const route = { deviceId: "dev_00000000-0000-4000-8000-000000000005", driverGeneration: 3 };
  const streamId = "dsp_00000000-0000-4000-8000-000000000007";
  const sessionId = "cus_00000000-0000-4000-8000-000000000006";
  const windowId = "win_00000000-0000-4000-8000-000000000009";
  const task = { kind: "task-session", sessionId, appKey: "com.apple.Notes" };
  const owner = {
    kind: "owner-view",
    viewId: "cvw_00000000-0000-4000-8000-000000000008",
    generation: 2,
  };
  const tab = { kind: "tab", tabId: "tab_window_1" };
  const target = { kind: "mac-window", bindingId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" };
  const start = {
    type: "host.integrations.media.start",
    stream: 7,
    streamId,
    target,
    sources: [task, owner],
    maxLongSide: 1280,
    maxFps: 30,
    maxBitrate: null,
    timeoutMs: 30_000,
  };
  const requests = [
    start,
    { ...start, stream: 0xffff_ffff, sources: [], maxBitrate: 4_000_000 },
    {
      type: "host.integrations.media.demand",
      streamId,
      revision: 2,
      sources: [owner],
      warm: { sources: [owner], durationMs: 30_000 },
      maxLongSide: 640,
      maxFps: 15,
      maxBitrate: 1_000_000,
    },
    { type: "host.integrations.media.demand", streamId, revision: 3, sources: [] },
    {
      type: "host.integrations.media.demand",
      streamId,
      revision: 4,
      sources: [],
      maxBitrate: null,
    },
    { type: "host.integrations.media.refresh", streamId },
    { type: "host.integrations.media.stop", streamId },
    { type: "host.integrations.media.uplink", ticket: "fixture.ticket.value" },
  ];
  const events = [
    { type: "runner.integrations.media.stopped", streamId },
    { type: "runner.integrations.media.stopped", streamId, reason: "encoder-failed" },
    { type: "runner.integrations.media.uplink.request" },
  ];

  it("parses every frame with and without a paired route", () => {
    for (const [schema, frames] of [
      [HostToIntegrationsModuleMessageSchema, requests],
      [IntegrationsModuleEventSchema, events],
    ] as const) {
      for (const frame of frames) {
        expect(schema.parse({ ...fence, ...frame })).toEqual({ ...fence, ...frame });
        const routed = { ...fence, ...route, ...frame };
        expect(schema.parse(routed)).toEqual(routed);
        expect(schema.safeParse({ ...routed, deviceId: undefined }).success).toBe(false);
        expect(schema.safeParse({ ...routed, driverGeneration: undefined }).success).toBe(false);
        expect(schema.safeParse({ ...routed, extra: 1 }).success).toBe(false);
        expect(schema.safeParse({ ...frame }).success).toBe(false);
      }
    }
  });

  it("rejects an unknown failure reason on a stop receipt", () => {
    expect(
      IntegrationsModuleEventSchema.safeParse({
        ...fence,
        type: "runner.integrations.media.stopped",
        streamId,
        reason: "unknown-failure",
      }).success,
    ).toBe(false);
  });

  it("bounds the handle, limits and sources, and never carries a tab", () => {
    for (const patch of [
      { stream: 0 },
      { stream: 0x1_0000_0000 },
      { stream: 1.5 },
      { stream: undefined },
      { streamId: "dsp_bad" },
      { target: { ...target, bindingId: "nope" } },
      { target: undefined },
      { sources: [tab] },
      { sources: Array(9).fill(task) },
      { maxLongSide: 319 },
      { maxLongSide: 1921 },
      { maxFps: 0 },
      { maxFps: 61 },
      { maxBitrate: 149_999 },
      { maxBitrate: 20_000_001 },
      { maxBitrate: undefined },
      { timeoutMs: 0 },
      { timeoutMs: 30_001 },
      { timeoutMs: undefined },
    ]) {
      expect(
        HostToIntegrationsModuleMessageSchema.safeParse({ ...fence, ...start, ...patch }).success,
        JSON.stringify(patch),
      ).toBe(false);
    }
    const demand = { ...fence, type: "host.integrations.media.demand", streamId, revision: 1 };
    for (const patch of [
      { sources: [tab] },
      { sources: [], warm: { sources: [tab], durationMs: 1 } },
      { sources: [], revision: -1 },
      { sources: [], maxFps: 61 },
      { sources: [], stream: 7 },
    ]) {
      expect(HostToIntegrationsModuleMessageSchema.safeParse({ ...demand, ...patch }).success).toBe(
        false,
      );
    }
    expect(
      HostToIntegrationsModuleMessageSchema.safeParse({
        ...fence,
        type: "host.integrations.media.uplink",
        ticket: "not a ticket",
      }).success,
    ).toBe(false);
    expect(
      IntegrationsModuleEventSchema.safeParse({
        ...fence,
        type: "runner.integrations.media.uplink.request",
        requestId: "r1",
      }).success,
    ).toBe(false);
  });

  it("resolves an expected window for a task session and reports the window it resolved", () => {
    const resolve = {
      ...fence,
      type: "host.integrations.display.resolve",
      requestId: "resolve-1",
      source: task,
      expectedWindowId: windowId,
      timeoutMs: 5_000,
    };
    expect(HostToIntegrationsModuleMessageSchema.parse(resolve)).toEqual(resolve);
    for (const patch of [
      { source: owner },
      { source: tab, expectedWindowId: undefined },
      { expectedWindowId: "win_bad" },
    ]) {
      expect(
        HostToIntegrationsModuleMessageSchema.safeParse({ ...resolve, ...patch }).success,
      ).toBe(false);
    }
    const resolved = {
      ...fence,
      type: "runner.integrations.display.resolved",
      requestId: "resolve-1",
      target,
      windowId,
    };
    expect(IntegrationsModuleEventSchema.parse(resolved)).toEqual(resolved);
    const refused = {
      ...fence,
      type: "runner.integrations.display.resolved",
      requestId: "resolve-1",
      target: null,
      reason: "window-not-current",
    };
    expect(IntegrationsModuleEventSchema.parse(refused)).toEqual(refused);
    expect(IntegrationsModuleEventSchema.safeParse({ ...refused, windowId }).success).toBe(false);
  });
});

it("negotiates screen drivers independently of Android4 and Mac6", async () => {
  const {
    RunnerIntegrationsModuleSchema,
    runnerSupportsScreenDrivers,
    runnerIntegrationsProtocolVersion,
    androidIntegrationsProtocolVersion,
  } = await import("./runner.js");
  const { RunnerAuxiliaryWelcomeSchema } = await import("./runner-auxiliary.js");
  expect(runnerIntegrationsProtocolVersion).toBe(6);
  expect(androidIntegrationsProtocolVersion).toBe(4);
  const baseline = { platform: "darwin", protocolVersion: 6 };
  expect(RunnerIntegrationsModuleSchema.parse(baseline)).toEqual(baseline);
  expect(runnerSupportsScreenDrivers(RunnerIntegrationsModuleSchema.parse(baseline))).toBe(false);
  expect(
    runnerSupportsScreenDrivers(
      RunnerIntegrationsModuleSchema.parse({ ...baseline, screenDrivers: 1 }),
    ),
  ).toBe(true);
  expect(
    runnerSupportsScreenDrivers(
      RunnerIntegrationsModuleSchema.parse({ ...baseline, screenDrivers: 2 }),
    ),
  ).toBe(false);
  expect(
    RunnerIntegrationsModuleSchema.safeParse({
      platform: "android",
      protocolVersion: 4,
      screenDrivers: 1,
    }).success,
  ).toBe(false);
  const welcome = {
    ...fence,
    screenDrivers: 1,
    type: "host.auxiliary.welcome",
    heartbeatIntervalMs: 1000,
    serverTime: "2026-10-01T00:00:00Z",
    streamLeaseExpiresAt: "2026-10-01T00:01:00Z",
  };
  expect(RunnerAuxiliaryWelcomeSchema.parse(welcome)).toEqual(welcome);
  expect(RunnerAuxiliaryWelcomeSchema.safeParse({ ...welcome, module: "browser" }).success).toBe(
    false,
  );
});
