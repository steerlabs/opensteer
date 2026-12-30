import type { MachineSummary } from "./machines.js";
import { hostApiVersion } from "@opensteer/deployment-authority";
import {
  AgentConnectionIdSchema,
  AssignmentSummarySchema,
  AuthSessionIdSchema,
  DeploymentIdSchema,
  EnvironmentIdSchema,
  ExecutionNodeIdSchema,
  HarnessInstanceIdSchema,
  IconNameSchema,
  MarkColorSchema,
  MessageExecutionViewSchema,
  MessageIdSchema,
  RequestIdSchema,
  RunAttemptIdSchema,
  RunIdSchema,
  RunRetryViewSchema,
  RunStatusSchema,
  RunStartHoldReasonSchema,
  TaskOrderKeySchema,
  TaskGroupIdSchema,
  TaskPurposeSchema,
  TaskWorkSchema,
  ThreadFolderSchema,
  ThreadIdSchema,
  ThreadLimitRecoveryViewSchema,
  ThreadStatusSchema,
  ThreadDoneReasonSchema,
  ThreadViewSchema,
  UserIdSchema,
} from "@opensteer/core";
import { z } from "zod";
import { VoiceSessionIdSchema } from "./voice.js";
import { ScreenSchema, WorkspaceResultSchema } from "./workspace.js";
import {
  AuthenticatedUserViewSchema,
  PersonalCapabilitiesViewSchema,
  PersonalSessionSurfaceSchema,
} from "./bootstrap.js";
import { WaitingInputViewSchema } from "./personal-input-queue.js";
import { TaskListSchema } from "./task-list.js";
import {
  InstalledResourceRevisionsSchema,
  PersonalResourceInterestsSchema,
  PersonalRevisionSchema,
} from "./resources.js";
import {
  TranscriptItemIdSchema,
  TranscriptItemSchema,
  TranscriptOrderCursorViewSchema,
  TranscriptPlaceSchema,
} from "./transcript.js";

/** The app's build version. The attach frame carries the version negotiated with its Home. */
export const scopedPersonalApiVersion = hostApiVersion;
export const personalClientFrameMaxBytes = 32 * 1024;
/**
 * An app asks in its socket's URL whether this Home takes messages on it, and a Home that does says
 * `host.sends`. One from before says nothing, and the app goes on over HTTP.
 */
export const socketSendsParameter = "opensteer_sends";
/**
 * An app asks in its socket's URL for large messages in parts, and a Home that does so says
 * `host.parts` with a count of 0. A browser tells a page nothing of a message until all of it is
 * here, so on a weak line a large one is many seconds of silence. Each part is a sign of life.
 */
export const socketPartsParameter = "opensteer_parts";
/** The characters in one part: half a second at 300 kbit/s. */
export const socketPartLength = 16 * 1024;
/** The same where the socket compresses the message, which a small part would undo. */
export const socketCompressedPartLength = 64 * 1024;
export const personalChangesFrameMaxBytes = 512 * 1024;
export const personalLiveFrameMaxBytes = 16 * 1024;
export const personalShellFrameMaxBytes = 128 * 1024;
export const personalDetailFrameMaxBytes = 1024 * 1024;
export const personalControlFrameMaxBytes = 4 * 1024;
/** Flow-control credit budgets shared by PersonalSyncSocket and the WebSocket transport. */
export const personalScopeBudget = 2 * 1024 * 1024;
export const personalSocketBudget = 4 * 1024 * 1024;
/** The most streams one live reset names; any other open stream is named again when it next changes. */
export const personalLiveResetMaxStreams = 16;

/** A frame's encoded size limit; senders and receivers measure the encoded bytes against it. */
export function personalHostFrameMaxBytes(frame: {
  readonly type: ScopedHostMessage["type"];
  readonly scope?: PersonalScope;
}): number {
  switch (frame.type) {
    case "host.snapshot":
      return frame.scope?.kind === "shell"
        ? personalShellFrameMaxBytes
        : personalDetailFrameMaxBytes;
    case "host.changes":
      return personalChangesFrameMaxBytes;
    case "host.live":
    case "host.text":
    case "host.live-reset":
      return personalLiveFrameMaxBytes;
    default:
      return personalControlFrameMaxBytes;
  }
}
export const PersonalScopeSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("shell") }),
  z.strictObject({ kind: z.literal("thread"), threadId: ThreadIdSchema }),
  z.strictObject({
    kind: z.literal("node"),
    threadId: ThreadIdSchema,
    nodeId: ExecutionNodeIdSchema,
  }),
]);
const detailScope = z.discriminatedUnion(
  "kind",
  PersonalScopeSchema.options.slice(1) as [
    (typeof PersonalScopeSchema.options)[1],
    (typeof PersonalScopeSchema.options)[2],
  ],
);
export const PersonalSubscriptionIdSchema = z.enum([
  "shell",
  "detail:0",
  "detail:1",
  "detail:2",
  "detail:3",
]);
const detailId = PersonalSubscriptionIdSchema.exclude(["shell"]);
const address = {
  subscriptionId: PersonalSubscriptionIdSchema,
  generation: z.int().positive(),
};
const scopeKey = z.union([
  z.literal("shell"),
  z.templateLiteral(["thread:", z.string().min(1).max(255)]),
  z.templateLiteral(["node:", z.string().min(1).max(255)]),
]);
export const PersonalResumeCursorSchema = z.strictObject({
  deploymentId: DeploymentIdSchema,
  epoch: z.uuid(),
  viewerId: UserIdSchema,
  scopeKey,
  afterSequence: PersonalRevisionSchema,
});

