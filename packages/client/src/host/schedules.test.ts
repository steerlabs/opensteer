import { testHostConnection } from "../test-support/host-connection.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { invalidateScheduleAnchor } from "./schedule-anchor-invalidation.js";
import { createId, defaultTaskSymbol, type AgentEventView } from "@opensteer/core";
import type { TriggerOccurrence, TriggerSummary } from "@opensteer/triggers/models";
import { MockHostClient } from "../mock/mock-host-client.js";
import {
  HostClientRequestError,
  type HostClient,
  type TranscriptFixtureSnapshot,
} from "./client.js";
import { unwrapRpcResult } from "./host-session-client.js";
import { scheduleDetail, scheduleList, scheduleTiming, schedulesClient } from "./schedules.js";
import { describeRepeating, placeAutomation, runOutcome } from "./automation-presentation.js";

const mocks: MockHostClient[] = [];
afterEach(() => {
  for (const mock of mocks.splice(0)) mock.dispose();
});
function fixture() {
  const mock = new MockHostClient({ latencyMs: 0, now: () => new Date("2026-11-01T12:00:00Z") });
  mocks.push(mock);
  let snapshot: TranscriptFixtureSnapshot = { ...mock.getSnapshot(), connection: "connected" };
  const listeners = new Set<() => void>();
  const list = vi.fn(mock.rpc["triggers.list"]);
  const get = vi.fn(mock.rpc["triggers.get"]);
  const dispatch = vi.fn(mock.dispatch.bind(mock));
  const client = {
    getSnapshot: () => snapshot,
    subscribe: (f: () => void) => {
      listeners.add(f);
      return () => listeners.delete(f);
    },
    rpc: { "triggers.list": list, "triggers.get": get },
    dispatch,
  } as unknown as HostClient;
  Object.assign(client, { connection: testHostConnection(client) });
  return {
    mock,
    client,
    list,
    get,
    dispatch,
    snapshot: () => snapshot,
    emit: (patch: Partial<TranscriptFixtureSnapshot>) => {
      snapshot = { ...snapshot, ...patch };
      for (const f of listeners) f();
    },
  };
}
async function ready<T>(get: () => { status: string; data: T | null }) {
  await vi.waitFor(() => expect(get().status, "schedule read never became ready").toBe("ready"), {
    timeout: 1000,
  });
  return get().data!;
}

