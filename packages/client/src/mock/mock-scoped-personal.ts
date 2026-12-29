import {
  MessageExecutionViewSchema,
  MessageIdSchema,
  ExecutionNodeViewSchema,
  taskWorkIsIdle,
  RunAttemptIdSchema,
  type AgentEventView,
  type ContentPart,
  RunIdSchema,
  RequestIdSchema,
  ExecutionNodeIdSchema,
  DelegationIdSchema,
  ThreadIdSchema,
  AuthSessionIdSchema,
  DeploymentIdSchema,
  utf8ByteLength,
  type Thread,
  type Request,
} from "@opensteer/core";
import {
  PersonalNetworkShellSnapshotSchema,
  PersonalDetailSnapshotSchema,
  type ScopedHostMessage,
} from "@opensteer/protocol/personal-sync";
import type { PersonalResourceKind } from "@opensteer/protocol/resources";
import {
  TranscriptItemSchema,
  fitsInlineTranscriptText,
  transcriptMessageRefLimits,
  type TranscriptItem,
} from "@opensteer/protocol/transcript";
import { toolCallStep, toolCardStatus, type PersonalInputQueue } from "@opensteer/protocol";
import type {
  FixtureInputQueue,
  ThreadSummary,
  TranscriptEntry,
  TranscriptFixtureSnapshot,
} from "../host/client.js";
import { messageBody } from "../host/transcript.js";

type MockTranscriptSnapshot = TranscriptFixtureSnapshot;
const itemRevisions = new WeakMap<TranscriptEntry, string>();
const requestRevisions = new WeakMap<Request, string>();

/**
 * The preview has no commit sequence, so its pending-Requests revision is a digest of the list:
 * it moves exactly when a Request, or what the list shows for one, changes. Shell and
 * `requests.list` derive it from the same list.
 */
export function mockPendingRequestsRevision(waiting: readonly unknown[]): string {
  let hash = 2166136261;
  for (const char of JSON.stringify(waiting)) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
  return String(waiting.length ? (hash >>> 0) + 1 : 0);
}

export function mockRequestRevision(request: Request, through: string) {
  const revision = requestRevisions.get(request) ?? through;
  requestRevisions.set(request, revision);
  return revision;
}

export const mockPersonalEpoch = "4eae39b7-8771-4ed4-9f87-632a36e0818e";

export function mockScopedTask(
  thread: Thread,
  revision: string,
  lastReplyPreview: string | null,
  failurePreview: string | null,
  runs: readonly { readonly threadId: string; readonly status: string }[] = [],
  summary?: Pick<ThreadSummary, "failureCode" | "personWaiting" | "latestRunStatus" | "work">,
  failureCode?: string | null,
) {
  const own = runs.filter(({ threadId }) => threadId === thread.id);
  const resolvedFailureCode = failureCode ?? summary?.failureCode ?? null;
  return {
    title: thread.title,
    icon: thread.icon ?? null,
    color: thread.color ?? null,
    ...(thread.pinned === undefined ? {} : { pinned: thread.pinned }),
    ...(thread.orderKey === undefined ? {} : { orderKey: thread.orderKey }),
    ...(thread.groupId === undefined ? {} : { groupId: thread.groupId }),
    ...(thread.chat === undefined ? {} : { chat: thread.chat }),
    id: thread.id,
    revision,
    status: thread.status,
    inputQueuePaused: thread.inputQueuePaused,
    purpose: thread.purpose,
    askedAt: thread.askedAt ?? thread.createdAt,
    doneAt: thread.doneAt,
    doneReason: thread.doneReason,
    pendingRequestCount: thread.pendingRequests,
    lastReplyPreview: lastReplyPreview?.slice(0, 500) ?? null,
    ...(resolvedFailureCode ? { failureCode: resolvedFailureCode } : {}),
    failurePreview: failurePreview?.slice(0, 500) ?? null,
    latestRunCompletedAt: thread.latestRunCompletedAt,
    ...(thread.latestDirectMessageAt
      ? { latestDirectMessageAt: thread.latestDirectMessageAt }
      : {}),
    environmentId: thread.environmentId,
    harnessInstanceId: thread.harnessInstanceId,
    ...(summary && !taskWorkIsIdle(summary.work) ? { work: summary.work } : {}),
    runQueued:
      own.some(({ status }) => status === "queued") &&
      !own.some(({ status }) => status !== "queued"),
    ...(summary?.latestRunStatus === undefined ? {} : { latestRunStatus: summary.latestRunStatus }),
    ...(summary?.personWaiting === undefined ? {} : { personWaiting: summary.personWaiting }),
  };
}

