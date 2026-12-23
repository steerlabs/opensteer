import { requestDecision } from "../host/client.js";
import { DeviceIdSchema } from "@opensteer/core";
import { appFrameReadinessScript } from "@opensteer/shared/appFrame";
import { phoneUseView } from "../integrations/computer-use.js";
import { mockConnectedAgents } from "./mock-connected-agents.js";
import { mockIphoneScreenStates } from "./mock-screen-devices.js";
import { DeviceMachineSummarySchema } from "@opensteer/protocol";
import { computerTargetId } from "../host/device-projection.js";
import { describe, expect, it, vi } from "vitest";
import {
  IntegrationDashboardSchema,
  DeviceIntegrationConnectionSummarySchema,
  IntegrationPlatformDashboardSchema,
} from "@opensteer/integration-core";

import {
  AgentEventSchema,
  BrowserSessionIdSchema,
  createId,
  DEFAULT_THREAD_ACCESS_MODE,
  EnvironmentIdSchema,
  HarnessInstanceIdSchema,
  ModelSelectionSchema,
  ThreadIdSchema,
  ThreadSchema,
  type ThreadAccessMode,
  type PlaceContentPart,
} from "@opensteer/core";
import { hostApi, type HostApiCommandInput } from "@opensteer/protocol";
import type { ThreadSummary } from "../host/client.js";
import { threadStopTarget } from "../host/thread-activity.js";
import { isThreadUnread } from "../host/thread-unread.js";
import { defaultThreadPlacement, threadPlacementOptions } from "../host/thread-placement.js";
import { mockAgentOperationRequestId, mockAgentWorkAgents } from "./mock-agent-work.js";
import { mockScopedShell } from "./mock-scoped-personal.js";
import { placeList } from "../host/places.js";
import { MockHostClient, mockPasswordSignInRequest } from "./mock-host-client.js";

it("carries pending profile erasure through the mock catalog and clears completed jobs", async () => {
  const client = new MockHostClient({ latencyMs: 0 });
  try {
    const deletion = {
      profileId: createId("browserProfile"),
      computerId: createId("runner"),
      state: "pending-restart" as const,
    };
    client.setBrowserProfileDeletions([deletion]);
    expect(client.getSnapshot().browserProfileDeletions).toEqual([deletion]);
    const readDeletions = async () => {
      const kind = "browser-profile";
      const { data } = unwrap(await client.rpc["resources.detail.get"]({ kind }));
      if (data.kind !== kind) throw new Error("Expected browser profiles");
      return data.deletions;
    };
    expect(await readDeletions()).toEqual([deletion]);
    client.setBrowserProfileDeletions([]);
    expect(await readDeletions()).toEqual([]);
  } finally {
    client.dispose();
  }
});

const fixedNow = new Date("2026-08-09T21:15:00.000Z");

function createClient(): MockHostClient {
  return new MockHostClient({ latencyMs: 0, now: () => fixedNow });
}

it("stops an agent's work at once and lets it work again on Resume, as the Home does", async () => {
  const client = new MockHostClient({ latencyMs: 0, ...mockConnectedAgents("seeded") });
  try {
    client.mockAgentWork();
    const id = mockAgentWorkAgents.waiting;
    const asks = () =>
      client
        .getSnapshot()
        .waitingRequests.filter(({ request }) => request.originatingConnectionId === id);
    const holders = () =>
      placeList(client.getSnapshot()).flatMap(({ occupants }) =>
        occupants.filter(({ owner }) => owner.kind === "agent" && owner.connectionId === id),
      );
    const stoppedAt = async () =>
      unwrap(await client.rpc["connections.list"]({})).connections.find((row) => row.id === id)
        ?.stoppedAt;
    const pending = () =>
      client
        .agentActivity({ connectionId: id })
        .operations.find(({ requestId }) => requestId === mockAgentOperationRequestId);
    expect(asks()).toHaveLength(1);
    expect(holders()).not.toEqual([]);
    expect(pending()?.state).toBe("pending");
    const before = client.getSnapshot().agentLive?.[id];
    expect(before?.place).not.toBeNull();

    await expect(client.agentStop(id)).resolves.toBe(true);
    expect(asks()).toEqual([]);
    expect(holders()).toEqual([]);
    // What waited on the person was never sent.
    expect(pending()).toMatchObject({
      state: "refused",
      decision: { by: "refused", reason: "stopped" },
      ending: "stopped",
    });
    const after = client.getSnapshot().agentLive?.[id];
    expect(after).toMatchObject({ acting: false, operations: [], place: null });
    expect(after?.activity).toBeGreaterThan(before!.activity);
    expect(await stoppedAt()).toBeTruthy();
    // A second Stop changes nothing.
    await expect(client.agentStop(id)).resolves.toBe(false);

    await expect(client.agentResume(id)).resolves.toBe(true);
    expect(await stoppedAt()).toBeNull();
    await expect(client.agentResume(id)).resolves.toBe(false);
  } finally {
    client.dispose();
  }
});

it("reports the mock plugin page ready to the native WebView bridge", async () => {
  const client = createClient();
  try {
    const { url } = await client.viewPluginPage("plg_linear", "dark");
    const html = decodeURIComponent(new URL(url).pathname.slice("text/html,".length));
    const script = /<script>([\s\S]*?)<\/script>/u.exec(html)?.[1];
    expect(script).toBeDefined();

    const postMessage = vi.fn();
    const window = { ReactNativeWebView: { postMessage }, dispatchEvent: vi.fn() };
    const document = { documentElement: { dataset: {}, style: {} } };
    new Function("window", "parent", "document", "addEventListener", script!)(
      window,
      window,
      document,
      vi.fn(),
    );

    expect(postMessage).toHaveBeenCalledWith(JSON.stringify({ type: "opensteer-app:ready" }));
    postMessage.mockClear();
    new Function("window", appFrameReadinessScript)(window);
    expect(postMessage).toHaveBeenCalledExactlyOnceWith(
      JSON.stringify({ type: "opensteer-app:ready" }),
    );
  } finally {
    client.dispose();
  }
});

it("implements installed-engine update commands in the mock", async () => {
  const client = createClient();
  try {
    const environment = client.getSnapshot().environments[0];
    if (!environment) throw new Error("Mock environment missing");
    const available = environment.harnessDrivers.find((driver) => driver.driverKind === "codex")
      ?.installation?.latestVersion;
    expect(available).toBeTruthy();
    const result = await client.dispatch({
      driverKind: "codex",
      environmentId: environment.id,
      idempotencyKey: "update-codex",
      type: "harness.update",
    });
    expect(result).toMatchObject({
      installation: { update: "succeeded", version: available },
      type: "harness.update",
    });
    expect(
      client
        .getSnapshot()
        .environments[0]?.harnessDrivers.find((driver) => driver.driverKind === "codex")
        ?.installation?.update,
    ).toBe("succeeded");
  } finally {
    client.dispose();
  }
});

function threadInput(
  client: MockHostClient,
  options: {
    readonly accessMode?: ThreadAccessMode;
    readonly environmentId?: string;
    readonly harnessInstanceId?: string;
  } = {},
): Parameters<MockHostClient["seedTask"]>[0] {
  const { environments, harnesses } = client.getSnapshot();
  const placement =
    options.environmentId && options.harnessInstanceId
      ? threadPlacementOptions(environments, harnesses).find(
          (option) =>
            option.environmentId === options.environmentId &&
            option.harnessInstanceId === options.harnessInstanceId,
        )
      : defaultThreadPlacement(environments, harnesses);
  if (!placement) throw new Error("The mock offers no such placement.");
  return {
    accessMode: options.accessMode ?? DEFAULT_THREAD_ACCESS_MODE,
    environmentId: placement.environmentId,
    harnessInstanceId: placement.harnessInstanceId,
    modelSelection: placement.modelSelection,
  };
}

async function sendMessage(client: MockHostClient, threadId: string, body: string) {
  if (!body.trim()) return;
  return client.dispatch({
    content: [{ text: body, type: "text" }],
    delivery: "queue",
    idempotencyKey: `mock-message:${crypto.randomUUID()}`,
    threadId,
    type: "thread.sendMessage",
  });
}

function unwrap<Success>(
  result:
    | { readonly data: Success; readonly ok: true }
    | { readonly error: { readonly message: string }; readonly ok: false },
): Success {
  if (!result.ok) throw new Error(result.error.message);
  return result.data;
}