const detailSubscription = z.strictObject({
  ...address,
  subscriptionId: detailId,
  scope: detailScope,
  cursor: PersonalResumeCursorSchema.optional(),
  anchorItemId: TranscriptItemIdSchema.optional(),
  acceptDeferredWork: z.boolean().optional(),
});

export const ScopedClientMessageSchema = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("client.attach"),
    apiVersion: z.int().positive(),
    expectedSessionId: AuthSessionIdSchema.optional(),
    generation: address.generation,
    cursor: PersonalResumeCursorSchema.optional(),
    interests: PersonalResourceInterestsSchema,
    installed: InstalledResourceRevisionsSchema,
    selected: detailSubscription.extend({ scope: PersonalScopeSchema.options[1] }).optional(),
    notificationsOnly: z.literal(true).optional(),
  }),
  z
    .strictObject({
      type: z.literal("client.subscribe"),
      ...address,
      scope: PersonalScopeSchema,
      cursor: PersonalResumeCursorSchema.optional(),
      anchorItemId: TranscriptItemIdSchema.optional(),
      acceptDeferredWork: z.boolean().optional(),
    })
    .refine((value) => (value.subscriptionId === "shell") === (value.scope.kind === "shell")),
  z.strictObject({ type: z.literal("client.unsubscribe"), ...address }),
  z.strictObject({
    type: z.literal("client.ack"),
    ...address,
    throughSequence: PersonalRevisionSchema,
  }),
  z.strictObject({
    type: z.literal("client.resources.watch"),
    ...address,
    subscriptionId: z.literal("shell"),
    interests: PersonalResourceInterestsSchema,
    installed: InstalledResourceRevisionsSchema,
  }),
  z.strictObject({
    type: z.literal("client.live.resync"),
    ...address,
    subscriptionId: detailId,
    runId: RunIdSchema,
    streamIds: z.array(z.string().min(1).max(600)).min(1).max(16),
  }),
  /**
   * Where the reader is: a later repair snapshot of this detail centres on this item, or on the
   * latest messages when it is absent. Sends nothing back.
   */
  z.strictObject({
    type: z.literal("client.anchor"),
    ...address,
    subscriptionId: detailId,
    anchorItemId: TranscriptItemIdSchema.optional(),
  }),
  /**
   * What this socket answers `host.workspace` for, whole each time: the live call it holds and,
   * by screens-v1, its window. It dies with the socket and is told again on reconnect.
   */
  z.strictObject({
    type: z.literal("client.workspace"),
    sessionId: VoiceSessionIdSchema.nullable(),
    screen: ScreenSchema.optional(),
  }),
  z.strictObject({
    type: z.literal("client.workspace.result"),
    id: z.uuid(),
    result: WorkspaceResultSchema,
  }),
  /**
   * One command of the person's on the live socket, answered by `host.send.result`. It is the call
   * `commands.dispatch` with the headers that call would carry, and passes the same door.
   */
  z.strictObject({
    type: z.literal("client.send"),
    id: z.uuid(),
    command: z.looseObject({
      type: z.enum([
        "thread.start",
        "thread.sendMessage",
        "run.interrupt",
        "thread.stop",
        "node.stop",
      ]),
    }),
    expectedSessionId: AuthSessionIdSchema.optional(),
    presence: z
      .string()
      .max(16 * 1024)
      .optional(),
  }),
  z.strictObject({ type: z.literal("client.ping"), nonce: z.string().min(1).max(256) }),
]);

export const TaskWorkViewSchema = z.object({
  ...TaskWorkSchema.shape,
  /** A phase a later Home adds reads as none, so the row and its counts still parse. */
  phase: TaskWorkSchema.shape.phase.catch("none"),
  tasks: z.object(TaskWorkSchema.shape.tasks.shape),
});

/**
 * One task row in the personal shell snapshot and live change feed: everything a task list,
 * search or mark resolver draws without opening the task's detail scope.
 */
