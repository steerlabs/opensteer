import { idleTaskWork } from "@opensteer/core";
import { describe, expect, it } from "vitest";
import type { EnvironmentSummary, RunQueueEntry, TranscriptEntry } from "./client.js";
import { threadActivity, threadStartWait, threadStartsRunForMessage } from "./thread-activity.js";

const thread = { id: "thr_1", inputQueuePaused: false, status: "idle" as const };
const run = (status: RunQueueEntry["status"]): RunQueueEntry => ({
  createdAt: "2026-11-18T00:00:00.000Z",
  id: "run_1",
  runOrdinal: 1,
  status,
  threadId: thread.id,
});

it("reads background work from the task even without a transcript or run queue", () => {
  expect(
    threadActivity({
      entries: [],
      runQueue: [],
      thread: { ...thread, work: { ...idleTaskWork, phase: "background", subagents: 2 } },
    }),
  ).toBe("background");
});

it("ignores a background flag on a transcript Run", () => {
  const running = run("running");
  const entry: TranscriptEntry = {
    kind: "run",
    id: running.id,
    runId: running.id,
    status: "running",
    background: true,
    createdAt: running.createdAt,
    error: null,
    replyMessageId: null,
  };
  expect(
    threadActivity({
      entries: [entry],
      runQueue: [running],
      thread: { ...thread, status: "running", work: { ...idleTaskWork, phase: "turn" } },
    }),
  ).toBe("working");
});

describe("threadStartsRunForMessage", () => {
  // A pending bubble was drawn as the next Run's message while the Host,
  // still running maintenance on an idle task, would hold it as a waiting input.
  it("holds a message behind a Run the idle task is still running", () => {
    expect(threadStartsRunForMessage({ runQueue: [], thread })).toBe(true);
    expect(threadStartsRunForMessage({ runQueue: [run("running")], thread })).toBe(false);
    expect(threadStartsRunForMessage({ runQueue: [run("starting")], thread })).toBe(false);
    expect(
      threadStartsRunForMessage({
        runQueue: [{ ...run("running"), threadId: "thr_other" }],
        thread,
      }),
    ).toBe(true);
    // A Stop's hold does not keep the person's own message from starting the next Run.
    const held = { ...thread, inputQueuePaused: true };
    expect(threadStartsRunForMessage({ runQueue: [], thread: held })).toBe(true);
    expect(
      threadStartsRunForMessage({ runQueue: [], thread: { ...thread, status: "running" } }),
    ).toBe(false);
  });
});

describe("threadStartWait while agents are stopped", () => {
  it("says a queued task waits because agents are stopped on its computer, until they resume", () => {
    const environment = {
      capabilities: [],
      connected: true,
      harnessAuthenticationAllowed: true,
      harnessCatalogs: [],
      harnessDrivers: [],
      id: "env_studio",
      kind: "personal",
      name: "Studio Mac",
      runnerId: "rnr_studio",
      status: "connected",
      can: { executeTasks: true },
      agentsStoppedSince: "2026-11-20T10:42:00.000Z",
    } as unknown as EnvironmentSummary;
    const input = {
      environments: [environment],
      runQueue: [{ ...run("queued"), threadId: "thr_1" }],
      thread: {
        ...thread,
        status: "running" as const,
        environmentId: "env_studio",
        harnessInstanceId: "hin_1",
        harnessLabel: "Codex",
      },
    };
    expect(threadStartWait(input)?.label).toBe(
      "Waiting: agents are stopped on Studio Mac. This starts when they’re resumed there.",
    );
    expect(
      threadStartWait({ ...input, environments: [{ ...environment, agentsStoppedSince: null }] }),
    ).toBeNull();
  });
});

