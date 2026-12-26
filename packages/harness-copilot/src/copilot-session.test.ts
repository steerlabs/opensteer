import {
  harnessUsageLimitFailureCode,
  ModelSelectionSchema,
  type ThreadAccessMode,
} from "@opensteer/core";
import {
  HarnessSteerDeliveryUnknownError,
  type HarnessBackgroundEvent,
  type HarnessSessionContext,
} from "@opensteer/harness";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CopilotHarnessDriver } from "./copilot-driver.js";
import { ambient, FakeCopilot } from "./copilot-fake.test-support.js";
import { humanInput, record, runInput, wakeInput } from "./copilot-live.test-support.js";

afterEach(() => vi.useRealTimers());

async function start(
  copilot: FakeCopilot,
  {
    accessMode = "approval-required",
    resume,
    ...overrides
  }: Partial<HarnessSessionContext> & { accessMode?: ThreadAccessMode; resume?: string } = {},
) {
  const background: HarnessBackgroundEvent[] = [];
  const adapter = await new CopilotHarnessDriver({
    executable: "copilot",
    open: copilot.open,
  }).create({ config: {}, instanceId: "hin_fake" as never, sourceId: "github-copilot" });
  const context = {
    accessMode,
    agentTools: { token: "run-token", tools: ["echo"], url: "http://127.0.0.1/mcp" },
    attachmentDirectory: "/attachments",
    environment: { GITHUB_TOKEN: "ghp_x", PATH: "/bin" },
    history: [],
    historyWindow: { hasEarlier: false },
    instructions: "Instructions",
    machineAccessNotice: "",
    modelSelection: ModelSelectionSchema.parse({
      modelId: "gpt-6",
      options: { effort: "high" },
      providerId: "github-copilot",
    }),
    onBackgroundWork: (event: HarnessBackgroundEvent) => background.push(event),
    platformGuide: "Guide",
    providerState: ambient,
    signal: new AbortController().signal,
    skills: undefined,
    threadId: "thr_fake",
    workspacePath: "/repo/app",
    wrapProcessLaunch: (launch: unknown) => launch,
    writableRoots: ["/repo/app"],
    ...overrides,
  } as unknown as HarnessSessionContext;
  const session = await (resume
    ? adapter.resumeSession(resume, context)
    : adapter.startSession(context));
  return { background, context, seen: record(session), session };
}
const settle = () => new Promise((resolve) => setImmediate(resolve));