export const PersonalShellTaskSchema = z.object({
  /** A task's connection lineage, for the person's own task views. */
  originConnectionId: AgentConnectionIdSchema.optional(),
  id: ThreadIdSchema,
  title: z.string().max(240),
  /** The task's symbol, or null while unnamed. Absent from older Hosts and pre-mark changes. */
  icon: IconNameSchema.nullable().optional(),
  /** The task's own colour, fixed at creation. Absent from older Hosts and pre-mark changes. */
  color: MarkColorSchema.nullable().optional().catch(undefined),
  /** Optional working folder for this task. Absent from older Hosts. */
  folder: ThreadFolderSchema.nullable().optional().catch(null),
  /** In its person's Pinned list. Absent from older Homes, whose lists have no Pinned. */
  pinned: z.boolean().optional().catch(undefined),
  /**
   * Where it stands in its list (`compareTaskPlace`). Absent from older Homes, whose lists stand
   * newest asked first (`taskOrderKeyAt(askedAt)`).
   */
  orderKey: TaskOrderKeySchema.optional().catch(undefined),
  /** Its person's group, or null in none. Absent from Homes without `task-groups-v1`. */
  groupId: TaskGroupIdSchema.nullable().optional().catch(undefined),
  /** The person talks with it as with someone they text. Absent from Homes without `chat-tasks-v1`. */
  chat: z.boolean().optional().catch(undefined),
  revision: PersonalRevisionSchema,
  status: ThreadStatusSchema,
  inputQueuePaused: z.boolean().optional(),
  purpose: TaskPurposeSchema,
  askedAt: z.iso.datetime(),
  doneAt: z.iso.datetime().nullable(),
  /** `quiet` when the task moved to Done by itself rather than by a person or its agent. */
  doneReason: ThreadDoneReasonSchema.nullable(),
  pendingRequestCount: z.int().nonnegative(),
  lastReplyPreview: z.string().max(1120).nullable(),
  failureCode: z.string().max(255).nullable().optional(),
  failureProviderCode: z.string().min(1).max(160).nullable().optional(),
  failurePreview: z.string().max(1120).nullable(),
  usageLimitResetAt: z.iso.datetime().nullable().optional(),
  limitRecovery: ThreadLimitRecoveryViewSchema.nullable().optional().catch(null),
  latestRunCompletedAt: z.iso.datetime().nullable(),
  markedUnreadAt: z.iso.datetime().nullable().optional(),
  snoozedUntil: z.iso.datetime().nullable().optional(),
  latestDirectMessageAt: z.iso.datetime().nullable().optional(),
  /** Where it runs and on which account: a task list says when that account is getting ready. */
  environmentId: EnvironmentIdSchema,
  harnessInstanceId: HarnessInstanceIdSchema,
  /** A Run waits to start and none is executing. */
  runQueued: z.boolean(),
  /**
   * The person waits for the Run under way: they wrote in it, or answered it. False while a task
   * works on its own, or on what a reply left running. Absent from Homes without `chat-tasks-v1`.
   */
  personWaiting: z.boolean().optional().catch(undefined),
  queuedForAgent: z.string().min(1).max(120).optional().catch(undefined),
  /** Newest non-maintenance Run after rewind. Older Homes omit it. */
  latestRunStatus: RunStatusSchema.nullable().optional().catch(undefined),
  /** Why a queued Run is being held back from starting on its device. */
  runStartHoldReason: RunStartHoldReasonSchema.nullable().optional(),
  /** Active provider retry on the earliest executing Run, when retrying. */
  retry: RunRetryViewSchema.nullable().optional(),
  /**
   * What its work is doing beyond `status` (`TaskWork`): a turn ended with work still running,
   * child tasks still working. Derived by the Home whenever the row is read or published, so the
   * Home republishes the row at the same `revision` when only this changes: a reader takes this
   * field from the newest row it received, even at an equal revision. Absent means idle.
   */
  work: TaskWorkViewSchema.optional(),
});
export type PersonalShellTask = z.infer<typeof PersonalShellTaskSchema>;
/** A task row plus the full Thread detail view, return hint included. */
export const PersonalDetailThreadSchema = PersonalShellTaskSchema.extend({
  thread: ThreadViewSchema,
  /** The chat or connected agent that started this task has ended, so it takes no new messages. */
  endedOrigin: z.enum(["chat", "agent"]).nullable().optional(),
  /**
   * What a message sent now without a pick would run on, when that is not the task's own choice:
   * the last pick waiting ahead of it, one whose Run has not started included.
   */
  nextExecution: MessageExecutionViewSchema.nullable().optional(),
  forkedFrom: z
    .object({
      threadId: ThreadIdSchema,
      title: z.string(),
      messageId: MessageIdSchema.optional(),
      copyMessageId: MessageIdSchema.optional(),
      chatOnly: z.string().max(240).optional(),
    })
    .optional(),
  /** What the task left running after its replies. Absent when nothing runs. */
  backgroundWork: z
    .object({
      items: z.array(
        z.object({
          id: z.string(),
          kind: z.enum(["command", "scheduled", "monitor"]).catch("command"),
          label: z.string(),
        }),
      ),
      /** The person or Done ordered an end, which its computer has not confirmed. */
      stopping: z.boolean().optional(),
    })
    .optional()
    .catch(undefined),
  /** The agent's own to-do list as it stands; the newest one it wrote. */
  taskList: TaskListSchema.optional().catch(undefined),
  /** How full the conversation its engine holds is, as last measured. Absent until measured. */
  context: z
    .object({
      usedTokens: z.number().int().nonnegative(),
      /** The most it can hold, when the engine says. */
      windowTokens: z.number().int().positive().optional(),
    })
    .optional()
    .catch(undefined),
});
const visit = z.object({
  threadId: ThreadIdSchema,
  lastVisitedAt: z.iso.datetime(),
  revision: PersonalRevisionSchema,
});
/** A row of the Needs you list, which no app draws any more. Kept for how released apps read a shell. */
const attention = z.object({
  id: z.string().min(1).max(600),
  kind: z.literal("request"),
  threadId: ThreadIdSchema.nullable(),
  revision: PersonalRevisionSchema,
  title: z.string().max(240),
  preview: z.string().max(500).optional(),
});
export const PersonalRequestSummarySchema = z.object({
  id: RequestIdSchema,
  revision: PersonalRevisionSchema,
  status: z.string().max(80),
  kind: z.string().max(80),
  title: z.string().max(240),
  threadId: ThreadIdSchema,
});
export const personalInputQueueMaxEntries = 100;
const queue = z.object({
  revision: PersonalRevisionSchema,
  runs: z
    .array(
      z.object({
        id: RunIdSchema,
        revision: PersonalRevisionSchema,
        status: z.string().max(80),
        finishing: z.boolean(),
        startHoldReason: RunStartHoldReasonSchema.nullable().optional(),
        createdAt: z.iso.datetime().optional(),
        runOrdinal: z.int().nonnegative().optional(),
        /** Where the Run is now (its latest place), as of this row's revision. */
        place: z.object(TranscriptPlaceSchema.shape).nullable().optional(),
      }),
    )
    .max(2),
  paused: z.boolean(),
  /** The Run a waiting message can be steered into now. */
  steerRunId: RunIdSchema.nullable(),
  /** Every waiting message in queue order; `queue-entry` rows carry their values. */
  inputs: z.array(MessageIdSchema).max(personalInputQueueMaxEntries),
});
const nodeSubject = TranscriptItemSchema.refine(
  (item) => item.kind === "node" && item.node !== undefined,
);
export const PersonalDetailSnapshotSchema = z.object({
  thread: PersonalDetailThreadSchema,
  nodeSubject: nodeSubject.optional(),
  queue: queue.optional(),
  /** Values for `queue.inputs`, oldest first, while they fit the frame. */
  inputQueue: z.array(WaitingInputViewSchema).max(personalInputQueueMaxEntries).optional(),
  /** False when `inputQueue` stops short of `queue.inputs`; read the rest with `thread.inputQueue.get`. */
  inputQueueComplete: z.boolean().optional(),
  items: z.array(TranscriptItemSchema).max(50),
  /** The Run cards of the Runs `items` belong to that `items` does not hold (see the page's). */
  runs: z.array(TranscriptItemSchema).max(50).optional(),
  pendingRequests: z.array(PersonalRequestSummarySchema).max(20),
  activeItems: z.array(TranscriptItemSchema).max(20),
  nextBefore: TranscriptOrderCursorViewSchema.nullable(),
  nextAfter: TranscriptOrderCursorViewSchema.nullable().optional(),
  anchorItemId: TranscriptItemIdSchema.nullable().optional(),
  overlayCursors: z
    .object({
      requests: z.string().max(4096).optional(),
      tools: z.string().max(4096).optional(),
      nodes: z.string().max(4096).optional(),
    })
    .optional(),
});
const counts = z.object({
  pendingRequestCount: z.int().nonnegative(),
  /**
   * The commit that last changed the set of pending Requests or anything `requests.list` shows
   * for one (a Request opening, updating, resolving, cancelling or expiring, device access
   * included; its asker's name or place; the title or listing of a task it sits in). Equal to the
   * `pendingRequestsRevision` of a `requests.list` page read at or after that commit.
   */
  pendingRequestsRevision: PersonalRevisionSchema,
  /** `pendingRequestCount` by the name released apps read. */
  needsYouCount: z.int().nonnegative(),
  unreadTaskCount: z.int().nonnegative(),
});
/**
 * Why this Opensteer is or is not starting work on its main computer, and its move.
 * A Home on its own server reports this only while waiting for Resume after a restore.
 * `waiting-to-confirm`: it could not reach the account for too long and starts nothing until it
 * does; `moving`: it is moving to another computer; `moved`: it now runs on another computer.
 * `change.step` is `stopping` once the person stopped the move and until the Account confirms.
 * `change.step` `backing-up` is the copy being written on this computer, where the other computer
 * copies it from.
 */