describe("threadStartWait", () => {
  // What holds a Run now comes first: an unconfirmed stop, then its computer offline or stopped.
  interface State {
    connected?: boolean;
    wakes?: true;
    workspaceReturn?: "restarting";
    agentsStoppedSince?: string | null;
    filesArriving?: true;
    executeTasks?: boolean;
    harnessDrivers?: readonly { readiness: string }[];
    account?: "authentication-required" | "preparing" | "ready";
  }
  const environment = (state: State) =>
    ({
      capabilities: [],
      workspaceReturn: state.workspaceReturn && { reason: state.workspaceReturn },
      connected: state.connected ?? true,
      harnessAuthenticationAllowed: true,
      harnessCatalogs: state.account ? [{ harnessInstanceId: "hin_1", status: state.account }] : [],
      harnessDrivers: state.harnessDrivers ?? [],
      id: "env_cc",
      kind: "personal",
      name: "Cloud Computer",
      runnerId: "rnr_cc",
      status: "connected",
      can: {
        executeTasks: state.executeTasks ?? true,
        ...(state.wakes ? { wakeWorkspace: true } : {}),
      },
      agentsStoppedSince: state.agentsStoppedSince ?? null,
      ...(state.filesArriving ? { filesArriving: true } : {}),
    }) as unknown as EnvironmentSummary;
  const wait = (reason: "previous-stop-unconfirmed" | null, state: State) =>
    threadStartWait({
      environments: [environment(state)],
      runQueue: [{ ...run("queued"), ...(reason ? { startHoldReason: reason } : {}) }],
      thread: {
        ...thread,
        status: "running" as const,
        environmentId: "env_cc",
        harnessInstanceId: "hin_1",
        harnessLabel: "OpenCode",
        runStartHoldReason: reason,
      },
    }) ?? null;
  it("says where tasks turned off on a connected computer are turned on again", () => {
    expect(
      threadStartWait({
        environments: [environment({ executeTasks: false })],
        runQueue: [run("queued")],
        thread: {
          ...thread,
          status: "running" as const,
          environmentId: "env_cc",
          harnessInstanceId: "hin_1",
          harnessLabel: "OpenCode",
        },
      })?.label,
    ).toBe("Waiting: tasks are turned off on Cloud Computer. Turn them on for it in Devices.");
  });
  it.each([
    ["previous-stop-unconfirmed", {}, "stop-unconfirmed"],
    ["previous-stop-unconfirmed", { connected: false }, "stop-unconfirmed"],
    [null, { agentsStoppedSince: "2026-11-25T10:00:00.000Z" }, "agents-stopped"],
    [null, { filesArriving: true }, "files-arriving"],
    [null, { filesArriving: true, connected: false }, "computer-offline"],
    [null, { connected: false }, "computer-offline"],
    [null, { connected: false, wakes: true }, "computer-waking"],
    [null, { connected: false, executeTasks: false }, "computer-offline"],
    [null, { executeTasks: false }, "tasks-off"],
    [null, { executeTasks: false, harnessDrivers: [{ readiness: "ready" }] }, "tasks-off"],
    [null, { executeTasks: false, harnessDrivers: [{ readiness: "unavailable" }] }, null],
    [null, { account: "preparing" }, "account-preparing"],
    [null, { account: "authentication-required" }, "account-signed-out"],
    [null, { account: "authentication-required", connected: false }, "computer-offline"],
    [null, { account: "ready" }, null],
    [null, {}, null],
  ] as const)("a Run held %s on a computer %j reads as %s", (reason, state, kind) => {
    expect(wait(reason, state)?.kind ?? null).toBe(kind);
  });
  it("says that a computer Opensteer just moved to still takes over the files", () => {
    expect(wait(null, { filesArriving: true })?.label).toBe("Waiting: Cloud Computer is starting.");
  });
  it("says which sign-in queued work waits for, and that it needs nothing after that", () => {
    expect(wait(null, { account: "authentication-required" })?.label).toBe(
      "Waiting: sign in to OpenCode. This starts by itself after that.",
    );
  });
  it("keeps an interrupted task waiting for the same computer", () => {
    expect(wait(null, { connected: false, workspaceReturn: "restarting" })).toEqual({
      kind: "computer-starting",
      label: "Sends when it's back.",
    });
    expect(
      wait("previous-stop-unconfirmed", { connected: false, workspaceReturn: "restarting" })?.kind,
    ).toBe("stop-unconfirmed");
    expect(wait(null, { connected: true, workspaceReturn: "restarting" })).toBeNull();
  });
  it("says that queued work wakes a sleeping Cloud Computer", () => {
    expect(wait(null, { connected: false, wakes: true })?.label).toBe(
      "Waking Cloud Computer. This starts once it connects.",
    );
  });
});
