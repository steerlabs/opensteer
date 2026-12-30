import { ComputerViewChangedSchema, ComputerViewRemovedSchema } from "./computer-view.js";
import { PlaceEnteredEventViewSchema, AgentEventViewSchema } from "@opensteer/core";
import { HostedBrowserBootstrapSchema } from "./browser.js";
import {
  PersonShowMessageSchema,
  TabPlaceActivityNoticeSchema,
  ThreadPlaceChangedSchema,
} from "./places.js";
import { TabBootstrapSchema } from "./tabs.js";
import { HostTabsSchema } from "./tabs.js";
import { PluginChangeSchema, PluginEngineStateViewSchema } from "./plugins.js";

import {
  AgentConnectionIdSchema,
  AgentLiveSchema,
  DeploymentIdSchema,
  DeploymentResumeCursorSchema,
} from "@opensteer/core";

import {
  LiveRunProgressViewSchema,
  MessageViewSchema,
  NotificationViewSchema,
  PendingRequestViewSchema,
  readableRequestList,
  RunRetryViewSchema,
  RunStatusSchema,
  SequenceSchema,
  ThreadRunQueueEntryViewSchema,
  ThreadIdSchema,
  ThreadViewSchema,
  ThreadVisitSchema,
} from "@opensteer/core";
import {
  BrowserProfileIdSchema,
  BrowserSessionIdSchema,
  ExecutionNodeIdSchema,
  ExecutionNodeViewSchema,
  RunnerIdSchema,
} from "@opensteer/core";
import { z } from "zod";
import { WorkspaceRequestSchema } from "./workspace.js";

import { ProtocolErrorSchema, type RealtimeFrameDiagnostic } from "./common.js";
import {
  ComputerUseSessionIdSchema,
  computerUseMaxSessionApps,
  computerUseSessionAppKeyMaxLength,
} from "./computer-use.js";
import { ScopedHostMessageSchema, TaskWorkViewSchema } from "./personal-sync.js";
import { ShellCloseReasonSchema, ShellSessionSummarySchema } from "./shell.js";

const clientMessageBase = {} as const;

export const deploymentSnapshotMaxThreads = 100;
export const deploymentSnapshotMaxMessages = 500;
export const deploymentSnapshotMaxPendingRequests = 32;
/** Transport bound only; PostgreSQL enforces the per-Thread active and queued Run limits. */
export const deploymentSnapshotMaxRunQueueEntries = 500;
export const deploymentSnapshotMaxSerializedBytes = 900 * 1_024;
export const threadPageMaxItems = 100;
export const messagePageMaxItems = 100;
export const eventPageMaxItems = 200;
/**
 * A page of whole turns (`history-turns-v1`) may hold more events than an
 * older reader's 200, so only a request that asks for turns receives one.
 */
export const turnPageMaxItems = 1_000;
export const turnPageMaxTurns = 20;
export const deploymentPageMaxItems = 100;
export const durableWindowCursorMaxCharacters = 512;

export const DurableWindowCursorSchema = z
  .string()
  .min(1)
  .max(durableWindowCursorMaxCharacters)
  .regex(/^[A-Za-z0-9_-]+$/);

export const DurableWindowSchema = z.object({
  byteCount: z.number().int().nonnegative().max(deploymentSnapshotMaxSerializedBytes),
  hasMore: z.boolean(),
  itemCount: z.number().int().nonnegative(),
  nextBefore: DurableWindowCursorSchema.nullable(),
  totalItems: z.number().int().nonnegative(),
});
export type DurableWindow = z.infer<typeof DurableWindowSchema>;

export const ThreadMessageWindowSchema = DurableWindowSchema.extend({
  threadId: ThreadIdSchema,
});
export type ThreadMessageWindow = z.infer<typeof ThreadMessageWindowSchema>;

/**
 * The close code that means "these two do not speak the same protocol".
 *
 * What stops the client is the `host.error` sent immediately before the close:
 * it is non-retryable, and a non-retryable refusal is never reconnected over.
 * The code exists so the reason survives the close frame — a socket that ended
 * on an epoch mismatch is distinguishable in a log, and in a proxy that never
 * saw the message, from one that ended on a resync or a revoked grant.
 */
export const unsupportedVersionCloseCode = 4011;

/**
 * The close code of a Home that goes away for a moment, with why as its reason: it updates, or
 * Opensteer switched to another computer, where it is reached next. An app that doesn't know it
 * sees a connection that ended, as with any other stop.
 */