const MoveDeviceSchema = z.object({
  deviceId: z.string().min(1).max(255),
  state: z.enum(["ready", "update", "asleep", "away"]),
});

/** The Home previews its own devices. Also used to read Homes predating this preview field. */
export function mainComputerDevices(
  machines: readonly MachineSummary[],
): z.infer<typeof MoveDeviceSchema>[] {
  const devices: z.infer<typeof MoveDeviceSchema>[] = [];
  for (const machine of machines) {
    const platform = machine.device?.platform;
    if (
      machine.kind !== "computer" ||
      machine.ownership === "deployment" ||
      machine.phoneDisplay ||
      (platform !== "macos" && platform !== "windows" && platform !== "linux")
    )
      continue;
    const { status } = machine;
    const state =
      status === "online"
        ? "ready"
        : status === "needs-update" || status === "updating" || status === "update-pending"
          ? "update"
          : status === "offline" && machine.asleepSince
            ? "asleep"
            : "away";
    devices.push({ deviceId: machine.id, state });
  }
  return devices;
}

/** What moves along when the main computer changes, and what stays on it. */
export const FollowingWorkSchema = z.object({
  devices: z.array(MoveDeviceSchema).optional(),
  tasks: z.int().nonnegative(),
  automations: z.int().nonnegative(),
  staying: z.object({
    tasks: z.int().nonnegative(),
    automations: z.int().nonnegative(),
    /** A few of the folders outside Agent home that keep them there. */
    folders: z.array(z.string().max(4_096)).max(5),
  }),
});
export type FollowingWork = z.infer<typeof FollowingWorkSchema>;

