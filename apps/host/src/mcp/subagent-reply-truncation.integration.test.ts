import { randomUUID } from "node:crypto";
import { AesGcmSecretVault, StaticEncryptionKeyProvider } from "@opensteer/access/host";
import { ThreadReadOutputSchema } from "@opensteer/agent-tools/outputs";
import { opensteer_subagent_read } from "@opensteer/agent-tools/tools";
import { createId, DeviceIdSchema, OpensteerError, ThreadAccessModeSchema } from "@opensteer/core";
import { TabStore } from "@opensteer/database";
import {
  describeStore,
  pendingEvent,
  personalBrowserRepository,
  type StoreFixture,
} from "@opensteer/database/test-support/store";
import { CommandService, KeyedAdmissionQueue, RealtimeHub } from "@opensteer/orchestration";
import type { PendingAgentEvent } from "@opensteer/protocol";
import { expect, onTestFinished, vi } from "vitest";
import { BrowserService } from "../browser/browser-service.js";
import type { ComputerUseService } from "../computer-use/computer-use-service.js";
import { TaskQuestionNotices } from "../threads/task-question-notices.js";
import { ThreadService } from "../threads/thread-service.js";
import type { RunCaller } from "./agent-caller.js";
import { ProductToolHandlers } from "./handlers/product.js";
import { personalTestExecution } from "./personal-execution.test-support.js";
import { productToolOutput } from "./tool-output.js";

type Fixture = Awaited<ReturnType<StoreFixture["startRunFixture"]>>;

function setup(storeFixture: StoreFixture, f: Fixture) {
  const { store } = storeFixture;
  const realtime = new RealtimeHub();
  const detach = storeFixture.observePersonalCommits((head, scopes) => realtime.wake(head, scopes));
  onTestFinished(detach);
  const vault = new AesGcmSecretVault(
    new StaticEncryptionKeyProvider(new Map([[1, Buffer.alloc(32, 7)]]), 1),
  );
  const questionNotices = new TaskQuestionNotices({
    database: store.database,
    wake: () => {},
    onError: (error) => {
      throw error;
    },
  });
  const commands = new CommandService({
    store,
    admission: new KeyedAdmissionQueue({
      maxInFlight: 8,
      maxQueuedBytes: 4_000_000,
      maxQueuedCommands: 100,
    }),
    onExecutionQueued: () => {},
  });
  const browser = new BrowserService({
    deploymentId: f.deploymentId,
    repository: personalBrowserRepository(store),
    signer: {} as never,
    hostOrigin: new URL("https://host.test"),
    onSessionsChanged: () => {},
  });
  const computerUse = {
    sessionsForRunner: vi.fn<ComputerUseService["sessionsForRunner"]>(() => []),
    authorizeDisplay: vi.fn(async () => ({ deviceId: DeviceIdSchema.parse(f.runnerId) })),
  };
  const threads = new ThreadService({
    store,
    commands,
    browser,
    runners: {
      canRunHarness: () => true,
      harnessAccessModes: () => ThreadAccessModeSchema.options,
      takesWork: () => true,
      identityForEnvironment: () => undefined,
      attachmentInputFailure: () => null,
    },
    placeContext: {} as never,
  });
  const product = new ProductToolHandlers({
    deploymentId: createId("deployment"),
    store,
    commands,
    browser,
    threads,
    realtime,
    requestResponseVault: vault,
    questionNotices,
    computerUse,
    tabs: {
      get: async (owner, id) => {
        const row = await new TabStore(store.database).get(owner, id);
        if (!row) throw new OpensteerError({ code: "not_found", message: "Tab not found" });
        return {} as import("@opensteer/core").Tab;
      },
    },
    isEnvironmentConnected: () => true,
    takesWork: () => true,
    canRunHarness: () => true,
    assertAccessMode: () => {},
    browserSources: {} as never,
    savedLogins: {} as never,
    needAsk: {} as never,
    execution: personalTestExecution(store, f),
  });
  const caller: RunCaller = {
    kind: "run",
    key: `run:${f.run.id}`,
    userId: f.userId,
    accessMode: f.thread.accessMode,
    thread: f.thread,
    claims: {
      aud: "opensteer-run-tools",
      exp: Math.floor(Date.now() / 1000) + 3600,
      iat: Math.floor(Date.now() / 1000),
      iss: "opensteer-host",
      jti: randomUUID(),
      runId: f.run.id,
      threadId: f.thread.id,
      environmentId: f.environmentId,
      requestedBy: f.userId,
      bindingGeneration: f.bindingGeneration,
      runnerBootId: f.runnerBootId,
      runnerId: f.runnerId,
    },
  };
  return { product, caller };
}