export const homeLeavingCloseCode = 4013;
export type HomeLeaving = "updating" | "switching";

export const ClientToHostMessageSchema = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("client.browser.resync"),
    continuation: z
      .string()
      .regex(/^[a-f0-9]{64}$/u)
      .optional(),
    groupId: BrowserSessionIdSchema.optional(),
  }),
  z.strictObject({
    ...clientMessageBase,
    type: z.literal("client.subscribe"),
    cursor: DeploymentResumeCursorSchema,
    // The socket's URL negotiates the version; a Host from before the window
    // also compares this for equality.
    apiVersion: z.number().int().positive().optional(),
    /** Requires `snapshot-messages-omit-v1`; absence retains message history. */
    snapshotMessages: z.literal("omit").optional(),
    placeEvents: z.literal("include").optional(),
    toolOutputs: z.literal("preview").optional(),
    /** Requires `person-show-v1`; old subscribers receive no navigation requests. */
    personShow: z.literal("accept").optional(),
    threadId: ThreadIdSchema.nullable(),
  }),
  z.strictObject({
    ...clientMessageBase,
    type: z.literal("client.ack"),
    sequence: SequenceSchema,
  }),
  z.strictObject({
    ...clientMessageBase,
    type: z.literal("client.ping"),
    nonce: z.string().max(255),
  }),
  /**
   * Names the one subagent whose own events this subscriber also receives, or
   * none. A subscriber otherwise receives only what a subagent's card shows.
   * Supported unconditionally since Host API v64.
   */
  z.strictObject({
    ...clientMessageBase,
    type: z.literal("client.watch-node"),
    nodeId: ExecutionNodeIdSchema.nullable(),
  }),
]);

export const DeploymentSnapshotSchema = z
  .object({
    tasks: z.object({
      recent: z.lazy(() => TaskPageSchema),
      active: z.lazy(() => TaskPageSchema),
      done: z.lazy(() => TaskPageSchema),
    }),
    resources: z.object({ tabs: TabBootstrapSchema, browser: HostedBrowserBootstrapSchema }),
    messages: z.array(MessageViewSchema).max(deploymentSnapshotMaxMessages),
    messageWindows: z.array(ThreadMessageWindowSchema).max(deploymentSnapshotMaxThreads),
    /** History was not loaded; the empty arrays do not mean an empty conversation. */
    messagesOmitted: z.literal(true).optional(),
    pendingRequests: readableRequestList(
      PendingRequestViewSchema,
      deploymentSnapshotMaxPendingRequests,
    ),
    pendingRequestWindow: DurableWindowSchema,
    runQueue: z.array(ThreadRunQueueEntryViewSchema).max(deploymentSnapshotMaxRunQueueEntries),
    /**
     * Each nonterminal Run's newest `place.entered`, whatever the transcript
     * window holds. Sent only to a subscriber that asked for place events;
     * absence means the Host does not say, not that no Run is anywhere.
     */
    runPlaces: z
      .array(PlaceEnteredEventViewSchema)
      .max(deploymentSnapshotMaxRunQueueEntries)
      .optional(),
    sequence: SequenceSchema,
    serializedBytes: z.number().int().positive().max(deploymentSnapshotMaxSerializedBytes),
    threadWindow: DurableWindowSchema,
    threads: z.array(ThreadViewSchema).max(deploymentSnapshotMaxThreads),
    deploymentId: DeploymentIdSchema,
  })
  .refine(
    (snapshot) =>
      !snapshot.messagesOmitted ||
      (snapshot.messages.length === 0 && snapshot.messageWindows.length === 0),
    {
      message: "Omitted history cannot include messages or message windows",
      path: ["messagesOmitted"],
    },
  );
export type DeploymentSnapshot = z.infer<typeof DeploymentSnapshotSchema>;

/** The most characters of a task's last reply or failure a task list carries. */
export const taskLineMaxLength = 280;

/**
 * One task as its reader's task list shows it: the Thread, what it last said,
 * and why its latest Run failed when it did. Both lines are plain text cut to
 * `taskLineMaxLength`, read from the latest published reply and latest Run.
 */