describe("schedules", () => {
  it("uses the existing realistic mock, orders schedules before events and paused, and resolves task anchors", async () => {
    const f = fixture();
    const summaries = unwrapRpcResult(await f.mock.rpc["triggers.list"]({})).triggers;
    expect(scheduleList([], f.snapshot())).toEqual([]);
    const items = scheduleList(summaries, f.snapshot());
    expect(items.length).toBeGreaterThan(5);
    expect(items[0]?.nextFireAt).not.toBeNull();
    expect(items.at(-1)?.status).toBe("paused");
    expect(items.find((i) => i.name === "Inbox watcher")).toMatchObject({
      kind: "watch",
      statusWord: "Paused by Opensteer",
      nextFireAt: null,
    });
    expect(
      items.find((i) => i.latestOccurrence?.status === "failed")?.latestOccurrence?.error,
    ).toBeTruthy();
    const hidden = { ...summaries[0]!, anchorThreadId: createId("thread") };
    expect(scheduleList([hidden], f.snapshot())[0]?.anchor).toMatchObject({
      title: "Unavailable task",
      visible: false,
      mark: { icon: defaultTaskSymbol, color: null },
    });
  });
  it("does no eager reads, reads every page of 100, and stops when hidden", async () => {
    const f = fixture();
    const store = schedulesClient(f.client);
    expect(f.list).not.toHaveBeenCalled();
    const seed = unwrapRpcResult(await f.mock.rpc["triggers.list"]({})).triggers[0]!;
    const many: TriggerSummary[] = Array.from({ length: 100 }, (_, i) => ({
      ...seed,
      id: createId("trigger"),
      name: `Schedule ${i}`,
    }));
    const last = many.at(-1)!;
    const next = { id: last.id, updatedAt: last.updatedAt, archived: false };
    f.list.mockImplementation(async (input) =>
      input.after
        ? { ok: true, data: { triggers: [seed] } }
        : { ok: true, data: { triggers: many, next } },
    );

    const stop = store.list.subscribe(() => {});
    expect(await ready(store.list.getSnapshot)).toHaveLength(101);
    expect(f.list.mock.calls[1]?.[0]).toEqual({ after: next });
    stop();
    f.emit({ triggerRevision: 1 });
    expect(f.list).toHaveBeenCalledTimes(2);
    const again = store.list.subscribe(() => {});
    await ready(store.list.getSnapshot);
    expect(f.list).toHaveBeenCalledTimes(4);
    again();
  });
  it.each([
    ["list", "user"],
    ["detail", "user"],
    ["list", "sign-out/sign-in"],
    ["detail", "sign-out/sign-in"],
    ["list", "deployment"],
    ["detail", "deployment"],
  ] as const)(
    "drops cached %s before render after an unobserved %s change",
    async (kind, change) => {
      const f = fixture();
      const store = schedulesClient(f.client);
      const summary = unwrapRpcResult(await f.mock.rpc["triggers.list"]({})).triggers[0]!;
      const resource = kind === "list" ? store.list : store.detail(summary.id);
      const stop = resource.subscribe(() => {});
      await vi.waitFor(
        () =>
          expect(resource.getSnapshot().status, "reader A's schedules never loaded").toBe("ready"),
        { timeout: 1000 },
      );
      const previous = resource.getSnapshot().data;
      expect(previous).not.toBeNull();
      stop();
      if (change === "user") {
        f.emit({ user: { ...f.snapshot().user!, id: createId("user") } });
      } else if (change === "deployment") {
        f.emit({ deploymentId: createId("deployment") });
      } else {
        const user = f.snapshot().user;
        f.emit({ session: "authentication-required", user: null });
        f.emit({ session: "authenticated", user });
      }
      f.list.mockResolvedValue({ ok: true, data: { triggers: [] } });
      const detail = unwrapRpcResult(await f.mock.rpc["triggers.get"]({ triggerId: summary.id }));
      f.get.mockResolvedValue({
        ok: true,
        data: { ...detail, trigger: { ...detail.trigger, name: "Current reader's schedule" } },
      });
      // A read remains waiting until observed, and never exposes the previous viewer.
      expect(resource.getSnapshot()).toMatchObject({ status: "waiting", data: null });
      const seen: unknown[] = [];
      const again = resource.subscribe(() => seen.push(resource.getSnapshot().data));
      expect(resource.getSnapshot()).toMatchObject({ status: "loading", data: null });
      expect(seen.every((data) => data === null)).toBe(true);
      await vi.waitFor(
        () =>
          expect(resource.getSnapshot().status, "reader B's schedules never loaded").toBe("ready"),
        { timeout: 1000 },
      );
      expect(seen).not.toContainEqual(previous);
      expect(resource.getSnapshot().data).not.toEqual(previous);
      again();
    },
  );
  it("rereads and fences pending answers when the Deployment changes for the same user", async () => {
    const f = fixture();
    const resource = schedulesClient(f.client).list;
    const stop = resource.subscribe(() => {});
    await ready(resource.getSnapshot);
    const oldAnswer = {
      ok: true as const,
      data: {
        triggers: unwrapRpcResult(await f.mock.rpc["triggers.list"]({})).triggers,
      },
    };
    let finish!: (value: Awaited<ReturnType<typeof f.list>>) => void;
    f.list.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const pending = resource.refresh();
    f.list.mockResolvedValue({ ok: true, data: { triggers: [] } });
    f.emit({ deploymentId: createId("deployment") });
    expect(resource.getSnapshot()).toMatchObject({ status: "loading", data: null });
    expect(await ready(resource.getSnapshot)).toEqual([]);
    finish(oldAnswer);
    await pending;
    expect(resource.getSnapshot().data).toEqual([]);
    stop();
  });
  it("refreshes on revision and reconnect, ignores stale answers, and does not read for streamed text", async () => {
    const f = fixture();
    const store = schedulesClient(f.client);
    let finishOld!: (value: Awaited<ReturnType<typeof f.list>>) => void;
    f.list.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishOld = resolve;
        }),
    );
    const stop = store.list.subscribe(() => {});
    f.emit({ connection: "offline" });
    expect(store.list.getSnapshot().status).toBe("waiting");
    f.list.mockResolvedValue({ ok: true, data: { triggers: [] } });
    f.emit({ connection: "connected" });
    await ready(store.list.getSnapshot);
    finishOld({
      ok: true,
      data: { triggers: unwrapRpcResult(await f.mock.rpc["triggers.list"]({})).triggers },
    });
    await Promise.resolve();
    expect(store.list.getSnapshot().data).toEqual([]);
    f.emit({ transcripts: { ...f.snapshot().transcripts } });
    expect(f.list).toHaveBeenCalledTimes(2);
    f.emit({ triggerRevision: 1 });
    await ready(store.list.getSnapshot);
    expect(f.list).toHaveBeenCalledTimes(3);
    stop();
  });
  it("tells a failed read from an honest empty list", async () => {
    const f = fixture();
    f.list.mockRejectedValue(new Error("Unable to reach Host"));
    const store = schedulesClient(f.client);
    const stop = store.list.subscribe(() => {});
    await vi.waitFor(() => expect(store.list.getSnapshot().status).toBe("failed"), {
      timeout: 1000,
    });
    expect(store.list.getSnapshot().data).toBeNull();
    f.list.mockResolvedValue({ ok: true, data: { triggers: [] } });
    await store.list.refresh();
    expect(store.list.getSnapshot()).toMatchObject({
      status: "ready",
      data: [],
      error: null,
      stale: false,
      refreshing: false,
    });
    stop();
  });
  it("keeps lost contact in both a running script and a watch when opening details", async () => {
    const f = fixture();
    const summaries = unwrapRpcResult(await f.mock.rpc["triggers.list"]({})).triggers;
    const contactLostAt = "2026-11-01T11:00:00.000Z";
    const now = Date.parse("2026-11-01T12:00:00.000Z");
    for (const name of ["Morning email summary", "Downloads folder"]) {
      const summary = summaries.find((s) => s.name === name)!;
      const wire = unwrapRpcResult(await f.mock.rpc["triggers.get"]({ triggerId: summary.id }));
      const activation = wire.activation && {
        ...wire.activation,
        observed: "running" as const,
        contactLostAt,
      };
      const occurrence = {
        ...wire.occurrences[0]!,
        status: "running" as const,
        contactLostAt,
        completedAt: null,
        exitCode: null,
      };
      const row = {
        ...summary,
        watch: activation,
        latestOccurrence: activation
          ? null
          : { ...summary.latestOccurrence!, status: occurrence.status, contactLostAt },
      };
      const detail = scheduleDetail(
        { ...wire, activation, occurrences: activation ? [] : [occurrence] },
        f.snapshot(),
        now,
      );
      const listed = placeAutomation(row, now);
      expect(listed.problem).toMatch(/contact/);
      expect.soft(placeAutomation(detail.item, now)).toEqual(listed);
    }
  });

  it("names the computer with tasks off only for an unsent pending script, including its run history", async () => {
    const f = fixture();
    const summary = unwrapRpcResult(await f.mock.rpc["triggers.list"]({})).triggers.find(
      (s) => s.name === "Morning email summary",
    )!;
    const wire = unwrapRpcResult(await f.mock.rpc["triggers.get"]({ triggerId: summary.id }));
    const env = f.snapshot().environments[0]!;
    const computer = {
      ...env,
      id: createId("environment"),
      name: "Studio",
      connected: true,
      can: { ...env.can, executeTasks: false },
      harnessDrivers: [],
    };
    const snapshot = { ...f.snapshot(), environments: [computer] };
    const occurrence = {
      ...wire.occurrences[0]!,
      environmentId: computer.id,
      status: "pending" as const,
      sent: false,
    };
    const latestOccurrence = {
      ...summary.latestOccurrence!,
      environmentId: computer.id,
      status: "pending" as const,
      sent: false,
    };
    const pending = { ...summary, latestOccurrence };
    const why = "Waiting: tasks are turned off on Studio. Turn them on for it in Devices.";
    expect(scheduleList([pending], snapshot)[0]?.waitingReason).toBe(why);
    const detail = scheduleDetail({ ...wire, occurrences: [occurrence] }, snapshot);
    expect(detail.item.waitingReason).toBe(why);
    expect(detail.occurrences[0]?.outcome).toBe(why);
    for (const other of [
      { ...latestOccurrence, sent: true },
      { ...latestOccurrence, status: "running" as const },
      { ...latestOccurrence, environmentId: createId("environment") },
    ]) {
      expect(
        scheduleList([{ ...summary, latestOccurrence: other }], snapshot)[0]?.waitingReason,
      ).toBeNull();
    }
    expect(
      scheduleList([pending], { ...snapshot, environments: [{ ...computer, connected: false }] })[0]
        ?.waitingReason,
    ).toBeNull();
  });
  it("reads definition, failures and downstream replies, and confirms actions through Host state", async () => {
    const f = fixture();
    const summaries = unwrapRpcResult(await f.mock.rpc["triggers.list"]({})).triggers;
    const summary = summaries.find((s) => s.name === "Morning email summary")!;
    const wire = unwrapRpcResult(await f.mock.rpc["triggers.get"]({ triggerId: summary.id }));
    const detail = scheduleDetail(wire, f.snapshot());
    expect(detail.item.timing).toMatch(/8:00/);
    expect(detail.occurrences[0]?.outcome).toBe(
      `Opensteer replied in ${f.snapshot().threads.find((thread) => thread.id === wire.trigger.anchorThreadId)?.title}`,
    );
    expect(detail.occurrences.find((o) => o.occurrence.status === "failed")?.error).toMatch(
      /Gmail/,
    );
    const store = schedulesClient(f.client);
    const first = store.act(summary.id, "pause");
    expect(store.act(summary.id, "pause")).toBe(first);
    expect(await first).toMatchObject({ kind: "confirmed" });
    f.get.mockRejectedValue(new Error("Read unavailable after acknowledgement"));
    expect(await store.act(summary.id, "resume")).toMatchObject({ kind: "confirmed" });
    f.dispatch.mockRejectedValueOnce(
      new HostClientRequestError({
        code: "internal",
        status: 500,
        reason: "transport-timed-out",
        message: "Lost acknowledgement",
        retryable: true,
      }),
    );
    expect(await store.act(summary.id, "run")).toMatchObject({ kind: "unconfirmed" });
    expect(f.dispatch).toHaveBeenCalledTimes(3);
    f.emit({ network: "offline" });
    const notSent = store.act(summary.id, "pause");
    expect(f.dispatch).toHaveBeenCalledTimes(3);
    expect(await notSent).toMatchObject({ kind: "not-sent" });
  });
  async function runNow(reply: "confirmed" | "unconfirmed") {
    const f = fixture();
    const { triggers } = unwrapRpcResult(await f.mock.rpc["triggers.list"]({}));
    const { id, currentRevisionId, source } = triggers.find((t) => t.name === "Nightly typecheck")!;
    if (source.kind !== "schedule") throw new Error("Expected a schedule");
    const payload = { report: "daily", limit: 10 };
    await f.mock.dispatch({
      type: "trigger.update",
      triggerId: id,
      idempotencyKey: "report",
      input: {
        expectedRevisionId: currentRevisionId,
        source: { kind: "schedule", schedule: { ...source.schedule, payload } },
      },
    });
    const store = schedulesClient(f.client);
    const detail = store.detail(id);
    await detail.refresh();
    const schedule = detail.getSnapshot().data!.definition.revision.source;
    if (schedule.kind !== "schedule") throw new Error("Expected a schedule");

    // The Home supplies the schedule's input and returns the same occurrence for a repeated key.
    const receipts = new Map<string, TriggerOccurrence>();
    f.dispatch.mockImplementation(async (command) => {
      if (command.type !== "trigger.run") throw new Error("Expected Run now");
      const receipt = receipts.get(command.idempotencyKey);
      if (receipt) return { type: command.type, occurrence: receipt };
      const answer = await f.mock.dispatch({ ...command, payload: schedule.schedule.payload });
      if (answer.type !== "trigger.run") throw new Error("Expected a run");
      receipts.set(command.idempotencyKey, answer.occurrence);
      if (receipts.size === 1 && reply === "unconfirmed") throw new Error("Lost answer");
      return answer;
    });
    expect(await store.act(id, "run")).toMatchObject({ kind: reply });
    const [firstKey, first] = [...receipts][0]!;
    expect(f.dispatch.mock.calls[0]![0]).not.toHaveProperty("payload");
    expect(first.event.payload).toEqual(payload);
    const wire = unwrapRpcResult(await f.mock.rpc["triggers.get"]({ triggerId: id }));
    return { f, id, detail, store, first, firstKey, wire, receipts };
  }

  it("starts a second run when the first used the schedule's input and has ended", async () => {
    const { f, id, detail, store, first, firstKey, wire, receipts } = await runNow("unconfirmed");
    const finished = { ...first, status: "succeeded" as const, completedAt: first.createdAt };
    receipts.set(firstKey, finished);
    f.get.mockResolvedValue({
      ok: true,
      data: { ...wire, occurrences: [finished, ...wire.occurrences.slice(1)] },
    });
    await detail.refresh();
    expect(detail.getSnapshot().data?.item.latestOccurrence?.status).toBe("succeeded");

    const next = await store.act(id, "run");
    expect(f.dispatch.mock.calls[1]![0]).not.toHaveProperty("payload");
    expect(f.dispatch.mock.calls[1]![0]).not.toMatchObject({ idempotencyKey: firstKey });
    expect(receipts.size).toBe(2);
    expect(next).toMatchObject({
      kind: "confirmed",
      value: { type: "trigger.run", occurrence: { status: "pending" } },
    });
  });

  it("starts a new run while history refreshes after a confirmed run ended", async () => {
    const { f, id, detail, store, first, firstKey, wire, receipts } = await runNow("confirmed");
    const finished = { ...first, status: "succeeded" as const, completedAt: first.createdAt };
    receipts.set(firstKey, finished);
    f.get.mockResolvedValue({ ok: true, data: { ...wire, occurrences: [finished] } });
    await detail.refresh();
    const refreshing = detail.refresh();
    expect(detail.getSnapshot()).toMatchObject({
      stale: true,
      data: { item: { latestOccurrence: { id: first.id, status: "succeeded" } } },
    });
    const next = store.act(id, "run");
    await refreshing;
    expect(await next).toMatchObject({ kind: "confirmed" });
    expect(f.dispatch.mock.calls[1]![0]).not.toMatchObject({ idempotencyKey: firstKey });
    expect(receipts.size).toBe(2);
  });

  it("starts a new run after a full page of later completed runs", async () => {
    const { f, id, detail, store, first, firstKey, wire, receipts } = await runNow("confirmed");
    const finished = { ...first, status: "succeeded" as const, completedAt: first.createdAt };
    receipts.set(firstKey, finished);
    const occurrences = Array.from({ length: 25 }, (_, index) => {
      const occurrenceId = createId("triggerOccurrence");
      const createdAt = new Date(Date.parse(first.createdAt) + (25 - index) * 1000).toISOString();
      return {
        ...finished,
        id: occurrenceId,
        event: { ...finished.event, id: occurrenceId, receivedAt: createdAt },
        createdAt,
        completedAt: createdAt,
      };
    });
    const older = new Date(Date.parse(first.createdAt) - 1000).toISOString();
    for (const last of [
      { ...occurrences[24]!, status: "pending" as const, completedAt: null },
      { ...occurrences[24]!, createdAt: older, completedAt: older },
    ]) {
      f.get.mockResolvedValue({
        ok: true,
        data: { ...wire, occurrences: [...occurrences.slice(0, 24), last] },
      });
      await detail.refresh();
      expect(store.prepareRun(id)).toEqual({ key: firstKey, retry: true });
    }
    f.get.mockResolvedValue({ ok: true, data: { ...wire, occurrences } });
    await detail.refresh();
    expect(await store.act(id, "run")).toMatchObject({ kind: "confirmed" });
    expect(f.dispatch.mock.calls[1]![0]).not.toMatchObject({ idempotencyKey: firstKey });
    expect(receipts.size).toBe(2);
  });

  it("keeps the request when a refresh begun before the tap reveals a run", async () => {
    const f = fixture();
    const { triggers } = unwrapRpcResult(await f.mock.rpc["triggers.list"]({}));
    const { id } = triggers.find((t) => t.name === "Nightly typecheck")!;
    const store = schedulesClient(f.client);
    const detail = store.detail(id);
    await detail.refresh();
    await f.mock.dispatch({ type: "trigger.run", triggerId: id, idempotencyKey: "prior" });
    await f.mock.dispatch({ type: "trigger.cancel", triggerId: id, idempotencyKey: "cancel" });
    const refreshing = detail.refresh();
    expect(detail.getSnapshot()).toMatchObject({ stale: true });
    f.dispatch.mockRejectedValueOnce(new Error("Lost answer"));
    expect(await store.act(id, "run")).toMatchObject({ kind: "unconfirmed" });
    await refreshing;
    expect(detail.getSnapshot()).toMatchObject({
      stale: false,
      data: { item: { latestOccurrence: { status: "canceled" } } },
    });
    expect(await store.act(id, "run")).toMatchObject({ kind: "confirmed" });
    expect(f.dispatch.mock.calls[1]).toEqual(f.dispatch.mock.calls[0]);
  });

  it.each(["pending", "running"] as const)(
    "keeps the same request while the run in the receipt is %s",
    async (status) => {
      const { f, id, detail, store, first, firstKey, wire, receipts } = await runNow("unconfirmed");
      const active = { ...first, status };
      receipts.set(firstKey, active);
      f.get.mockResolvedValue({ ok: true, data: { ...wire, occurrences: [active] } });
      await detail.refresh();
      expect(await store.act(id, "run")).toMatchObject({
        kind: "confirmed",
        value: { occurrence: { id: first.id, status } },
      });
      expect(f.dispatch.mock.calls[1]).toEqual(f.dispatch.mock.calls[0]);

      // A different manual run in the history cannot settle this receipt.
      const other = { ...first, id: createId("triggerOccurrence"), status: "succeeded" as const };
      f.get.mockResolvedValue({ ok: true, data: { ...wire, occurrences: [other] } });
      await detail.refresh();
      await store.act(id, "run");
      expect(f.dispatch.mock.calls[2]).toEqual(f.dispatch.mock.calls[0]);
      expect(receipts.size).toBe(1);

      const ended = { ...first, status: "succeeded" as const, completedAt: first.createdAt };
      receipts.set(firstKey, ended);
      f.get.mockResolvedValue({ ok: true, data: { ...wire, occurrences: [other, ended] } });
      await detail.refresh();
      await store.act(id, "run");
      expect(receipts.size).toBe(2);
    },
  );

  it("keeps the run key across an offline retry and scheduled activity", async () => {
    const f = fixture();
    const { triggers } = unwrapRpcResult(await f.mock.rpc["triggers.list"]({}));
    const { id } = triggers.find((t) => t.name === "Nightly typecheck")!;
    const store = schedulesClient(f.client);
    const detail = store.detail(id);
    await f.mock.dispatch({ type: "trigger.run", triggerId: id, idempotencyKey: "prior" });
    await f.mock.dispatch({ type: "trigger.cancel", triggerId: id, idempotencyKey: "cancel" });
    await detail.refresh();
    const wire = unwrapRpcResult(await f.mock.rpc["triggers.get"]({ triggerId: id }));
    f.dispatch.mockRejectedValueOnce(new Error("Lost answer"));
    expect(await store.act(id, "run")).toMatchObject({ kind: "unconfirmed" });
    f.emit({ network: "offline" });
    expect(await store.act(id, "run")).toMatchObject({ kind: "not-sent" });
    f.emit({ network: "online" });
    const automatic = { ...wire.occurrences[1]!, id: createId("triggerOccurrence") };
    f.get.mockResolvedValue({
      ok: true,
      data: { ...wire, occurrences: [automatic, ...wire.occurrences] },
    });
    await detail.refresh();
    expect(await store.act(id, "run")).toMatchObject({ kind: "confirmed" });
    expect(f.dispatch.mock.calls[1]![0]).toEqual(f.dispatch.mock.calls[0]![0]);
  });

  it.each(["completed", "failed"] as const)(
    "discovers delayed non-anchor work and follows it to %s without refreshing the list",
    async (status) => {
      const f = fixture();
      const summaries = unwrapRpcResult(await f.mock.rpc["triggers.list"]({})).triggers;
      const summary = summaries.find((s) => s.name === "Morning email summary")!;
      const wire = unwrapRpcResult(await f.mock.rpc["triggers.get"]({ triggerId: summary.id }));
      const reply = wire.downstreamRuns[0]!;
      const delayed = {
        ...reply,
        run: {
          ...reply.run,
          id: createId("run"),
          threadId: createId("thread"),
          status: "running" as const,
        },
      };
      f.get.mockResolvedValue({ ok: true, data: { ...wire, downstreamRuns: [] } });
      const store = schedulesClient(f.client);
      const resource = store.detail(summary.id);
      const stopList = store.list.subscribe(() => {});
      const stop = resource.subscribe(() => {});
      try {
        await ready(store.list.getSnapshot);
        await ready(resource.getSnapshot);
        expect(resource.getSnapshot().data?.occurrences[0]?.outcome).toBe(
          "Finished without a message",
        );
        f.get.mockResolvedValue({ ok: true, data: { ...wire, downstreamRuns: [delayed] } });
        // The Run's task is a running shell row, which every client holds.
        const base = f.snapshot().activeTasks;
        const working = {
          thread: {
            ...f.snapshot().threads[0]!,
            id: delayed.run.threadId,
            status: "running" as const,
          },
          lastReply: null,
          failure: null,
        };
        f.emit({ activeTasks: [...base, working] });
        await vi.waitFor(
          () =>
            expect(resource.getSnapshot().data?.definition.downstreamRuns[0]?.run.status).toBe(
              "running",
            ),
          { timeout: 1000 },
        );
        f.get.mockResolvedValue({
          ok: true,
          data: { ...wire, downstreamRuns: [{ ...delayed, run: { ...delayed.run, status } }] },
        });
        f.emit({ activeTasks: base });
        await vi.waitFor(
          () =>
            expect(resource.getSnapshot().data?.definition.downstreamRuns[0]?.run.status).toBe(
              status,
            ),
          { timeout: 1000 },
        );
        expect(f.get).toHaveBeenCalledTimes(3);
        expect(f.list).toHaveBeenCalledTimes(1);
      } finally {
        stop();
        stopList();
      }
    },
  );
  it("refreshes visible detail on run lifecycle changes and fences reads on sign-out", async () => {
    const f = fixture();
    const summary = unwrapRpcResult(await f.mock.rpc["triggers.list"]({})).triggers[0]!;
    const resource = schedulesClient(f.client).detail(summary.id);
    const stop = resource.subscribe(() => {});
    await ready(resource.getSnapshot);
    const wire = unwrapRpcResult(await f.mock.rpc["triggers.get"]({ triggerId: summary.id }));
    let finish!: (value: Awaited<ReturnType<typeof f.get>>) => void;
    f.get.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    f.emit({
      threads: f
        .snapshot()
        .threads.map((thread) =>
          thread.id === summary.anchorThreadId
            ? { ...thread, status: thread.status === "running" ? "idle" : "running" }
            : thread,
        ),
    });
    expect(f.get).toHaveBeenCalledTimes(2);
    f.emit({ session: "authentication-required", user: null });
    finish({ ok: true, data: wire });
    await Promise.resolve();
    expect(resource.getSnapshot().data).toBeNull();
    stop();
  });
  it("keeps cron wall time and its timezone across DST, and describes one-shot and frequent cron timing", () => {
    const cron = { kind: "cron" as const, expression: "0 8 * * 1-5", timezone: "Pacific/Auckland" };
    expect(describeRepeating(cron)).toMatch(/8:00/);
    expect(describeRepeating(cron)).toMatch(/New Zealand|Auckland/);
    expect(
      scheduleTiming({
        kind: "schedule",
        schedule: { kind: "cron", expression: "*/15 * * * *", timezone: "UTC" },
      }),
    ).toMatch(/15 minutes/);
    const before = scheduleTiming({
      kind: "schedule",
      schedule: { kind: "at", at: "2026-11-01T05:30:00Z" },
    });
    const after = scheduleTiming({
      kind: "schedule",
      schedule: { kind: "at", at: "2026-11-01T06:30:00Z" },
    });
    expect(before).toMatch(/^Once,/);
    expect(after).toMatch(/\(.+\)$/);
    expect(before).not.toBe(after);
    expect(
      runOutcome({ status: "failed" } as Parameters<typeof runOutcome>[0], null, null, 0),
    ).toBe("Failed");
  });
});