/** Narrows a send's dispatch result to the message, input and (possibly absent) Run it created. */
function unwrapSend(result: Awaited<ReturnType<typeof sendMessage>>) {
  if (!result || result.type !== "thread.sendMessage") throw new Error("Command mismatch.");
  return result;
}

async function integrations(client: MockHostClient) {
  const result = await client.rpc["integrations.get"]({});
  if (!result.ok) throw new Error(result.error.message);
  return result.data;
}

async function integrationPlatform(client: MockHostClient) {
  const result = await client.rpc["integration.platform.get"]({});
  if (!result.ok) throw new Error(result.error.message);
  return result.data;
}

describe("MockHostClient", () => {
  // Failure mode: a mock helper stands in the sidebar while nested, so a surface built on the mock
  // shows what the Host never would.
  it("lists exactly the parentless tasks, as the Host does", async () => {
    const client = createClient();
    try {
      const parent = client.getSnapshot().threads.find(({ listed }) => listed)!;
      await client.seedTask({ ...threadInput(client), parentThreadId: parent.id });
      const snapshot = client.getSnapshot();
      const threads = [
        ...snapshot.threads,
        ...snapshot.activeTasks.map(({ thread }) => thread),
        ...(snapshot.tasks?.entries ?? []).map(({ thread }) => thread),
      ];
      expect(threads.some(({ parentThreadId }) => parentThreadId !== null)).toBe(true);
      for (const thread of threads)
        expect(thread.listed, thread.title).toBe(
          thread.purpose === "task" && thread.parentThreadId === null,
        );
    } finally {
      client.dispose();
    }
  });

  it.each(["rename", "icon", "default", "chosen title"] as const)(
    "settles title and icon independently after %s",
    async (choice) => {
      const client = createClient();
      try {
        const thread = await client.seedTask({
          ...threadInput(client),
          title: "Chosen task title",
          ...(choice !== "chosen title" ? { generateTitle: true } : {}),
        });
        expect(thread.icon).toBeNull();
        await sendMessage(client, thread.id, "Book a hotel in Seoul for May");
        if (choice === "rename") await client.renameThread(thread.id, "My hotel booking");
        if (choice === "icon" || choice === "default")
          await client.dispatch({
            type: "thread.icon.set",
            threadId: thread.id,
            icon: choice === "default" ? null : "gift",
            idempotencyKey: `choice-${choice}`,
          });
        await vi.waitFor(() => {
          const current = client.getSnapshot().threads.find(({ id }) => id === thread.id)!;
          expect(current.icon).not.toBeNull();
          expect(current.title).toBe(
            choice === "rename"
              ? "My hotel booking"
              : choice === "chosen title"
                ? "Chosen task title"
                : "Book a hotel in Seoul",
          );
        });
        const current = client.getSnapshot().threads.find(({ id }) => id === thread.id)!;
        expect(current.icon).toBe(
          choice === "default" ? "document" : choice === "icon" ? "gift" : "hotel",
        );
        expect(current.title).toBe(
          choice === "rename"
            ? "My hotel booking"
            : choice === "chosen title"
              ? "Chosen task title"
              : "Book a hotel in Seoul",
        );
        expect(current.color).toBe(thread.color);
      } finally {
        client.dispose();
      }
    },
  );

  it("settles an unclassified mock name to document and allocates seven serial colours independently of project colour", async () => {
    const client = createClient();
    try {
      const threads: ThreadSummary[] = [];
      for (let index = 0; index < 7; index += 1)
        threads.push(
          await client.seedTask({
            ...threadInput(client),
            title: `Task ${index}`,
          }),
        );
      expect(new Set(threads.map((thread) => thread.color)).size).toBe(7);
      await sendMessage(client, threads[0]!.id, "Something entirely unclassified");
      await vi.waitFor(() =>
        expect(client.getSnapshot().threads.find(({ id }) => id === threads[0]!.id)?.icon).toBe(
          "document",
        ),
      );
    } finally {
      client.dispose();
    }
  });

  it.each(["browser-page", "computer-app", "phone"] as const)(
    "keeps the seed after a first message containing only a %s, including later authored messages",
    async (kind) => {
      const client = createClient();
      try {
        const snapshot = client.getSnapshot();
        const session = snapshot.browserSessions[0]!;
        const place: PlaceContentPart =
          kind === "browser-page"
            ? {
                type: kind,
                sessionId: BrowserSessionIdSchema.parse(session.id),
                tabId: [...snapshot.tabs.rows.values()].find((row) => row.kind === "page")!.tabId,
                title: "A page with a different name",
                url: "https://example.com",
              }
            : kind === "computer-app"
              ? {
                  type: kind,
                  machineId: DeviceIdSchema.parse(createId("runner")),
                  name: "Notes",
                  app: { bundleId: "com.apple.Notes", teamId: null, displayName: "Notes" },
                }
              : {
                  type: kind,
                  machineId: DeviceIdSchema.parse(createId("runner")),
                  display: "main",
                  name: "My phone",
                };
        const thread = await client.seedTask({
          ...threadInput(client),
          title: "Keep this seed",
          generateTitle: true,
        });
        await client.dispatch({
          type: "thread.sendMessage",
          threadId: thread.id,
          content: [{ type: "text", text: "  \n " }, place],
          idempotencyKey: `place-only:${kind}`,
        });
        await new Promise((resolve) => setTimeout(resolve, 150));
        expect(client.getSnapshot().threads.find(({ id }) => id === thread.id)?.title).toBe(
          thread.title,
        );
        await sendMessage(client, thread.id, "A later authored message must not name this task");
        await new Promise((resolve) => setTimeout(resolve, 150));
        expect(client.getSnapshot().threads.find(({ id }) => id === thread.id)?.title).toBe(
          thread.title,
        );
      } finally {
        client.dispose();
      }
    },
  );

  it("keeps a queue resume answer when an older paused state event is replayed", async () => {
    const client = createClient();
    const thread = client.getSnapshot().threads[0]!;
    const event = AgentEventSchema.parse({
      createdAt: fixedNow.toISOString(),
      data: { inputQueuePaused: true, pendingRequests: 0, status: "waiting" },
      environmentId: thread.environmentId,
      eventId: createId("event"),
      runId: null,
      sequence: "1",
      threadId: thread.id,
      type: "thread.state-changed",
    });
    if (event.type !== "thread.state-changed") throw new Error("Wrong event type");
    try {
      client.applyThreadStateChanged(event);
      const result = await client.dispatch({
        type: "thread.inputQueue.resume",
        threadId: thread.id,
        idempotencyKey: "resume-state-replay",
      });
      if (result.type !== "thread.inputQueue.resume") throw new Error("Wrong command type");
      expect(BigInt(result.asOfSequence)).toBeGreaterThan(BigInt(event.sequence));
      expect(result.thread.inputQueuePaused).toBe(false);
      client.applyThreadStateChanged(event);
      expect(
        client.getSnapshot().threads.find(({ id }) => id === thread.id)?.inputQueuePaused,
      ).toBe(false);
    } finally {
      client.dispose();
    }
  });

  it("applies the Host's Thread status without deriving it from the mock Run queue", () => {
    const client = createClient();
    const thread = client.getSnapshot().threads[0]!;
    const event = AgentEventSchema.parse({
      createdAt: fixedNow.toISOString(),
      data: { inputQueuePaused: false, pendingRequests: 0, status: "failed" },
      environmentId: thread.environmentId,
      eventId: createId("event"),
      runId: null,
      sequence: "1",
      threadId: thread.id,
      type: "thread.state-changed",
    });
    if (event.type !== "thread.state-changed") throw new Error("Wrong event type");
    client.applyThreadStateChanged(event);
    expect(client.getSnapshot().threads.find(({ id }) => id === thread.id)?.status).toBe("failed");
    client.dispose();
  });

  it("rebinds a withdrawn queued attachment to a resend in the same Thread", async () => {
    const client = createClient();

    const thread = await client.seedTask(threadInput(client));
    const first = sendMessage(client, thread.id, "Keep the Run busy");
    const source = new Blob(["photo bytes"], { type: "image/jpeg" });
    const attachment = await client.createAttachment({
      idempotencyKey: `mock-attachment:${crypto.randomUUID()}`,
      mediaType: source.type,
      name: "photo.jpg",
      sizeBytes: source.size,
    });
    await client.uploadAttachment({ attachmentId: attachment.id, source });
    const content = [
      {
        artifactId: attachment.id,
        mediaType: source.type,
        name: "photo.jpg",
        sizeBytes: source.size,
        type: "artifact" as const,
      },
    ];
    const queued = await client.dispatch({
      content,
      delivery: "queue",
      idempotencyKey: `mock-message:${crypto.randomUUID()}`,
      threadId: thread.id,
      type: "thread.sendMessage",
    });
    if (queued.type !== "thread.sendMessage") throw new Error("Expected a queued send");
    expect(queued.input.state).toBe("pending");
    await client.cancelThreadInput(thread.id, queued.message.id);

    const resent = await client.dispatch({
      content,
      delivery: "queue",
      idempotencyKey: `mock-message:${crypto.randomUUID()}`,
      threadId: thread.id,
      type: "thread.sendMessage",
    });
    if (resent.type !== "thread.sendMessage") throw new Error("Expected a resend");
    expect(resent.input.state).toBe("pending");
    expect((await client.getAttachment(attachment.id)).messageId).toBe(resent.message.id);

    const otherThread = await client.seedTask(threadInput(client));
    await expect(
      client.dispatch({
        content,
        delivery: "queue",
        idempotencyKey: `mock-message:${crypto.randomUUID()}`,
        threadId: otherThread.id,
        type: "thread.sendMessage",
      }),
    ).rejects.toThrow("Attachment is unavailable for this thread.");
    await first;
  });

  it("edits a person's queued message in place under its lease, keeping every version", async () => {
    const client = createClient();
    const thread = await client.seedTask(threadInput(client));
    const first = sendMessage(client, thread.id, "First turn");
    const queued = unwrapSend(await sendMessage(client, thread.id, "Draft the reply"));
    const editor = await client.editWaitingMessage(thread.id, queued.message.id);
    expect(client.getSnapshot().inputQueues[thread.id]?.items[0]).toMatchObject({
      canEdit: true,
      lease: { leaseId: editor.leaseId },
    });
    const content = [{ text: "Draft a shorter reply", type: "text" as const }];
    await expect(editor.save(content, 0)).resolves.toEqual({
      editedAt: fixedNow.toISOString(),
      revision: 1,
    });
    expect(client.getSnapshot().inputQueues[thread.id]?.items[0]).toMatchObject({
      lease: null,
      message: { content, edit: { revision: 1 } },
    });
    expect(
      client.getSnapshot().transcripts[thread.id]?.find(({ id }) => id === queued.message.id),
    ).toMatchObject({ body: "Draft a shorter reply", edit: { revision: 1 } });
    const { revisions } = await client.listMessageRevisions(thread.id, queued.message.id);
    expect(revisions.map(({ deviceLabel, revision }) => [revision, deviceLabel])).toEqual([
      [1, "Chrome on Mac"],
      [0, null],
    ]);
    await first;
    client.dispose();
  });

  it("holds the queue at a message another device is editing until its lease ends", async () => {
    const client = createClient();
    try {
      const thread = await client.seedTask(threadInput(client));
      vi.useFakeTimers();
      const first = sendMessage(client, thread.id, "First turn");
      const queued = unwrapSend(await sendMessage(client, thread.id, "Then this"));
      client.mockOtherDeviceEdit(thread.id, queued.message.id, "iPhone");
      // The first turn's scripted reply plays out well inside the lease's two minutes.
      await vi.advanceTimersByTimeAsync(60_000);
      await first;
      expect(client.getSnapshot().inputQueues[thread.id]?.items).toHaveLength(1);
      await client.releaseWaitingMessage(thread.id, queued.message.id);
      expect(client.getSnapshot().inputQueues[thread.id]?.items ?? []).toHaveLength(0);
    } finally {
      client.dispose();
      vi.useRealTimers();
    }
  });

  it("dispatches thread.input.steer and thread.input.cancel with typed results and refusals", async () => {
    const client = createClient();
    const thread = await client.seedTask(threadInput(client));
    const first = sendMessage(client, thread.id, "First turn");
    const steered = unwrapSend(await sendMessage(client, thread.id, "Steer this"));
    const withdrawn = unwrapSend(await sendMessage(client, thread.id, "Withdraw this"));
    const steerRunId = (await client.loadThreadInputQueue(thread.id)).steerRunId;
    if (!steerRunId) throw new Error("The running Run should accept steering.");

    const stale = await client.rpc["commands.dispatch"]({
      expectedRunId: "run_00000000-0000-4000-8000-000000000099",
      idempotencyKey: `mock-steer:${crypto.randomUUID()}`,
      messageId: steered.message.id,
      threadId: thread.id,
      type: "thread.input.steer",
    });
    expect(stale).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(client.getSnapshot().inputQueues[thread.id]?.items).toHaveLength(2);

    const promoted = hostApi["commands.dispatch"].success.parse(
      unwrap(
        await client.rpc["commands.dispatch"]({
          expectedRunId: steerRunId,
          idempotencyKey: `mock-steer:${crypto.randomUUID()}`,
          messageId: steered.message.id,
          threadId: thread.id,
          type: "thread.input.steer",
        }),
      ),
    );
    expect(promoted).toMatchObject({
      input: { messageId: steered.message.id, runId: steerRunId, state: "claimed" },
      type: "thread.input.steer",
    });

    const cancelled = hostApi["commands.dispatch"].success.parse(
      unwrap(
        await client.rpc["commands.dispatch"]({
          idempotencyKey: `mock-cancel:${crypto.randomUUID()}`,
          messageId: withdrawn.message.id,
          threadId: thread.id,
          type: "thread.input.cancel",
        }),
      ),
    );
    expect(cancelled).toMatchObject({
      input: {
        cancelReason: "withdrawn",
        messageId: withdrawn.message.id,
        runId: null,
        state: "cancelled",
      },
      type: "thread.input.cancel",
    });
    expect(client.getSnapshot().inputQueues[thread.id]).toMatchObject({ items: [] });

    const again = await client.rpc["commands.dispatch"]({
      idempotencyKey: `mock-cancel:${crypto.randomUUID()}`,
      messageId: withdrawn.message.id,
      threadId: thread.id,
      type: "thread.input.cancel",
    });
    expect(again).toMatchObject({ ok: false, error: { code: "conflict" } });
    await first;
  });

  it("seeds integrations that satisfy the Host dashboard contracts", async () => {
    const client = createClient();

    const dashboard = IntegrationDashboardSchema.extend({
      connections: IntegrationDashboardSchema.shape.connections.element
        .or(DeviceIntegrationConnectionSummarySchema)
        .array(),
    }).parse(await integrations(client));
    const platform = IntegrationPlatformDashboardSchema.parse(await integrationPlatform(client));

    expect(platform.catalog.map(({ definition }) => definition.id)).toEqual([
      "apple-contacts",
      "apple-calendar",
      "apple-reminders",
      "iphone-location",
      "iphone-photos",
      "apple-messages",
      "macos-app",
      "android-phone",
      "iphone-screen",
    ]);
    // Only device data apps, computer use, the phone and local servers remain.
    expect(
      platform.installations.map(({ installation }) => installation.sourceKind).sort(),
    ).not.toContain("remote-mcp");
    expect(dashboard.connections.map(({ definitionId, status }) => [definitionId, status])).toEqual(
      [
        // Two Macs with Messages are two connections, never one that moves.
        ["apple-messages", "connected"],
        ["apple-messages", "connected"],
        // Computer use is one connection per app, and a blocked app is paused.
        ["macos-app", "connected"],
        ["macos-app", "connected"],
        ["macos-app", "paused"],
        // A phone is one connection for its whole screen.
        ["android-phone", "connected"],
        ["macos-app", "connected"],
        ["iphone-screen", "connected"],
      ],
    );
  });
  it("keeps every seeded Thread at work holding the Run the Host would, and stops it", async () => {
    const client = createClient();
    try {
      const { runQueue, threads } = client.getSnapshot();
      const atWork = threads.filter(({ status }) => status === "running" || status === "waiting");
      expect(atWork.length).toBeGreaterThan(0);
      for (const thread of atWork) {
        expect(threadStopTarget({ runQueue, thread }), thread.title).not.toBeNull();
      }
      const waiting = atWork.find(({ id }) => id === "thr_00000000-0000-4000-8000-000000000002");
      if (!waiting) throw new Error("The seeded waiting Thread is missing.");
      await client.stopRun(waiting.id);
      const after = client.getSnapshot();
      expect(after.runQueue.some(({ threadId }) => threadId === waiting.id)).toBe(false);
      expect(after.threads.find(({ id }) => id === waiting.id)?.inputQueuePaused).toBe(true);
    } finally {
      client.dispose();
    }
  });
  it("leaves a task the person stopped, or stopped by marking it Done, read, as the Host does", async () => {
    const client = createClient();
    try {
      const atWork = client
        .getSnapshot()
        .threads.filter(
          ({ listed, purpose, status }) =>
            listed && purpose === "task" && (status === "running" || status === "waiting"),
        );
      const [stopped, done] = atWork;
      if (!stopped || !done) throw new Error("The mock has too few tasks at work.");
      // The Host's runNewsAt: the end of a Run the person stopped themselves is not news.
      await client.stopRun(stopped.id);
      await client.setTaskDone(done.id, true);
      for (const id of [stopped.id, done.id]) {
        const thread = client.getSnapshot().threads.find((thread) => thread.id === id)!;
        expect(thread.status, thread.title).toBe("idle");
        expect(isThreadUnread(thread), thread.title).toBe(false);
        expect(thread.latestRunCompletedAt, thread.title).toBeNull();
      }
    } finally {
      client.dispose();
    }
  });

  it("records a model switch as the marker the Host's event folds into", async () => {
    const client = createClient();
    try {
      const snapshot = client.getSnapshot();
      const thread = snapshot.threads.find(({ status }) => status === "idle")!;
      const placement = threadPlacementOptions(snapshot.environments, snapshot.harnesses).find(
        (option) => option.harnessInstanceId === thread.harnessInstanceId,
      );
      const model = placement?.models.find(
        (candidate) => candidate.modelId !== thread.modelSelection.modelId,
      );
      if (!model) throw new Error("The mock offers no other model on this account.");
      const updated = await client.updateThreadExecution(thread.id, {
        harnessInstanceId: thread.harnessInstanceId,
        modelSelection: ModelSelectionSchema.parse({
          modelId: model.modelId,
          options: {},
          providerId: model.providerId,
        }),
      });
      const markers = (client.getSnapshot().transcripts[thread.id] ?? []).filter(
        (entry) => entry.kind === "selection",
      );
      expect(markers).toEqual([
        expect.objectContaining({
          harnessInstanceId: updated.harnessInstanceId,
          modelSelection: updated.modelSelection,
          providerSessionId: updated.providerSessionId,
          runId: null,
        }),
      ]);
    } finally {
      client.dispose();
    }
  });

  describe("a message's own AI", () => {
    /** An idle task, and a runnable choice on another engine of its computer. */
    async function taskAndOther(client: MockHostClient) {
      const thread = await client.seedTask(threadInput(client));
      const { environments, harnesses } = client.getSnapshot();
      const placements = threadPlacementOptions(environments, harnesses).filter(
        (option) => option.available && option.environmentId === thread.environmentId,
      );
      const own = placements.find(
        (option) => option.harnessInstanceId === thread.harnessInstanceId,
      )!;
      const other = placements.find((option) => option.driverKind !== own.driverKind)!;
      const now = () => client.getSnapshot().threads.find(({ id }) => id === thread.id)!;
      const send = (key: string, more: object = {}) =>
        client.dispatch({
          content: [{ type: "text", text: key }],
          delivery: "queue",
          idempotencyKey: key,
          threadId: thread.id,
          type: "thread.sendMessage",
          ...more,
        });
      return {
        now,
        own,
        pick: {
          harnessInstanceId: other.harnessInstanceId,
          modelSelection: ModelSelectionSchema.parse(other.modelSelection),
        },
        send,
        thread,
      };
    }

    it("becomes the task's choice when its Run starts, with the engines named", async () => {
      const client = createClient();
      try {
        const { now, own, pick, send, thread } = await taskAndOther(client);
        await send("first");
        const before = now();
        await send("second", { execution: pick });
        expect(now().harnessInstanceId).toBe(pick.harnessInstanceId);
        expect(now().providerSessionId).not.toBe(before.providerSessionId);
        const run = client
          .getSnapshot()
          .transcripts[thread.id]!.findLast((entry) => entry.kind === "run");
        expect(run).toMatchObject({ executionChange: { kind: "handoff", from: own.driverKind } });
        expect(client.getSnapshot().executionPreferences.history[0]).toMatchObject(pick);
      } finally {
        client.dispose();
      }
    });

    it("reaches a reply on the same AI, takes over from another, and waits only when asked", async () => {
      const client = createClient();
      vi.useFakeTimers();
      try {
        const { now, pick, send, thread } = await taskAndOther(client);
        const waiting = () =>
          (client.getSnapshot().inputQueues[thread.id]?.items ?? []).map(
            ({ message }) => message.clientSendKey ?? message.id,
          );
        const first = send("first");
        await vi.advanceTimersByTimeAsync(0);
        const joined = await send("joins", { delivery: "auto" });
        expect(joined).toMatchObject({ input: { state: "claimed" }, run: { status: "running" } });
        await send("waits");
        expect(waiting()).toHaveLength(1);
        await send("takes over", { delivery: "auto", execution: pick });
        expect(now().harnessInstanceId).toBe(pick.harnessInstanceId);
        // What waited still waits, now for the reply that took over.
        expect(waiting()).toHaveLength(1);
        await vi.runAllTimersAsync();
        await first;
      } finally {
        client.dispose();
        vi.useRealTimers();
      }
    });

    it("carries to the messages behind it until the next pick: A, B, none, C runs A, B, B, C", async () => {
      const client = createClient();
      vi.useFakeTimers();
      try {
        const { now, own, pick, send, thread } = await taskAndOther(client);
        const back = {
          harnessInstanceId: own.harnessInstanceId,
          modelSelection: thread.modelSelection,
        };
        const all = [send("A"), send("B", { execution: pick }), send("none")];
        await vi.advanceTimersByTimeAsync(0);
        expect(now().harnessInstanceId).toBe(own.harnessInstanceId);
        expect(now().nextExecution).toMatchObject({ harnessInstanceId: pick.harnessInstanceId });
        all.push(send("C", { execution: back }));
        await vi.advanceTimersByTimeAsync(0);
        expect(now().nextExecution).toBeNull();
        expect(
          client
            .getSnapshot()
            .inputQueues[thread.id]!.items.map(
              ({ execution }) => execution?.harnessInstanceId ?? null,
            ),
        ).toEqual([pick.harnessInstanceId, null, own.harnessInstanceId]);
        await vi.runAllTimersAsync();
        await Promise.all(all);
        const changes = client
          .getSnapshot()
          .transcripts[thread.id]!.flatMap((entry) =>
            entry.kind === "run" ? [entry.executionChange?.kind ?? null] : [],
          );
        expect(changes).toEqual([null, "handoff", null, "handoff"]);
      } finally {
        client.dispose();
        vi.useRealTimers();
      }
    });

    it("is refused before anything is stored when the engine cannot keep the mode", async () => {
      const client = createClient();
      try {
        const { now, pick, send, thread } = await taskAndOther(client);
        const limited = threadPlacementOptions(
          client.getSnapshot().environments,
          client.getSnapshot().harnesses,
        ).find((option) => option.available && option.accessModes?.length === 1);
        if (!limited) return;
        await expect(
          send("refused", {
            execution: {
              ...pick,
              harnessInstanceId: limited.harnessInstanceId,
              modelSelection: limited.modelSelection,
              accessMode: (["full-access", "auto"] as const).find(
                (mode) => !limited.accessModes?.includes(mode),
              ),
            },
          }),
        ).rejects.toThrow();
        expect(now().harnessInstanceId).toBe(thread.harnessInstanceId);
        expect(client.getSnapshot().transcripts[thread.id]).toEqual([]);
      } finally {
        client.dispose();
      }
    });

    it("starts one task for one key, with its first message", async () => {
      const client = createClient();
      try {
        const { pick } = await taskAndOther(client);
        const start = () =>
          client.dispatch({
            content: [{ type: "text", text: "Fix the login bug" }],
            execution: pick,
            idempotencyKey: "one-start",
            type: "thread.start",
          });
        const made = await start();
        const again = await start();
        if (made.type !== "thread.start" || again.type !== "thread.start") throw new Error();
        expect(again).toMatchObject({ thread: { id: made.thread.id }, wasDuplicate: true });
        expect(made.thread).toMatchObject({
          harnessInstanceId: pick.harnessInstanceId,
          title: "Fix the login bug",
        });
        const said = client
          .getSnapshot()
          .transcripts[made.thread.id]!.filter(
            (entry) => entry.kind === "message" && entry.messageKind === "input",
          );
        expect(said).toHaveLength(1);
      } finally {
        client.dispose();
      }
    });
  });

  it("goes on with a stopped reply, and not with one already passed", async () => {
    const client = createClient();
    try {
      const working = client.getSnapshot().runQueue.find((run) => run.status === "running")!;
      await client.stopRun(working.threadId);
      const ended = client
        .getSnapshot()
        .transcripts[working.threadId]!.findLast((entry) => entry.kind === "run")!;
      await client.resumeThreadInputQueue(working.threadId, ended.runId!);
      const next = () =>
        client
          .getSnapshot()
          .transcripts[working.threadId]!.findLast((entry) => entry.kind === "run")!;
      await vi.waitFor(() => expect(next().runId).not.toBe(ended.runId));
      await expect(
        client.resumeThreadInputQueue(working.threadId, ended.runId!),
      ).rejects.toMatchObject({ code: "conflict" });
    } finally {
      client.dispose();
    }
  });

  it("records a fresh-context session rotation as the Host's selection marker", async () => {
    const client = createClient();
    try {
      const thread = await client.seedTask(threadInput(client));
      const sent = unwrapSend(
        await client.dispatch({
          content: [{ type: "text", text: "Check again with fresh context" }],
          delivery: "queue",
          freshContext: true,
          idempotencyKey: "fresh-context",
          threadId: thread.id,
          type: "thread.sendMessage",
        }),
      );
      const selected = client.getSnapshot().threads.find(({ id }) => id === thread.id)!;
      expect(selected.providerSessionId).not.toBe(thread.providerSessionId);
      expect(sent.run?.providerSessionId).toBe(selected.providerSessionId);
      expect(
        (client.getSnapshot().transcripts[thread.id] ?? []).filter(
          (entry) => entry.kind === "selection",
        ),
      ).toEqual([
        expect.objectContaining({
          harnessInstanceId: selected.harnessInstanceId,
          modelSelection: selected.modelSelection,
          providerSessionId: selected.providerSessionId,
          runId: null,
        }),
      ]);
    } finally {
      client.dispose();
    }
  });

  it("exposes a writing reply through its scoped item text", async () => {
    vi.useFakeTimers();
    const client = new MockHostClient({ latencyMs: 40, now: () => fixedNow });
    try {
      const thread = client.getSnapshot().threads.find(({ status }) => status === "idle")!;
      const sending = sendMessage(client, thread.id, "Check the expenses");
      const streaming = () =>
        (client.getSnapshot().transcripts[thread.id] ?? []).find(
          (entry) => entry.kind === "reasoning" && entry.state === "streaming",
        );
      // Advance only to the first emission, then hold domain time during the live read.
      await vi.advanceTimersByTimeAsync(20);
      expect(streaming()).toBeDefined();
      const drawn = streaming();
      if (drawn?.kind !== "reasoning") throw new Error("Nothing is streaming.");
      const live = client.getThreadItemText(thread.id);
      expect(live?.get(drawn.id)).toMatchObject({
        text: drawn.text,
        totalLength: drawn.text.length,
        incomplete: false,
      });
      await vi.advanceTimersByTimeAsync(1_000);
      await sending;
      expect(live?.get(drawn.id)).toBeUndefined();
    } finally {
      client.dispose();
      vi.useRealTimers();
    }
  });
});