export const TaskEntryViewSchema = z.object({
  /** Kept beside Thread because the person's task pages alone carry this lineage. */
  originConnectionId: AgentConnectionIdSchema.optional(),
  failure: z.string().max(taskLineMaxLength).nullable(),
  lastReply: z.string().max(taskLineMaxLength).nullable(),
  thread: ThreadViewSchema,
  /** A Run waits to start and none is executing, as on the shell's task row. */
  runQueued: z.boolean().optional(),
  /** The person waits for the Run under way, as on the shell's task row. */
  personWaiting: z.boolean().optional().catch(undefined),
  queuedForAgent: z.string().min(1).max(120).optional().catch(undefined),
  /** Newest non-maintenance Run after rewind. Older Homes omit it. */
  latestRunStatus: RunStatusSchema.nullable().optional().catch(undefined),
  /** Active provider retry on the task's executing Run, when retrying. */
  retry: RunRetryViewSchema.nullable().optional(),
  work: TaskWorkViewSchema.optional(),
});
export type TaskEntryView = z.infer<typeof TaskEntryViewSchema>;

/** Project the same owner task-page entry for a real Home and the preview. */
export function taskPageEntryView({
  thread,
  failure,
  lastReply,
  originConnectionId,
  runQueued,
  personWaiting,
  latestRunStatus,
  queuedForAgent,
  retry,
  work,
}: Omit<TaskEntryView, "originConnectionId"> & {
  originConnectionId?: TaskEntryView["originConnectionId"] | null;
}): TaskEntryView {
  return {
    thread,
    ...(originConnectionId ? { originConnectionId } : {}),
    failure: failure?.slice(0, taskLineMaxLength) ?? null,
    lastReply: lastReply?.slice(0, taskLineMaxLength) ?? null,
    ...(runQueued === undefined ? {} : { runQueued }),
    ...(personWaiting === undefined ? {} : { personWaiting }),
    ...(queuedForAgent ? { queuedForAgent } : {}),
    ...(latestRunStatus === undefined ? {} : { latestRunStatus }),
    ...(retry === undefined ? {} : { retry }),
    ...(work === undefined ? {} : { work }),
  };
}

export const TaskPageSchema = z.object({
  asOfSequence: SequenceSchema,
  tasks: z.array(TaskEntryViewSchema).max(threadPageMaxItems),
  /**
   * `totalItems` is the list's length, counted on its first page only (bounded at 10,000; draw
   * more as "10,000+"); a continuation omits it and the reader keeps the first page's count.
   */
  window: DurableWindowSchema.extend({ totalItems: z.number().int().nonnegative().optional() }),
});
export type TaskPage = z.infer<typeof TaskPageSchema>;

export const ThreadMessagePageSchema = z.object({
  messages: z.array(MessageViewSchema).max(messagePageMaxItems),
  threadId: ThreadIdSchema,
  window: ThreadMessageWindowSchema.omit({ totalItems: true }),
});
export type ThreadMessagePage = z.infer<typeof ThreadMessagePageSchema>;

export const ThreadEventPageSchema = z.object({
  asOfSequence: SequenceSchema,
  thread: ThreadViewSchema,
  events: z
    .array(z.unknown())
    .max(turnPageMaxItems)
    .transform((events) =>
      events.flatMap((event) => {
        const header = z.object({ type: z.string() }).safeParse(event);
        if (
          header.success &&
          !AgentEventViewSchema.options.some(
            (variant) => variant.shape.type.value === header.data.type,
          )
        )
          return [];
        return [event];
      }),
    )
    .pipe(z.array(AgentEventViewSchema)),
  threadId: ThreadIdSchema,
  window: ThreadMessageWindowSchema,
});
export type ThreadEventPage = z.infer<typeof ThreadEventPageSchema>;

/**
 * One subagent's own events, oldest first within a page and paged newest
 * first: what it said, thought and called. Supported since Host API v64.
 */
export const NodeEventPageSchema = z.object({
  events: ThreadEventPageSchema.shape.events,
  /** The subagent itself, so its view never depends on how much of its conversation is loaded. */
  node: ExecutionNodeViewSchema,
  nodeId: ExecutionNodeIdSchema,
  threadId: ThreadIdSchema,
  window: DurableWindowSchema,
});
export type NodeEventPage = z.infer<typeof NodeEventPageSchema>;

const ProtocolErrorViewSchema = z.object(ProtocolErrorSchema.shape);