describeStore("subagent reply truncation", (it) => {
  it("marks a long subagent reply as cut until resumed by itemId", async ({ storeFixture }) => {
    const f = await storeFixture.startRunFixture("subagent-long-reply");
    const { caller, product } = setup(storeFixture, f);
    const nodeId = createId("executionNode");
    let ordinal = 1;
    const emit = (event: Pick<PendingAgentEvent, "type" | "data">) =>
      storeFixture.store.commitRunnerEvent({
        environmentId: f.environmentId,
        runnerId: f.runnerId,
        runnerBootId: f.runnerBootId,
        event: pendingEvent({
          ...event,
          bindingGeneration: f.bindingGeneration,
          environmentId: f.environmentId,
          runId: f.run.id,
          threadId: f.thread.id,
          ordinal: ordinal++,
        }),
      });
    await emit({
      type: "node.started",
      data: {
        nodeId,
        kind: "subagent",
        stopSupported: true,
        model: "child-model",
        nativeRef: "child-task",
        sessionRef: null,
        originCallId: null,
        parentNodeId: null,
        title: "Write report",
        prompt: "Summarize findings",
      },
    });
    const reply = Array.from(
      { length: 200 },
      (_, index) => `Line ${String(index + 1).padStart(3, "0")}: finding detail for report.`,
    ).join("\n");
    expect(reply.length).toBeGreaterThan(2_048);
    expect(reply.length).toBeLessThan(9_000);
    await emit({ type: "node.message", data: { nodeId, text: reply } });

    const read = (extra: Record<string, unknown> = {}) =>
      product.opensteer_task_read({
        caller,
        input: opensteer_subagent_read.input.parse({ subagentId: nodeId, ...extra }),
        operationKey: randomUUID(),
      });

    const first = ThreadReadOutputSchema.parse(productToolOutput(await read()));
    expect(first.items).toHaveLength(1);
    const preview = first.items[0]!;
    expect(preview.type).toBe("node.message");
    expect(preview.text).not.toBe(reply);
    expect(preview.textTruncated).toBe(true);
    expect(preview.textState).toBe("cut");
    expect(preview.nextTextOffset).toBe(2_048);

    const rest = ThreadReadOutputSchema.parse(
      productToolOutput(await read({ itemId: preview.itemId, textOffset: preview.nextTextOffset })),
    );
    expect(rest.items).toHaveLength(1);
    expect(rest.items[0]).toMatchObject({
      itemId: preview.itemId,
      textTruncated: false,
      textState: "complete",
      nextTextOffset: null,
    });
    expect(`${preview.text}${rest.items[0]!.text}`).toBe(reply);

    const whole = ThreadReadOutputSchema.parse(
      productToolOutput(await read({ itemId: preview.itemId })),
    );
    expect(whole.items).toHaveLength(1);
    expect(whole.items[0]).toMatchObject({
      itemId: preview.itemId,
      text: reply,
      textTruncated: false,
      textState: "complete",
      nextTextOffset: null,
    });
  });

  it("marks a reply right at the preview limit as complete", async ({ storeFixture }) => {
    const f = await storeFixture.startRunFixture("subagent-exact-reply");
    const { caller, product } = setup(storeFixture, f);
    const nodeId = createId("executionNode");
    let ordinal = 1;
    const emit = (event: Pick<PendingAgentEvent, "type" | "data">) =>
      storeFixture.store.commitRunnerEvent({
        environmentId: f.environmentId,
        runnerId: f.runnerId,
        runnerBootId: f.runnerBootId,
        event: pendingEvent({
          ...event,
          bindingGeneration: f.bindingGeneration,
          environmentId: f.environmentId,
          runId: f.run.id,
          threadId: f.thread.id,
          ordinal: ordinal++,
        }),
      });
    await emit({
      type: "node.started",
      data: {
        nodeId,
        kind: "subagent",
        stopSupported: true,
        model: "child-model",
        nativeRef: "child-task",
        sessionRef: null,
        originCallId: null,
        parentNodeId: null,
        title: "Write exact note",
        prompt: "Summarize briefly",
      },
    });
    const exact = "a".repeat(2_048);
    await emit({ type: "node.message", data: { nodeId, text: exact } });

    const raw = await product.opensteer_task_read({
      caller,
      input: opensteer_subagent_read.input.parse({ subagentId: nodeId }),
      operationKey: randomUUID(),
    });
    const page = ThreadReadOutputSchema.parse(productToolOutput(raw));
    expect(page.items).toHaveLength(1);
    expect(page.items[0]).toMatchObject({
      type: "node.message",
      text: exact,
      textTruncated: false,
      textState: "complete",
      nextTextOffset: null,
    });
  });
});
