import { createId } from "@opensteer/core";
import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { runnerRestartingCloseCode } from "@opensteer/protocol";
import { attachRunnerAuxiliarySocket, attachRunnerSocket } from "../server.js";

describe("Host inbound Runner WebSocket frame limit (AB7)", () => {
  it("rejects inbound Runner frames larger than 1 MiB instead of raising Host inbound to 4 MiB", () => {
    const socket = Object.assign(new EventEmitter(), {
      OPEN: 1,
      close: vi.fn(),
      pause: vi.fn(),
      readyState: 1,
      resume: vi.fn(),
      send: vi.fn(),
    });
    attachRunnerSocket(
      socket as never,
      {
        issueChallenge: () => ({
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          nonce: "nonce",
          type: "host.challenge",
        }),
      } as never,
      { disconnect: vi.fn() } as never,
      vi.fn(),
      { error: vi.fn() } as never,
      vi.fn(),
    );

    const overOneMiB = Buffer.alloc(1 * 1_024 * 1_024 + 1, 0x61);
    socket.emit("message", overOneMiB, false);

    expect(socket.close).toHaveBeenCalledWith(1009, "runner input queue exceeded");
    // Clean up challenge timer via close event.
    socket.emit("close", 1009);
  });

  it.each(["sleep", "wake", "close"])(
    "keeps power in wire order during a busy heartbeat: %s",
    async (end) => {
      const socket = Object.assign(new EventEmitter(), {
        OPEN: 1,
        readyState: 1,
        bufferedAmount: 0,
        close: vi.fn(),
        pause: vi.fn(),
        resume: vi.fn(),
        send: (_data: unknown, cb: () => void) => cb(),
      });
      const uuid = crypto.randomUUID();
      const challengeId = `rch_${uuid}`;
      const fence = {
        bootId: `rbt_${uuid}`,
        connectionId: `rcn_${uuid}`,
        connectionLeaseId: `rls_${uuid}`,
        runnerId: createId("runner"),
        connectionGeneration: 1,
      };
      const gate = Promise.withResolvers<void>();
      const seen: string[] = [];
      const handle = async (_peer: unknown, message: { type: string; sentAt?: string }) => {
        seen.push(message.sentAt ?? message.type);
        if (seen.length === 1) await gate.promise;
      };
      const error = vi.fn();
      attachRunnerSocket(
        socket as never,
        {
          issueChallenge: () => ({
            challengeId,
            expiresAt: new Date(Date.now() + 60000).toISOString(),
            type: "host.challenge",
          }),
          authenticate: async () => fence,
        } as never,
        { register: async () => true, handle, disconnect: () => seen.push("closed") } as never,
        vi.fn(),
        { error } as never,
        vi.fn(),
      );
      const send = async (message: object, bytes = 0) => {
        socket.emit("message", Buffer.from(JSON.stringify(message).padEnd(bytes)), false);
        await new Promise((resolve) => setImmediate(resolve));
      };
      try {
        await send({
          type: "runner.authenticate",
          challengeId,
          descriptor: {},
          signature: "s".repeat(86),
        });
        const at = (n: number) => new Date(n * 10_000).toISOString();
        const heartbeat = (n: number) =>
          send({
            ...fence,
            type: "runner.heartbeat",
            sentAt: at(n),
            activeRunIds: [],
            activeTriggerOccurrenceIds: [],
            activeWatchActivationIds: [],
          });
        const sleep = () => send({ ...fence, type: "runner.power.sleeping" });
        await heartbeat(1);
        await heartbeat(2);
        await sleep();
        if (end === "close") {
          socket.emit("close", 1000);
          await new Promise((resolve) => setImmediate(resolve));
          expect(seen).toEqual([at(1), "runner.power.sleeping", "closed"]);
        } else {
          await heartbeat(3);
          await heartbeat(4);
          if (end === "sleep") await sleep();
          gate.resolve();
          await new Promise((resolve) => setImmediate(resolve));
          expect(seen).toEqual([
            at(1),
            at(2),
            "runner.power.sleeping",
            at(4),
            ...(end === "sleep" ? ["runner.power.sleeping"] : []),
          ]);
        }
        expect(error).not.toHaveBeenCalled();
      } finally {
        gate.resolve();
        socket.emit("close", 1000);
      }
    },
  );

  it("reserves room for receipts and controls while a full Run lane waits", async () => {
    const socket = Object.assign(new EventEmitter(), {
      OPEN: 1,
      readyState: 1,
      bufferedAmount: 0,
      close: vi.fn(),
      pause: vi.fn(),
      resume: vi.fn(),
      send: (_data: unknown, cb: () => void) => cb(),
    });
    const uuid = crypto.randomUUID();
    const challengeId = `rch_${uuid}`;
    const fence = {
      bootId: `rbt_${uuid}`,
      connectionId: `rcn_${uuid}`,
      connectionLeaseId: `rls_${uuid}`,
      runnerId: createId("runner"),
      connectionGeneration: 1,
    };
    const gate = Promise.withResolvers<void>();
    const seen: string[] = [];
    const handle = async (_peer: unknown, message: { type: string }) => {
      seen.push(message.type);
      if (message.type === "runner.run-working") await gate.promise;
    };
    const error = vi.fn();
    attachRunnerSocket(
      socket as never,
      {
        issueChallenge: () => ({
          challengeId,
          expiresAt: new Date(Date.now() + 60000).toISOString(),
          type: "host.challenge",
        }),
        authenticate: async () => fence,
      } as never,
      { register: async () => true, handle, disconnect: vi.fn() } as never,
      vi.fn(),
      { error } as never,
      vi.fn(),
    );
    const send = async (message: object, bytes = 0) => {
      socket.emit("message", Buffer.from(JSON.stringify(message).padEnd(bytes)), false);
      await new Promise((resolve) => setImmediate(resolve));
    };
    try {
      await send({
        type: "runner.authenticate",
        challengeId,
        descriptor: {},
        signature: "s".repeat(86),
      });
      const run = {
        ...fence,
        type: "runner.run-working",
        bindingGeneration: 1,
        runId: createId("run"),
        threadId: createId("thread"),
      };
      for (let i = 0; i < 8; i++) await send(run, 1024 * 1024);
      await send({
        ...fence,
        type: "runner.command-accepted",
        commandId: createId("command"),
        correlationId: "test",
      });
      await send({
        ...fence,
        type: "runner.heartbeat",
        sentAt: new Date().toISOString(),
        activeRunIds: [],
        activeTriggerOccurrenceIds: [],
        activeWatchActivationIds: [],
      });
      expect(error).not.toHaveBeenCalled();
      expect(seen).toEqual(["runner.run-working", "runner.command-accepted", "runner.heartbeat"]);
      expect(socket.close).not.toHaveBeenCalled();
      await send(run);
      expect(socket.close).toHaveBeenCalledWith(1009, "runner input queue exceeded");
    } finally {
      gate.resolve();
      socket.emit("close", 1009);
    }
  });

  it("handles the newest sign of life while a report and an earlier one still wait", async () => {
    const socket = Object.assign(new EventEmitter(), {
      OPEN: 1,
      readyState: 1,
      bufferedAmount: 0,
      close: vi.fn(),
      pause: vi.fn(),
      resume: vi.fn(),
      send: (_data: unknown, cb: () => void) => cb(),
    });
    const uuid = crypto.randomUUID();
    const challengeId = `rch_${uuid}`;
    const fence = {
      bootId: `rbt_${uuid}`,
      connectionId: `rcn_${uuid}`,
      connectionLeaseId: `rls_${uuid}`,
      runnerId: createId("runner"),
      connectionGeneration: 1,
    };
    const report = Promise.withResolvers<void>();
    const firstHeartbeat = Promise.withResolvers<void>();
    const heartbeats: number[] = [];
    const handle = async (
      _peer: unknown,
      message: { readonly type: string; readonly activeRunIds?: readonly string[] },
    ) => {
      if (message.type === "runner.settings.report") await report.promise;
      if (message.type !== "runner.heartbeat") return;
      heartbeats.push(message.activeRunIds!.length);
      if (heartbeats.length === 1) await firstHeartbeat.promise;
    };
    attachRunnerSocket(
      socket as never,
      {
        issueChallenge: () => ({
          challengeId,
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          type: "host.challenge",
        }),
        authenticate: async () => fence,
      } as never,
      { register: async () => true, handle, disconnect: vi.fn() } as never,
      vi.fn(),
      { error: vi.fn() } as never,
      vi.fn(),
    );
    const send = async (message: object) => {
      socket.emit("message", Buffer.from(JSON.stringify(message)), false);
      await new Promise((resolve) => setImmediate(resolve));
    };
    const runIds = Array.from({ length: 4 }, () => createId("run"));
    const heartbeat = (runs: number) =>
      send({
        ...fence,
        type: "runner.heartbeat",
        sentAt: new Date().toISOString(),
        activeRunIds: runIds.slice(0, runs),
        activeTriggerOccurrenceIds: [],
        activeWatchActivationIds: [],
      });
    try {
      await send({
        type: "runner.authenticate",
        challengeId,
        descriptor: {},
        signature: "s".repeat(86),
      });
      await send({
        ...fence,
        type: "runner.settings.report",
        environmentId: createId("environment"),
        readSequence: 1,
        readAt: new Date().toISOString(),
        result: { status: "missing" },
      });
      for (const runs of [1, 2, 3, 4]) await heartbeat(runs);
      expect(heartbeats).toEqual([1]);
      firstHeartbeat.resolve();
      await new Promise((resolve) => setImmediate(resolve));
      expect(heartbeats).toEqual([1, 4]);
      expect(socket.close).not.toHaveBeenCalled();
    } finally {
      firstHeartbeat.resolve();
      report.resolve();
      socket.emit("close", 1000);
    }
  });

  it("hands over a Run's reports that waited as one, each in its place", async () => {
    const socket = Object.assign(new EventEmitter(), {
      OPEN: 1,
      readyState: 1,
      bufferedAmount: 0,
      close: vi.fn(),
      pause: vi.fn(),
      resume: vi.fn(),
      send: (_data: unknown, cb: () => void) => cb(),
    });
    const uuid = crypto.randomUUID();
    const challengeId = `rch_${uuid}`;
    const fence = {
      bootId: `rbt_${uuid}`,
      connectionId: `rcn_${uuid}`,
      connectionLeaseId: `rls_${uuid}`,
      runnerId: createId("runner"),
      connectionGeneration: 1,
    };
    const first = Promise.withResolvers<void>();
    let list = Promise.withResolvers<void>();
    const seen: string[] = [];
    type Seen = { readonly type: string; readonly event?: { readonly ordinal: number } };
    const name = (message: Seen) => String(message.event?.ordinal ?? message.type);
    const error = vi.fn();
    attachRunnerSocket(
      socket as never,
      {
        issueChallenge: () => ({
          challengeId,
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          type: "host.challenge",
        }),
        authenticate: async () => fence,
      } as never,
      {
        register: async () => true,
        handle: async (_peer: unknown, message: Seen) => {
          if (message.type === "runner.background-work" || message.type === "runner.services")
            await list.promise;
          seen.push(name(message));
        },
        handleReports: async (_peer: unknown, messages: readonly Seen[]) => {
          seen.push(messages.map(name).join("+"));
          if (seen[0] === "1" && seen.length === 1) await first.promise;
        },
        disconnect: vi.fn(),
      } as never,
      vi.fn(),
      { error } as never,
      vi.fn(),
    );
    const send = async (message: object) => {
      socket.emit("message", Buffer.from(JSON.stringify(message)), false);
      await new Promise((resolve) => setImmediate(resolve));
    };
    const environmentId = createId("environment");
    const run = { runId: createId("run"), threadId: createId("thread"), bindingGeneration: 1 };
    const event = (ordinal: number, type: string, data: object, of = run) =>
      send({
        ...fence,
        type: "runner.event",
        event: { ...of, environmentId, ordinal, type, data, emittedAt: new Date().toISOString() },
      });
    const thought = (ordinal: number, of = run) =>
      event(ordinal, "reasoning.completed", { blockId: `b${ordinal}`, text: "Hm." }, of);
    const tool = (ordinal: number, of = run) =>
      event(
        ordinal,
        "tool.completed",
        { callId: `c${ordinal}`, isError: false, output: { text: "ok" } },
        of,
      );
    try {
      await send({
        type: "runner.authenticate",
        challengeId,
        descriptor: {},
        signature: "s".repeat(86),
      });
      await tool(1);
      await thought(2);
      await thought(3);
      await send({ ...fence, type: "runner.run-working", ...run });
      await thought(4);
      await thought(5);
      await event(6, "run.completed", { status: "completed" });
      // Another Run's report waits for none of this.
      const other = { ...run, runId: createId("run"), threadId: createId("thread") };
      await tool(1, other);
      expect(seen).toEqual(["1", "1"]);
      first.resolve();
      await new Promise((resolve) => setImmediate(resolve));
      expect(seen).toEqual(["1", "1", "2+3", "runner.run-working", "4+5", "6"]);
      // A finished thought waits a moment for the tool it was about; alone it goes by itself.
      seen.length = 0;
      await thought(2, other);
      expect(seen).toEqual([]);
      await tool(3, other);
      expect(seen).toEqual(["2+3"]);
      await thought(4, other);
      expect(seen).toEqual(["2+3"]);
      await vi.waitFor(() => expect(seen).toEqual(["2+3", "4"]));
      // A Run has ended once the list of what it left running, sent before that, is kept.
      seen.length = 0;
      await send({
        ...fence,
        type: "runner.background-work",
        threadId: other.threadId,
        sequence: 1,
        items: [],
      });
      await event(5, "run.completed", { status: "completed" }, other);
      expect(seen).toEqual([]);
      list.resolve();
      await vi.waitFor(() => expect(seen).toEqual(["runner.background-work", "5"]));
      // The same with the list of the services on its computer.
      seen.length = 0;
      list = Promise.withResolvers<void>();
      const third = { ...run, runId: createId("run"), threadId: createId("thread") };
      await send({ ...fence, type: "runner.services", environmentId, services: [] });
      await event(1, "run.completed", { status: "completed" }, third);
      expect(seen).toEqual([]);
      list.resolve();
      await vi.waitFor(() => expect(seen).toEqual(["runner.services", "1"]));
      expect(error).not.toHaveBeenCalled();
      expect(socket.close).not.toHaveBeenCalled();
    } finally {
      first.resolve();
      list.resolve();
      socket.emit("close", 1000);
    }
  });

  it("takes a Runner's restart from its close when a send fails on its closing socket first", async () => {
    // A Runner restarting just after it connected (Resume, then Stop at once): its socket is
    // already closing when the Host sends, and its restart close comes right after.
    const socket = Object.assign(new EventEmitter(), {
      CLOSING: 2,
      OPEN: 1,
      bufferedAmount: 0,
      close: vi.fn(),
      pause: vi.fn(),
      readyState: 2,
      resume: vi.fn(),
      send: vi.fn(),
    });
    const disconnect = vi.fn();
    attachRunnerSocket(
      socket as never,
      {
        issueChallenge: () => ({
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          nonce: "nonce",
          type: "host.challenge",
        }),
      } as never,
      { disconnect } as never,
      vi.fn(),
      { error: vi.fn() } as never,
      vi.fn(),
    );
    await new Promise((resolve) => setImmediate(resolve));
    socket.emit("close", runnerRestartingCloseCode);
    expect(
      disconnect.mock.calls.map(([, restarting]) => restarting === true),
      "the failed send ended the Runner as lost before its restart close said it was restarting",
    ).toEqual([true]);
  });

  it("applies TCP flow control, distinguishes invalid frames from overflow, and logs post-auth auxiliary disconnects", async () => {
    const makeSocket = () =>
      Object.assign(new EventEmitter(), {
        OPEN: 1,
        bufferedAmount: 0,
        close: vi.fn(),
        pause: vi.fn(),
        readyState: 1,
        resume: vi.fn(),
        send: vi.fn((_data: unknown, cb?: (err?: Error) => void) => cb?.()),
      });

    // 1. Binary frame is rejected as invalid-frame (4002), NOT mislabeled as input-queue-exceeded (1009).
    const badSocket = makeSocket();
    const badLog = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    attachRunnerAuxiliarySocket({
      authenticator: {
        issueAuxiliaryChallenge: () => ({
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          module: "browser",
          nonce: "nonce-1",
          type: "host.auxiliary.challenge",
        }),
      } as never,
      browserAttachPublicKeys: [{ keyId: "key-1", publicKeyPem: "k".repeat(64) }],
      browserRelay: {
        attach: vi.fn(),
        detach: vi.fn(),
        renew: vi.fn(),
        handleMessage: vi.fn(),
      } as never,
      channels: {} as never,
      computerApps: {} as never,
      log: badLog as never,
      mediaHub: { notifyProducerAttached: vi.fn(), notifyProducerLost: vi.fn() } as never,
      messagingRelay: {} as never,
      module: "browser",
      releaseChallenge: vi.fn(),
      remote: false,
      runners: { detachAuxiliary: vi.fn() } as never,
      shellControl: {} as never,
      socket: badSocket as never,
    });
    badSocket.emit("message", Buffer.from([1, 2, 3]), true);
    expect(badLog.warn).toHaveBeenCalledWith(
      expect.objectContaining({ module: "browser", outcome: "refused", reason: "invalid-frame" }),
      "Runner auxiliary upgrade outcome",
    );
    expect(badSocket.close).toHaveBeenCalledWith(
      4002,
      "Runner module streams carry no binary frames",
    );
    badSocket.emit("close", 4002, Buffer.from("bad"));

    // 2. High-water burst pauses socket rather than dropping, and post-auth close logs disconnect details.
    const liveSocket = makeSocket();
    const liveLog = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const gate = Promise.withResolvers<void>();
    const uuid = "11111111-1111-4111-8111-111111111111";
    const runnerId = `rnr_${uuid}`;
    const fakeStream = {
      auxiliaryStreamId: `rax_${uuid}`,
      identity: { runnerId, modules: {} },
      fence: {
        auxiliaryStreamId: `rax_${uuid}`,
        bootId: `rbt_${uuid}`,
        connectionGeneration: 1,
        connectionId: `rcn_${uuid}`,
        connectionLeaseId: `rls_${uuid}`,
        module: "browser",
        runnerId,
      },
      streamLeaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
    };
    const verifyAuxiliary = vi.fn(async () => {
      await gate.promise;
      return { runnerId };
    });
    attachRunnerAuxiliarySocket({
      authenticator: {
        issueAuxiliaryChallenge: () => ({
          challengeId: `rch_${uuid}`,
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          hostSessionId: "h".repeat(32),
          module: "browser",
          nonce: "n".repeat(32),
          type: "host.auxiliary.challenge",
        }),
        issueMediaUplinkTicket: vi.fn(() => ({ ticket: "aaa.bbb.ccc" })),
        verifyAuxiliary,
      } as never,
      browserAttachPublicKeys: [{ keyId: "key-1", publicKeyPem: "k".repeat(64) }],
      browserRelay: {
        attach: vi.fn(),
        detach: vi.fn(),
        renew: vi.fn(),
        handleMessage: vi.fn(),
      } as never,
      channels: {} as never,
      computerApps: {} as never,
      log: liveLog as never,
      mediaHub: { notifyProducerAttached: vi.fn(), notifyProducerLost: vi.fn() } as never,
      messagingRelay: {} as never,
      module: "browser",
      releaseChallenge: vi.fn(),
      remote: false,
      runners: {
        admitAuxiliary: vi.fn(() => fakeStream),
        assertAuxiliaryFence: vi.fn(() => fakeStream),
        detachAuxiliary: vi.fn(),
        heartbeatAuxiliary: vi.fn(() => fakeStream),
        identityForRunner: vi.fn(() => ({ runnerKind: "device" })),
      } as never,
      shellControl: {} as never,
      socket: liveSocket as never,
    });

    // Authenticate first; while verifyAuxiliary is gated, queue 20 small frames to trigger flow pause.
    const authPayload = Buffer.from(
      JSON.stringify({
        type: "runner.auxiliary.authenticate",
        bootId: `rbt_${uuid}`,
        challengeId: `rch_${uuid}`,
        module: "browser",
        runnerId,
        signature: "s".repeat(86),
        ticket: "aaa.bbb.ccc",
      }),
      "utf8",
    );
    liveSocket.emit("message", authPayload, false);
    const heartbeatPayload = Buffer.from(
      JSON.stringify({
        ...fakeStream.fence,
        type: "runner.auxiliary.heartbeat",
        sentAt: new Date().toISOString(),
      }),
      "utf8",
    );
    // Push 100 small frames synchronously (exceeding old 64-item ceiling from a single TCP read!)
    // -> pauses socket via flow control without overflowing, then resumes and drains cleanly.
    for (let i = 0; i < 100; i += 1) {
      liveSocket.emit("message", heartbeatPayload, false);
    }
    expect(liveSocket.pause).toHaveBeenCalled();
    expect(liveSocket.close).not.toHaveBeenCalled();

    gate.resolve();
    await vi.waitFor(() => expect(liveSocket.resume).toHaveBeenCalled());
    await vi.waitFor(() =>
      expect(liveLog.info).toHaveBeenCalledWith(
        expect.objectContaining({ module: "browser", outcome: "accepted", runnerId }),
        "Runner auxiliary upgrade outcome",
      ),
    );

    liveSocket.emit("close", 1006, Buffer.from("network-drop"));
    expect(liveLog.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        module: "browser",
        runnerId,
        reason: "transport-disconnected",
        code: 1006,
        closeReason: "network-drop",
      }),
      "Runner auxiliary stream disconnected",
    );
  });
});