export const MainComputerStatusSchema = z.object({
  state: z.enum(["ok", "waiting-to-confirm", "moving", "moved"]),
  /** Only a fresh owner confirmation for this restore can release its pause. */
  restoreId: z.string().uuid().optional(),
  /** The restored copy’s time, retained after Resume. Older Homes estimate it only while paused. */
  restoredFrom: z.iso.datetime().optional(),
  /**
   * Waiting because the account refused this computer's date and time: the person should check
   * them. Only with `waiting-to-confirm`; absent otherwise and from older Homes.
   */
  clockWrong: z.boolean().optional(),
  /**
   * Waiting because this Opensteer was started again on a copy of this computer, which now runs
   * it; it continues here only once started here again. Only with `waiting-to-confirm`.
   */
  startedElsewhere: z.boolean().optional(),
  /** Always null and false: kept so older apps still parse. */
  lastBackupAt: z.iso.datetime().nullable(),
  backingUp: z.boolean(),
  change: z
    .discriminatedUnion("step", [
      z.object({ step: z.literal("preparing") }),
      z.object({
        step: z.literal("backing-up"),
        fraction: z.number().min(0).max(1),
        /** The files travel first while agents go on working; absent once they pause. */
        whileWorking: z.literal(true).optional(),
        /** About how many minutes the files still take; only while that is measured. */
        minutesLeft: z.int().positive().optional(),
        /** The other Mac asks for no file, or no longer: its person has to look at it. */
        waitsForTarget: z.literal(true).optional(),
      }),
      z.object({ step: z.literal("waiting-for-other-computer") }),
      /** Stopped by the person; it stays here once the Account confirms. */
      z.object({ step: z.literal("stopping") }),
    ])
    .nullable(),
  /**
   * When the switch in `change`, or the copying to `waitingCloudComputer`, began: its name, which
   * Stop sends back. Absent without one, and from older Homes.
   */
  startedAt: z.iso.datetime().optional(),
  /** How long work has been paused here, measured by the Home. Absent from older Homes. */
  pausedForMs: z.int().nonnegative().optional().catch(undefined),
  /**
   * How long agents pause in a switch, by the size of what is packed then: about a minute, or a few
   * minutes. Absent once it moved, and from older Homes.
   */
  pause: z.enum(["minute", "minutes"]).optional(),
  /**
   * Where Opensteer is moving, or moved, to: a Mac by its name, or a Cloud Computer. Null when it
   * isn't moving or the Home no longer knows; absent from older Homes.
   */
  target: z
    .discriminatedUnion("kind", [
      z.object({ kind: z.literal("mac"), name: z.string().min(1).max(120) }),
      z.object({ kind: z.literal("cloud-computer") }),
    ])
    .nullable()
    .optional(),
  /**
   * A Cloud Computer of the account is ready and waits for this Opensteer. Nothing moves until the
   * person starts it; `notNow` once they answered so, or stopped the move. `copied` is how much of
   * the files is there already, 1 once all are; absent while none go ahead, and from older Homes.
   */
  waitingCloudComputer: z
    .object({
      computerId: z.string().min(1).max(200),
      notNow: z.boolean(),
      copied: z.number().min(0).max(1).optional(),
      waitingFor: z.enum(["battery", "network"]).optional(),
    })
    .optional(),
  /**
   * The last move ended by itself and Opensteer stayed here: why, until another one starts. Absent
   * after a move the person stopped, and from older Homes.
   */
  stayed: z
    .object({
      reason: z.enum(["disk-full", "write-failed", "archive-refused"]),
      at: z.iso.datetime(),
      /** The Cloud Computer said that its Opensteer is older than this one's data. */
      cloudComputerIsOlder: z.literal(true).optional(),
      /** The other computer asked for nothing for a day. */
      targetSilent: z.literal(true).optional(),
      /** The other computer is no device of this Opensteer any more: signed out, or removed. */
      targetGone: z.literal(true).optional(),
      /**
       * Two files or folders, by their paths in Agent home, whose names are one name on the other
       * computer's disk, as `Notes.md` and `notes.md` are on most Macs: one has to be renamed.
       */
      sameName: z.tuple([z.string().max(4_500), z.string().max(4_500)]).optional(),
    })
    .optional(),
});
export type MainComputerStatus = z.infer<typeof MainComputerStatusSchema>;

export const personalShellSettledTasks = 25;
export const personalShellMaxTasks = 256;
export const PersonalShellSnapshotSchema = z.object({
  deploymentId: DeploymentIdSchema,
  viewerId: UserIdSchema,
  epoch: z.uuid(),
  tasks: z.array(PersonalShellTaskSchema).max(personalShellMaxTasks),
  visits: z.array(visit).max(256),
  /** Always empty. */
  attention: z.array(attention).max(200),
  attentionHasMore: z.boolean(),
  counts,
  session: z
    .object({
      sessionId: AuthSessionIdSchema,
      user: AuthenticatedUserViewSchema,
      /** The signed-in person's relation to this Home, from the session. Absent from older Homes. */
      role: z.enum(["owner", "member"]).optional(),
      sessionSurface: PersonalSessionSurfaceSchema,
      can: PersonalCapabilitiesViewSchema,
    })
    .optional(),
  /** Running and waiting tasks, newest first; `activeNextBefore` pages any rest (`tasks.page` active). */
  activeTaskIds: z.array(ThreadIdSchema).max(200),
  activeNextBefore: z.string().max(4096).nullable(),
  /** The newest settled open tasks; `nextBefore` pages the rest with `tasks.page`. */
  recentTaskIds: z.array(ThreadIdSchema).max(personalShellSettledTasks),
  nextBefore: z.string().max(4096).nullable(),
  /** Settled tasks in groups beyond the initial list. Older Homes only have the ordinary cursor. */
  groupedNextBefore: z.string().max(4096).nullable().optional(),
  /** Show more continues past the group members already listed. */
  ungroupedNextBefore: z.string().max(4096).nullable().optional(),
  /** Bounded counts: each window counts at most 10,000 (draw more as "10,000+"). */
  taskCounts: z.object({ active: z.int().nonnegative(), open: z.int().nonnegative() }),
  /**
   * Absent on a Home without an Opensteer account, and from older Homes. A `main-computer` row
   * replaces it whole.
   */
  mainComputer: MainComputerStatusSchema.optional(),
});

