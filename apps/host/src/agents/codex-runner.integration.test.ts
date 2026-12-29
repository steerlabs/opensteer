import { RunnerRegistry } from "@opensteer/orchestration";
import { ModelSelectionSchema, OpensteerError, type RunId } from "@opensteer/core";
import { HarnessRegistry } from "@opensteer/harness";
import { CodexHarnessDriver } from "@opensteer/harness-codex";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { CompanyService } from "../company/company-service.js";
import { HostAuthenticator } from "../identity/auth.js";
import { AgentHomeFiles } from "../threads/agent-home-files.js";
import { ComputerWoke } from "../threads/rooted-file-reader.js";
import {
  codexThreadOf,
  codexUsageFrames,
  expectRecordedUsage,
  expectedUsage,
  recordedUsage,
  usageRecord,
  type UsageRecord,
} from "./codex-usage.test-support.js";
import { startVerticalStack, type VerticalStack } from "./vertical-stack.test-support.js";
const configuredDatabaseUrl = process.env.OPENSTEER_TEST_DATABASE_URL;
const integration = configuredDatabaseUrl ? describe : describe.skip;
const fakeCodexAppServer = fileURLToPath(
  new URL(
    "../../../../packages/harness-codex/src/test-fixtures/fake-codex-app-server.mjs",
    import.meta.url,
  ),
);
const codexSelection = ModelSelectionSchema.parse({
  modelId: "gpt-5.6-sol",
  options: {
    effort: "low",
  },
  providerId: "openai",
});

/** The Runner's registry shape, launching the fake app-server as Codex. */
function fakeCodexRegistry(
  scenario = "vertical",
  engineArguments: readonly string[] = [],
): HarnessRegistry {
  const registry = new HarnessRegistry();
  registry.registerDriver(
    new CodexHarnessDriver({
      launch: {
        arguments: [fakeCodexAppServer, `--scenario=${scenario}`, ...engineArguments],
        executable: process.execPath,
      },
    }),
  );
  return registry;
}

/*
 * The usage journeys run Codex turns whose fake app-server states token usage
 * the way Codex does. The artifact records each statement it sent, whether
 * the Run ran the response it describes, and what the Host recorded against
 * what those responses add up to.
 */