/*
 * The preview Host's Chat, which every client develops against. What can go
 * wrong: a message sent while Opensteer is replying waits in a queue until the
 * reply ends; a message joins a reply that is waiting on an approval, so the
 * person's words stand in for an answer they never gave; Stop pauses Chat and
 * the next Send waits for a Resume nobody offers; a stopped exchange's unsent
 * message reads as sent; a work Thread loses its queue, Steer or pause.
 */
describe("MockHostClient task input queue", () => {
  const homeId = "thr_00000000-0000-4000-8000-000000000001";
  const transcript = (client: MockHostClient, threadId = homeId) =>
    client.getSnapshot().transcripts[threadId] ?? [];
  const entry = (client: MockHostClient, id: string, threadId = homeId) =>
    transcript(client, threadId).find((candidate) => candidate.id === id);

  it("keeps a work Thread's queue, Steer and the pause a Stop leaves until Resume", async () => {
    const client = createClient();
    try {
      const thread = await client.seedTask(threadInput(client));
      expect(thread.purpose).toBe("task");
      vi.useFakeTimers();
      const first = sendMessage(client, thread.id, "First turn");
      const queued = unwrapSend(await sendMessage(client, thread.id, "Then this"));
      expect(queued.input.state).toBe("pending");
      expect(queued.run).toBeNull();
      const queue = await client.loadThreadInputQueue(thread.id);
      expect(queue.items.map(({ message }) => message.id)).toEqual([queued.message.id]);
      expect(queue.steerRunId).not.toBeNull();
      expect(queue.items[0]?.canSteer).toBe(true);

      await client.stopRun(thread.id);
      expect(
        client.getSnapshot().threads.find(({ id }) => id === thread.id)?.inputQueuePaused,
      ).toBe(true);
      expect(entry(client, queued.message.id, thread.id)).toBeDefined();
      expect(entry(client, queued.message.id, thread.id)).not.toHaveProperty("delivery");
      await vi.advanceTimersByTimeAsync(0);
      await first;
      expect(client.getSnapshot().inputQueues[thread.id]?.items).toHaveLength(1);
      await client.resumeThreadInputQueue(thread.id);
      expect(
        client.getSnapshot().threads.find(({ id }) => id === thread.id)?.inputQueuePaused,
      ).toBe(false);
    } finally {
      client.dispose();
      vi.useRealTimers();
    }
  });

  it("lets the person's next message lift what a Stop held: the held message runs first, then theirs", async () => {
    const client = createClient();
    try {
      const thread = await client.seedTask(threadInput(client));
      vi.useFakeTimers();
      const first = sendMessage(client, thread.id, "First turn");
      const held = unwrapSend(await sendMessage(client, thread.id, "Held by the stop"));
      await client.stopRun(thread.id);
      await vi.advanceTimersByTimeAsync(0);
      await first;
      const paused = () =>
        client.getSnapshot().threads.find(({ id }) => id === thread.id)?.inputQueuePaused;
      expect(paused()).toBe(true);
      expect(client.getSnapshot().runQueue.some((run) => run.threadId === thread.id)).toBe(false);

      const next = unwrapSend(await sendMessage(client, thread.id, "Carry on"));
      expect(paused()).toBe(false);
      // The held message took the next Run; the new one waits behind it, not behind a Resume.
      expect(next.run).toBeNull();
      expect(
        client.getSnapshot().inputQueues[thread.id]?.items.map(({ message }) => message.id),
      ).toEqual([next.message.id]);
      expect(client.getSnapshot().runQueue.some((run) => run.threadId === thread.id)).toBe(true);
      expect(entry(client, held.message.id, thread.id)).toBeDefined();
    } finally {
      client.dispose();
      vi.useRealTimers();
    }
  });

  it("starts the person's next message at once after a Stop that held nothing", async () => {
    const client = createClient();
    try {
      const thread = await client.seedTask(threadInput(client));
      vi.useFakeTimers();
      const first = sendMessage(client, thread.id, "First turn");
      await client.stopRun(thread.id);
      await vi.advanceTimersByTimeAsync(0);
      await first;
      const next = sendMessage(client, thread.id, "Carry on");
      await vi.advanceTimersByTimeAsync(0);
      expect(
        client.getSnapshot().threads.find(({ id }) => id === thread.id)?.inputQueuePaused,
      ).toBe(false);
      expect(client.getSnapshot().runQueue.some((run) => run.threadId === thread.id)).toBe(true);
      expect(client.getSnapshot().inputQueues[thread.id]?.items ?? []).toEqual([]);
      await vi.runAllTimersAsync();
      expect(unwrapSend(await next).run).not.toBeNull();
    } finally {
      client.dispose();
      vi.useRealTimers();
    }
  });
});