it("uses authorized detail for an anchor in no list and refreshes when another device changes its task", async () => {
  const f = fixture();
  const summary = unwrapRpcResult(await f.mock.rpc["triggers.list"]({})).triggers[0]!;
  const detail = unwrapRpcResult(await f.mock.rpc["triggers.get"]({ triggerId: summary.id }));
  if (!detail.anchorThread) throw new Error("Mock anchor missing");
  const worker = {
    ...detail.anchorThread,
    id: createId("thread"),
    title: "Unlisted task",
    listed: false,
    doneAt: null,
  };
  const anchored = {
    ...detail,
    trigger: { ...detail.trigger, anchorThreadId: worker.id },
    anchorThread: worker,
  };
  f.get.mockResolvedValue({ ok: true, data: anchored });
  const resource = schedulesClient(f.client).detail(summary.id);
  const stop = resource.subscribe(() => {});
  try {
    const shown = await ready(resource.getSnapshot);
    expect(
      scheduleDetail(
        { ...anchored, anchorThread: null },
        {
          ...f.snapshot(),
          threads: [...f.snapshot().threads, { ...f.snapshot().threads[0]!, id: worker.id }],
        },
      ).item.anchor.visible,
    ).toBe(false);
    expect(shown.item).toMatchObject({
      anchor: { visible: true, title: worker.title, threadId: worker.id },
    });
    expect(f.snapshot().threads.some(({ id }) => id === worker.id)).toBe(false);
    f.get.mockResolvedValue({
      ok: true,
      data: {
        ...anchored,
        anchorThread: { ...worker, doneAt: "2026-11-03T10:00:00Z", inputQueuePaused: true },
      },
    });
    f.emit({ triggerRevision: f.snapshot().triggerRevision + 1 });
    expect(resource.getSnapshot().status).toBe("ready");
    await vi.waitFor(
      () =>
        expect(resource.getSnapshot().data?.definition.anchorThread).toMatchObject({
          doneAt: "2026-11-03T10:00:00Z",
          inputQueuePaused: true,
        }),
      { timeout: 1000 },
    );
    const previous = f.get.mock.calls.length;
    f.emit({ threads: f.snapshot().threads.map((thread) => ({ ...thread, status: "running" })) });
    expect(f.get).toHaveBeenCalledTimes(previous);
  } finally {
    stop();
  }
});

