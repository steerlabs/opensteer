import { AcpCommandTerminals } from "./command.js";
import { createToolImageStore } from "@opensteer/harness";
import { collisionSkills } from "@opensteer/shared/test-support/agentSkills";
import { withTimeout } from "@opensteer/shared/withTimeout";
import {
  ModelSelectionSchema,
  OpensteerError,
  createId,
  harnessSessionBrokenFailureCode,
  type HarnessInstanceId,
} from "@opensteer/core";
import {
  Deferred,
  HarnessSteerDeliveryUnknownError,
  spawnSupervised,
  type HarnessEvent,
  type HarnessRunInput,
  type HarnessSessionContext,
  type SupervisedProcess,
} from "@opensteer/harness";
import { RequestError } from "@agentclientprotocol/sdk";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AcpCommandCatalog,
  AcpHarnessAdapter,
  acpReadTextFileHandler,
  createAcpProtocolClient,
  normalizeAcpUpdate,
} from "./index.js";
import type {
  AcpHarnessOptions,
  AcpPermissionRequest,
  AcpPromptBlock,
  AcpProtocolClient,
  AcpProtocolHandlers,
} from "./index.js";

const directories: string[] = [];

afterEach(async () => {
  vi.useRealTimers();
  await Promise.allSettled(
    directories.splice(0).map((path) => rm(path, { force: true, recursive: true })),
  );
});

describe("ACP guidance delivery", () => {
  it("delivers once, resends changed guidance, and preserves per-Run facts across reuse", async () => {
    const f = await setup("replay");
    const session = await f.adapter.startSession(f.context);
    try {
      await session.execute(f.turn("/review"));
      const [lead] = f.prompts[0] as readonly AcpPromptBlock[];
      expect(lead).toMatchObject({ type: "text", text: "/review" });
      expect(JSON.stringify(f.prompts[0])).toContain("Opensteer guide.");
      expect(await session.releaseForReuse?.()).toBe(true);
      session.rebind?.({ ...f.context, machineAccessNotice: "Computer changed" });
      await session.execute(f.turn("second"));
      expect(JSON.stringify(f.prompts[1])).not.toContain("Opensteer guide.");
      expect(JSON.stringify(f.prompts[1])).toContain("Computer changed");
      session.rebind?.({ ...f.context, platformGuide: "Changed guide" });
      await session.execute(f.turn("third"));
      expect(JSON.stringify(f.prompts[2])).toContain("Changed guide");
    } finally {
      await f.adapter.close();
    }
  });

  it("reinjects after root compaction, ignores duplicate completions and child compactions", async () => {
    const f = await setup("replay");
    const session = await f.adapter.startSession(f.context);
    const compact = (sessionId: string, compactionId: string) =>
      f.update(sessionId, {
        sessionUpdate: "compaction_update",
        status: "completed",
        compactionId,
      });
    try {
      await session.execute(f.turn("first"));
      compact("child-session", "child");
      await session.execute(f.turn("second"));
      expect(JSON.stringify(f.prompts[1])).not.toContain("Opensteer guide.");
      compact("new-session", "root");
      await session.execute(f.turn("third"));
      expect(JSON.stringify(f.prompts[2])).toContain("Opensteer guide.");
      compact("new-session", "root");
      await session.execute(f.turn("fourth"));
      expect(JSON.stringify(f.prompts[3])).not.toContain("Opensteer guide.");
    } finally {
      await f.adapter.close();
    }
  });

  it.each(["cancelled", "refusal", "error", "throw"])(
    "does not record %s outcomes",
    async (reason) => {
      const f = await setup("replay");
      f.promptOutcome = reason;
      const session = await f.adapter.startSession(f.context);
      try {
        await session.execute(f.turn("first"));
        f.promptOutcome = "end_turn";
        await session.execute(f.turn("second"));
        expect(JSON.stringify(f.prompts[1])).toContain("Opensteer guide.");
      } finally {
        await f.adapter.close();
      }
    },
  );

  it("observes compaction during preparation and preserves compaction during an RPC", async () => {
    const f = await setup("replay");
    const session = await f.adapter.startSession(f.context);
    const compact = (id: string) =>
      f.update("new-session", {
        sessionUpdate: "compaction_update",
        status: "completed",
        compactionId: id,
      });
    try {
      await session.execute(f.turn("first"));
      f.prepare = () => {
        f.prepare = undefined;
        compact("preparing");
      };
      await session.execute(f.turn("second"));
      expect(JSON.stringify(f.prompts[1])).toContain("Opensteer guide.");
      compact("before-rpc");
      f.duringPrompt = () => {
        f.duringPrompt = undefined;
        compact("running");
      };
      await session.execute(f.turn("third"));
      await session.execute(f.turn("fourth"));
      expect(JSON.stringify(f.prompts[3])).toContain("Opensteer guide.");
      await session.execute(f.turn("fifth"));
      expect(JSON.stringify(f.prompts[4])).not.toContain("Opensteer guide.");
    } finally {
      await f.adapter.close();
    }
  });

  it.each(["permission", "persistent-permission"] as const)(
    "keeps %s approval authority within its Run",
    async (scenario) => {
      const f = await setup(scenario);
      const session = await f.adapter.startSession(f.context);
      const observed = observe(session.events);
      try {
        const execution = session.execute(f.turn("ask"));
        await vi.waitFor(() =>
          expect(observed.events.some((event) => event.type === "request.opened")).toBe(true),
        );
        expect(await session.releaseForReuse?.()).toBe(false);
        expect(() => session.rebind?.(f.context)).toThrow("during a Run");
        const request = observed.events.find((event) => event.type === "request.opened");
        if (request?.type !== "request.opened") throw new Error("ACP approval never arrived");
        await session.resolveRequest(request.data.request.id, {
          kind: "choice",
          optionId: "allow",
        });
        await execution;
        expect(await session.releaseForReuse?.()).toBe(scenario === "permission");
      } finally {
        await f.adapter.close();
        await observed.done;
      }
      expect(await session.releaseForReuse?.()).toBe(false);
    },
  );

  it("ignores a replaced runtime's late prompt settlement", async () => {
    const f = await setup("replay");
    const first = await f.adapter.startSession(f.context);
    const started = new Deferred<void>();
    const gate = new Deferred<void>();
    f.duringPrompt = async () => {
      started.resolve();
      await gate.promise;
    };
    const execution = first.execute(f.turn("first"));
    try {
      await withTimeout(started.promise, 1_000, {
        timeoutError: () => new Error("First prompt never started"),
      });
      await first.stop();
      f.duringPrompt = undefined;
      const next = await f.adapter.resumeSession("new-session", {
        ...f.context,
        platformGuide: "Replacement guide",
      });
      await next.execute(f.turn("replacement"));
      expect(JSON.stringify(f.prompts[0])).toContain("Replacement guide");
      gate.resolve();
      await execution;
      await next.execute(f.turn("continue"));
      expect(JSON.stringify(f.prompts[2])).not.toContain("Replacement guide");
    } finally {
      gate.resolve();
      await execution;
      await f.adapter.close();
    }
  });

  it("resets delivery when a new process resumes the same native session", async () => {
    const f = await setup("replay");
    const first = await f.adapter.startSession(f.context);
    await first.execute(f.turn("first"));
    await first.stop();
    const next = await f.adapter.resumeSession("new-session", f.context);
    try {
      await next.execute(f.turn("second"));
      expect(JSON.stringify(f.prompts[1])).toContain("Opensteer guide.");
    } finally {
      await f.adapter.close();
    }
  });
});

describe("ACP lifecycle", () => {
  it("streams simultaneous commands and wakes only the unfinished one after the reply", async () => {
    const f = await setup("commands");
    const work: unknown[] = [];
    const session = await f.adapter.startSession({
      ...f.context,
      onBackgroundWork: (event) => work.push(event),
    });
    const observer = observe(session.events);
    try {
      await session.execute(f.turn("/test"));
      await vi.waitFor(() => expect(work).toHaveLength(2));
      expect(work).toMatchObject([
        { id: "a", type: "running" },
        { id: "a", type: "ended", wake: expect.stringContaining("done") },
      ]);
      expect(observer.events.filter((e) => e.type === "tool.delta").map((e) => e.data)).toEqual([
        { callId: "a", text: "a" },
        { callId: "b", text: "b" },
      ]);
      expect(observer.events).toContainEqual(
        expect.objectContaining({
          type: "run.context-measured",
          data: expect.objectContaining({ usedTokens: 123 }),
        }),
      );
      expect(
        observer.events.find((e) => e.type === "tool.completed" && e.data.callId === "b")?.data,
      ).toMatchObject({ output: { exitCode: 3 }, isError: true });
      expect(JSON.stringify(observer.events)).toContain("update_plan");
      expect((f.prompts[0] as unknown[])[0]).toMatchObject({ text: "/test" });
    } finally {
      await f.adapter.close();
      await observer.done;
    }
  });
  it("waits for a background child and resumes the parent before terminal completion", async () => {
    const fixture = await setup("background");
    const session = await fixture.adapter.startSession(fixture.context);
    const observed = observe(session.events);
    await session.execute(fixture.turn("start child"));
    await session.stop();
    await observed.done;
    const types = observed.events.map((event) => event.type);
    expect(types).toContain("node.started");
    expect(observed.events.find((event) => event.type === "node.completed")?.data.status).toBe(
      "completed",
    );
    expect(types).toContain("run.phase");
    expect(fixture.prompts).toHaveLength(2);
    expect(types.indexOf("node.completed")).toBeLessThan(types.indexOf("run.completed"));
    await fixture.adapter.close();
  });

  it("suppresses load replay and publishes only the live prompt", async () => {
    const fixture = await setup("replay");
    const session = await fixture.adapter.resumeSession("native-session", fixture.context);
    const observed = observe(session.events);
    await session.execute(fixture.turn("continue"));
    await session.stop();
    await observed.done;
    const messages = observed.events.flatMap((event) =>
      event.type === "assistant.message"
        ? event.data.content.flatMap((part) => (part.type === "text" ? [part.text] : []))
        : [],
    );
    expect(messages).toEqual(["live answer"]);
    expect(observed.events.map((event) => event.type)).toContain("run.completed");
    await fixture.adapter.close();
  });

  it("lets the prompt RPC outcome overrule a streamed answer", async () => {
    const fixture = await setup("prompt-error");
    const session = await fixture.adapter.startSession(fixture.context);
    const observed = observe(session.events);
    await session.execute(fixture.turn("fail after streaming"));
    await session.stop();
    await observed.done;
    expect(observed.events.map((event) => event.type)).toContain("run.failed");
    expect(observed.events.map((event) => event.type)).not.toContain("run.completed");
    expectAssistantBeforeTerminal(observed.events, "streamed", "run.failed");
    expectReasoningBeforeTerminal(observed.events, "weighing it", "run.failed");
    await fixture.adapter.close();
  });

  it("saves a partial reply when the engine rejects the prompt after a wait-for-prompt cancel", async () => {
    const fixture = await setup("wait-interruption");
    const session = await fixture.adapter.startSession(fixture.context);
    const observed = observe(session.events);
    const controller = new AbortController();
    const execution = session.execute(fixture.turn("stop", controller.signal));
    await fixture.heldAssistantReached;
    controller.abort(new Error("person stopped the Run"));
    await execution;
    await expectTerminal(observed.events, "run.interrupted");
    expectAssistantBeforeTerminal(observed.events, "partial reply", "run.interrupted");
    expectReasoningBeforeTerminal(observed.events, "weighing it", "run.interrupted");
    expectUsageBeforeTerminal(observed.events, "run.interrupted");
    await session.stop();
    await observed.done;
    await fixture.adapter.close();
  });

  it("publishes observed usage once before successful completion", async () => {
    const fixture = await setup("usage-success");
    const session = await fixture.adapter.startSession(fixture.context);
    const observed = observe(session.events);
    await session.execute(fixture.turn("succeed"));
    await expectTerminal(observed.events, "run.completed");
    expectUsageBeforeTerminal(observed.events, "run.completed");
    await session.stop();
    await observed.done;
    await fixture.adapter.close();
  });

  it("publishes observed usage once before a rejected prompt fails", async () => {
    const fixture = await setup("usage-prompt-error");
    const session = await fixture.adapter.startSession(fixture.context);
    const observed = observe(session.events);
    await session.execute(fixture.turn("fail"));
    await expectTerminal(observed.events, "run.failed");
    expectUsageBeforeTerminal(observed.events, "run.failed");
    await session.stop();
    await observed.done;
    await fixture.adapter.close();
  });

  it("publishes a held partial reply and usage before a rejected prompt fails", async () => {
    const fixture = await setup("held-prompt-error");
    const session = await fixture.adapter.startSession(fixture.context);
    const observed = observe(session.events);
    await session.execute(fixture.turn("fail after partial reply"));
    await expectTerminal(observed.events, "run.failed");
    expectAssistantBeforeTerminal(observed.events, "partial reply", "run.failed");
    expectUsageBeforeTerminal(observed.events, "run.failed");
    await session.stop();
    await observed.done;
    await fixture.adapter.close();
  });

  it("publishes observed usage once before a held assistant reply is interpreted as failed", async () => {
    const fixture = await setup("usage-held-assistant-error");
    const session = await fixture.adapter.startSession(fixture.context);
    const observed = observe(session.events);
    await session.execute(fixture.turn("fail after end_turn"));
    await expectTerminal(observed.events, "run.failed");
    expectUsageBeforeTerminal(observed.events, "run.failed");
    expect(JSON.stringify(observed.events)).not.toContain("native provider error");
    await session.stop();
    await observed.done;
    await fixture.adapter.close();
  });

  it("publishes held assistant chunks in order after the bounded stderr deadline", async () => {
    const fixture = await setup("held-assistant-deadline");
    const session = await fixture.adapter.startSession(fixture.context);
    vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
    const observed = observe(session.events);
    const execution = session.execute(fixture.turn("finish without stderr"));
    await fixture.heldAssistantReached;
    await vi.advanceTimersByTimeAsync(500);
    await execution;
    vi.useRealTimers();
    await expectTerminal(observed.events, "run.completed");
    expect(
      observed.events
        .flatMap((event) => (event.type === "assistant.delta" ? [event.data.text] : []))
        .join(""),
    ).toBe("The error is fixed.");
    await session.stop();
    await observed.done;
    await fixture.adapter.close();
  });

  it("publishes observed usage once before an unexpected process exit fails", async () => {
    const fixture = await setup("usage-process-exit");
    const session = await fixture.adapter.startSession(fixture.context);
    const observed = observe(session.events);
    const processFailed = expect(observed.done).rejects.toMatchObject({
      code: "harness_error",
      message: expect.stringContaining("ACP process exited"),
    });
    await session.execute(fixture.turn("lose process"));
    await expectTerminal(observed.events, "run.failed");
    expectUsageBeforeTerminal(observed.events, "run.failed");
    await processFailed;
    await session.stop();
    await fixture.adapter.close();
  });

  it("publishes observed usage once before forced interruption", async () => {
    const fixture = await setup("usage-interruption");
    const session = await fixture.adapter.startSession(fixture.context);
    const observed = observe(session.events);
    const controller = new AbortController();
    const execution = session.execute(fixture.turn("stop", controller.signal));
    await vi.waitFor(() => {
      expect(fixture.prompts).toHaveLength(1);
    });
    controller.abort(new Error("person stopped the Run"));
    await execution;
    await expectTerminal(observed.events, "run.interrupted");
    expectUsageBeforeTerminal(observed.events, "run.interrupted");
    await session.stop();
    await observed.done;
    await fixture.adapter.close();
  });

  it("publishes a held partial reply and usage before forced interruption", async () => {
    const fixture = await setup("held-interruption");
    const session = await fixture.adapter.startSession(fixture.context);
    const observed = observe(session.events);
    const controller = new AbortController();
    const execution = session.execute(fixture.turn("stop after partial reply", controller.signal));
    await fixture.heldAssistantReached;
    controller.abort(new Error("person stopped the Run"));
    await execution;
    await expectTerminal(observed.events, "run.interrupted");
    expectAssistantBeforeTerminal(observed.events, "partial reply", "run.interrupted");
    expectUsageBeforeTerminal(observed.events, "run.interrupted");
    await session.stop();
    await observed.done;
    await fixture.adapter.close();
  });

  it("ends the engine process when it never answers session close", async () => {
    const fixture = await setup("close-hang");
    const session = await fixture.adapter.startSession(fixture.context);
    const observed = observe(session.events);
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    let stopped = false;
    const stopping = session.stop().then(() => {
      stopped = true;
    });
    await vi.advanceTimersByTimeAsync(3_000);
    await vi.waitFor(
      () => {
        if (!stopped) throw new Error("stop never finished after the close deadline");
      },
      { timeout: 2_000 },
    );
    await stopping;
    vi.useRealTimers();
    await observed.done;
    await fixture.adapter.close();
  });

  it("keeps reading the protocol after a long session's traffic passes 512 KiB", async () => {
    const fixture = await setup("long-session", { agent: await longSessionAgent() });
    const session = await fixture.adapter.startSession(fixture.context);
    const observed = observe(session.events);
    try {
      for (let turn = 1; turn <= 4; turn += 1) {
        await withinDeadline(
          session.execute(fixture.turn(`turn ${turn}`)),
          1_000,
          `turn ${turn} never completed`,
        );
      }
    } finally {
      await session.stop();
      await fixture.adapter.close();
    }
    await observed.done;
    expect(observed.events.filter((event) => event.type === "run.completed")).toHaveLength(4);
    expect(observed.events.filter((event) => event.type === "assistant.message")).toHaveLength(4);
  });

  it.each(["permission", "child-permission"] as const)(
    "accepts only an offered permission choice for %s",
    async (scenario) => {
      const fixture = await setup(scenario);
      const session = await fixture.adapter.startSession(fixture.context);
      const observed = observe(session.events);
      const execution = session.execute(fixture.turn("needs approval"));
      await vi.waitFor(() => {
        expect(observed.events.some((event) => event.type === "request.opened")).toBe(true);
      });
      const opened = observed.events.find((event) => event.type === "request.opened");
      if (!opened || opened.type !== "request.opened") throw new Error("request did not open");
      const node = observed.events.find((event) => event.type === "node.started");
      expect(opened.data.request.originatingNodeId).toBe(
        scenario === "child-permission" ? node?.data.nodeId : undefined,
      );
      await expect(
        session.resolveRequest(opened.data.request.id, { kind: "choice", optionId: "invented" }),
      ).rejects.toMatchObject({ code: "bad_request" });
      await session.resolveRequest(opened.data.request.id, { kind: "choice", optionId: "allow" });
      await execution;
      expect(fixture.selectedPermissions).toEqual(["allow"]);
      await session.stop();
      await observed.done;
      await fixture.adapter.close();
    },
  );
});

