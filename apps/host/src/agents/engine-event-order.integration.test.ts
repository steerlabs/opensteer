import {
  HarnessIdSchema,
  ModelSelectionSchema,
  createId,
  harnessUsageLimitFailureCode,
} from "@opensteer/core";
import {
  HarnessRegistry,
  TurnPublisher,
  contextMeasurement,
  runEndedEvent,
  runFailedEvent,
  runStartedEvent,
  type HarnessDriver,
  type HarnessEvent,
  type HarnessSession,
} from "@opensteer/harness";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { startVerticalStack, type VerticalStack } from "./vertical-stack.test-support.js";

/*
 * Engines differ in what they report first: a context size before the prompt is
 * even sent, a tool before anything says the turn began. Whatever the order, the
 * Host records the Run and the person gets the reply, or the engine's own reason
 * for not giving one.
 */
const databaseUrl = process.env.OPENSTEER_TEST_DATABASE_URL;
const kind = HarnessIdSchema.parse("scripted");
const modelSelection = ModelSelectionSchema.parse({
  modelId: "scripted-model",
  options: {},
  providerId: "scripted",
});
const capabilities = {
  approvals: false,
  attachments: false,
  interruption: true,
  mcpImageContent: false,
  resume: true,
  steering: false,
  toolCalls: true,
  userInput: false,
} as const;

const measured = contextMeasurement(1_234, 200_000);
const reply = (): HarnessEvent => ({
  data: { content: [{ text: "Here you go.", type: "text" }], messageId: createId("message") },
  type: "assistant.message",
});

describe.skipIf(!databaseUrl)("what an engine reports first", () => {
  let stack: VerticalStack;
  let script: readonly HarnessEvent[] = [];

  function session(reference: string): HarnessSession {
    const publisher = new TurnPublisher();
    return {
      events: publisher.events,
      execute: async () => {
        for (const event of script) publisher.publish(event);
      },
      interrupt: async () => undefined,
      providerSessionReference: reference,
      resolveRequest: async () => undefined,
      stop: async () => publisher.closeStream(),
    };
  }
  const driver: HarnessDriver = {
    accessModes: ["full-access"],
    capabilities,
    configSchema: z.strictObject({}),
    create: async ({ instanceId }) => ({
      capabilities,
      close: async () => undefined,
      instanceId,
      resumeSession: async (reference) => session(reference),
      startSession: async () => session(`scripted-${createId("run")}`),
    }),
    inspect: async () => ({
      models: [
        {
          displayName: "Scripted",
          isDefault: true,
          modelId: modelSelection.modelId,
          options: [],
          providerId: modelSelection.providerId,
        },
      ],
      status: "ready",
    }),
    kind,
    sources: [
      {
        fields: [],
        kind: "first-party",
        label: "Scripted",
        quota: "none",
        sourceId: "scripted",
        stateKinds: ["isolated"],
      },
    ],
  };

  beforeAll(async () => {
    const harnesses = new HarnessRegistry();
    harnesses.registerDriver(driver);
    stack = await startVerticalStack({
      catalogTimeoutMs: 30_000,
      databaseUrl: databaseUrl!,
      harnessInstance: {
        config: {},
        driverKind: kind,
        sourceId: "scripted",
        stateKind: "isolated",
      },
      harnesses,
      runTimeoutMs: 30_000,
    });
  }, 120_000);
  afterAll(() => stack?.close(), 60_000);

  async function send(events: readonly HarnessEvent[]) {
    script = events;
    const threadId = await stack.createThread({ modelSelection, title: "Order" });
    const turn = await stack.sendMessage({ text: "Go.", threadId });
    const run = await stack.host.store.database
      .selectFrom("runs")
      .leftJoin("providerSessions", "providerSessions.id", "runs.providerSessionId")
      .select(["runs.failure", "runs.startedAt", "providerSessions.contextSnapshot"])
      .where("runs.id", "=", turn.runId)
      .executeTakeFirstOrThrow();
    return { ...run, assistantText: turn.assistantText, status: turn.status };
  }

  it("answers when the engine measures its context before it starts", async () => {
    expect(
      await send([measured, runStartedEvent(), reply(), runEndedEvent("completed")]),
    ).toMatchObject({
      assistantText: "Here you go.",
      contextSnapshot: { usedTokens: 1_234, windowTokens: 200_000 },
      failure: null,
      status: "completed",
    });
  });

  it("answers when the engine never says it started", async () => {
    const streamed: HarnessEvent = { data: { text: "Here" }, type: "assistant.delta" };
    expect(await send([streamed, reply(), measured, runEndedEvent("completed")])).toMatchObject({
      assistantText: "Here you go.",
      contextSnapshot: { usedTokens: 1_234 },
      failure: null,
      startedAt: expect.any(Date),
      status: "completed",
    });
  });

  it("keeps the engine's own reason, and says nothing was sent, when it fails after measuring", async () => {
    expect(
      await send([
        measured,
        runFailedEvent({
          code: harnessUsageLimitFailureCode,
          message: "You have reached your usage limit",
          retryable: false,
        }),
      ]),
    ).toMatchObject({
      failure: {
        code: harnessUsageLimitFailureCode,
        message: "You have reached your usage limit",
      },
      startedAt: null,
      status: "failed",
    });
  });
});