it("answers where a phone reaches the preview, the same target a phone enrollment pairs with", async () => {
  const client = createClient();
  const target = unwrap(await client.rpc["agentPhone.target.get"]({}));
  const minted = await client.dispatch({
    idempotencyKey: "mock-phone-target",
    name: "Pixel 7",
    type: "runner.enrollment.createPhone",
  });
  if (minted.type !== "runner.enrollment.createPhone")
    throw new Error("Expected a phone enrollment");
  expect(target).toEqual(minted.pairing);
  expect(new URL(target.hostUrl).protocol).toBe("https:");
  // The phone calls the preview by the name its own Settings show.
  const config = unwrap(await client.rpc["auth.config"]({}));
  expect(target.deploymentName).toBe(config.deployment.name);
});

it("filters the mock task catalog to active listed work before paging", async () => {
  const client = createClient();
  const expected = client
    .getSnapshot()
    .tasks!.entries.filter(
      ({ thread }) => thread.status === "running" || thread.status === "waiting",
    );
  let before: string | undefined;
  const ids: string[] = [];
  do {
    const page = unwrap(
      await client.rpc["tasks.list"]({ active: true, limit: 1, ...(before ? { before } : {}) }),
    );
    // As on the Host, only the first page counts the list.
    expect(page.window.totalItems).toBe(before ? undefined : expected.length);
    ids.push(...page.tasks.map(({ thread }) => thread.id));
    before = page.window.nextBefore ?? undefined;
  } while (before);
  expect(ids).toEqual(expected.map(({ thread }) => thread.id));
});

