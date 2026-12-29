// @vitest-environment happy-dom
import {
  ThreadIdSchema,
  type AgentCommandActivity,
  type AgentOperationId,
  type AgentOperationView,
} from "@opensteer/core";
import { rpcSuccess } from "@opensteer/protocol";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HostClient, TaskEntry, TaskListState, ThreadSummary } from "../host/client.js";
import { mockAgentWorkAgents } from "../mock/mock-agent-work.js";
import { mockConnectedAgents } from "../mock/mock-connected-agents.js";
import { MockHostClient } from "../mock/mock-host-client.js";
import { useAgentView } from "./use-agent-view.js";

type View = ReturnType<typeof useAgentView>;
type ActivityPage = {
  operations: AgentOperationView[];
  commands: AgentCommandActivity[];
  nextBefore: string | null;
};

let root: ReturnType<typeof createRoot>;
let view: View | null;
let clients: MockHostClient[];

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  root = createRoot(document.createElement("div"));
  view = null;
  clients = [];
});

afterEach(() => {
  act(() => root.unmount());
  for (const client of clients) client.dispose();
  vi.unstubAllGlobals();
});

function Reader({ client, connectionId }: { client: HostClient; connectionId: string }) {
  view = useAgentView(client, connectionId);
  return null;
}

function renderView(client: HostClient, connectionId: string) {
  return act(async () => root.render(createElement(Reader, { client, connectionId })));
}

function taskEntry(thread: ThreadSummary): TaskEntry {
  return {
    failure: null,
    lastReply: null,
    thread,
  };
}

function taskCommand(
  id: string,
  task: NonNullable<AgentCommandActivity["task"]>,
  createdAt: string,
): AgentCommandActivity {
  return {
    id,
    type: "thread.start",
    sentence: `ChatGPT started a task: “${task.title}”`,
    task,
    status: "done",
    outcome: "done",
    requestId: null,
    createdAt,
  };
}

function browserOperation(id: string, createdAt: string): AgentOperationView {
  return {
    id: id as AgentOperationId,
    tool: "tab_click",
    target: {
      grant: { kind: "browser-profile", profileId: "bpr_1" },
      name: "Work",
      device: null,
    },
    mode: "auto",
    effect: "write",
    state: "completed",
    decision: { by: "full-access" },
    outcome: "completed",
    requestId: null,
    createdAt,
    handedOffAt: createdAt,
    completedAt: createdAt,
  } as AgentOperationView;
}

async function createHarness(page: ActivityPage) {
  const host = new MockHostClient({ latencyMs: 0, ...mockConnectedAgents("seeded") });
  clients.push(host);
  await host.load();
  host.mockAgentWork();

  const initial = host.getSnapshot();
  const templateThread = initial.threads[0];
  if (!templateThread) throw new Error("Expected at least one mock thread");
  const taskWindow: TaskListState["window"] = initial.tasks?.window ?? {
    byteCount: 0,
    hasMore: false,
    itemCount: 0,
    nextBefore: null,
  };
  const taskList = (entries: readonly TaskEntry[]): TaskListState => ({
    entries,
    window: taskWindow,
  });

  let snapshot = {
    ...initial,
    agentLive: {},
    threads: [] as ThreadSummary[],
    activeTasks: [] as readonly TaskEntry[],
    tasks: taskList([]),
  };
  const listeners = new Set<() => void>();
  vi.spyOn(host, "getSnapshot").mockImplementation(() => snapshot);
  vi.spyOn(host, "subscribe").mockImplementation((listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  });

  const updateSnapshot = (mutate: (current: typeof snapshot) => typeof snapshot) => {
    snapshot = mutate(snapshot);
    for (const listener of listeners) listener();
  };

  const baseRpc = host.rpc;
  const activityReads = vi.fn<(typeof baseRpc)["connections.activity"]>(async () =>
    rpcSuccess(page),
  );
  const listConnections = vi.fn<(typeof baseRpc)["connections.list"]>(async (input, options) => {
    const result = await baseRpc["connections.list"](input, options);
    if (!result.ok) return result;
    const attachTasks = <T extends { readonly id: string }>(rows: readonly T[]) =>
      rows.map((row) => ({
        ...row,
        tasks: snapshot.activeTasks
          .filter(
            ({ thread }) => thread.status === "running" && thread.originConnectionId === row.id,
          )
          .map(({ thread }) => ({ id: ThreadIdSchema.parse(thread.id), title: thread.title })),
      }));
    return rpcSuccess({
      ...result.data,
      connections: attachTasks(result.data.connections),
      endedConnections: attachTasks(result.data.endedConnections),
    });
  });

  Object.defineProperty(host, "rpc", {
    value: new Proxy(baseRpc, {
      get: (target, name) => {
        if (name === "connections.activity") return activityReads;
        if (name === "connections.list") return listConnections;
        return Reflect.get(target, name);
      },
    }),
  });

  const makeThread = (
    overrides: Partial<ThreadSummary> & Pick<ThreadSummary, "id" | "title">,
  ): ThreadSummary => ({
    ...templateThread,
    status: "idle",
    inputQueuePaused: false,
    latestRunStatus: "completed",
    queuedForAgent: null,
    ...overrides,
  });

  return { host, updateSnapshot, activityReads, makeThread, taskList };
}

