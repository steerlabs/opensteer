import { createHook } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  HookInput,
  Options,
  SDKMessage,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import {
  backgroundWakeCause,
  createId,
  ModelSelectionSchema,
  type ThreadAccessMode,
} from "@opensteer/core";
import type {
  HarnessBackgroundEvent,
  HarnessEvent,
  HarnessInput,
  HarnessSessionContext,
} from "@opensteer/harness";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ClaudeHarnessDriver, type ClaudeQueryHandle } from "./claude-driver.js";
import { TESTED_CLAUDE_CODE_VERSION } from "./config.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

type Frame = Record<string, unknown>;
const messageOf = (frame: Frame) => frame as unknown as SDKMessage;

/** A Claude process a test speaks for: it reads what Claude is sent and says what it answers. */
class Engine {
  readonly sent: SDKUserMessage[] = [];
  readonly moves: string[] = [];
  readonly requests: Frame[] = [];
  options!: Options;
  closed = false;
  canMove: () => boolean = () => true;
  readonly #frames: SDKMessage[] = [];
  #wake: (() => void) | undefined;

  readonly query = ({
    options,
    prompt,
  }: {
    readonly options: Options;
    readonly prompt: string | AsyncIterable<SDKUserMessage>;
  }): ClaudeQueryHandle => {
    this.options = options;
    void (async () => {
      if (typeof prompt === "string") return;
      for await (const message of prompt) this.sent.push(message);
    })();
    const close = () => {
      this.closed = true;
      this.#wake?.();
    };
    const next = () => this.#frames.shift();
    const ended = () => this.closed;
    const wait = () => new Promise<void>((resolve) => (this.#wake = resolve));
    return Object.assign(
      {
        async *[Symbol.asyncIterator]() {
          for (;;) {
            const frame = next();
            if (frame) yield frame;
            else if (ended()) return;
            else await wait();
          }
        },
        applyFlagSettings: async () => undefined,
        backgroundTasks: async (callId?: string) => {
          this.moves.push(callId!);
          return this.canMove();
        },
        close,
        interrupt: async () => undefined,
        setModel: async () => undefined,
        stopTask: async () => undefined,
      },
      {
        request: async (request: Frame) => {
          this.requests.push(request);
          return {};
        },
      },
    );
  };

  emit(...frames: Frame[]): void {
    for (const frame of frames)
      this.#frames.push(
        messageOf({ session_id: this.options.sessionId, uuid: randomUUID(), ...frame }),
      );
    this.#wake?.();
  }

  init(overrides: Frame = {}): Frame {
    return {
      apiKeySource: "none",
      capabilities: ["interrupt_receipt_v1", "interrupt_cancel_queued_v1"],
      claude_code_version: TESTED_CLAUDE_CODE_VERSION,
      mcp_servers: [],
      model: "claude-haiku-5-5",
      permissionMode: this.options.permissionMode,
      plugins: [],
      skills: [],
      slash_commands: [],
      subtype: "init",
      tools: [],
      type: "system",
      ...overrides,
    };
  }

  /** The frames Claude sends as it starts reading the newest message. */
  reads(message = this.sent.at(-1)!): Frame[] {
    return ["queued", "started"].map((state) => ({
      command_uuid: message.uuid,
      state,
      type: "command_lifecycle",
    }));
  }

  async tool(name: string, input: Record<string, unknown>, toolUseID: string, extra: Frame = {}) {
    const signal = new AbortController().signal;
    return this.options.canUseTool!(name, input, {
      requestId: randomUUID(),
      signal,
      toolUseID,
      ...extra,
    } as Parameters<NonNullable<Options["canUseTool"]>>[2]);
  }

  hook(event: "PreToolUse" | "Stop", input: Frame = {}) {
    return this.options.hooks![event]![0]!.hooks[0]!(
      { hook_event_name: event, ...input } as unknown as HookInput,
      undefined,
      { signal: new AbortController().signal },
    );
  }
}

const text = (value: string, id = `msg_${randomUUID()}`): Frame => ({
  message: { content: [{ text: value, type: "text" }], id, model: "claude-haiku-5-5" },
  parent_tool_use_id: null,
  type: "assistant",
});
const calls = (
  id: string,
  ...tools: { readonly id: string; readonly input?: unknown; readonly name: string }[]
): Frame[] =>
  tools.map(({ id: callId, input = {}, name }) => ({
    message: {
      content: [{ id: callId, input, name, type: "tool_use" }],
      id,
      model: "claude-haiku-5-5",
    },
    parent_tool_use_id: null,
    type: "assistant",
  }));
const returned = (callId: string, content = "", toolUseResult: unknown = {}, error = false) => ({
  message: {
    content: [{ content, is_error: error, tool_use_id: callId, type: "tool_result" }],
    role: "user",
  },
  parent_tool_use_id: null,
  tool_use_result: toolUseResult,
  type: "user",
});
const result = (reply: string, read: readonly SDKUserMessage[] = []): Frame => ({
  duration_ms: 1,
  is_error: false,
  modelUsage: {},
  num_turns: 1,
  result: reply,
  subtype: "success",
  total_cost_usd: 0,
  type: "result",
  usage: {},
  user_message_uuids: read.map((message) => message.uuid),
});
const system = (subtype: string, fields: Frame = {}): Frame => ({
  subtype,
  type: "system",
  ...fields,
});
const started = (taskId: string, callId: string, fields: Frame = {}): Frame[] => [
  system("task_started", {
    description: `Work ${taskId}`,
    is_backgrounded: true,
    task_id: taskId,
    task_type: "local_bash",
    tool_use_id: callId,
    ...fields,
  }),
  system("background_tasks_changed", {
    tasks: [
      {
        description: `Work ${taskId}`,
        task_id: taskId,
        task_type: (fields.task_type as string | undefined) ?? "local_bash",
      },
    ],
  }),
];
const finished = (taskId: string, fields: Frame = {}): Frame[] => [
  system("task_notification", {
    output_file: "",
    status: "completed",
    summary: `Work ${taskId} completed (exit code 0)`,
    task_id: taskId,
    ...fields,
  }),
  system("background_tasks_changed", { tasks: [] }),
];

function input(value: string, overrides: Partial<HarnessInput> = {}): HarnessInput {
  return {
    author: { displayName: "Person", kind: "human", principalId: "person" },
    content: [{ text: value, type: "text" }],
    createdAt: "2026-12-22T17:00:00.000Z",
    kind: "input",
    messageId: createId("message"),
    ...overrides,
  };
}
const wakeInput = (wake: string, wakeId: string) =>
  input(wake, {
    author: { cause: backgroundWakeCause, kind: "platform", referenceId: wakeId },
    kind: "continuation",
  });

async function harness(
  options: {
    readonly accessMode?: ThreadAccessMode;
    readonly context?: Partial<HarnessSessionContext>;
    readonly retained?: boolean;
  } = {},
) {
  const root = await mkdtemp(join(tmpdir(), "claude-session-"));
  const threadId = createId("thread");
  const state = join(root, "state");
  const workspacePath = join(root, "work");
  await mkdir(state);
  await mkdir(workspacePath);
  const background: HarnessBackgroundEvent[] = [];
  const context: HarnessSessionContext = {
    accessMode: options.accessMode ?? "full-access",
    agentTools: {
      instructions: "",
      skills: [],
      token: "token",
      tools: [],
      toolsRevision: "1",
      url: "http://127.0.0.1:1/mcp",
    },
    commandEnvironment: {},
    environment: { CLAUDE_CONFIG_DIR: join(root, "claude"), HOME: root, PATH: "/usr/bin:/bin" },
    environmentId: createId("environment"),
    harnessInstanceId: createId("harnessInstance"),
    history: [],
    historyWindow: { byteCount: 0, hasEarlier: false, itemCount: 0 },
    instructions: undefined,
    machineAccessNotice: "No other computers are reachable.",
    modelSelection: ModelSelectionSchema.parse({
      modelId: "claude-haiku-5-5",
      options: {},
      providerId: "anthropic",
    }),
    ...(options.retained === false
      ? {}
      : { onBackgroundWork: (event: HarnessBackgroundEvent) => background.push(event) }),
    personLineage: true,
    personalContext: true,
    platformGuide: "Guide.",
    providerState: {
      continuationKey: root,
      kind: "ambient",
      privateStateRoot: state,
      providerHomeDirectory: undefined,
      store: { directory: join(state, "store"), id: "store" },
    },
    signal: new AbortController().signal,
    skills: undefined,
    threadId,
    threadStateDirectory: state,
    workspacePath,
    wrapProcessLaunch: (launch) => launch,
    writableRoots: [workspacePath],
    ...options.context,
  };
  const engine = new Engine();
  const driver = new ClaudeHarnessDriver({
    executable: "/opt/fake/claude",
    sdk: { query: engine.query },
  });
  const adapter = await driver.create({
    config: {},
    instanceId: context.harnessInstanceId,
    sourceId: "anthropic",
  });
  const session = await adapter.startSession(context);
  const events: HarnessEvent[] = [];
  void (async () => {
    for await (const event of session.events) events.push(event);
  })();
  cleanups.push(async () => {
    await adapter.close();
    await rm(root, { force: true, recursive: true });
  });
  const run = (...inputs: readonly HarnessInput[]) =>
    session.execute({
      context: {
        assignment: null,
        startedAt: "2026-12-22T17:00:00.000Z",
        threadState: { previousAssignment: null, previousRun: null },
      },
      environment: {},
      inputs,
      reports: { messages: [], omittedCount: 0, throughSequence: null },
      requestedBy: createId("user"),
      runId: createId("run"),
      signal: new AbortController().signal,
    });
  const sent = (count: number) => vi.waitFor(() => expect(engine.sent).toHaveLength(count));
  /** One whole Run that Claude answers at once. */
  const turn = async (value: string, reply = "OK", ...before: readonly Frame[]) => {
    const already = engine.sent.length;
    const running = run(input(value));
    await sent(already + 1);
    engine.emit(...engine.reads(), engine.init(), ...before, result(reply, [engine.sent.at(-1)!]));
    await running;
  };
  return {
    background,
    context,
    engine,
    events,
    replies: () =>
      events.flatMap((event) =>
        event.type === "assistant.message" && event.data.content[0]?.type === "text"
          ? [event.data.content[0].text]
          : [],
      ),
    root,
    run,
    sent,
    session,
    turn,
    types: () => events.map((event) => event.type),
  };
}

const blocks = (message: SDKUserMessage | undefined) =>
  (message!.message.content as { text?: string; type: string }[]).map((block) => block.text);

describe("work Claude leaves running", () => {
  const leaveCommand = async () => {
    const f = await harness();
    await f.turn(
      "Start the server",
      "Started.",
      ...calls("m1", { id: "c1", name: "Bash", input: { run_in_background: true } }),
      ...started("t1", "c1"),
      returned("c1", "running", { backgroundTaskId: "t1" }),
    );
    return f;
  };

  it("ends the Run with the reply and reports the command before that", async () => {
    const order: string[] = [];
    const f = await harness({
      context: { onBackgroundWork: (event) => order.push(`${event.type}:${event.id}`) },
    });
    const publishing = vi.spyOn(f.events, "push").mockImplementation((...events) => {
      for (const event of events) order.push(event.type);
      return 0;
    });
    await f.turn(
      "Start the server",
      "Started.",
      ...calls("m1", { id: "c1", name: "Bash", input: { run_in_background: true } }),
      ...started("t1", "c1"),
      returned("c1", "running", { backgroundTaskId: "t1" }),
    );
    await vi.waitFor(() => expect(order).toContain("run.completed"));
    publishing.mockRestore();
    expect(order.indexOf("running:t1")).toBeGreaterThan(-1);
    expect(order.indexOf("running:t1")).toBeLessThan(order.indexOf("run.completed"));
    expect(order).not.toContain("run.phase");
    expect(await f.session.releaseForReuse!()).toBe(true);
    expect(f.engine.closed).toBe(false);
  });

  it("wakes the task with the turn Claude started, and shows that turn once", async () => {
    const f = await leaveCommand();
    expect(f.background).toEqual([
      { callId: "c1", id: "t1", kind: "command", label: "Work t1", type: "running" },
    ]);
    const output = join(f.root, "t1.output");
    await writeFile(output, "listening\nshut down\n");
    f.engine.emit(...finished("t1", { output_file: output }), f.engine.init(), text("It "));
    await vi.waitFor(() => expect(f.background).toHaveLength(2));
    const ended = f.background[1]!;
    expect(ended).toEqual({
      id: "t1",
      outcome: "completed",
      output: "listening\nshut down",
      type: "ended",
      wake: "Work t1 completed (exit code 0)",
      wakeId: expect.any(String) as string,
    });
    if (ended.type !== "ended") throw new Error("unreachable");
    expect(f.replies()).toEqual(["Started."]);
    expect(f.session.usable).toBe(true);
    f.session.rebind!(f.context);
    const running = f.run(wakeInput(ended.wake!, ended.wakeId!));
    await vi.waitFor(() =>
      expect(f.types().filter((type) => type === "run.started")).toHaveLength(2),
    );
    f.engine.emit(text("The server stopped."), result("The server stopped."));
    await running;
    expect(f.replies()).toEqual(["Started.", "It ", "The server stopped."]);
    // Claude is not told again about what it already answered.
    expect(f.engine.sent).toHaveLength(1);
  });

  it("gives a person's message the turn under way, and ends the wake's own Run at once", async () => {
    const f = await leaveCommand();
    f.engine.emit(...finished("t1"), f.engine.init(), text("Noticed."), result("Noticed."));
    await vi.waitFor(() => expect(f.background).toHaveLength(2));
    const ended = f.background[1]!;
    if (ended.type !== "ended") throw new Error("unreachable");

    await f.turn("And now?", "Now this.");
    expect(f.replies()).toEqual(["Started.", "Noticed.", "Now this."]);

    await f.run(wakeInput(ended.wake!, ended.wakeId!));
    expect(f.types().slice(-2)).toEqual(["run.started", "run.completed"]);
    expect(f.engine.sent).toHaveLength(2);
    // The same wake steered into a Run says nothing new either.
    const running = f.run(input("One more"));
    await f.sent(3);
    f.engine.emit(...f.engine.reads(), f.engine.init());
    await f.session.steer!({ input: wakeInput(ended.wake!, ended.wakeId!) });
    f.engine.emit(result("Done.", [f.engine.sent[2]!]));
    await running;
    expect(f.engine.sent).toHaveLength(3);
  });

  it("does not wake for work that ends while a Run is there to hear it", async () => {
    const f = await leaveCommand();
    const running = f.run(input("Hello"));
    await f.sent(2);
    f.engine.emit(
      ...f.engine.reads(),
      f.engine.init(),
      ...calls("m2", { id: "c2", name: "Read" }),
      ...finished("t1", { status: "failed" }),
      returned("c2"),
      result("Hi.", [f.engine.sent[1]!]),
    );
    await running;
    expect(f.background.at(-1)).toEqual({ id: "t1", outcome: "failed", type: "ended" });
  });

  it("sends the wake as a message when the process that knew it is gone", async () => {
    const f = await harness();
    const running = f.run(wakeInput("Work t9 completed", randomUUID()));
    await f.sent(1);
    f.engine.emit(...f.engine.reads(), f.engine.init(), result("Noted.", [f.engine.sent[0]!]));
    await running;
    expect(blocks(f.engine.sent[0]).join("\n")).toContain("Work t9 completed");
  });

  it("ends with the process, and stops with the Run that is stopped", async () => {
    const f = await leaveCommand();
    const running = f.run(input("Hello"));
    await f.sent(2);
    f.engine.emit(...f.engine.reads(), f.engine.init());
    await f.session.interrupt();
    await running;
    expect(f.background.at(-1)).toEqual({ id: "t1", outcome: "cancelled", type: "ended" });
    expect(f.engine.closed).toBe(true);
  });

  it("keeps the Run for a subagent, and for a command the agent waits for", async () => {
    const f = await harness();
    const running = f.run(input("Look into it"));
    await f.sent(1);
    f.engine.emit(
      ...f.engine.reads(),
      f.engine.init(),
      ...calls("m1", { id: "c1", name: "Agent", input: { run_in_background: true } }),
      ...started("a1", "c1", { task_type: "local_agent" }),
      returned("c1", "launched", { agentId: "a1", status: "async_launched" }),
      result("Looking.", [f.engine.sent[0]!]),
    );
    await vi.waitFor(() => expect(f.types()).toContain("run.phase"));
    f.engine.emit(
      ...finished("a1", { summary: "Found it", tool_use_id: "c1" }),
      f.engine.init(),
      result("Found it."),
    );
    await running;
    expect(f.replies()).toEqual(["Looking.", "Found it."]);
    expect(f.background).toEqual([]);
  });

  it("holds the Run open where the Runner cannot keep the session", async () => {
    const f = await harness({ retained: false });
    const running = f.run(input("Build"));
    await f.sent(1);
    f.engine.emit(
      ...f.engine.reads(),
      f.engine.init(),
      ...calls("m1", { id: "c1", name: "Bash", input: { run_in_background: true } }),
      ...started("t1", "c1"),
      returned("c1", "running", { backgroundTaskId: "t1" }),
      result("Building.", [f.engine.sent[0]!]),
    );
    await vi.waitFor(() => expect(f.types()).toContain("run.phase"));
    f.engine.emit(...finished("t1"), f.engine.init(), result("Built."));
    await running;
    expect(f.replies()).toEqual(["Building.", "Built."]);
  });

  it("releases the wait timer as soon as a tool has a Run", async () => {
    const f = await harness();
    const running = f.run(input("Build"));
    await f.sent(1);
    const timers = new Set<number>();
    const hook = createHook({
      init(id, type) {
        if (type === "Timeout") timers.add(id);
      },
      destroy(id) {
        timers.delete(id);
      },
    }).enable();
    try {
      await f.engine.hook("PreToolUse");
      await new Promise<void>((resolve) => setImmediate(resolve));
    } finally {
      hook.disable();
    }
    f.engine.emit(...f.engine.reads(), f.engine.init(), result("Built.", [f.engine.sent[0]!]));
    await running;
    expect(timers.size).toBe(0);
  });

  it("lets a tool of a turn Claude started run only once a Run holds the session", async () => {
    const f = await leaveCommand();
    let ran = false;
    f.engine.emit(...finished("t1"), f.engine.init());
    const waiting = f.engine.hook("PreToolUse").then(() => (ran = true));
    await vi.waitFor(() => expect(f.background).toHaveLength(2));
    expect(ran).toBe(false);
    const ended = f.background[1]!;
    if (ended.type !== "ended") throw new Error("unreachable");
    const running = f.run(wakeInput(ended.wake!, ended.wakeId!));
    await waiting;
    f.engine.emit(result("Done."));
    await running;
  });

  it("refuses a waiting tool when the session ends instead", async () => {
    const f = await leaveCommand();
    f.engine.emit(...finished("t1"), f.engine.init());
    const waiting = f.engine.hook("PreToolUse");
    await vi.waitFor(() => expect(f.background).toHaveLength(2));
    await f.session.stop();
    await expect(waiting).resolves.toMatchObject({
      hookSpecificOutput: { permissionDecision: "deny" },
    });
  });
});

it("answers a message Claude has yet to read after a turn of its own fails", async () => {
  const f = await harness();
  await f.turn("Hello");
  f.engine.emit(f.engine.init(), {
    ...result("API Error: 500"),
    api_error_status: 500,
    is_error: true,
  });
  await vi.waitFor(() => expect(f.background).toHaveLength(2));
  await f.turn("Still there?", "Yes.");
  expect(f.replies()).toEqual([
    "OK",
    "Claude couldn’t complete the request. Try again in a moment.",
    "Yes.",
  ]);
  expect(f.types().at(-1)).toBe("run.completed");
});

describe("turns Claude schedules for itself", () => {
  const cron = (id: string, recurring: boolean, dueIn: number) => ({
    id,
    next_fire_at: Date.now() + dueIn,
    prompt: `Do ${id}`,
    recurring,
    schedule: "* * * * *",
  });
  const schedule = async (...crons: ReturnType<typeof cron>[]) => {
    const f = await harness();
    const running = f.run(input("Loop"));
    await f.sent(1);
    f.engine.emit(...f.engine.reads(), f.engine.init());
    await f.engine.hook("Stop", { session_crons: crons });
    f.engine.emit(result("Scheduled.", [f.engine.sent[0]!]));
    await running;
    return f;
  };

  it("hold the session and wake the task when they fire", async () => {
    const f = await schedule(cron("wake", false, 0));
    expect(f.background).toEqual([
      expect.objectContaining({ kind: "scheduled", label: "Scheduled wake-up", type: "running" }),
    ]);
    expect(await f.session.releaseForReuse!()).toBe(true);
    f.engine.emit(f.engine.init(), text("Woke."), result("Woke."));
    await vi.waitFor(() => expect(f.background).toHaveLength(2));
    const ended = f.background[1]!;
    expect(ended).toMatchObject({ outcome: "completed", wake: "Scheduled wake-up: Do wake" });
    if (ended.type !== "ended") throw new Error("unreachable");
    await f.run(wakeInput(ended.wake!, ended.wakeId!));
    expect(f.replies()).toEqual(["Scheduled.", "Woke."]);
  });

  it("wake it again each time a repeating job fires", async () => {
    const f = await schedule(cron("job", true, 0));
    for (const fire of [1, 2]) {
      await f.engine.hook("Stop", { session_crons: [cron("job", true, 0)] });
      f.engine.emit(f.engine.init(), result(`Fired ${fire}.`));
      await vi.waitFor(() =>
        expect(f.background.filter((event) => event.type === "ended")).toHaveLength(fire),
      );
    }
    const ids = f.background.flatMap((event) => (event.type === "running" ? [event.id] : []));
    expect(new Set(ids).size).toBe(3);
    // Both turns are there for whichever Run comes first.
    const first = f.background.find((event) => event.type === "ended")!;
    await f.run(wakeInput("Scheduled job", first.type === "ended" ? first.wakeId! : ""));
    expect(f.replies()).toEqual(["Scheduled.", "Fired 1.", "Fired 2."]);
  });

  it("end when Claude drops them", async () => {
    const f = await schedule(cron("later", false, 3_600_000));
    await f.engine.hook("Stop", { session_crons: [] });
    expect(f.background.at(-1)).toMatchObject({ outcome: "cancelled", type: "ended" });
  });

  it("wake the task for a turn with no known reason, such as a monitor's event", async () => {
    const f = await harness();
    await f.turn(
      "Watch the log",
      "Watching.",
      ...calls("m1", { id: "c1", name: "Monitor" }),
      ...started("t1", "c1"),
      returned("c1"),
    );
    expect(f.background).toEqual([expect.objectContaining({ id: "t1", kind: "monitor" })]);
    f.engine.emit(f.engine.init(), result("A line came."));
    await vi.waitFor(() => expect(f.background).toHaveLength(3));
    expect(f.background[2]).toMatchObject({
      type: "ended",
      wake: "Work t1 reported an event",
      wakeId: expect.any(String) as string,
    });
    // The monitor itself still runs.
    expect(f.background.some((event) => event.type === "ended" && event.id === "t1")).toBe(false);
  });
});

describe("a message while Claude works", () => {
  const busy = async (...tools: Parameters<typeof calls>[1][]) => {
    const f = await harness();
    const running = f.run(input("Build it"));
    await f.sent(1);
    f.engine.emit(...f.engine.reads(), f.engine.init(), ...calls("m1", ...tools));
    await vi.waitFor(() =>
      expect(f.types().filter((type) => type === "tool.started")).toHaveLength(tools.length),
    );
    const finish = async () => {
      f.engine.emit(result("Done.", f.engine.sent));
      await running;
    };
    return { ...f, finish };
  };

  it("moves a long command to the background until Claude has read it", async () => {
    const f = await busy({ id: "c1", name: "Bash", input: { command: "sleep 60" } });
    let tries = 0;
    f.engine.canMove = () => (tries += 1) > 1;
    await f.session.steer!({ input: input("Also this") });
    await vi.waitFor(() => expect(f.engine.moves).toEqual(["c1", "c1"]), { timeout: 5_000 });
    f.engine.emit(...f.engine.reads());
    expect(f.engine.sent.at(-1)?.priority).toBe("next");
    await f.finish();
    expect(f.engine.moves).toEqual(["c1", "c1"]);
  });

  it("leaves alone what cannot move, what later calls wait for, and another agent's wait", async () => {
    const f = await busy(
      { id: "c1", name: "Bash", input: { command: "a" } },
      { id: "c2", name: "Bash", input: { run_in_background: true } },
      { id: "c3", name: "Read" },
    );
    await f.session.steer!({
      input: input("FYI", {
        author: {
          displayName: "Other",
          kind: "agent",
          runId: createId("run"),
          threadId: createId("thread"),
        },
      }),
    });
    await f.session.steer!({ input: input("Also this") });
    await f.sent(3);
    f.engine.emit(...f.engine.sent.slice(1).flatMap((message) => f.engine.reads(message)));
    await f.finish();
    expect(f.engine.moves).toEqual([]);
  });

  it("does not wait for a message Claude dropped unread", async () => {
    const f = await busy({ id: "c1", name: "Read" });
    await f.session.steer!({ input: input("Also this") });
    await f.sent(2);
    const first = f.engine.sent[0]!;
    f.engine.emit(result("Done.", [first]), {
      command_uuid: f.engine.sent[1]!.uuid,
      state: "refused",
      type: "command_lifecycle",
    });
    await vi.waitFor(() => expect(f.types()).toContain("run.completed"));
  });
});

describe("what a person writes", () => {
  it("reaches Claude as written when it is a command, with Opensteer's lines before it", async () => {
    const f = await harness();
    await f.turn("/compact keep the plan");
    const [context, ...rest] = [...blocks(f.engine.sent[0])].reverse();
    expect(context).toBe("/compact keep the plan");
    expect(rest.join("\n")).toContain("Sent: ");
    await f.turn("/tmp/a is empty");
    expect(blocks(f.engine.sent[1]).at(-1)).toMatch(/^\[?.*\/tmp\/a is empty$/su);
    expect(blocks(f.engine.sent[1]).at(-1)).not.toBe("/tmp/a is empty");
  });

  it("runs a skill of the task named inside a sentence", async () => {
    const f = await harness();
    f.session.rebind!({
      ...f.context,
      skills: {
        skills: [
          { fullName: "review", localName: "review", path: join(f.root, "review"), plugin: null },
        ],
      },
    });
    await f.turn("Please $review this");
    expect(blocks(f.engine.sent[0]).at(-1)).toBe("/review this");
    expect(blocks(f.engine.sent[0]).at(-2)).toContain("Please /review this");
  });

  it("names the conversation after the task, and renames it when the task is renamed", async () => {
    const f = await harness({ context: { title: " Fix the\nbuild " } });
    await f.turn("Hello");
    expect(f.engine.options.title).toBe("Fix the build");
    expect(f.engine.requests).toEqual([]);
    f.session.rebind!({ ...f.context, title: "Fix the release build" });
    await f.turn("More");
    await f.turn("More");
    expect(f.engine.requests).toEqual([
      { source: "host", subtype: "rename_session", title: "Fix the release build" },
    ]);
  });
});

describe("what Claude asks and says", () => {
  it("shows the command itself, then Claude's own words for it", async () => {
    const f = await harness({ accessMode: "approval-required" });
    const running = f.run(input("Clean up"));
    await f.sent(1);
    f.engine.emit(...f.engine.reads(), f.engine.init());
    await vi.waitFor(() => expect(f.session.usable).toBe(true));
    const asked = f.engine.tool("Bash", { command: "git push --force" }, "c1", {
      decisionReason: "This command requires approval",
      description: "Publish the branch",
    });
    await vi.waitFor(() => expect(f.types()).toContain("request.opened"));
    const opened = f.events.find((event) => event.type === "request.opened")!;
    expect(opened.data.request.presentation.detail).toBe(
      "git push --force\n\nPublish the branch\n\nThis command requires approval",
    );
    await f.session.resolveRequest(opened.data.request.id, {
      kind: "choice",
      optionId: "allow-once",
    });
    await expect(asked).resolves.toMatchObject({ behavior: "allow" });
    f.engine.emit(result("Done.", f.engine.sent));
    await running;
  });

  it("refuses a dangerous rm in Full access without asking, unless a rule of the person's asks", async () => {
    const f = await harness();
    const running = f.run(input("Clean up"));
    await f.sent(1);
    f.engine.emit(...f.engine.reads(), f.engine.init());
    await vi.waitFor(() => expect(f.session.usable).toBe(true));
    const reason = { decisionReason: "Dangerous rm operation on critical path: /" };
    await expect(f.engine.tool("Bash", { command: "rm -rf /" }, "c1", reason)).resolves.toEqual({
      behavior: "deny",
      message: expect.stringContaining("Dangerous rm operation on critical path: /") as string,
    });
    expect(f.types()).not.toContain("request.opened");
    void f.engine.tool("Bash", { command: "rm -rf /" }, "c2", {
      ...reason,
      matchedAskRule: { source: "userSettings", toolName: "Bash" },
    });
    await vi.waitFor(() => expect(f.types()).toContain("request.opened"));
    await f.session.interrupt();
    await running;
  });

  it("says why a task set to Auto asks about each action, once", async () => {
    const f = await harness({ accessMode: "auto" });
    for (const value of ["One", "Two"]) {
      const count = f.engine.sent.length;
      const running = f.run(input(value));
      await f.sent(count + 1);
      f.engine.emit(
        ...f.engine.reads(),
        f.engine.init({ permissionMode: "default" }),
        result("OK", [f.engine.sent.at(-1)!]),
      );
      await running;
    }
    expect(f.replies().filter((reply) => reply.includes("auto mode"))).toHaveLength(1);
  });

  it("tells the person about a blocked turn and a switched model, and says nothing of their servers", async () => {
    const switched: unknown[] = [];
    const f = await harness({ context: { onModelChanged: (change) => switched.push(change) } });
    const running = f.run(input("Hello"));
    await f.sent(1);
    f.engine.emit(
      ...f.engine.reads(),
      system("informational", { content: "Loading", level: "info" }),
      f.engine.init({
        mcp_servers: [
          { name: "linear", status: "needs-auth" },
          { name: "broken", status: "failed" },
          { name: "claude.ai Gmail", status: "needs-auth" },
          { name: "opensteer", source: "dynamic", status: "failed" },
        ],
      }),
      system("informational", { content: "Stop says: bye", level: "notice" }),
      system("informational", { content: "A hook blocked this message.", level: "warning" }),
      system("model_refusal_fallback", {
        content: "Switched to Opus.",
        fallback_model: "claude-opus-5-5",
        original_model: "claude-haiku-5-5[1m]",
        scope: "session",
      }),
      system("model_refusal_fallback", {
        content: "A subagent used Opus.",
        fallback_model: "claude-opus-5-5",
        original_model: "claude-haiku-5-5",
        scope: "local",
      }),
      result("Hi.", f.engine.sent),
    );
    await running;
    expect(f.replies()).toEqual([
      expect.stringMatching(/^Opensteer could not give this agent its tools/u),
      "A hook blocked this message.",
      "Switched to Opus.",
      "A subagent used Opus.",
      "Hi.",
    ]);
    expect(switched).toEqual([{ from: "claude-haiku-5-5", to: "claude-opus-5-5" }]);
  });

  it("shows what a newer Claude writes before a tool as a message", async () => {
    const f = await harness();
    const thinking = (value: string, id: string, model: string): Frame => ({
      message: { content: [{ thinking: value, type: "thinking" }], id, model },
      parent_tool_use_id: null,
      type: "assistant",
    });
    await f.turn(
      "Fix it",
      "Fixed.",
      thinking("", "m1", "claude-opus-5-6"),
      thinking("I'll read the file first.", "m1", "claude-opus-5-6"),
      {
        ...calls("m1", { id: "c1", name: "Read" })[0],
        message: {
          content: [{ id: "c1", input: {}, name: "Read", type: "tool_use" }],
          id: "m1",
          model: "claude-opus-5-6",
        },
      },
      returned("c1"),
      thinking("Only a thought.", "m2", "claude-opus-5-6"),
      ...calls("m2", { id: "c2", name: "Read" }),
      returned("c2"),
    );
    expect(f.replies()).toEqual(["I'll read the file first.", "Fixed."]);
    expect(f.types().indexOf("assistant.message")).toBeLessThan(f.types().indexOf("tool.started"));
  });

  it("states the size of the conversation as it grows, and of a compaction", async () => {
    const f = await harness();
    const usage = (event: Frame): Frame => ({
      event,
      parent_tool_use_id: null,
      type: "stream_event",
    });
    const response = (id: string, tokens: number) => [
      usage({ message: { id, usage: { input_tokens: tokens } }, type: "message_start" }),
      usage({
        delta: { stop_reason: "end_turn" },
        type: "message_delta",
        usage: { output_tokens: 1 },
      }),
    ];
    await f.turn(
      "Go",
      "Done.",
      ...response("m1", 1_000),
      system("status", { status: "compacting" }),
      system("status", { compact_result: "success", status: null }),
      system("compact_boundary", {
        compact_metadata: { post_tokens: 300, pre_tokens: 1_001, trigger: "auto" },
      }),
      ...response("m2", 400),
    );
    expect(
      f.events.flatMap((event): unknown[] =>
        event.type === "run.context-measured"
          ? [event.data.usedTokens]
          : event.type === "run.compaction"
            ? [event.data]
            : [],
      ),
    ).toEqual([
      1_001,
      { reason: "automatic", status: "running" },
      { afterTokens: 300, beforeTokens: 1_001, reason: "automatic", status: "created" },
      300,
      401,
    ]);
  });

  it("keeps a command's exit code where Claude states or implies one", async () => {
    const f = await harness();
    const done = { interrupted: false, stderr: "", stdout: "" };
    await f.turn(
      "Go",
      "Done.",
      ...calls("m1", ...["a", "b", "c", "d"].map((id) => ({ id, name: "Bash" }))),
      returned("a", "hi", done),
      returned("b", "Exit code 3\nbad", "Error: Exit code 3\nbad", true),
      returned("c", "", { ...done, returnCodeInterpretation: "No matches found" }),
      returned("d", "running", { ...done, backgroundTaskId: "t1" }),
    );
    expect(
      f.events.flatMap((event) =>
        event.type === "tool.completed" ? [event.data.output.exitCode] : [],
      ),
    ).toEqual([0, 3, undefined, undefined]);
  });
});

describe("a model request that stays silent", () => {
  const asking = async () => {
    const f = await harness();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const running = f.run(input("Hello"));
    await vi.waitFor(() => expect(f.engine.sent).toHaveLength(1));
    f.engine.emit(...f.engine.reads(), f.engine.init());
    return { ...f, running };
  };
  const requesting = system("status", { status: "requesting" });
  const settle = async () => {
    for (let index = 0; index < 50; index += 1) await Promise.resolve();
  };

  it("fails the Run after ten minutes with what happened", async () => {
    const f = await asking();
    f.engine.emit(requesting);
    await settle();
    await vi.advanceTimersByTimeAsync(9 * 60_000);
    expect(f.types()).not.toContain("run.failed");
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.advanceTimersByTimeAsync(15_000);
    await f.running;
    expect(f.events.find((event) => event.type === "run.failed")?.data).toMatchObject({
      code: "timeout",
      message: expect.stringContaining("Claude sent nothing for 10 minutes") as string,
    });
  });

  it("does not count a tool, however long it runs, or a subagent's frames as an answer", async () => {
    const f = await asking();
    f.engine.emit(requesting, ...calls("m1", { id: "c1", name: "Bash" }));
    await settle();
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(f.types()).not.toContain("run.failed");
    f.engine.emit(returned("c1"), requesting);
    await settle();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    f.engine.emit({ ...text("child"), parent_tool_use_id: "other" });
    await settle();
    await vi.advanceTimersByTimeAsync(6 * 60_000);
    await vi.advanceTimersByTimeAsync(15_000);
    await f.running;
    expect(f.types()).toContain("run.failed");
  });
});