/**
 * Every listed task as a row, and nothing else: a nested Thread is never in the shell, even while
 * it is the one selected. The client sorts its lists from the rows themselves.
 */
export function mockScopedShell(
  snapshot: MockTranscriptSnapshot,
  toThread: (summary: ThreadSummary) => Thread,
  revision = String(snapshot.revision),
) {
  const recent = (snapshot.tasks?.entries ?? []).slice(0, 25);
  const active = snapshot.activeTasks;
  const threads = new Map([...recent, ...active].map((entry) => [entry.thread.id, entry]));
  for (const thread of snapshot.threads)
    if (thread.listed && !threads.has(thread.id))
      threads.set(thread.id, { thread, lastReply: null, failure: null });
  const tasks = [...threads.values()]
    .slice(0, 256)
    .map(({ thread, lastReply, failure, failureCode }) =>
      mockScopedTask(
        toThread(thread),
        revision,
        lastReply,
        failure,
        snapshot.runQueue,
        thread,
        failureCode,
      ),
    );
  const listed = new Set<string>(tasks.map(({ id }) => id));
  const activeIds = active.map(({ thread }) => thread.id).filter((id) => listed.has(id));
  return PersonalNetworkShellSnapshotSchema.parse({
    deploymentId: snapshot.deploymentId,
    viewerId: snapshot.user?.id,
    session: {
      user: snapshot.user,
      sessionSurface: snapshot.sessionSurface ?? "canonical",
      can: snapshot.can,
      sessionId: AuthSessionIdSchema.parse(
        snapshot.sessionId ?? "auth_session_mock_preview_000000000000",
      ),
    },
    epoch: mockPersonalEpoch,
    tasks,
    recentTaskIds: recent.map(({ thread }) => thread.id).filter((id) => listed.has(id)),
    activeTaskIds: activeIds,
    activeNextBefore: null,
    nextBefore: snapshot.tasks?.window.nextBefore ?? null,
    taskCounts: {
      active: activeIds.length,
      open: snapshot.tasks?.window.totalItems ?? recent.length,
    },
    attention: [],
    attentionHasMore: false,
    visits: Object.entries(snapshot.threadVisits).flatMap(([threadId, lastVisitedAt]) =>
      listed.has(threadId) ? [{ threadId, lastVisitedAt, revision }] : [],
    ),
    counts: {
      pendingRequestCount: snapshot.waitingRequests.length,
      pendingRequestsRevision: mockPendingRequestsRevision(snapshot.waitingRequests),
      needsYouCount: 0,
      unreadTaskCount: [...threads.values()].filter(({ thread }) => thread.unread).length,
    },
    ...(snapshot.mainComputer ? { mainComputer: snapshot.mainComputer } : {}),
  });
}

export function mockScopedItems(
  snapshot: MockTranscriptSnapshot,
  threadId: string,
  nodeId?: string,
  revision = String(snapshot.revision),
  nodeEvents: readonly AgentEventView[] = [],
  onlyItemId?: string,
) {
  const rows = (snapshot.transcripts[threadId] ?? []).flatMap((entry, index): TranscriptItem[] => {
    // Reading one message should not depend on the rest of the mock transcript parsing.
    if (!nodeId && onlyItemId !== undefined && entry.id !== onlyItemId) return [];
    if (
      (entry.kind === "reasoning" && entry.state === "streaming") ||
      (entry.kind === "message" && entry.streaming)
    )
      return [];
    const item = mockScopedItem(entry, String(index + 1), revision);
    if (!item) return [];
    if (item.kind !== "request") return item.nodeId === (nodeId ?? null) ? [item] : [];
    const scope = mockRequestScope(snapshot, threadId, entry, item.requestId);
    return scope === (nodeId ?? null) ? [{ ...item, nodeId: scope }] : [];
  });
  if (!nodeId) return rows;
  return [...mockScopedNodeItems(threadId, nodeId, nodeEvents, revision), ...rows]
    .sort((left, right) => left.createdAt.localeCompare(right.createdAt))
    .map((row, index) => ({ ...row, position: String(index + 1) }));
}