function allStretches(current: View | null) {
  return current?.history.days.flatMap((day) => day.items) ?? [];
}

describe("useAgentView task title overlay", () => {
  const chatgpt = mockAgentWorkAgents.quiet;
  const claude = mockAgentWorkAgents.working;
  const auditTaskId = ThreadIdSchema.parse("thr_00000000-0000-4000-8000-000000000101");
  const otherTaskId = ThreadIdSchema.parse("thr_00000000-0000-4000-8000-000000000102");
  const directoryTaskId = ThreadIdSchema.parse("thr_00000000-0000-4000-8000-000000000103");
  const archivedTaskId = ThreadIdSchema.parse("thr_00000000-0000-4000-8000-000000000104");

  it("updates the mounted Activity task title and task list together when renamed via sidebar", async () => {
    const { host, updateSnapshot, activityReads, makeThread, taskList } = await createHarness({
      operations: [browserOperation("aop_work_1", "2027-01-08T10:05:00.000Z")],
      commands: [
        taskCommand("cmd_audit_1", { id: auditTaskId, title: "Audit" }, "2027-01-08T10:07:00.000Z"),
      ],
      nextBefore: null,
    });

    const auditThread = makeThread({
      id: auditTaskId,
      title: "Audit",
      status: "running",
      latestRunStatus: "running",
      originConnectionId: chatgpt,
    });
    const claudeThread = makeThread({
      id: otherTaskId,
      title: "Other agent audit",
      status: "running",
      latestRunStatus: "running",
      originConnectionId: claude,
    });

    updateSnapshot((current) => ({
      ...current,
      threads: [auditThread, claudeThread],
      activeTasks: [taskEntry(auditThread), taskEntry(claudeThread)],
      tasks: taskList([taskEntry(auditThread), taskEntry(claudeThread)]),
    }));

    await renderView(host, chatgpt);
    await vi.waitFor(() => {
      expect(view?.history.loading).toBe(false);
      expect(view?.connection?.tasks).toEqual([{ id: auditTaskId, title: "Audit" }]);
      expect(view?.holdings).toEqual([{ kind: "task", id: auditTaskId, name: "Audit" }]);
    });

    expect(activityReads).toHaveBeenCalledTimes(1);
    const initialTaskStretch = allStretches(view).find(
      (stretch) => stretch.place.key === `task:${auditTaskId}`,
    );
    expect(initialTaskStretch).toMatchObject({
      place: {
        key: `task:${auditTaskId}`,
        name: "Audit",
        parts: [{ name: "Audit" }],
      },
      now: "Now",
    });
    expect(allStretches(view).find((stretch) => stretch.place.name === "Work")).toBeDefined();

    // Rename "Audit" -> "Review" in the sidebar task directory while Activity stays open.
    const renamedAudit: ThreadSummary = { ...auditThread, title: "Review" };
    await act(async () => {
      updateSnapshot((current) => ({
        ...current,
        threads: [renamedAudit, claudeThread],
        activeTasks: [taskEntry(renamedAudit), taskEntry(claudeThread)],
        tasks: taskList([taskEntry(renamedAudit), taskEntry(claudeThread)]),
      }));
    });

    await vi.waitFor(() => {
      expect(view?.connection?.tasks).toEqual([{ id: auditTaskId, title: "Review" }]);
      expect(view?.holdings).toEqual([{ kind: "task", id: auditTaskId, name: "Review" }]);
    });

    const renamedTaskStretch = allStretches(view).find(
      (stretch) => stretch.place.key === `task:${auditTaskId}`,
    );
    expect(renamedTaskStretch).toMatchObject({
      place: {
        key: `task:${auditTaskId}`,
        name: "Review",
        parts: [{ name: "Review" }],
      },
      now: "Now",
    });
    // No extra history read is triggered; other work and attribution stay intact.
    expect(activityReads).toHaveBeenCalledTimes(1);
    expect(allStretches(view).find((stretch) => stretch.place.name === "Work")).toBeDefined();
    expect(view?.holdings.some((holding) => holding.id === otherTaskId)).toBe(false);

    // Renaming another agent's task does not alter ChatGPT's Activity title or holdings.
    const renamedClaude: ThreadSummary = { ...claudeThread, title: "Other agent renamed" };
    await act(async () => {
      updateSnapshot((current) => ({
        ...current,
        threads: [renamedAudit, renamedClaude],
        activeTasks: [taskEntry(renamedAudit), taskEntry(renamedClaude)],
        tasks: taskList([taskEntry(renamedAudit), taskEntry(renamedClaude)]),
      }));
    });
    expect(
      allStretches(view).find((stretch) => stretch.place.key === `task:${auditTaskId}`)?.place.name,
    ).toBe("Review");
    expect(view?.holdings).toEqual([{ kind: "task", id: auditTaskId, name: "Review" }]);
  });

  it("reads the current title from the task directory and preserves history titles without a current record", async () => {
    const browserCommand: AgentCommandActivity = {
      id: "cmd_browser_1",
      type: "tab.open",
      sentence: "ChatGPT opened a tab",
      browserName: "Cloud Browser",
      status: "done",
      outcome: "done",
      requestId: null,
      createdAt: "2027-01-08T10:04:00.000Z",
    };
    const { host, updateSnapshot, activityReads, makeThread, taskList } = await createHarness({
      operations: [],
      commands: [
        browserCommand,
        taskCommand(
          "cmd_dir_1",
          { id: directoryTaskId, title: "Initial draft" },
          "2027-01-08T10:06:00.000Z",
        ),
        taskCommand(
          "cmd_archived_1",
          { id: archivedTaskId, title: "Archived history title" },
          "2027-01-08T10:08:00.000Z",
        ),
      ],
      nextBefore: null,
    });

    const directoryThread = makeThread({
      id: directoryTaskId,
      title: "Final notes",
      originConnectionId: chatgpt,
    });
    updateSnapshot((current) => ({
      ...current,
      threads: [],
      activeTasks: [],
      tasks: taskList([taskEntry(directoryThread)]),
    }));

    await renderView(host, chatgpt);
    await vi.waitFor(() => expect(view?.history.loading).toBe(false));

    expect(
      allStretches(view).find((stretch) => stretch.place.key === `task:${directoryTaskId}`),
    ).toMatchObject({
      place: {
        key: `task:${directoryTaskId}`,
        name: "Final notes",
        parts: [{ name: "Final notes" }],
      },
    });
    expect(
      allStretches(view).find((stretch) => stretch.place.key === `task:${archivedTaskId}`),
    ).toMatchObject({
      place: {
        key: `task:${archivedTaskId}`,
        name: "Archived history title",
        parts: [{ name: "Archived history title" }],
      },
    });
    expect(
      allStretches(view).find((stretch) => stretch.place.key === "browser:Cloud Browser"),
    ).toMatchObject({
      place: {
        key: "browser:Cloud Browser",
        name: "Cloud Browser",
      },
    });

    // When the current directory record leaves, the history title is preserved.
    await act(async () => {
      updateSnapshot((current) => ({
        ...current,
        tasks: taskList([]),
      }));
    });
    expect(
      allStretches(view).find((stretch) => stretch.place.key === `task:${directoryTaskId}`)?.place
        .name,
    ).toBe("Initial draft");
    expect(activityReads).toHaveBeenCalledTimes(1);
  });

  it("keeps live stopped and queuedForAgent fields accurate alongside live title updates", async () => {
    const { host, updateSnapshot, activityReads, makeThread, taskList } = await createHarness({
      operations: [],
      commands: [
        taskCommand(
          "cmd_live_fields_1",
          { id: auditTaskId, title: "Audit" },
          "2027-01-08T10:10:00.000Z",
        ),
      ],
      nextBefore: null,
    });

    const baseThread = makeThread({
      id: auditTaskId,
      title: "Audit",
      originConnectionId: chatgpt,
    });
    updateSnapshot((current) => ({
      ...current,
      threads: [baseThread],
      tasks: taskList([taskEntry(baseThread)]),
    }));

    await renderView(host, chatgpt);
    await vi.waitFor(() => expect(view?.history.loading).toBe(false));

    expect(
      allStretches(view).find((stretch) => stretch.place.key === `task:${auditTaskId}`),
    ).toMatchObject({
      place: { key: `task:${auditTaskId}`, name: "Audit" },
      status: null,
    });

    // Live rename plus queuedForAgent overlay.
    const queuedThread: ThreadSummary = {
      ...baseThread,
      title: "Review",
      inputQueuePaused: true,
      queuedForAgent: "ChatGPT",
    };
    await act(async () => {
      updateSnapshot((current) => ({
        ...current,
        threads: [queuedThread],
        tasks: taskList([taskEntry(queuedThread)]),
      }));
    });
    expect(
      allStretches(view).find((stretch) => stretch.place.key === `task:${auditTaskId}`),
    ).toMatchObject({
      place: { key: `task:${auditTaskId}`, name: "Review" },
      status: "Queued · Resume ChatGPT to go on.",
    });

    // Live rename plus stopped overlay.
    const stoppedThread: ThreadSummary = {
      ...baseThread,
      title: "Review (stopped)",
      inputQueuePaused: false,
      queuedForAgent: null,
      latestRunStatus: "interrupted",
    };
    await act(async () => {
      updateSnapshot((current) => ({
        ...current,
        threads: [stoppedThread],
        tasks: taskList([taskEntry(stoppedThread)]),
      }));
    });
    expect(
      allStretches(view).find((stretch) => stretch.place.key === `task:${auditTaskId}`),
    ).toMatchObject({
      place: { key: `task:${auditTaskId}`, name: "Review (stopped)" },
      status: "Stopped",
    });

    // Cleared back to active/completed without stopped or queued status.
    const resumedThread: ThreadSummary = {
      ...baseThread,
      title: "Review",
      inputQueuePaused: false,
      queuedForAgent: null,
      latestRunStatus: "completed",
    };
    await act(async () => {
      updateSnapshot((current) => ({
        ...current,
        threads: [resumedThread],
        tasks: taskList([taskEntry(resumedThread)]),
      }));
    });
    expect(
      allStretches(view).find((stretch) => stretch.place.key === `task:${auditTaskId}`),
    ).toMatchObject({
      place: { key: `task:${auditTaskId}`, name: "Review" },
      status: null,
    });
    expect(activityReads).toHaveBeenCalledTimes(1);
  });
});