export const PersonalNetworkShellSnapshotSchema = PersonalShellSnapshotSchema.extend({
  session: PersonalShellSnapshotSchema.shape.session.unwrap(),
}).refine(({ session, viewerId }) => session.user.id === viewerId);

const change = {
  sequence: PersonalRevisionSchema,
  ordinal: z.int().min(0).max(127),
  entityId: z.string().min(1).max(600),
};
export const personalShellEntityKinds = ["task", "visit", "attention", "main-computer"] as const;
export const personalDetailEntityKinds = [
  "thread",
  "run-queue",
  "queue-entry",
  "assignment",
  "request",
  "item",
  "node",
] as const;
export const PersonalEntityKindSchema = z.enum([
  ...personalShellEntityKinds,
  ...personalDetailEntityKinds,
]);
type EntityKind = z.infer<typeof PersonalEntityKindSchema>;
function upsert<Kind extends EntityKind, Value extends z.ZodType>(kind: Kind, value: Value) {
  return z.strictObject({
    ...change,
    operation: z.literal("upsert"),
    entityKind: z.literal(kind),
    value,
  });
}

/** One keyed entity's bounded current value, or its removal. */
export const PersonalChangeSchema = z.union([
  z.strictObject({
    ...change,
    operation: z.literal("remove"),
    entityKind: PersonalEntityKindSchema,
  }),
  upsert("task", PersonalShellTaskSchema),
  upsert("visit", visit),
  upsert("attention", attention),
  upsert("main-computer", MainComputerStatusSchema),
  upsert("thread", PersonalDetailThreadSchema),
  upsert("run-queue", queue),
  upsert("queue-entry", WaitingInputViewSchema),
  upsert("assignment", AssignmentSummarySchema),
  upsert("request", PersonalRequestSummarySchema),
  upsert("item", TranscriptItemSchema),
  upsert("node", nodeSubject),
]);

const shellProgress = z.strictObject({ counts });
const durableAddress = {
  ...address,
  scope: PersonalScopeSchema,
  throughSequence: PersonalRevisionSchema,
};
const liveHandle = z.int().positive();
const liveText = {
  text: z.string().max(16 * 1024),
  offset: z.int().nonnegative(),
  totalLength: z.int().nonnegative(),
};
/**
 * More text for a live stream its `host.live` frame named: `h` is that frame's `handle`, `o` the
 * offset of `t` and `n` the total length. With `incomplete` it replaces the text; otherwise it
 * appends. A stream's close is always a full `host.live` frame.
 */