/** Who asked a settled Request, kept beside its receipt: the snapshot lists only open Requests. */
const receiptAskers = new WeakMap<TranscriptEntry, NonNullable<Request["originatingNodeId"]>>();
export function keepMockReceiptAsker(receipt: TranscriptEntry, request: Request) {
  if (request.originatingNodeId) receiptAskers.set(receipt, request.originatingNodeId);
}

/** As the Host places it: a node's receipt stays with that node, except an approval it asked. */
function mockRequestScope(
  snapshot: MockTranscriptSnapshot,
  threadId: string,
  entry: TranscriptEntry,
  requestId: string,
) {
  const open = snapshot.requests[threadId]?.find(({ id }) => id === requestId);
  const asker = open?.originatingNodeId ?? receiptAskers.get(entry) ?? null;
  const kind = open?.kind ?? (entry.kind === "request" ? entry.requestKind : null);
  return asker && kind !== "harness.approval" ? asker : null;
}

function mockScopedItem(
  entry: TranscriptEntry,
  position: string,
  revision: string,
): TranscriptItem | undefined {
  const itemRevision = itemRevisions.get(entry) ?? revision;
  itemRevisions.set(entry, itemRevision);
  const value = {
    id: entry.id,
    position,
    revision: itemRevision,
    nodeId: null,
    attemptId: null,
    runId: "runId" in entry && entry.runId ? RunIdSchema.parse(entry.runId) : null,
    createdAt: entry.createdAt,
    isTurnStart: entry.kind === "message" && entry.messageKind === "input",
  };
  switch (entry.kind) {
    case "message": {
      const refs = {
        attachments: entry.attachments?.slice(0, transcriptMessageRefLimits.attachments) ?? [],
        pages: entry.pages?.slice(0, transcriptMessageRefLimits.pages) ?? [],
        places: entry.places?.slice(0, transcriptMessageRefLimits.places) ?? [],
      };
      const fitsInline = fitsInlineTranscriptText(entry.body);
      const truncated =
        !fitsInline ||
        refs.attachments.length < (entry.attachments?.length ?? 0) ||
        refs.pages.length < (entry.pages?.length ?? 0) ||
        refs.places.length < (entry.places?.length ?? 0);
      return TranscriptItemSchema.parse({
        ...value,
        kind: entry.kind,
        messageId: MessageIdSchema.parse(entry.id),
        messageKind: entry.messageKind,
        ...(entry.direct ? { direct: true as const } : {}),
        author: entry.author,
        ...Object.fromEntries(Object.entries(refs).filter(([, list]) => list.length)),
        ...(fitsInline ? { text: entry.body } : {}),
        view: {
          preview: entry.body.slice(0, 400),
          ...(truncated ? { truncated: true } : {}),
          published: entry.published ?? true,
        },
      });
    }
    case "tool":
      return TranscriptItemSchema.parse({
        ...value,
        kind: entry.kind,
        toolCallId: entry.callId,
        tool: entry.tool,
        step: entry.step,
        ...(entry.integration ? { integration: entry.integration } : {}),
        nodeId: entry.nodeId ?? null,
        view: { title: entry.tool?.name, status: entry.state, truncated: !!entry.output },
      });
    case "reasoning":
      return TranscriptItemSchema.parse({
        ...value,
        kind: entry.kind,
        blockId: entry.id.slice(0, 255),
        bindingGeneration: null,
        view: { preview: entry.text.slice(0, 400), truncated: entry.text.length > 400 },
      });
    case "request":
    case "request-wait":
      return TranscriptItemSchema.parse({
        ...value,
        kind: "request",
        requestId: RequestIdSchema.parse(entry.requestId),
        view:
          entry.kind === "request"
            ? { title: entry.title.slice(0, 192), preview: entry.outcome.slice(0, 400) }
            : { status: "pending" },
        ...(entry.kind === "request" && entry.question ? { question: entry.question } : {}),
      });
    case "run":
      return TranscriptItemSchema.parse({
        ...value,
        kind: entry.kind,
        view: { status: entry.status },
        replyMessageId: entry.replyMessageId,
        endedAt: entry.endedAt,
      });
    case "node":
      return TranscriptItemSchema.parse({
        ...value,
        kind: entry.kind,
        executionNodeId: ExecutionNodeIdSchema.parse(entry.nodeId),
        nodeId: entry.parentNodeId,
        ...(entry.runId
          ? {
              node: ExecutionNodeViewSchema.parse({
                id: entry.nodeId,
                attemptId: RunAttemptIdSchema.parse(entry.runId?.replace(/^run_/, "rat_")),
                kind: entry.nodeKind,
                runId: entry.runId,
                parentNodeId: entry.parentNodeId,
                startedAt: entry.createdAt,
                endedAt: entry.completedAt,
                status: entry.status,
                title: entry.title,
                phaseIndex: entry.phaseIndex,
                phases: entry.phases,
                model: entry.model,
                effort: entry.effort,
                usage: entry.usage ?? null,
                prompt: entry.prompt,
                result: entry.result,
                stopSupported: entry.stopSupported,
                stopping: entry.stopping,
              }),
            }
          : {}),
        view: {
          title: entry.title.slice(0, 192),
          status: entry.status,
          preview: entry.result?.slice(0, 400),
        },
      });
    case "assignment":
      return TranscriptItemSchema.parse({
        ...value,
        kind: entry.kind,
        delegationId: DelegationIdSchema.parse(entry.assignment.id),
        assignment: entry.assignment,
        view: {},
      });
    case "plugin":
      return TranscriptItemSchema.parse({
        ...value,
        kind: entry.kind,
        pluginId: entry.pluginId,
        version: entry.version,
        view: { title: entry.title.slice(0, 192) },
      });
    case "place":
      return TranscriptItemSchema.parse({
        ...value,
        kind: entry.kind,
        place: { title: entry.title, tabId: entry.tabId, site: entry.site },
        view: {},
      });
    default:
      return undefined;
  }
}