it("keeps a browser-only Android Opensteer phone distinct from the mock Agent Phone", async () => {
  const client = createClient();
  try {
    const minted = await client.dispatch({
      type: "runner.enrollment.createPhone",
      profile: "iphone",
      idempotencyKey: "mock-android-opensteer",
      name: "Pixel 9",
    });
    if (minted.type !== "runner.enrollment.createPhone") throw new Error("Expected enrollment");
    const runnerId = createId("runner");
    client.mockConnectIphone({
      enrollmentId: minted.enrollmentId,
      runnerId,
      name: "Pixel 9",
      platform: "android",
      modules: ["browser"],
    });
    expect(client.getSnapshot().machines.find(({ id }) => id === runnerId)).toMatchObject({
      device: { app: "opensteer", form: "phone", platform: "android" },
      computerUse: null,
      apps: null,
      modules: { browser: { readiness: "ready" } },
    });
    expect(client.getSnapshot().machines.find(({ name }) => name === "Pixel 7")?.device).toEqual({
      form: "phone",
      platform: "android",
    });
    client.mockPhoneAway(runnerId);
    expect(client.getSnapshot().machines.find(({ id }) => id === runnerId)).toMatchObject({
      device: { app: "opensteer", form: "phone", platform: "android" },
      status: "offline",
    });
  } finally {
    client.dispose();
  }
});