describe("ACP boundaries", () => {
  it("puts a deadline on initialize", async () => {
    const directory = await temporaryDirectory();
    const process = spawnSupervised({
      args: ["-e", "process.stdin.resume()"],
      cwd: directory,
      environment: { PATH: globalThis.process.env.PATH ?? "" },
      executable: globalThis.process.execPath,
    });
    const client = createAcpProtocolClient({
      handlers: {
        elicitation: async () => ({ action: "decline" }),
        permission: async () => null,
        readTextFile: async () => "",
        update: () => undefined,
      },
      process,
      version: 1,
    });
    await expect(
      client.initialize({
        capabilities: { elicitation: false, fileSystem: "none", terminal: false },
        deadlineMs: 20,
        info: { name: "opensteer_test", version: "0.0.0" },
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({ code: "timeout" });
    client.close();
    await process.terminate(0);
    await process.exited;
  });

  it("normalizes standard content and tool updates", () => {
    expect(
      normalizeAcpUpdate({
        content: { text: "hello", type: "text" },
        sessionUpdate: "agent_message_chunk",
      }),
    ).toEqual([{ kind: "assistant", text: "hello" }]);
    expect(
      normalizeAcpUpdate({
        rawInput: { command: "pwd" },
        sessionUpdate: "tool_call",
        status: "pending",
        title: "Shell",
        toolCallId: "call-1",
      }),
    ).toEqual([
      {
        kind: "tool",
        toolCall: {
          id: "call-1",
          rawInput: { command: "pwd" },
          status: "pending",
          title: "Shell",
        },
      },
    ]);
  });

  it("allows bounded workspace reads and refuses paths outside it", async () => {
    const root = await temporaryDirectory();
    const sibling = await temporaryDirectory();
    const file = join(root, "notes.txt");
    const outside = join(sibling, "secret.txt");
    await writeFile(file, "one\ntwo\nthree\n");
    await writeFile(outside, "nope\n");
    const read = acpReadTextFileHandler([root]);
    await expect(read(file, 2, 1)).resolves.toBe("two\n");
    await expect(read(outside)).rejects.toMatchObject({ code: "forbidden" });
  });

  it("refuses invalid UTF-8 as a binary file read", async () => {
    const root = await temporaryDirectory();
    const file = join(root, "binary.dat");
    await writeFile(file, Buffer.from([0xc3, 0x28]));

    await expect(acpReadTextFileHandler([root])(file)).rejects.toMatchObject({
      code: "bad_request",
      message: "ACP cannot read binary files as text",
    });
  });
});

type Scenario =
  | "commands"
  | "background"
  | "close-hang"
  | "long-session"
  | "wait-interruption"
  | "held-interruption"
  | "held-prompt-error"
  | "held-assistant-deadline"
  | "persistent-permission"
  | "permission"
  | "child-permission"
  | "prompt-error"
  | "replay"
  | "usage-interruption"
  | "usage-process-exit"
  | "usage-prompt-error"
  | "usage-held-assistant-error"
  | "usage-success";

async function setup(scenario: Scenario, real: { readonly agent?: string } = {}) {
  const directory = await temporaryDirectory();
  const workspacePath = join(directory, "workspace");
  await mkdir(workspacePath);
  const instanceId = createId("harnessInstance") as HarnessInstanceId;
  const selectedPermissions: string[] = [];
  const prompts: unknown[] = [];
  let notifyHeldAssistantReached: () => void = () => undefined;
  const heldAssistantReached = new Promise<void>((resolve) => {
    notifyHeldAssistantReached = resolve;
  });
  const controls: {
    promptOutcome: string;
    prepare?: (() => void) | undefined;
    duringPrompt?: (() => void | Promise<void>) | undefined;
  } = { promptOutcome: "end_turn" };
  const options: AcpHarnessOptions = {
    capabilities: {
      approvals: true,
      attachments: true,
      interruption: true,
      mcpImageContent: true,
      resume: true,
      steering: false,
      toolCalls: true,
      userInput: true,
    },
    engineLabel: "Test ACP",
    hooks: {
      rewritePromptText: (text) => {
        controls.prepare?.();
        return text;
      },
      classifyError: (error) =>
        error instanceof OpensteerError
          ? error
          : new OpensteerError({
              code: "harness_error",
              message: error instanceof Error ? error.message : "ACP failed",
            }),
      ...(scenario === "usage-held-assistant-error"
        ? {
            holdAssistant: {
              deadlineMs: 500,
              maxCharacters: 2_048,
              settle: () => ({
                discardAssistant: true,
                error: new OpensteerError({
                  code: "harness_error",
                  message: "native end_turn failed",
                }),
                status: "failed" as const,
              }),
            },
          }
        : scenario === "held-assistant-deadline"
          ? {
              holdAssistant: {
                deadlineMs: 500,
                maxCharacters: 2_048,
                settle: () => {
                  notifyHeldAssistantReached();
                  return { status: "pending" as const };
                },
              },
            }
          : scenario === "held-interruption" ||
              scenario === "held-prompt-error" ||
              scenario === "wait-interruption"
            ? {
                holdAssistant: {
                  deadlineMs: 0,
                  maxCharacters: 2_048,
                  settle: () => ({ status: "succeeded" as const }),
                },
              }
            : {}),
      permissionChoices: (request: AcpPermissionRequest) =>
        request.options.map((option) => ({
          hint: option.id === "allow" ? "allow-once" : "reject-once",
          label: option.label,
          optionId: option.id,
        })),
      normalizeUpdate: (update) =>
        (scenario === "background" || scenario === "child-permission") &&
        typeof update === "object" &&
        update !== null &&
        "sessionUpdate" in update &&
        (update.sessionUpdate === "child-started" || update.sessionUpdate === "child-finished")
          ? [
              {
                key: "child",
                kind: "subagent",
                state: update.sessionUpdate === "child-started" ? "started" : "completed",
                sessionReference: "child-session",
              },
            ]
          : undefined,
    },
    launch: ({ context }) => ({
      args: real.agent ? [real.agent] : ["-e", "process.stdin.resume()"],
      cwd: context.workspacePath,
      environment: context.environment,
      executable: process.execPath,
    }),
    policy: {
      accessModeIds: {
        "approval-required": "auto",
        "auto-accept-edits": "auto",
        auto: "auto",
        "full-access": "full",
      },
      cancel:
        scenario === "wait-interruption"
          ? {}
          : { timeoutMs: 100, metadata: { outcome: "cancelled" } },
      clientCapabilities: { elicitation: true, fileSystem: "read-only", terminal: false },
      clientInfo: { name: "opensteer_test", version: "0.0.0" },
      eagerAuthentication: false,
      initializeDeadlineMs: real.agent ? 2_000 : 100,
      model: { type: "set-model" },
      protocolVersion: 1,
      resume: { method: "load", suppressReplay: true },
    },
  };
  let handlers: AcpProtocolHandlers | undefined;
  const createClient = (input: {
    readonly handlers: AcpProtocolHandlers;
    readonly process: SupervisedProcess;
  }): AcpProtocolClient => {
    handlers = input.handlers;
    const client = fakeClient(
      scenario,
      input.handlers,
      (choice) => selectedPermissions.push(choice),
      input.process,
      notifyHeldAssistantReached,
      prompts,
    );
    return {
      ...client,
      prompt: async (...args) => {
        await controls.duringPrompt?.();
        if (controls.promptOutcome === "throw") {
          prompts.push(args[1]);
          throw new Error("prompt failed");
        }
        const result = await client.prompt(...args);
        return controls.promptOutcome === "end_turn"
          ? result
          : { stopReason: controls.promptOutcome };
      },
    };
  };
  const adapter = new AcpHarnessAdapter(
    instanceId,
    options,
    real.agent
      ? {}
      : { createClient: createClient as typeof import("./protocol.js").createAcpProtocolClient },
  );
  const environment = { PATH: process.env.PATH ?? "" };
  const context: HarnessSessionContext = {
    accessMode: "full-access",
    agentTools: {
      tools: ["opensteer_task_read", "plugin_call", "computer_use"],
      toolsRevision: "test-tools-v1",
      instructions: "Host Opensteer instructions",
      skills: ["opensteer:plugins"],
      token: "agent-token",
      url: "https://host/mcp",
    },
    commandEnvironment: {},
    environment,
    environmentId: createId("environment"),
    harnessInstanceId: instanceId,
    history: [],
    historyWindow: { byteCount: 0, hasEarlier: false, itemCount: 0 },
    instructions: undefined,
    personalContext: false,
    personLineage: false,
    machineAccessNotice: "No other computers are reachable.",
    modelSelection: ModelSelectionSchema.parse({
      modelId: "model",
      options: {},
      providerId: "test",
    }),
    platformGuide: "Opensteer guide.",
    providerState: {
      continuationKey: "test-store",
      kind: "ambient",
      providerHomeDirectory: undefined,
      privateStateRoot: directory,
      store: { directory, id: "test-store" },
    },
    signal: new AbortController().signal,
    skills: undefined,
    threadId: createId("thread"),
    threadStateDirectory: join(directory, "thread-state"),
    workspacePath,
    wrapProcessLaunch: (launch) => launch,
    writableRoots: [workspacePath],
  };
  expect(handlers).toBeUndefined();
  return {
    get promptOutcome() {
      return controls.promptOutcome;
    },
    set promptOutcome(value: string) {
      controls.promptOutcome = value;
    },
    get prepare() {
      return controls.prepare;
    },
    set prepare(value: (() => void) | undefined) {
      controls.prepare = value;
    },
    get duringPrompt() {
      return controls.duringPrompt;
    },
    set duringPrompt(value: (() => void | Promise<void>) | undefined) {
      controls.duringPrompt = value;
    },
    update: (sessionId: string, update: unknown) => handlers!.update(sessionId, update),
    adapter,
    context,
    heldAssistantReached,
    selectedPermissions,
    prompts,
    turn(text: string, signal = new AbortController().signal): HarnessRunInput {
      return {
        context: {
          assignment: null,
          threadState: { previousAssignment: null, previousRun: null },
          startedAt: "2026-08-22T00:00:00.000Z",
        },
        environment,
        inputs: [
          {
            author: {
              displayName: "Person",
              kind: "human",
              principalId: "person:test",
              userId: createId("user"),
            },
            content: [{ text, type: "text" }],
            createdAt: new Date().toISOString(),
            kind: "input",
            messageId: createId("message"),
          },
        ],
        reports: { messages: [], omittedCount: 0, throughSequence: null },
        requestedBy: createId("user"),
        runId: createId("run"),
        signal,
      };
    },
  };
}

function fakeClient(
  scenario: Scenario,
  handlers: AcpProtocolHandlers,
  selected: (choice: string) => void,
  process: SupervisedProcess,
  notifyHeldAssistantReached: () => void,
  prompts: unknown[],
): AcpProtocolClient {
  let cancelled: () => void = () => undefined;
  const cancellation = new Promise<void>((resolve) => {
    cancelled = resolve;
  });
  return {
    authenticate: async () => undefined,
    logout: async () => undefined,
    cancel: async () => cancelled(),
    close: () => undefined,
    closeSession: (): Promise<void> =>
      scenario === "close-hang" ? new Promise(() => undefined) : Promise.resolve(),
    initialize: async () => ({
      agentCapabilities: { mcpCapabilities: { http: true } },
      authMethods: [],
      metadata: {},
      protocolVersion: 1,
    }),
    newSession: async (environment) => {
      expect(environment.mcpServers).toEqual([
        {
          name: "opensteer",
          type: "http",
          url: "https://host/mcp",
          headers: [{ name: "Authorization", value: "Bearer agent-token" }],
        },
      ]);
      return { configOptions: [], metadata: {}, sessionId: "new-session" };
    },
    prompt: async (_sessionId, input, _signal, options) => {
      options?.onWritten?.();
      prompts.push(input);
      if (scenario === "wait-interruption") {
        handlers.update("new-session", {
          sessionUpdate: "usage_update",
          usage: { inputTokens: 11, outputTokens: 7, thoughtTokens: 3 },
        });
        handlers.update("new-session", {
          content: { text: "partial reply", type: "text" },
          sessionUpdate: "agent_message_chunk",
        });
        handlers.update("new-session", {
          content: { text: "weighing it", type: "text" },
          sessionUpdate: "agent_thought_chunk",
        });
        notifyHeldAssistantReached();
        await cancellation;
        throw new Error("prompt RPC failed after cancel");
      }
      if (scenario === "held-interruption" || scenario === "held-prompt-error") {
        handlers.update("new-session", {
          sessionUpdate: "usage_update",
          usage: { inputTokens: 11, outputTokens: 7, thoughtTokens: 3 },
        });
        handlers.update("new-session", {
          content: { text: "partial reply", type: "text" },
          sessionUpdate: "agent_message_chunk",
        });
        notifyHeldAssistantReached();
        if (scenario === "held-prompt-error") throw new Error("prompt RPC failed");
        await process.exited;
        throw new Error("ACP process exited");
      }
      if (scenario === "held-assistant-deadline") {
        handlers.update("new-session", {
          content: { text: "The error", type: "text" },
          sessionUpdate: "agent_message_chunk",
        });
        handlers.update("new-session", {
          content: { text: " is fixed.", type: "text" },
          sessionUpdate: "agent_message_chunk",
        });
        return { stopReason: "end_turn" };
      }
      if (scenario === "usage-held-assistant-error") {
        handlers.update("new-session", {
          content: { text: "native provider error", type: "text" },
          sessionUpdate: "agent_message_chunk",
        });
        return {
          stopReason: "end_turn",
          usage: { inputTokens: 11, outputTokens: 7, reasoningTokens: 3 },
        };
      }
      if (scenario.startsWith("usage-")) {
        handlers.update("new-session", {
          sessionUpdate: "usage_update",
          usage: { inputTokens: 11, outputTokens: 7, thoughtTokens: 3 },
        });
        if (scenario === "usage-prompt-error") throw new Error("prompt RPC failed");
        if (scenario === "usage-process-exit") {
          await process.terminate();
          await process.exited;
          throw new Error("ACP process exited");
        }
        if (scenario === "usage-interruption") {
          await process.exited;
          throw new Error("ACP process exited");
        }
        return { stopReason: "end_turn" };
      }
      if (scenario === "commands") {
        handlers.update("new-session", { sessionUpdate: "usage_update", used: 123, size: 2000 });
        handlers.update("new-session", {
          sessionUpdate: "plan",
          entries: [{ content: "Check", status: "pending" }],
        });
        for (const toolCallId of ["a", "b"])
          handlers.update("new-session", {
            sessionUpdate: "tool_call",
            toolCallId,
            kind: "execute",
            rawOutput: { stdout: toolCallId },
          });
        handlers.update("new-session", {
          sessionUpdate: "tool_call_update",
          toolCallId: "b",
          status: "completed",
          rawOutput: { exit_code: 3 },
        });
        setTimeout(
          () =>
            handlers.update("new-session", {
              sessionUpdate: "tool_call_update",
              toolCallId: "a",
              status: "completed",
              rawOutput: { stdout: "done", exitCode: 0 },
            }),
          20,
        );
        return { stopReason: "end_turn" };
      }
      if (scenario === "background") {
        if (prompts.length === 1) {
          handlers.update("new-session", { sessionUpdate: "child-started" });
          setTimeout(() => handlers.update("new-session", { sessionUpdate: "child-finished" }), 10);
        }
        return { stopReason: "end_turn" };
      }
      if (scenario === "prompt-error") {
        handlers.update("new-session", {
          content: { text: "streamed", type: "text" },
          sessionUpdate: "agent_message_chunk",
        });
        handlers.update("new-session", {
          content: { text: "weighing it", type: "text" },
          sessionUpdate: "agent_thought_chunk",
        });
        throw new Error("prompt RPC failed");
      }
      if (
        scenario === "permission" ||
        scenario === "persistent-permission" ||
        scenario === "child-permission"
      ) {
        if (scenario === "child-permission")
          handlers.update("new-session", { sessionUpdate: "child-started" });
        const choice = await handlers.permission(
          {
            options: [
              {
                id: "allow",
                kind: scenario === "persistent-permission" ? "allow_always" : "allow_once",
                label: "Allow",
              },
              { id: "reject", kind: "reject_once", label: "Reject" },
            ],
            sessionId: scenario === "child-permission" ? "child-session" : "new-session",
            toolCall: { id: "call-1", rawInput: { command: "pwd" }, title: "Run command" },
          },
          new AbortController().signal,
        );
        if (choice) selected(choice);
        if (scenario === "child-permission")
          handlers.update("new-session", { sessionUpdate: "child-finished" });
      }
      handlers.update("native-session", {
        content: { text: "live answer", type: "text" },
        sessionUpdate: "agent_message_chunk",
      });
      return { stopReason: "end_turn" };
    },
    resumeSession: async (reference, environment) => {
      expect(environment.mcpServers).toEqual([
        {
          name: "opensteer",
          type: "http",
          url: "https://host/mcp",
          headers: [{ name: "Authorization", value: "Bearer agent-token" }],
        },
      ]);
      handlers.update(reference, {
        content: { text: "historical answer", type: "text" },
        sessionUpdate: "agent_message_chunk",
      });
      return { configOptions: [], metadata: {}, sessionId: reference };
    },
    setConfigOption: async () => [],
    setMode: async () => undefined,
    setModel: async () => undefined,
    version: 1,
  };
}

it("scrubs proxy credentials from an ACP prompt failure", async () => {
  const fixture = await setup("replay");
  const proxy = "http://alice:p@ss-word@proxy.invalid:8080";
  fixture.duringPrompt = () => {
    throw new Error(`Connection failed via ${proxy}; password p@ss-word`);
  };
  const environment = { ...fixture.context.environment, HTTPS_PROXY: proxy };
  try {
    const session = await fixture.adapter.startSession({ ...fixture.context, environment });
    const observer = observe(session.events);
    await session.execute({ ...fixture.turn("Hello"), environment });
    await session.stop();
    await observer.done;
    expect(observer.events.find((event) => event.type === "run.failed")?.data.message).toBe(
      "Connection failed via http://[REDACTED]@proxy.invalid:8080; password [REDACTED]",
    );
  } finally {
    await fixture.adapter.close();
  }
});

function observe(events: AsyncIterable<HarnessEvent>) {
  const collected: HarnessEvent[] = [];
  const done = (async () => {
    for await (const event of events) collected.push(event);
  })();
  return { done, events: collected };
}

function expectUsageBeforeTerminal(
  events: readonly HarnessEvent[],
  terminal: "run.completed" | "run.failed" | "run.interrupted",
): void {
  const usage = events
    .map((event, index) => ({ event, index }))
    .filter(({ event }) => event.type === "run.usage");
  expect(usage).toHaveLength(1);
  expect(usage[0]?.event).toMatchObject({
    data: { inputTokens: 11, outputTokens: 7, reasoningTokens: 3 },
    type: "run.usage",
  });
  expect(usage[0]?.index).toBeLessThan(events.findIndex((event) => event.type === terminal));
}

/** The live delta is what the person saw; the message is what outlives the terminal event. */
function expectAssistantBeforeTerminal(
  events: readonly HarnessEvent[],
  text: string,
  terminal: "run.failed" | "run.interrupted",
): void {
  const end = events.findIndex((event) => event.type === terminal);
  const delta = events.findIndex(
    (event) => event.type === "assistant.delta" && event.data.text === text,
  );
  expect(delta).toBeGreaterThan(-1);
  expect(delta).toBeLessThan(end);
  const saved = events.flatMap((event, index) =>
    event.type === "assistant.message" ? [{ event, index }] : [],
  );
  expect(saved).toHaveLength(1);
  expect(saved[0]?.event.data.content).toEqual([{ text, type: "text" }]);
  expect(saved[0]?.index).toBeLessThan(end);
}

function expectReasoningBeforeTerminal(
  events: readonly HarnessEvent[],
  text: string,
  terminal: "run.failed" | "run.interrupted",
): void {
  const saved = events.findIndex(
    (event) => event.type === "reasoning.completed" && event.data.text === text,
  );
  expect(saved).toBeGreaterThan(-1);
  expect(saved).toBeLessThan(events.findIndex((event) => event.type === terminal));
}

async function withinDeadline<T>(operation: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** A real ACP agent whose every turn streams about 220 KiB of reply. */
async function longSessionAgent(): Promise<string> {
  const directory = await temporaryDirectory();
  const agent = join(directory, "agent.mjs");
  await writeFile(
    agent,
    `
import { createInterface } from "node:readline";
const sessionId = "long-session";
const send = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
const chunk = "x".repeat(1_024);
createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === "initialize") {
    send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } });
  } else if (message.method === "session/new") {
    send({ jsonrpc: "2.0", id: message.id, result: { sessionId, configOptions: [] } });
  } else if (message.method === "session/prompt") {
    for (let index = 0; index < 200; index += 1) {
      send({ jsonrpc: "2.0", method: "session/update", params: {
        sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: chunk } }
      }});
    }
    send({ jsonrpc: "2.0", id: message.id, result: { stopReason: "end_turn" } });
  } else if (message.id !== undefined) {
    send({ jsonrpc: "2.0", id: message.id, result: {} });
  }
});
`,
  );
  return agent;
}

async function expectTerminal(
  events: readonly HarnessEvent[],
  terminal: "run.completed" | "run.failed" | "run.interrupted",
): Promise<void> {
  await vi.waitFor(() => {
    expect(events.some((event) => event.type === terminal)).toBe(true);
  });
}

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "opensteer-acp-"));
  directories.push(directory);
  return directory;
}

it("delivers distinct plugin and loose skill identities through ACP for Grok and Antigravity", async () => {
  const fixture = await setup("replay");
  const skills = await collisionSkills(fixture.context.workspacePath);
  const session = await fixture.adapter.startSession({ ...fixture.context, skills });
  await session.execute(fixture.turn("Use alpha:review, beta:review and review."));
  await session.stop();
  const payload = JSON.stringify(fixture.prompts);
  for (const skill of skills.skills) {
    expect(payload).toContain(`${skill.fullName} workflow`);
    expect(payload).toContain(skill.path);
  }
  await fixture.adapter.close();
});

it("retains ACP tool-result image content", async () => {
  const f = await setup("replay");
  const session = await f.adapter.startSession({
    ...f.context,
    imageStore: createToolImageStore(f.context.threadStateDirectory),
  });
  const events: HarnessEvent[] = [];
  const consume = (async () => {
    for await (const event of session.events) events.push(event);
  })();
  f.duringPrompt = () => {
    f.update("new-session", {
      sessionUpdate: "tool_call",
      toolCallId: "image-1",
      name: "probe",
      status: "in_progress",
    });
    f.update("new-session", {
      sessionUpdate: "tool_call_update",
      toolCallId: "image-1",
      status: "completed",
      rawOutput: "Image ready",
      content: [
        {
          type: "content",
          content: { type: "image", mimeType: "image/png", data: "iVBORw0KGgoA" },
        },
      ],
    });
  };
  try {
    await session.execute(f.turn("Show an image"));
    await session.stop();
    await consume;
    expect(events.find((e) => e.type === "tool.completed")).toMatchObject({
      data: {
        output: { images: [{ mediaType: "image/png", path: expect.stringMatching(/\.png$/) }] },
      },
    });
    expect(JSON.stringify(events)).not.toContain("iVBORw0KGgoA");
  } finally {
    await session.stop();
    await f.adapter.close();
  }
});

it("starts and finishes each ACP tool call once, whatever the engine resends", async () => {
  const f = await setup("replay");
  const session = await f.adapter.startSession(f.context);
  const observed = observe(session.events);
  const command = `ls -la ${"/a/very/long/path ".repeat(30)}`;
  f.duringPrompt = () => {
    f.update("new-session", {
      sessionUpdate: "tool_call",
      toolCallId: "s:1",
      kind: "execute",
      title: command,
      rawInput: { command_line: command },
      status: "in_progress",
    });
    f.update("new-session", {
      sessionUpdate: "tool_call",
      toolCallId: "call_1",
      kind: "read",
      title: "Running view_file",
      rawInput: { absolute_path: "/a/b.md" },
      status: "in_progress",
    });
    f.update("new-session", {
      sessionUpdate: "tool_call",
      toolCallId: "s:2",
      kind: "other",
      title: "opensteer_opensteer_task_read",
      _meta: { mcp: { server: "opensteer", tool: "opensteer_task_read" }, is_mcp_tool_call: true },
      status: "in_progress",
    });
    f.update("new-session", {
      sessionUpdate: "tool_call_update",
      toolCallId: "s:1",
      status: "completed",
      rawOutput: "ok",
    });
    // Antigravity fails every open call on an unrelated step error, then announces them again.
    for (const id of ["call_1", "s:2"])
      f.update("new-session", {
        sessionUpdate: "tool_call_update",
        toolCallId: id,
        status: "failed",
      });
    for (const id of ["s:1", "call_1", "s:2"]) {
      f.update("new-session", {
        sessionUpdate: "tool_call",
        toolCallId: id,
        title: "Running view_file",
        status: "in_progress",
      });
      f.update("new-session", {
        sessionUpdate: "tool_call_update",
        toolCallId: id,
        status: "completed",
      });
    }
    f.update("new-session", { sessionUpdate: "tool_call_update", status: "completed" });
    f.update("new-session", {
      sessionUpdate: "tool_call_update",
      toolCallId: "s:3",
      status: "completed",
      rawOutput: "done",
    });
  };
  await session.execute(f.turn("first"));
  f.duringPrompt = () => {
    // A call an earlier Run announced stays that Run's.
    f.update("new-session", {
      sessionUpdate: "tool_call_update",
      toolCallId: "s:1",
      status: "completed",
    });
    f.update("new-session", {
      sessionUpdate: "tool_call",
      toolCallId: "s:4",
      kind: "edit",
      title: "Running write_to_file",
      status: "in_progress",
    });
  };
  await session.execute(f.turn("second"));
  await session.stop();
  await observed.done;
  const lifecycle = observed.events.flatMap((event) =>
    event.type === "tool.started"
      ? [["started", event.data.callId, `${event.data.tool.namespace}/${event.data.tool.name}`]]
      : event.type === "tool.completed"
        ? [["completed", event.data.callId, event.data.isError]]
        : event.type === "run.completed"
          ? [["run"]]
          : [],
  );
  expect(lifecycle).toEqual([
    ["started", "s:1", "acp/execute"],
    ["started", "call_1", "acp/read"],
    ["started", "s:2", "opensteer/opensteer_task_read"],
    ["completed", "s:1", false],
    ["completed", "call_1", true],
    ["completed", "s:2", true],
    ["started", "s:3", "acp/other"],
    ["completed", "s:3", false],
    ["run"],
    ["started", "s:4", "acp/edit"],
    ["run"],
  ]);
  await f.adapter.close();
});

it("holds tool.started for an Opensteer tool_call proxy until rawInput arrives and unwraps the inner tool", async () => {
  const f = await setup("replay");
  const session = await f.adapter.startSession(f.context);
  const observed = observe(session.events);
  f.duringPrompt = () => {
    // Initial frame has no rawInput yet: adapter should wait before emitting tool.started.
    f.update("new-session", {
      sessionUpdate: "tool_call",
      toolCallId: "proxy:1",
      kind: "other",
      title: "opensteer_tool_call",
      _meta: { mcp: { server: "opensteer", tool: "tool_call" }, is_mcp_tool_call: true },
      status: "in_progress",
    });
    // Subsequent update delivers Antigravity's stringified Arguments wrapper.
    f.update("new-session", {
      sessionUpdate: "tool_call_update",
      toolCallId: "proxy:1",
      rawInput: {
        Arguments: JSON.stringify({
          name: "opensteer_automation_list",
          arguments: { limit: 5, toolSummary: "List automations" },
        }),
      },
      status: "in_progress",
    });
    f.update("new-session", {
      sessionUpdate: "tool_call_update",
      toolCallId: "proxy:1",
      status: "completed",
      rawOutput: '{"automations":[]}',
    });
  };
  await session.execute(f.turn("proxy test"));
  await session.stop();
  await observed.done;
  const started = observed.events.filter((event) => event.type === "tool.started");
  expect(started).toHaveLength(1);
  expect(started[0]?.data).toMatchObject({
    callId: "proxy:1",
    tool: { namespace: "opensteer", name: "opensteer_automation_list" },
    arguments: { limit: 5 },
  });
  const completed = observed.events.filter((event) => event.type === "tool.completed");
  expect(completed).toHaveLength(1);
  expect(completed[0]?.data).toMatchObject({ callId: "proxy:1", isError: false });
  await f.adapter.close();
});

it("flushes a held Opensteer tool_call proxy start before ending a turn when no rawInput arrives", async () => {
  const f = await setup("replay");
  const session = await f.adapter.startSession(f.context);
  const observed = observe(session.events);
  f.duringPrompt = () => {
    f.update("new-session", {
      sessionUpdate: "tool_call",
      toolCallId: "proxy:interrupted",
      kind: "other",
      title: "opensteer_tool_call",
      _meta: { mcp: { server: "opensteer", tool: "tool_call" }, is_mcp_tool_call: true },
      status: "in_progress",
    });
  };
  await session.execute(f.turn("interrupted proxy"));
  await session.stop();
  await observed.done;
  const started = observed.events.filter((event) => event.type === "tool.started");
  expect(started).toHaveLength(1);
  expect(started[0]?.data).toMatchObject({
    callId: "proxy:interrupted",
    tool: { namespace: "opensteer", name: "tool_call" },
  });
  await f.adapter.close();
});

describe("ACP prompt steering, outcome inspection, and permission disposition", () => {
  it("steers a running turn with a follow-up session/prompt and ignores the superseded prompt response", async () => {
    const f = await setup("replay");
    const firstPrompt = new Deferred<{ readonly stopReason: string }>();
    const secondPrompt = new Deferred<{ readonly stopReason: string }>();
    const receivedPrompts: (readonly AcpPromptBlock[])[] = [];
    let handlers: AcpProtocolHandlers | undefined;
    const adapter = new AcpHarnessAdapter(
      f.context.harnessInstanceId,
      {
        capabilities: {
          approvals: true,
          attachments: true,
          interruption: true,
          mcpImageContent: false,
          resume: true,
          steering: true,
          toolCalls: true,
          userInput: true,
        },
        engineLabel: "Steerable ACP",
        hooks: {
          classifyError: (error) =>
            error instanceof OpensteerError
              ? error
              : new OpensteerError({ code: "harness_error", message: String(error) }),
          permissionChoices: () => [],
        },
        launch: ({ context }) => ({
          args: ["-e", "process.stdin.resume()"],
          cwd: context.workspacePath,
          environment: context.environment,
          executable: process.execPath,
        }),
        policy: {
          accessModeIds: {
            "approval-required": "default",
            "auto-accept-edits": "default",
            auto: "auto",
            "full-access": "default",
          },
          clientCapabilities: { elicitation: true, fileSystem: "read-only", terminal: false },
          clientInfo: { name: "opensteer_test", version: "0.0.0" },
          eagerAuthentication: false,
          initializeDeadlineMs: 100,
          model: { type: "set-model" },
          protocolVersion: 1,
          resume: { method: "resume", suppressReplay: false },
          steering: "prompt",
        },
      },
      {
        createClient: ((input: { readonly handlers: AcpProtocolHandlers }) => {
          handlers = input.handlers;
          const base = fakeClient(
            "replay",
            input.handlers,
            () => undefined,
            {
              child: {} as SupervisedProcess["child"],
              exited: new Promise(() => undefined),
              stderr: (async function* () {})(),
              stdout: (async function* () {})(),
              terminate: async () => undefined,
            },
            () => undefined,
            [],
          );
          return {
            ...base,
            prompt: async (_sessionId, blocks, _signal, promptOptions) => {
              receivedPrompts.push(blocks);
              promptOptions?.onWritten?.();
              return receivedPrompts.length === 1 ? firstPrompt.promise : secondPrompt.promise;
            },
          };
        }) as typeof import("./protocol.js").createAcpProtocolClient,
      },
    );

    const nonSteerable = await f.adapter.startSession(f.context);
    expect(nonSteerable.steer).toBeUndefined();
    await nonSteerable.stop();

    const session = await adapter.startSession(f.context);
    expect(session.steer).toBeTypeOf("function");
    const observed = observe(session.events);
    const execution = session.execute(f.turn("initial prompt"));
    await vi.waitFor(() => {
      expect(receivedPrompts).toHaveLength(1);
    });

    const followUpMessageId = createId("message");
    await expect(
      session.steer!({
        input: {
          author: {
            displayName: "Person",
            kind: "human",
            principalId: "person:test",
            userId: createId("user"),
          },
          content: [{ text: "change direction now", type: "text" }],
          createdAt: new Date().toISOString(),
          kind: "input",
          messageId: followUpMessageId,
        },
      }),
    ).resolves.toBeUndefined();
    expect(receivedPrompts).toHaveLength(2);
    expect(receivedPrompts[1]).toEqual([
      { text: expect.stringContaining("change direction now"), type: "text" },
    ]);

    // Superseded initial prompt settling must NOT finish the Run.
    firstPrompt.resolve({ stopReason: "cancelled" });
    await Promise.resolve();
    await Promise.resolve();
    expect(observed.events.some((event) => event.type === "run.completed")).toBe(false);

    handlers!.update("new-session", {
      content: { text: "steered reply", type: "text" },
      sessionUpdate: "agent_message_chunk",
    });
    secondPrompt.resolve({ stopReason: "end_turn" });
    await execution;
    await session.stop();
    await observed.done;
    await adapter.close();
    await f.adapter.close();

    // Runner emits `message.injected` as soon as `steer()` resolves, so the session must not duplicate it.
    expect(observed.events.some((event) => event.type === "message.injected")).toBe(false);
    expect(observed.events.some((event) => event.type === "run.completed")).toBe(true);
    expect(observed.events.find((event) => event.type === "assistant.message")).toMatchObject({
      data: { content: [{ text: "steered reply", type: "text" }] },
    });
  });

  it("keeps the original prompt alive if a steering prompt RPC is rejected while the original is still pending", async () => {
    const f = await setup("replay");
    const firstPrompt = new Deferred<{ readonly stopReason: string }>();
    const secondPrompt = Promise.withResolvers<{ readonly stopReason: string }>();
    let handlers: AcpProtocolHandlers | undefined;
    let promptCalls = 0;
    const adapter = new AcpHarnessAdapter(
      f.context.harnessInstanceId,
      {
        capabilities: {
          approvals: true,
          attachments: true,
          interruption: true,
          mcpImageContent: false,
          resume: true,
          steering: true,
          toolCalls: true,
          userInput: true,
        },
        engineLabel: "Steerable ACP",
        hooks: {
          classifyError: (error) =>
            error instanceof OpensteerError
              ? error
              : new OpensteerError({ code: "harness_error", message: String(error) }),
          permissionChoices: () => [],
        },
        launch: ({ context }) => ({
          args: ["-e", "process.stdin.resume()"],
          cwd: context.workspacePath,
          environment: context.environment,
          executable: process.execPath,
        }),
        policy: {
          accessModeIds: {
            "approval-required": "default",
            "auto-accept-edits": "default",
            auto: "auto",
            "full-access": "default",
          },
          clientCapabilities: { elicitation: true, fileSystem: "read-only", terminal: false },
          clientInfo: { name: "opensteer_test", version: "0.0.0" },
          eagerAuthentication: false,
          initializeDeadlineMs: 100,
          model: { type: "set-model" },
          protocolVersion: 1,
          resume: { method: "resume", suppressReplay: false },
          steering: "prompt",
        },
      },
      {
        createClient: ((input: { readonly handlers: AcpProtocolHandlers }) => {
          handlers = input.handlers;
          const base = fakeClient(
            "replay",
            input.handlers,
            () => undefined,
            {
              child: {} as SupervisedProcess["child"],
              exited: new Promise(() => undefined),
              stderr: (async function* () {})(),
              stdout: (async function* () {})(),
              terminate: async () => undefined,
            },
            () => undefined,
            [],
          );
          return {
            ...base,
            prompt: async () => {
              promptCalls += 1;
              return promptCalls === 1 ? firstPrompt.promise : secondPrompt.promise;
            },
          };
        }) as typeof import("./protocol.js").createAcpProtocolClient,
      },
    );

    const session = await adapter.startSession(f.context);
    const observed = observe(session.events);
    const execution = session.execute(f.turn("initial prompt"));
    await vi.waitFor(() => {
      expect(promptCalls).toBe(1);
    });

    const steerCall = session.steer!({
      input: {
        author: {
          displayName: "Person",
          kind: "human",
          principalId: "person:test",
          userId: createId("user"),
        },
        content: [{ text: "rejected steer", type: "text" }],
        createdAt: new Date().toISOString(),
        kind: "input",
        messageId: createId("message"),
      },
    });
    await vi.waitFor(() => {
      expect(promptCalls).toBe(2);
    });

    // Provider rejects the steering RPC as busy while the first prompt is still pending:
    // steer() must reject so the Runner does not emit message.injected and the Host re-queues it,
    // while the original prompt stays alive and completes the Run.
    secondPrompt.reject(RequestError.invalidRequest(undefined, "busy"));
    await expect(steerCall).rejects.toMatchObject({
      code: "conflict",
      message: expect.stringContaining("busy"),
    });
    expect(observed.events.some((event) => event.type === "run.failed")).toBe(false);

    handlers!.update("new-session", {
      content: { text: "original reply", type: "text" },
      sessionUpdate: "agent_message_chunk",
    });
    firstPrompt.resolve({ stopReason: "end_turn" });
    await execution;
    await session.stop();
    await observed.done;
    await adapter.close();
    await f.adapter.close();

    expect(observed.events.some((event) => event.type === "run.failed")).toBe(false);
    expect(observed.events.some((event) => event.type === "run.completed")).toBe(true);
    expect(observed.events.find((event) => event.type === "assistant.message")).toMatchObject({
      data: { content: [{ text: "original reply", type: "text" }] },
    });
  });

  it("fails the Run if an already-admitted steering prompt fails later during execution", async () => {
    const f = await setup("replay");
    const firstPrompt = new Deferred<{ readonly stopReason: string }>();
    const secondPrompt = Promise.withResolvers<{ readonly stopReason: string }>();
    let promptCalls = 0;
    const adapter = new AcpHarnessAdapter(
      f.context.harnessInstanceId,
      {
        capabilities: {
          approvals: true,
          attachments: true,
          interruption: true,
          mcpImageContent: false,
          resume: true,
          steering: true,
          toolCalls: true,
          userInput: true,
        },
        engineLabel: "Steerable ACP",
        hooks: {
          classifyError: (error) =>
            error instanceof OpensteerError
              ? error
              : new OpensteerError({ code: "harness_error", message: String(error) }),
          permissionChoices: () => [],
        },
        launch: ({ context }) => ({
          args: ["-e", "process.stdin.resume()"],
          cwd: context.workspacePath,
          environment: context.environment,
          executable: process.execPath,
        }),
        policy: {
          accessModeIds: {
            "approval-required": "default",
            "auto-accept-edits": "default",
            auto: "auto",
            "full-access": "default",
          },
          clientCapabilities: { elicitation: true, fileSystem: "read-only", terminal: false },
          clientInfo: { name: "opensteer_test", version: "0.0.0" },
          eagerAuthentication: false,
          initializeDeadlineMs: 100,
          model: { type: "set-model" },
          protocolVersion: 1,
          resume: { method: "resume", suppressReplay: false },
          steering: "prompt",
        },
      },
      {
        createClient: ((input: { readonly handlers: AcpProtocolHandlers }) => {
          const base = fakeClient(
            "replay",
            input.handlers,
            () => undefined,
            {
              child: {} as SupervisedProcess["child"],
              exited: new Promise(() => undefined),
              stderr: (async function* () {})(),
              stdout: (async function* () {})(),
              terminate: async () => undefined,
            },
            () => undefined,
            [],
          );
          return {
            ...base,
            prompt: async (_sessionId, _blocks, _signal, promptOptions) => {
              promptCalls += 1;
              promptOptions?.onWritten?.();
              return promptCalls === 1 ? firstPrompt.promise : secondPrompt.promise;
            },
          };
        }) as typeof import("./protocol.js").createAcpProtocolClient,
      },
    );

    const session = await adapter.startSession(f.context);
    const observed = observe(session.events);
    const execution = session.execute(f.turn("initial prompt"));
    await vi.waitFor(() => {
      expect(promptCalls).toBe(1);
    });

    await expect(
      session.steer!({
        input: {
          author: {
            displayName: "Person",
            kind: "human",
            principalId: "person:test",
            userId: createId("user"),
          },
          content: [{ text: "accepted steer", type: "text" }],
          createdAt: new Date().toISOString(),
          kind: "input",
          messageId: createId("message"),
        },
      }),
    ).resolves.toBeUndefined();
    // Steer remained pending on the wire; a later execution error must surface as run.failed,
    // never silently vanish.
    secondPrompt.reject(new Error("upstream failure"));
    await execution;
    await session.stop();
    await observed.done;
    await adapter.close();
    await f.adapter.close();

    expect(observed.events.some((event) => event.type === "message.injected")).toBe(false);
    expect(observed.events.find((event) => event.type === "run.failed")).toMatchObject({
      data: { code: "harness_error", message: expect.stringContaining("upstream failure") },
    });
  });

  it("finishes as interrupted if Stop arrives while watchPromptOutcome is awaiting", async () => {
    const f = await setup("replay");
    const outcomeStarted = new Deferred<void>();
    const releaseOutcome = new Deferred<void>();
    const adapter = new AcpHarnessAdapter(
      f.context.harnessInstanceId,
      {
        capabilities: {
          approvals: true,
          attachments: true,
          interruption: true,
          mcpImageContent: false,
          resume: true,
          steering: false,
          toolCalls: true,
          userInput: true,
        },
        engineLabel: "Outcome ACP",
        hooks: {
          classifyError: (error) =>
            error instanceof OpensteerError
              ? error
              : new OpensteerError({ code: "harness_error", message: String(error) }),
          permissionChoices: () => [],
          watchPromptOutcome: async () => async () => {
            outcomeStarted.resolve();
            await releaseOutcome.promise;
            return {
              error: new OpensteerError({
                code: harnessSessionBrokenFailureCode,
                message: "Should not fail after Stop",
                retryable: true,
              }),
            };
          },
        },
        launch: ({ context }) => ({
          args: ["-e", "process.stdin.resume()"],
          cwd: context.workspacePath,
          environment: context.environment,
          executable: process.execPath,
        }),
        policy: {
          accessModeIds: {
            "approval-required": "default",
            "auto-accept-edits": "default",
            auto: "auto",
            "full-access": "default",
          },
          clientCapabilities: { elicitation: true, fileSystem: "read-only", terminal: false },
          clientInfo: { name: "opensteer_test", version: "0.0.0" },
          eagerAuthentication: false,
          initializeDeadlineMs: 100,
          model: { type: "set-model" },
          protocolVersion: 1,
          resume: { method: "resume", suppressReplay: false },
        },
      },
      {
        createClient: ((input: { readonly handlers: AcpProtocolHandlers }) => {
          const base = fakeClient(
            "replay",
            input.handlers,
            () => undefined,
            {
              child: {} as SupervisedProcess["child"],
              exited: new Promise(() => undefined),
              stderr: (async function* () {})(),
              stdout: (async function* () {})(),
              terminate: async () => undefined,
            },
            () => undefined,
            [],
          );
          return {
            ...base,
            prompt: async () => ({ stopReason: "end_turn" }),
          };
        }) as typeof import("./protocol.js").createAcpProtocolClient,
      },
    );

    const session = await adapter.startSession(f.context);
    const observed = observe(session.events);
    const abort = new AbortController();
    const execution = session.execute(f.turn("run", abort.signal));
    await outcomeStarted.promise;
    abort.abort();
    releaseOutcome.resolve();
    await execution;
    await session.stop();
    await observed.done;
    await adapter.close();
    await f.adapter.close();

    expect(observed.events.some((event) => event.type === "run.failed")).toBe(false);
    expect(observed.events.some((event) => event.type === "run.interrupted")).toBe(true);
  });

  it("surfaces hidden watchPromptOutcome failures, drops echoed assistant text, and disables reuse", async () => {
    const f = await setup("replay");
    const adapter = new AcpHarnessAdapter(
      f.context.harnessInstanceId,
      {
        capabilities: {
          approvals: true,
          attachments: true,
          interruption: true,
          mcpImageContent: false,
          resume: true,
          steering: false,
          toolCalls: true,
          userInput: true,
        },
        engineLabel: "Outcome ACP",
        hooks: {
          classifyError: (error) =>
            error instanceof OpensteerError
              ? error
              : new OpensteerError({ code: "harness_error", message: String(error) }),
          holdAssistant: {
            deadlineMs: 0,
            maxCharacters: 2_048,
            settle: () => ({ status: "succeeded" }),
          },
          permissionChoices: () => [],
          watchPromptOutcome: async () => async () => ({
            discardAssistant: true,
            error: new OpensteerError({
              code: harnessSessionBrokenFailureCode,
              message: "Saved conversation is corrupted",
              retryable: true,
            }),
          }),
        },
        launch: ({ context }) => ({
          args: ["-e", "process.stdin.resume()"],
          cwd: context.workspacePath,
          environment: context.environment,
          executable: process.execPath,
        }),
        policy: {
          accessModeIds: {
            "approval-required": "default",
            "auto-accept-edits": "default",
            auto: "auto",
            "full-access": "default",
          },
          clientCapabilities: { elicitation: true, fileSystem: "read-only", terminal: false },
          clientInfo: { name: "opensteer_test", version: "0.0.0" },
          eagerAuthentication: false,
          initializeDeadlineMs: 100,
          model: { type: "set-model" },
          protocolVersion: 1,
          resume: { method: "resume", suppressReplay: false },
        },
      },
      {
        createClient: ((input: { readonly handlers: AcpProtocolHandlers }) => {
          const base = fakeClient(
            "replay",
            input.handlers,
            () => undefined,
            {
              child: {} as SupervisedProcess["child"],
              exited: new Promise(() => undefined),
              stderr: (async function* () {})(),
              stdout: (async function* () {})(),
              terminate: async () => undefined,
            },
            () => undefined,
            [],
          );
          return {
            ...base,
            prompt: async () => {
              input.handlers.update("new-session", {
                content: {
                  text: "messages.1.content.0.thinking.signature: Field required",
                  type: "text",
                },
                sessionUpdate: "agent_message_chunk",
              });
              return { stopReason: "end_turn" };
            },
          };
        }) as typeof import("./protocol.js").createAcpProtocolClient,
      },
    );

    const session = await adapter.startSession(f.context);
    const observed = observe(session.events);
    await session.execute(f.turn("continue"));
    expect(await session.releaseForReuse!()).toBe(false);
    await session.stop();
    await observed.done;
    await adapter.close();
    await f.adapter.close();

    expect(observed.events.some((event) => event.type === "assistant.message")).toBe(false);
    expect(observed.events.find((event) => event.type === "run.failed")).toMatchObject({
      data: {
        code: harnessSessionBrokenFailureCode,
        message: "Saved conversation is corrupted",
        retryable: true,
      },
    });
  });

  it("classifies definite ACP session/load JSON-RPC rejections as harness_session_broken while keeping auth and transport errors as harness_error", async () => {
    const f = await setup("replay");
    const makeAdapter = (resumeError: unknown) =>
      new AcpHarnessAdapter(
        f.context.harnessInstanceId,
        {
          capabilities: {
            approvals: true,
            attachments: true,
            interruption: true,
            mcpImageContent: false,
            resume: true,
            steering: false,
            toolCalls: true,
            userInput: true,
          },
          engineLabel: "Resume ACP",
          hooks: {
            classifyError: (error) =>
              error instanceof OpensteerError
                ? error
                : new OpensteerError({
                    code: "harness_error",
                    message:
                      error && typeof error === "object" && "message" in error
                        ? String((error as { message: unknown }).message)
                        : String(error),
                  }),
            permissionChoices: () => [],
          },
          launch: ({ context }) => ({
            args: ["-e", "process.stdin.resume()"],
            cwd: context.workspacePath,
            environment: context.environment,
            executable: process.execPath,
          }),
          policy: {
            accessModeIds: {
              "approval-required": "default",
              "auto-accept-edits": "default",
              auto: "auto",
              "full-access": "default",
            },
            clientCapabilities: { elicitation: true, fileSystem: "read-only", terminal: false },
            clientInfo: { name: "opensteer_test", version: "0.0.0" },
            eagerAuthentication: false,
            initializeDeadlineMs: 100,
            model: { type: "set-model" },
            protocolVersion: 1,
            resume: { method: "load", suppressReplay: true },
          },
        },
        {
          createClient: ((input: { readonly handlers: AcpProtocolHandlers }) => {
            const base = fakeClient(
              "replay",
              input.handlers,
              () => undefined,
              {
                child: {} as SupervisedProcess["child"],
                exited: new Promise(() => undefined),
                stderr: (async function* () {})(),
                stdout: (async function* () {})(),
                terminate: async () => undefined,
              },
              () => undefined,
              [],
            );
            return {
              ...base,
              resumeSession: async () => {
                throw resumeError;
              },
            };
          }) as typeof import("./protocol.js").createAcpProtocolClient,
        },
      );

    const missingAdapter = makeAdapter({ code: -32602, message: "session not found" });
    await expect(missingAdapter.resumeSession("missing-session", f.context)).rejects.toMatchObject({
      code: harnessSessionBrokenFailureCode,
      message: "session not found",
      retryable: true,
    });
    await missingAdapter.close();

    const authAdapter = makeAdapter({ code: -32000, message: "Authentication required" });
    await expect(authAdapter.resumeSession("missing-session", f.context)).rejects.toMatchObject({
      code: "harness_error",
      message: "Authentication required",
    });
    await authAdapter.close();

    const transportAdapter = makeAdapter(new Error("ACP process exited unexpectedly"));
    await expect(
      transportAdapter.resumeSession("missing-session", f.context),
    ).rejects.toMatchObject({
      code: "harness_error",
      message: "ACP process exited unexpectedly",
    });
    await transportAdapter.close();
    await f.adapter.close();
  });

  it.each([
    { source: "hook", toolCall: { id: "call-1", title: "Run command" } },
    {
      source: "MCP metadata",
      toolCall: { id: "call-2", meta: { mcp: { server: "opensteer", tool: "plugin_call" } } },
    },
    {
      source: "MCP dispatch",
      toolCall: { id: "call-3", rawInput: { ServerName: "opensteer", ToolName: "computer_use" } },
    },
  ])(
    "auto-answers a permission from $source without a second user request",
    async ({ source, toolCall }) => {
      const f = await setup("permission");
      const chosen: (string | null)[] = [];
      const adapter = new AcpHarnessAdapter(
        f.context.harnessInstanceId,
        {
          capabilities: {
            approvals: true,
            attachments: true,
            interruption: true,
            mcpImageContent: false,
            resume: true,
            steering: false,
            toolCalls: true,
            userInput: true,
          },
          engineLabel: "Policy ACP",
          hooks: {
            classifyError: (error) =>
              error instanceof OpensteerError
                ? error
                : new OpensteerError({ code: "harness_error", message: String(error) }),
            permissionChoices: () => [],
            permissionDisposition: () => (source === "hook" ? "allow" : "ask"),
          },
          launch: ({ context }) => ({
            args: ["-e", "process.stdin.resume()"],
            cwd: context.workspacePath,
            environment: context.environment,
            executable: process.execPath,
          }),
          policy: {
            accessModeIds: {
              "approval-required": "default",
              "auto-accept-edits": "default",
              auto: "auto",
              "full-access": "default",
            },
            clientCapabilities: { elicitation: true, fileSystem: "read-only", terminal: false },
            clientInfo: { name: "opensteer_test", version: "0.0.0" },
            eagerAuthentication: false,
            initializeDeadlineMs: 100,
            model: { type: "set-model" },
            protocolVersion: 1,
            resume: { method: "resume", suppressReplay: false },
          },
        },
        {
          createClient: ((input: { readonly handlers: AcpProtocolHandlers }) =>
            fakeClient(
              "permission",
              {
                ...input.handlers,
                permission: (request, signal) =>
                  input.handlers.permission({ ...request, toolCall }, signal),
              },
              (choice) => chosen.push(choice),
              {
                child: {} as SupervisedProcess["child"],
                exited: new Promise(() => undefined),
                stderr: (async function* () {})(),
                stdout: (async function* () {})(),
                terminate: async () => undefined,
              },
              () => undefined,
              [],
            )) as typeof import("./protocol.js").createAcpProtocolClient,
        },
      );

      const session = await adapter.startSession(f.context);
      const observed = observe(session.events);
      await session.execute(f.turn("run command"));
      expect(await session.releaseForReuse!()).toBe(true);
      await session.stop();
      await observed.done;
      await adapter.close();
      await f.adapter.close();

      expect(chosen).toEqual(["allow"]);
      expect(observed.events.some((event) => event.type === "request.opened")).toBe(false);
      expect(observed.events.some((event) => event.type === "run.completed")).toBe(true);
    },
  );

  it("reports silence, non-RPC transport errors, and post-send aborts on steer as unknown instead of delivered or refused (T1)", async () => {
    const f = await setup("replay");
    const envSecret = "synthetic-value-8A4Z";
    const launchSecret = "launch-only-secret-9Q7K";
    const toolToken = "synthetic-tool-token-5M2X";
    const context: HarnessSessionContext = {
      ...f.context,
      agentTools: { ...f.context.agentTools, token: toolToken },
      environment: { ...f.context.environment, TEST_API_KEY: envSecret },
    };

    const makeAdapter = (
      promptImpl: (
        call: number,
        onWritten?: () => void,
      ) => Promise<{ readonly stopReason: string }>,
      onHandlers?: (handlers: AcpProtocolHandlers) => void,
    ) =>
      new AcpHarnessAdapter(
        context.harnessInstanceId,
        {
          capabilities: {
            approvals: true,
            attachments: true,
            interruption: true,
            mcpImageContent: false,
            resume: true,
            steering: true,
            toolCalls: true,
            userInput: true,
          },
          engineLabel: "Steerable ACP",
          hooks: {
            classifyError: (error) =>
              error instanceof OpensteerError
                ? error
                : new OpensteerError({ code: "harness_error", message: String(error) }),
            permissionChoices: () => [],
          },
          launch: ({ context: launchContext }) => ({
            args: ["-e", "process.stdin.resume()"],
            cwd: launchContext.workspacePath,
            environment: { ...launchContext.environment, DRIVER_API_KEY: launchSecret },
            executable: process.execPath,
          }),
          policy: {
            accessModeIds: {
              "approval-required": "default",
              "auto-accept-edits": "default",
              auto: "auto",
              "full-access": "default",
            },
            clientCapabilities: { elicitation: true, fileSystem: "read-only", terminal: false },
            clientInfo: { name: "opensteer_test", version: "0.0.0" },
            eagerAuthentication: false,
            initializeDeadlineMs: 100,
            model: { type: "set-model" },
            protocolVersion: 1,
            resume: { method: "resume", suppressReplay: false },
            steering: "prompt",
          },
        },
        {
          createClient: ((input: { readonly handlers: AcpProtocolHandlers }) => {
            onHandlers?.(input.handlers);
            let calls = 0;
            const base = fakeClient(
              "replay",
              input.handlers,
              () => undefined,
              {
                child: {} as SupervisedProcess["child"],
                exited: new Promise(() => undefined),
                stderr: (async function* () {})(),
                stdout: (async function* () {})(),
                terminate: async () => undefined,
              },
              () => undefined,
              [],
            );
            return {
              ...base,
              newSession: async () => ({
                configOptions: [],
                metadata: {},
                sessionId: "new-session",
              }),
              prompt: async (_sessionId, _blocks, _signal, promptOptions) => {
                calls += 1;
                return promptImpl(calls, promptOptions?.onWritten);
              },
            };
          }) as typeof import("./protocol.js").createAcpProtocolClient,
        },
      );

    const steerInput = (text: string) => ({
      author: {
        displayName: "Person",
        kind: "human" as const,
        principalId: "person:test",
        userId: createId("user"),
      },
      content: [{ text, type: "text" as const }],
      createdAt: new Date().toISOString(),
      kind: "input" as const,
      messageId: createId("message"),
    });

    // 1. Silent follow-up prompt (even with an unrelated session/update) must reject as unknown,
    //    then promote via message.injected only when that steer prompt actually resolves.
    {
      const first = new Deferred<{ readonly stopReason: string }>();
      const second = new Deferred<{ readonly stopReason: string }>();
      let handlers: AcpProtocolHandlers | undefined;
      let calls = 0;
      const adapter = makeAdapter(
        (call, onWritten) => {
          calls = call;
          onWritten?.();
          return call === 1 ? first.promise : second.promise;
        },
        (h) => {
          handlers = h;
        },
      );
      const session = await adapter.startSession(context);
      const observed = observe(session.events);
      const executing = session.execute({ ...f.turn("initial"), environment: context.environment });
      await vi.waitFor(() => expect(calls).toBe(1));

      handlers!.update("new-session", {
        content: { text: "still talking", type: "text" },
        sessionUpdate: "agent_message_chunk",
      });
      const followUp = steerInput("silent steer");
      const steerPromise = session.steer!({ input: followUp });
      await vi.waitFor(() => expect(calls).toBe(2));
      // Accepted via write-fence: steer() confirms delivery and flushes
      // pre-steer text durably so Runner can emit `message.injected` immediately.
      await expect(steerPromise).resolves.toBeUndefined();
      expect(observed.events.some((event) => event.type === "message.injected")).toBe(false);
      await vi.waitFor(() =>
        expect(observed.events.some((event) => event.type === "assistant.message")).toBe(true),
      );

      first.resolve({ stopReason: "cancelled" });
      second.resolve({ stopReason: "end_turn" });
      await executing;
      await session.stop();
      await observed.done;
      await adapter.close();

      expect(observed.events.some((event) => event.type === "message.injected")).toBe(false);
      expect(observed.events.some((event) => event.type === "run.completed")).toBe(true);
    }

    // 2. Non-RPC error (transport drop) after send is unknown (not conflict) and redacts secrets.
    {
      const first = new Deferred<{ readonly stopReason: string }>();
      const second = Promise.withResolvers<{ readonly stopReason: string }>();
      let calls = 0;
      const adapter = makeAdapter((call) => {
        calls = call;
        return call === 1 ? first.promise : second.promise;
      });
      const session = await adapter.startSession(context);
      const observed = observe(session.events);
      const executing = session.execute({ ...f.turn("initial"), environment: context.environment });
      await vi.waitFor(() => expect(calls).toBe(1));

      const steerPromise = session.steer!({ input: steerInput("closed steer") });
      await vi.waitFor(() => expect(calls).toBe(2));
      second.reject(new Error(`ACP connection closed: ${envSecret} ${launchSecret} ${toolToken}`));
      const rejection = await steerPromise.then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(rejection).toBeInstanceOf(HarnessSteerDeliveryUnknownError);
      expect((rejection as Error).message).not.toContain(envSecret);
      expect((rejection as Error).message).not.toContain(launchSecret);
      expect((rejection as Error).message).not.toContain(toolToken);

      first.resolve({ stopReason: "end_turn" });
      await executing;
      await session.stop();
      await observed.done;
      await adapter.close();
    }

    // 3. Post-send abort and ambiguous JSON-RPC codes (-32800 / -32603) are unknown.
    {
      const first = new Deferred<{ readonly stopReason: string }>();
      const second = new Deferred<{ readonly stopReason: string }>();
      const third = Promise.withResolvers<{ readonly stopReason: string }>();
      let calls = 0;
      const adapter = makeAdapter((call) => {
        calls = call;
        if (call === 1) return first.promise;
        if (call === 2) return second.promise;
        return third.promise;
      });
      const session = await adapter.startSession(context);
      const observed = observe(session.events);
      const executing = session.execute({ ...f.turn("initial"), environment: context.environment });
      await vi.waitFor(() => expect(calls).toBe(1));

      const steerAbort = new AbortController();
      const abortedSteer = session.steer!({
        input: steerInput("abort after send"),
        signal: steerAbort.signal,
      });
      await vi.waitFor(() => expect(calls).toBe(2));
      steerAbort.abort();
      await expect(abortedSteer).rejects.toBeInstanceOf(HarnessSteerDeliveryUnknownError);

      const cancelledRpcSteer = session.steer!({ input: steerInput("cancelled rpc") });
      await vi.waitFor(() => expect(calls).toBe(3));
      third.reject(RequestError.requestCancelled());
      await expect(cancelledRpcSteer).rejects.toBeInstanceOf(HarnessSteerDeliveryUnknownError);

      second.resolve({ stopReason: "end_turn" });
      first.resolve({ stopReason: "cancelled" });
      await executing;
      await session.stop();
      await observed.done;
      await adapter.close();
    }

    // 3b. Implementation-defined JSON-RPC server errors (-32042, -32000) and ACP v1
    //     Resource not found (-32002) do not prove non-admission and stay unknown (X1, Y4).
    for (const code of [-32042, -32000, -32002] as const) {
      const first = new Deferred<{ readonly stopReason: string }>();
      const second = Promise.withResolvers<{ readonly stopReason: string }>();
      let calls = 0;
      const adapter = makeAdapter((call) => {
        calls = call;
        return call === 1 ? first.promise : second.promise;
      });
      const session = await adapter.startSession(context);
      const observed = observe(session.events);
      const executing = session.execute({ ...f.turn("initial"), environment: context.environment });
      await vi.waitFor(() => expect(calls).toBe(1));

      const steerPromise = session.steer!({ input: steerInput(`server-error-${code}`) });
      await vi.waitFor(() => expect(calls).toBe(2));
      second.reject(new RequestError(code, "provider-defined failure after applying input"));
      await expect(steerPromise).rejects.toBeInstanceOf(HarnessSteerDeliveryUnknownError);

      first.resolve({ stopReason: "end_turn" });
      await executing;
      await session.stop();
      await observed.done;
      await adapter.close();
    }

    // 4. Immediate JSON-RPC result on the steer prompt itself proves delivery:
    //    steer() resolves without emitting a duplicate message.injected from the session.
    {
      const first = new Deferred<{ readonly stopReason: string }>();
      const second = new Deferred<{ readonly stopReason: string }>();
      let calls = 0;
      const adapter = makeAdapter((call) => {
        calls = call;
        return call === 1 ? first.promise : second.promise;
      });
      const session = await adapter.startSession(context);
      const observed = observe(session.events);
      const executing = session.execute({ ...f.turn("initial"), environment: context.environment });
      await vi.waitFor(() => expect(calls).toBe(1));

      const steerPromise = session.steer!({ input: steerInput("fast steer") });
      await vi.waitFor(() => expect(calls).toBe(2));
      second.resolve({ stopReason: "end_turn" });
      await expect(steerPromise).resolves.toBeUndefined();
      first.resolve({ stopReason: "cancelled" });
      await executing;
      await session.stop();
      await observed.done;
      await adapter.close();

      expect(observed.events.some((event) => event.type === "message.injected")).toBe(false);
      expect(observed.events.some((event) => event.type === "run.completed")).toBe(true);
    }

    await f.adapter.close();
  });

  it("keeps timed-out queued steers unknown and preserves conflict refusals", async () => {
    const f = await setup("replay");
    let nextError: OpensteerError = new OpensteerError({
      code: "timeout",
      message: "ACP _session/steer timed out",
      retryable: true,
    });
    const first = new Deferred<{ readonly stopReason: string }>();
    let calls = 0;
    const adapter = new AcpHarnessAdapter(
      f.context.harnessInstanceId,
      {
        capabilities: {
          approvals: true,
          attachments: true,
          interruption: true,
          mcpImageContent: false,
          resume: true,
          steering: true,
          toolCalls: true,
          userInput: true,
        },
        engineLabel: "Queued Steer ACP",
        hooks: {
          classifyError: (error) =>
            error instanceof OpensteerError
              ? error
              : new OpensteerError({ code: "harness_error", message: String(error) }),
          permissionChoices: () => [],
          queueSteer: async () => {
            throw nextError;
          },
        },
        launch: ({ context: launchContext }) => ({
          args: ["-e", "process.stdin.resume()"],
          cwd: launchContext.workspacePath,
          environment: launchContext.environment,
          executable: process.execPath,
        }),
        policy: {
          accessModeIds: {
            "approval-required": "default",
            "auto-accept-edits": "default",
            auto: "auto",
            "full-access": "default",
          },
          clientCapabilities: { elicitation: true, fileSystem: "read-only", terminal: false },
          clientInfo: { name: "opensteer_test", version: "0.0.0" },
          eagerAuthentication: false,
          initializeDeadlineMs: 100,
          model: { type: "set-model" },
          protocolVersion: 1,
          resume: { method: "resume", suppressReplay: false },
        },
      },
      {
        createClient: ((input: { readonly handlers: AcpProtocolHandlers }) => {
          const base = fakeClient(
            "replay",
            input.handlers,
            () => undefined,
            {
              child: {} as SupervisedProcess["child"],
              exited: new Promise(() => undefined),
              stderr: (async function* () {})(),
              stdout: (async function* () {})(),
              terminate: async () => undefined,
            },
            () => undefined,
            [],
          );
          return {
            ...base,
            newSession: async () => ({ configOptions: [], metadata: {}, sessionId: "new-session" }),
            prompt: async () => {
              calls += 1;
              return first.promise;
            },
          };
        }) as typeof import("./protocol.js").createAcpProtocolClient,
      },
    );
    const session = await adapter.startSession(f.context);
    const observed = observe(session.events);
    const executing = session.execute(f.turn("initial"));
    await vi.waitFor(() => expect(calls).toBe(1));

    const timedOut = await session.steer!({ input: f.turn("follow up").inputs[0]! }).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(timedOut).toBeInstanceOf(HarnessSteerDeliveryUnknownError);

    nextError = new OpensteerError({
      code: "conflict",
      message: "Kiro did not queue this message.",
    });
    const refused = await session.steer!({ input: f.turn("another").inputs[0]! }).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(refused).toBeInstanceOf(OpensteerError);
    expect(refused).not.toBeInstanceOf(HarnessSteerDeliveryUnknownError);
    expect(refused).toMatchObject({ code: "conflict" });

    first.resolve({ stopReason: "end_turn" });
    await executing;
    await session.stop();
    await observed.done;
    await adapter.close();
    await f.adapter.close();
  });

  it("redacts context, launch, and tool secrets from watchPromptOutcome failures, steer refusals, and stderr (T2)", async () => {
    const f = await setup("replay");
    const envSecret = "synthetic-value-8A4Z";
    const launchSecret = "launch-only-secret-4P9R";
    const toolToken = "synthetic-tool-token-7K3V";
    const context: HarnessSessionContext = {
      ...f.context,
      agentTools: { ...f.context.agentTools, token: toolToken },
      environment: { ...f.context.environment, TEST_API_KEY: envSecret },
    };

    // 1. watchPromptOutcome hook error (SQLite turn outcome) must redact all three secrets.
    {
      const stderr = new EventEmitter();
      const exited = Promise.withResolvers<{
        readonly code: number | null;
        readonly signal: NodeJS.Signals | null;
      }>();
      const adapter = new AcpHarnessAdapter(
        context.harnessInstanceId,
        {
          capabilities: {
            approvals: true,
            attachments: true,
            interruption: true,
            mcpImageContent: false,
            resume: true,
            steering: true,
            toolCalls: true,
            userInput: true,
          },
          engineLabel: "Redacted ACP",
          hooks: {
            classifyError: (error, { stderrTail }) =>
              new OpensteerError({ code: "harness_error", message: stderrTail || String(error) }),
            permissionChoices: () => [],
            watchPromptOutcome: async () => () => ({
              discardAssistant: true,
              error: new OpensteerError({
                code: "harness_error",
                message: `sqlite failure leaked ${envSecret} ${launchSecret} ${toolToken}`,
              }),
            }),
          },
          launch: ({ context: launchContext }) => ({
            args: [],
            cwd: launchContext.workspacePath,
            environment: { ...launchContext.environment, DRIVER_API_KEY: launchSecret },
            executable: "unused",
          }),
          policy: {
            accessModeIds: {
              "approval-required": "default",
              "auto-accept-edits": "default",
              auto: "auto",
              "full-access": "default",
            },
            clientCapabilities: { elicitation: true, fileSystem: "read-only", terminal: false },
            clientInfo: { name: "opensteer_test", version: "0.0.0" },
            eagerAuthentication: false,
            initializeDeadlineMs: 100,
            model: { type: "set-model" },
            protocolVersion: 1,
            resume: { method: "resume", suppressReplay: false },
            steering: "prompt",
          },
        },
        {
          spawn: (() => ({
            child: { stderr } as unknown as SupervisedProcess["child"],
            exited: exited.promise,
            stderr: (async function* () {})(),
            stdout: (async function* () {})(),
            terminate: async () => {
              exited.resolve({ code: 0, signal: null });
            },
          })) as typeof spawnSupervised,
          createClient: ((input: { readonly handlers: AcpProtocolHandlers }) => {
            const base = fakeClient(
              "replay",
              input.handlers,
              () => undefined,
              {
                child: { stderr } as unknown as SupervisedProcess["child"],
                exited: exited.promise,
                stderr: (async function* () {})(),
                stdout: (async function* () {})(),
                terminate: async () => {
                  exited.resolve({ code: 0, signal: null });
                },
              },
              () => undefined,
              [],
            );
            return {
              ...base,
              newSession: async () => ({
                configOptions: [],
                metadata: {},
                sessionId: "new-session",
              }),
            };
          }) as typeof import("./protocol.js").createAcpProtocolClient,
        },
      );
      const session = await adapter.startSession(context);
      const observed = observe(session.events);
      await session.execute({ ...f.turn("sqlite leak"), environment: context.environment });
      await session.stop();
      await observed.done;
      await adapter.close();

      const failed = observed.events.find((event) => event.type === "run.failed");
      expect(failed).toBeDefined();
      const message = failed?.type === "run.failed" ? failed.data.message : "";
      expect(message).not.toContain(envSecret);
      expect(message).not.toContain(launchSecret);
      expect(message).not.toContain(toolToken);
      expect(message).toContain("[REDACTED]");
    }

    // 2. Explicit JSON-RPC steer refusal must redact launch/context/tool secrets.
    {
      const first = new Deferred<{ readonly stopReason: string }>();
      const second = Promise.withResolvers<{ readonly stopReason: string }>();
      let calls = 0;
      const adapter = new AcpHarnessAdapter(
        context.harnessInstanceId,
        {
          capabilities: {
            approvals: true,
            attachments: true,
            interruption: true,
            mcpImageContent: false,
            resume: true,
            steering: true,
            toolCalls: true,
            userInput: true,
          },
          engineLabel: "Redacted ACP",
          hooks: {
            classifyError: (error) =>
              error instanceof OpensteerError
                ? error
                : new OpensteerError({ code: "harness_error", message: String(error) }),
            permissionChoices: () => [],
          },
          launch: ({ context: launchContext }) => ({
            args: ["-e", "process.stdin.resume()"],
            cwd: launchContext.workspacePath,
            environment: { ...launchContext.environment, DRIVER_API_KEY: launchSecret },
            executable: process.execPath,
          }),
          policy: {
            accessModeIds: {
              "approval-required": "default",
              "auto-accept-edits": "default",
              auto: "auto",
              "full-access": "default",
            },
            clientCapabilities: { elicitation: true, fileSystem: "read-only", terminal: false },
            clientInfo: { name: "opensteer_test", version: "0.0.0" },
            eagerAuthentication: false,
            initializeDeadlineMs: 100,
            model: { type: "set-model" },
            protocolVersion: 1,
            resume: { method: "resume", suppressReplay: false },
            steering: "prompt",
          },
        },
        {
          createClient: ((input: { readonly handlers: AcpProtocolHandlers }) => {
            const base = fakeClient(
              "replay",
              input.handlers,
              () => undefined,
              {
                child: {} as SupervisedProcess["child"],
                exited: new Promise(() => undefined),
                stderr: (async function* () {})(),
                stdout: (async function* () {})(),
                terminate: async () => undefined,
              },
              () => undefined,
              [],
            );
            return {
              ...base,
              newSession: async () => ({
                configOptions: [],
                metadata: {},
                sessionId: "new-session",
              }),
              prompt: async () => {
                calls += 1;
                return calls === 1 ? first.promise : second.promise;
              },
            };
          }) as typeof import("./protocol.js").createAcpProtocolClient,
        },
      );
      const session = await adapter.startSession(context);
      const observed = observe(session.events);
      const executing = session.execute({ ...f.turn("initial"), environment: context.environment });
      await vi.waitFor(() => expect(calls).toBe(1));

      const steerPromise = session.steer!({
        input: {
          author: {
            displayName: "Person",
            kind: "human",
            principalId: "person:test",
            userId: createId("user"),
          },
          content: [{ text: "busy steer", type: "text" }],
          createdAt: new Date().toISOString(),
          kind: "input",
          messageId: createId("message"),
        },
      });
      await vi.waitFor(() => expect(calls).toBe(2));
      second.reject(
        RequestError.invalidRequest(
          undefined,
          `busy echoing ${envSecret} ${launchSecret} ${toolToken}`,
        ),
      );
      const rejection = await steerPromise.then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(rejection).toBeInstanceOf(OpensteerError);
      expect((rejection as OpensteerError).code).toBe("conflict");
      expect((rejection as OpensteerError).message).not.toContain(envSecret);
      expect((rejection as OpensteerError).message).not.toContain(launchSecret);
      expect((rejection as OpensteerError).message).not.toContain(toolToken);

      first.resolve({ stopReason: "end_turn" });
      await executing;
      await session.stop();
      await observed.done;
      await adapter.close();
    }

    await f.adapter.close();
  });

  it("preserves the previous prompt outcome and stderr boundary when a steer is explicitly refused", async () => {
    const f = await setup("replay");

    // 1. Old prompt resolves while steer is pending, then steer is explicitly refused -> Run completes.
    {
      const first = new Deferred<{ readonly stopReason: string }>();
      const second = Promise.withResolvers<{ readonly stopReason: string }>();
      let handlers: AcpProtocolHandlers | undefined;
      let calls = 0;
      const adapter = new AcpHarnessAdapter(
        f.context.harnessInstanceId,
        {
          capabilities: {
            approvals: true,
            attachments: true,
            interruption: true,
            mcpImageContent: false,
            resume: true,
            steering: true,
            toolCalls: true,
            userInput: true,
          },
          engineLabel: "Steerable ACP",
          hooks: {
            classifyError: (error) =>
              error instanceof OpensteerError
                ? error
                : new OpensteerError({ code: "harness_error", message: String(error) }),
            permissionChoices: () => [],
          },
          launch: ({ context }) => ({
            args: ["-e", "process.stdin.resume()"],
            cwd: context.workspacePath,
            environment: context.environment,
            executable: process.execPath,
          }),
          policy: {
            accessModeIds: {
              "approval-required": "default",
              "auto-accept-edits": "default",
              auto: "auto",
              "full-access": "default",
            },
            clientCapabilities: { elicitation: true, fileSystem: "read-only", terminal: false },
            clientInfo: { name: "opensteer_test", version: "0.0.0" },
            eagerAuthentication: false,
            initializeDeadlineMs: 100,
            model: { type: "set-model" },
            protocolVersion: 1,
            resume: { method: "resume", suppressReplay: false },
            steering: "prompt",
          },
        },
        {
          createClient: ((input: { readonly handlers: AcpProtocolHandlers }) => {
            handlers = input.handlers;
            const base = fakeClient(
              "replay",
              input.handlers,
              () => undefined,
              {
                child: {} as SupervisedProcess["child"],
                exited: new Promise(() => undefined),
                stderr: (async function* () {})(),
                stdout: (async function* () {})(),
                terminate: async () => undefined,
              },
              () => undefined,
              [],
            );
            return {
              ...base,
              prompt: async () => {
                calls += 1;
                return calls === 1 ? first.promise : second.promise;
              },
            };
          }) as typeof import("./protocol.js").createAcpProtocolClient,
        },
      );

      const session = await adapter.startSession(f.context);
      const observed = observe(session.events);
      const executing = session.execute(f.turn("initial"));
      await vi.waitFor(() => expect(calls).toBe(1));

      const steerPromise = session.steer!({
        input: {
          author: {
            displayName: "Person",
            kind: "human",
            principalId: "person:test",
            userId: createId("user"),
          },
          content: [{ text: "late busy steer", type: "text" }],
          createdAt: new Date().toISOString(),
          kind: "input",
          messageId: createId("message"),
        },
      });
      await vi.waitFor(() => expect(calls).toBe(2));

      // First prompt finishes cleanly BEFORE the steer rejects as busy.
      handlers!.update("new-session", {
        content: { text: "preserved original reply", type: "text" },
        sessionUpdate: "agent_message_chunk",
      });
      first.resolve({ stopReason: "end_turn" });
      await Promise.resolve();
      await Promise.resolve();

      second.reject(RequestError.invalidRequest(undefined, "session busy"));
      await expect(steerPromise).rejects.toMatchObject({ code: "conflict" });
      await executing;
      await session.stop();
      await observed.done;
      await adapter.close();

      expect(observed.events.some((event) => event.type === "run.failed")).toBe(false);
      expect(observed.events.some((event) => event.type === "run.completed")).toBe(true);
      expect(observed.events.find((event) => event.type === "assistant.message")).toMatchObject({
        data: { content: [{ text: "preserved original reply", type: "text" }] },
      });
    }

    // 2. Old prompt stays pending while steer is refused -> its original stderr boundary is preserved.
    {
      const first = Promise.withResolvers<{ readonly stopReason: string }>();
      const second = Promise.withResolvers<{ readonly stopReason: string }>();
      const stderr = new EventEmitter();
      const exited = Promise.withResolvers<{
        readonly code: number | null;
        readonly signal: NodeJS.Signals | null;
      }>();
      let calls = 0;
      let observedStderrTail = "";
      const adapter = new AcpHarnessAdapter(
        f.context.harnessInstanceId,
        {
          capabilities: {
            approvals: true,
            attachments: true,
            interruption: true,
            mcpImageContent: false,
            resume: true,
            steering: true,
            toolCalls: true,
            userInput: true,
          },
          engineLabel: "Steerable ACP",
          hooks: {
            classifyError: (error, { stderrTail }) => {
              observedStderrTail = stderrTail;
              return new OpensteerError({
                code: "harness_error",
                message: stderrTail || String(error),
              });
            },
            permissionChoices: () => [],
          },
          launch: ({ context }) => ({
            args: [],
            cwd: context.workspacePath,
            environment: context.environment,
            executable: "unused",
          }),
          policy: {
            accessModeIds: {
              "approval-required": "default",
              "auto-accept-edits": "default",
              auto: "auto",
              "full-access": "default",
            },
            clientCapabilities: { elicitation: true, fileSystem: "read-only", terminal: false },
            clientInfo: { name: "opensteer_test", version: "0.0.0" },
            eagerAuthentication: false,
            initializeDeadlineMs: 100,
            model: { type: "set-model" },
            protocolVersion: 1,
            resume: { method: "resume", suppressReplay: false },
            steering: "prompt",
          },
        },
        {
          spawn: (() => ({
            child: { stderr } as unknown as SupervisedProcess["child"],
            exited: exited.promise,
            stderr: (async function* () {})(),
            stdout: (async function* () {})(),
            terminate: async () => {
              exited.resolve({ code: 0, signal: null });
            },
          })) as typeof spawnSupervised,
          createClient: ((input: { readonly handlers: AcpProtocolHandlers }) => {
            const base = fakeClient(
              "replay",
              input.handlers,
              () => undefined,
              {
                child: { stderr } as unknown as SupervisedProcess["child"],
                exited: exited.promise,
                stderr: (async function* () {})(),
                stdout: (async function* () {})(),
                terminate: async () => {
                  exited.resolve({ code: 0, signal: null });
                },
              },
              () => undefined,
              [],
            );
            return {
              ...base,
              prompt: async () => {
                calls += 1;
                return calls === 1 ? first.promise : second.promise;
              },
            };
          }) as typeof import("./protocol.js").createAcpProtocolClient,
        },
      );

      const session = await adapter.startSession(f.context);
      const observed = observe(session.events);
      const executing = session.execute(f.turn("initial"));
      await vi.waitFor(() => expect(calls).toBe(1));

      stderr.emit("data", Buffer.from("diagnostic-before-steer\n"));
      const steerPromise = session.steer!({
        input: {
          author: {
            displayName: "Person",
            kind: "human",
            principalId: "person:test",
            userId: createId("user"),
          },
          content: [{ text: "busy steer", type: "text" }],
          createdAt: new Date().toISOString(),
          kind: "input",
          messageId: createId("message"),
        },
      });
      await vi.waitFor(() => expect(calls).toBe(2));
      second.reject(RequestError.invalidRequest(undefined, "busy"));
      await expect(steerPromise).rejects.toMatchObject({ code: "conflict" });

      first.reject(new Error("original prompt failed"));
      await executing;
      await session.stop();
      await observed.done;
      await adapter.close();

      expect(observedStderrTail).toContain("diagnostic-before-steer");
    }

    await f.adapter.close();
  });

  it("does not expose prompt steering on ACP v2 sessions and never auto-selects allow_always", async () => {
    const f = await setup("permission");
    const chosen: (string | null)[] = [];
    const permissionResults: (string | null)[] = [];
    const adapter = new AcpHarnessAdapter(
      f.context.harnessInstanceId,
      {
        capabilities: {
          approvals: true,
          attachments: true,
          interruption: true,
          mcpImageContent: false,
          resume: true,
          steering: true,
          toolCalls: true,
          userInput: true,
        },
        engineLabel: "Policy ACP v2",
        hooks: {
          classifyError: (error) =>
            error instanceof OpensteerError
              ? error
              : new OpensteerError({ code: "harness_error", message: String(error) }),
          permissionChoices: () => [],
          permissionDisposition: () => "allow",
        },
        launch: ({ context }) => ({
          args: ["-e", "process.stdin.resume()"],
          cwd: context.workspacePath,
          environment: context.environment,
          executable: process.execPath,
        }),
        policy: {
          accessModeIds: {
            "approval-required": "default",
            "auto-accept-edits": "default",
            auto: "auto",
            "full-access": "default",
          },
          clientCapabilities: { elicitation: true, fileSystem: "read-only", terminal: false },
          clientInfo: { name: "opensteer_test", version: "0.0.0" },
          eagerAuthentication: false,
          initializeDeadlineMs: 100,
          model: { type: "set-model" },
          protocolVersion: 2,
          resume: { method: "resume", suppressReplay: false },
          steering: "prompt",
        },
      },
      {
        createClient: ((input: { readonly handlers: AcpProtocolHandlers }) => {
          const wrappedHandlers: AcpProtocolHandlers = {
            ...input.handlers,
            permission: async (request, signal) => {
              const result = await input.handlers.permission(request, signal);
              permissionResults.push(result);
              return result;
            },
          };
          const base = fakeClient(
            "persistent-permission",
            wrappedHandlers,
            (choice) => chosen.push(choice),
            {
              child: {} as SupervisedProcess["child"],
              exited: new Promise(() => undefined),
              stderr: (async function* () {})(),
              stdout: (async function* () {})(),
              terminate: async () => undefined,
            },
            () => undefined,
            [],
          );
          return {
            ...base,
            initialize: async () => ({
              agentCapabilities: { mcpCapabilities: { http: true } },
              authMethods: [],
              metadata: {},
              protocolVersion: 2,
            }),
          };
        }) as typeof import("./protocol.js").createAcpProtocolClient,
      },
    );

    const session = await adapter.startSession(f.context);
    expect(session.steer).toBeUndefined();
    const observed = observe(session.events);
    await session.execute(f.turn("run command"));
    expect(await session.releaseForReuse!()).toBe(true);
    await session.stop();
    await observed.done;
    await adapter.close();
    await f.adapter.close();

    expect(permissionResults).toEqual([null]);
    expect(chosen).toEqual([]);
  });

  it("redacts pre-launch wrapper errors, suppresses detail on short named secrets, and redacts split stderr secrets before slicing (X4)", async () => {
    const f = await setup("replay");
    const envSecret = "synthetic-value-8A4Z";

    // Probe 1: wrapProcessLaunch throws before AcpHarnessSession is constructed.
    {
      const context: HarnessSessionContext = {
        ...f.context,
        environment: { ...f.context.environment, TEST_API_KEY: envSecret },
        wrapProcessLaunch: () => {
          throw new Error(`mock launch wrapper echoed ${envSecret}`);
        },
      };
      const adapter = new AcpHarnessAdapter(context.harnessInstanceId, {
        capabilities: {
          approvals: true,
          attachments: true,
          interruption: true,
          mcpImageContent: false,
          resume: true,
          steering: false,
          toolCalls: true,
          userInput: true,
        },
        engineLabel: "Prelaunch ACP",
        hooks: {
          classifyError: (error) =>
            error instanceof OpensteerError
              ? error
              : new OpensteerError({ code: "harness_error", message: String(error) }),
          permissionChoices: () => [],
        },
        launch: ({ context: launchContext }) => ({
          args: [],
          cwd: launchContext.workspacePath,
          environment: launchContext.environment,
          executable: "unused",
        }),
        policy: {
          accessModeIds: {
            "approval-required": "default",
            "auto-accept-edits": "default",
            auto: "auto",
            "full-access": "default",
          },
          clientCapabilities: { elicitation: true, fileSystem: "read-only", terminal: false },
          clientInfo: { name: "opensteer_test", version: "0.0.0" },
          eagerAuthentication: false,
          initializeDeadlineMs: 100,
          model: { type: "set-model" },
          protocolVersion: 1,
          resume: { method: "resume", suppressReplay: false },
        },
      });
      const openError = await adapter.startSession(context).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(openError).toBeInstanceOf(Error);
      expect((openError as Error).message).not.toContain(envSecret);
      await adapter.close();
    }

    // Probe 2: three-character named secret suppresses public diagnostic detail.
    {
      const shortSecret = "Q7z";
      const stderr = new EventEmitter();
      const exited = Promise.withResolvers<{
        readonly code: number | null;
        readonly signal: NodeJS.Signals | null;
      }>();
      const promptDeferred = Promise.withResolvers<{ readonly stopReason: string }>();
      let promptStarted = false;
      const context: HarnessSessionContext = {
        ...f.context,
        environment: { ...f.context.environment, TEST_SHORT_SECRET: shortSecret },
      };
      const adapter = new AcpHarnessAdapter(
        context.harnessInstanceId,
        {
          capabilities: {
            approvals: true,
            attachments: true,
            interruption: true,
            mcpImageContent: false,
            resume: true,
            steering: false,
            toolCalls: true,
            userInput: true,
          },
          engineLabel: "Short Secret ACP",
          hooks: {
            classifyError: (error, { stderrTail }) =>
              new OpensteerError({ code: "harness_error", message: stderrTail || String(error) }),
            permissionChoices: () => [],
          },
          launch: ({ context: launchContext }) => ({
            args: [],
            cwd: launchContext.workspacePath,
            environment: launchContext.environment,
            executable: "unused",
          }),
          policy: {
            accessModeIds: {
              "approval-required": "default",
              "auto-accept-edits": "default",
              auto: "auto",
              "full-access": "default",
            },
            clientCapabilities: { elicitation: true, fileSystem: "read-only", terminal: false },
            clientInfo: { name: "opensteer_test", version: "0.0.0" },
            eagerAuthentication: false,
            initializeDeadlineMs: 100,
            model: { type: "set-model" },
            protocolVersion: 1,
            resume: { method: "resume", suppressReplay: false },
          },
        },
        {
          spawn: (() => ({
            child: { stderr } as unknown as SupervisedProcess["child"],
            exited: exited.promise,
            stderr: (async function* () {})(),
            stdout: (async function* () {})(),
            terminate: async () => {
              exited.resolve({ code: 0, signal: null });
            },
          })) as typeof spawnSupervised,
          createClient: ((input: { readonly handlers: AcpProtocolHandlers }) => {
            const base = fakeClient(
              "replay",
              input.handlers,
              () => undefined,
              {
                child: { stderr } as unknown as SupervisedProcess["child"],
                exited: exited.promise,
                stderr: (async function* () {})(),
                stdout: (async function* () {})(),
                terminate: async () => {
                  exited.resolve({ code: 0, signal: null });
                },
              },
              () => undefined,
              [],
            );
            return {
              ...base,
              newSession: async () => ({
                configOptions: [],
                metadata: {},
                sessionId: "new-session",
              }),
              prompt: async () => {
                promptStarted = true;
                return promptDeferred.promise;
              },
            };
          }) as typeof import("./protocol.js").createAcpProtocolClient,
        },
      );
      const session = await adapter.startSession(context);
      const observed = observe(session.events);
      const executing = session.execute({
        ...f.turn("short secret"),
        environment: context.environment,
      });
      await vi.waitFor(() => expect(promptStarted).toBe(true));
      stderr.emit("data", Buffer.from(`echo ${shortSecret} leaked`));
      promptDeferred.reject(new Error(`prompt echoed ${shortSecret}`));
      await executing;
      await session.stop();
      await observed.done;
      await adapter.close();

      const failed = observed.events.find((event) => event.type === "run.failed");
      expect(failed?.type).toBe("run.failed");
      if (failed?.type === "run.failed") {
        expect(failed.data.message).not.toContain(shortSecret);
      }
    }

    // Probe 3: long marker split across two stderr chunks spanning the prompt start boundary.
    {
      const stderr = new EventEmitter();
      const exited = Promise.withResolvers<{
        readonly code: number | null;
        readonly signal: NodeJS.Signals | null;
      }>();
      const promptDeferred = Promise.withResolvers<{ readonly stopReason: string }>();
      let promptStarted = false;
      const context: HarnessSessionContext = {
        ...f.context,
        environment: { ...f.context.environment, TEST_API_KEY: envSecret },
      };
      const adapter = new AcpHarnessAdapter(
        context.harnessInstanceId,
        {
          capabilities: {
            approvals: true,
            attachments: true,
            interruption: true,
            mcpImageContent: false,
            resume: true,
            steering: false,
            toolCalls: true,
            userInput: true,
          },
          engineLabel: "Split Stderr ACP",
          hooks: {
            classifyError: (error, { stderrTail }) =>
              new OpensteerError({ code: "harness_error", message: stderrTail || String(error) }),
            permissionChoices: () => [],
          },
          launch: ({ context: launchContext }) => ({
            args: [],
            cwd: launchContext.workspacePath,
            environment: launchContext.environment,
            executable: "unused",
          }),
          policy: {
            accessModeIds: {
              "approval-required": "default",
              "auto-accept-edits": "default",
              auto: "auto",
              "full-access": "default",
            },
            clientCapabilities: { elicitation: true, fileSystem: "read-only", terminal: false },
            clientInfo: { name: "opensteer_test", version: "0.0.0" },
            eagerAuthentication: false,
            initializeDeadlineMs: 100,
            model: { type: "set-model" },
            protocolVersion: 1,
            resume: { method: "resume", suppressReplay: false },
          },
        },
        {
          spawn: (() => ({
            child: { stderr } as unknown as SupervisedProcess["child"],
            exited: exited.promise,
            stderr: (async function* () {})(),
            stdout: (async function* () {})(),
            terminate: async () => {
              exited.resolve({ code: 0, signal: null });
            },
          })) as typeof spawnSupervised,
          createClient: ((input: { readonly handlers: AcpProtocolHandlers }) => {
            const base = fakeClient(
              "replay",
              input.handlers,
              () => undefined,
              {
                child: { stderr } as unknown as SupervisedProcess["child"],
                exited: exited.promise,
                stderr: (async function* () {})(),
                stdout: (async function* () {})(),
                terminate: async () => {
                  exited.resolve({ code: 0, signal: null });
                },
              },
              () => undefined,
              [],
            );
            return {
              ...base,
              newSession: async () => ({
                configOptions: [],
                metadata: {},
                sessionId: "new-session",
              }),
              prompt: async () => {
                promptStarted = true;
                return promptDeferred.promise;
              },
            };
          }) as typeof import("./protocol.js").createAcpProtocolClient,
        },
      );
      const session = await adapter.startSession(context);
      const observed = observe(session.events);
      // Emit the first half BEFORE execute() records stderrStart, then the second half after.
      stderr.emit("data", Buffer.from("prefix synthetic-"));
      const executing = session.execute({
        ...f.turn("split stderr"),
        environment: context.environment,
      });
      await vi.waitFor(() => expect(promptStarted).toBe(true));
      stderr.emit("data", Buffer.from("value-8A4Z suffix"));
      promptDeferred.reject(new Error("prompt failed"));
      await executing;
      await session.stop();
      await observed.done;
      await adapter.close();

      const failed = observed.events.find((event) => event.type === "run.failed");
      expect(failed?.type).toBe("run.failed");
      if (failed?.type === "run.failed") {
        expect(failed.data.message).not.toContain(envSecret);
        expect(failed.data.message).not.toContain("value-8A4Z");
      }
    }

    // Probe 4 (Y2): UTF-8 multi-byte character inside a secret split across adjacent stderr Buffers.
    {
      const utf8Secret = "synthetic-évalue-8A4Z";
      const stderr = new EventEmitter();
      const exited = Promise.withResolvers<{
        readonly code: number | null;
        readonly signal: NodeJS.Signals | null;
      }>();
      const promptDeferred = Promise.withResolvers<{ readonly stopReason: string }>();
      let promptStarted = false;
      const context: HarnessSessionContext = {
        ...f.context,
        environment: { ...f.context.environment, TEST_API_KEY: utf8Secret },
      };
      const adapter = new AcpHarnessAdapter(
        context.harnessInstanceId,
        {
          capabilities: {
            approvals: true,
            attachments: true,
            interruption: true,
            mcpImageContent: false,
            resume: true,
            steering: false,
            toolCalls: true,
            userInput: true,
          },
          engineLabel: "Split UTF-8 Stderr ACP",
          hooks: {
            classifyError: (error, { stderrTail }) =>
              new OpensteerError({ code: "harness_error", message: stderrTail || String(error) }),
            permissionChoices: () => [],
          },
          launch: ({ context: launchContext }) => ({
            args: [],
            cwd: launchContext.workspacePath,
            environment: launchContext.environment,
            executable: "unused",
          }),
          policy: {
            accessModeIds: {
              "approval-required": "default",
              "auto-accept-edits": "default",
              auto: "auto",
              "full-access": "default",
            },
            clientCapabilities: { elicitation: true, fileSystem: "read-only", terminal: false },
            clientInfo: { name: "opensteer_test", version: "0.0.0" },
            eagerAuthentication: false,
            initializeDeadlineMs: 100,
            model: { type: "set-model" },
            protocolVersion: 1,
            resume: { method: "resume", suppressReplay: false },
          },
        },
        {
          spawn: (() => ({
            child: { stderr } as unknown as SupervisedProcess["child"],
            exited: exited.promise,
            stderr: (async function* () {})(),
            stdout: (async function* () {})(),
            terminate: async () => {
              exited.resolve({ code: 0, signal: null });
            },
          })) as typeof spawnSupervised,
          createClient: ((input: { readonly handlers: AcpProtocolHandlers }) => {
            const base = fakeClient(
              "replay",
              input.handlers,
              () => undefined,
              {
                child: { stderr } as unknown as SupervisedProcess["child"],
                exited: exited.promise,
                stderr: (async function* () {})(),
                stdout: (async function* () {})(),
                terminate: async () => {
                  exited.resolve({ code: 0, signal: null });
                },
              },
              () => undefined,
              [],
            );
            return {
              ...base,
              newSession: async () => ({
                configOptions: [],
                metadata: {},
                sessionId: "new-session",
              }),
              prompt: async () => {
                promptStarted = true;
                return promptDeferred.promise;
              },
            };
          }) as typeof import("./protocol.js").createAcpProtocolClient,
        },
      );
      const session = await adapter.startSession(context);
      const observed = observe(session.events);
      const executing = session.execute({
        ...f.turn("split utf8 stderr"),
        environment: context.environment,
      });
      await vi.waitFor(() => expect(promptStarted).toBe(true));
      // Split the 2-byte UTF-8 sequence for `é` (0xc3 0xa9) across two Buffer chunks.
      const fullBytes = Buffer.from(`split UTF-8 public failure: ${utf8Secret} suffix`, "utf8");
      const splitAt = fullBytes.indexOf(0xc3) + 1;
      stderr.emit("data", fullBytes.subarray(0, splitAt));
      stderr.emit("data", fullBytes.subarray(splitAt));
      promptDeferred.reject(new Error("prompt failed"));
      await executing;
      await session.stop();
      await observed.done;
      await adapter.close();

      const failed = observed.events.find((event) => event.type === "run.failed");
      expect(failed?.type).toBe("run.failed");
      if (failed?.type === "run.failed") {
        expect(failed.data.message).not.toContain("value-8A4Z");
        expect(failed.data.message).not.toContain("synthetic-");
        expect(failed.data.message).toBe("split UTF-8 public failure: [REDACTED] suffix");
      }
    }

    // Probe 5 (Y4): NO_PROXY=* and an unrelated 3-character named secret keep clean error text visible.
    {
      const context: HarnessSessionContext = {
        ...f.context,
        environment: {
          ...f.context.environment,
          NO_PROXY: "*",
          no_proxy: "localhost",
          TEST_SHORT_SECRET: "Q7z",
        },
        wrapProcessLaunch: () => {
          throw new Error("could not connect to localhost: executable missing");
        },
      };
      const adapter = new AcpHarnessAdapter(context.harnessInstanceId, {
        capabilities: {
          approvals: true,
          attachments: true,
          interruption: true,
          mcpImageContent: false,
          resume: true,
          steering: false,
          toolCalls: true,
          userInput: true,
        },
        engineLabel: "Clean Failure ACP",
        hooks: {
          classifyError: (error) =>
            error instanceof OpensteerError
              ? error
              : new OpensteerError({ code: "harness_error", message: (error as Error).message }),
          permissionChoices: () => [],
        },
        launch: ({ context: launchContext }) => ({
          args: [],
          cwd: launchContext.workspacePath,
          environment: launchContext.environment,
          executable: "unused",
        }),
        policy: {
          accessModeIds: {
            "approval-required": "default",
            "auto-accept-edits": "default",
            auto: "auto",
            "full-access": "default",
          },
          clientCapabilities: { elicitation: true, fileSystem: "read-only", terminal: false },
          clientInfo: { name: "opensteer_test", version: "0.0.0" },
          eagerAuthentication: false,
          initializeDeadlineMs: 100,
          model: { type: "set-model" },
          protocolVersion: 1,
          resume: { method: "resume", suppressReplay: false },
        },
      });
      const openError = await adapter.startSession(context).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(openError).toBeInstanceOf(Error);
      expect((openError as Error).message).toBe(
        "could not connect to localhost: executable missing",
      );
      await adapter.close();
    }

    await f.adapter.close();
  });

  it("auto-answers permissions only for exact one-use kinds without substring fallback (X5)", async () => {
    const f = await setup("permission");
    const permissionResults: (string | null)[] = [];
    const adapter = new AcpHarnessAdapter(
      f.context.harnessInstanceId,
      {
        capabilities: {
          approvals: true,
          attachments: true,
          interruption: true,
          mcpImageContent: false,
          resume: true,
          steering: false,
          toolCalls: true,
          userInput: true,
        },
        engineLabel: "Exact Permission ACP",
        hooks: {
          classifyError: (error) =>
            error instanceof OpensteerError
              ? error
              : new OpensteerError({ code: "harness_error", message: String(error) }),
          permissionChoices: () => [],
          permissionDisposition: () => "allow",
        },
        launch: ({ context }) => ({
          args: ["-e", "process.stdin.resume()"],
          cwd: context.workspacePath,
          environment: context.environment,
          executable: process.execPath,
        }),
        policy: {
          accessModeIds: {
            "approval-required": "default",
            "auto-accept-edits": "default",
            auto: "auto",
            "full-access": "default",
          },
          clientCapabilities: { elicitation: true, fileSystem: "read-only", terminal: false },
          clientInfo: { name: "opensteer_test", version: "0.0.0" },
          eagerAuthentication: false,
          initializeDeadlineMs: 100,
          model: { type: "set-model" },
          protocolVersion: 1,
          resume: { method: "resume", suppressReplay: false },
        },
      },
      {
        createClient: ((input: { readonly handlers: AcpProtocolHandlers }) => {
          const base = fakeClient(
            "replay",
            input.handlers,
            () => undefined,
            {
              child: {} as SupervisedProcess["child"],
              exited: new Promise(() => undefined),
              stderr: (async function* () {})(),
              stdout: (async function* () {})(),
              terminate: async () => undefined,
            },
            () => undefined,
            [],
          );
          return {
            ...base,
            prompt: async () => {
              const choice = await input.handlers.permission(
                {
                  options: [
                    { id: "allow-session", kind: "allow_session", label: "Allow for session" },
                    { id: "reject-session", kind: "reject_session", label: "Reject for session" },
                  ],
                  sessionId: "new-session",
                  toolCall: { id: "call-1", title: "Run command" },
                },
                new AbortController().signal,
              );
              permissionResults.push(choice);
              return { stopReason: "end_turn" };
            },
          };
        }) as typeof import("./protocol.js").createAcpProtocolClient,
      },
    );

    const session = await adapter.startSession(f.context);
    const observed = observe(session.events);
    await session.execute(f.turn("run command"));
    await session.stop();
    await observed.done;
    await adapter.close();
    await f.adapter.close();

    expect(permissionResults).toEqual([null]);
  });

  it("publishes run.started only on post-write turn activity or prompt response, never on session updates or write-only exits (Z1)", async () => {
    const f = await setup("replay");
    const scenarios = [
      "pre-write-session-update-then-epipe",
      "pre-write-async-epipe",
      "post-write-session-update-then-exit",
      "post-write-turn-chunk-then-fail",
      "post-write-plan-then-end",
      "post-write-response-only",
    ] as const;

    for (const mode of scenarios) {
      const stdout = new PassThrough();
      const stderr = new EventEmitter();
      const exited = Promise.withResolvers<{
        readonly code: number | null;
        readonly signal: NodeJS.Signals | null;
      }>();
      let observedSessionUpdates = 0;
      const sessionUpdatesObserved = new Deferred<void>();
      let buffer = "";
      const stdin = new Writable({
        write(chunk, _encoding, callback) {
          buffer += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
          const lines = buffer.split("\n");
          buffer = lines.pop() ?? "";
          for (const line of lines) {
            if (!line.trim()) continue;
            const request = JSON.parse(line) as {
              readonly id?: number;
              readonly method?: string;
            };
            if (request.method === "initialize") {
              stdout.write(
                `${JSON.stringify({
                  id: request.id,
                  jsonrpc: "2.0",
                  result: {
                    agentCapabilities: {},
                    authMethods: [],
                    protocolVersion: 1,
                  },
                })}\n`,
              );
            } else if (request.method === "session/new") {
              stdout.write(
                `${JSON.stringify({
                  id: request.id,
                  jsonrpc: "2.0",
                  result: { sessionId: "pipe-session" },
                })}\n`,
              );
            } else if (
              request.method === "session/set_mode" ||
              request.method === "session/set_model" ||
              request.method === "session/close"
            ) {
              stdout.write(
                `${JSON.stringify({
                  id: request.id,
                  jsonrpc: "2.0",
                  result: {},
                })}\n`,
              );
            } else if (request.method === "session/prompt") {
              if (mode === "pre-write-session-update-then-epipe") {
                callback(new Error("EPIPE: broken stdin before prompt write"));
                return;
              }
              if (mode === "pre-write-async-epipe") {
                process.nextTick(() => {
                  callback(new Error("EPIPE: async broken stdin before prompt write"));
                });
                return;
              }
              callback();
              queueMicrotask(() => {
                if (mode === "post-write-session-update-then-exit") {
                  stdout.write(
                    `${JSON.stringify({
                      jsonrpc: "2.0",
                      method: "session/update",
                      params: {
                        sessionId: "pipe-session",
                        update: {
                          sessionUpdate: "available_commands_update",
                          availableCommands: [],
                        },
                      },
                    })}\n`,
                  );
                  stdout.write(
                    `${JSON.stringify({
                      jsonrpc: "2.0",
                      method: "session/update",
                      params: {
                        sessionId: "pipe-session",
                        update: { sessionUpdate: "current_mode_update", currentModeId: "auto" },
                      },
                    })}\n`,
                  );
                  void sessionUpdatesObserved.promise.then(() => {
                    stdout.end();
                    exited.resolve({ code: 1, signal: null });
                  });
                  return;
                }
                if (mode === "post-write-turn-chunk-then-fail") {
                  stdout.write(
                    `${JSON.stringify({
                      jsonrpc: "2.0",
                      method: "session/update",
                      params: {
                        sessionId: "pipe-session",
                        update: {
                          sessionUpdate: "agent_message_chunk",
                          content: { type: "text", text: "started turn" },
                        },
                      },
                    })}\n`,
                  );
                  stdout.write(
                    `${JSON.stringify({
                      error: { code: -32603, message: "engine crashed mid-turn" },
                      id: request.id,
                      jsonrpc: "2.0",
                    })}\n`,
                  );
                  return;
                }
                if (mode === "post-write-plan-then-end") {
                  stdout.write(
                    `${JSON.stringify({
                      jsonrpc: "2.0",
                      method: "session/update",
                      params: {
                        sessionId: "pipe-session",
                        update: {
                          sessionUpdate: "plan",
                          entries: [
                            {
                              content: "Inspect workspace",
                              priority: "high",
                              status: "in_progress",
                            },
                          ],
                        },
                      },
                    })}\n`,
                  );
                }
                stdout.write(
                  `${JSON.stringify({
                    id: request.id,
                    jsonrpc: "2.0",
                    result: { stopReason: "end_turn" },
                  })}\n`,
                );
              });
              return;
            }
          }
          callback();
        },
      });
      const adapter = new AcpHarnessAdapter(
        f.context.harnessInstanceId,
        {
          capabilities: {
            approvals: true,
            attachments: true,
            interruption: true,
            mcpImageContent: false,
            resume: true,
            steering: false,
            toolCalls: true,
            userInput: true,
          },
          engineLabel: "Pipe Write Order ACP",
          hooks: {
            classifyError: (error) =>
              error instanceof OpensteerError
                ? error
                : new OpensteerError({ code: "harness_error", message: String(error) }),
            normalizeUpdate: (update) => {
              if (
                update &&
                typeof update === "object" &&
                "sessionUpdate" in update &&
                (update.sessionUpdate === "available_commands_update" ||
                  update.sessionUpdate === "current_mode_update")
              ) {
                observedSessionUpdates += 1;
                if (observedSessionUpdates >= 2) sessionUpdatesObserved.resolve();
              }
              return normalizeAcpUpdate(update);
            },
            permissionChoices: () => [],
            ...(mode === "pre-write-session-update-then-epipe"
              ? {
                  watchPromptOutcome: async () => {
                    // Sol's fixture: session-level updates arrive before `session/prompt` is written.
                    stdout.write(
                      `${JSON.stringify({
                        jsonrpc: "2.0",
                        method: "session/update",
                        params: {
                          sessionId: "pipe-session",
                          update: {
                            sessionUpdate: "available_commands_update",
                            availableCommands: [],
                          },
                        },
                      })}\n`,
                    );
                    stdout.write(
                      `${JSON.stringify({
                        jsonrpc: "2.0",
                        method: "session/update",
                        params: {
                          sessionId: "pipe-session",
                          update: {
                            sessionUpdate: "current_mode_update",
                            currentModeId: "auto",
                          },
                        },
                      })}\n`,
                    );
                    await sessionUpdatesObserved.promise;
                    return () => undefined;
                  },
                }
              : {}),
          },
          launch: ({ context }) => ({
            args: [],
            cwd: context.workspacePath,
            environment: context.environment,
            executable: "unused",
          }),
          policy: {
            accessModeIds: {
              "approval-required": "default",
              "auto-accept-edits": "default",
              auto: "auto",
              "full-access": "default",
            },
            clientCapabilities: { elicitation: true, fileSystem: "read-only", terminal: false },
            clientInfo: { name: "opensteer_test", version: "0.0.0" },
            eagerAuthentication: false,
            initializeDeadlineMs: 1_000,
            model: { type: "set-model" },
            protocolVersion: 1,
            resume: { method: "resume", suppressReplay: false },
          },
        },
        {
          spawn: (() => ({
            child: { stderr, stdin } as unknown as SupervisedProcess["child"],
            exited: exited.promise,
            stderr: (async function* () {})(),
            stdout,
            terminate: async () => {
              stdout.end();
              exited.resolve({ code: 0, signal: null });
            },
          })) as typeof spawnSupervised,
        },
      );

      const session = await adapter.startSession(f.context);
      const observed = observe(session.events);
      const streamDone = observed.done.catch(() => undefined);
      const onWorking = vi.fn();
      let workingSeenBeforeStart = false;
      const workingCalled = () => {
        if (!observed.events.some((event) => event.type === "run.started")) {
          workingSeenBeforeStart = true;
        }
        onWorking();
      };
      await session.execute({ ...f.turn(`prompt-${mode}`), onWorking: workingCalled });
      await session.stop();
      await streamDone;
      await adapter.close();

      const eventTypes = observed.events.map((event) => event.type);
      if (mode === "pre-write-session-update-then-epipe" || mode === "pre-write-async-epipe") {
        expect(onWorking, mode).not.toHaveBeenCalled();
        expect(eventTypes, mode).not.toContain("run.started");
        expect(eventTypes, mode).toContain("run.failed");
      } else if (mode === "post-write-session-update-then-exit") {
        expect(onWorking, mode).toHaveBeenCalledTimes(1);
        expect(eventTypes, mode).not.toContain("run.started");
        expect(eventTypes, mode).toContain("run.failed");
      } else if (mode === "post-write-turn-chunk-then-fail") {
        expect(onWorking, mode).toHaveBeenCalledTimes(1);
        expect(workingSeenBeforeStart, mode).toBe(true);
        expect(
          eventTypes.filter((type) => type === "run.started"),
          mode,
        ).toHaveLength(1);
        expect(eventTypes.indexOf("run.started"), mode).toBeLessThan(
          eventTypes.indexOf("assistant.delta"),
        );
        expect(eventTypes.indexOf("run.failed"), mode).toBeGreaterThan(
          eventTypes.indexOf("run.started"),
        );
      } else {
        expect(onWorking, mode).toHaveBeenCalledTimes(1);
        expect(workingSeenBeforeStart, mode).toBe(true);
        expect(
          eventTypes.filter((type) => type === "run.started"),
          mode,
        ).toHaveLength(1);
        expect(eventTypes.indexOf("run.completed"), mode).toBeGreaterThan(
          eventTypes.indexOf("run.started"),
        );
      }
    }
    await f.adapter.close();
  });

  it("flushes reasoning and assistant segments durably at step transitions and before steer with distinct blockIds", async () => {
    const f = await setup("replay");
    const firstPrompt = new Deferred<{ readonly stopReason: string }>();
    const secondPrompt = new Deferred<{ readonly stopReason: string }>();
    let handlers: AcpProtocolHandlers | undefined;
    let calls = 0;
    const adapter = new AcpHarnessAdapter(
      f.context.harnessInstanceId,
      {
        capabilities: {
          approvals: true,
          attachments: true,
          interruption: true,
          mcpImageContent: false,
          resume: true,
          steering: true,
          toolCalls: true,
          userInput: true,
        },
        engineLabel: "Steerable ACP",
        hooks: {
          classifyError: (error) =>
            error instanceof OpensteerError
              ? error
              : new OpensteerError({ code: "harness_error", message: String(error) }),
          permissionChoices: () => [],
        },
        launch: ({ context }) => ({
          args: ["-e", "process.stdin.resume()"],
          cwd: context.workspacePath,
          environment: context.environment,
          executable: process.execPath,
        }),
        policy: {
          accessModeIds: {
            "approval-required": "default",
            "auto-accept-edits": "default",
            auto: "auto",
            "full-access": "default",
          },
          clientCapabilities: { elicitation: true, fileSystem: "read-only", terminal: false },
          clientInfo: { name: "opensteer_test", version: "0.0.0" },
          eagerAuthentication: false,
          initializeDeadlineMs: 100,
          model: { type: "set-model" },
          protocolVersion: 1,
          resume: { method: "resume", suppressReplay: false },
          steering: "prompt",
        },
      },
      {
        createClient: ((input: { readonly handlers: AcpProtocolHandlers }) => {
          handlers = input.handlers;
          const base = fakeClient(
            "replay",
            input.handlers,
            () => undefined,
            {
              child: {} as SupervisedProcess["child"],
              exited: new Promise(() => undefined),
              stderr: (async function* () {})(),
              stdout: (async function* () {})(),
              terminate: async () => undefined,
            },
            () => undefined,
            [],
          );
          return {
            ...base,
            prompt: async (_sessionId, _blocks, _signal, promptOptions) => {
              calls += 1;
              promptOptions?.onWritten?.();
              return calls === 1 ? firstPrompt.promise : secondPrompt.promise;
            },
          };
        }) as typeof import("./protocol.js").createAcpProtocolClient,
      },
    );

    const session = await adapter.startSession(f.context);
    const observed = observe(session.events);
    const execution = session.execute(f.turn("initial prompt"));
    await vi.waitFor(() => expect(calls).toBe(1));

    // 1. Thought -> tool start flushes first reasoning block before tool.started.
    handlers!.update("new-session", {
      content: { text: "First thought", type: "text" },
      sessionUpdate: "agent_thought_chunk",
    });
    handlers!.update("new-session", {
      kind: "read",
      sessionUpdate: "tool_call",
      status: "in_progress",
      title: "Read file",
      toolCallId: "call_1",
    });
    handlers!.update("new-session", {
      sessionUpdate: "tool_call_update",
      status: "completed",
      toolCallId: "call_1",
    });
    // 2. Second thought before steer flushes when steer is admitted, with a distinct blockId.
    handlers!.update("new-session", {
      content: { text: "Pre-steer thought", type: "text" },
      sessionUpdate: "agent_thought_chunk",
    });

    await expect(
      session.steer!({
        input: {
          author: {
            displayName: "Person",
            kind: "human",
            principalId: "person:test",
            userId: createId("user"),
          },
          content: [{ text: "Change direction", type: "text" }],
          createdAt: new Date().toISOString(),
          kind: "input",
          messageId: createId("message"),
        },
      }),
    ).resolves.toBeUndefined();

    // 3. Post-steer thought -> assistant chunk flushes third reasoning block before final reply.
    handlers!.update("new-session", {
      content: { text: "Post-steer thought", type: "text" },
      sessionUpdate: "agent_thought_chunk",
    });
    handlers!.update("new-session", {
      content: { text: "Done with new direction.", type: "text" },
      sessionUpdate: "agent_message_chunk",
    });
    firstPrompt.resolve({ stopReason: "cancelled" });
    secondPrompt.resolve({ stopReason: "end_turn" });
    await execution;
    await session.stop();
    await observed.done;
    await adapter.close();
    await f.adapter.close();

    const completedReasoning = observed.events.filter(
      (
        event,
      ): event is Extract<(typeof observed.events)[number], { type: "reasoning.completed" }> =>
        event.type === "reasoning.completed",
    );
    expect(completedReasoning.map((event) => event.data.text)).toEqual([
      "First thought",
      "Pre-steer thought",
      "Post-steer thought",
    ]);
    // Every flushed reasoning segment carries a unique blockId so durable transcript items never collide.
    expect(new Set(completedReasoning.map((event) => event.data.blockId)).size).toBe(3);

    const firstReasoningIdx = observed.events.findIndex(
      (event) => event.type === "reasoning.completed" && event.data.text === "First thought",
    );
    const toolStartedIdx = observed.events.findIndex((event) => event.type === "tool.started");
    const postSteerReasoningIdx = observed.events.findIndex(
      (event) => event.type === "reasoning.completed" && event.data.text === "Post-steer thought",
    );
    const assistantIdx = observed.events.findIndex((event) => event.type === "assistant.message");
    expect(firstReasoningIdx).toBeGreaterThanOrEqual(0);
    expect(firstReasoningIdx).toBeLessThan(toolStartedIdx);
    expect(postSteerReasoningIdx).toBeLessThan(assistantIdx);
  });
});

describe("ACP elicitation and permission questions", () => {
  async function writeElicitationAgent(options: {
    readonly protocolVersion: 1 | 2;
    readonly mode:
      | "typed-form"
      | "allow-other"
      | "decline-unsupported"
      | "decline-url"
      | "cancel-on-abort"
      | "child-elicitation"
      | "permission-question";
  }): Promise<string> {
    const directory = await temporaryDirectory();
    const agent = join(directory, "elicitation-agent.mjs");
    await writeFile(
      agent,
      `
import { createInterface } from "node:readline";
const sessionId = "elicit-session";
const protocolVersion = ${options.protocolVersion};
const mode = ${JSON.stringify(options.mode)};
const send = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
let pendingPromptId;
let pendingElicitId;
createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === undefined && message.id === pendingElicitId) {
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          messageId: "msg-1",
          content: { type: "text", text: JSON.stringify(message.result ?? message.error) },
        },
      },
    });
    if (mode==="child-elicitation") send({jsonrpc:"2.0",method:"session/update",params:{sessionId,update:{sessionUpdate:"child-finished"}}});
    if (pendingPromptId !== undefined) {
      const promptId = pendingPromptId;
      pendingPromptId = undefined;
      if (protocolVersion === 2) {
        send({ jsonrpc: "2.0", id: promptId, result: {} });
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: { sessionId, update: { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" } },
        });
      } else {
        send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } });
      }
    }
    return;
  }
  if (message.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: message.id,
      result:
        protocolVersion === 2
          ? { protocolVersion: 2, info: { name: "test-v2", version: "1.0.0" }, capabilities: {} }
          : { protocolVersion: 1, agentCapabilities: {}, authMethods: [] },
    });
  } else if (message.method === "session/new") {
    send({ jsonrpc: "2.0", id: message.id, result: { sessionId, configOptions: [] } });
  } else if (message.method === "session/set_config_option") {
    send({ jsonrpc: "2.0", id: message.id, result: { configOptions: [] } });
  } else if (message.method === "session/cancel") {
    if (pendingPromptId !== undefined) {
      if (protocolVersion === 2) {
        send({ jsonrpc: "2.0", id: pendingPromptId, result: {} });
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: { sessionId, update: { sessionUpdate: "state_update", state: "idle", stopReason: "cancelled" } },
        });
      } else {
        send({ jsonrpc: "2.0", id: pendingPromptId, result: { stopReason: "cancelled" } });
      }
      pendingPromptId = undefined;
    }
  } else if (message.method === "session/prompt") {
    pendingPromptId = message.id;
    pendingElicitId = "req-1";
    if (protocolVersion === 2) {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId, update: { sessionUpdate: "state_update", state: "running" } },
      });
    }
    if (mode === "typed-form") {
      send({
        jsonrpc: "2.0",
        id: pendingElicitId,
        method: "elicitation/create",
        params: {
          sessionId,
          mode: "form",
          message: "Configure release",
          requestedSchema: {
            type: "object",
            required: ["targets", "confirm", "retries"],
            properties: {
              env: {
                type: "string",
                title: "Target environment",
                oneOf: [
                  { const: "prod", title: "Production" },
                  { const: "stage", title: "Staging" },
                ],
              },
              env_other: {
                type: "string",
                title: "Other environment",
              },
              targets: {
                type: "array",
                title: "Platforms",
                minItems: 1,
                items: {
                  anyOf: [
                    { const: "ios", title: "iOS" },
                    { const: "web", title: "Web" },
                  ],
                },
              },
              confirm: {
                type: "boolean",
                title: "Notify subscribers?",
              },
              retries: {
                type: "integer",
                title: "Retry count",
              },
              note: {
                type: "string",
                title: "Release note",
              },
            },
          },
        },
      });
    } else if (mode === "allow-other") {
      send({
        jsonrpc: "2.0",
        id: pendingElicitId,
        method: "elicitation/create",
        params: {
          sessionId,
          mode: "form",
          message: "Pick a branch",
          _meta: { "cognition.ai/allowOther": true },
          requestedSchema: {
            type: "object",
            required: ["branch"],
            properties: {
              branch: {
                type: "string",
                title: "Branch",
                enum: ["main", "next"],
              },
            },
          },
        },
      });
    } else if (mode === "decline-unsupported") {
      send({
        jsonrpc: "2.0",
        id: pendingElicitId,
        method: "elicitation/create",
        params: {
          sessionId,
          mode: "form",
          message: "Nested",
          requestedSchema: {
            type: "object",
            properties: { nested: { type: "object" } },
          },
        },
      });
    } else if (mode === "decline-url") {
      send({
        jsonrpc: "2.0",
        id: pendingElicitId,
        method: "elicitation/create",
        params: {
          sessionId,
          elicitationId: "elicit-url-1",
          mode: "url",
          message: "Open OAuth URL",
          url: "https://example.com/auth",
        },
      });
    } else if (mode === "cancel-on-abort") {
      send({
        jsonrpc: "2.0",
        id: pendingElicitId,
        method: "elicitation/create",
        params: {
          sessionId,
          mode: "form",
          message: "Wait forever",
          requestedSchema: {
            type: "object",
            required: ["name"],
            properties: { name: { type: "string", title: "Name" } },
          },
        },
      });
    } else if (mode === "child-elicitation") {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId, update: { sessionUpdate: "child-started" } },
      });
      send({
        jsonrpc: "2.0",
        id: pendingElicitId,
        method: "elicitation/create",
        params: {
          sessionId: "child-session",
          mode: "form",
          message: "Subagent question",
          requestedSchema: {
            type: "object",
            required: ["answer"],
            properties: { answer: { type: "string", title: "Subagent prompt" } },
          },
        },
      });
    } else if (mode === "permission-question") {
      send({
        jsonrpc: "2.0",
        id: pendingElicitId,
        method: "session/request_permission",
        params: {
          sessionId,
          toolCall: {
            toolCallId: "ask_perm_1",
            title: "Choose deployment mode",
            rawInput: { prompt: "How should I deploy?" },
          },
          options: [
            { optionId: "canary", name: "Canary rollout", kind: "allow_once" },
            { optionId: "full", name: "Full rollout", kind: "allow_always" },
          ],
        },
      });
    }
  } else if (message.id !== undefined) {
    send({ jsonrpc: "2.0", id: message.id, result: {} });
  }
});
`,
    );
    return agent;
  }

  async function openRealAdapter(input: {
    readonly agent: string;
    readonly protocolVersion: 1 | 2;
    readonly withChildSubagent?: boolean;
    readonly withPermissionQuestion?: boolean;
  }) {
    const directory = await temporaryDirectory();
    const workspacePath = join(directory, "workspace");
    await mkdir(workspacePath);
    const instanceId = createId("harnessInstance") as HarnessInstanceId;
    const adapter = new AcpHarnessAdapter(instanceId, {
      capabilities: {
        approvals: true,
        attachments: true,
        interruption: true,
        mcpImageContent: true,
        resume: true,
        steering: false,
        toolCalls: true,
        userInput: true,
      },
      engineLabel: "Test ACP",
      hooks: {
        classifyError: (error) =>
          error instanceof OpensteerError
            ? error
            : new OpensteerError({
                code: "harness_error",
                message: error instanceof Error ? error.message : "ACP failed",
              }),
        permissionChoices: (request: AcpPermissionRequest) =>
          request.options.map((option) => ({
            hint: "allow-once",
            label: option.label,
            optionId: option.id,
          })),
        ...(input.withChildSubagent
          ? {
              normalizeUpdate: (update: unknown) =>
                typeof update === "object" &&
                update !== null &&
                "sessionUpdate" in update &&
                (update.sessionUpdate === "child-started" ||
                  update.sessionUpdate === "child-finished")
                  ? [
                      {
                        key: "child",
                        kind: "subagent" as const,
                        state:
                          update.sessionUpdate === "child-started"
                            ? ("started" as const)
                            : ("completed" as const),
                        sessionReference: "child-session",
                      },
                    ]
                  : undefined,
            }
          : {}),
        ...(input.withPermissionQuestion
          ? {
              // Prove permission-backed user questions take precedence over auto-allow disposition.
              permissionDisposition: () => "allow" as const,
              extractPermissionQuestion: (request: AcpPermissionRequest) =>
                request.toolCall.id.startsWith("ask_perm_")
                  ? {
                      title: request.toolCall.title ?? "Question",
                      field: {
                        id: "choice",
                        prompt: "How should I deploy?",
                        choices: request.options.map((option) => ({
                          value: option.id,
                          label: option.label,
                        })),
                        custom: false,
                        multiSelect: false,
                        secret: false,
                      },
                      respond: (answers: Readonly<Record<string, readonly string[]>>) =>
                        answers.choice?.[0] ?? null,
                    }
                  : undefined,
            }
          : {}),
      },
      launch: ({ context }) => ({
        args: [input.agent],
        cwd: context.workspacePath,
        environment: context.environment,
        executable: process.execPath,
      }),
      policy: {
        accessModeIds: {
          "approval-required": "auto",
          "auto-accept-edits": "auto",
          auto: "auto",
          "full-access": "full",
        },
        clientCapabilities: { elicitation: true, fileSystem: "read-only", terminal: false },
        clientInfo: { name: "opensteer_test", version: "0.0.0" },
        eagerAuthentication: false,
        initializeDeadlineMs: 1_000,
        model: { type: "set-model" },
        protocolVersion: input.protocolVersion,
        resume: { method: "load", suppressReplay: true },
      },
    });
    const environment = { PATH: process.env.PATH ?? "" };
    const context: HarnessSessionContext = {
      accessMode: "full-access",
      agentTools: {
        tools: [],
        toolsRevision: "test",
        instructions: "",
        skills: [],
        token: "token",
        url: "https://host/mcp",
      },
      commandEnvironment: {},
      environment,
      environmentId: createId("environment"),
      harnessInstanceId: instanceId,
      history: [],
      historyWindow: { byteCount: 0, hasEarlier: false, itemCount: 0 },
      instructions: undefined,
      machineAccessNotice: "No other computers are reachable.",
      modelSelection: ModelSelectionSchema.parse({
        modelId: "model",
        options: {},
        providerId: "test",
      }),
      personalContext: true,
      personLineage: true,
      platformGuide: "Guide.",
      providerState: {
        continuationKey: "test-store",
        kind: "ambient",
        providerHomeDirectory: undefined,
        privateStateRoot: directory,
        store: { directory, id: "test-store" },
      },
      signal: new AbortController().signal,
      skills: undefined,
      threadId: createId("thread"),
      threadStateDirectory: join(directory, "thread-state"),
      workspacePath,
      wrapProcessLaunch: (launch) => launch,
      writableRoots: [workspacePath],
    };
    const turn = (text: string, signal = new AbortController().signal): HarnessRunInput => ({
      context: {
        assignment: null,
        threadState: { previousAssignment: null, previousRun: null },
        startedAt: "2026-08-22T00:00:00.000Z",
      },
      environment,
      inputs: [
        {
          author: {
            displayName: "Person",
            kind: "human",
            principalId: "person:test",
            userId: createId("user"),
          },
          content: [{ text, type: "text" }],
          createdAt: new Date().toISOString(),
          kind: "input",
          messageId: createId("message"),
        },
      ],
      reports: { messages: [], omittedCount: 0, throughSequence: null },
      requestedBy: createId("user"),
      runId: createId("run"),
      signal,
    });
    return { adapter, context, turn };
  }

  it.each([1, 2] as const)(
    "round-trips typed elicitation forms and rejects invalid answers before settling (ACP v%i)",
    async (protocolVersion) => {
      const agent = await writeElicitationAgent({ mode: "typed-form", protocolVersion });
      const { adapter, context, turn } = await openRealAdapter({ agent, protocolVersion });
      const session = await adapter.startSession(context);
      const observed = observe(session.events);
      try {
        const execution = session.execute(turn("Ask me"));
        await vi.waitFor(() =>
          expect(observed.events.some((event) => event.type === "request.opened")).toBe(true),
        );
        const opened = observed.events.find((event) => event.type === "request.opened");
        if (opened?.type !== "request.opened") throw new Error("Expected request.opened");
        expect(opened.data.request.kind).toBe("harness.input");
        expect(opened.data.request.presentation).toMatchObject({
          kind: "form",
          title: "Configure release",
          fields: [
            {
              id: "env",
              prompt: "Target environment",
              custom: true,
              multiSelect: false,
              required: false,
              choices: [
                { value: "prod", label: "Production" },
                { value: "stage", label: "Staging" },
              ],
            },
            {
              id: "targets",
              prompt: "Platforms",
              custom: false,
              multiSelect: true,
              choices: [
                { value: "ios", label: "iOS" },
                { value: "web", label: "Web" },
              ],
            },
            {
              id: "confirm",
              prompt: "Notify subscribers?",
              custom: false,
              multiSelect: false,
              choices: [
                { value: "true", label: "Yes" },
                { value: "false", label: "No" },
              ],
            },
            {
              id: "retries",
              prompt: "Retry count",
              custom: false,
              multiSelect: false,
            },
            {
              id: "note",
              prompt: "Release note",
              custom: false,
              multiSelect: false,
              required: false,
            },
          ],
        });

        await expect(
          session.resolveRequest(opened.data.request.id, {
            kind: "form",
            answers: {
              env: ["qa-cluster"],
              targets: ["ios"],
              confirm: ["true"],
              retries: ["not-a-number"],
            },
          }),
        ).rejects.toMatchObject({ code: "bad_request" });

        await session.resolveRequest(opened.data.request.id, {
          kind: "form",
          answers: {
            env: ["qa-cluster"],
            targets: ["ios"],
            confirm: ["true"],
            retries: ["3"],
          },
        });
        await execution;
        const assistantText = observed.events
          .flatMap((event) =>
            event.type === "assistant.message"
              ? event.data.content.flatMap((part) => (part.type === "text" ? [part.text] : []))
              : [],
          )
          .join("");
        expect(JSON.parse(assistantText)).toEqual({
          action: "accept",
          content: {
            env_other: "qa-cluster",
            targets: ["ios"],
            confirm: true,
            retries: 3,
          },
        });
      } finally {
        await session.stop();
        await observed.done;
        await adapter.close();
      }
    },
  );

  it("propagates _meta['cognition.ai/allowOther'] through protocol.ts into custom choice input", async () => {
    const agent = await writeElicitationAgent({ mode: "allow-other", protocolVersion: 1 });
    const { adapter, context, turn } = await openRealAdapter({ agent, protocolVersion: 1 });
    const session = await adapter.startSession(context);
    const observed = observe(session.events);
    try {
      const execution = session.execute(turn("Pick branch"));
      await vi.waitFor(() =>
        expect(observed.events.some((event) => event.type === "request.opened")).toBe(true),
      );
      const opened = observed.events.find((event) => event.type === "request.opened");
      if (opened?.type !== "request.opened" || opened.data.request.presentation.kind !== "form")
        throw new Error("Expected form request");
      expect(opened.data.request.presentation.fields[0]?.custom).toBe(true);
      await session.resolveRequest(opened.data.request.id, {
        kind: "form",
        answers: { branch: ["feature/custom"] },
      });
      await execution;
      const assistantText = observed.events
        .flatMap((event) =>
          event.type === "assistant.message"
            ? event.data.content.flatMap((part) => (part.type === "text" ? [part.text] : []))
            : [],
        )
        .join("");
      expect(JSON.parse(assistantText)).toEqual({
        action: "accept",
        content: { branch: "feature/custom" },
      });
    } finally {
      await session.stop();
      await observed.done;
      await adapter.close();
    }
  });

  it.each(["decline-unsupported", "decline-url"] as const)(
    "declines %s elicitation without opening a Request",
    async (mode) => {
      const agent = await writeElicitationAgent({ mode, protocolVersion: 1 });
      const { adapter, context, turn } = await openRealAdapter({ agent, protocolVersion: 1 });
      const session = await adapter.startSession(context);
      const observed = observe(session.events);
      try {
        await session.execute(turn("Decline me"));
        expect(observed.events.some((event) => event.type === "request.opened")).toBe(false);
        const assistantText = observed.events
          .flatMap((event) =>
            event.type === "assistant.message"
              ? event.data.content.flatMap((part) => (part.type === "text" ? [part.text] : []))
              : [],
          )
          .join("");
        expect(JSON.parse(assistantText)).toEqual({ action: "decline" });
      } finally {
        await session.stop();
        await observed.done;
        await adapter.close();
      }
    },
  );

  it("cancels a pending elicitation cleanly when the Run is interrupted", async () => {
    const agent = await writeElicitationAgent({ mode: "cancel-on-abort", protocolVersion: 1 });
    const { adapter, context, turn } = await openRealAdapter({ agent, protocolVersion: 1 });
    const session = await adapter.startSession(context);
    const observed = observe(session.events);
    try {
      const controller = new AbortController();
      const execution = session.execute(turn("Interrupt me", controller.signal));
      await vi.waitFor(() =>
        expect(observed.events.some((event) => event.type === "request.opened")).toBe(true),
      );
      controller.abort(new Error("user stopped"));
      await execution;
      expect(observed.events.some((event) => event.type === "run.interrupted")).toBe(true);
    } finally {
      await session.stop();
      await observed.done;
      await adapter.close();
    }
  });

  it("attributes a subagent session elicitation to its originatingNodeId", async () => {
    const agent = await writeElicitationAgent({ mode: "child-elicitation", protocolVersion: 1 });
    const { adapter, context, turn } = await openRealAdapter({
      agent,
      protocolVersion: 1,
      withChildSubagent: true,
    });
    const session = await adapter.startSession(context);
    const observed = observe(session.events);
    try {
      const execution = session.execute(turn("Subagent ask"));
      await vi.waitFor(() =>
        expect(observed.events.some((event) => event.type === "request.opened")).toBe(true),
      );
      const started = observed.events.find((event) => event.type === "node.started");
      const opened = observed.events.find((event) => event.type === "request.opened");
      if (started?.type !== "node.started" || opened?.type !== "request.opened")
        throw new Error("Expected node.started and request.opened");
      expect(opened.data.request.originatingNodeId).toBe(started.data.nodeId);
      await session.resolveRequest(opened.data.request.id, {
        kind: "form",
        answers: { answer: ["Go ahead"] },
      });
      await execution;
    } finally {
      await session.stop();
      await observed.done;
      await adapter.close();
    }
  });

  it("routes permission-backed questions through extractPermissionQuestion ahead of permissionDisposition", async () => {
    const agent = await writeElicitationAgent({ mode: "permission-question", protocolVersion: 1 });
    const { adapter, context, turn } = await openRealAdapter({
      agent,
      protocolVersion: 1,
      withPermissionQuestion: true,
    });
    const session = await adapter.startSession(context);
    const observed = observe(session.events);
    try {
      const execution = session.execute(turn("Ask permission question"));
      await vi.waitFor(() =>
        expect(observed.events.some((event) => event.type === "request.opened")).toBe(true),
      );
      const opened = observed.events.find((event) => event.type === "request.opened");
      if (opened?.type !== "request.opened") throw new Error("Expected request.opened");
      expect(opened.data.request.kind).toBe("harness.input");
      expect(opened.data.request.presentation).toMatchObject({
        kind: "form",
        title: "Choose deployment mode",
        fields: [
          {
            id: "choice",
            prompt: "How should I deploy?",
            custom: false,
            choices: [
              { value: "canary", label: "Canary rollout" },
              { value: "full", label: "Full rollout" },
            ],
          },
        ],
      });
      await session.resolveRequest(opened.data.request.id, {
        kind: "form",
        answers: { choice: ["canary"] },
      });
      await execution;
      const assistantText = observed.events
        .flatMap((event) =>
          event.type === "assistant.message"
            ? event.data.content.flatMap((part) => (part.type === "text" ? [part.text] : []))
            : [],
        )
        .join("");
      expect(JSON.parse(assistantText)).toEqual({
        outcome: { outcome: "selected", optionId: "canary" },
      });
    } finally {
      await session.stop();
      await observed.done;
      await adapter.close();
    }
  });
});

describe("ACP reply-ended and background phase", () => {
  interface ControlledPrompt {
    readonly deferred: Deferred<{ readonly stopReason: string }>;
  }

  async function openControlled(options?: {
    readonly holdAssistant?: boolean;
    readonly mapUsageAsReplyEnded?: boolean;
    readonly rejectSteerWithBusy?: boolean;
    readonly toolHoldsCompletion?: (call: {
      readonly id: string;
      readonly kind?: string;
      readonly rawInput?: unknown;
      readonly title?: string;
    }) => boolean;
  }) {
    const directory = await mkdtemp(join(tmpdir(), "opensteer-acp-reply-ended-"));
    directories.push(directory);
    const workspacePath = join(directory, "workspace");
    await mkdir(workspacePath);
    const instanceId = createId("harnessInstance") as HarnessInstanceId;
    const environment = { PATH: process.env.PATH ?? "" };
    let handlers: AcpProtocolHandlers | undefined;
    const processExited = new Deferred<{
      readonly code: number | null;
      readonly signal: NodeJS.Signals | null;
    }>();
    const fakeStderr = new PassThrough();
    const fakeProc: SupervisedProcess = {
      child: {
        stderr: fakeStderr,
        stdin: new Writable({
          write(_chunk, _encoding, callback) {
            callback();
          },
        }),
        stdout: new PassThrough(),
      } as unknown as SupervisedProcess["child"],
      exited: processExited.promise,
      stderr: (async function* () {})(),
      stdout: (async function* () {})(),
      terminate: async () => {
        fakeStderr.end();
        processExited.resolve({ code: 1, signal: null });
      },
    };
    const activePrompts: ControlledPrompt[] = [];
    const mapReplyEnded = options?.mapUsageAsReplyEnded ?? true;
    const adapter = new AcpHarnessAdapter(
      instanceId,
      {
        capabilities: {
          approvals: true,
          attachments: true,
          interruption: true,
          mcpImageContent: true,
          resume: true,
          steering: true,
          toolCalls: true,
          userInput: true,
        },
        engineLabel: "Antigravity",
        hooks: {
          classifyError: (error) =>
            new OpensteerError({
              cause: error,
              code: "harness_error",
              message: error instanceof Error ? error.message : "ACP error",
            }),
          ...(options?.holdAssistant
            ? {
                holdAssistant: {
                  deadlineMs: 500,
                  maxCharacters: 256,
                  settle: () => ({ status: "succeeded" }),
                },
              }
            : {}),
          normalizeUpdate: (update) => {
            if (
              typeof update === "object" &&
              update !== null &&
              "sessionUpdate" in update &&
              (update.sessionUpdate === "child-started" ||
                update.sessionUpdate === "child-finished")
            ) {
              return [
                {
                  key: "child-1",
                  kind: "subagent",
                  sessionReference: "child-session",
                  state: update.sessionUpdate === "child-started" ? "started" : "completed",
                  title: "Child worker",
                },
              ];
            }
            if (
              mapReplyEnded &&
              typeof update === "object" &&
              update !== null &&
              "sessionUpdate" in update &&
              (update as { sessionUpdate: unknown }).sessionUpdate === "usage_update"
            ) {
              return [...normalizeAcpUpdate(update), { kind: "reply-ended" }];
            }
            return normalizeAcpUpdate(update);
          },
          permissionChoices: (request) =>
            request.options.map((option) => ({
              hint: "allow-once" as const,
              label: option.label,
              optionId: option.id,
            })),
          permissionDisposition: () => "ask",
          ...(options?.toolHoldsCompletion
            ? { toolHoldsCompletion: options.toolHoldsCompletion }
            : {}),
        },
        launch: () => ({ args: [], cwd: workspacePath, environment, executable: "fake-acp" }),
        policy: {
          accessModeIds: {
            "approval-required": "default",
            "auto-accept-edits": "auto_edit",
            auto: "auto",
            "full-access": "yolo",
          },
          clientCapabilities: { elicitation: true, fileSystem: "read-only", terminal: false },
          clientInfo: { name: "opensteer", version: "0.0.0" },
          eagerAuthentication: false,
          initializeDeadlineMs: 1_000,
          model: { type: "set-model" },
          protocolVersion: 1,
          resume: { method: "resume", suppressReplay: false },
          steering: "prompt",
        },
      },
      {
        createClient: ((input: { readonly handlers: AcpProtocolHandlers }) => {
          handlers = input.handlers;
          const client: AcpProtocolClient = {
            version: 1,
            authenticate: async () => undefined,
            cancel: async () => {
              for (const entry of activePrompts)
                entry.deferred.resolve({ stopReason: "cancelled" });
            },
            close: () => undefined,
            closeSession: async () => undefined,
            initialize: async () => ({
              agentCapabilities: {},
              authMethods: [],
              metadata: {},
              protocolVersion: 1,
            }),
            logout: async () => undefined,
            newSession: async () => ({
              configOptions: [],
              metadata: {},
              sessionId: "root-session",
            }),
            prompt: async (_sessionId, _blocks, _signal, promptOptions) => {
              promptOptions?.onWritten?.();
              if (activePrompts.length > 0 && options?.rejectSteerWithBusy) {
                throw new RequestError(-32602, "Session is busy");
              }
              const deferred = new Deferred<{ readonly stopReason: string }>();
              activePrompts.push({ deferred });
              return deferred.promise;
            },
            resumeSession: async (reference) => ({
              configOptions: [],
              metadata: {},
              sessionId: reference,
            }),
            setConfigOption: async () => [],
            setMode: async () => undefined,
            setModel: async () => undefined,
          };
          return client;
        }) as typeof createAcpProtocolClient,
        spawn: () => fakeProc,
      },
    );
    const context: HarnessSessionContext = {
      accessMode: "full-access",
      agentTools: {
        instructions: "Host instructions",
        skills: ["opensteer:plugins"],
        token: "agent-token",
        tools: ["opensteer_task_read"],
        toolsRevision: "v1",
        url: "https://host/mcp",
      },
      commandEnvironment: {},
      environment,
      environmentId: createId("environment"),
      harnessInstanceId: instanceId,
      history: [],
      historyWindow: { byteCount: 0, hasEarlier: false, itemCount: 0 },
      instructions: undefined,
      machineAccessNotice: "No other computers are reachable.",
      modelSelection: ModelSelectionSchema.parse({
        modelId: "model",
        options: {},
        providerId: "test",
      }),
      personLineage: false,
      personalContext: false,
      platformGuide: "Opensteer guide.",
      providerState: {
        continuationKey: "test-store",
        kind: "ambient",
        privateStateRoot: directory,
        providerHomeDirectory: undefined,
        store: { directory, id: "test-store" },
      },
      signal: new AbortController().signal,
      skills: undefined,
      threadId: createId("thread"),
      threadStateDirectory: join(directory, "thread-state"),
      workspacePath,
      wrapProcessLaunch: (launch) => launch,
      writableRoots: [workspacePath],
    };
    const turn = (text: string, signal = new AbortController().signal): HarnessRunInput => ({
      context: {
        assignment: null,
        startedAt: "2026-12-08T00:00:00.000Z",
        threadState: { previousAssignment: null, previousRun: null },
      },
      environment,
      inputs: [
        {
          author: {
            displayName: "Person",
            kind: "human",
            principalId: "person:test",
            userId: createId("user"),
          },
          content: [{ text, type: "text" }],
          createdAt: "2026-12-08T00:00:00.000Z",
          kind: "input",
          messageId: createId("message"),
        },
      ],
      reports: { messages: [], omittedCount: 0, throughSequence: null },
      requestedBy: createId("user"),
      runId: createId("run"),
      signal,
    });
    const steerInput = (text: string) => ({
      attachments: new Map(),
      input: {
        author: {
          displayName: "Person",
          kind: "human" as const,
          principalId: "person:test",
          userId: createId("user"),
        },
        content: [{ text, type: "text" as const }],
        createdAt: "2026-12-08T00:00:01.000Z",
        kind: "input" as const,
        messageId: createId("message"),
      },
    });
    return {
      adapter,
      context,
      activePrompts,
      get handlers() {
        return handlers!;
      },
      get process() {
        return fakeProc;
      },
      steerInput,
      turn,
    };
  }

  const flushMicrotasks = async () => {
    await Promise.resolve();
    await Promise.resolve();
  };

  it.each(["closing", "tool", "thought", "normal tool", "background", "steer", "interim"] as const)(
    "promotes only earlier root answers across %s activity",
    async (scenario) => {
      const f = await openControlled();
      const session = await f.adapter.startSession(f.context);
      const observed = observe(session.events);
      const update = (text: string, thought = false) =>
        f.handlers.update("root-session", {
          sessionUpdate: thought ? "agent_thought_chunk" : "agent_message_chunk",
          content: { text, type: "text" },
        });
      const end = () =>
        f.handlers.update("root-session", {
          sessionUpdate: "usage_update",
          size: 10000,
          used: 500,
        });
      const tool = (id: string, open = false) =>
        f.handlers.update("root-session", {
          sessionUpdate: "tool_call",
          title: "run_command",
          kind: "execute",
          toolCallId: id,
          status: open ? "in_progress" : "completed",
        });
      const phases = () =>
        observed.events.filter((event) => event.type === "assistant.message.phase");
      const answer = "The report contains all requested figures and the totals match. ".repeat(4);
      try {
        const running = session.execute(f.turn("Work"));
        await vi.waitFor(() => expect(f.activePrompts).toHaveLength(1));
        if (scenario === "background") tool("background", true);
        update(
          scenario === "interim"
            ? "Let me check."
            : scenario === "closing"
              ? "First answer."
              : answer,
        );
        if (scenario === "normal tool") tool("foreground");
        end();
        if (scenario === "steer") await session.steer!(f.steerInput("Change direction"));
        if (scenario === "thought") update("Checking.", true);
        if (scenario === "tool" || scenario === "normal tool" || scenario === "background")
          tool("after");
        if (scenario === "background")
          f.handlers.update("root-session", {
            sessionUpdate: "tool_call_update",
            toolCallId: "background",
            status: "completed",
          });
        update(scenario === "interim" ? answer : "Done.");
        end();
        const promote = scenario === "closing" || scenario === "tool" || scenario === "thought";
        await vi.waitFor(() =>
          expect(observed.events.filter((e) => e.type === "assistant.message")).toHaveLength(2),
        );
        if (promote) await vi.waitFor(() => expect(phases()).toHaveLength(1));
        for (const prompt of f.activePrompts)
          prompt.deferred.resolve({
            stopReason: scenario === "closing" ? "cancelled" : "end_turn",
          });
        await running;
        const first = observed.events.find((e) => e.type === "assistant.message");
        expect(phases().map((e) => e.data)).toEqual(
          promote ? [{ messageId: first?.data.messageId, phase: "final_answer" }] : [],
        );
      } finally {
        await session.stop();
        await observed.done;
        await f.adapter.close();
      }
    },
  );

  it("never promotes pre-tool progress notes separated by thought chunks before a tool starts", async () => {
    const f = await openControlled();
    const session = await f.adapter.startSession(f.context);
    const observed = observe(session.events);
    try {
      const running = session.execute(f.turn("Check config and run tests"));
      await vi.waitFor(() => expect(f.activePrompts).toHaveLength(1));
      f.handlers.update("root-session", {
        sessionUpdate: "agent_message_chunk",
        content: { text: "Let me check the config first.", type: "text" },
      });
      f.handlers.update("root-session", {
        sessionUpdate: "agent_thought_chunk",
        content: { text: "Now running the tests.", type: "text" },
      });
      f.handlers.update("root-session", {
        sessionUpdate: "agent_message_chunk",
        content: { text: "Now I'll run the test suite.", type: "text" },
      });
      f.handlers.update("root-session", {
        sessionUpdate: "tool_call",
        title: "run_command",
        kind: "execute",
        toolCallId: "test-cmd",
        status: "completed",
      });
      f.handlers.update("root-session", {
        sessionUpdate: "agent_message_chunk",
        content: { text: "All tests pass.", type: "text" },
      });
      f.handlers.update("root-session", {
        sessionUpdate: "usage_update",
        size: 10000,
        used: 500,
      });
      f.activePrompts[0]!.deferred.resolve({ stopReason: "end_turn" });
      await running;
      expect(observed.events.filter((e) => e.type === "assistant.message.phase")).toEqual([]);
    } finally {
      await session.stop();
      await observed.done;
      await f.adapter.close();
    }
  });

  it("flushes assistant and reasoning immediately on reply-ended without duplicating at prompt finish", async () => {
    const f = await openControlled();
    const session = await f.adapter.startSession(f.context);
    const observed = observe(session.events);
    try {
      const running = session.execute(f.turn("Status"));
      await vi.waitFor(() => expect(f.activePrompts).toHaveLength(1));

      f.handlers.update("root-session", {
        content: { text: "Checking counts", type: "text" },
        sessionUpdate: "agent_thought_chunk",
      });
      f.handlers.update("root-session", {
        content: { text: "All done.", type: "text" },
        sessionUpdate: "agent_message_chunk",
      });
      f.handlers.update("root-session", {
        sessionUpdate: "usage_update",
        size: 1_048_576,
        used: 9_000,
      });

      await vi.waitFor(() =>
        expect(observed.events.some((event) => event.type === "assistant.message")).toBe(true),
      );
      expect(observed.events.filter((event) => event.type === "reasoning.completed")).toHaveLength(
        1,
      );
      expect(observed.events.filter((event) => event.type === "assistant.message")).toHaveLength(1);
      expect(observed.events.some((event) => event.type === "run.phase")).toBe(false);

      f.activePrompts[0]!.deferred.resolve({ stopReason: "end_turn" });
      await running;
      expect(observed.events.filter((event) => event.type === "assistant.message")).toHaveLength(1);
      expect(observed.events.filter((event) => event.type === "reasoning.completed")).toHaveLength(
        1,
      );
    } finally {
      await session.stop();
      await observed.done;
      await f.adapter.close();
    }
  });

  it("flushes thought-only reply immediately on reply-ended", async () => {
    const f = await openControlled();
    const session = await f.adapter.startSession(f.context);
    const observed = observe(session.events);
    try {
      const running = session.execute(f.turn("Think"));
      await vi.waitFor(() => expect(f.activePrompts).toHaveLength(1));

      f.handlers.update("root-session", {
        content: { text: "Weighing options", type: "text" },
        sessionUpdate: "agent_thought_chunk",
      });
      f.handlers.update("root-session", {
        sessionUpdate: "usage_update",
        size: 1_048_576,
        used: 9_000,
      });

      await vi.waitFor(() =>
        expect(observed.events.some((event) => event.type === "reasoning.completed")).toBe(true),
      );
      expect(observed.events.some((event) => event.type === "run.phase")).toBe(false);

      f.activePrompts[0]!.deferred.resolve({ stopReason: "end_turn" });
      await running;
      expect(observed.events.filter((event) => event.type === "reasoning.completed")).toHaveLength(
        1,
      );
    } finally {
      await session.stop();
      await observed.done;
      await f.adapter.close();
    }
  });

  it("never emits run.phase during a normal foreground tool turn", async () => {
    const f = await openControlled();
    const session = await f.adapter.startSession(f.context);
    const observed = observe(session.events);
    try {
      const running = session.execute(f.turn("Read a file"));
      await vi.waitFor(() => expect(f.activePrompts).toHaveLength(1));

      f.handlers.update("root-session", {
        kind: "read",
        sessionUpdate: "tool_call",
        status: "in_progress",
        title: "Running read_file",
        toolCallId: "read-1",
      });
      f.handlers.update("root-session", {
        sessionUpdate: "usage_update",
        size: 1_048_576,
        used: 9_000,
      });
      f.handlers.update("root-session", {
        sessionUpdate: "tool_call_update",
        status: "completed",
        toolCallId: "read-1",
      });
      f.handlers.update("root-session", {
        content: { text: "Read complete.", type: "text" },
        sessionUpdate: "agent_message_chunk",
      });
      f.handlers.update("root-session", {
        sessionUpdate: "usage_update",
        size: 1_048_576,
        used: 9_500,
      });
      f.activePrompts[0]!.deferred.resolve({ stopReason: "end_turn" });
      await running;

      expect(observed.events.some((event) => event.type === "run.phase")).toBe(false);
    } finally {
      await session.stop();
      await observed.done;
      await f.adapter.close();
    }
  });

  it("emits assistant.message before run.phase: background and returns to turn on wake, new tool, or permission", async () => {
    const f = await openControlled();
    const session = await f.adapter.startSession(f.context);
    const observed = observe(session.events);
    try {
      const running = session.execute(f.turn("Watch background work"));
      await vi.waitFor(() => expect(f.activePrompts).toHaveLength(1));

      // Background tools start, then reply ends with status text while tools remain open.
      f.handlers.update("root-session", {
        kind: "execute",
        sessionUpdate: "tool_call",
        status: "in_progress",
        title: "python3 work.py",
        toolCallId: "bg-cmd",
      });
      f.handlers.update("root-session", {
        kind: "other",
        sessionUpdate: "tool_call",
        status: "in_progress",
        title: "Running schedule",
        toolCallId: "sched-1",
      });
      f.handlers.update("root-session", {
        content: { text: "Still running; waiting on the timer.", type: "text" },
        sessionUpdate: "agent_message_chunk",
      });
      f.handlers.update("root-session", {
        sessionUpdate: "usage_update",
        size: 1_048_576,
        used: 10_000,
      });

      await vi.waitFor(() =>
        expect(
          observed.events.some(
            (event) => event.type === "run.phase" && event.data.phase === "background",
          ),
        ).toBe(true),
      );
      const msgIdx = observed.events.findIndex((event) => event.type === "assistant.message");
      const bgIdx = observed.events.findIndex(
        (event) => event.type === "run.phase" && event.data.phase === "background",
      );
      expect(bgIdx).toBeGreaterThan(msgIdx);
      expect(observed.events[bgIdx]).toMatchObject({
        data: { holdsCompletion: true, phase: "background" },
        type: "run.phase",
      });

      // Terminal frame for the schedule alone stays in background.
      f.handlers.update("root-session", {
        sessionUpdate: "tool_call_update",
        status: "completed",
        toolCallId: "sched-1",
      });
      await vi.waitFor(() =>
        expect(
          observed.events.some(
            (event) => event.type === "tool.completed" && event.data.callId === "sched-1",
          ),
        ).toBe(true),
      );
      expect(observed.events.filter((event) => event.type === "run.phase")).toHaveLength(1);

      // Wake chunk flips to turn before assistant.delta.
      f.handlers.update("root-session", {
        content: { text: "Timer fired; checking.", type: "text" },
        sessionUpdate: "agent_message_chunk",
      });
      f.handlers.update("root-session", {
        sessionUpdate: "usage_update",
        size: 1_048_576,
        used: 10_500,
      });
      await vi.waitFor(() =>
        expect(observed.events.filter((event) => event.type === "run.phase")).toHaveLength(3),
      );
      const firstTurnIdx = observed.events.findIndex(
        (event, idx) => idx > bgIdx && event.type === "run.phase" && event.data.phase === "turn",
      );
      const wakeDeltaIdx = observed.events.findIndex(
        (event, idx) =>
          idx > bgIdx &&
          event.type === "assistant.delta" &&
          event.data.text === "Timer fired; checking.",
      );
      expect(wakeDeltaIdx).toBeGreaterThan(firstTurnIdx);

      // New root tool flips from background back to turn before tool.started.
      const secondBgIdx = observed.events.findLastIndex(
        (event) => event.type === "run.phase" && event.data.phase === "background",
      );
      f.handlers.update("root-session", {
        kind: "read",
        sessionUpdate: "tool_call",
        status: "in_progress",
        title: "Running read_file",
        toolCallId: "read-2",
      });
      f.handlers.update("root-session", {
        sessionUpdate: "tool_call_update",
        status: "completed",
        toolCallId: "read-2",
      });
      f.handlers.update("root-session", {
        content: { text: "Back to waiting.", type: "text" },
        sessionUpdate: "agent_message_chunk",
      });
      f.handlers.update("root-session", {
        sessionUpdate: "usage_update",
        size: 1_048_576,
        used: 11_000,
      });
      await vi.waitFor(() =>
        expect(
          observed.events.some(
            (event, idx) =>
              idx > secondBgIdx && event.type === "run.phase" && event.data.phase === "background",
          ),
        ).toBe(true),
      );
      const toolTurnIdx = observed.events.findIndex(
        (event, idx) =>
          idx > secondBgIdx && event.type === "run.phase" && event.data.phase === "turn",
      );
      const toolStartIdx = observed.events.findIndex(
        (event) => event.type === "tool.started" && event.data.callId === "read-2",
      );
      expect(toolStartIdx).toBeGreaterThan(toolTurnIdx);

      // Root permission request flips from background to turn before request.opened.
      const thirdBgIdx = observed.events.findLastIndex(
        (event) => event.type === "run.phase" && event.data.phase === "background",
      );
      const permissionPromise = f.handlers.permission(
        {
          options: [{ id: "allow", kind: "allow_once", label: "Allow" }],
          toolCall: { id: "perm-1", kind: "execute", title: "Run rm" },
        },
        new AbortController().signal,
      );
      await vi.waitFor(() =>
        expect(observed.events.some((event) => event.type === "request.opened")).toBe(true),
      );
      const permTurnIdx = observed.events.findIndex(
        (event, idx) =>
          idx > thirdBgIdx && event.type === "run.phase" && event.data.phase === "turn",
      );
      const permOpenIdx = observed.events.findIndex((event) => event.type === "request.opened");
      expect(permOpenIdx).toBeGreaterThan(permTurnIdx);

      const opened = observed.events[permOpenIdx];
      if (opened?.type !== "request.opened") throw new Error("Expected request.opened");
      await session.resolveRequest(opened.data.request.id, {
        kind: "choice",
        optionId: "allow",
      });
      expect(await permissionPromise).toBe("allow");

      f.activePrompts[0]!.deferred.resolve({ stopReason: "end_turn" });
      await running;
      expect(observed.events.some((event) => event.type === "run.completed")).toBe(true);
    } finally {
      await session.stop();
      await observed.done;
      await f.adapter.close();
    }
  });

  it("sets holdsCompletion: false when only a daemon tool remains open on background entry", async () => {
    const f = await openControlled({
      toolHoldsCompletion: (call) =>
        !(
          call.kind === "execute" &&
          typeof call.rawInput === "object" &&
          call.rawInput !== null &&
          (call.rawInput as { IsDaemon?: unknown }).IsDaemon === true
        ),
    });
    const session = await f.adapter.startSession(f.context);
    const observed = observe(session.events);
    try {
      const running = session.execute(f.turn("Start dev server"));
      await vi.waitFor(() => expect(f.activePrompts).toHaveLength(1));

      f.handlers.update("root-session", {
        kind: "execute",
        rawInput: { CommandLine: "pnpm dev", IsDaemon: true },
        sessionUpdate: "tool_call",
        status: "in_progress",
        title: "pnpm dev",
        toolCallId: "daemon-1",
      });
      f.handlers.update("root-session", {
        content: { text: "Dev server is running on port 3000.", type: "text" },
        sessionUpdate: "agent_message_chunk",
      });
      f.handlers.update("root-session", {
        sessionUpdate: "usage_update",
        size: 1_048_576,
        used: 8_000,
      });

      await vi.waitFor(() =>
        expect(
          observed.events.some(
            (event) => event.type === "run.phase" && event.data.phase === "background",
          ),
        ).toBe(true),
      );
      expect(observed.events.find((event) => event.type === "run.phase")).toMatchObject({
        data: { holdsCompletion: false, phase: "background" },
        type: "run.phase",
      });

      f.activePrompts[0]!.deferred.resolve({ stopReason: "end_turn" });
      await running;
    } finally {
      await session.stop();
      await observed.done;
      await f.adapter.close();
    }
  });

  it("flips to turn on admitted steer from background and stays background on explicit steer refusal", async () => {
    const admitted = await openControlled();
    const admittedSession = await admitted.adapter.startSession(admitted.context);
    const admittedObserved = observe(admittedSession.events);
    try {
      const running = admittedSession.execute(admitted.turn("Start background"));
      await vi.waitFor(() => expect(admitted.activePrompts).toHaveLength(1));
      admitted.handlers.update("root-session", {
        kind: "execute",
        sessionUpdate: "tool_call",
        status: "in_progress",
        title: "sleep 60",
        toolCallId: "bg-1",
      });
      admitted.handlers.update("root-session", {
        content: { text: "Sleeping.", type: "text" },
        sessionUpdate: "agent_message_chunk",
      });
      admitted.handlers.update("root-session", {
        sessionUpdate: "usage_update",
        size: 1_048_576,
        used: 9_000,
      });
      await vi.waitFor(() =>
        expect(
          admittedObserved.events.some(
            (event) => event.type === "run.phase" && event.data.phase === "background",
          ),
        ).toBe(true),
      );
      await admittedSession.steer?.(admitted.steerInput("How is it going?"));
      expect(
        admittedObserved.events
          .filter((event) => event.type === "run.phase")
          .map((e) => e.data.phase),
      ).toEqual(["background", "turn"]);

      for (const prompt of admitted.activePrompts)
        prompt.deferred.resolve({ stopReason: "end_turn" });
      await running;
    } finally {
      await admittedSession.stop();
      await admittedObserved.done;
      await admitted.adapter.close();
    }

    const refused = await openControlled({ rejectSteerWithBusy: true });
    const refusedSession = await refused.adapter.startSession(refused.context);
    const refusedObserved = observe(refusedSession.events);
    try {
      const running = refusedSession.execute(refused.turn("Start background"));
      await vi.waitFor(() => expect(refused.activePrompts).toHaveLength(1));
      refused.handlers.update("root-session", {
        kind: "execute",
        sessionUpdate: "tool_call",
        status: "in_progress",
        title: "sleep 60",
        toolCallId: "bg-2",
      });
      refused.handlers.update("root-session", {
        content: { text: "Sleeping.", type: "text" },
        sessionUpdate: "agent_message_chunk",
      });
      refused.handlers.update("root-session", {
        sessionUpdate: "usage_update",
        size: 1_048_576,
        used: 9_000,
      });
      await vi.waitFor(() =>
        expect(
          refusedObserved.events.some(
            (event) => event.type === "run.phase" && event.data.phase === "background",
          ),
        ).toBe(true),
      );
      await expect(refusedSession.steer?.(refused.steerInput("Ping"))).rejects.toThrow(/busy/i);
      expect(
        refusedObserved.events
          .filter((event) => event.type === "run.phase")
          .map((e) => e.data.phase),
      ).toEqual(["background"]);

      refused.activePrompts[0]!.deferred.resolve({ stopReason: "end_turn" });
      await running;
    } finally {
      await refusedSession.stop();
      await refusedObserved.done;
      await refused.adapter.close();
    }
  });

  it("handles interrupt and process exit directly from background without emitting a spurious turn phase", async () => {
    const interrupted = await openControlled();
    const intSession = await interrupted.adapter.startSession(interrupted.context);
    const intObserved = observe(intSession.events);
    try {
      const controller = new AbortController();
      const running = intSession.execute(interrupted.turn("Run", controller.signal));
      await vi.waitFor(() => expect(interrupted.activePrompts).toHaveLength(1));
      interrupted.handlers.update("root-session", {
        kind: "execute",
        sessionUpdate: "tool_call",
        status: "in_progress",
        title: "sleep 60",
        toolCallId: "bg-int",
      });
      interrupted.handlers.update("root-session", {
        content: { text: "Waiting.", type: "text" },
        sessionUpdate: "agent_message_chunk",
      });
      interrupted.handlers.update("root-session", {
        sessionUpdate: "usage_update",
        size: 1_048_576,
        used: 9_000,
      });
      await vi.waitFor(() =>
        expect(
          intObserved.events.some(
            (event) => event.type === "run.phase" && event.data.phase === "background",
          ),
        ).toBe(true),
      );
      controller.abort(new Error("user stopped"));
      await running;
      expect(
        intObserved.events.filter((event) => event.type === "run.phase").map((e) => e.data.phase),
      ).toEqual(["background"]);
      expect(intObserved.events.some((event) => event.type === "run.interrupted")).toBe(true);
    } finally {
      await intSession.stop();
      await intObserved.done;
      await interrupted.adapter.close();
    }

    const crashed = await openControlled();
    const crashSession = await crashed.adapter.startSession(crashed.context);
    const crashObserved = observe(crashSession.events);
    try {
      const running = crashSession.execute(crashed.turn("Run"));
      await vi.waitFor(() => expect(crashed.activePrompts).toHaveLength(1));
      crashed.handlers.update("root-session", {
        kind: "execute",
        sessionUpdate: "tool_call",
        status: "in_progress",
        title: "sleep 60",
        toolCallId: "bg-crash",
      });
      crashed.handlers.update("root-session", {
        content: { text: "Waiting.", type: "text" },
        sessionUpdate: "agent_message_chunk",
      });
      crashed.handlers.update("root-session", {
        sessionUpdate: "usage_update",
        size: 1_048_576,
        used: 9_000,
      });
      await vi.waitFor(() =>
        expect(
          crashObserved.events.some(
            (event) => event.type === "run.phase" && event.data.phase === "background",
          ),
        ).toBe(true),
      );
      await crashed.process.terminate();
      await running;
      expect(
        crashObserved.events.filter((event) => event.type === "run.phase").map((e) => e.data.phase),
      ).toEqual(["background"]);
      expect(crashObserved.events.some((event) => event.type === "run.failed")).toBe(true);
    } finally {
      await crashSession.stop();
      await crashObserved.done.catch(() => undefined);
      await crashed.adapter.close();
    }
  });

  it.each([
    ["max_tokens", "output token limit"],
    ["max_turn_requests", "request limit"],
    ["refusal", "refused"],
    ["error", "without giving a reason"],
  ] as const)(
    "reports a %s stop even without a separate RPC error",
    async (stopReason, expected) => {
      const f = await openControlled({});
      const session = await f.adapter.startSession(f.context);
      const observed = observe(session.events);
      try {
        const running = session.execute(f.turn("start"));
        await vi.waitFor(() => expect(f.activePrompts).toHaveLength(1));
        f.activePrompts[0]!.deferred.resolve({ stopReason });
        await running;
        expect(
          observed.events.find((event) => event.type === "run.failed")?.data.message,
        ).toContain(expected);
        expect(observed.events.some((event) => event.type === "run.completed")).toBe(false);
      } finally {
        await f.adapter.close();
        await observed.done;
      }
    },
  );

  it("does not enter background before run.started or while a request is pending, and releases holdAssistant on reply-ended", async () => {
    const f = await openControlled({ holdAssistant: true });
    const session = await f.adapter.startSession(f.context);
    const observed = observe(session.events);
    try {
      const running = session.execute(f.turn("Short reply"));
      await vi.waitFor(() => expect(f.activePrompts).toHaveLength(1));

      // A measurement is no work of the turn: it neither starts the Run nor puts it into the
      // background. The Runner holds it until the Run starts.
      f.handlers.update("root-session", {
        sessionUpdate: "usage_update",
        size: 1_048_576,
        used: 1_000,
      });
      await flushMicrotasks();
      expect(observed.events.map((event) => event.type)).toEqual(["run.context-measured"]);

      // Short held assistant chunk followed by reply-ended releases hold and flushes immediately.
      f.handlers.update("root-session", {
        content: { text: "Short answer.", type: "text" },
        sessionUpdate: "agent_message_chunk",
      });
      await flushMicrotasks();
      expect(observed.events.some((event) => event.type === "assistant.message")).toBe(false);
      f.handlers.update("root-session", {
        sessionUpdate: "usage_update",
        size: 1_048_576,
        used: 2_000,
      });
      await vi.waitFor(() =>
        expect(observed.events.some((event) => event.type === "assistant.message")).toBe(true),
      );

      // With a pending permission request open, reply-ended must not enter background.
      f.handlers.update("root-session", {
        kind: "execute",
        sessionUpdate: "tool_call",
        status: "in_progress",
        title: "bg",
        toolCallId: "bg-pending",
      });
      const perm = f.handlers.permission(
        {
          options: [{ id: "allow", kind: "allow_once", label: "Allow" }],
          toolCall: { id: "perm-open", kind: "execute", title: "Allow?" },
        },
        new AbortController().signal,
      );
      await vi.waitFor(() =>
        expect(observed.events.some((event) => event.type === "request.opened")).toBe(true),
      );
      f.handlers.update("root-session", {
        content: { text: "Please approve.", type: "text" },
        sessionUpdate: "agent_message_chunk",
      });
      f.handlers.update("root-session", {
        sessionUpdate: "usage_update",
        size: 1_048_576,
        used: 3_000,
      });
      await flushMicrotasks();
      expect(observed.events.some((event) => event.type === "run.phase")).toBe(false);

      const opened = observed.events.find((event) => event.type === "request.opened");
      if (opened?.type !== "request.opened") throw new Error("Expected request.opened");
      await session.resolveRequest(opened.data.request.id, { kind: "choice", optionId: "allow" });
      await perm;

      f.activePrompts[0]!.deferred.resolve({ stopReason: "end_turn" });
      await running;
    } finally {
      await session.stop();
      await observed.done;
      await f.adapter.close();
    }
  });

  it("flushes child-session text on child reply-ended without touching root state or phase", async () => {
    const f = await openControlled();
    const session = await f.adapter.startSession(f.context);
    const observed = observe(session.events);
    try {
      const running = session.execute(f.turn("Run subagent"));
      await vi.waitFor(() => expect(f.activePrompts).toHaveLength(1));

      f.handlers.update("root-session", { sessionUpdate: "child-started" });
      f.handlers.update("root-session", {
        content: { text: "Root still streaming", type: "text" },
        sessionUpdate: "agent_message_chunk",
      });
      f.handlers.update("child-session", {
        content: { text: "Child update", type: "text" },
        sessionUpdate: "agent_message_chunk",
      });
      f.handlers.update("child-session", {
        sessionUpdate: "usage_update",
        size: 1_048_576,
        used: 4_000,
      });

      await vi.waitFor(() =>
        expect(observed.events.some((event) => event.type === "node.message")).toBe(true),
      );
      expect(observed.events.some((event) => event.type === "assistant.message")).toBe(false);
      expect(observed.events.some((event) => event.type === "run.phase")).toBe(false);

      f.handlers.update("root-session", { sessionUpdate: "child-finished" });
      f.activePrompts[0]!.deferred.resolve({ stopReason: "end_turn" });
      await running;
      expect(observed.events.some((event) => event.type === "assistant.message")).toBe(true);
    } finally {
      await session.stop();
      await observed.done;
      await f.adapter.close();
    }
  });

  it("does not flush or emit run.phase on context usage_update when the engine does not map it to reply-ended", async () => {
    const f = await openControlled({ mapUsageAsReplyEnded: false });
    const session = await f.adapter.startSession(f.context);
    const observed = observe(session.events);
    try {
      const running = session.execute(f.turn("Grok-like turn"));
      await vi.waitFor(() => expect(f.activePrompts).toHaveLength(1));

      f.handlers.update("root-session", {
        kind: "execute",
        sessionUpdate: "tool_call",
        status: "in_progress",
        title: "sleep 60",
        toolCallId: "cmd-grok",
      });
      f.handlers.update("root-session", {
        content: { text: "Still streaming", type: "text" },
        sessionUpdate: "agent_message_chunk",
      });
      f.handlers.update("root-session", {
        sessionUpdate: "usage_update",
        size: 1_048_576,
        used: 5_000,
      });
      await flushMicrotasks();
      expect(observed.events.some((event) => event.type === "assistant.message")).toBe(false);
      expect(observed.events.some((event) => event.type === "run.phase")).toBe(false);

      f.activePrompts[0]!.deferred.resolve({ stopReason: "end_turn" });
      await running;
      expect(observed.events.some((event) => event.type === "assistant.message")).toBe(true);
      expect(observed.events.some((event) => event.type === "run.phase")).toBe(false);
    } finally {
      await session.stop();
      await observed.done;
      await f.adapter.close();
    }
  });

  it("ignores child permissions and repeated subagent started updates when entering or holding background", async () => {
    const f = await openControlled();
    const session = await f.adapter.startSession(f.context);
    const observed = observe(session.events);
    try {
      const running = session.execute(f.turn("Child work"));
      await vi.waitFor(() => expect(f.activePrompts).toHaveLength(1));

      f.handlers.update("root-session", { sessionUpdate: "child-started" });
      const childPerm = f.handlers.permission(
        {
          options: [{ id: "allow", kind: "allow_once", label: "Allow" }],
          sessionId: "child-session",
          toolCall: { id: "child-perm-1", kind: "execute", title: "Child cmd" },
        },
        new AbortController().signal,
      );
      await vi.waitFor(() =>
        expect(observed.events.some((event) => event.type === "request.opened")).toBe(true),
      );

      // Root finishes its update while child permission is open -> enters background.
      f.handlers.update("root-session", {
        content: { text: "Child is waiting on approval.", type: "text" },
        sessionUpdate: "agent_message_chunk",
      });
      f.handlers.update("root-session", {
        sessionUpdate: "usage_update",
        size: 1_048_576,
        used: 6_000,
      });
      await vi.waitFor(() =>
        expect(
          observed.events.some(
            (event) => event.type === "run.phase" && event.data.phase === "background",
          ),
        ).toBe(true),
      );

      // Repeated started frame for an existing child must not flip root back to turn.
      f.handlers.update("root-session", { sessionUpdate: "child-started" });
      await flushMicrotasks();
      expect(
        observed.events.filter((event) => event.type === "run.phase").map((e) => e.data.phase),
      ).toEqual(["background"]);

      const opened = observed.events.find((event) => event.type === "request.opened");
      if (opened?.type !== "request.opened") throw new Error("Expected request.opened");
      await session.resolveRequest(opened.data.request.id, { kind: "choice", optionId: "allow" });
      await childPerm;

      f.handlers.update("root-session", { sessionUpdate: "child-finished" });
      f.activePrompts[0]!.deferred.resolve({ stopReason: "end_turn" });
      await running;
    } finally {
      await session.stop();
      await observed.done;
      await f.adapter.close();
    }
  });

  it("re-enters background when a fast admitted steer reply ends during the admission window", async () => {
    const f = await openControlled();
    const session = await f.adapter.startSession(f.context);
    const observed = observe(session.events);
    try {
      const running = session.execute(f.turn("Start background"));
      await vi.waitFor(() => expect(f.activePrompts).toHaveLength(1));
      f.handlers.update("root-session", {
        kind: "execute",
        sessionUpdate: "tool_call",
        status: "in_progress",
        title: "sleep 60",
        toolCallId: "bg-fast-steer",
      });
      f.handlers.update("root-session", {
        content: { text: "Sleeping.", type: "text" },
        sessionUpdate: "agent_message_chunk",
      });
      f.handlers.update("root-session", {
        sessionUpdate: "usage_update",
        size: 1_048_576,
        used: 9_000,
      });
      await vi.waitFor(() =>
        expect(
          observed.events.some(
            (event) => event.type === "run.phase" && event.data.phase === "background",
          ),
        ).toBe(true),
      );

      // Start a steer, and have the agent answer + send usage_update inside the 50 ms window.
      const steering = session.steer?.(f.steerInput("Quick check"));
      await vi.waitFor(() => expect(f.activePrompts).toHaveLength(2));
      f.handlers.update("root-session", {
        content: { text: "Still going.", type: "text" },
        sessionUpdate: "agent_message_chunk",
      });
      f.handlers.update("root-session", {
        sessionUpdate: "usage_update",
        size: 1_048_576,
        used: 9_200,
      });
      await steering;

      await vi.waitFor(() =>
        expect(
          observed.events.filter((event) => event.type === "run.phase").map((e) => e.data.phase),
        ).toEqual(["background", "turn", "background"]),
      );

      for (const prompt of f.activePrompts) prompt.deferred.resolve({ stopReason: "end_turn" });
      await running;
    } finally {
      await session.stop();
      await observed.done;
      await f.adapter.close();
    }
  });

  it("republishes run.phase: background when holdsCompletion drops on a subsequent reply-ended", async () => {
    const f = await openControlled({
      toolHoldsCompletion: (call) =>
        !(
          call.kind === "execute" &&
          typeof call.rawInput === "object" &&
          call.rawInput !== null &&
          (call.rawInput as { IsDaemon?: unknown }).IsDaemon === true
        ),
    });
    const session = await f.adapter.startSession(f.context);
    const observed = observe(session.events);
    try {
      const running = session.execute(f.turn("Start daemon and timer"));
      await vi.waitFor(() => expect(f.activePrompts).toHaveLength(1));

      f.handlers.update("root-session", {
        kind: "execute",
        rawInput: { CommandLine: "pnpm dev", IsDaemon: true },
        sessionUpdate: "tool_call",
        status: "in_progress",
        title: "pnpm dev",
        toolCallId: "daemon-2",
      });
      f.handlers.update("root-session", {
        kind: "other",
        sessionUpdate: "tool_call",
        status: "in_progress",
        title: "Running schedule",
        toolCallId: "sched-2",
      });
      f.handlers.update("root-session", {
        content: { text: "Watching timer and dev server.", type: "text" },
        sessionUpdate: "agent_message_chunk",
      });
      f.handlers.update("root-session", {
        sessionUpdate: "usage_update",
        size: 1_048_576,
        used: 8_000,
      });
      await vi.waitFor(() =>
        expect(observed.events.filter((event) => event.type === "run.phase")).toHaveLength(1),
      );
      expect(observed.events.find((event) => event.type === "run.phase")).toMatchObject({
        data: { holdsCompletion: true, phase: "background" },
      });

      // Awaited schedule completes; completion alone must NOT drop holdsCompletion before wake.
      f.handlers.update("root-session", {
        sessionUpdate: "tool_call_update",
        status: "completed",
        toolCallId: "sched-2",
      });
      await flushMicrotasks();
      expect(observed.events.filter((event) => event.type === "run.phase")).toHaveLength(1);

      // Silent wake ends with usage_update while only the daemon remains -> republishes holdsCompletion: false.
      f.handlers.update("root-session", {
        sessionUpdate: "usage_update",
        size: 1_048_576,
        used: 8_100,
      });
      await vi.waitFor(() =>
        expect(observed.events.filter((event) => event.type === "run.phase")).toHaveLength(2),
      );
      expect(observed.events.filter((event) => event.type === "run.phase").at(-1)).toMatchObject({
        data: { holdsCompletion: false, phase: "background" },
      });

      f.activePrompts[0]!.deferred.resolve({ stopReason: "end_turn" });
      await running;
    } finally {
      await session.stop();
      await observed.done;
      await f.adapter.close();
    }
  });
});

describe("ACP terminal and command notifications", () => {
  it("joins bytes split through a Unicode character and only settles a listed terminal once", () => {
    const terminals = new AcpCommandTerminals();
    const work = vi.fn();
    const output = vi.fn();
    const terminalId = "term";
    const update = (sessionUpdate: string, fields: Record<string, unknown>) =>
      terminals.update({ sessionUpdate, terminalId, ...fields }, output, work);
    const bytes = Buffer.from("🧪");
    update("terminal_output_chunk", { data: bytes.subarray(0, 2).toString("base64") });
    terminals.bind({ id: "tool", content: [{ type: "terminal", terminalId }] });
    update("terminal_output_chunk", { data: bytes.subarray(2) });
    expect(output).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: "tool", rawOutput: expect.objectContaining({ output: "🧪" }) }),
      false,
    );
    const background = [{ type: "terminal", terminalId }];
    update("state_update", { background });
    update("terminal_update", { exitStatus: { exitCode: 3 } });
    update("terminal_update", { exitStatus: { exitCode: 3 } });
    update("state_update", { background });
    expect(work).toHaveBeenCalledTimes(2);
    expect(work).toHaveBeenLastCalledWith(
      expect.objectContaining({
        id: "tool",
        status: "completed",
        rawOutput: { output: "🧪", exitCode: 3 },
      }),
    );
  });
  it("keeps command snapshots per session and tolerates a CLI without discovery", () => {
    const catalog = new AcpCommandCatalog();
    catalog.update("a", {
      sessionUpdate: "available_commands_update",
      availableCommands: [
        { name: "/review", input: { hint: "files" } },
        { name: "review" },
        null,
        { name: " " },
      ],
    });
    expect(catalog.get("a")).toEqual([{ name: "review", kind: "command", argumentHint: "files" }]);
    expect(catalog.get("b")).toEqual([]);
    catalog.update("a", { sessionUpdate: "available_commands_update", availableCommands: [] });
    expect(catalog.get("a")).toEqual([]);
  });
});