describe("a GitHub Copilot turn", () => {
  it("counts an idle only once Copilot has read the prompt", async () => {
    const copilot = new FakeCopilot();
    copilot.onSend = ({ clientTurnId }) => {
      copilot.emit("assistant.idle", {});
      copilot.read(clientTurnId);
      copilot.emit("assistant.message", { content: "Answer", messageId: "m" });
      copilot.emit("assistant.idle", {});
    };
    const { seen, session } = await start(copilot);
    await session.execute(runInput([humanInput("hi")]));
    await settle();
    expect(seen.said()).toEqual(["Answer"]);
    expect(seen.events.map(({ type }) => type)).toEqual([
      "run.started",
      "assistant.message",
      "run.completed",
    ]);
  });

  it("waits for a message that came too late, and refuses one never read", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const copilot = new FakeCopilot();
    const ids: string[] = [];
    copilot.onSend = ({ clientTurnId }) => {
      ids.push(clientTurnId);
      if (ids.length === 1) copilot.read(clientTurnId);
    };
    const { seen, session } = await start(copilot);
    const running = session.execute(runInput([humanInput("hi")]));
    await vi.waitFor(() => expect(ids).toHaveLength(1));
    const late = session.steer!({ input: humanInput("one more thing") });
    await vi.waitFor(() => expect(ids).toHaveLength(2));
    copilot.emit("assistant.idle", {});
    await vi.advanceTimersByTimeAsync(3_000);
    expect(seen.all("run.completed")).toEqual([]);
    copilot.read(ids[1]!);
    copilot.emit("assistant.message", { content: "Both done", messageId: "m" });
    await late;

    const lost = session.steer!({ input: humanInput("and this") }).catch((error) => error);
    await vi.waitFor(() => expect(ids).toHaveLength(3));
    copilot.emit("assistant.idle", {});
    await vi.advanceTimersByTimeAsync(10_000);
    await running;
    expect(await lost).toMatchObject({ code: "conflict" });
    expect(seen.said()).toEqual(["Both done"]);
    // Copilot may still answer that message, which must not reach the next Run.
    expect(await session.releaseForReuse!()).toBe(false);
  });

  it("still ends when a message sent as it was ending is refused", async () => {
    const copilot = new FakeCopilot();
    const listing = Promise.withResolvers<void>();
    copilot.listing = listing.promise;
    const { seen, session } = await start(copilot);
    const running = session.execute(runInput([humanInput("hi")]));
    await vi.waitFor(() => expect(copilot.called("tasks")).toHaveLength(1));
    copilot.refuse = (call) =>
      call === "send" ? Object.assign(new Error("Too large"), { code: -32_603 }) : undefined;
    await expect(session.steer!({ input: humanInput("more") })).rejects.toMatchObject({
      code: "harness_error",
      message: expect.stringContaining("Too large"),
    });
    listing.resolve();
    await running;
    await settle();
    expect(seen.all("run.completed")).toHaveLength(1);
    expect(await session.releaseForReuse!()).toBe(true);
  });

  it("answers a message sent as it was ending in the same Run", async () => {
    const copilot = new FakeCopilot();
    const listing = Promise.withResolvers<void>();
    copilot.listing = listing.promise;
    const { seen, session } = await start(copilot);
    const running = session.execute(runInput([humanInput("hi")]));
    await vi.waitFor(() => expect(copilot.called("tasks")).toHaveLength(1));
    copilot.onSend = ({ clientTurnId }) => {
      copilot.read(clientTurnId);
      copilot.emit("assistant.message", { content: "And more.", messageId: "m2" });
      copilot.emit("assistant.idle", {});
    };
    await session.steer!({ input: humanInput("more") });
    listing.resolve();
    await running;
    await settle();
    expect(seen.said()).toEqual(["Hello.", "And more."]);
    expect(seen.all("run.completed")).toHaveLength(1);
  });

  it("never sends a message ahead of the prompt it follows", async () => {
    const copilot = new FakeCopilot();
    const { session } = await start(copilot);
    copilot.onSend = () => undefined;
    const running = session.execute(runInput([humanInput("hi")]));
    await expect(session.steer!({ input: humanInput("more") })).rejects.toMatchObject({
      code: "conflict",
    });
    await vi.waitFor(() => expect(copilot.called("send")).toHaveLength(1));
    await session.stop();
    await running;
  });

  it("does not call a message undelivered when the process ends under it", async () => {
    const copilot = new FakeCopilot();
    copilot.onSend = ({ clientTurnId }) => {
      if (copilot.called("send").length === 1) copilot.read(clientTurnId);
    };
    const { seen, session } = await start(copilot);
    const running = session.execute(runInput([humanInput("hi")]));
    await seen.until("run.started");
    const steering = session.steer!({ input: humanInput("more") }).catch((error) => error);
    await vi.waitFor(() => expect(copilot.called("send")).toHaveLength(2));
    copilot.exit.resolve({ code: 1, signal: null });
    await running;
    expect(await steering).toBeInstanceOf(HarnessSteerDeliveryUnknownError);
  });

  it("goes on after an error Copilot recovers from, and fails on one it does not", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const copilot = new FakeCopilot();
    copilot.onSend = ({ clientTurnId }) => {
      copilot.read(clientTurnId);
      copilot.emit("assistant.turn_retry", { reason: "rate_limit" });
      copilot.emit("session.error", { errorType: "query", message: "Blip" });
      copilot.emit("assistant.message", { content: "Recovered", messageId: "m" });
      copilot.emit("assistant.idle", {});
    };
    const { seen, session } = await start(copilot);
    await session.execute(runInput([humanInput("hi")]));
    expect(seen.said()).toEqual(["Recovered"]);
    expect(seen.all("run.retry").map(({ data }) => data.status)).toEqual(["retrying", "recovered"]);

    copilot.onSend = ({ clientTurnId }) => {
      copilot.read(clientTurnId);
      copilot.emit("session.error", {
        errorCode: "user_premium_quota",
        errorType: "rate_limit",
        message: "Out of premium requests",
        retryAfterSeconds: 60,
      });
    };
    const failing = session.execute(runInput([humanInput("again")]));
    await vi.advanceTimersByTimeAsync(5_000);
    await failing;
    await settle();
    expect(seen.events.at(-1)).toMatchObject({
      data: { code: harnessUsageLimitFailureCode, message: "Out of premium requests" },
      type: "run.failed",
    });
  });

  it.each([
    ["without naming it", {}],
    ["before the send has named it", { originatingMessageId: "sent-1" }],
  ])("fails a prompt that policy blocked %s", async (_, named) => {
    const copilot = new FakeCopilot();
    copilot.onSend = () =>
      copilot.emit("session.warning", {
        message: "Blocked",
        warningType: "policy_blocked",
        ...named,
      });
    const { seen, session } = await start(copilot);
    await session.execute(runInput([humanInput("hi")]));
    await settle();
    expect(seen.events.at(-1)).toMatchObject({
      data: { code: "forbidden", message: "Blocked" },
      type: "run.failed",
    });
  });

  it("fails a prompt that never reaches the model", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const copilot = new FakeCopilot();
    copilot.onSend = () =>
      copilot.emit("session.error", { errorType: "query", message: "No such model" });
    const { seen, session } = await start(copilot);
    const running = session.execute(runInput([humanInput("hi")]));
    await vi.waitFor(() => expect(copilot.called("send")).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(5_000);
    await running;
    await settle();
    expect(seen.events.at(-1)).toMatchObject({
      data: { message: "No such model" },
      type: "run.failed",
    });
    // What such a Run leaves behind is unknown.
    expect(await session.releaseForReuse!()).toBe(false);
  });

  it("calls a turn that Copilot itself abandoned interrupted", async () => {
    const copilot = new FakeCopilot();
    copilot.onSend = ({ clientTurnId }) => {
      copilot.read(clientTurnId);
      copilot.emit("assistant.idle", { aborted: true });
    };
    const { seen, session } = await start(copilot);
    await session.execute(runInput([humanInput("hi")]));
    await settle();
    expect(seen.events.at(-1)?.type).toBe("run.interrupted");
  });

  it("ends with the process, whatever it still owed", async () => {
    for (const text of ["hi", "/compact"]) {
      const copilot = new FakeCopilot();
      copilot.owes = text === "hi" ? "send" : "compact";
      const { background, seen, session } = await start(copilot);
      const running = session.execute(runInput([humanInput(text)]));
      await vi.waitFor(() => expect(copilot.called(copilot.owes!)).toHaveLength(1));
      copilot.exit.resolve({ code: 1, signal: null });
      await running;
      copilot.emit("assistant.turn_start", {});
      await settle();
      expect(seen.events.at(-1)?.type).toBe("run.failed");
      expect(background).toEqual([]);
    }
  });

  it("does not start what was stopped while it got ready", async () => {
    const copilot = new FakeCopilot();
    const { context, seen, session } = await start(copilot);
    await session.execute(runInput([humanInput("hi")]));
    for (const text of ["again", "/compact"]) {
      session.rebind!({
        ...context,
        modelSelection: { ...context.modelSelection, options: { effort: text } },
      });
      const stop = new AbortController();
      const running = session.execute(runInput([humanInput(text)], { signal: stop.signal }));
      stop.abort();
      await running;
    }
    await settle();
    expect(copilot.called("send")).toHaveLength(1);
    expect(copilot.called("compact")).toEqual([]);
    expect(seen.all("run.interrupted")).toHaveLength(2);
  });

  it("fails when Copilot goes idle for want of room", async () => {
    const copilot = new FakeCopilot();
    copilot.onSend = ({ clientTurnId }) => {
      copilot.read(clientTurnId);
      copilot.emit("session.warning", {
        message: "Too many tools",
        warningType: "compaction_static_context_blocked",
      });
      copilot.emit("assistant.idle", {});
    };
    const { seen, session } = await start(copilot);
    await session.execute(runInput([humanInput("hi")]));
    await settle();
    expect(seen.events.at(-1)).toMatchObject({
      data: { message: "Too many tools" },
      type: "run.failed",
    });
  });

  it("delivers a stop that came before Copilot read the prompt", async () => {
    const copilot = new FakeCopilot();
    let prompt = "";
    copilot.onSend = ({ clientTurnId }) => void (prompt = clientTurnId);
    const { seen, session } = await start(copilot);
    const running = session.execute(runInput([humanInput("hi")]));
    await vi.waitFor(() => expect(prompt).not.toBe(""));
    const stopping = session.interrupt();
    expect(copilot.called("abort")).toHaveLength(0);
    copilot.read(prompt);
    await Promise.all([stopping, running]);
    expect(copilot.called("abort")).toHaveLength(1);
    await settle();
    expect(seen.events.at(-1)?.type).toBe("run.interrupted");
  });

  it("replaces a process that will not stop", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const copilot = new FakeCopilot();
    copilot.onSend = () => undefined;
    const { seen, session } = await start(copilot);
    const running = session.execute(runInput([humanInput("hi")]));
    await vi.waitFor(() => expect(copilot.called("send")).toHaveLength(1));
    const stopping = session.interrupt();
    await vi.advanceTimersByTimeAsync(10_000);
    await Promise.all([stopping, running]);
    expect(copilot.called("close")).toHaveLength(1);
    expect(session.usable).toBe(false);
    expect(seen.all("run.interrupted")).toHaveLength(1);
  });

  it("writes out Copilot's own commands and leaves other text alone", async () => {
    const copilot = new FakeCopilot();
    const { session } = await start(copilot);
    await session.execute(runInput([humanInput("/review the parser")]));
    await session.execute(runInput([humanInput("/theme dark")]));
    expect(copilot.called("commands.invoke")).toEqual([{ input: "the parser", name: "review" }]);
    const [review, theme] = copilot.called("send") as { prompt: string }[];
    expect(review).toMatchObject({
      displayPrompt: "/review the parser",
      prompt: expect.stringContaining("EXPANDED review the parser"),
    });
    expect(theme!.prompt).toContain("/theme dark");
  });

  it("follows Copilot to the model it moved to, and back when asked", async () => {
    const copilot = new FakeCopilot();
    const onModelChanged = vi.fn();
    const { context, session } = await start(copilot, { onModelChanged });
    copilot.onSend = ({ clientTurnId }) => {
      copilot.read(clientTurnId);
      copilot.emit("session.model_change", { cause: "rate_limit_auto_switch", newModel: "auto" });
      copilot.emit("assistant.idle", {});
    };
    await session.execute(runInput([humanInput("hi")]));
    expect(onModelChanged).toHaveBeenCalledWith({ from: "gpt-6", to: "auto" });
    expect(copilot.called("switch")).toEqual([]);
    session.rebind!({
      ...context,
      modelSelection: { ...context.modelSelection, options: {} },
    });
    await session.execute(runInput([humanInput("again")]));
    expect(copilot.called("switch")).toEqual([
      {
        compactionDecision: "compact",
        contextTier: "default",
        modelId: "gpt-6",
        reasoningEffort: null,
      },
    ]);
  });
});