it.each(["initial", "offline", "error"])(
  "keeps an unlisted anchor's stale state out during %s discovery",
  async (recovery) => {
    const f = fixture();
    const summary = unwrapRpcResult(await f.mock.rpc["triggers.list"]({})).triggers[0]!;
    const detail = unwrapRpcResult(await f.mock.rpc["triggers.get"]({ triggerId: summary.id }));
    const worker = {
      ...detail.anchorThread!,
      id: createId("thread"),
      listed: false,
      doneAt: "2026-11-03T10:00:00Z",
    };
    const stale = {
      ...detail,
      trigger: {
        ...detail.trigger,
        anchorThreadId: worker.id,
      },
      anchorThread: worker,
    };
    const fresh = { ...stale, anchorThread: { ...worker, doneAt: null, inputQueuePaused: true } };
    const resource = schedulesClient(f.client).detail(summary.id);
    if (recovery === "offline") f.get.mockResolvedValue({ ok: true, data: stale });
    if (recovery === "error") f.get.mockRejectedValueOnce(new Error("Lost response"));
    let finish!: (value: Awaited<ReturnType<typeof f.get>>) => void;
    if (recovery === "initial")
      f.get.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );
    const seen: unknown[] = [];
    const stop = resource.subscribe(() => {
      const state = resource.getSnapshot();
      if (state.status === "ready" && !state.stale) seen.push(state.data.definition.anchorThread);
    });
    try {
      if (recovery !== "initial") {
        if (recovery === "offline") {
          await ready(resource.getSnapshot);
          f.emit({ connection: "offline" });
          seen.length = 0;
        }
        if (recovery === "error")
          await vi.waitFor(() => expect(resource.getSnapshot().status).toBe("failed"), {
            timeout: 1000,
          });
        f.get.mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              finish = resolve;
            }),
        );
        if (recovery === "offline") f.emit({ connection: "connected" });
        else void resource.refresh();
      }
      expect(finish).toBeTypeOf("function");
      invalidateScheduleAnchor(f.client, {
        type: "thread.state-changed",
        threadId: worker.id,
        data: { doneAt: null },
      } as unknown as AgentEventView);
      f.emit({});
      invalidateScheduleAnchor(f.client, {
        type: "thread.input-queue-updated",
        threadId: worker.id,
        data: { paused: true },
      } as unknown as AgentEventView);
      f.emit({});
      f.get.mockResolvedValue({ ok: true, data: fresh });
      finish({ ok: true, data: stale });
      await vi.waitFor(
        () =>
          expect(resource.getSnapshot().data?.definition.anchorThread).toEqual(fresh.anchorThread),
        { timeout: 1000 },
      );
      expect(seen).not.toContainEqual(worker);
      expect(f.get).toHaveBeenCalledTimes(recovery === "initial" ? 2 : 3);
    } finally {
      stop();
    }
  },
);
it("projects pruned firing output with an explicit notice instead of empty output", async () => {
  const f = fixture();
  const summaries = unwrapRpcResult(await f.mock.rpc["triggers.list"]({})).triggers;
  const summary = summaries.find((s) => s.name === "Morning email summary")!;
  const wire = unwrapRpcResult(await f.mock.rpc["triggers.get"]({ triggerId: summary.id }));
  const baseOccurrence = wire.occurrences[0]!;
  const detail = scheduleDetail(
    {
      ...wire,
      occurrences: [
        {
          ...baseOccurrence,
          outputPrunedAt: "2026-11-23T00:00:00.000Z",
          result: null,
          status: "succeeded",
          stderr: "",
          stdout: "",
        },
        {
          ...baseOccurrence,
          id: createId("triggerOccurrence"),
          outputPrunedAt: null,
          result: null,
          status: "succeeded",
          stderr: "",
          stdout: "",
        },
      ],
    },
    f.snapshot(),
  );
  expect(detail.occurrences[0]?.output).toBe("Opensteer no longer keeps this firing's output.");
  expect(detail.occurrences[1]?.output).toBeNull();
});
it("refreshes a queued run's label once a minute passes without a new read", async () => {
  const f = fixture();
  const summaries = unwrapRpcResult(await f.mock.rpc["triggers.list"]({})).triggers;
  const summary = summaries.find((s) => s.name === "Morning email summary")!;
  const wire = unwrapRpcResult(await f.mock.rpc["triggers.get"]({ triggerId: summary.id }));
  let now = Date.parse("2026-11-01T12:00:00.000Z");
  const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
  const pending = {
    ...wire.occurrences[0]!,
    completedAt: null,
    contactLostAt: null,
    createdAt: new Date(now).toISOString(),
    exitCode: null,
    status: "pending" as const,
  };
  f.get.mockResolvedValue({ ok: true, data: { ...wire, occurrences: [pending] } });
  const resource = schedulesClient(f.client).detail(summary.id);
  const stop = resource.subscribe(() => {});
  try {
    const initial = await ready(resource.getSnapshot);
    expect(initial.occurrences[0]?.outcome).toBe("Queued");
    const sameMinute = resource.getSnapshot();
    now += 10_000;
    expect(resource.getSnapshot()).toBe(sameMinute);

    now += 2 * 60_000;
    expect(resource.getSnapshot().data?.occurrences[0]?.outcome).toBe("Waiting for its computer");
  } finally {
    stop();
    nowSpy.mockRestore();
  }
});