type MockLive = Omit<Extract<ScopedHostMessage, { type: "host.live" }>, "handle">;
const mockLiveBoot = "4eae39b7-8771-4ed4-9f87-632a36e0819e";

export function mockScopedLive(
  snapshot: MockTranscriptSnapshot,
  scope: MockLive["scope"],
  subscriptionId: MockLive["subscriptionId"],
  generation: number,
  afterSequence: string,
): MockLive[] {
  if (scope.kind === "node") return [];
  return (snapshot.transcripts[scope.threadId] ?? []).flatMap((entry, index): MockLive[] => {
    if (entry.kind !== "reasoning" || entry.state !== "streaming" || !entry.runId) return [];
    const runId = RunIdSchema.parse(entry.runId);
    const attemptId = RunAttemptIdSchema.parse(runId.replace(/^run_/, "rat_"));
    const item = mockScopedItem(entry, String(index + 1), afterSequence);
    if (!item) return [];
    const text = entry.text.slice(-4000);
    return [
      {
        type: "host.live",
        scope,
        subscriptionId,
        generation,
        afterSequence,
        runId,
        attemptId,
        liveBootId: mockLiveBoot,
        bindingGeneration: 1,
        streamId: entry.id,
        itemId: item.id,
        item: { ...item, attemptId, view: {} },
        update: {
          operation: "replace",
          offset: entry.text.length - text.length,
          totalLength: entry.text.length,
          text,
          incomplete: text.length !== entry.text.length,
        },
      },
    ];
  });
}

export function mockScopedCursor(
  snapshot: MockTranscriptSnapshot,
  threadId: string,
  nodeId: string | undefined,
  oldest: TranscriptItem | undefined,
) {
  return oldest
    ? {
        deploymentId: DeploymentIdSchema.parse(snapshot.deploymentId),
        viewerId: snapshot.user!.id,
        epoch: mockPersonalEpoch,
        threadId: ThreadIdSchema.parse(threadId),
        nodeId: nodeId ? ExecutionNodeIdSchema.parse(nodeId) : null,
        beforePosition: oldest.position,
        beforeId: oldest.id,
      }
    : null;
}

