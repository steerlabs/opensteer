import type { MessageEntry } from "@opensteer/client/host";
import { engineInspectionViewer } from "./engine-inspection.test-support.js";
import { readTestResource } from "../server/test-host-api-request.js";
import { readToolRecords } from "../mcp/product-tools.test-support.js";
import { ProductToolResultSchema } from "../mcp/product-tools.test-support.js";
import { randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { Client as PgClient } from "pg";
import { ManualClock } from "@opensteer/shared/test-support/clock";
import {
  advanceExecutionClock,
  executionConnected,
  executionDisconnected,
  executionLeaseExpiresAt,
} from "./execution-clock.test-support.js";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  ComputerViewIdSchema,
  createId,
  ModelSelectionSchema,
  type RunId,
  type ThreadId,
} from "@opensteer/core";
import { HostToRunnerMessageSchema, RunnerAuxiliaryWelcomeSchema } from "@opensteer/protocol";
import {
  BrowserCapabilityLeaseSchema,
  type BrowserCapabilityReference,
} from "@opensteer/protocol/browser-relay";
import {
  attachTicket,
  fixtureOwnerView,
  startStopBrowser,
  stopShellData,
} from "./mac-stop.test-support.js";
import type { VerticalStackOptions } from "./vertical-stack.test-support.js";
import { HarnessRegistry } from "@opensteer/harness";
import { CodexHarnessDriver } from "@opensteer/harness-codex";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { sql } from "kysely";
import { z } from "zod";
import { observeDispatchReadiness } from "./dispatch-readiness.test-support.js";
import { testRpcData } from "../server/test-host-api-request.js";
import { startVerticalStack, type VerticalStack } from "./vertical-stack.test-support.js";
import { readCodexRunCaptures } from "./codex-capture.test-support.js";

/*
 * A Run outlives the connection that carried it. The Runner keeps executing
 * through a network blip or a Host restart, reattaches when it can, and its
 * Run ends exactly once. A lost lease or Runner process recovers its attempt
 * when the native conversation can be resumed safely.
 *
 * Every journey cuts the real connection: the Runner reaches the Host through
 * a TCP hop the test can drop or hold closed, and the Host and Runner restart
 * as their real processes would, on the same database and identity.
 */

const databaseUrl = process.env.OPENSTEER_TEST_DATABASE_URL;
const integration = databaseUrl ? describe : describe.skip;
const fakeCodexAppServer = fileURLToPath(
  new URL(
    "../../../../packages/harness-codex/src/test-fixtures/fake-codex-app-server.mjs",
    import.meta.url,
  ),
);
const gatedCodexAppServer = fileURLToPath(
  new URL("./dispatch-readiness-engine.test-support.ts", import.meta.url),
);
const captureSchema = z
  .object({
    method: z.string().optional(),
    params: z
      .object({
        input: z.array(z.unknown()).optional(),
        threadId: z.string().optional(),
      })
      .passthrough()
      .optional(),
    fakeOpensteerTokens: z
      .object({
        agentTools: z.string().optional(),
      })
      .optional(),
    fakeTurn: z
      .object({
        pid: z.number(),
      })
      .passthrough()
      .optional(),
    fakeThreadClosed: z.string().optional(),
    preparationHeld: z
      .object({
        pid: z.number(),
      })
      .optional(),
    dispatchReadinessTurn: z
      .object({
        input: z.array(z.unknown()),
        releaseFile: z.string(),
        threadId: z.string(),
      })
      .optional(),
  })
  .passthrough();
