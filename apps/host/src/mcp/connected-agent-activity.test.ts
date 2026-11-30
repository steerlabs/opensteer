import { createId, type ConnectedAgentActivity, type Thread, type UserId } from "@opensteer/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ConnectionCaller } from "./agent-caller.js";
import { ConnectedAgentActivityTracker } from "./connected-agent-activity.js";

const owner = createId("user") as UserId;

function makeCaller(overrides: Partial<ConnectionCaller> = {}): ConnectionCaller {
  return {
    kind: "connection",
    key: "connection:mcn_1",
    connectionId: "mcn_1",
    userId: owner,
    accessMode: "full-access",
    grant: { scope: "everything" },
    grantRevision: 1,
    label: "T3 Code",
    clientName: "T3 Code",
    ...overrides,
  };
}

function makeThread(title: string): Thread {
  return {
    id: createId("thread"),
    title,
  } as Thread;
}

describe("ConnectedAgentActivityTracker", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("witnesses task steering, transitions from live to calm after acting window, and expires after dwell", () => {
    vi.useFakeTimers();
    const start = new Date("2026-11-30T14:00:00.000Z").getTime();
    vi.setSystemTime(start);
    const notices: ConnectedAgentActivity[] = [];
    const tracker = new ConnectedAgentActivityTracker((_userId, notice) => notices.push(notice), {
      actingWindowMs: 15_000,
      recentWindowMs: 5 * 60_000,
    });

    const caller = makeCaller();
    const task = makeThread("Send 50 NYC LinkedIn invites");
    const handle = tracker.begin(
      caller,
      "opensteer_task_send",
      { taskId: task.id, delivery: "steer" },
      [task],
    );

    expect(notices.at(-1)).toMatchObject({
      connectionId: "mcn_1",
      agent: { id: "mcn_1", label: "T3 Code" },
      items: [
        {
          key: `task:${task.id}`,
          tool: "opensteer_task_send",
          summary: "Steered “Send 50 NYC LinkedIn invites”",
          liveSummary: "Steering “Send 50 NYC LinkedIn invites”",
          inFlight: true,
          destination: { kind: "task", threadId: task.id },
        },
      ],
    });

    tracker.end(handle);
    // Still live during the 15s smoothing window.
    vi.advanceTimersByTime(10_000);
    expect(notices.at(-1)?.items[0]?.inFlight).toBe(true);

    // After 15s, drops calmly to inFlight: false without disappearing.
    vi.advanceTimersByTime(5_000);
    expect(notices.at(-1)?.items[0]?.inFlight).toBe(false);
    expect(tracker.current(owner)).toHaveLength(1);

    // After 5 minutes quiet, clears cleanly.
    vi.advanceTimersByTime(5 * 60_000);
    expect(notices.at(-1)?.cleared).toBe(true);
    expect(tracker.current(owner)).toEqual([]);
  });

  it("deduplicates repeated calls on the same target and refines opensteer_task_create on completion", () => {
    vi.useFakeTimers();
    const notices: ConnectedAgentActivity[] = [];
    const tracker = new ConnectedAgentActivityTracker((_userId, notice) => notices.push(notice));
    const caller = makeCaller();

    const h1 = tracker.begin(caller, "discover", {});
    tracker.end(h1);
    const h2 = tracker.begin(caller, "opensteer_state", { area: "settings" });
    tracker.end(h2);
    // discover and opensteer_state share the `home:inspect` key so metadata reads never spam rows.
    expect(tracker.current(owner)[0]?.items).toHaveLength(1);
    expect(tracker.current(owner)[0]?.items[0]?.summary).toBe("Read settings");

    const createdId = createId("thread");
    const h3 = tracker.begin(caller, "opensteer_task_create", { title: "Sync YC CRM lead notes" });
    tracker.end(h3, { taskId: createdId, title: "Sync YC CRM lead notes" });
    const createdItem = tracker
      .current(owner)[0]
      ?.items.find((entry) => entry.key === `task:${createdId}`);
    expect(createdItem).toMatchObject({
      summary: "Started “Sync YC CRM lead notes”",
      destination: { kind: "task", threadId: createdId },
    });

    // Direct tools returning ComputerUseOutputSchema carry taskId under structuredContent.
    const directId = createId("thread");
    const h4 = tracker.begin(caller, "browser_use", { script: "page.title()" });
    tracker.end(h4, {
      content: [{ type: "text", text: "Done" }],
      structuredContent: { status: "completed", taskId: directId, operationId: "op_1" },
    });
    const directItem = tracker
      .current(owner)[0]
      ?.items.find((entry) => entry.key === `direct:${directId}`);
    expect(directItem).toMatchObject({
      summary: "Used browser",
      destination: { kind: "task", threadId: directId },
    });
  });

  it("clears connection activity immediately on disconnect", () => {
    const notices: ConnectedAgentActivity[] = [];
    const tracker = new ConnectedAgentActivityTracker((_userId, notice) => notices.push(notice));
    const h = tracker.begin(makeCaller(), "opensteer_command", {
      command: { type: "trigger.create", name: "Morning brief" },
    });
    tracker.end(h);
    expect(tracker.current(owner)[0]?.items[0]?.summary).toBe("Created automation “Morning brief”");

    tracker.clearConnection("mcn_1");
    expect(notices.at(-1)?.cleared).toBe(true);
    expect(tracker.current(owner)).toEqual([]);
  });
});