interface UsageJourney extends UsageRecord {
  readonly name: string;
}
integration("Host, Runner, and Codex harness integration", () => {
  let stack: VerticalStack | undefined;
  const usageJourneys: UsageJourney[] = [];
  afterEach(async () => {
    await stack?.close();
    stack = undefined;
  }, 60_000);
  afterAll(async () => {
    const directory = await mkdtemp(join(tmpdir(), "opensteer-codex-usage-"));
    const artifact = join(directory, "usage.json");
    await writeFile(artifact, JSON.stringify(usageJourneys, null, 2) + "\n");
    console.info(`Codex usage artifact: ${artifact}`);
  });

  /** A stack whose Codex states its usage and records every statement it sends. */
  async function startUsageStack(scenario: string, engineArguments: readonly string[] = []) {
    const scratch = await mkdtemp(join(tmpdir(), "opensteer-codex-usage-engine-"));
    const captureFile = join(scratch, "capture.jsonl");
    stack = await startVerticalStack({
      catalogTimeoutMs: 10_000,
      databaseUrl: configuredDatabaseUrl!,
      harnessInstance: {
        config: {},
        driverKind: "codex",
        sourceId: "openai",
        stateKind: "isolated",
      },
      harnesses: fakeCodexRegistry(scenario, [
        "--token-usage",
        `--capture=${captureFile}`,
        ...engineArguments,
      ]),
      runTimeoutMs: 30_000,
    });
    const threadId = await stack.createThread({
      modelSelection: codexSelection,
      title: "Usage journey",
    });
    return {
      active: stack,
      captureFile,
      threadId,
    };
  }
  it("closes a partly started deployment when its engine reports sign-in required", async () => {
    await expect(
      startVerticalStack({
        catalogTimeoutMs: 10_000,
        databaseUrl: configuredDatabaseUrl!,
        harnessInstance: {
          config: {},
          driverKind: "codex",
          sourceId: "openai",
          stateKind: "ambient",
        },
        harnesses: fakeCodexRegistry("signed-out-without-auth-flag"),
        runTimeoutMs: 15_000,
      }),
    ).rejects.toThrow("authentication-required: Sign in to Codex to use it on this computer");
  }, 30_000);
  it.skipIf(process.platform === "win32")(
    "opens a reply's folder twice locally without sending its contents",
    async () => {
      stack = await startVerticalStack({
        catalogTimeoutMs: 30_000,
        databaseUrl: configuredDatabaseUrl!,
        harnessInstance: {
          config: {},
          driverKind: "codex",
          sourceId: "openai",
          stateKind: "isolated",
        },
        harnesses: fakeCodexRegistry(),
        runTimeoutMs: 30_000,
        runnerWire: { observeAuxiliary: true },
      });
      const active = stack;
      const home = active.agentHome.path;
      const original = join(home, "scores");
      await mkdir(original);
      await writeFile(join(original, ".env"), "SCORE=private-A");
      const { thread } = await active.host.store.createThread({
        createdBy: (await active.host.store.firstUser())!.id,
        idempotencyKey: crypto.randomUUID(),
        environmentId: active.environmentId,
        harnessInstanceId: active.harnessInstanceId,
        modelSelection: codexSelection,
        title: "Race results",
        folder: "scores",
      });
      const turn = await active.sendMessage({ threadId: thread.id, text: "Read the results" });
      expect(turn.status).toBe("completed");
      const { terminalReplyMessageId } = await active.host.store.database
        .selectFrom("runs")
        .select("terminalReplyMessageId")
        .where("id", "=", turn.runId)
        .executeTakeFirstOrThrow();
      if (!terminalReplyMessageId) throw new Error("Missing terminal reply");
      const request = () =>
        active.api["commands.dispatch"]({
          type: "thread.fork",
          threadId: thread.id,
          messageId: terminalReplyMessageId,
          withFiles: true,
          idempotencyKey: crypto.randomUUID(),
        });
      const fork = async () => {
        const result = await request();
        if (!result.ok) throw new Error(result.error.message);
        if (result.data.type !== "thread.fork") throw new Error("Fork failed");
        const snapshot = await active.api["thread.snapshot.get"]({
          threadId: result.data.threadId,
        });
        if (!snapshot.ok) throw new Error(snapshot.error.message);
        const copy = snapshot.data.thread;
        expect(copy.forkedFrom).toMatchObject({
          threadId: thread.id,
          messageId: terminalReplyMessageId,
        });
        expect(copy.folder, copy.forkedFrom?.chatOnly).toMatch(/^Forks\/try-/u);
        return join(home, copy.folder!, ".env");
      };
      const first = await fork();
      await writeFile(join(original, ".env"), "SCORE=private-B");
      await writeFile(first, "SCORE=private-C");
      expect(await readFile(await fork(), "utf8")).toBe("SCORE=private-A");
      expect(await readFile(first, "utf8")).toBe("SCORE=private-C");
      // The Runner created the folder but the connection failed on its way back.
      // This probes the production transport wrapper as well as the command door.
      const send = RunnerRegistry.prototype.requestHomeFile;
      const connection = vi
        .spyOn(RunnerRegistry.prototype, "requestHomeFile")
        .mockImplementation(async function (this: RunnerRegistry, ...args) {
          const response = await send.apply(this, args);
          if (args[1].type === "host.home-files.reply")
            throw new OpensteerError({ code: "runner_offline", message: "lost reply" });
          return response;
        });
      try {
        await expect(request()).resolves.toMatchObject({
          ok: false,
          error: { reason: "outcome-unknown", retryable: false },
        });
      } finally {
        connection.mockRestore();
      }
      // A wake retries the read. A failed wake would still create a chat-only task.
      // Either wait can outlive both the login and the company's permission.
      const forks = () => active.host.store.database.selectFrom("threads").select("id").execute();
      const before = await forks();
      for (const ended of ["session", "company"]) {
        for (const outcome of ["retry", "copied", "asleep"]) {
          const session = vi.spyOn(HostAuthenticator.prototype, "authenticateSession");
          const gate = vi.spyOn(CompanyService.prototype, "closed", "get");
          const opening = vi
            .spyOn(AgentHomeFiles.prototype, "openReply")
            .mockImplementationOnce(async () => {
              if (ended === "session")
                session.mockRejectedValue(
                  new OpensteerError({ code: "unauthorized", message: "This session ended." }),
                );
              else gate.mockReturnValue(true);
              if (outcome === "retry") throw new ComputerWoke();
              return outcome === "copied" ? { copied: true } : { reason: "asleep" };
            });
          try {
            await expect(request()).resolves.toMatchObject({
              ok: false,
              error: ended === "session" ? { code: "unauthorized" } : { reason: "company-gate" },
            });
            expect(opening).toHaveBeenCalledTimes(1);
            expect(await forks()).toHaveLength(before.length);
          } finally {
            opening.mockRestore();
            session.mockRestore();
            gate.mockRestore();
          }
        }
      }
      expect(JSON.stringify(active.wire!.frames)).not.toContain("SCORE=private");
    },
    90_000,
  );
  it("commits a REST turn completed by a supervised Codex app-server", async () => {
    stack = await startVerticalStack({
      catalogTimeoutMs: 10_000,
      databaseUrl: configuredDatabaseUrl!,
      harnessInstance: {
        config: {},
        driverKind: "codex",
        sourceId: "openai",
        stateKind: "isolated",
      },
      harnesses: fakeCodexRegistry(),
      runTimeoutMs: 15_000,
    });
    const { host } = stack;
    const threadId = await stack.createThread({
      modelSelection: ModelSelectionSchema.parse({
        modelId: "gpt-5.6-sol",
        options: {
          effort: "low",
        },
        providerId: "openai",
      }),
      title: "Complete the request",
    });
    const turn = await stack.sendMessage({
      text: "Complete this deterministic integration request.",
      threadId,
    });

    expect(turn.assistantText).toBe("Completed by Codex.");
    await expect(
      host.store.database
        .selectFrom("threads")
        .select("status")
        .where("id", "=", threadId)
        .executeTakeFirstOrThrow(),
    ).resolves.toEqual({ status: "idle" });
    const persistedRunnerEvents = await host.store.database
      .selectFrom("runnerEventReceipts")
      .select("ordinal")
      .where("runId", "=", turn.runId)
      .orderBy("ordinal", "asc")
      .execute();
    // A terminal Run keeps no receipts.
    expect(persistedRunnerEvents).toEqual([]);
    await expect(
      host.store.database
        .selectFrom("runs")
        .select(["startedAt", "completedAt", "nextRunnerOrdinal", "status"])
        .where("id", "=", turn.runId)
        .executeTakeFirstOrThrow(),
    ).resolves.toMatchObject({
      startedAt: expect.any(Date),
      completedAt: expect.any(Date),
      nextRunnerOrdinal: expect.any(Number),
      status: "completed",
    });
    await expect(
      host.store.database
        .selectFrom("commands")
        .select("status")
        .where("runId", "=", turn.runId)
        .executeTakeFirstOrThrow(),
    ).resolves.toEqual({
      status: "succeeded",
    });
    await expect(
      host.store.database
        .selectFrom("providerSessions")
        .select(["providerSessionReference", "status"])
        .where("threadId", "=", threadId)
        .executeTakeFirstOrThrow(),
    ).resolves.toMatchObject({
      providerSessionReference: "codex-thread-1",
      status: "ready",
    });
    // Codex stated no usage for this turn, so the Run records none rather than zeroes.
    expectRecordedUsage(await recordedUsage(stack, turn.runId), {
      attempt: null,
      nodes: [],
    });

    expect(stack.agentHomePreparations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ workspace: { kind: "agent-home", folder: stack.agentHome } }),
      ]),
    );
  });
  it("records what a Codex turn's own responses consumed, once each", async () => {
    const { active, captureFile, threadId } = await startUsageStack("vertical");
    const turn = await active.sendMessage({
      text: "Complete this deterministic integration request.",
      threadId,
    });
    expect(turn.assistantText).toBe("Completed by Codex.");
    await waitFor(
      async () => (await codexUsageFrames(captureFile)).some((frame) => frame.label === "late"),
      "the statement after the turn",
    );
    const frames = await codexUsageFrames(captureFile);
    expect(frames.map((frame) => frame.label)).toEqual([
      "response",
      "duplicate",
      "foreign turn",
      "foreign thread",
      "response",
      "compaction",
      "response",
      "late",
    ]);
    const expected = expectedUsage(frames, await codexThreadOf(active, threadId));
    // Three responses and a compaction; the repeated reading, the readings of
    // a turn and a thread this Run did not run, and the one after it ended add nothing.
    expect(expected).toEqual({
      attempt: {
        cacheWriteTokens: 256,
        cachedInputTokens: 29_952,
        inputTokens: 9_953,
        outputTokens: 544,
        reasoningTokens: 72,
      },
      nodes: [],
    });
    const recorded = await recordedUsage(active, turn.runId);
    usageJourneys.push({
      name: "several responses",
      ...usageRecord(frames, expected, recorded),
    });
    expectRecordedUsage(recorded, expected);
  });
  it("counts a steered Codex turn's responses on its one attempt", async () => {
    const { active, captureFile, threadId } = await startUsageStack("steer");
    const queued = await active.queueMessage({
      text: "Draft the launch plan",
      threadId,
    });
    const runId = queued.runId!;
    await waitFor(
      async () =>
        (await runStatus(active, runId)) === "running" &&
        (await codexUsageFrames(captureFile)).length === 1,
      "the turn's first response",
    );
    const steered = await active.steerMessage({
      text: "Use the blue palette",
      threadId,
    });
    expect(steered.runId).toBe(runId);
    await waitFor(
      async () => ["completed", "failed", "interrupted"].includes(await runStatus(active, runId)),
      "the Run to end",
    );
    expect(await runStatus(active, runId)).toBe("completed");
    const frames = await codexUsageFrames(captureFile);
    expect(frames.map((frame) => frame.label)).toEqual(["response", "response"]);
    const expected = expectedUsage(frames, await codexThreadOf(active, threadId));
    expect(expected.attempt).toEqual({
      cacheWriteTokens: 128,
      cachedInputTokens: 16_000,
      inputTokens: 6_222,
      outputTokens: 141,
      reasoningTokens: 49,
    });
    const recorded = await recordedUsage(active, runId);
    usageJourneys.push({
      name: "steered turn",
      ...usageRecord(frames, expected, recorded),
    });
    expectRecordedUsage(recorded, expected);
  });
  it("fails a Run whose engine states usage that cannot be, keeping what came before", async () => {
    const { active, captureFile, threadId } = await startUsageStack("vertical", [
      "--impossible-usage",
    ]);
    const queued = await active.queueMessage({
      text: "Complete the request",
      threadId,
    });
    const runId = queued.runId!;
    await waitFor(
      async () => ["completed", "failed", "interrupted"].includes(await runStatus(active, runId)),
      "the Run to end",
    );
    expect(await runStatus(active, runId)).toBe("failed");
    const failure = await active.host.store.database
      .selectFrom("runs")
      .select("failure")
      .where("id", "=", runId)
      .where("status", "=", "failed")
      .executeTakeFirstOrThrow();
    expect(failure.failure).toMatchObject({
      code: "codex_harness_error",
      message: expect.stringContaining("thread/tokenUsage/updated"),
    });

    // The engine went on stating usage, but the driver read nothing after the
    // impossible reading, and counted only the response stated before it.
    const sent = await codexUsageFrames(captureFile);
    const frames = sent.slice(0, sent.findIndex((frame) => frame.label === "impossible") + 1);
    const before = frames.slice(0, -1);
    expect(before.map((frame) => frame.label)).toEqual(["response"]);
    const expected = expectedUsage(before, await codexThreadOf(active, threadId));
    expect(expected.attempt).toEqual({
      cacheWriteTokens: 0,
      cachedInputTokens: 11_008,
      inputTokens: 6_484,
      outputTokens: 151,
      reasoningTokens: 51,
    });
    const recorded = await recordedUsage(active, runId);
    usageJourneys.push({
      name: "impossible reading",
      ...usageRecord(frames, expected, recorded),
    });
    expectRecordedUsage(recorded, expected);
  });
});
async function runStatus(active: VerticalStack, runId: RunId): Promise<string> {
  const run = await active.host.store.database
    .selectFrom("runs")
    .select("status")
    .where("id", "=", runId)
    .executeTakeFirstOrThrow();
  return run.status;
}
async function waitFor(check: () => Promise<boolean>, label: string, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(100);
  }
  throw new Error(`Timed out waiting for ${label}`);
}