describe("work Copilot leaves running", () => {
  const shell = { command: "npm run dev", description: "dev", id: "0", type: "shell" as const };
  async function leaveRunning() {
    const copilot = new FakeCopilot();
    copilot.onSend = async ({ clientTurnId }) => {
      copilot.read(clientTurnId);
      copilot.emit("tool.execution_start", { arguments: {}, toolCallId: "c", toolName: "bash" });
      copilot.tasks = [{ ...shell, status: "running" }];
      // Copilot lists the command before the call that started it returns.
      copilot.emit("session.background_tasks_changed", {});
      await settle();
      copilot.emit("tool.execution_complete", {
        result: { content: "started", structuredContent: { shellId: "0" } },
        success: true,
        toolCallId: "c",
      });
      copilot.emit("assistant.idle", {});
    };
    const started = await start(copilot, { accessMode: "full-access" });
    await started.session.execute(runInput([humanInput("run it")]));
    expect(started.background).toEqual([
      { callId: "c", id: "0", kind: "command", label: "dev", type: "running" },
    ]);
    return { copilot, ...started };
  }

  it.each([
    ["the changed list", ["changed", "finished"]],
    ["the command's own end", ["finished", "changed"]],
  ])("wakes the task on the command that ended when %s comes first", async (_, order) => {
    const { background, copilot, seen, session } = await leaveRunning();
    copilot.emit("tool.shell_output", { text: "done\n", toolCallId: "c" });
    copilot.tasks = [{ ...shell, status: "completed" }];
    for (const notice of order) {
      if (notice === "changed") copilot.emit("session.background_tasks_changed", {});
      else
        copilot.emit("system.notification", {
          content: "",
          kind: { exitCode: 0, shellId: "0", type: "shell_completed" },
        });
      await settle();
    }
    copilot.emit("assistant.turn_start", {});
    copilot.emit("assistant.message", { content: "It is done.", messageId: "m2" });
    copilot.emit("assistant.idle", {});
    const ended = background.at(-1)!;
    expect(ended).toMatchObject({
      id: "0",
      outcome: "completed",
      output: "done\n",
      type: "ended",
      wake: "dev finished",
    });
    const wakeId = ended.type === "ended" ? ended.wakeId! : "";
    await session.execute(runInput([wakeInput(wakeId)]));
    await settle();
    expect(seen.said()).toEqual(["It is done."]);
    expect(copilot.called("send")).toHaveLength(1);
    // The same news again finds nothing left to show.
    await session.execute(runInput([wakeInput(wakeId)]));
    expect(copilot.called("send")).toHaveLength(1);
  });

  it("reports a command although its list changed again as the Run ended", async () => {
    const copilot = new FakeCopilot();
    copilot.tasks = [{ ...shell, status: "running" }];
    copilot.onSend = ({ clientTurnId }) => {
      copilot.read(clientTurnId);
      copilot.emit("assistant.idle", {});
      copilot.emit("session.background_tasks_changed", {});
    };
    const { background, session } = await start(copilot);
    await session.execute(runInput([humanInput("run it")]));
    expect(background).toMatchObject([{ id: "0", type: "running" }]);
  });

  it("shows Copilot's own turn first when the person writes before it is taken", async () => {
    const { copilot, seen, session } = await leaveRunning();
    copilot.tasks = [];
    copilot.emit("assistant.turn_start", {});
    copilot.emit("assistant.message", { content: "By the way.", messageId: "m2" });
    copilot.emit("assistant.idle", {});
    copilot.onSend = ({ clientTurnId }) => {
      copilot.read(clientTurnId);
      copilot.emit("assistant.message", { content: "Your answer.", messageId: "m3" });
      copilot.emit("assistant.idle", {});
    };
    await session.execute(runInput([humanInput("question")]));
    await settle();
    expect(seen.said()).toEqual(["By the way.", "Your answer."]);
    expect(seen.all("run.completed")).toHaveLength(2);
  });

  it("keeps the order of a turn that goes on while its Run gets ready", async () => {
    const { background, context, copilot, seen, session } = await leaveRunning();
    copilot.tasks = [];
    copilot.emit("assistant.turn_start", {});
    copilot.emit("assistant.message", { content: "First.", messageId: "m2" });
    const wake = background.at(-1)!;
    session.rebind!({ ...context, modelSelection: { ...context.modelSelection, options: {} } });
    const running = session.execute(
      runInput([wakeInput(wake.type === "ended" ? wake.wakeId! : "")]),
    );
    copilot.emit("assistant.message", { content: "Second.", messageId: "m3" });
    copilot.emit("assistant.idle", {});
    await running;
    await settle();
    expect(seen.said()).toEqual(["First.", "Second."]);
  });

  it("keeps a command's output and end out of the next Run", async () => {
    const { background, copilot, seen, session } = await leaveRunning();
    copilot.onSend = ({ clientTurnId }) => {
      copilot.read(clientTurnId);
      copilot.emit("tool.shell_output", { text: "boom\n", toolCallId: "c" });
      copilot.tasks = [];
      copilot.emit("system.notification", {
        content: "",
        kind: { exitCode: 1, shellId: "0", type: "shell_completed" },
      });
      copilot.emit("assistant.message", { content: "It broke.", messageId: "m2" });
      copilot.emit("assistant.idle", {});
    };
    await session.execute(runInput([humanInput("how is it going?")]));
    await settle();
    expect(seen.all("tool.delta")).toEqual([]);
    expect(background.at(-1)).toEqual({
      id: "0",
      outcome: "failed",
      output: "boom\n",
      type: "ended",
    });
    expect(seen.said()).toEqual(["It broke."]);
  });

  it("does not hang a wake on a command that was cancelled", async () => {
    const { background, copilot } = await leaveRunning();
    copilot.tasks = [{ ...shell, status: "cancelled" }];
    copilot.emit("session.background_tasks_changed", {});
    await settle();
    copilot.emit("assistant.turn_start", {});
    // The Home starts no Run for cancelled work, so the turn is an item of its own.
    expect(background.at(-1)).toMatchObject({
      id: expect.stringMatching(/^turn:/u),
      outcome: "completed",
      wakeId: expect.any(String),
    });
  });

  it("follows a subagent that is given more work, in this Run and a later one", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const copilot = new FakeCopilot();
    const child = (type: string, data = {}) => copilot.emit(type, data, { agentId: "a1" });
    copilot.onSend = ({ clientTurnId }) => {
      copilot.read(clientTurnId);
      child("subagent.started", { agentDescription: "d", agentName: "Scout", toolCallId: "t" });
      copilot.emit("assistant.idle", {});
      child("subagent.completed", { agentName: "Scout", toolCallId: "t" });
      // Before its answer is due, it gets another question.
      child("user.message", { content: "And the attic?" });
    };
    const { seen, session } = await start(copilot);
    const running = session.execute(runInput([humanInput("look")]));
    await vi.waitFor(() => expect(seen.all("node.started")).toHaveLength(2));
    copilot.tasks = [{ id: "a1", status: "running", type: "agent" }];
    await vi.advanceTimersByTimeAsync(20_000);
    expect(seen.all("run.completed")).toEqual([]);
    child("assistant.message", { content: "Empty.", messageId: "m" });
    copilot.tasks = [{ id: "a1", status: "idle", type: "agent" }];
    copilot.emit("session.background_tasks_changed", {});
    await vi.waitFor(() => expect(seen.all("node.completed")).toHaveLength(2));
    copilot.emit("assistant.turn_start", {});
    copilot.emit("assistant.idle", {});
    await running;

    copilot.onSend = ({ clientTurnId }) => {
      copilot.read(clientTurnId);
      child("user.message", { content: "Once more" });
      child("assistant.message", { content: "Still empty.", messageId: "m2" });
      copilot.emit("session.background_tasks_changed", {});
      copilot.emit("assistant.idle", {});
    };
    const again = session.execute(runInput([humanInput("again")]));
    await vi.waitFor(() => expect(seen.all("node.completed")).toHaveLength(3));
    copilot.emit("assistant.turn_start", {});
    copilot.emit("assistant.idle", {});
    await again;
    expect(seen.all("node.message").map(({ data }) => data.text)).toEqual([
      "Empty.",
      "Still empty.",
    ]);
  });

  it("reports an end that Copilot says nothing about", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { background, copilot } = await leaveRunning();
    copilot.tasks = [{ ...shell, status: "cancelled" }];
    copilot.emit("session.background_tasks_changed", {});
    await vi.advanceTimersByTimeAsync(5_000);
    expect(background.at(-1)).toEqual({ id: "0", outcome: "cancelled", type: "ended" });
  });

  it("keeps a question asked between Runs for the Run that shows it", async () => {
    const { background, copilot, seen, session } = await leaveRunning();
    copilot.emit("assistant.turn_start", {});
    const answer = copilot.ask(
      {
        canOfferSessionApproval: false,
        commandIdentifiers: [],
        fullCommandText: "ls",
        kind: "commands",
        toolCallId: "d",
      },
      { requiresHumanApproval: true },
    );
    const wake = background.at(-1)!;
    const running = session.execute(
      runInput([wakeInput(wake.type === "ended" ? wake.wakeId! : "")]),
    );
    const { data } = await seen.until("request.opened");
    await session.resolveRequest(data.request.id, { kind: "choice", optionId: "allow-once" });
    expect(await answer).toMatchObject({ result: { kind: "approve-once" } });
    copilot.emit("assistant.idle", {});
    await running;
  });
});

