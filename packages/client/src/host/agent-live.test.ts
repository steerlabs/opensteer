import { describe, expect, it } from "vitest";
import { MockHostClient, mockAgentWorkThreads, mockConnectedAgents } from "../mock/index.js";
import { sessionActingIn } from "./agent-live.js";
import { sessionSlotFromHome, sessionTaskView } from "./agent-work.js";
import { taskList } from "./task-list.js";

/*
 * Every surface that says a connected agent works reads one rule (`sessionActing`): the Home's
 * live record for the task's current session. An open session is a lease, never proof of work.
 */

function seeded() {
  const client = new MockHostClient({ latencyMs: 0, ...mockConnectedAgents("seeded") });
  client.mockAgentWork({ livePanel: "one" });
  return client;
}
const threadId = mockAgentWorkThreads.shopping;

function surfaces(client: MockHostClient) {
  const snapshot = client.getSnapshot();
  const thread = snapshot.threads.find(({ id }) => id === threadId)!;
  const list = taskList(snapshot);
  const view = sessionTaskView({
    thread,
    slot: sessionSlotFromHome(thread.externalWork),
    acting: sessionActingIn(snapshot, threadId),
  });
  return {
    acting: sessionActingIn(snapshot, threadId),
    row: [...list.working, ...list.ready].find((row) => row.threadId === threadId),
    working: list.working.some((row) => row.threadId === threadId),
    view,
  };
}

describe("whether a connected agent works a task now", () => {
  it("says working in the task list and on its page only while the Home says it acts", () => {
    const client = seeded();
    const running = taskList(client.getSnapshot()).running;
    expect(surfaces(client)).toMatchObject({
      acting: true,
      row: { tone: "working" },
      working: true,
      view: { state: "working", statusLine: "“ChatGPT” is working" },
    });
    // The agent finished: its session is still open for its next call, and nothing runs.
    client.mockAgentLiveWork(threadId, { acting: false, operations: [] });
    const quiet = surfaces(client);
    expect(quiet).toMatchObject({
      acting: false,
      row: { tone: "idle", line: "Idle" },
      // Still under way (its session is open), so the row keeps its place among working tasks.
      working: true,
      view: { state: "idle", statusLine: "“ChatGPT” is idle" },
    });
    expect(quiet.view?.stop?.sessionId).toBe(
      client.getSnapshot().threads.find(({ id }) => id === threadId)!.externalWork!.sessionId,
    );
    // Nor is it counted among the tasks working now.
    expect(taskList(client.getSnapshot()).running).toBe(running - 1);
  });

  it("never reads another session's record, an ended one, or none as work", () => {
    const client = seeded();
    const snapshot = client.getSnapshot();
    const record = snapshot.agentLiveWork![threadId]!;
    const other = { ...record, sessionId: "ags_00000000-0000-4000-8000-0000000000ff" as never };
    for (const agentLiveWork of [
      { [threadId]: other },
      { [threadId]: { ...record, ended: true as const } },
      {},
    ])
      expect(sessionActingIn({ ...snapshot, agentLiveWork }, threadId)).toBe(false);
    // An older Home's place notice carries no `acting`: it reads as at work, as it did there.
    const { acting: _acting, ...older } = record;
    expect(sessionActingIn({ ...snapshot, agentLiveWork: { [threadId]: older } }, threadId)).toBe(
      true,
    );
  });
});
