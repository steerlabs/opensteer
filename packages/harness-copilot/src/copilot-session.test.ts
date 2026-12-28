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

  it("waits for a message that came too late, and calls one never read unclear", async () => {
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
    expect(await lost).toBeInstanceOf(HarnessSteerDeliveryUnknownError);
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
      call === "send" ? Object.assign(new Error("Too large"), { code: -32_602 }) : undefined;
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

  it.each([
    ["an internal error", -32_603],
    ["an error of the server", -32_000],
  ])("calls a message unclear after %s", async (_label, code) => {
    const copilot = new FakeCopilot();
    const listing = Promise.withResolvers<void>();
    copilot.listing = listing.promise;
    const { session } = await start(copilot);
    const running = session.execute(runInput([humanInput("hi")]));
    await vi.waitFor(() => expect(copilot.called("tasks")).toHaveLength(1));
    copilot.refuse = (call) =>
      call === "send" ? Object.assign(new Error("It broke"), { code }) : undefined;
    await expect(session.steer!({ input: humanInput("more") })).rejects.toBeInstanceOf(
      HarnessSteerDeliveryUnknownError,
    );
    listing.resolve();
    await running;
    // Copilot may still answer that message, which must not reach the next Run.
    expect(await session.releaseForReuse!()).toBe(false);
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

  it("sends a message only after Copilot has read the prompt it follows", async () => {
    const copilot = new FakeCopilot();
    const { session } = await start(copilot);
    const sent: { clientTurnId: string; prompt: string }[] = [];
    copilot.onSend = (message) => void sent.push(message);
    const running = session.execute(runInput([humanInput("hi")]));
    const steering = session.steer!({ input: humanInput("more") });
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    await settle();
    expect(sent.map(({ prompt }) => prompt)).toEqual([expect.stringContaining("hi")]);
    copilot.read(sent[0]!.clientTurnId);
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    copilot.read(sent[1]!.clientTurnId);
    await steering;
    copilot.emit("assistant.idle", {});
    await running;
  });

  it("keeps the Run open for a message that is still being prepared", async () => {
    const copilot = new FakeCopilot();
    const { seen, session } = await start(copilot);
    const running = session.execute(runInput([humanInput("hi")]));
    // Copilot reads, answers and ends the prompt before this has been written out.
    await session.steer!({ input: humanInput("/review it") });
    await running;
    await settle();
    expect(copilot.called("send")).toMatchObject([
      {},
      { prompt: expect.stringContaining("EXPANDED review it") },
    ]);
    expect(seen.said()).toEqual(["Hello.", "Hello."]);
    expect(seen.all("run.completed")).toHaveLength(1);
  });

  it("gives Copilot its time to read a message that took long to write", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const copilot = new FakeCopilot();
    const { seen, session } = await start(copilot);
    const listing = Promise.withResolvers<void>();
    const writing = Promise.withResolvers<void>();
    copilot.listing = listing.promise;
    copilot.owes = "commands.invoke";
    copilot.owed = writing.promise;
    const running = session.execute(runInput([humanInput("hi")]));
    await vi.waitFor(() => expect(copilot.called("tasks")).toHaveLength(1));
    const steering = session.steer!({ input: humanInput("/review it") });
    await vi.advanceTimersByTimeAsync(10_000);
    // The Run is about to end without the message, which is ready just then.
    let id = "";
    copilot.onSend = ({ clientTurnId }) => void (id = clientTurnId);
    writing.resolve();
    await vi.waitFor(() => expect(id).not.toBe(""));
    listing.resolve();
    await vi.advanceTimersByTimeAsync(9_000);
    expect(seen.all("run.completed")).toEqual([]);
    copilot.read(id);
    await steering;
    copilot.emit("assistant.idle", {});
    await running;
  });

  it("does not send a message its sender was told is refused, or took back", async () => {
    for (const how of ["refused", "taken back"]) {
      const copilot = new FakeCopilot();
      const { seen, session } = await start(copilot);
      const listing = Promise.withResolvers<void>();
      copilot.listing = listing.promise;
      const running = session.execute(runInput([humanInput("hi")]));
      await vi.waitFor(() => expect(copilot.called("tasks")).toHaveLength(1));
      const stop = new AbortController();
      if (how === "refused")
        copilot.emit("session.error", { errorType: "query", message: "Model gone" });
      const steering = session.steer!({ input: humanInput("more"), signal: stop.signal });
      stop.abort();
      await expect(steering).rejects.toMatchObject({ code: "conflict" });
      listing.resolve();
      await running;
      await settle();
      expect(copilot.called("send")).toHaveLength(1);
      expect(seen.events.at(-1)?.type).toBe(how === "refused" ? "run.failed" : "run.completed");
    }
  });

  it("lets go of a message whose Run ends before it can be sent", async () => {
    for (const waits of ["for the prompt", "for its command"]) {
      const copilot = new FakeCopilot();
      copilot.onSend = ({ clientTurnId }) => {
        if (waits === "for its command") copilot.read(clientTurnId);
      };
      const { session } = await start(copilot);
      const running = session.execute(runInput([humanInput("hi")]));
      await vi.waitFor(() => expect(copilot.called("send")).toHaveLength(1));
      copilot.owes = "commands.invoke";
      const steering = session.steer!({ input: humanInput("/review it") }).catch((error) => error);
      if (waits === "for its command")
        await vi.waitFor(() => expect(copilot.called("commands.invoke")).toHaveLength(1));
      copilot.exit.resolve({ code: 1, signal: null });
      await running;
      expect(await steering).toMatchObject({ code: "conflict" });
      expect(copilot.called("send")).toHaveLength(1);
    }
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

  it("does not call a message undelivered when writing it broke off", async () => {
    const copilot = new FakeCopilot();
    copilot.onSend = ({ clientTurnId }) => copilot.read(clientTurnId);
    const { seen, session } = await start(copilot);
    const running = session.execute(runInput([humanInput("hi")]));
    await seen.until("run.started");
    copilot.refuse = (call) =>
      call === "send" ? Object.assign(new Error("write EPIPE"), { code: -32_099 }) : undefined;
    await expect(session.steer!({ input: humanInput("more") })).rejects.toBeInstanceOf(
      HarnessSteerDeliveryUnknownError,
    );
    await session.stop();
    await running;
  });

  it("fails on an error Copilot sends before the prompt has its name", async () => {
    const copilot = new FakeCopilot();
    copilot.onSend = ({ clientTurnId }) => {
      copilot.read(clientTurnId);
      copilot.emit("session.error", {
        errorType: "query",
        message: "Model gone",
        originatingMessageId: "sent-1",
      });
      copilot.emit("assistant.idle", {});
    };
    const { seen, session } = await start(copilot);
    await session.execute(runInput([humanInput("hi")]));
    await settle();
    expect(seen.events.at(-1)).toMatchObject({
      data: { message: "Model gone" },
      type: "run.failed",
    });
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

  it.each(["at once", "just after the send returned"])(
    "fails a prompt whose error names it %s, although it was never read",
    async (when) => {
      const copilot = new FakeCopilot();
      const fail = () => {
        copilot.emit("session.error", {
          errorType: "query",
          message: "No such model",
          originatingMessageId: "sent-1",
        });
        copilot.emit("assistant.idle", {});
      };
      copilot.onSend = () =>
        when === "at once" ? fail() : void Promise.resolve().then(() => queueMicrotask(fail));
      const { seen, session } = await start(copilot);
      await session.execute(runInput([humanInput("hi")]));
      await settle();
      expect(seen.events.at(-1)?.type).toBe("run.failed");
    },
  );

  it("fails when the turn its prompt joined does, which has an older prompt's name", async () => {
    const copilot = new FakeCopilot();
    const { seen, session } = await start(copilot);
    await session.execute(runInput([humanInput("hi")]));
    copilot.onSend = ({ clientTurnId }) => {
      copilot.read(clientTurnId);
      copilot.emit("session.error", {
        errorType: "query",
        message: "Model gone",
        originatingMessageId: "sent-1",
      });
      copilot.emit("assistant.idle", {});
    };
    copilot.emit("assistant.turn_start", {});
    await session.execute(runInput([humanInput("again")]));
    await settle();
    expect(seen.events.at(-1)?.type).toBe("run.failed");
  });

  it("shows the last of Copilot's todos before the Run ends, and takes away cleared ones", async () => {
    const copilot = new FakeCopilot();
    const reading = Promise.withResolvers<void>();
    copilot.onSend = ({ clientTurnId }) => {
      copilot.read(clientTurnId);
      copilot.emit("session.todos_changed", {});
      copilot.emit("assistant.idle", {});
    };
    copilot.owes = "todos";
    copilot.owed = reading.promise;
    copilot.todos = [{ status: "done", title: "First step" }];
    const { seen, session } = await start(copilot);
    const running = session.execute(runInput([humanInput("plan it")]));
    await vi.waitFor(() => expect(copilot.called("tasks")).toHaveLength(1));
    await settle();
    reading.resolve();
    await running;
    copilot.todos = [];
    await session.execute(runInput([humanInput("never mind")]));
    await settle();
    expect(seen.all("tool.started").map(({ data }) => data.arguments)).toEqual([
      { plan: [{ status: "completed", step: "First step" }] },
      { plan: [] },
    ]);
    expect(seen.events.at(-1)?.type).toBe("run.completed");
  });

  it("ends although Copilot never lists its todos", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const copilot = new FakeCopilot();
    copilot.owes = "todos";
    copilot.onSend = ({ clientTurnId }) => {
      copilot.read(clientTurnId);
      copilot.emit("session.todos_changed", {});
      copilot.emit("assistant.idle", {});
    };
    const { seen, session } = await start(copilot);
    const running = session.execute(runInput([humanInput("plan it")]));
    await vi.waitFor(() => expect(copilot.called("todos")).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(5_000);
    await running;
    await settle();
    expect(seen.events.at(-1)?.type).toBe("run.completed");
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
    // Saying that it starts can be what stops it.
    const stop = new AbortController();
    await session.execute(
      runInput([humanInput("/compact")], {
        onWorking: () => stop.abort(),
        signal: stop.signal,
      }),
    );
    await settle();
    expect(copilot.called("send")).toHaveLength(1);
    expect(copilot.called("compact")).toEqual([]);
    expect(seen.all("run.interrupted")).toHaveLength(3);
  });

  it.each([false, true])("fails when Copilot goes idle for want of room", async (idleFirst) => {
    const copilot = new FakeCopilot();
    copilot.onSend = ({ clientTurnId }) => {
      copilot.read(clientTurnId);
      if (idleFirst) copilot.emit("assistant.idle", {});
      copilot.emit("session.warning", {
        message: "Too many tools",
        warningType: "compaction_static_context_blocked",
      });
      if (!idleFirst) copilot.emit("assistant.idle", {});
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

describe("a turn with subagents", () => {
  async function delegating(...names: string[]) {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const copilot = new FakeCopilot();
    const child = (id: string, type: string, data = {}) =>
      copilot.emit(type, { agentName: id, toolCallId: `call-${id}`, ...data }, { agentId: id });
    const sent: string[] = [];
    copilot.onSend = ({ clientTurnId }) => {
      if (sent.push(clientTurnId) > 1) return;
      copilot.read(clientTurnId);
      for (const name of names) child(name, "subagent.started", { agentDescription: "d" });
      copilot.emit("assistant.idle", {});
    };
    const { seen, session } = await start(copilot);
    const running = session.execute(runInput([humanInput("look")]));
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    await settle();
    /** Copilot's own answer to what its subagents found, which ends the turn. */
    const conclude = async () => {
      copilot.emit("assistant.turn_start", {});
      copilot.emit("assistant.idle", {});
      await running;
      await settle();
    };
    return { child, conclude, copilot, running, seen, sent, session };
  }

  it("waits for each of them although a message to it goes unread", async () => {
    const { child, copilot, running, seen, sent, session } = await delegating("a", "b");
    const steering = session.steer!({ input: humanInput("more") }).catch((error) => error);
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    await vi.advanceTimersByTimeAsync(60_000);
    child("a", "subagent.completed");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(seen.all("node.completed")).toHaveLength(1);
    child("b", "subagent.completed");
    // Nothing runs any more, but the message can still be read.
    copilot.emit("session.idle", {});
    await vi.advanceTimersByTimeAsync(9_000);
    expect(seen.all("run.completed")).toEqual([]);
    await vi.advanceTimersByTimeAsync(1_000);
    await running;
    expect(await steering).toBeInstanceOf(HarnessSteerDeliveryUnknownError);
  });

  it("goes on for one that begins as the Run was ending", async () => {
    const { child, conclude, copilot, seen, session } = await delegating("a");
    const listing = Promise.withResolvers<void>();
    copilot.listing = listing.promise;
    child("a", "subagent.completed");
    copilot.emit("session.idle", {});
    await vi.waitFor(() => expect(copilot.called("tasks")).not.toHaveLength(0));
    child("b", "subagent.started", { agentDescription: "d" });
    listing.resolve();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(seen.all("run.completed")).toEqual([]);
    expect(seen.all("node.completed")).toHaveLength(1);
    child("b", "subagent.completed");
    await conclude();
    expect(seen.all("node.completed")).toHaveLength(2);
    expect(await session.releaseForReuse!()).toBe(true);
  });

  it("takes nothing from a list that one given more work has overtaken", async () => {
    const { child, conclude, copilot, seen } = await delegating("a");
    const list = (status: string) => {
      copilot.tasks = [{ id: "a", status, type: "agent" }];
      copilot.emit("session.background_tasks_changed", {});
    };
    const listing = Promise.withResolvers<void>();
    copilot.listing = listing.promise;
    child("a", "subagent.completed");
    list("idle");
    child("a", "user.message", { content: "And the attic?" });
    list("running");
    listing.resolve();
    await settle();
    expect(seen.all("node.completed")).toHaveLength(1);
    child("a", "assistant.message", { content: "Empty.", messageId: "m" });
    list("idle");
    await settle();
    expect(seen.all("node.completed")).toHaveLength(2);
    expect(seen.all("node.message").map(({ data }) => data.text)).toEqual(["Empty."]);
    await conclude();
  });

  it("waits for one given more work just as the agent stopped", async () => {
    const { child, conclude, copilot, seen } = await delegating("a");
    child("a", "subagent.completed");
    copilot.emit("assistant.turn_start", {});
    // Copilot lists it at work before it says so, and goes idle in between.
    copilot.tasks = [{ id: "a", status: "running", type: "agent" }];
    copilot.emit("assistant.idle", {});
    await vi.advanceTimersByTimeAsync(60_000);
    expect(seen.all("run.completed")).toEqual([]);
    child("a", "user.message", { content: "And the attic?" });
    child("a", "assistant.message", { content: "Empty.", messageId: "m" });
    copilot.tasks = [{ id: "a", status: "idle", type: "agent" }];
    copilot.emit("session.background_tasks_changed", {});
    await settle();
    expect(seen.all("node.message").map(({ data }) => data.text)).toEqual(["Empty."]);
    expect(seen.all("node.completed")).toHaveLength(2);
    await conclude();
  });

  it("asks again for a list it did not get, and fails once it cannot tell", async () => {
    for (const answers of [true, false]) {
      const { child, conclude, copilot, running, seen, session } = await delegating("a");
      child("a", "subagent.completed");
      child("a", "user.message", { content: "And the attic?" });
      copilot.tasks = [{ id: "a", status: "idle", type: "agent" }];
      const asked = copilot.called("tasks").length;
      copilot.refuse = (call) =>
        call === "tasks" && !(answers && copilot.called("tasks").length > asked + 1)
          ? new Error("No list")
          : undefined;
      copilot.emit("session.background_tasks_changed", {});
      await vi.advanceTimersByTimeAsync(answers ? 1_000 : 6_000);
      if (answers) {
        expect(seen.all("node.completed")).toHaveLength(2);
        await conclude();
        expect(await session.releaseForReuse!()).toBe(true);
      } else {
        await running;
        await settle();
        expect(seen.all("run.failed")).toHaveLength(1);
        expect(await session.releaseForReuse!()).toBe(false);
      }
    }
  });

  it("lets one that Copilot itself reports on work, although the list fails", async () => {
    const { child, conclude, copilot, seen } = await delegating("a");
    copilot.tasks = [{ id: "a", status: "running", type: "agent" }];
    copilot.emit("session.background_tasks_changed", {});
    await settle();
    copilot.refuse = (call) => (call === "tasks" ? new Error("No list") : undefined);
    copilot.emit("session.background_tasks_changed", {});
    child("b", "subagent.started", { agentDescription: "d" });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(seen.all("run.failed")).toEqual([]);
    copilot.refuse = () => undefined;
    copilot.tasks = [];
    child("a", "subagent.completed");
    child("b", "subagent.completed");
    await conclude();
    expect(seen.events.at(-1)?.type).toBe("run.completed");
  });

  it("needs no list for one whose end Copilot told", async () => {
    const { child, copilot, running, seen, session } = await delegating("a");
    child("a", "subagent.completed");
    child("a", "user.message", { content: "And the attic?" });
    copilot.refuse = (call) => (call === "tasks" ? new Error("No list") : undefined);
    const kind = { agentId: "a", agentType: "general-purpose", type: "agent_idle" };
    copilot.emit("system.notification", { content: "", kind });
    copilot.emit("assistant.turn_start", {});
    copilot.emit("assistant.idle", {});
    await vi.advanceTimersByTimeAsync(6_000);
    await running;
    await settle();
    expect(seen.events.at(-1)?.type).toBe("run.completed");
    // What else may run is unknown all the same.
    expect(await session.releaseForReuse!()).toBe(false);
  });

  it("does not wait again for one that ended without a word", async () => {
    const { copilot, running, seen, sent, session } = await delegating("a");
    const steering = session.steer!({ input: humanInput("more") });
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    copilot.emit("session.idle", {});
    await settle();
    expect(seen.all("node.completed")).toHaveLength(1);
    copilot.read(sent[1]!);
    await steering;
    copilot.emit("assistant.turn_start", {});
    copilot.emit("assistant.idle", {});
    await running;
  });

  it("ends although the list keeps changing under it", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const copilot = new FakeCopilot();
    const { seen, session } = await start(copilot);
    copilot.refuse = (call) => {
      if (call === "tasks") {
        queueMicrotask(() => copilot.emit("session.background_tasks_changed", {}));
        vi.setSystemTime(Date.now() + 100);
      }
      return undefined;
    };
    await session.execute(runInput([humanInput("hi")]));
    await settle();
    expect(seen.events.at(-1)?.type).toBe("run.completed");
    expect(await session.releaseForReuse!()).toBe(false);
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

  it("asks for the list again as the Run ends, although an earlier one was given up on", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const copilot = new FakeCopilot();
    let prompt = "";
    copilot.onSend = ({ clientTurnId }) => copilot.read((prompt = clientTurnId));
    const { background, session } = await start(copilot);
    const running = session.execute(runInput([humanInput("run it")]));
    await vi.waitFor(() => expect(prompt).not.toBe(""));
    copilot.refuse = (call) => (call === "tasks" ? new Error("No list") : undefined);
    copilot.emit("session.background_tasks_changed", {});
    await vi.advanceTimersByTimeAsync(4_999);
    copilot.refuse = () => undefined;
    copilot.tasks = [{ ...shell, status: "running" }];
    copilot.emit("assistant.idle", {});
    await vi.advanceTimersByTimeAsync(1_000);
    await running;
    expect(background).toMatchObject([{ id: "0", type: "running" }]);
  });

  it("gives each command its own time to say how it ended", async () => {
    const { background, copilot } = await leaveRunning();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const other = { ...shell, description: "tests", id: "1" };
    const ends = (shellId: string, exitCode: number) =>
      copilot.emit("system.notification", {
        content: "",
        kind: { exitCode, shellId, type: "shell_completed" },
      });
    const list = async (...running: object[]) => {
      copilot.tasks = running.map((task) => ({ ...shell, ...task, status: "running" }));
      copilot.emit("session.background_tasks_changed", {});
      await settle();
    };
    await list(shell, other);
    await list(other);
    ends("0", 0);
    await vi.advanceTimersByTimeAsync(4_000);
    await list();
    await vi.advanceTimersByTimeAsync(4_000);
    ends("1", 1);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(background.filter(({ type }) => type === "ended")).toMatchObject([
      { id: "0", outcome: "completed" },
      { id: "1", outcome: "failed" },
    ]);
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

  it("waits for how a command ended when the list has dropped it already", async () => {
    const { background, copilot, seen, session } = await leaveRunning();
    copilot.onSend = async ({ clientTurnId }) => {
      copilot.read(clientTurnId);
      copilot.tasks = [];
      copilot.emit("session.background_tasks_changed", {});
      await settle();
      expect(background.at(-1)?.type).toBe("running");
      copilot.emit("system.notification", { content: "", kind: { type: "new_inbox_message" } });
      copilot.emit("tool.shell_output", { text: "boom\n", toolCallId: "c" });
      const kind = { exitCode: 1, shellId: "0", type: "shell_completed" };
      copilot.emit("system.notification", { content: "", kind });
      // Some of what it wrote can still be on its way.
      copilot.emit("tool.shell_output", { text: "late\n", toolCallId: "c" });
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

it.each(["answered", "settled by Copilot"])(
  "ends a Run that was only a question once it is %s",
  async (how) => {
    const copilot = new FakeCopilot();
    const { background, seen, session } = await start(copilot);
    const answer = copilot.ask({ commandIdentifiers: [], fullCommandText: "ls", kind: "commands" });
    const wake = background.at(-1)!;
    const wakeId = wake.type === "ended" ? wake.wakeId! : "";
    const running = session.execute(runInput([wakeInput(wakeId)]));
    const { data } = await seen.until("request.opened");
    await settle();
    expect(seen.all("run.completed")).toEqual([]);
    if (how === "answered")
      await session.resolveRequest(data.request.id, { kind: "choice", optionId: "allow-once" });
    else copilot.emit("permission.completed", { requestId: "permission-1" });
    await answer;
    await running;
    await settle();
    expect(seen.events.at(-1)?.type).toBe("run.completed");
    // The same news again, with only a passing notice beside it, holds nothing open either.
    copilot.emit("system.notification", { content: "", kind: { type: "new_inbox_message" } });
    await session.execute(runInput([wakeInput(wakeId)]));
  },
);

it.each([
  ["stopped", (copilot: FakeCopilot) => copilot.emit("assistant.idle", { aborted: true })],
  [
    "failed",
    (copilot: FakeCopilot) => {
      copilot.emit("session.error", { errorType: "query", message: "Its own trouble" });
      copilot.emit("assistant.idle", {});
    },
  ],
])("sends the next prompt after a turn of Copilot's own that %s", async (_, end) => {
  const copilot = new FakeCopilot();
  const { seen, session } = await start(copilot);
  copilot.emit("assistant.turn_start", {});
  end(copilot);
  await session.execute(runInput([humanInput("hi")]));
  await settle();
  expect(seen.said()).toEqual(["Hello."]);
  expect(seen.events.at(-1)?.type).toBe("run.completed");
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
      copilot.emit("permission.completed", { requestId: "permission-1" });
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

  it("shows a server's form and gives back what the person filled in", async () => {
    const { copilot, end, seen, session } = await asking();
    const request = {
      elicitationSource: "tickets",
      message: "Which ticket?",
      mode: "form",
      requestedSchema: {
        properties: {
          labels: { items: { enum: ["bug", "docs"], type: "string" }, type: "array" },
          title: { title: "Title", type: "string" },
        },
        required: ["title"],
        type: "object",
      },
      sessionId: "s",
    };
    const ask = (requestId: string) =>
      Promise.resolve(
        copilot.options!.interaction.onElicitationRequest!({ ...request, requestId }),
      );
    const answer = ask("form-1");
    const { data } = await seen.until("request.opened");
    expect(data.request).toMatchObject({
      kind: "harness.input",
      presentation: {
        fields: [
          { custom: false, id: "labels", multiSelect: true },
          { id: "title", multiSelect: false },
        ],
        kind: "form",
      },
    });
    await session.resolveRequest(data.request.id, {
      answers: { labels: ["bug", "docs"], title: ["Broken link"] },
      kind: "form",
    });
    expect(await answer).toMatchObject({
      action: "accept",
      content: { labels: ["bug", "docs"], title: "Broken link" },
    });
    // One that the server takes back is not left waiting for the person.
    const taken = ask("form-2");
    copilot.emit("elicitation.completed", { requestId: "form-2" });
    expect(await taken).toEqual({ action: "cancel" });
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