it("never opens a question that Copilot settled between Runs", async () => {
  const copilot = new FakeCopilot();
  const { seen, session } = await start(copilot);
  copilot.emit("assistant.turn_start", {});
  const answer = copilot.ask({ fullCommandText: "ls", kind: "commands", commandIdentifiers: [] });
  copilot.emit("permission.completed", { requestId: "permission-1" });
  expect(await answer).toEqual({ kind: "user-not-available" });
  await session.execute(runInput([humanInput("hi")]));
  await settle();
  expect(seen.all("request.opened")).toEqual([]);
});

describe("what Copilot may do", () => {
  const command = {
    canOfferSessionApproval: true,
    commandIdentifiers: ["npm"],
    fullCommandText: "npm test",
    intention: "Run tests",
    kind: "commands",
    toolCallId: "c",
  };
  async function asking(accessMode: ThreadAccessMode = "approval-required") {
    const copilot = new FakeCopilot();
    copilot.onSend = ({ clientTurnId }) => copilot.read(clientTurnId);
    const started = await start(copilot, { accessMode });
    const running = started.session.execute(runInput([humanInput("hi")]));
    await started.seen.until("run.started");
    const end = async () => {
      copilot.emit("assistant.idle", {});
      await running;
    };
    return { copilot, end, ...started };
  }

  it("lets Opensteer's tools and attached files through, and asks about the rest", async () => {
    const { copilot, end, seen } = await asking();
    const once = { kind: "approve-once" };
    expect(await copilot.ask({ kind: "mcp", serverName: "opensteer", toolName: "echo" })).toEqual(
      once,
    );
    expect(await copilot.ask({ kind: "read", path: "/attachments/a.png" })).toEqual(once);
    expect(seen.all("request.opened")).toEqual([]);
    void copilot.ask({ kind: "read", path: "/attachments/../etc/passwd" });
    void copilot.ask({ kind: "mcp", serverName: "other", toolName: "echo" });
    // Company policy can require a person even for these.
    void copilot.ask(
      { kind: "mcp", serverName: "opensteer", toolName: "echo" },
      { requiresHumanApproval: true },
    );
    await settle();
    expect(seen.all("request.opened")).toHaveLength(3);
    await end();
  });

  it.each([
    [
      "command",
      command,
      { approval: { commandIdentifiers: ["npm"], kind: "commands" }, kind: "approve-for-session" },
    ],
    [
      "folder",
      { accessKind: "read", kind: "path", paths: ["/data/a"], readOnlyDirectories: ["/data"] },
      { directories: ["/data"], kind: "approve-read-only-for-session" },
    ],
  ])("remembers an approval of a %s for this Run only", async (_, prompt, result) => {
    const { copilot, end, seen, session } = await asking();
    const answer = copilot.ask(prompt);
    const { data } = await seen.until("request.opened");
    await session.resolveRequest(data.request.id, {
      kind: "choice",
      optionId: "allow-for-session",
    });
    expect(await answer).toMatchObject({
      decisionContext: { source: "human_response" },
      kind: "attributed",
      result,
    });
    await end();
    expect(await session.releaseForReuse!()).toBe(false);
  });

  it("never offers to remember what a company wants asked every time", async () => {
    const { copilot, end, seen } = await asking();
    void copilot.ask(command, { requiresHumanApproval: true });
    const { data } = await seen.until("request.opened");
    const { presentation } = data.request;
    expect(presentation.kind === "choice" && presentation.options.map(({ id }) => id)).toEqual([
      "allow-once",
      "decline",
    ]);
    await end();
  });

  it("takes Copilot's own review under Auto", async () => {
    const { copilot, end, seen } = await asking("auto");
    expect(copilot.called("mode")).toEqual([{ mode: "assisted" }]);
    expect(await copilot.ask(command, { canAcceptAssistedApproval: true })).toMatchObject({
      kind: "attributed",
    });
    expect(seen.all("request.opened")).toEqual([]);
    await end();
  });

  it("closes a question Copilot settled by itself", async () => {
    const { copilot, end, seen } = await asking();
    const answer = copilot.ask(command);
    const { data } = await seen.until("request.opened");
    copilot.emit("permission.completed", { requestId: "permission-1" });
    expect(await answer).toEqual({ kind: "user-not-available" });
    await settle();
    expect(seen.all("request.cancelled")).toEqual([
      { data: { reason: "source-closed", requestId: data.request.id }, type: "request.cancelled" },
    ]);
    await end();
  });

  it("answers an open question when the person stops the Run", async () => {
    const { copilot, seen, session } = await asking();
    const answer = copilot.ask(command);
    await seen.until("request.opened");
    await session.interrupt();
    expect(await answer).toEqual({ kind: "user-not-available" });
  });

  it("asks before each action where a company forbids Full access", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const copilot = new FakeCopilot();
    copilot.managedMode = "manual";
    const starting = start(copilot, { accessMode: "full-access" });
    await vi.waitFor(() => expect(copilot.called("mode")).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(3_000);
    const { session } = await starting;
    expect(session.usable).toBe(true);
    // The rules of a restricted mode apply, not those of the one that was refused.
    expect(copilot.called("configure")).toMatchObject([
      { approveReadOnlyShellPermissionRequests: true, paths: { unrestricted: false } },
    ]);
  });

  it("opens edits, and never the attachments, when edits are accepted", async () => {
    const copilot = new FakeCopilot();
    await start(copilot, { accessMode: "auto-accept-edits" });
    expect(copilot.called("configure")).toMatchObject([
      {
        paths: { additionalDirectories: ["/repo/app"], includeTempDirectory: false },
        rules: { approved: [{ argument: null, kind: "write" }] },
      },
    ]);
  });
});