it("models iPhone capability, pairing, pending enrollment, owner-session approvals and removal", async () => {
  const client = createClient();
  try {
    expect(client.getSnapshot().iphoneAppsAvailable).toBe(true);
    const minted = await client.dispatch({
      type: "runner.enrollment.createPhone",
      profile: "iphone",
      idempotencyKey: "mock-iphone",
      name: "Test iPhone",
    });
    if (minted.type !== "runner.enrollment.createPhone") throw new Error("Expected enrollment");
    expect(
      client.getSnapshot().machines.find(({ id }) => id === minted.enrollmentId),
    ).toMatchObject({
      device: { form: "phone", platform: "ios" },
      computerUse: null,
      status: "pending",
    });
    expect(
      await client.dispatch({
        type: "runner.enrollment.createPhone",
        profile: "iphone",
        idempotencyKey: "mock-iphone",
        name: "Test iPhone",
      }),
    ).toEqual(minted);
    await expect(
      client.dispatch({
        type: "runner.enrollment.createPhone",
        idempotencyKey: "mock-iphone",
        name: "Test iPhone",
      }),
    ).rejects.toThrow();
    const runnerId = createId("runner");
    client.mockConnectIphone({ enrollmentId: minted.enrollmentId, runnerId, name: "Test iPhone" });
    const machine = client.getSnapshot().machines.find(({ id }) => id === runnerId)!;
    expect(machine).toMatchObject({
      device: { form: "phone", platform: "ios" },
      computerUse: null,
      status: "online",
    });
    expect(machine.apps?.map(({ definitionId }) => definitionId).sort()).toEqual([
      "apple-calendar",
      "apple-contacts",
      "apple-reminders",
      "iphone-location",
      "iphone-photos",
    ]);
    expect(client.getSnapshot().machines.find(({ id }) => id === runnerId)?.computerUse).toBeNull();
    const request = await client.dispatch({
      type: "integration.computer.setup.request",
      idempotencyKey: "iphone-app",
      input: { kind: "app", app: null, runnerId, definitionId: "apple-calendar", access: "read" },
    });
    if (request.type !== "integration.computer.setup.request") throw new Error("Expected setup");
    await expect(
      client.dispatch({
        type: "integration.computer.setup.set",
        idempotencyKey: "unsigned-iphone",
        input: { kind: "app", app: null, runnerId, definitionId: "apple-calendar", access: "read" },
      }),
    ).rejects.toThrow();
    await client.dispatch({
      type: "integration.computer.setup.respond",
      idempotencyKey: "iphone-allow",
      setupRequestId: request.request.id,
      decision: "allow",
    });
    const connections = unwrap(await client.rpc["integrations.get"]({})).connections;
    expect(connections.some(({ computer }) => computer?.runnerId === runnerId)).toBe(true);
    await client.dispatch({
      type: "machine.revoke",
      idempotencyKey: "remove-iphone",
      machineId: runnerId,
    });
    expect(client.getSnapshot().machines.some(({ id }) => id === runnerId)).toBe(false);
  } finally {
    client.dispose();
  }
});

describe("shared task Done", () => {
  it.each([true, false])(
    "stops work, and a person's message reopens it only where the Host does so: %s",
    async (quietTasksAvailable) => {
      const client = new MockHostClient({ latencyMs: 0, now: () => fixedNow, quietTasksAvailable });
      try {
        const task = await client.seedTask(threadInput(client));
        await client.setTaskDone(task.id, true);
        const done = client.getSnapshot().threads.find(({ id }) => id === task.id)!;
        expect(done.doneAt).toBe(fixedNow.toISOString());
        expect(done.inputQueuePaused).toBe(false);
        const held = () => client.getSnapshot().threads.find(({ id }) => id === task.id)!;
        if (quietTasksAvailable) {
          await expect(sendMessage(client, task.id, "More work")).resolves.toBeDefined();
          expect(held()).toMatchObject({ doneAt: null, doneReason: null });
          return;
        }
        await expect(sendMessage(client, task.id, "More work")).rejects.toThrow(
          "This task is Done. Reopen it first.",
        );
        await client.setTaskDone(task.id, false);
        const reopened = client.getSnapshot().threads.find(({ id }) => id === task.id)!;
        expect(reopened.doneAt).toBeNull();
        expect(reopened.status).toBe("idle");
        await expect(sendMessage(client, task.id, "More work")).resolves.toBeDefined();
      } finally {
        client.dispose();
      }
    },
  );

  it("a second client receives absolute Done state and then Reopen", () => {
    const second = createClient();
    try {
      const task = second.getSnapshot().threads.find((thread) => thread.purpose === "task")!;
      const event = (sequence: string, doneAt: string | null) =>
        AgentEventSchema.parse({
          type: "thread.state-changed",
          eventId: createId("event"),
          threadId: task.id,

          environmentId: task.environmentId,
          runId: null,
          sequence,
          createdAt: fixedNow.toISOString(),
          data: { status: "idle", inputQueuePaused: false, pendingRequests: 0, doneAt },
        });
      const done = event("100000", fixedNow.toISOString());
      if (done.type !== "thread.state-changed") throw new Error("Wrong event");
      second.applyThreadStateChanged(done);
      expect(second.getSnapshot().threads.find((thread) => thread.id === task.id)?.doneAt).toBe(
        fixedNow.toISOString(),
      );
      const reopen = event("100001", null);
      if (reopen.type !== "thread.state-changed") throw new Error("Wrong event");
      second.applyThreadStateChanged(reopen);
      expect(
        second.getSnapshot().threads.find((thread) => thread.id === task.id)?.doneAt,
      ).toBeNull();
    } finally {
      second.dispose();
    }
  });
});

