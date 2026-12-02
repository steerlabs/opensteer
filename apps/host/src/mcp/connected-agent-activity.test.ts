import {
  ConnectedAgentActivitySchema,
  createId,
  type ConnectedAgentActivity,
  type Thread,
  type UserId,
} from "@opensteer/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
    label: "Local agent",
    clientName: "Local agent",
    ...overrides,
  };
}

function makeThread(title: string): Thread {
  return {
    id: createId("thread"),
    title,
  } as Thread;
}

const returned = (result?: unknown) => ({ kind: "returned" as const, result });
const threw = { kind: "threw" as const };

function setUp() {
  const notices: ConnectedAgentActivity[] = [];
  const tracker = new ConnectedAgentActivityTracker((_userId, notice) => notices.push(notice), {
    recentWindowMs: 5 * 60_000,
    coalesceMs: 250,
  });
  /** Past the coalescing window: the frame that carries the latest state has gone out. */
  const flush = () => vi.advanceTimersByTime(250);
  const items = () => tracker.current(owner)[0]?.items ?? [];
  const item = (key: string) => items().find((entry) => entry.key === key);
  return { notices, tracker, flush, items, item };
}

describe("ConnectedAgentActivityTracker", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-30T14:00:00.000Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps every frame deliverable when what the agent named is longer than a frame key", () => {
    const { notices, tracker, flush } = setUp();
    const caller = makeCaller();
    // Plugin namespaces as long as a plugin may name, alike but for their last character, and a
    // command type of any length the agent sent.
    const long = "n".repeat(255);
    for (const namespace of [`${long}a`, `${long}b`])
      tracker.end(tracker.begin(caller, "plugin_call", { namespace }, []), returned({}));
    tracker.end(
      tracker.begin(caller, "opensteer_command", { command: { type: "x".repeat(4_000) } }, []),
      returned({}),
    );
    flush();
    const frame = notices.at(-1)!;
    // The frame the person's apps parse, whole: every key within the schema, none merged.
    expect(ConnectedAgentActivitySchema.safeParse(frame).success).toBe(true);
    const keys = frame.items.map((entry) => entry.key);
    expect(keys).toHaveLength(3);
    expect(new Set(keys).size).toBe(3);
    for (const key of keys) expect(key.length).toBeLessThanOrEqual(200);
    expect(frame.items.map((entry) => entry.summary)).toContain(`Used ${long}a plugin`);
  });

  it("is in flight exactly while its call runs, past tense the moment it returns, and expires after dwell", () => {
    const { notices, tracker, flush } = setUp();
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
      agent: { id: "mcn_1", label: "Local agent" },
      items: [
        {
          key: `task:${task.id}`,
          tool: "opensteer_task_send",
          liveSummary: "Steering “Send 50 NYC LinkedIn invites”",
          inFlight: true,
          destination: { kind: "task", threadId: task.id },
        },
      ],
    });

    tracker.end(handle, returned({ status: "running" }));
    // What is told now (an attach) is already past tense: no window in which it still "runs".
    expect(tracker.current(owner)[0]?.items[0]).toMatchObject({
      inFlight: false,
      summary: "Steered “Send 50 NYC LinkedIn invites”",
    });
    flush();
    expect(notices.at(-1)?.items[0]).toMatchObject({
      inFlight: false,
      summary: "Steered “Send 50 NYC LinkedIn invites”",
    });
    expect(tracker.current(owner)).toHaveLength(1);

    // After 5 minutes quiet, clears cleanly, and no timer is left behind.
    vi.advanceTimersByTime(5 * 60_000);
    expect(notices.at(-1)?.cleared).toBe(true);
    expect(tracker.current(owner)).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("deduplicates metadata reads, names a created task by its stored title, and refines direct work", () => {
    const { tracker, item, items } = setUp();
    const caller = makeCaller();

    const h1 = tracker.begin(caller, "discover", {});
    tracker.end(h1, returned({}));
    const h2 = tracker.begin(caller, "opensteer_state", { area: "settings" });
    tracker.end(h2, returned({ area: "settings", view: {} }));
    // discover and opensteer_state share the `home:inspect` key so metadata reads never spam rows.
    expect(items()).toHaveLength(1);
    expect(items()[0]?.summary).toBe("Read settings");

    // The agent's proposed title is never shown as the task's: before the Home stores one, the
    // row says a new task; once returned, it is the title the Home stored.
    const createdId = createId("thread");
    const h3 = tracker.begin(caller, "opensteer_task_create", { title: "Agent's own words" });
    expect(item("task:create")).toMatchObject({
      inFlight: true,
      liveSummary: "Starting a new task",
    });
    tracker.end(h3, returned({ id: createdId, title: "Sync YC CRM lead notes" }));
    expect(item("task:create")).toBeUndefined();
    expect(item(`task:${createdId}`)).toMatchObject({
      summary: "Started “Sync YC CRM lead notes”",
      inFlight: false,
      destination: { kind: "task", threadId: createdId },
    });
    const untitledId = createId("thread");
    const h4 = tracker.begin(caller, "opensteer_task_create", { title: "Agent's own words" });
    tracker.end(h4, returned({ id: untitledId, title: null }));
    expect(item(`task:${untitledId}`)?.summary).toBe("Started a new task");
    expect(JSON.stringify(items())).not.toContain("Agent's own words");

    // A task a call targets is named by the title stored for it, not one the command proposes.
    const stored = makeThread("Stored title");
    const h5 = tracker.begin(
      caller,
      "opensteer_command",
      { taskId: stored.id, command: { type: "thread.rename", title: "Proposed title" } },
      [stored],
    );
    tracker.end(h5, returned({ status: "done" }));
    expect(item(`task:${stored.id}`)?.summary).toBe("Updated “Stored title”");

    // Direct tools returning ComputerUseOutputSchema carry taskId under structuredContent.
    const directId = createId("thread");
    const h6 = tracker.begin(caller, "browser_use", { script: "page.title()" });
    tracker.end(
      h6,
      returned({
        content: [{ type: "text", text: "Done" }],
        structuredContent: { status: "completed", taskId: directId, operationId: "op_1" },
      }),
    );
    expect(item(`direct:${directId}`)).toMatchObject({
      summary: "Used browser",
      inFlight: false,
      destination: { kind: "task", threadId: directId },
    });
  });

  it("never words a failed, refused or unanswered call as done", () => {
    const { tracker, item } = setUp();
    const caller = makeCaller();

    const create = tracker.begin(caller, "opensteer_task_create", { title: "Q4 plan" });
    tracker.end(create, threw);
    expect(item("task:create")).toMatchObject({
      summary: "Tried to start a new task",
      inFlight: false,
    });

    const refused = tracker.begin(caller, "opensteer_command", {
      command: { type: "trigger.create", name: "Morning brief" },
    });
    tracker.end(refused, returned({ status: "declined", requestId: "req_1" }));
    expect(item("home:automation:“Morning brief”")?.summary).toBe(
      "Tried to create automation “Morning brief”",
    );

    const asked = tracker.begin(caller, "opensteer_command", {
      command: { type: "trigger.create", name: "Evening brief" },
    });
    tracker.end(asked, returned({ status: "pending", requestId: "req_2", next: "wait" }));
    expect(item("home:automation:“Evening brief”")?.summary).toBe(
      "Asked to create automation “Evening brief”",
    );

    const done = tracker.begin(caller, "opensteer_command", {
      command: { type: "trigger.create", name: "Noon brief" },
    });
    tracker.end(done, returned({ status: "done" }));
    expect(item("home:automation:“Noon brief”")?.summary).toBe("Created automation “Noon brief”");

    const failedScript = createId("thread");
    const browser = tracker.begin(caller, "browser_use", { script: "x" });
    tracker.end(
      browser,
      returned({ isError: true, structuredContent: { status: "failed", taskId: failedScript } }),
    );
    expect(item(`direct:${failedScript}`)?.summary).toBe("Tried to use browser");

    const unknown = tracker.begin(caller, "computer_use", { app: "Safari" });
    tracker.end(unknown, returned({ structuredContent: { status: "unknown" } }));
    expect(item("direct:computer:“Safari”")?.summary).toBe("Tried to use “Safari”");

    // A withdrawal's own success reads "withdrawn".
    const withdraw = tracker.begin(caller, "opensteer_command", { withdraw: "req_2" });
    tracker.end(withdraw, returned({ status: "withdrawn", requestId: "req_2" }));
    expect(item("home:command:withdraw")?.summary).toBe("Withdrew a request");

    // Asking the person is what ask_person does: pending is its success.
    const ask = tracker.begin(caller, "ask_person", { question: "?" });
    tracker.end(ask, returned({ status: "pending" }));
    expect(item("direct:ask")?.summary).toBe("Asked you a question");
  });

  it("gives each concurrent call on one key its own share: refine-then-end and end-then-refine", () => {
    const { tracker, item, items } = setUp();
    const caller = makeCaller();
    const first = createId("thread");
    const second = createId("thread");

    // Two creates with no task id share `task:create`.
    const a = tracker.begin(caller, "opensteer_task_create", {});
    const b = tracker.begin(caller, "opensteer_task_create", {});
    expect(item("task:create")?.inFlight).toBe(true);

    // The first refines to its task; the second still runs, so `task:create` stays in flight.
    tracker.end(a, returned({ id: first, title: "First" }));
    expect(item(`task:${first}`)).toMatchObject({ inFlight: false, summary: "Started “First”" });
    expect(item("task:create")?.inFlight).toBe(true);

    // The second returns: its own share ends, and nothing is left in flight.
    tracker.end(b, returned({ id: second, title: "Second" }));
    expect(item(`task:${second}`)).toMatchObject({ inFlight: false, summary: "Started “Second”" });
    expect(item("task:create")).toBeUndefined();
    expect(items().every(({ inFlight }) => !inFlight)).toBe(true);

    // Two browser calls on `direct:browser`: the first fails without a task, the second refines.
    const c = tracker.begin(caller, "browser_use", { script: "a" });
    const d = tracker.begin(caller, "browser_use", { script: "b" });
    tracker.end(c, threw);
    expect(item("direct:browser")).toMatchObject({
      inFlight: true,
      summary: "Tried to use browser",
    });
    const directId = createId("thread");
    tracker.end(d, returned({ structuredContent: { status: "completed", taskId: directId } }));
    expect(item(`direct:${directId}`)).toMatchObject({ inFlight: false, summary: "Used browser" });
    expect(items().every(({ inFlight }) => !inFlight)).toBe(true);

    // Same again, in the other order: the refining call ends first.
    const e = tracker.begin(caller, "browser_use", { script: "e" });
    const f = tracker.begin(caller, "browser_use", { script: "f" });
    const otherId = createId("thread");
    tracker.end(e, returned({ structuredContent: { status: "completed", taskId: otherId } }));
    expect(item("direct:browser")?.inFlight).toBe(true);
    tracker.end(f, returned({ status: "completed" }));
    expect(item("direct:browser")).toMatchObject({ inFlight: false, summary: "Used browser" });
    expect(items().every(({ inFlight }) => !inFlight)).toBe(true);

    // With every call returned, the dwell ends and so does every timer: nothing leaks.
    vi.advanceTimersByTime(5 * 60_000);
    expect(tracker.current(owner)).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("clears at once on Disconnect, ignores a call that returns after, and never revives it", () => {
    const { notices, tracker, flush } = setUp();
    const h = tracker.begin(makeCaller(), "opensteer_command", {
      command: { type: "trigger.create", name: "Morning brief" },
    });
    const running = tracker.begin(makeCaller(), "browser_use", { script: "x" });
    tracker.end(h, returned({ status: "done" }));
    expect(tracker.current(owner)[0]?.items.map(({ summary }) => summary)).toContain(
      "Created automation “Morning brief”",
    );

    tracker.clearConnection("mcn_1");
    expect(notices.at(-1)?.cleared).toBe(true);
    expect(tracker.current(owner)).toEqual([]);
    const told = notices.length;

    // The call in flight returns after the Disconnect: nothing of it comes back.
    tracker.end(running, returned({ structuredContent: { status: "completed" } }));
    // A call whose check passed before the Disconnect committed begins after it: nothing shows.
    const late = tracker.begin(makeCaller(), "opensteer_task_read", { taskId: createId("thread") });
    flush();
    tracker.end(late, returned({}));
    flush();
    expect(notices).toHaveLength(told);
    expect(tracker.current(owner)).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("sends a bounded number of frames for a burst of calls, the last one carrying the latest state", () => {
    const { notices, tracker, flush } = setUp();
    const caller = makeCaller();
    for (let index = 0; index < 100; index++) {
      const handle = tracker.begin(caller, "opensteer_state", { area: "settings" });
      tracker.end(handle, returned({}));
    }
    // One at once, then at most one per window.
    expect(notices).toHaveLength(1);
    flush();
    expect(notices).toHaveLength(2);
    expect(notices.at(-1)?.items).toMatchObject([{ summary: "Read settings", inFlight: false }]);
    flush();
    expect(notices).toHaveLength(2);
  });

  it("keeps every item a call runs under when trimming to the newest twelve", () => {
    const { tracker, items } = setUp();
    const caller = makeCaller();
    const running = tracker.begin(caller, "browser_use", { script: "long" });
    for (let index = 0; index < 20; index++) {
      vi.advanceTimersByTime(1);
      const handle = tracker.begin(caller, "opensteer_task_read", {
        taskId: createId("thread"),
      });
      tracker.end(handle, returned({}));
    }
    expect(items()).toHaveLength(12);
    expect(items()[0]).toMatchObject({ key: "direct:browser", inFlight: true });
    tracker.end(running, returned({ status: "completed" }));
    expect(items().find(({ key }) => key === "direct:browser")?.inFlight).toBe(false);
  });
});