export function mockScopedDetail(
  snapshot: MockTranscriptSnapshot,
  toThread: (summary: ThreadSummary) => Thread,
  threadId: string,
  nodeId?: string,
  anchor?: string,
  revision = String(snapshot.revision),
  nodeEvents: readonly AgentEventView[] = [],
  ownsLease: (leaseId: string, messageId: string) => boolean = () => false,
) {
  const thread = snapshot.threads.find(({ id }) => id === threadId);
  if (!thread) return;
  const queued = snapshot.inputQueues[threadId];
  const inputQueue = queued ? mockInputQueue(queued, revision, ownsLease) : undefined;
  const node = nodeId
    ? snapshot.transcripts[threadId]?.find(
        (entry) => entry.kind === "node" && entry.nodeId === nodeId,
      )
    : undefined;
  if (nodeId && !node) return;
  const all = mockScopedItems(snapshot, threadId, nodeId, revision, nodeEvents);
  const requests = mockOverlayRows(snapshot, threadId, nodeId, "requests", revision, nodeEvents);
  const tools = mockOverlayRows(snapshot, threadId, nodeId, "tools", revision, nodeEvents);
  const nodes = mockOverlayRows(snapshot, threadId, nodeId, "nodes", revision, nodeEvents);
  const overlayCursors = Object.fromEntries(
    (
      [
        ["requests", requests],
        ["tools", tools],
        ["nodes", nodes],
      ] as const
    ).flatMap(([kind, entries]) => (entries.length > 20 ? [[kind, `${revision}:20`]] : [])),
  );
  const snapshotThread = {
    ...mockScopedTask(toThread(thread), revision, null, null, snapshot.runQueue, thread),
    thread: toThread(thread),
  };
  const activeItems = [...tools, ...nodes].slice(0, 20);
  const nodeSubject = node ? mockScopedItem(node, "1", revision) : undefined;
  const pendingRequests = requests.slice(0, 20);
  const rawQueueEntries = nodeId ? undefined : (inputQueue?.items ?? []);
  const queueEntries =
    rawQueueEntries && utf8ByteLength(JSON.stringify(rawQueueEntries)) <= 24 * 1024
      ? rawQueueEntries
      : undefined;
  const queueState = {
    revision,
    paused: thread.inputQueuePaused,
    steerRunId: inputQueue?.steerRunId ?? null,
    inputs: inputQueue?.items.map(({ message }) => message.id) ?? [],
    runs: snapshot.runQueue
      .filter((run) => run.threadId === threadId)
      .slice(0, 2)
      .map(({ id, status, createdAt, runOrdinal }) => ({
        id,
        status,
        createdAt,
        runOrdinal,
        revision,
        finishing: false,
      })),
  };
  const overheadBytes = utf8ByteLength(
    JSON.stringify({
      thread: snapshotThread,
      activeItems,
      ...(nodeSubject ? { nodeSubject } : {}),
      pendingRequests,
      overlayCursors,
      ...(queueEntries ? { inputQueue: queueEntries } : {}),
      queue: queueState,
    }),
  );
  const historyBudget = Math.max(0, Math.min(768 * 1024, 960 * 1024 - overheadBytes));
  const anchorIndex = anchor ? all.findIndex(({ id }) => id === anchor) : -1;
  const rawEnd = anchorIndex < 0 ? all.length : Math.min(all.length, anchorIndex + 25);
  const rawStart = Math.max(0, rawEnd - 50);
  const window = all.slice(rawStart, rawEnd);
  let items: TranscriptItem[];
  if (anchorIndex < 0) {
    items = boundedMockPage(window, false, historyBudget);
  } else {
    const anchorPos = anchorIndex - rawStart;
    const anchorItem = mockCardWithinCeiling(window[anchorPos]!, historyBudget);
    let size = utf8ByteLength(JSON.stringify(anchorItem));
    let left = anchorPos;
    let right = anchorPos;
    while (left > 0 || right < window.length - 1) {
      let grew = false;
      if (right < window.length - 1) {
        const next = utf8ByteLength(JSON.stringify(window[right + 1]!));
        if (size + next <= historyBudget) {
          size += next;
          right += 1;
          grew = true;
        }
      }
      if (left > 0) {
        const next = utf8ByteLength(JSON.stringify(window[left - 1]!));
        if (size + next <= historyBudget) {
          size += next;
          left -= 1;
          grew = true;
        }
      }
      if (!grew) break;
    }
    items = [
      ...window.slice(left, anchorPos),
      anchorItem,
      ...window.slice(anchorPos + 1, right + 1),
    ];
  }
  const start = items[0] ? all.findIndex(({ id }) => id === items[0]!.id) : all.length;
  const end = items.at(-1) ? all.findIndex(({ id }) => id === items.at(-1)!.id) + 1 : all.length;
  return PersonalDetailSnapshotSchema.parse({
    thread: snapshotThread,
    ...(anchor ? { anchorItemId: anchorIndex === -1 ? null : anchor } : {}),
    items,
    activeItems,
    ...(nodeSubject ? { nodeSubject } : {}),
    pendingRequests,
    nextBefore: start ? mockScopedCursor(snapshot, threadId, nodeId, items[0]) : null,
    nextAfter: end < all.length ? mockScopedCursor(snapshot, threadId, nodeId, items.at(-1)) : null,
    overlayCursors,
    ...(queueEntries ? { inputQueue: queueEntries } : {}),
    queue: queueState,
  });
}