const liveTextFrame = z.strictObject({
  type: z.literal("host.text"),
  h: liveHandle,
  o: z.int().nonnegative(),
  n: z.int().nonnegative(),
  t: z.string().max(16 * 1024),
  incomplete: z.boolean().optional(),
});
export const ScopedHostMessageSchema = z
  .discriminatedUnion("type", [
    z
      .strictObject({
        type: z.literal("host.snapshot"),
        ...durableAddress,
        snapshot: z.union([PersonalShellSnapshotSchema, PersonalDetailSnapshotSchema]),
      })
      .refine((value) => (value.scope.kind === "shell") === "tasks" in value.snapshot),
    z
      .strictObject({
        type: z.literal("host.changes"),
        ...durableAddress,
        fromSequence: PersonalRevisionSchema,
        shellProgress: shellProgress.optional(),
        changes: z.array(PersonalChangeSchema).max(128),
      })
      .refine(
        (frame) =>
          (frame.fromSequence.length < frame.throughSequence.length ||
            (frame.fromSequence.length === frame.throughSequence.length &&
              frame.fromSequence < frame.throughSequence)) &&
          frame.changes.every(
            (row, index) =>
              row.sequence === frame.throughSequence &&
              (index === 0 || row.ordinal > frame.changes[index - 1]!.ordinal),
          ),
      ),
    z.strictObject({
      type: z.literal("host.synchronized"),
      ...durableAddress,
      shellProgress: shellProgress.optional(),
    }),
    z.strictObject({
      type: z.literal("host.removed"),
      ...address,
      scope: detailScope,
      reason: z.literal("unavailable"),
    }),
    z.strictObject({
      type: z.literal("host.resource"),
      ...address,
      subscriptionId: z.literal("shell"),
      /**
       * The current revision of each watched kind that differs from what the client installed.
       * Never empty on a live push; empty on a reply when nothing moved.
       */
      revisions: InstalledResourceRevisionsSchema,
      /**
       * This frame answers the client's `client.attach` or `client.resources.watch`. The Host sends
       * exactly one per attach or watch, with empty `revisions` when nothing moved; every other
       * `host.resource` frame is a live push.
       */
      reply: z.literal(true).optional(),
    }),
    /** Names a live stream on this socket with `handle`; later text for it is `host.text`. */
    z.strictObject({
      type: z.literal("host.live"),
      subscriptionId: detailId,
      generation: address.generation,
      handle: liveHandle,
      scope: detailScope,
      liveBootId: z.uuid(),
      runId: RunIdSchema,
      attemptId: RunAttemptIdSchema,
      bindingGeneration: z.int().positive(),
      streamId: z.string().min(1).max(600),
      itemId: TranscriptItemIdSchema,
      afterSequence: PersonalRevisionSchema,
      item: TranscriptItemSchema.optional(),
      update: z.discriminatedUnion("operation", [
        z.strictObject({ operation: z.literal("append"), ...liveText }),
        z.strictObject({ operation: z.literal("replace"), ...liveText, incomplete: z.boolean() }),
        z.strictObject({ operation: z.literal("close") }),
      ]),
    }),
    liveTextFrame,
    /**
     * This scope's queued live state was dropped. Clear every live stream and provisional item of
     * the scope except those in `open`; each of those is named again by a `host.live` replace. An
     * open stream left out (past the count or the reread budget) is dropped too and comes back,
     * with its whole tail, the next time it changes.
     */
    z.strictObject({
      type: z.literal("host.live-reset"),
      subscriptionId: detailId,
      generation: address.generation,
      scope: detailScope,
      open: z
        .array(z.strictObject({ runId: RunIdSchema, streamId: z.string().min(1).max(600) }))
        .max(personalLiveResetMaxStreams),
    }),
  ])
  .refine((frame) => {
    if (frame.type === "host.resource" || frame.type === "host.text") return true;
    const isShell = frame.scope.kind === "shell";
    if ((frame.subscriptionId === "shell") !== isShell) return false;
    if ("shellProgress" in frame && frame.shellProgress && !isShell) return false;
    if (frame.type === "host.snapshot") {
      if ("tasks" in frame.snapshot) {
        const snapshot = frame.snapshot;
        if (snapshot.session && snapshot.session.user.id !== snapshot.viewerId) return false;
        const ids = new Set(snapshot.tasks.map(({ id }) => id));
        return (
          [...snapshot.recentTaskIds, ...snapshot.activeTaskIds].every((id) => ids.has(id)) &&
          [...snapshot.tasks, ...snapshot.visits].every(({ revision }) =>
            withinCut(revision, frame.throughSequence),
          )
        );
      }
      if (frame.scope.kind === "shell") return false;
      const snapshot = frame.snapshot;
      const scope = frame.scope;
      const queued = new Set(snapshot.queue?.inputs);
      return (
        snapshot.thread.id === scope.threadId &&
        snapshot.thread.thread.id === scope.threadId &&
        [
          snapshot.thread.revision,
          snapshot.queue?.revision ?? "0",
          ...(snapshot.queue?.runs.map(({ revision }) => revision) ?? []),
        ].every((revision) => withinCut(revision, frame.throughSequence)) &&
        (!snapshot.inputQueue ||
          (scope.kind === "thread" &&
            snapshot.inputQueue.every((entry) => queued.has(entry.message.id)))) &&
        (!snapshot.nodeSubject ||
          (scope.kind === "node" &&
            snapshot.nodeSubject.kind === "node" &&
            snapshot.nodeSubject.executionNodeId === scope.nodeId &&
            withinCut(snapshot.nodeSubject.revision, frame.throughSequence))) &&
        [...snapshot.items, ...snapshot.activeItems].every(
          (item) =>
            item.nodeId === (scope.kind === "node" ? scope.nodeId : null) &&
            withinCut(item.revision, frame.throughSequence),
        ) &&
        snapshot.pendingRequests.every(
          (request) =>
            request.threadId === scope.threadId &&
            withinCut(request.revision, frame.throughSequence),
        )
      );
    }
    if (frame.type === "host.live" && frame.item) {
      return (
        frame.update.operation !== "close" &&
        frame.item.id === frame.itemId &&
        frame.item.runId === frame.runId &&
        frame.item.attemptId === frame.attemptId &&
        frame.item.nodeId === (frame.scope.kind === "node" ? frame.scope.nodeId : null)
      );
    }
    if (frame.type !== "host.changes") return true;
    return frame.changes.every((row) =>
      personalChangeFitsScope(frame.scope, row, frame.throughSequence),
    );
  });

const readable = (schema: z.ZodType, list: unknown) =>
  Array.isArray(list) ? list.filter((entry) => schema.safeParse(entry).success) : list;

const rowAddress = z.object({ ...change, operation: z.string(), entityKind: z.string() });

/**
 * A commit's rows as this build can read them, or undefined when the commit cannot be trusted.
 * Every row's sequence and order is checked first, readable or not. A value it cannot read, of a
 * kind it knows, is that entity's removal: absent here exactly as it would be from the next
 * snapshot. A kind it does not know is left out. The scope's own task must read.
 */
function readableChanges(rows: readonly unknown[], through: unknown): unknown[] | undefined {
  const kept: unknown[] = [];
  let last = -1;
  for (const row of rows) {
    const at = rowAddress.safeParse(row);
    if (!at.success || at.data.sequence !== through || at.data.ordinal <= last) return undefined;
    last = at.data.ordinal;
    const { operation, entityKind, ...address } = at.data;
    const known = PersonalEntityKindSchema.safeParse(entityKind);
    if (PersonalChangeSchema.safeParse(row).success) kept.push(row);
    else if (known.success && known.data === "thread") return undefined;
    else if (known.success && operation === "upsert")
      kept.push({ ...address, operation: "remove", entityKind: known.data });
  }
  return kept;
}