export const HostToClientMessageSchema = z.discriminatedUnion("type", [
  PersonShowMessageSchema,
  WorkspaceRequestSchema,
  HostTabsSchema,
  ComputerViewChangedSchema,
  ComputerViewRemovedSchema,
  z.object({
    type: z.literal("host.thread-visits"),
    visits: z.array(ThreadVisitSchema).max(100),
  }),

  z.object({
    ...clientMessageBase,
    type: z.literal("host.snapshot"),
    snapshot: DeploymentSnapshotSchema,
  }),
  /**
   * A Run's streams before they complete. It follows every durable event
   * through `afterSequence`, so a reader never sees progress for a stream the
   * completing event has already replaced. Nothing replays it: a reconnect gets
   * each active stream again as one `replace` item.
   */
  z.object({
    ...clientMessageBase,
    afterSequence: SequenceSchema,
    progress: LiveRunProgressViewSchema,
    type: z.literal("host.live"),
  }),
  z.object({
    ...clientMessageBase,
    type: z.literal("host.synchronized"),
    /** The version this subscription is served; a Host from before the window omits it. */
    apiVersion: z.number().int().positive().optional(),
    sequence: SequenceSchema,
  }),
  z.object({
    ...clientMessageBase,
    type: z.literal("host.triggers-changed"),
  }),

  ThreadPlaceChangedSchema,

  ...TabPlaceActivityNoticeSchema.options,
  z.object({
    ...clientMessageBase,
    type: z.literal("host.browser-sessions-changed"),
  }),
  // These conversations gained a browser page in their durable usage record:
  // a Run used a new session or tab, or a person opened one there. A client
  // rereads usage only for the ones it shows.
  z.object({
    ...clientMessageBase,
    threadIds: z.array(ThreadIdSchema).min(1).max(100),
    type: z.literal("host.browser-usage-changed"),
  }),
  // Which apps on a Mac an agent is acting in now, for each changed computer
  // use session. Sent only to the Mac's owner, whose machines list carries the
  // sessions themselves.
  z.object({
    ...clientMessageBase,
    sessions: z
      .array(
        z.object({
          actingDisplay: z.boolean().optional(),
          actingAppKeys: z
            .array(z.string().min(1).max(computerUseSessionAppKeyMaxLength))
            .max(computerUseMaxSessionApps),
          sessionId: ComputerUseSessionIdSchema,
        }),
      )
      .min(1)
      .max(100),
    type: z.literal("host.computer-presence"),
  }),
  // What a connected agent is doing now, and where (`AgentLive`): its whole state, sent when any
  // of it changes and for each agent with open work as the socket attaches. In the Home's memory
  // only, and only to the person who owns the Home; no read carries it.
  z.object({
    ...clientMessageBase,
    ...AgentLiveSchema.shape,
    type: z.literal("host.agent-live"),
  }),
  // The computers list changed — a Runner connected or disconnected, a computer
  // was added, renamed, or removed, or an access policy was written. It names
  // nothing: every client rereads the list, which is where authorization lives.
  z.object({
    ...clientMessageBase,
    type: z.literal("host.machines.changed"),
  }),
  // A plugin was installed, removed, changed version, access or accounts. It
  // names nothing: a client rereads the plugins it shows.
  z.object({
    ...clientMessageBase,
    type: z.literal("host.plugins-changed"),
    ...PluginChangeSchema.shape,
  }),
  // The plugin engine started, stopped or became unavailable. Sent to the
  // owner; a client shows it without rereading anything.
  z.object({
    ...clientMessageBase,
    engine: PluginEngineStateViewSchema,
    type: z.literal("host.plugin-engine"),
  }),
  // A pending Request opened, changed or ended somewhere on this Host. It names
  // nothing: clients reread what waits.

  z.object({
    ...clientMessageBase,
    type: z.literal("host.requests-changed"),
  }),
  z.object({
    ...clientMessageBase,
    type: z.literal("host.personal-remote-access-changed"),
  }),
  // The reader approved or revoked a connected agent, on any device. It names
  // nothing: a client showing the list rereads `connections.list`.
  z.object({
    ...clientMessageBase,
    type: z.literal("host.connections-changed"),
  }),
  // A listed Thread was created or changed what a task list shows of it — its
  // title, status, last reply or failure — somewhere on this Host, or this
  // reader placed a task. It names nothing: every client rereads
  // `tasks.list`.
  z.object({
    ...clientMessageBase,
    type: z.literal("host.tasks-changed"),
  }),
  // The reader's own browser profile gained, lost or retitled history, on any
  // device. Clients holding that profile's history reread `browser.history.get`.
  z.object({
    ...clientMessageBase,
    profileId: BrowserProfileIdSchema,
    type: z.literal("host.browser-history-changed"),
  }),
  // Sent once, to each socket of the person it is for, as it is decided: the
  // Host has already checked their notification preference and read position. Nothing
  // replays it — what it points at stays unread in its Thread.
  z.object({
    ...clientMessageBase,
    notification: NotificationViewSchema,
    type: z.literal("host.notification"),
  }),
  // Delivered only to a viewer who manages the machine. The summary carries who
  // is connected and how much has moved, never a command or a path.
  z.object({
    ...clientMessageBase,
    runnerId: RunnerIdSchema,
    session: ShellSessionSummarySchema,
    type: z.literal("host.machine.access.session.started"),
  }),
  z.object({
    ...clientMessageBase,
    endReason: ShellCloseReasonSchema,
    runnerId: RunnerIdSchema,
    session: ShellSessionSummarySchema,
    type: z.literal("host.machine.access.session.ended"),
  }),
  z.object({
    ...clientMessageBase,
    type: z.literal("host.resync-required"),
    reason: z.enum(["cursor-ahead", "cursor-expired", "slow-consumer", "buffer-overflow"]),
  }),
  z.object({
    ...clientMessageBase,
    type: z.literal("host.pong"),
    nonce: z.string().max(255),
  }),
  /** This socket takes `client.send`. Said first, and only to an app that asked in the URL. */
  z.object({ ...clientMessageBase, type: z.literal("host.sends") }),
  /**
   * The next `count` messages of this socket are the text of one, cut in pieces, with nothing in
   * between. With 0 it only says that this Home does so. Only for an app that asked in the URL.
   */
  z.object({
    ...clientMessageBase,
    type: z.literal("host.parts"),
    count: z.int().min(0).max(1_024),
  }),
  /** The answer HTTP would give to that `client.send`. */
  z.object({
    ...clientMessageBase,
    type: z.literal("host.send.result"),
    id: z.uuid(),
    status: z.int(),
    body: z.string(),
  }),
  z.object({
    ...clientMessageBase,
    type: z.literal("host.error"),
    error: ProtocolErrorViewSchema,
  }),
]);
export type HostToClientMessage = z.infer<typeof HostToClientMessageSchema>;