export function mockOverlayRows(
  snapshot: MockTranscriptSnapshot,
  threadId: string,
  nodeId: string | undefined,
  kind: "requests" | "tools" | "nodes",
  revision: string,
  nodeEvents: readonly AgentEventView[],
) {
  if (kind === "requests")
    return (snapshot.requests[threadId] ?? [])
      .filter(
        (request) =>
          request.status === "pending" && (!nodeId || request.originatingNodeId === nodeId),
      )
      .map((request) => ({
        id: request.id,
        kind: request.kind,
        status: request.status,
        threadId: ThreadIdSchema.parse(threadId),
        title: request.kind,
        revision: mockRequestRevision(request, revision),
      }));
  return mockScopedItems(snapshot, threadId, nodeId, revision, nodeEvents).filter(
    (item) => item.kind === (kind === "tools" ? "tool" : "node") && item.view.status === "running",
  );
}

function mockScopedNodeItems(
  threadId: string,
  nodeId: string,
  events: readonly AgentEventView[],
  revision: string,
) {
  const items: TranscriptItem[] = [];
  for (const event of events) {
    if (event.threadId !== threadId || !("nodeId" in event.data) || event.data.nodeId !== nodeId)
      continue;
    const base = {
      id: event.eventId,
      revision,
      position: event.sequence,
      runId: event.runId,
      attemptId: null,
      nodeId,
      isTurnStart: false,
      createdAt: event.createdAt,
    };
    switch (event.type) {
      case "node.message": {
        const fitsInline = fitsInlineTranscriptText(event.data.text);
        items.push(
          TranscriptItemSchema.parse({
            ...base,
            kind: "node-message",
            ...(fitsInline ? { text: event.data.text } : {}),
            view: {
              preview: event.data.text.slice(0, 400),
              ...(fitsInline ? {} : { truncated: true }),
            },
          }),
        );
        break;
      }
      case "reasoning.completed":
        items.push(
          TranscriptItemSchema.parse({
            ...base,
            kind: "reasoning",
            blockId: event.data.blockId,
            bindingGeneration: null,
            view: {
              preview: event.data.text.slice(0, 400),
              truncated: event.data.text.length > 400,
            },
          }),
        );
        break;
      case "tool.started": {
        const callId = event.data.callId;
        const complete = events.find(
          (candidate) =>
            candidate.type === "tool.completed" &&
            candidate.runId === event.runId &&
            candidate.data.nodeId === nodeId &&
            candidate.data.callId === callId,
        );
        const completion = complete?.type === "tool.completed" ? complete.data : undefined;
        // The card the Home writes for this call (`toolCardView`).
        const step = toolCallStep({
          tool: event.data.tool,
          arguments: event.data.arguments,
          integration: event.data.integration ?? null,
          ...(completion
            ? {
                output: completion.output,
                isError: completion.isError,
                ...(completion.outcome === "declined" ? { declined: true } : {}),
              }
            : {}),
        });
        const status = !completion
          ? "open"
          : completion.outcome === "cancelled"
            ? "interrupted"
            : "completed";
        items.push(
          TranscriptItemSchema.parse({
            ...base,
            kind: "tool",
            toolCallId: event.data.callId,
            tool: event.data.tool,
            step,
            ...(event.data.integration ? { integration: event.data.integration } : {}),
            view: {
              status: toolCardStatus({
                status,
                isError: status === "completed" ? (completion?.isError ?? null) : null,
                step,
              }),
              truncated: true,
            },
          }),
        );
        break;
      }
    }
  }
  return items;
}

export function mockMessageContent(
  entry: Extract<TranscriptEntry, { kind: "message" }>,
): ContentPart[] {
  return [
    ...(entry.body ? [{ type: "text" as const, text: entry.body }] : []),
    ...(entry.attachments ?? []),
    ...(entry.pages ?? []),
    ...(entry.places ?? []),
  ];
}