describe("opening a conversation", () => {
  const projectAgent = { mcpServers: { "repo-server": {} }, source: "project" };

  it("keeps a repository's own servers off until the person trusted it", async () => {
    const untrusted = new FakeCopilot();
    untrusted.agents = [projectAgent, { mcpServers: { mine: {} }, source: "user" }];
    await start(untrusted);
    expect(untrusted.options).toMatchObject({
      hooks: { enableRepositoryHooks: false },
      mcp: { disabledServers: ["repo-server"] },
      tools: { excludedTools: ["lsp"] },
    });
    expect(untrusted.called("mcp.disable")).toEqual([{ serverName: "repo-server" }]);

    const trusted = new FakeCopilot();
    trusted.agents = [projectAgent];
    trusted.trusted = true;
    await start(trusted);
    expect(trusted.called("trust")).toEqual([{ path: "/repo" }]);
    expect(trusted.called("mcp.enable")).toEqual([{ serverName: "repo-server" }]);
    expect(trusted.called("options")).toMatchObject([{ hooks: { enableRepositoryHooks: true } }]);

    const full = new FakeCopilot();
    full.agents = [projectAgent];
    await start(full, { accessMode: "full-access" });
    expect(full.options).toMatchObject({
      hooks: { enableRepositoryHooks: true },
      mcp: { disabledServers: [] },
    });
  });

  it("starts with the person's settings and none of the environment's GitHub tokens", async () => {
    const copilot = new FakeCopilot();
    copilot.settings = {
      deniedUrls: { value: ["evil.example"] },
      disabledSkills: { value: ["noisy"] },
      includeCoAuthoredBy: { value: false },
      sandbox: { default: { network: true }, value: { enabled: true } },
    };
    await start(copilot);
    expect(copilot.opened[0]!.environment).toEqual({ PATH: "/bin" });
    expect(copilot.options).toMatchObject({
      git: { coauthorEnabled: false },
      github: { fetchManagedSettings: true },
      inference: { contextTier: "default", reasoningEffort: "high" },
      mcp: { servers: { opensteer: { headers: { Authorization: "Bearer run-token" } } } },
      model: "gpt-6",
      permissions: { sandbox: { enabled: true, network: true } },
      skills: { disabledSkills: ["noisy"] },
      systemMessage: { content: "Guide\n\nInstructions", mode: "append" },
    });
    // An older CLI refuses a session that names a setting it does not have.
    expect(copilot.options!.tools).not.toHaveProperty("programmaticToolCalling");
    expect(copilot.called("configure")).toMatchObject([
      { rules: { denied: [{ argument: "evil.example", kind: "url" }] } },
    ]);
  });

  it("opens without a sandbox the person's company forbids", async () => {
    const copilot = new FakeCopilot();
    copilot.settings = { sandbox: { value: { enabled: true } } };
    let refusals = 0;
    copilot.refuse = (call) =>
      call === "create" && (refusals += 1) === 1
        ? new Error("sandbox configuration update violates managed policy")
        : undefined;
    await start(copilot);
    expect(copilot.called("create")).toHaveLength(2);
    expect(copilot.options!.permissions).not.toHaveProperty("sandbox");
  });

  it("does not write a conversation another client has open", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const copilot = new FakeCopilot();
    copilot.inUse = true;
    const opening = start(copilot, { resume: "a-session" }).catch((error: unknown) => error);
    await vi.waitFor(() => expect(copilot.called("inUse")).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(4_000);
    expect(await opening).toMatchObject({
      code: "conflict",
      message: expect.stringContaining("Close it there"),
    });
    expect(copilot.called("resume")).toEqual([]);
    expect(copilot.called("close")).toHaveLength(1);
  });

  it("does not resume a conversation it could not check", async () => {
    const copilot = new FakeCopilot();
    copilot.refuse = (call) => (call === "inUse" ? new Error("unreadable") : undefined);
    await expect(start(copilot, { resume: "a-session" })).rejects.toThrow("unreadable");
    expect(copilot.called("resume")).toEqual([]);
  });

  it("fails the Run and says so when the process ends", async () => {
    const copilot = new FakeCopilot();
    copilot.onSend = ({ clientTurnId }) => copilot.read(clientTurnId);
    const { background, seen, session } = await start(copilot);
    const running = session.execute(runInput([humanInput("hi")]));
    await seen.until("run.started");
    copilot.exit.resolve({ code: 137, signal: null });
    await running;
    await settle();
    expect(seen.events.at(-1)).toMatchObject({
      data: { message: expect.stringContaining("137"), retryable: true },
      type: "run.failed",
    });
    expect(session.usable).toBe(false);
    expect(background).toEqual([]);
    await expect(session.execute(runInput([humanInput("again")]))).rejects.toThrow("exited");
  });
});