/** `input` without the rows and items this build has no shape for. */
function withoutUnreadable(input: unknown): unknown {
  if (typeof input !== "object" || input === null) return input;
  const frame = input as Record<string, unknown>;
  if (frame.type === "host.changes") {
    const changes =
      Array.isArray(frame.changes) && readableChanges(frame.changes, frame.throughSequence);
    return changes ? { ...frame, changes } : input;
  }
  if (
    frame.type === "host.live" &&
    !TranscriptItemSchema.optional().safeParse(frame.item).success
  ) {
    // The stream's text still arrives; only the item it would have drawn is left out.
    const { item: _item, ...rest } = frame;
    return rest;
  }
  if (frame.type !== "host.snapshot" || typeof frame.snapshot !== "object" || !frame.snapshot)
    return input;
  const snapshot = frame.snapshot as Record<string, unknown>;
  const kept = (lists: Readonly<Record<string, z.ZodType>>) =>
    Object.fromEntries(
      Object.entries(lists)
        .filter(([name]) => name in snapshot)
        .map(([name, schema]) => [name, readable(schema, snapshot[name])]),
    );
  if (!("tasks" in snapshot))
    return {
      ...frame,
      snapshot: {
        ...snapshot,
        ...kept({
          items: TranscriptItemSchema,
          runs: TranscriptItemSchema,
          activeItems: TranscriptItemSchema,
          pendingRequests: PersonalRequestSummarySchema,
          inputQueue: WaitingInputViewSchema,
        }),
      },
    };
  const lists = kept({ tasks: PersonalShellTaskSchema, visits: visit, attention });
  const tasks = new Set(
    Array.isArray(lists.tasks) ? lists.tasks.map((task: { id?: unknown }) => task.id) : [],
  );
  // The windows name tasks by ID, and every ID they name must be a task the frame carries.
  const named = (ids: unknown) => (Array.isArray(ids) ? ids.filter((id) => tasks.has(id)) : ids);
  return {
    ...frame,
    snapshot: {
      ...snapshot,
      ...lists,
      recentTaskIds: named(snapshot.recentTaskIds),
      activeTaskIds: named(snapshot.activeTaskIds),
      mainComputer: MainComputerStatusSchema.safeParse(snapshot.mainComputer).data,
    },
  };
}

/**
 * A frame as an app reads it. A Home newer than the app may send a row, a task or a transcript
 * item whose shape this build does not have: a new kind, or a new value of something it knows.
 * That one thing is absent from what the app holds until the app updates, and the rest of the
 * frame applies, so its sequence is acknowledged and the session stays. Everything a frame and
 * its rows are addressed and ordered by must still read, and so must a detail scope's own task.
 * Writers use `ScopedHostMessageSchema`, which leaves nothing out.
 */
export function readScopedHostMessage(input: unknown) {
  const whole = ScopedHostMessageSchema.safeParse(input);
  return whole.success ? whole : ScopedHostMessageSchema.safeParse(withoutUnreadable(input));
}

/** Whether a change may appear in a scope's feed at a cut. */
export function personalChangeFitsScope(
  scope: PersonalScope,
  row: PersonalChange,
  through: string,
): boolean {
  const shellEntity = (personalShellEntityKinds as readonly string[]).includes(row.entityKind);
  if (shellEntity !== (scope.kind === "shell")) return false;
  if (row.operation === "remove") return true;
  if (scope.kind === "shell") {
    switch (row.entityKind) {
      case "task":
        return row.entityId === row.value.id && withinCut(row.value.revision, through);
      case "visit":
        return row.entityId === row.value.threadId && withinCut(row.value.revision, through);
      case "attention":
      case "main-computer":
        return true;
      default:
        return false;
    }
  }
  switch (row.entityKind) {
    case "thread":
      return (
        scope.threadId === row.entityId &&
        row.value.id === row.entityId &&
        row.value.thread.id === row.entityId &&
        withinCut(row.value.revision, through)
      );
    case "run-queue":
      return (
        scope.kind === "thread" &&
        row.entityId === scope.threadId &&
        withinCut(row.value.revision, through) &&
        row.value.runs.every(({ revision }) => withinCut(revision, row.value.revision))
      );
    case "queue-entry":
      return scope.kind === "thread" && row.entityId === row.value.message.id;
    case "assignment":
      return (
        scope.kind === "thread" &&
        row.entityId === row.value.id &&
        row.value.parentThreadId === scope.threadId
      );
    case "request":
      return (
        row.entityId === row.value.id &&
        row.value.threadId === scope.threadId &&
        withinCut(row.value.revision, through)
      );
    case "item":
      return (
        row.entityId === row.value.id &&
        row.value.nodeId === (scope.kind === "node" ? scope.nodeId : null) &&
        withinCut(row.value.revision, through)
      );
    case "node":
      return (
        scope.kind === "node" &&
        row.entityId === scope.nodeId &&
        row.value.kind === "node" &&
        row.value.executionNodeId === scope.nodeId &&
        withinCut(row.value.revision, through)
      );
    default:
      return false;
  }
}

function withinCut(revision: string, through: string) {
  return (
    revision.length < through.length || (revision.length === through.length && revision <= through)
  );
}

export type PersonalScope = z.infer<typeof PersonalScopeSchema>;
export type PersonalResumeCursor = z.infer<typeof PersonalResumeCursorSchema>;
export type PersonalChange = z.infer<typeof PersonalChangeSchema>;
export type ScopedHostMessage = z.infer<typeof ScopedHostMessageSchema>;
export type ScopedClientMessage = z.infer<typeof ScopedClientMessageSchema>;

export type PersonalSubscriptionId = z.infer<typeof PersonalSubscriptionIdSchema>;