export function mockScopedResource(
  bootstrap: Record<
    | "personalSettings"
    | "quietTaskDays"
    | "taskGroups"
    | "executionPreferences"
    | "identityConfig"
    | "environments"
    | "harnesses"
    | "machines"
    | "tabs",
    unknown
  > & {
    company?: unknown;
    ownerProfile?: unknown;
    browser: {
      profiles: unknown;
      profileDeletions?: unknown;
      placements: unknown;

      profileHomes: unknown;
      available: boolean;
    };
  },
  kind: PersonalResourceKind,
) {
  switch (kind) {
    case "settings":
      return {
        kind,
        settings: bootstrap.personalSettings,
        quietTaskDays: bootstrap.quietTaskDays,
        taskGroups: bootstrap.taskGroups,
        executionPreferences: bootstrap.executionPreferences,
        ...(bootstrap.company ? { company: bootstrap.company } : {}),
      };
    case "identity":
      return { kind, identity: bootstrap.identityConfig };
    case "owner-profile":
      return { kind, ownerProfile: bootstrap.ownerProfile ?? null };
    case "environment":
    case "harness-catalog":
      return { kind, environments: bootstrap.environments };
    case "harness":
      return { kind, harnesses: bootstrap.harnesses };
    case "machine":
      return { kind, machines: bootstrap.machines };
    case "tab":
    case "tab-layout":
      return { kind, tabs: bootstrap.tabs };
    case "browser-profile":
      return {
        kind,
        profiles: bootstrap.browser.profiles,
        deletions: bootstrap.browser.profileDeletions,
      };
    case "browser-placement":
      return {
        kind,
        placements: bootstrap.browser.placements,
      };
    case "browser-home":
      return { kind, homes: bootstrap.browser.profileHomes };
    case "plugin":
    case "plugin-scheduled-runs":
    case "plugin-workflow-runs":
    case "plugin-webhooks":
    case "plugin-webhook-sources":
    case "plugin-schedules":
      return { kind };
    case "plugin-engine":
      return { kind, engine: { status: "idle" } };
    case "browser-availability":
      return { kind, available: bootstrap.browser.available };
  }
}

function mockCardWithinCeiling(item: TranscriptItem, maxBytes: number): TranscriptItem {
  if (utf8ByteLength(JSON.stringify(item)) <= maxBytes) return item;
  if (item.kind !== "message" && item.kind !== "node-message") return item;
  const { text: _text, ...rest } = item;
  return { ...rest, view: { ...rest.view, truncated: true } };
}

export function boundedMockPage(items: TranscriptItem[], ascending = false, maxBytes = 768 * 1024) {
  const ordered = ascending ? items : items.slice().reverse();
  let size = 0;
  const bounded: TranscriptItem[] = [];
  for (const raw of ordered) {
    const item = bounded.length === 0 ? mockCardWithinCeiling(raw, maxBytes) : raw;
    const next = utf8ByteLength(JSON.stringify(item));
    if (bounded.length > 0 && size + next > maxBytes) break;
    size += next;
    bounded.push(item);
  }
  return ascending ? bounded : bounded.reverse();
}

export function mockInputQueue(
  queue: FixtureInputQueue,
  revision: string,
  ownsLease: (leaseId: string, messageId: string) => boolean,
): PersonalInputQueue {
  return {
    threadId: queue.threadId,
    paused: queue.paused,
    steerRunId: queue.steerRunId,
    revision,
    items: queue.items.map(
      ({ message, input, lease, execution, waitsFor, waitingReason, ...actions }, index) => ({
        message: {
          id: message.id,
          revision: message.edit?.revision ?? 0,
          ...(message.edit ? { edit: message.edit } : {}),
          author: message.author,
          createdAt: message.createdAt,
          preview: messageBody(message.content),
          attachments: message.content.filter((part) => part.type === "artifact").slice(0, 6),
          truncated: false,
        },
        input: {
          messageId: input.messageId,
          queueRank: String(index),
          state: input.state,
          ...(execution ? { execution: MessageExecutionViewSchema.parse(execution) } : {}),
          ...(waitsFor ? { waitsFor } : {}),
          ...(waitingReason ? { waitingReason } : {}),
        },
        lease: lease
          ? {
              deviceLabel: lease.deviceLabel,
              expiresAt: lease.expiresAt,
              ownedBySession: ownsLease(lease.leaseId, message.id),
            }
          : null,
        ...actions,
      }),
    ),
  };
}