it("returns the mock history window as typed scoped cards", async () => {
  const client = createClient();
  try {
    const threadId = client.getSnapshot().threads[0]!.id;
    const result = unwrap(await client.rpc["thread.items.page"]({ threadId }));
    if (result.kind !== "page") throw new Error("Missing current card window");
    expect(result.threadId).toBe(threadId);
    expect(result.items.map(({ id }) => id)).toEqual(
      client.scopedDetail(threadId)?.items.map(({ id }) => id),
    );
    expect(result.hasMore).toBe(false);
  } finally {
    client.dispose();
  }
});

it("keeps a subagent's settled question with that subagent, as the Host does", async () => {
  const client = createClient();
  try {
    const asked = Object.values(client.getSnapshot().requests)
      .flat()
      .find((request) => request.kind === "harness.input" && request.originatingNodeId);
    if (!asked?.originatingNodeId) throw new Error("No seeded subagent question");
    const threadId = asked.originatingThreadId!;
    const answered = await client.rpc["commands.dispatch"]({
      type: "request.respond",
      idempotencyKey: `mock-answer:${crypto.randomUUID()}`,
      ...requestDecision((await client.readRequest(threadId, asked.id))!),
      response: { kind: "form", answers: {} },
    });
    if (!answered.ok) throw new Error(JSON.stringify(answered.error));
    const receipt = `request:${asked.id}`;
    const ids = (nodeId?: string) =>
      client.scopedDetail(threadId, nodeId)?.items.map(({ id }) => id);
    expect(ids(asked.originatingNodeId)).toContain(receipt);
    expect(ids()).not.toContain(receipt);
  } finally {
    client.dispose();
  }
});

it("offers transient Passwords choices and settles the pinned shared command in mock mode", async () => {
  const request = mockPasswordSignInRequest();
  const client = new MockHostClient({ latencyMs: 0, pendingRequests: [request] });
  try {
    const card = unwrap(
      await client.rpc["browser.password-sign-in.get"]({ requestId: request.id }),
    );
    expect(card.stage).toBe("approval");
    if (card.stage !== "approval") throw new Error("Missing chooser");
    const account = card.accounts[0]!;
    expect(JSON.stringify(client.getSnapshot())).not.toContain(account.username);
    const result = await client.dispatch({
      type: "browser.password-sign-in.respond",
      idempotencyKey: "mock-password-approval",
      ...requestDecision((await client.readRequest(request.originatingThreadId!, request.id))!),
      decision: {
        kind: "approve",
        loginId: account.id,
        revision: account.revision,
        remember: true,
        permissionVersion: 6,
      },
    });
    expect(result).toMatchObject({ type: "browser.password-sign-in.respond", status: "fulfilled" });
    expect(
      unwrap(await client.rpc["browser.password-sign-in.get"]({ requestId: request.id })),
    ).toEqual({ stage: "gone" });
    expect(JSON.stringify(client.getSnapshot())).not.toContain(account.username);
  } finally {
    client.dispose();
  }
});

// The web preview opened its own connection before the Host state loaded, and
// its browser tabs then never showed a picture.
it("opens its own connection only once its Host state has loaded", async () => {
  const client = new MockHostClient({ latencyMs: 50 });
  // Read at every publication, and at once: a later poll sees both done either way.
  const early: string[] = [];
  const check = () => {
    if (client.connection.getSnapshot().phase !== "ready") return;
    const said = client.getSnapshot().connection;
    if (said !== "connected") early.push(said);
  };
  check();
  const stop = client.connection.subscribe(check);
  try {
    await vi.waitFor(
      () => expect(client.connection.getSnapshot().phase, "never connected").toBe("ready"),
      { timeout: 2000 },
    );
    expect(early).toEqual([]);
  } finally {
    stop();
    client.dispose();
  }
});

it("loads managed memory passes through the current strict trigger contract", async () => {
  const client = new MockHostClient({ latencyMs: 0, memoryPasses: "active" });
  try {
    await client.load();
    const snapshot = client.getSnapshot();
    const workers = snapshot.threads.filter(
      (thread) => thread.purpose === "background-job" && thread.title.startsWith("Memory "),
    );
    expect(workers).toHaveLength(2);
    for (const worker of workers) expect(snapshot.threadAutomations[worker.id]).toHaveLength(1);
  } finally {
    client.dispose();
  }
});

it("seeds an actionable delegated task alongside its parent's places and automations", async () => {
  const client = new MockHostClient({ latencyMs: 0 });
  try {
    await client.load();
    const snapshot = client.getSnapshot();
    const parent = snapshot.threads[0]!;
    const assignment = Object.values(snapshot.assignments).find(
      (row) => row.status === "open" && row.parentThreadId === parent.id,
    )!;
    expect(assignment).toBeDefined();
    expect(assignment.workerThread.title).toBe("Book a table for Friday");
    expect(snapshot.requests[assignment.workerThread.id]).toEqual([
      expect.objectContaining({ status: "pending", kind: "harness.approval" }),
    ]);
    expect(snapshot.threadAutomations[parent.id]!.length).toBeGreaterThan(0);
    const catalog = await client.rpc["thread.assignments.list"]({
      threadId: parent.id,
      open: true,
    });
    expect(catalog.ok && catalog.data.assignments.some((row) => row.id === assignment.id)).toBe(
      true,
    );
    expect(snapshot.browserSessions.some((row) => row.page?.title === "Flight award alerts")).toBe(
      true,
    );
    expect((await client.cancelAssignment(assignment.id)).status).toBe("cancelled");
    const stopped = client.getSnapshot();
    expect(stopped.requests[assignment.workerThread.id]).toEqual([]);
    expect(stopped.runQueue.some((row) => row.threadId === assignment.workerThread.id)).toBe(false);
    expect(stopped.transcripts[assignment.workerThread.id]).toContainEqual(
      expect.objectContaining({ kind: "run", status: "interrupted" }),
    );
  } finally {
    client.dispose();
  }
});

it("shares the compaction policy through the personal settings snapshot", async () => {
  const client = new MockHostClient({ latencyMs: 0 });
  try {
    await client.setIdleCompactionPolicy({ mode: "beforeCacheExpires" });
    expect(client.getSnapshot().personalSettings?.idleCompactionPolicy).toEqual({
      mode: "beforeCacheExpires",
    });
    await client.setIdleCompactionPolicy({ mode: "off" });
    expect(client.getSnapshot().personalSettings?.idleCompactionPolicy).toEqual({ mode: "off" });
  } finally {
    client.dispose();
  }
});

it("shows a Host return hint and compacts once before the mock human message", async () => {
  const client = createClient();
  try {
    const thread = await client.seedTask(threadInput(client));
    const hint = {
      eligible: true,
      eligibleAt: 0,
      sourceRunId: createId("run"),
      sessionRevision: "session:1:2",
    };
    const event = AgentEventSchema.parse({
      eventId: createId("event"),
      type: "thread.state-changed",
      threadId: thread.id,
      environmentId: thread.environmentId,
      runId: null,
      sequence: String(client.getSnapshot().revision + 1),
      createdAt: fixedNow.toISOString(),
      data: { status: "idle", pendingRequests: 0, inputQueuePaused: false, returnHint: hint },
    });
    if (event.type !== "thread.state-changed") throw new Error("Wrong event");
    client.applyThreadStateChanged(event);
    expect(client.getSnapshot().threads.find((item) => item.id === thread.id)?.returnHint).toEqual(
      hint,
    );
    await client.dispatch({
      type: "thread.sendMessage",
      threadId: thread.id,
      idempotencyKey: "compact-mock",
      compaction: "compactFirst",
      content: [{ type: "text", text: "Continue" }],
    });
    expect(
      client
        .getSnapshot()
        .transcripts[thread.id]?.filter((entry) => entry.kind === "run" && entry.compaction),
    ).toMatchObject([{ compaction: { status: "created", reason: "before-send" } }]);
    expect(
      client.getSnapshot().threads.find((item) => item.id === thread.id)?.returnHint,
    ).toBeNull();
  } finally {
    client.dispose();
  }
});