function collectFieldNames(value: unknown, names: Set<string>, seen: Set<unknown>): void {
  if (Array.isArray(value)) {
    for (const item of value) collectFieldNames(item, names, seen);
    return;
  }
  if (!(value instanceof z.core.$ZodType) || seen.has(value)) return;
  seen.add(value);
  const def = (value as z.core.$ZodTypes)._zod.def;
  if (def.type === "object") {
    for (const [name, field] of Object.entries(def.shape)) {
      names.add(name);
      collectFieldNames(field, names, seen);
    }
  }
  if (def.type === "lazy") collectFieldNames(def.getter(), names, seen);
  for (const child of Object.values(def)) collectFieldNames(child, names, seen);
}

let realtimeWireFields: ReadonlySet<string> | undefined;

/** Walked on first use: a healthy client never pays for it. */
export function isRealtimeWireField(part: string): boolean {
  if (!realtimeWireFields) {
    const names = new Set<string>();
    for (const schema of [HostToClientMessageSchema, ScopedHostMessageSchema])
      collectFieldNames(schema, names, new Set());
    realtimeWireFields = names;
  }
  return realtimeWireFields.has(part);
}

/** Whether a diagnostic says only what the wire schemas declare, so it is safe to keep. */
export function isRealtimeFrameMetadata(
  record: Pick<RealtimeFrameDiagnostic, "envelopeType" | "issuePaths">,
): boolean {
  return (
    (record.envelopeType === "unknown" || realtimeEnvelopeTypes.has(record.envelopeType)) &&
    record.issuePaths.every(
      (path) =>
        path === "$" ||
        path.split(".").every((part) => part === "[]" || part === "*" || isRealtimeWireField(part)),
    )
  );
}

export const realtimeEnvelopeTypes: ReadonlySet<string> = new Set([
  ...HostToClientMessageSchema.options.map((schema) => schema.shape.type.value),
  ...ScopedHostMessageSchema.options.map((schema) => schema.shape.type.value),
]);