const modelSelection = ModelSelectionSchema.parse({
  modelId: "gpt-5.6-sol",
  options: {
    effort: "low",
  },
  providerId: "openai",
});
const messages = 3;
// The fake runs commands after its final answer, which opens a background/turn phase pair.
const completedStreamEventTypes = [
  "run.started",
  ...Array.from(
    {
      length: messages,
    },
    (_value, index) => [
      "reasoning.completed",
      "assistant.message",
      ...(index === messages - 1 ? ["run.phase", "run.phase"] : []),
      ...Array.from(
        {
          length: 7,
        },
        () => ["tool.started", "tool.completed"],
      ).flat(),
    ],
  ).flat(),
  "run.completed",
];
const heldText = Array.from(
  {
    length: 200,
  },
  (_value, index) => `m0t${index} `,
).join("");
integration("Runs that outlive their connection", () => {
  const clockMilestones: unknown[] = [];
  let stack: VerticalStack | undefined;
  let restoreDatabaseQuery: (() => void) | undefined;
  const temporary: string[] = [];
  afterAll(async () => {
    const directory =
      process.env.OPENSTEER_EXECUTION_PLANE_E2E_OUTPUT ??
      (await mkdtemp(join(tmpdir(), "opensteer-reattach-clocks-")));
    await mkdir(directory, {
      recursive: true,
    });
    await writeFile(
      join(directory, "clock-milestones.json"),
      JSON.stringify(clockMilestones, null, 2) + "\n",
    );
    console.info(`Runner reattach clock evidence: ${directory}`);
  });
  afterEach(async () => {
    restoreDatabaseQuery?.();
    restoreDatabaseQuery = undefined;
    await stack?.close();
    stack = undefined;
    for (const path of temporary.splice(0))
      await rm(path, {
        force: true,
        recursive: true,
      });
  }, 90_000);
  async function start(input: {
    readonly executionClock?: ManualClock;
    readonly config?: Readonly<Record<string, unknown>>;
    readonly engineArguments?: readonly string[];
    readonly executionLeaseMs?: number;
    readonly scenario?: string;
    readonly gatePreparation?: true;
    readonly agentsStoppedSince?: string | null;
    readonly realRunner?: boolean;
    readonly runnerChild?: Pick<
      NonNullable<VerticalStackOptions["runnerChild"]>,
      "fixture" | "stopJourney"
    >;
    readonly runnerWire?: VerticalStackOptions["runnerWire"];
    readonly browser?: VerticalStackOptions["browser"];
  }): Promise<{
    readonly captured: () => Promise<z.infer<typeof captureSchema>[]>;
    readonly releasePreparation: () => Promise<void>;
    readonly release: () => Promise<void>;
    readonly advanceSibling: () => Promise<void>;
    readonly stack: VerticalStack;
    /** The process each turn the engine was asked for ran in, in order. */
    readonly turnPids: () => Promise<number[]>;
  }> {
    const scratch = await mkdtemp(join(tmpdir(), "opensteer-reattach-"));
    temporary.push(scratch);
    const releaseFile = join(scratch, "release");
    const captureFile = join(scratch, "capture.jsonl");
    const preparationRelease = join(scratch, "preparation-release");
    let boot = 0;
    const harnesses = () => {
      boot += 1;
      const registry = new HarnessRegistry();
      registry.registerDriver(
        new CodexHarnessDriver({
          launch: {
            arguments: [
              ...(input.gatePreparation
                ? [
                    gatedCodexAppServer,
                    `--fixture=${fakeCodexAppServer}`,
                    `--scratch=${scratch}`,
                    ...(boot > 1 ? [`--preparation-release=${preparationRelease}`] : []),
                  ]
                : [fakeCodexAppServer]),
              `--scenario=${input.scenario ?? "long-stream-held"}`,
              "--unique-threads",
              `--release-file=${releaseFile}`,
              "--capture-records",
              `--capture=${captureFile}`,
              "--capture-process-id",
              ...(input.engineArguments ?? []),
            ],
            executable: process.execPath,
          },
        }),
      );
      return registry;
    };
    stack = await startVerticalStack({
      ...(input.agentsStoppedSince === undefined
        ? {}
        : { agentsStoppedSince: input.agentsStoppedSince }),
      ...(input.executionClock
        ? {
            executionClock: input.executionClock,
          }
        : {}),
      runnerWire: input.runnerWire ?? { contained: () => true },
      ...(input.browser ? { browser: input.browser } : {}),
      catalogTimeoutMs: 30_000,
      databaseUrl: databaseUrl!,
      ...(input.executionLeaseMs
        ? {
            executionLeaseMs: input.executionLeaseMs,
          }
        : {}),
      harnessInstance: {
        config: input.config ?? {},
        driverKind: "codex",
        sourceId: "openai",
        stateKind: "isolated",
      },
      harnesses,
      ...(input.realRunner
        ? {
            runnerChild: {
              fixture: fakeCodexAppServer,
              ...input.runnerChild,
              arguments: [
                "--scenario=long-stream-held",
                "--unique-threads",
                `--release-file=${releaseFile}`,
                "--capture-records",
                `--capture=${captureFile}`,
                "--capture-process-id",
              ],
            },
          }
        : {}),
      runTimeoutMs: 60_000,
    });
    const captured = async () =>
      (await readCodexRunCaptures(captureFile)).map((entry) => captureSchema.parse(entry));
    const turnPids = async () =>
      (await captured()).flatMap((entry) => (entry.fakeTurn ? [entry.fakeTurn.pid] : []));
    return {
      captured,
      releasePreparation: () => writeFile(preparationRelease, ""),
      release: () => writeFile(releaseFile, ""),
      advanceSibling: () => writeFile(`${releaseFile}.sibling`, ""),
      stack,
      turnPids,
    };
  }
  async function thread(active: VerticalStack, title: string): Promise<ThreadId> {
    return active.createThread({
      modelSelection,
      title,
    });
  }
  async function ageDisconnectedLease(active: VerticalStack, clock: ManualClock, runId: RunId) {
    await waitFor(() => executionDisconnected(active), 30_000, "Host observed Runner disconnect");
    const expiry = await executionLeaseExpiresAt(active.host, runId);
    expect(expiry.getTime()).toBeGreaterThan(clock.now());
    await advanceExecutionClock(clock, active.host, expiry.getTime() - clock.now() + 5_000);
    clockMilestones.push({
      stage: "disconnected lease aged",
      runId,
      expiry,
      domainNow: clock.now(),
      completedPasses: await active.host.settleExecutionLeases(),
    });
  }
  async function run(active: VerticalStack, runId: RunId) {
    return active.host.store.database
      .selectFrom("runs")
      .select(["failure", "status"])
      .where("id", "=", runId)
      .executeTakeFirstOrThrow();
  }
  async function connectionGeneration(active: VerticalStack): Promise<bigint> {
    const row = await active.host.store.database
      .selectFrom("runners")
      .select("connectionGeneration")
      .executeTakeFirstOrThrow();
    return BigInt(row.connectionGeneration);
  }
  const liveViewers = new Map<ThreadId, ReturnType<typeof engineInspectionViewer>>();
  afterEach(() => {
    for (const viewer of liveViewers.values()) viewer.dispose();
    liveViewers.clear();
  });
  async function liveAssistant(active: VerticalStack, threadId: ThreadId) {
    let viewer = liveViewers.get(threadId);
    if (!viewer) {
      viewer = engineInspectionViewer(active);
      liveViewers.set(threadId, viewer);
      await viewer.load();
      viewer.activateThread(threadId);
    }
    const item = viewer
      .getThreadTranscript(threadId)
      ?.getSnapshot()
      .entries.find(
        (entry): entry is MessageEntry =>
          entry.kind === "message" && entry.messageKind === "assistant" && entry.streaming === true,
      );
    return item?.itemId ? viewer.getThreadItemText(threadId)?.get(item.itemId)?.text : undefined;
  }
  function assistantRows(active: VerticalStack, runId: RunId) {
    return active.host.store.database
      .selectFrom("messages")
      .select("id")
      .where("runId", "=", runId)
      .where("kind", "=", "assistant")
      .where("published", "=", true)
      .execute();
  }
  async function storedRunnerReceipts(active: VerticalStack, runId: RunId) {
    return active.host.store.database
      .selectFrom("runnerEventReceipts")
      .select(["ordinal", "disposition", "bindingGeneration", "reportedDigest"])
      .where("runId", "=", runId)
      .orderBy("ordinal", "asc")
      .execute();
  }
  async function expectCompletedExactlyOnce(active: VerticalStack, runId: RunId): Promise<void> {
    // A terminal Run keeps no receipts; its replies prove each statement applied once.
    expect(await storedRunnerReceipts(active, runId)).toEqual([]);
    expect(await run(active, runId)).toEqual({ failure: null, status: "completed" });
    expect(await assistantRows(active, runId)).toHaveLength(messages);
  }
  it("finishes a turn whose Runner connection dropped mid-stream, exactly once", async () => {
    const outputDirectory =
      process.env.OPENSTEER_EXECUTION_PLANE_E2E_OUTPUT ??
      join(tmpdir(), "opensteer-execution-plane-evidence", randomUUID());
    await mkdir(outputDirectory, {
      recursive: true,
    });
    const { release, stack: active } = await start({
      executionLeaseMs: 60_000,
    });
    const threadId = await thread(active, "Network blip");
    const runId = (
      await active.queueMessage({
        text: "Write at length.",
        threadId,
      })
    ).runId!;
    await waitFor(async () => (await liveAssistant(active, threadId)) === heldText, 30_000, "held");
    const before = await connectionGeneration(active);
    active.network.drop();
    await waitFor(async () => (await connectionGeneration(active)) > before, 30_000, "reconnect");
    expect((await run(active, runId)).status).toBe("running");
    // The Runner states its streams again on the new connection.
    await waitFor(async () => (await liveAssistant(active, threadId)) === heldText, 30_000, "live");
    await release();
    await waitFor(async () => (await run(active, runId)).status === "completed", 60_000, "done");
    await expectCompletedExactlyOnce(active, runId);
    await writeFile(
      join(outputDirectory, "runner-reattach.json"),
      JSON.stringify(
        {
          connectionGenerations: {
            after: String(await connectionGeneration(active)),
            before: String(before),
          },
          runId,
          storedRunnerReceipts: (await storedRunnerReceipts(active, runId)).length,
          verifiedAt: new Date().toISOString(),
        },
        null,
        2,
      ),
    );
    console.info(`Runner reattach E2E evidence: ${outputDirectory}`);
  }, 180_000);
  it("queues recovery when a Runner stays away beyond its lease", async ({ signal }) => {
    const clock = new ManualClock();
    const { release, stack: active } = await start({
      executionLeaseMs: 12_000,
      executionClock: clock,
    });
    const threadId = await thread(active, "Lost network");
    const runId = (
      await active.queueMessage({
        text: "Write at length.",
        threadId,
      })
    ).runId!;
    await waitFor(async () => (await liveAssistant(active, threadId)) === heldText, 30_000, "held");
    active.network.block();
    await ageDisconnectedLease(active, clock, runId);
    await waitFor(
      async () => ["queued", "failed"].includes((await run(active, runId)).status),
      60_000,
      "lease recovery",
    );
    expect(await run(active, runId)).toEqual({
      failure: null,
      status: "queued",
    });
    expect(
      await active.api["run.attempts.list"]({
        runId,
      }),
    ).toMatchObject({
      ok: true,
      data: {
        attempts: [
          expect.objectContaining({
            outcome: "interrupted",
          }),
          expect.objectContaining({
            reason: "recovery",
          }),
        ],
      },
    });
    const lostEvents = await storedRunnerReceipts(active, runId);

    // Reattach retires the old binding and resumes this same Run before the next input.
    active.network.unblock();
    await release();
    await waitFor(
      async () => (await run(active, runId)).status === "completed",
      signal,
      "recovered",
    );
    const next = (
      await active.queueMessage({
        text: "Again.",
        threadId,
      })
    ).runId!;
    await waitFor(async () => (await run(active, next)).status === "completed", signal, "next");
    expect((await run(active, runId)).status).toBe("completed");
    const recovered = await active.host.store.database
      .selectFrom("runs")
      .select(["nextRunnerOrdinal", "bindingGeneration"])
      .where("id", "=", runId)
      .executeTakeFirstOrThrow();
    expect(recovered.nextRunnerOrdinal).toBe(lostEvents.length + completedStreamEventTypes.length);
    expect(recovered.bindingGeneration).toBeGreaterThan(lostEvents.at(-1)!.bindingGeneration);
    await expectCompletedExactlyOnce(active, runId);
  }, 180_000);
  it("recovers at once after a lost lease, though the engine never ended the stopped turn", async () => {
    const clock = new ManualClock();
    // The engine acknowledges the interrupt and never ends the turn; waiting
    // for it would hold the conversation for this long.
    const requestTimeoutMs = 120_000;
    const {
      captured,
      release,
      stack: active,
      turnPids,
    } = await start({
      config: {
        requestTimeoutMs,
      },
      engineArguments: ["--ignore-interrupt"],
      executionLeaseMs: 12_000,
      executionClock: clock,
    });
    const threadId = await thread(active, "Lost lease, stuck turn");
    const runId = (
      await active.queueMessage({
        text: "Write at length.",
        threadId,
      })
    ).runId!;
    await waitFor(async () => (await liveAssistant(active, threadId)) === heldText, 30_000, "held");
    active.network.block();
    await ageDisconnectedLease(active, clock, runId);
    await waitFor(
      async () => ["queued", "failed"].includes((await run(active, runId)).status),
      60_000,
      "lease end",
    );
    expect(await run(active, runId)).toEqual({
      failure: null,
      status: "queued",
    });
    const attempts = await active.api["run.attempts.list"]({
      runId,
    });
    expect(attempts).toMatchObject({
      ok: true,
      data: {
        attempts: [
          expect.objectContaining({
            outcome: "interrupted",
          }),
          expect.objectContaining({
            reason: "recovery",
          }),
        ],
      },
    });
    const lostEvents = await storedRunnerReceipts(active, runId);
    // The Runner stops the lost engine before recovering the same conversation.
    const reconnectedAt = Date.now();
    active.network.unblock();
    const next = runId;
    await waitFor(
      async () =>
        (await turnPids()).length === 2 ||
        ["completed", "failed", "interrupted"].includes((await run(active, next)).status),
      60_000,
      "the next turn",
    );
    await release();
    await waitFor(
      async () => ["completed", "failed", "interrupted"].includes((await run(active, next)).status),
      60_000,
      "next",
    );
    expect(await run(active, next)).toEqual({
      failure: null,
      status: "completed",
    });
    expect(Date.now() - reconnectedAt).toBeLessThan(requestTimeoutMs / 2);
    // Stop on the shared Codex app-server frees the conversation on Codex's
    // `thread/closed` evidence without retiring the server, so the recovered
    // turn runs on the same server after the stopped conversation closed.
    const capture = await captured();
    const closedAt = capture.findIndex((record) => typeof record.fakeThreadClosed === "string");
    const turnStarts = capture.flatMap((record, index) =>
      record.method === "turn/start" ? [index] : [],
    );
    expect(closedAt).toBeGreaterThan(-1);
    expect(turnStarts).toHaveLength(2);
    expect(closedAt).toBeLessThan(turnStarts[1]!);
    const [stuck, resumed] = await turnPids();
    expect(resumed).toBe(stuck);
    const ended = await active.host.store.database
      .selectFrom("runs")
      .select(["nextRunnerOrdinal", "bindingGeneration"])
      .where("id", "=", runId)
      .executeTakeFirstOrThrow();
    expect(ended.nextRunnerOrdinal).toBe(lostEvents.length + completedStreamEventTypes.length);
    expect(ended.bindingGeneration).toBeGreaterThan(lostEvents.at(-1)!.bindingGeneration);
    await expectCompletedExactlyOnce(active, runId);
  }, 180_000);
  it("keeps a turn running through a Host restart and finishes it exactly once", async () => {
    const { release, stack: active } = await start({
      executionLeaseMs: 60_000,
    });
    const threadId = await thread(active, "Host restart");
    const runId = (
      await active.queueMessage({
        text: "Write at length.",
        threadId,
      })
    ).runId!;
    await waitFor(async () => (await liveAssistant(active, threadId)) === heldText, 30_000, "held");
    const before = await connectionGeneration(active);
    await active.restartHost();
    await waitFor(async () => (await connectionGeneration(active)) > before, 30_000, "reconnect");
    expect((await run(active, runId)).status).toBe("running");
    await release();
    await waitFor(async () => (await run(active, runId)).status === "completed", 60_000, "done");
    await expectCompletedExactlyOnce(active, runId);
  }, 180_000);
  it("keeps a turn that finished while the Host was down for longer than two leases", async () => {
    const clock = new ManualClock();
    const executionLeaseMs = 12_000;
    const { release, stack: active } = await start({
      executionLeaseMs,
      executionClock: clock,
    });
    const threadId = await thread(active, "Host outage");
    const runId = (
      await active.queueMessage({
        text: "Write at length.",
        threadId,
      })
    ).runId!;
    await waitFor(async () => (await liveAssistant(active, threadId)) === heldText, 30_000, "held");

    // The turn ends while no Host is listening, and stays unacknowledged for
    // well over two leases: the Runner keeps its outcome, and the new Host
    // gives it a fresh lease to come back in.
    await active.restartHost({
      whileDown: async () => {
        await release();
        await waitFor(
          async () => active.settledRunEvent(runId)?.type === "run.completed",
          30_000,
          "Runner journaled completion while Host was down",
        );
        clockMilestones.push({
          stage: "offline completion settled before aging",
          runId,
          domainNow: clock.now(),
          outcome: active.settledRunEvent(runId),
        });
        await advanceExecutionClock(clock, active.host, executionLeaseMs * 2 + 3_000);
        clockMilestones.push({
          stage: "completed journal survived two leases",
          runId,
          domainNow: clock.now(),
          outcome: active.settledRunEvent(runId),
        });
      },
    });
    await waitFor(async () => (await run(active, runId)).status === "completed", 60_000, "done");
    await expectCompletedExactlyOnce(active, runId);
  }, 180_000);
  it("recovers the same turn at once when its Runner process restarts", async () => {
    const { release, stack: active } = await start({
      executionLeaseMs: 60_000,
    });
    const threadId = await thread(active, "Runner restart");
    const runId = (
      await active.queueMessage({
        text: "Write at length.",
        threadId,
      })
    ).runId!;
    await waitFor(async () => (await liveAssistant(active, threadId)) === heldText, 30_000, "held");
    const restarted = Date.now();
    await active.restartRunner();
    await waitFor(
      async () => {
        const listed = await active.api["run.attempts.list"]({
          runId,
        });
        return (
          (listed.ok && listed.data.attempts.length === 2) ||
          ["failed", "interrupted"].includes((await run(active, runId)).status)
        );
      },
      30_000,
      "lost boot",
    );
    // Far sooner than the lease: a new boot proves the old one's work is gone.
    expect(Date.now() - restarted).toBeLessThan(30_000);
    expect((await run(active, runId)).failure).toBeNull();
    const attempts = await active.api["run.attempts.list"]({
      runId,
    });
    expect(attempts).toMatchObject({
      ok: true,
      data: {
        attempts: [
          expect.objectContaining({
            outcome: "interrupted",
          }),
          expect.objectContaining({
            reason: "recovery",
          }),
        ],
      },
    });
    await release();
    await waitFor(
      async () => (await run(active, runId)).status === "completed",
      60_000,
      "recovered",
    );
    await expectCompletedExactlyOnce(active, runId);
    const next = (
      await active.queueMessage({
        text: "Again.",
        threadId,
      })
    ).runId!;
    await waitFor(async () => (await run(active, next)).status === "completed", 60_000, "next");
    const evidenceDirectory = join(tmpdir(), "opensteer-execution-plane-evidence", randomUUID());
    await mkdir(evidenceDirectory, {
      recursive: true,
    });
    const artifact = join(evidenceDirectory, "runner-recovery.json");
    await writeFile(
      artifact,
      JSON.stringify(
        {
          run: await active.host.store.database
            .selectFrom("runs")
            .selectAll()
            .where("id", "=", runId)
            .executeTakeFirstOrThrow(),
          attempts: await active.host.store.database
            .selectFrom("runAttempts")
            .selectAll()
            .where("runId", "=", runId)
            .orderBy("ordinal", "asc")
            .execute(),
          inputs: await active.host.store.database
            .selectFrom("threadInputs")
            .selectAll()
            .where("runId", "=", runId)
            .execute(),
          messages: await active.host.store.database
            .selectFrom("messages")
            .selectAll()
            .where("runId", "=", runId)
            .orderBy("sequence", "asc")
            .execute(),
          notifications: active.notifications.filter((entry) => entry.runId === runId),
          events: await storedRunnerReceipts(active, runId),
          verifiedAt: new Date().toISOString(),
        },
        null,
        2,
      ),
    );
    console.info(`Runner recovery E2E evidence: ${artifact}`);
  }, 180_000);
  it("preserves a delegated recovery through Runner preparation and a dispatch disconnect race", async () => {
    const {
      captured,
      releasePreparation,
      stack: active,
    } = await start({
      engineArguments: ["--capture-tokens"],
      executionLeaseMs: 60_000,
      gatePreparation: true,
    });
    const observation = observeDispatchReadiness(active.host.store);
    const parentId = await active.createThread({
      modelSelection,
      title: "Restart parent",
    });
    const spareId = await active.createThread({
      modelSelection,
      title: "Change selection while preparing",
    });
    const parentSeedRunId = (
      await active.queueMessage({
        text: "Delegate a restart task.",
        threadId: parentId,
      })
    ).runId!;
    await waitFor(
      async () => (await liveAssistant(active, parentId)) === heldText,
      30_000,
      "parent held",
    );
    const token = (await captured()).findLast((record) => record.fakeOpensteerTokens)
      ?.fakeOpensteerTokens?.agentTools;
    if (!token) throw new Error("Parent engine has no agent-control token");
    const proxyUrl = JSON.stringify(await captured())
      .match(/http:\/\/127\.0\.0\.1:\d+\/[\w-]+\/agent-tools/gu)
      ?.at(-1);
    if (!proxyUrl) throw new Error("Parent engine has no agent-tools proxy");
    const client = new Client({
      name: "dispatch-readiness-e2e",
      version: "1",
    });
    const delegated = await (async () => {
      try {
        await client.connect(
          new StreamableHTTPClientTransport(new URL(proxyUrl), {
            requestInit: {
              headers: {
                authorization: `Bearer ${token}`,
              },
            },
          }) as Transport,
        );
        const result = await client.callTool({
          name: "opensteer_task_delegate",
          arguments: {
            message: "Keep the delegated task running until its Runner restarts.",
            title: "Restart task",
          },
        });
        expect(result.isError, JSON.stringify(result)).not.toBe(true);
        return ProductToolResultSchema.parse({
          requestId: randomUUID(),
          type: "thread.delegate.result",
          result: result.structuredContent,
        });
      } finally {
        await client.close();
      }
    })();
    if (delegated.type !== "thread.delegate.result") throw new Error("Parent did not delegate");
    const { delegationId: assignmentId } = delegated.result;
    const { run: childRun, thread: childThread } = await readToolRecords(
      active.host.store,
      delegated.result,
    );
    if (!childRun) throw new Error("Delegated task has no Run");
    await waitFor(
      async () => (await liveAssistant(active, childThread.id)) === heldText,
      30_000,
      "child held",
    );
    const parentTurn = (await captured()).find(
      (record) => record.dispatchReadinessTurn,
    )?.dispatchReadinessTurn;
    if (!parentTurn) throw new Error("Parent turn was not captured");
    await writeFile(parentTurn.releaseFile, "");
    await waitFor(
      async () => (await run(active, parentSeedRunId)).status === "completed",
      30_000,
      "parent idle",
    );
    expect((await run(active, childRun.id)).status).toBe("running");
    const preparingReceived = Promise.withResolvers<void>();
    const preparingMayCommit = Promise.withResolvers<void>();
    const preparingCommitted = Promise.withResolvers<void>();
    const isPreparing = (catalog: { harnessInstanceId: string; status: string }) =>
      catalog.harnessInstanceId === active.harnessInstanceId && catalog.status === "preparing";
    const recordCatalogs = active.host.store.recordHarnessCatalogs.bind(active.host.store);
    const catalogGate = vi
      .spyOn(active.host.store, "recordHarnessCatalogs")
      .mockImplementation(async (input) => {
        if (!input.catalogs.some(isPreparing)) return recordCatalogs(input);
        preparingReceived.resolve();
        await preparingMayCommit.promise;
        const recorded = await recordCatalogs(input);
        if (recorded.some(isPreparing)) preparingCommitted.resolve();
        return recorded;
      });
    restoreDatabaseQuery = () => {
      preparingMayCommit.resolve();
      catalogGate.mockRestore();
    };
    const restarting = active.restartRunner();
    void restarting.catch(() => undefined);
    await waitFor(
      async () => (await captured()).some((record) => record.preparationHeld),
      30_000,
      "replacement initialize held",
    );
    await waitFor(
      async () =>
        ["queued", "starting", "failed"].includes((await run(active, childRun.id)).status),
      30_000,
      "child recovery waits for preparation",
    );
    expect((await run(active, childRun.id)).failure).toBeNull();
    const assignment = await active.host.store.database
      .selectFrom("delegations")
      .selectAll()
      .where("id", "=", assignmentId)
      .executeTakeFirstOrThrow();
    expect(assignment).toMatchObject({
      status: "open",
      resultMessageId: null,
    });
    const recoveryInput = await waitForValue(30_000, async () => {
      const rows = await active.host.store.database
        .selectFrom("messages")
        .selectAll()
        .where("runId", "=", childRun.id)
        .where("kind", "=", "continuation")
        .execute();
      return rows.find((message) => JSON.stringify(message.author).includes('"run-recovery"'));
    });
    const inputId = recoveryInput.id;
    const recoveringRunId = childRun.id;
    observation.observeInput(inputId);
    const command = await active.host.store.database
      .selectFrom("commands")
      .selectAll()
      .where("runId", "=", recoveringRunId)
      .where("type", "=", "run.execute")
      .orderBy("createdAt", "desc")
      .executeTakeFirstOrThrow();
    const resultMessage = await active.host.store.database
      .selectFrom("messages")
      .select(["author", "content", "kind"])
      .where("id", "=", inputId)
      .executeTakeFirstOrThrow();
    expect(resultMessage).toMatchObject({
      author: {
        cause: "run-recovery",
        kind: "platform",
      },
      kind: "continuation",
    });
    const notice = z
      .array(
        z.object({
          type: z.literal("text"),
          text: z.string(),
        }),
      )
      .parse(resultMessage.content)
      .map((part) => part.text)
      .join("\n");
    expect(notice).toContain("Opensteer restarted while you were working");
    // The replacement engine can be held in initialize while the Host still
    // has no catalog for that boot. Gate the write through recovery, then use
    // its commit as the signal to check the catalog the person sees.
    await preparingReceived.promise;
    preparingMayCommit.resolve();
    await preparingCommitted.promise;
    const { environments } = await readTestResource(active.api, "harness-catalog");
    expect(
      environments
        .find((environment) => environment.id === active.environmentId)
        ?.harnessCatalogs.find((catalog) => catalog.harnessInstanceId === active.harnessInstanceId)
        ?.status,
    ).toBe("preparing");
    await waitFor(
      async () => {
        const current = await observation.snapshot(command.id);
        expect(
          current.run.failure,
          "preparation must preserve the continuation rather than dispatch_failed",
        ).toBeNull();
        return current.run.status === "queued" && current.command.status === "pending";
      },
      30_000,
      "preparing continuation queued",
    );
    const heldSnapshots: Awaited<ReturnType<typeof observation.snapshot>>[] = [];
    const holdStartedAt = Date.now();
    // Keep preparation held long enough to observe any dispatch churn.
    await vi.waitUntil(
      async () => {
        const current = await observation.snapshot(command.id);
        expect(
          current.run.failure,
          "preparation must preserve the continuation rather than dispatch_failed",
        ).toBeNull();
        expect(current.command).toMatchObject({
          id: command.id,
          runId: recoveringRunId,
        });
        expect(["pending", "dispatched"]).toContain(current.command.status);
        expect(current.command.attempts).toBeLessThanOrEqual(1);
        expect(
          current.run,
          "preparation must preserve the continuation rather than dispatch_failed",
        ).toMatchObject({
          id: recoveringRunId,
          failure: null,
          bindingGeneration: null,
        });
        expect(["queued", "starting"]).toContain(current.run.status);
        expect(current.inputs).toHaveLength(1);
        expect(current.inputs[0]).toMatchObject({
          messageId: inputId,
          cancelReason: null,
          policy: "queue",
        });
        expect(["claimed", "pending"]).toContain(current.inputs[0]!.state);
        expect(current.runAttempts).toHaveLength(2);
        heldSnapshots.push(current);
        return Date.now() - holdStartedAt >= 2_500;
      },
      { timeout: 3_000, interval: 100 },
    );
    const holdDurationMs = Date.now() - holdStartedAt;
    expect(heldSnapshots.at(-1)!.run.status).toBe("queued");
    expect(heldSnapshots.at(-1)!.command.status).toBe("pending");
    const heldAttempt = await active.host.store.database
      .selectFrom("runAttempts")
      .select(["firstEventAt", "endedAt"])
      .where("runId", "=", recoveringRunId)
      .where("status", "=", "current")
      .executeTakeFirstOrThrow();
    expect(heldAttempt).toEqual({ firstEventAt: null, endedAt: null });
    expect((await captured()).filter((record) => record.dispatchReadinessTurn)).toHaveLength(2);
    const frozenContext =
      heldSnapshots.find((snapshot) => snapshot.run.reportContext !== null)?.run ??
      heldSnapshots.at(-1)!.run;
    for (const snapshot of heldSnapshots) {
      if (snapshot.run.reportContext)
        expect(snapshot.run.reportContext).toEqual(frozenContext.reportContext);
      expect(snapshot.run.initialContext).toEqual(frozenContext.initialContext);
    }
    const refusals = [];
    for (const mutation of [
      {
        environmentId: active.environmentId,
        title: "Refuse during preparation",
        type: "thread.start" as const,
        content: [{ type: "text" as const, text: "Start task" }],
        execution: { harnessInstanceId: active.harnessInstanceId, modelSelection },
      },
      {
        harnessInstanceId: active.harnessInstanceId,
        modelSelection,
        threadId: spareId,
        type: "thread.execution.update" as const,
      },
    ]) {
      const refusal = await active.api["commands.dispatch"]({
        ...mutation,
        idempotencyKey: randomUUID(),
      });
      expect(refusal).toMatchObject({
        ok: false,
        error: {
          retryable: true,
          message: "Preparing Account 1…",
        },
      });
      refusals.push({
        type: mutation.type,
        response: refusal,
      });
    }

    // A Runner lost after disk inspection, before dispatch reads it, is waited for.
    const gate = observation.holdDispatch(command.id);
    const preparationReleasedAt = Date.now();
    let readyDispatchDelayMs: number;
    try {
      await releasePreparation();
      // restartRunner joins runnerReady for the replacement boot, never the old catalog.
      await restarting;
      await waitFor(gate.isEntered, 5_000, "prompt dispatch after preparation settled");
      readyDispatchDelayMs = Date.now() - preparationReleasedAt;
      active.network.block();
      await waitFor(() => executionConnected(active, false), 30_000, "runner disconnected");
    } finally {
      gate.release();
    }
    await waitFor(
      async () =>
        observation
          .snapshotsFor(recoveringRunId)
          .some((retry) => JSON.stringify(retry.command.lastError).includes("Runner is offline")),
      30_000,
      "offline retry",
    );
    const offlineRetry = observation
      .snapshotsFor(recoveringRunId)
      .find((retry) => JSON.stringify(retry.command.lastError).includes("Runner is offline"))!;
    expect(offlineRetry.command).toMatchObject({
      id: command.id,
      runId: recoveringRunId,
      status: "pending",
      lastError: {
        message: "Runner is offline",
      },
    });
    expect(offlineRetry.command.attempts).toBe(heldSnapshots.at(-1)!.command.attempts + 1);
    expect(offlineRetry.run).toMatchObject({
      id: recoveringRunId,
      status: "queued",
      failure: null,
      bindingGeneration: null,
    });
    if (frozenContext.reportContext)
      expect(offlineRetry.run.reportContext).toEqual(frozenContext.reportContext);
    expect(offlineRetry.inputs).toEqual([
      {
        cancelReason: null,
        messageId: inputId,
        policy: "queue",
        runId: recoveringRunId,
        state: "claimed",
      },
    ]);
    expect(offlineRetry.runAttempts).toHaveLength(2);
    active.network.unblock();
    await waitFor(() => executionConnected(active, true), 30_000, "runner reconnected");
    const reconnectedAt = Date.now();
    // Prompt is the dispatch; how long an engine takes to start is the machine's.
    await waitFor(
      async () => (await observation.snapshot(command.id)).command.status !== "pending",
      5_000,
      "prompt dispatch after reconnecting",
    );
    await waitFor(
      async () => (await liveAssistant(active, childThread.id)) === heldText,
      30_000,
      "continuation executing",
    );
    const engineStartDelayAfterReconnectMs = Date.now() - reconnectedAt;
    const deliveredTurn = (await captured()).findLast(
      (record) => record.dispatchReadinessTurn,
    )?.dispatchReadinessTurn;
    if (!deliveredTurn) throw new Error("Continuation input was not captured");
    await writeFile(deliveredTurn.releaseFile, "");
    await waitFor(
      async () => (await run(active, recoveringRunId)).status === "completed",
      60_000,
      "continuation completed",
    );
    const returned = await waitForValue(30_000, async () => {
      const state = await active.host.store.database
        .selectFrom("delegations")
        .selectAll()
        .where("id", "=", assignmentId)
        .executeTakeFirstOrThrow();
      return state.resultMessageId ? state : undefined;
    });
    expect(returned).toMatchObject({
      status: "completed",
      resultStatus: "delivered",
    });
    const parentResult = await active.host.store.database
      .selectFrom("messages")
      .selectAll()
      .where("id", "=", returned.resultMessageId!)
      .executeTakeFirstOrThrow();
    expect(JSON.stringify(parentResult.content)).toContain("Task completed: Restart task");
    expect(JSON.stringify(parentResult.content)).not.toContain("Task failed");
    const parentContinuation = await waitForValue(30_000, async () =>
      active.host.store.database
        .selectFrom("runs")
        .select("id")
        .where("threadId", "=", parentId)
        .where("seedInputId", "=", returned.resultMessageId!)
        .executeTakeFirst(),
    );
    const parentDelivery = await waitForValue(30_000, async () =>
      (await captured())
        .flatMap((entry) => (entry.dispatchReadinessTurn ? [entry.dispatchReadinessTurn] : []))
        .find((turn) => JSON.stringify(turn.input).includes("Task completed: Restart task")),
    );
    await writeFile(parentDelivery.releaseFile, "");
    await waitFor(
      async () => (await run(active, parentContinuation.id)).status === "completed",
      60_000,
      "parent result completed",
    );
    await expectCompletedExactlyOnce(active, parentContinuation.id);
    const engineInputs = (await captured())
      .flatMap((record) => (record.dispatchReadinessTurn ? [record.dispatchReadinessTurn] : []))
      .map((turn) =>
        z
          .array(
            z
              .object({
                text: z.string(),
              })
              .passthrough(),
          )
          .parse(turn.input)
          .map(({ text }) => text)
          .join("\n"),
      );
    const deliveries = engineInputs.filter((input) =>
      input.includes("Opensteer restarted while you were working"),
    );
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]).toContain(notice);
    expect(deliveries[0]!.split("Opensteer restarted while you were working")).toHaveLength(2);
    expect(engineInputs).toHaveLength(4);
    const resultDeliveries = engineInputs.filter((input) =>
      input.includes("Task completed: Restart task"),
    );
    expect(resultDeliveries).toHaveLength(1);
    const finalSnapshot = await observation.snapshot(command.id);
    expect(finalSnapshot.run.reportContext).toEqual(offlineRetry.run.reportContext);
    await expectCompletedExactlyOnce(active, recoveringRunId);
    const finalInput = await active.host.store.database
      .selectFrom("threadInputs")
      .select(["state", "cancelReason", "runId"])
      .where("messageId", "=", inputId)
      .executeTakeFirstOrThrow();
    expect(finalInput).toEqual({
      state: "delivered",
      cancelReason: null,
      runId: recoveringRunId,
    });
    const events = await active.host.store.database
      .selectFrom("runs")
      .select(["id", "status", "completedAt", "failure"])
      .where("id", "in", [parentSeedRunId, childRun.id, recoveringRunId])
      .orderBy("id")
      .execute();
    expect(events.find(({ id }) => id === recoveringRunId)).toMatchObject({
      status: "completed",
      failure: null,
      completedAt: expect.any(Date),
    });
    const evidenceDirectory = join(tmpdir(), "opensteer-e2e-artifacts", randomUUID());
    await mkdir(evidenceDirectory, {
      recursive: true,
    });
    const artifact = join(evidenceDirectory, "dispatch-readiness.json");
    await writeFile(
      artifact,
      JSON.stringify(
        {
          assignmentId,
          childRunId: childRun.id,
          childThreadId: childThread.id,
          commandId: command.id,
          inputId,
          parentId,
          recoveringRunId,
          parentSeedRunId,
          childFailure: (await run(active, childRun.id)).failure,
          holdDurationMs,
          heldSnapshots,
          heldAttempt,
          readyDispatchDelayMs,
          engineStartDelayAfterReconnectMs,
          events,
          retries: observation.snapshotsFor(recoveringRunId),
          refusals,
          engineInput: deliveries[0],
          engineDeliveryCount: deliveries.length,
          finalInput,
          verifiedAt: new Date().toISOString(),
        },
        null,
        2,
      ),
    );
    process.stdout.write(`Dispatch readiness E2E evidence: ${artifact}\n`);
  }, 180_000);
  it("delivers a stop sent while the Runner was unreachable once it reattaches", async () => {
    const { stack: active } = await start({
      executionLeaseMs: 60_000,
    });
    const threadId = await thread(active, "Stop while away");
    const runId = (
      await active.queueMessage({
        text: "Write at length.",
        threadId,
      })
    ).runId!;
    await waitFor(async () => (await liveAssistant(active, threadId)) === heldText, 30_000, "held");
    active.network.block();
    await active.interruptRun(threadId, runId);
    await delay(1_000);
    expect((await run(active, runId)).status).toBe("running");
    active.network.unblock();
    await waitFor(
      async () => (await run(active, runId)).status === "interrupted",
      30_000,
      "stop delivered",
    );
  }, 120_000);
  it("confirms a real Mac Stop with a live engine, SSH shell and owner view", async () => {
    const scratch = await mkdtemp(join(tmpdir(), "mac-stop-"));
    temporary.push(scratch);
    const worker = join(scratch, "engine.mjs");
    const detachedPidFile = join(scratch, "engine-child-pid");
    const termFile = join(scratch, "engine-sigterm");
    await writeFile(
      worker,
      `import { spawn } from "node:child_process";
if (process.argv.includes("app-server") && process.env.OPENSTEER_EXECUTION_SCOPE) {
  const child = spawn(process.execPath, ["-e", ${JSON.stringify(
    `const fs = require("node:fs");
process.on("SIGTERM", () => fs.writeFileSync(${JSON.stringify(termFile)} + "." + process.pid, String(process.pid)));
fs.writeFileSync(${JSON.stringify(detachedPidFile)} + "." + process.ppid, String(process.pid));
setInterval(() => {}, 60_000);`,
  )}], { detached: true, stdio: "ignore" });
  child.unref();
  process.on("SIGTERM", () => {});
  process.argv.push("--survive-parent", "--orphan-engine");
}
process.argv[1] = ${JSON.stringify(fakeCodexAppServer)};
await import(${JSON.stringify(fakeCodexAppServer)});`,
    );
    type SavedChoice = { readonly stopped: boolean; readonly at: string | null };
    interface StopFile {
      load(): Promise<SavedChoice>;
      save(state: SavedChoice): Promise<void>;
    }
    const { DesktopLocalStop, localStopFileStore } = await vi.importActual<{
      localStopFileStore(path: string): StopFile;
      DesktopLocalStop: new (options: {
        store: StopFile;
        restart: () => Promise<void>;
        log: () => void;
      }) => {
        readonly agentsStoppedSince: string | null;
        readonly phase: string;
        readonly problem: string | null;
        readonly stoppedAt: string | null;
        restore(): Promise<void>;
        stop(): Promise<void>;
        resume(): Promise<void>;
        subscribe(listener: () => void): () => void;
      };
    }>("../../../desktop/src/app/local-stop.js");
    const file = localStopFileStore(join(scratch, "choice.json"));
    const browser = await startStopBrowser();
    const shellData = stopShellData();
    const syntheticCommands = new Set<string>();
    const syntheticShells = new Set<string>();
    const syntheticBrowser = new Set<string>();
    const syntheticRequests = new Set<string>();
    const steps: string[] = [];
    const livePids: number[] = [];
    let mode: string | null = null;
    let stop!: InstanceType<typeof DesktopLocalStop>;
    const viewers: ReturnType<typeof fixtureOwnerView>[] = [];
    const restoreViews: (() => void)[] = [];
    try {
      const { stack: active, turnPids } = await start({
        config: { shutdownGraceMs: 100 },
        executionLeaseMs: 60_000,
        realRunner: true,
        agentsStoppedSince: null,
        browser: browser.config,
        runnerWire: {
          observeAuxiliary: true,
          shellData: shellData.accept,
          filter: (direction, frame) =>
            direction !== "runner" ||
            !(
              syntheticCommands.has(String(frame.commandId)) ||
              syntheticShells.has(String(frame.sessionId)) ||
              syntheticBrowser.has(String(frame.channelId)) ||
              syntheticRequests.has(String(frame.requestId))
            ),
        },
        runnerChild: {
          fixture: worker,
          stopJourney: {
            computerUseBridge: { token: browser.config.bridgeToken, url: browser.computerUseUrl },
            beforeSignal: async () => {
              expect(await file.load()).toEqual({ stopped: mode !== null, at: mode });
              expect(stop.phase).toBe("stopping");
              expect(stop.stoppedAt).toBeNull();
              steps.push("saved before signal");
            },
            afterProof: (oldPid) => {
              expect(stop.phase).toBe("stopping");
              expect(stop.stoppedAt).toBeNull();
              for (const pid of [oldPid, ...livePids])
                expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
              steps.push("exit independently confirmed");
            },
          },
        },
      });
      stop = new DesktopLocalStop({
        store: file,
        restart: async () => {
          mode = stop.agentsStoppedSince;
          await active.restartRunner(mode);
        },
        log: () => undefined,
      });
      await stop.restore();
      stop.subscribe(() => {
        if (stop.stoppedAt) steps.push("reported stopped");
      });
      const wire = active.wire!;
      const lastFrame = (type: string) =>
        wire.frames.findLast(({ frame }) => frame.type === type)?.frame;
      const waitFrame = (type: string, predicate: (frame: Record<string, unknown>) => boolean) =>
        waitForValue(
          10_000,
          async () =>
            wire.frames.findLast(({ frame }) => frame.type === type && predicate(frame))?.frame,
        ).catch((error: unknown) => {
          throw new Error(
            `Waiting for ${type}. Recent traffic: ${wire.frames
              .slice(-20)
              .map(({ frame }) => `${frame.type}:${frame.module ?? ""}`)
              .join(", ")}`,
            { cause: error },
          );
        });
      const auxiliary = async (module: string, bootId?: unknown) => {
        const response = await waitFrame(
          "host.auxiliary.welcome",
          (frame) => frame.module === module && (!bootId || frame.bootId === bootId),
        );
        const {
          bootId: boot,
          connectionGeneration,
          connectionId,
          connectionLeaseId,
          runnerId,
          auxiliaryStreamId,
        } = RunnerAuxiliaryWelcomeSchema.parse(response);
        return {
          bootId: boot,
          connectionGeneration,
          connectionId,
          connectionLeaseId,
          runnerId,
          auxiliaryStreamId,
          module,
        };
      };
      const shell = async (
        sessionId: string,
        runId: RunId,
        threadId: ThreadId,
        bootId?: unknown,
      ) => {
        const fence = await auxiliary("shell", bootId);
        syntheticShells.add(sessionId);
        wire.sendHost("shell", {
          ...fence,
          type: "host.shell.session.open",
          sessionId,
          authority: {
            callerMachineName: "Fixture caller",
            policyRevision: 1,
            requestedBy: createId("user"),
            runId,
            sessionId,
            startedAt: new Date().toISOString(),
            threadId,
            threadTitle: "Stop journey",
          },
          dataTicket: shellData.ticket,
          machineName: "Fixture Mac",
          policy: { reach: "owner", commands: true, forwarding: false, shares: [] },
        });
      };
      const capabilities = new Map<unknown, BrowserCapabilityReference>();
      const browserChannel = async (actor: "agent" | "person", bootId?: unknown) => {
        const fence = await auxiliary("browser", bootId);
        let capability = capabilities.get(fence.bootId);
        if (!capability) {
          const lease = BrowserCapabilityLeaseSchema.parse({
            capabilityGeneration: 1,
            capabilityLeaseId: `bcl_${randomUUID()}`,
            runtimeId: browser.config.runtimeId,
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          });
          const requestId = randomUUID();
          syntheticRequests.add(requestId);
          wire.sendHost("browser", { ...fence, type: "capability.grant", requestId, lease });
          await waitFrame("capability.accepted", (frame) => frame.requestId === requestId);
          const { capabilityGeneration, capabilityLeaseId, runtimeId } = lease;
          capability = { capabilityGeneration, capabilityLeaseId, runtimeId };
          capabilities.set(fence.bootId, capability);
        }
        const channelId = `bch_${randomUUID()}`;
        syntheticBrowser.add(channelId);
        wire.sendHost("browser", {
          ...fence,
          requestId: randomUUID(),
          type: "browser.attach",
          capability,
          channelId,
          attachTicket: attachTicket(capability.runtimeId, actor),
        });
        return { channelId, capability, fence };
      };
      const manuallyPaused = await thread(active, "Manually paused");
      const pausedRun = (
        await active.queueMessage({ text: "Write at length.", threadId: manuallyPaused })
      ).runId!;
      await waitFor(
        async () => (await liveAssistant(active, manuallyPaused)) === heldText,
        30_000,
        "working",
      );
      await active.queueMessage({ text: "Keep this one paused.", threadId: manuallyPaused });
      await active.interruptRun(manuallyPaused, pausedRun);
      await waitFor(
        async () => (await run(active, pausedRun)).status === "interrupted",
        30_000,
        "manual Stop",
      );

      const threadId = await thread(active, "Held while stopped");
      const first = (await active.queueMessage({ text: "Write at length.", threadId })).runId!;
      await waitFor(
        async () => (await liveAssistant(active, threadId)) === heldText,
        30_000,
        "working",
      );
      const enginePid = (await turnPids()).at(-1);
      expect(enginePid).toBeDefined();
      await active.queueMessage({ text: "Resume working after Stop.", threadId });

      const stubbornPid = await waitForValue(5_000, async () =>
        readFile(`${detachedPidFile}.${enginePid}`, "utf8")
          .then(Number)
          .catch(() => undefined),
      );
      const sessionId = `shs_${randomUUID()}`;
      await shell(sessionId, first, threadId);
      const ssh = await shellData.start();
      livePids.push(enginePid!, stubbornPid, ssh.pid);
      const owner = await browserChannel("person");
      await waitFrame("browser.attached", (frame) => frame.channelId === owner.channelId);
      const viewId = ComputerViewIdSchema.parse(`cvw_${randomUUID()}`);
      // Only the native view's approval is seeded. The real Home serves and ends the viewer socket.
      const deviceId = await active.host.store.requireSelfDeviceId(active.agentHome.computerId);
      const displayStream = () => active.host.computerApps.displayStream(deviceId);
      const authorization = vi
        .spyOn(active.host.computerViews, "authorizeDisplay")
        .mockImplementation(async () => {
          const stream = displayStream();
          if (!stream || stream === "unsupported") throw new Error("No fixture display stream");
          return { deviceId, route: stream.route };
        });
      const sourceLive = vi.spyOn(active.host.computerViews, "isDisplayLive").mockReturnValue(true);
      restoreViews.push(
        authorization.mockRestore.bind(authorization),
        sourceLive.mockRestore.bind(sourceLive),
      );
      const displayReady = async () => {
        await waitFor(
          () => typeof displayStream() === "object" && displayStream() !== null,
          5_000,
          "owner display capability reported",
        );
      };
      await auxiliary("integrations");
      await displayReady();
      const openView = () => {
        const viewer = fixtureOwnerView(active.hostOrigin, active.sessionCookie, viewId);
        viewers.push(viewer);
        return viewer;
      };
      const view = openView();
      await vi.waitFor(
        () => {
          expect(
            browser.displayStarts,
            JSON.stringify({
              viewer: view.frames,
              media: view.media.records,
              native: browser.nativeRequests,
            }),
          ).toHaveLength(1);
        },
        { timeout: 5_000 },
      );
      for (const pid of livePids) expect(() => process.kill(pid, 0)).not.toThrow();
      const runningCommand = HostToRunnerMessageSchema.parse(lastFrame("host.command"));
      if (runningCommand.type !== "host.command") throw new Error("Missing Run dispatch");

      await stop.stop();
      expect(stop.problem).toBeNull();
      expect(steps).toEqual([
        "saved before signal",
        "exit independently confirmed",
        "reported stopped",
      ]);
      await view.closed;
      expect(view.frames).toContainEqual(
        expect.objectContaining({
          type: "display.state",
          state: "stopped",
          reason: "device-restarting",
        }),
      );
      expect(await readFile(`${termFile}.${stubbornPid}`, "utf8")).toBe(String(stubbornPid));
      for (const group of [stubbornPid, ssh.pid])
        expect(() => process.kill(-group, 0)).toThrow(/ESRCH/);
      await ssh.ended;
      livePids.length = 0;
      const welcome = lastFrame("host.welcome")!;
      const bootId = welcome.bootId;
      expect(bootId).not.toBe(runningCommand.bootId);
      expect(lastFrame("runner.authenticate")?.descriptor).toMatchObject({
        bootId,
        agentsStoppedSince: stop.stoppedAt,
      });
      const commandId = createId("command");
      syntheticCommands.add(commandId);
      const {
        bootId: boot,
        connectionGeneration,
        connectionId,
        connectionLeaseId,
        runnerId,
      } = welcome;
      wire.sendHost("primary", {
        bootId: boot,
        connectionGeneration,
        connectionId,
        connectionLeaseId,
        runnerId,
        type: "host.command",
        command: { ...runningCommand.command, commandId },
      });
      expect(
        await waitFrame("runner.command-rejected", (frame) => frame.commandId === commandId),
      ).toMatchObject({ error: { reason: "computer_stopped", retryable: true } });
      const refusedShell = `shs_${randomUUID()}`;
      await shell(refusedShell, first, threadId, bootId);
      expect(
        await waitFrame(
          "runner.shell.session.rejected",
          (frame) => frame.sessionId === refusedShell,
        ),
      ).toMatchObject({ error: { code: "computer_stopped" } });
      const refusedBrowser = await browserChannel("agent", bootId);
      expect(
        await waitFrame(
          "browser.command-error",
          (frame) => frame.channelId === refusedBrowser.channelId,
        ),
      ).toMatchObject({ error: { reason: "device-stopped" } });
      const ownerWhileStopped = await browserChannel("person", bootId);
      await waitFrame(
        "browser.attached",
        (frame) => frame.channelId === ownerWhileStopped.channelId,
      );
      const agentCommand = randomUUID();
      wire.sendHost("browser", {
        ...ownerWhileStopped.fence,
        channelId: ownerWhileStopped.channelId,
        capability: ownerWhileStopped.capability,
        type: "browser.client-message",
        message: {
          type: "cdp.command",
          requestId: agentCommand,
          command: { method: "Runtime.evaluate", parameters: { expression: "1" } },
        },
      });
      expect(
        await waitFrame(
          "browser.server-message",
          (frame) =>
            z.object({ requestId: z.literal(agentCommand) }).safeParse(frame.message).success,
        ),
      ).toMatchObject({ message: { type: "cdp.error", error: { reason: "device-stopped" } } });
      wire.sendHost("browser", {
        ...ownerWhileStopped.fence,
        channelId: ownerWhileStopped.channelId,
        capability: ownerWhileStopped.capability,
        type: "browser.client-message",
        message: { type: "tabs.resync" },
      });
      await waitFor(
        async () => browser.frames.some((frame) => JSON.parse(frame).type === "tabs.resync"),
        5_000,
        "owner browser input while stopped",
      );

      await auxiliary("integrations", bootId);
      await displayReady();
      const reopened = openView();
      await waitFor(
        async () => browser.displayStarts.length === 2,
        5_000,
        "owner display reopened while stopped",
      );
      reopened.terminate();

      // The Home ends the Run once the stopped Runner, connected again, has attached.
      await vi.waitFor(
        async () =>
          expect(await run(active, first)).toMatchObject({
            status: "failed",
            failure: {
              code: "computer_stopped",
              message: expect.stringMatching(/^Stopped on .+\.$/u),
            },
          }),
        { timeout: 5_000, interval: 100 },
      );
      expect(() => process.kill(enginePid!, 0)).toThrow(/ESRCH/);
      const machines = await active.api["machines.list"]({});
      if (!machines.ok) throw new Error(machines.error.message);
      expect(machines.data.machines.some((machine) => machine.agentsStoppedSince)).toBe(true);
      const newThread = await thread(active, "Sent while stopped");
      const newRun = (
        await active.queueMessage({ text: "Wait for this Mac.", threadId: newThread })
      ).runId!;
      expect((await run(active, newRun)).status).toBe("queued");

      const successor = await active.host.store.database
        .selectFrom("runs")
        .select("id")
        .where("threadId", "=", threadId)
        .where("status", "=", "queued")
        .executeTakeFirstOrThrow();
      await stop.resume();
      expect(stop.phase).toBe("running");
      expect(stop.problem).toBeNull();
      await waitFor(
        async () => (await run(active, successor.id)).status === "running",
        5_000,
        "held Run on Resume",
      );
      const pause = await active.host.store.database
        .selectFrom("threads")
        .select("inputQueuePaused")
        .where("id", "=", manuallyPaused)
        .executeTakeFirstOrThrow();
      expect(pause.inputQueuePaused).toBe(true);
    } finally {
      for (const viewer of viewers) viewer.terminate();
      for (const restore of restoreViews) restore();
      shellData.close();
      await browser.close();
    }
  }, 120_000);
  it("records a Run its computer stopped as interrupted, at once while the Home is reachable", async () => {
    const { stack: active } = await start({ executionLeaseMs: 60_000 });
    const threadId = await thread(active, "Stopped on this computer");
    const runId = (await active.queueMessage({ text: "Write at length.", threadId })).runId!;
    await waitFor(async () => (await liveAssistant(active, threadId)) === heldText, 30_000, "held");
    expect(active.stopRunLocally(runId)).toBe(true);
    await waitFor(
      async () => (await run(active, runId)).status === "interrupted",
      30_000,
      "local stop reported",
    );
  }, 120_000);
  it("records a Run its computer stopped while the Home was unreachable once it reattaches", async () => {
    const { stack: active } = await start({ executionLeaseMs: 60_000 });
    const threadId = await thread(active, "Stopped here while away");
    const runId = (await active.queueMessage({ text: "Write at length.", threadId })).runId!;
    await waitFor(async () => (await liveAssistant(active, threadId)) === heldText, 30_000, "held");
    active.network.block();
    expect(active.stopRunLocally(runId)).toBe(true);
    // The Runner has ended it and holds the report while the Home is out of reach.
    await vi.waitFor(() => expect(active.settledRunEvent(runId)?.type).toBe("run.interrupted"), {
      timeout: 30_000,
    });
    expect((await run(active, runId)).status).toBe("running");
    active.network.unblock();
    await waitFor(
      async () => (await run(active, runId)).status === "interrupted",
      30_000,
      "local stop replayed",
    );
  }, 120_000);
  it("delivers an answer to a Request given while the Runner was unreachable", async () => {
    const { stack: active } = await start({
      executionLeaseMs: 60_000,
      scenario: "run-scoped-approval",
    });
    const threadId = await thread(active, "Approve while away");
    await active.updateThreadAccess(threadId, "approval-required");
    const runId = (
      await active.queueMessage({
        text: "Run the tests.",
        threadId,
      })
    ).runId!;
    const request = await waitForValue(30_000, async () =>
      active.host.store.database
        .selectFrom("requests")
        .select(["id", "presentation", "revision"])
        .where("originatingRunId", "=", runId)
        .where("status", "=", "pending")
        .executeTakeFirst(),
    );
    const presentation = request.presentation as {
      readonly options: readonly {
        readonly hint?: string;
        readonly id: string;
      }[];
    };
    const allow = presentation.options.find((option) => option.hint !== "reject-once")!;
    active.network.block();
    const key = `respond-${randomUUID()}`;
    await testRpcData(
      active.hostOrigin,
      "commands.dispatch",
      {
        idempotencyKey: key,
        expectedRevision: request.revision,
        requestId: request.id,
        response: {
          kind: "choice",
          optionId: allow.id,
        },
        type: "request.respond",
      },
      {
        headers: {
          cookie: active.sessionCookie,
          "content-type": "application/json",
          "idempotency-key": key,
          origin: active.hostOrigin.origin,
        },
      },
    );
    active.network.unblock();
    await waitFor(async () => (await run(active, runId)).status === "completed", 30_000, "answer");
  }, 120_000);
  it("delivers an answer while a sibling Run in the same personal Host streams, without dropping the Runner", async () => {
    const {
      advanceSibling,
      release,
      stack: active,
    } = await start({
      executionLeaseMs: 60_000,
      scenario: "sibling-approval-race",
    });
    const streaming = await active.createThread({
      modelSelection,
      title: "Streaming",
    });
    const asking = await active.createThread({
      modelSelection,
      title: "Asking",
    });
    await active.updateThreadAccess(asking, "approval-required");
    const streamingRun = (
      await active.queueMessage({
        text: "Keep notes.",
        threadId: streaming,
      })
    ).runId!;
    const askingRun = (
      await active.queueMessage({
        text: "Ask before acting.",
        threadId: asking,
      })
    ).runId!;
    const request = await waitForValue(30_000, async () =>
      active.host.store.database
        .selectFrom("requests")
        .select(["id", "presentation", "revision"])
        .where("originatingRunId", "=", askingRun)
        .where("status", "=", "pending")
        .executeTakeFirst(),
    );
    await waitFor(
      async () => (await assistantRows(active, streamingRun)).length === 1,
      30_000,
      "sibling streaming",
    );
    const generation = await connectionGeneration(active);
    const presentation = request.presentation as {
      readonly options: readonly {
        readonly hint?: string;
        readonly id: string;
      }[];
    };
    const allow = presentation.options.find((option) => option.hint !== "reject-once")!;
    await expect(
      active.host.store.database
        .selectFrom("personalAttention")
        .select("requestId")
        .where("requestId", "=", request.id)
        .executeTakeFirstOrThrow(),
    ).resolves.toEqual({ requestId: request.id });
    // Observe each writer's own backend without changing its SQL or lock acquisition. Only two
    // writes wait at the row, the others in the Host (`commitPersonalMutation`), and any of its own
    // may be one of the two. So a write waits from its call on, wherever: the row is held.
    const asked = new Set<"answer" | "sibling">();
    const writer = new AsyncLocalStorage<"answer" | "sibling">();
    const ask = <Result>(role: "answer" | "sibling", write: () => Result) => {
      asked.add(role);
      return writer.run(role, write);
    };
    const backendPids = new Map<"answer" | "sibling", number>();
    const query = PgClient.prototype.query;
    restoreDatabaseQuery = () => {
      PgClient.prototype.query = query;
    };
    PgClient.prototype.query = function (this: PgClient, ...args: unknown[]) {
      const role = writer.getStore();
      const statement = typeof args[0] === "string" ? args[0] : (args[0] as { text?: string }).text;
      if (
        role &&
        !backendPids.has(role) &&
        statement?.includes('from "client_sync_state"') &&
        statement.includes("for no key update")
      ) {
        backendPids.set(role, (this as PgClient & { processID: number }).processID);
      }
      return Reflect.apply(query, this, args);
    } as typeof query;
    const enqueue = active.host.store.enqueueRunnerControl.bind(active.host.store);
    vi.spyOn(active.host.store, "enqueueRunnerControl").mockImplementation((input) =>
      input.type === "request.respond" && input.requestId === request.id
        ? ask("answer", () => enqueue(input))
        : enqueue(input),
    );
    const commit = active.host.store.commitRunnerEvents.bind(active.host.store);
    vi.spyOn(active.host.store, "commitRunnerEvents").mockImplementation((inputs) =>
      inputs.some(({ event }) => event.runId === streamingRun)
        ? ask("sibling", () => commit(inputs))
        : commit(inputs),
    );
    const locked = Promise.withResolvers<number>();
    const unlock = Promise.withResolvers<void>();
    const blocker = active.host.store.database.transaction().execute(async (transaction) => {
      await transaction
        .selectFrom("clientSyncState")
        .select("deploymentId")
        .forNoKeyUpdate()
        .executeTakeFirstOrThrow();
      const result = await sql<{
        pid: number;
      }>`select pg_backend_pid() as pid`.execute(transaction);
      locked.resolve(result.rows[0]!.pid);
      await unlock.promise;
    });
    void blocker.catch(locked.reject);
    const blockerPid = await locked.promise;
    const contention: number[][] = [];
    const backendSamples: unknown[] = [];
    const waiting = async () => {
      const result = await sql<{
        pid: number;
        query: string;
        xactStart: Date;
        backendStart: Date;
        waitEvent: string;
      }>`
        with recursive blocked(pid) as (
          select pid from pg_stat_activity
          where datname = current_database() and ${blockerPid} = any(pg_blocking_pids(pid))
          union
          select activity.pid from pg_stat_activity activity
          join blocked on blocked.pid = any(pg_blocking_pids(activity.pid))
          where activity.datname = current_database()
        )
        select activity.pid, activity.query, activity.xact_start, activity.backend_start,
          activity.wait_event, pg_blocking_pids(activity.pid) as blockers
        from blocked join pg_stat_activity activity using (pid) order by pid
      `.execute(active.host.store.database);
      const pids = result.rows.map(({ pid }) => pid);
      contention.push(pids);
      backendSamples.push({ at: new Date().toISOString(), backends: result.rows });
      return pids;
    };
    const key = `respond-${randomUUID()}`;
    const answer = testRpcData(
      active.hostOrigin,
      "commands.dispatch",
      {
        idempotencyKey: key,
        expectedRevision: request.revision,
        requestId: request.id,
        response: {
          kind: "choice",
          optionId: allow.id,
        },
        type: "request.respond",
      },
      {
        headers: {
          cookie: active.sessionCookie,
          "content-type": "application/json",
          "idempotency-key": key,
          origin: active.hostOrigin.origin,
        },
      },
    );
    void answer.catch(() => undefined);
    try {
      // Queue the answer ahead of one sibling event on the same held row.
      // Acceptance must bypass that event while the answer holds the personal event fence.
      await waitFor(
        async () => asked.has("answer") && (await waiting()).length > 0,
        30_000,
        "blocked answer",
      );
      expect(asked.has("sibling")).toBe(false);
      await advanceSibling();
      await waitFor(
        async () => asked.has("sibling") && (await waiting()).length > 0,
        30_000,
        "blocked sibling event",
      );
    } finally {
      unlock.resolve();
      await blocker;
    }
    await answer;
    await waitFor(
      async () => (await run(active, askingRun)).status === "completed",
      30_000,
      "answer delivered",
    );
    await release();
    await waitFor(
      async () => (await run(active, streamingRun)).status === "completed",
      60_000,
      "sibling done",
    );
    const after = await connectionGeneration(active);
    expect(after).toBe(generation);
    await expect(
      active.host.store.database
        .selectFrom("requests")
        .select(["status", "response"])
        .where("id", "=", request.id)
        .executeTakeFirstOrThrow(),
    ).resolves.toMatchObject({
      status: "fulfilled",
      response: { kind: "choice", optionId: allow.id },
    });
    const outputDirectory =
      process.env.OPENSTEER_EXECUTION_PLANE_E2E_OUTPUT ??
      (await mkdtemp(join(tmpdir(), "opensteer-sibling-approval-")));
    await mkdir(outputDirectory, {
      recursive: true,
    });
    await writeFile(
      join(outputDirectory, "sibling-approval.json"),
      JSON.stringify(
        {
          blockerPid,
          contention,
          backendSamples,
          backendPids: Object.fromEntries(backendPids),
          askingRun,
          streamingRun,
          connectionGenerations: {
            before: generation.toString(),
            after: after.toString(),
          },
          status: {
            asking: await run(active, askingRun),
            streaming: await run(active, streamingRun),
          },
        },
        null,
        2,
      ) + "\n",
    );
    console.info(`Sibling approval E2E evidence: ${outputDirectory}`);
  }, 120_000);
  it("dispatches new turns while other Runs wait, all running at once", async () => {
    // The Host dispatches two commands at a time; three held Runs must all run.
    const { release, stack: active } = await start({
      executionLeaseMs: 60_000,
    });
    const threads = await Promise.all(
      ["First", "Second", "Third"].map((title) => thread(active, title)),
    );
    const runIds: RunId[] = [];
    for (const threadId of threads) {
      runIds.push(
        (
          await active.queueMessage({
            text: "Write at length.",
            threadId,
          })
        ).runId!,
      );
    }
    await waitFor(
      async () =>
        (await Promise.all(threads.map((threadId) => liveAssistant(active, threadId)))).every(
          (text) => text === heldText,
        ),
      30_000,
      "every run running at once",
    );
    await release();
    for (const runId of runIds) {
      await waitFor(async () => (await run(active, runId)).status === "completed", 60_000, "done");
    }
  }, 180_000);
});
async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  budget: number | AbortSignal,
  label: string,
): Promise<void> {
  await vi.waitFor(
    async () => {
      if (typeof budget !== "number") budget.throwIfAborted();
      expect(await predicate(), `Timed out waiting for ${label}`).toBe(true);
    },
    { timeout: typeof budget === "number" ? budget : 30_000, interval: 100 },
  );
}
async function waitForValue<T>(timeoutMs: number, read: () => Promise<T | undefined>): Promise<T> {
  return vi.waitFor(
    async () => {
      const value = await read();
      expect(value, "Timed out waiting for a value").not.toBeUndefined();
      return value!;
    },
    { timeout: timeoutMs, interval: 100 },
  );
}