it("projects each screen preview as its own Device and preserves both existing phone fixtures", async () => {
  for (const state of mockIphoneScreenStates) {
    const client = new MockHostClient({ latencyMs: 0, iphoneScreen: state });
    try {
      const snapshot = client.getSnapshot();
      const phone = snapshot.machines.find(
        (machine) => machine.phoneDisplay?.definitionId === "iphone-screen",
      )!;
      expect(DeviceMachineSummarySchema.parse(phone)).toMatchObject({
        selfRunnerId: null,
        allowedModules: [],
        modules: {},
      });
      expect(
        snapshot.machines.some((machine) => machine.id === phone.phoneDisplay?.driver?.runnerId),
      ).toBe(true);
      expect(snapshot.machines.some((machine) => machine.device?.platform === "android")).toBe(
        true,
      );
      expect(
        snapshot.machines.some(
          (machine) => machine.device?.platform === "ios" && machine.id !== phone.id,
        ),
      ).toBe(true);
      const dashboard = await client.rpc["integrations.get"]({});
      if (!dashboard.ok) throw new Error(dashboard.error.message);
      const connection = dashboard.data.connections.find(
        ({ computer }) => computerTargetId(computer) === phone.id,
      )!;
      expect(connection.computer).toMatchObject({
        deviceId: phone.id,
        access: state === "read-only" ? "read" : "read-write",
      });
      expect(connection.computer).not.toHaveProperty("runnerId");
      const platform = unwrap(await client.rpc["integration.platform.get"]({}));
      const projected = phoneUseView({
        machine: phone,
        connections: dashboard.data.connections,
        definitions: platform.catalog.map(({ definition }) => definition),
        hostConnected: true,
      });
      expect(projected?.access).toBe(state === "read-only" ? "read" : "read-write");
      expect(projected?.canView).toBe(["ready", "read-only", "apps-off"].includes(state));
      const before = phone.access!.revision;
      const result = await client.updateMachineAccess({
        deviceId: phone.id,
        expectedRevision: before,
        policy: { ...phone.access!.policy, apps: false },
      });
      expect(result).toEqual({ outcome: "updated", revision: before + 1 });
      expect(
        await client.updateMachineAccess({
          deviceId: phone.id,
          expectedRevision: before,
          policy: phone.access!.policy,
        }),
      ).toEqual({ outcome: "conflict" });
    } finally {
      client.dispose();
    }
  }
});

it("preserves failureCode on task entries through mockScopedShell", () => {
  const client = new MockHostClient({ latencyMs: 0 });
  try {
    const snap = client.getSnapshot();
    const target = snap.tasks!.entries[0]!;
    const shell = mockScopedShell(
      {
        ...snap,
        activeTasks: [],
        tasks: {
          ...snap.tasks!,
          entries: [
            {
              ...target,
              failure: "Stopping could not be confirmed.",
              failureCode: "execution_termination_unproven",
              thread: { ...target.thread, status: "failed" },
            },
          ],
        },
      },
      (summary) =>
        ThreadSchema.parse({
          ...summary,
          archivedAt: null,
          channelBinding: null,
          createdBy: snap.user!.id,
          environmentId: EnvironmentIdSchema.parse(summary.environmentId),
          harnessInstanceId: HarnessInstanceIdSchema.parse(summary.harnessInstanceId),
          lineageRootThreadId: ThreadIdSchema.parse(summary.id),
          modelSelection: ModelSelectionSchema.parse({
            modelId: "gpt-5",
            options: {},
            providerId: "openai",
          }),
          workspaceId: "ws_mock",
        }),
    );
    const task = shell.tasks.find((row) => row.id === target.thread.id);
    expect(task?.failureCode).toBe("execution_termination_unproven");
  } finally {
    client.dispose();
  }
});

describe("sending with a pick", () => {
  type Send = Extract<HostApiCommandInput, { type: "thread.sendMessage" }>;
  const open = async () => {
    const client = createClient();
    const { environments, harnesses } = client.getSnapshot();
    const own = defaultThreadPlacement(environments, harnesses)!;
    const other = threadPlacementOptions(environments, harnesses).find(
      (option) =>
        option.available &&
        option.environmentId === own.environmentId &&
        option.driverKind !== own.driverKind,
    )!;
    const execution = {
      harnessInstanceId: HarnessInstanceIdSchema.parse(other.harnessInstanceId),
      modelSelection: other.modelSelection,
    };
    const { id } = await client.seedTask(threadInput(client));
    const send = (text: string, extra: Partial<Send> = {}) =>
      client.dispatch({
        type: "thread.sendMessage",
        delivery: "auto",
        threadId: id,
        content: [{ type: "text", text }],
        idempotencyKey: text,
        ...extra,
      });
    return {
      client,
      execution,
      other,
      own,
      send,
      runs: () =>
        (client.getSnapshot().transcripts[id] ?? []).filter((entry) => entry.kind === "run"),
      thread: () => client.getSnapshot().threads.find((candidate) => candidate.id === id)!,
      waiting: () =>
        client
          .getSnapshot()
          .inputQueues[id]?.items.map(({ message }) =>
            message.content.flatMap((part) => (part.type === "text" ? part.text : [])).join(),
          ) ?? [],
    };
  };

  it("starts a task and its first message as one, and the same task for the same key", async () => {
    const { client, execution, other } = await open();
    const start = {
      type: "thread.start" as const,
      content: [{ type: "text" as const, text: "Book the table" }],
      environmentId: EnvironmentIdSchema.parse(other.environmentId),
      execution,
      idempotencyKey: "one-start",
    };
    const first = await client.dispatch(start);
    if (first.type !== "thread.start") throw new Error("Command mismatch.");
    const again = await client.dispatch(start);
    expect(again).toMatchObject({ message: { id: first.message.id } });
    const { threads, transcripts, executionPreferences } = client.getSnapshot();
    expect(threads.find(({ id }) => id === first.message.threadId)).toMatchObject({
      harnessInstanceId: other.harnessInstanceId,
    });
    expect(
      transcripts[first.message.threadId]?.filter(
        (entry) => entry.kind === "message" && entry.body === "Book the table",
      ),
    ).toHaveLength(1);
    // A person's own pick is what their next task starts from.
    expect(executionPreferences.history[0]?.harnessInstanceId).toBe(other.harnessInstanceId);
  });

  it("takes over from the reply when the message picks another engine, and says the change", async () => {
    const { own, other, execution, runs, send, thread } = await open();
    vi.useFakeTimers();
    try {
      void send("Start on it");
      await vi.advanceTimersByTimeAsync(0);
      expect(thread().harnessInstanceId).toBe(own.harnessInstanceId);
      void send("Let the other one do it", { execution });
      await vi.advanceTimersByTimeAsync(0);
      expect(thread().harnessInstanceId).toBe(other.harnessInstanceId);
      expect(runs().at(-1)).toMatchObject({
        executionChange: {
          kind: "handoff",
          from: own.driverKind,
          to: other.driverKind,
        },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a queued pick with its message, reorders the line, and leaves the task's own choice", async () => {
    const { client, execution, other, own, send, thread, waiting } = await open();
    vi.useFakeTimers();
    try {
      void send("Start on it");
      await vi.advanceTimersByTimeAsync(0);
      await send("Then this", { delivery: "queue" });
      await send("Then that", { delivery: "queue", execution });
      expect(waiting()).toEqual(["Then this", "Then that"]);
      expect(thread()).toMatchObject({
        harnessInstanceId: own.harnessInstanceId,
        nextExecution: { harnessInstanceId: other.harnessInstanceId },
      });
      const queue = await client.loadThreadInputQueue(thread().id);
      const [first, second] = queue.items.map(({ message }) => message.id);
      await client.moveThreadInput(thread().id, second!, first!);
      expect(waiting()).toEqual(["Then that", "Then this"]);
      await client.moveThreadInput(thread().id, second!, null);
      expect(waiting()).toEqual(["Then this", "Then that"]);
      // Taken back, it chooses nothing any more.
      await client.cancelThreadInput(thread().id, second!);
      expect(thread().nextExecution ?? null).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("continues a stopped reply on Resume with nothing waiting", async () => {
    const { client, runs, send, thread } = await open();
    vi.useFakeTimers();
    try {
      void send("Start on it");
      await vi.advanceTimersByTimeAsync(0);
      await client.stopRun(thread().id);
      await vi.advanceTimersByTimeAsync(0);
      const stopped = runs().at(-1)!;
      await client.resumeThreadInputQueue(thread().id, stopped.runId ?? undefined);
      await vi.advanceTimersByTimeAsync(0);
      expect(runs().at(-1)!.id).not.toBe(stopped.id);
      expect(client.getSnapshot().runQueue.some((run) => run.threadId === thread().id)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
