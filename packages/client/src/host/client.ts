import type { WorkspaceRequest, WorkspaceResult, PluginChange } from "@opensteer/protocol";
import type { ClientScope } from "../connections/connection-controller.js";
import { failureProvenance } from "../connections/operation-error.js";
import type { AnswerRevision, ClientCommandInput } from "./device-commands.js";
import type { IphoneScreenAttachInput } from "./device-commands.js";
import type { TabsClient } from "./tabs-contract.js";
import type { AgentAccessNotice, AgentConnectionId, AnsweredQuestion } from "@opensteer/core";
import type {
  GivenByCompany,
  HostBootstrapHarness,
  PluginEngineStateView,
} from "@opensteer/protocol";
import type { DesktopUpdates } from "../connections/desktop-updates-contract.js";
import type { ChannelAccount, IntegrationConnection } from "@opensteer/channel-core";
import type {
  ArtifactContentPart,
  AssignmentSummary,
  AssignmentView,
  Attachment,
  AuthSessionId,
  AuthenticatedUser,
  BrowserPageContentPart,
  ComputerAppContentPart,
  ContentPart,
  DelegationDelivery,
  DelegationOutcome,
  DeploymentShape,
  ExecutionEnvironmentKind,
  ExecutionPreferences,
  HarnessAccentColor,
  IdentityConfig,
  IntegrationCallSubject,
  MarkColor,
  MessageAuthor,
  MessageEdit,
  MessageKind,
  MessageQuote,
  MessageRevisionView,
  ModelSelection,
  NotificationView,
  PhoneContentPart,
  ProviderContinuationIdentity,
  Request,
  RequestResponse,
  Run,
  RunFailure,
  RunUsage,
  Thread,
  ThreadAccessMode,
  ThreadDoneReason,
  QuietTaskDays,
  PersonName,
  ThreadInputPolicy,
  ThreadInputQueue,
  ThreadStatus,
  ToolIdentity,
  ToolOutput,
  WaitingRequest,
  IconName,
} from "@opensteer/core";
import type {
  OwnerProfileView,
  ApprovedComputerApp,
  BrowserSessionOpener,
  BrowserTabStillResult,
  ComputerView,
  ComputerViewTarget,
  DeviceConnectedNotice,
  FilePutAnswer,
  FilePutInput,
  FileSearchAnswer,
  HarnessAuthenticationState,
  HarnessInstanceCatalogView,
  HarnessModelSettingsMap,
  HarnessSourceDescriptor,
  HostApiClient,
  HostApiCommandOutput,
  HostEnvironmentStatus,
  WorkspaceReturn,
  MachineSummary,
  TaskList,
  TaskPage,
  OwnerWindowInfo,
  RemovedDeviceSummary,
  ShellSessionHistoryEntry,
  ThreadMessagePage,
  ThreadMessageWindow,
} from "@opensteer/protocol";
import type {
  BrowserCaptureDescriptor,
  BrowserClientMessage,
  BrowserDialog,
  BrowserSurfaceId,
  HostedBrowserSessionState,
} from "@opensteer/protocol/browser";
import type {
  Trigger,
  TriggerOccurrence,
  TriggerRevision,
  TriggerWatchActivation,
} from "@opensteer/triggers/models";
import type { TaskGroup } from "./task-groups.js";
import type { BrowserEditingStore } from "./browser-editing.js";
import type { BrowserHistoryClient } from "./browser-history.js";
import type { BrowserPasskeys } from "./browser-passkeys.js";
import type { BrowserPreferences } from "./browser-preferences.js";
import type { ComputerViewRetention } from "./computer-view-retention.js";
import type { ExecutionChoice, ExecutionSelection } from "./execution-preferences.js";
import type { WebSocketClient } from "./host-session-client.js";
import type { NativeViewerSource } from "./surfaces.js";

import type { BrowserContextCandidate } from "@opensteer/protocol";
import type { BrowserWatchState } from "./browser-watch.js";
import type { ClientNetworkState } from "./lifecycle.js";
import type { PlaceActivity } from "./place-activity.js";

/** Who a new page browses as, and for a Guest the computer it opens on. */
export interface BrowserIdentityOpenInput {
  readonly identity: import("./start-page-model.js").BrowserIdentityChoice;
  readonly placement?: { readonly kind: "runner"; readonly runnerId: string };
}
export interface ComputerViewMutationOptions {
  readonly idempotencyKey?: string;
}

type TranscriptWindow = Omit<ThreadMessageWindow, "threadId"> & {
  threadId: string;
};

/**
 * How a work location is reachable right now.
 *
 * "connected" means a Runner is attached. "disconnected" means the work
 * location's Runner is away and its operator must bring it back.
 */
export type EnvironmentStatus = HostEnvironmentStatus;

/**
 * What the three harness-authentication routes return. The environment status
 * distinguishes an inactive sign-in flow from a disconnected Runner.
 */
export interface HarnessAuthenticationEnvelope {
  authentication: HarnessAuthenticationState;
  environmentStatus: EnvironmentStatus;
}

export interface EnvironmentSummary {
  capabilities: string[];
  connected: boolean;
  harnessDrivers: HarnessDriverSummary[];
  harnessCatalogs: HarnessInstanceCatalogView[];
  /**
   * Whether this person may run the harness sign-in on this work location. The
   * Host computes it per work location — an instance administrator may sign in
   * anywhere, and anyone else may sign in where the Runner is bound to them.
   */
  harnessAuthenticationAllowed: boolean;
  id: string;
  kind: ExecutionEnvironmentKind;
  name: string;
  runnerId: string | null;
  status: EnvironmentStatus;
  managedWorkspace?: true | undefined;
  guestComputer?: true | undefined;
  /** Makers whose plan nobody can newly sign in to there now (`SetupPlan.id`). */
  aiPlansOff?: readonly string[] | undefined;
  ownKeyOnly?: true | undefined;
  workspaceReturn?: WorkspaceReturn | undefined;
  trafficRestUntil?: string | null | undefined;
  /** Asleep, and its memory cannot be woken: it comes back without what was open. */
  startsAnew?: true | undefined;

  can: {
    readonly executeTasks: boolean;
    readonly wakeWorkspace?: true | undefined;
    /** The computer keeps one automatic-updates preference for its engines. */
    readonly automaticEngineUpdates?: true | undefined;
  };
  /** When the person stopped agents on this location's computer, while that holds. */
  agentsStoppedSince?: string | null | undefined;
  /** Opensteer moved here and this computer still takes over the agents' files: work waits. */
  filesArriving?: true | undefined;
  /** Opensteer moved here a moment ago, and what its tasks left behind goes on here by itself. */
  takingOver?: true | undefined;
}

export type HarnessDriverSummary =
  | {
      /** The Thread access modes this engine can enforce; the Host refuses the rest. */
      accessModes: ThreadAccessMode[];
      /** The modes it enforces that the Home lets nobody choose now, and why. */
      withheldAccessModes?: import("./access-modes.js").WithheldAccessModes | undefined;
      voiceCalls?: boolean | undefined;
      /** The engine reports the person's own MCP servers and can leave one out. */
      mcpServers?: string[] | undefined;
      driverKind: string;
      managedRuntime?: import("@opensteer/protocol").HarnessManagedRuntime | undefined;
      install?: import("@opensteer/protocol").HarnessInstallState | undefined;
      installation?: import("@opensteer/protocol").HarnessInstallation | undefined;
      note?: string | undefined;
      readiness: "configured" | "runtime-check";
      sources: HarnessSourceDescriptor[];
    }
  | {
      driverKind: string;
      install?: import("@opensteer/protocol").HarnessInstallState | undefined;
      installation?: import("@opensteer/protocol").HarnessInstallation | undefined;
      readiness: "unavailable";
      reason: string;
      /** The Home rules it out: asking the engine again changes nothing. */
      withheld?: true | undefined;
    };

export interface HarnessSummary {
  accentColor?: HarnessAccentColor | null | undefined;
  modelSettings?: HarnessModelSettingsMap | undefined;
  /** Models the person says it runs that its engine does not list, as the engine spells them. */
  extraModelIds?: readonly string[] | undefined;
  driverKind: string;
  enabled: boolean;
  environmentId: string;
  id: string;
  /** Which account of this driver this work location means when nobody names one. */
  isDefault: boolean;
  name: string;
  runtimeRevision: number;
  /** Who this account talks to; one of its engine's declared sources. */
  sourceId: string;
  /**
   * Where an endpoint account talks to: the base URL it was added with and,
   * for a model server, which server that is. Nothing else of its config.
   */
  endpoint?: { readonly baseUrl: string; readonly runtime?: string | undefined } | undefined;
  stateKind: "ambient" | "isolated";
  /** The Host's word on whether this viewer's defaults may use it; absent means they may. */
  automaticEligible?: boolean | undefined;
  reportedSignedOut?: boolean | undefined;
  /** The address it was signed in with on the computer it came from. */
  wasSignedInAs?: string | undefined;
  includedAi?: HostBootstrapHarness["includedAi"];
  company?: GivenByCompany | undefined;
  /** Why the Home lets nothing run on it, whatever its state: signing in would change nothing. */
  refused?: string | undefined;
}

/** The revision belongs to the request body returned by the same Host read. */
export type RequestView = Request & { readonly reviewedRevision?: string | undefined };
export type WaitingRequestView = Omit<WaitingRequest, "request"> & {
  readonly request: Extract<RequestView, { status: "pending" }>;
};

export function requestReviewRequired(): HostClientRequestError {
  return new HostClientRequestError({
    code: "conflict",
    reason: "request-review-required",
    status: 409,
    message: "Review the latest request before answering.",
  });
}

export type ReviewedRequest = RequestView & { readonly reviewedRevision: AnswerRevision };

export function requestDecision(request: Pick<ReviewedRequest, "id" | "reviewedRevision">): {
  requestId: Request["id"];
  expectedRevision: AnswerRevision;
} {
  if (request.reviewedRevision === undefined) throw requestReviewRequired();
  return { requestId: request.id, expectedRevision: request.reviewedRevision };
}

export interface ThreadSummary {
  /**
   * The Home's revision of this task's row. Work can change at that same revision.
   * The revision is absent from reads of a bare Thread.
   */
  revision?: string | undefined;
  returnHint?: import("@opensteer/core").CompactionReturnHint | null | undefined;
  lastVisitedAt: string | null;
  latestRunCompletedAt: string | null;
  markedUnreadAt?: string | null | undefined;
  snoozedUntil?: string | null | undefined;
  latestDirectMessageAt?: string | null | undefined;
  /** When a person last asked for work. */
  askedAt: string;
  /** In the person's Pinned list. */
  pinned?: boolean | undefined;
  /** Where it stands in its list (`taskPlaceOf`). */
  orderKey?: string | undefined;
  /**
   * The person's group it is in, or null for none. Read it against `HostSnapshot.taskGroups`: one
   * that no longer lists it was deleted.
   */
  groupId?: string | null | undefined;
  /**
   * The person talks with it as with someone they text (`Thread.chat`). Absent from a Home without
   * `chat-tasks-v1`.
   */
  chat?: boolean | undefined;
  doneAt: string | null;
  /** "quiet" when the Host moved it to Done because nothing touched it. */
  doneReason: ThreadDoneReason | null;
  icon: IconName | null;
  color: MarkColor | null;
  folder?: string | null;
  providerSessionId: string | null;
  accessMode: ThreadAccessMode;
  continuationIdentity: ProviderContinuationIdentity | null;
  createdAt: string;
  environmentId: string;
  harnessInstanceId: string;
  /** What a message sent without a pick runs on, when that is not the task's own choice. */
  nextExecution?: import("./execution-preferences.js").SentExecution | null | undefined;
  harnessLabel: string;
  /** A Run waits to start and none is executing, as the shell's task row says. */
  runQueued?: boolean;
  /**
   * The person waits for the Run under way: they wrote in it, or answered it. False while the task
   * works on its own or on what a reply left running, and once it stopped. Absent from a Home
   * without `chat-tasks-v1`.
   */
  personWaiting?: boolean | undefined;
  /** A message waits for this agent. Null clears a previous hold. */
  queuedForAgent?: string | null | undefined;
  /** Newest non-maintenance Run after rewind. Older Homes omit it. */
  latestRunStatus?: Run["status"] | null | undefined;
  /** Why a queued Run is being held back from starting on its device. */
  runStartHoldReason?: import("@opensteer/core").RunStartHoldReason | null;
  /** Machine failure code when the task's latest Run failed. */
  failureCode?: string | null;
  /** Provider-specific failure code when the task's latest Run failed. */
  failureProviderCode?: string | null;
  /** Reported reset timestamp when the latest Run stopped on a usage limit. */
  usageLimitResetAt?: string | null;
  /** Per-thread usage-limit auto-resume state, bound to one failed Run and reset timestamp. */
  limitRecovery?: import("@opensteer/core").ThreadLimitRecovery | null;
  /** A connected agent or a chat started this task, so the person's own engine rules do not apply. */
  startedByOther?: boolean | undefined;
  /** The connection lineage the Home disclosed in the person's task view. */
  originConnectionId?: string;
  /** The chat or connected agent that started this task ended, so it takes no new messages. */
  endedOrigin?: "chat" | "agent" | null | undefined;
  forkedFrom?:
    | {
        threadId: string;
        title: string;
        messageId?: string | undefined;
        copyMessageId?: string | undefined;
        chatOnly?: string | undefined;
      }
    | undefined;
  /** What the task left running after its replies; null when nothing runs. */
  backgroundWork?: {
    readonly items: readonly {
      readonly id: string;
      readonly kind: "command" | "scheduled" | "monitor";
      readonly label: string;
    }[];
    readonly stopping?: boolean | undefined;
  } | null;
  /** The agent's own to-do list as it stands; null when it wrote none. */
  taskList?: TaskList | null;
  /** How full the conversation is, as its engine last said; null until it does. */
  context?: { readonly usedTokens: number; readonly windowTokens?: number | undefined } | null;
  /** Active provider retry on the task's executing Run, when retrying. */
  retry?: import("@opensteer/core").RunRetry | null;
  id: string;
  inputQueuePaused: boolean;
  /** One of the person's tasks in navigation lists; see the Host's `Thread.listed`. */
  listed: boolean;
  modelLabel: string;
  modelSelection: ModelSelection;
  parentThreadId: string | null;
  pendingRequests: number;
  purpose: import("@opensteer/core").TaskPurpose;
  runnerLabel: string;
  status: ThreadStatus;
  /** Work the Home reports for this task and its delegated tasks. */
  work: import("@opensteer/core").TaskWork;
  title: string;
  unread: boolean;
  updatedAt: string;
}

/**
 * An automation in a conversation's family, as much of it as that
 * conversation shows: one anchored to it, or one running in its own task
 * linked under it. An archived one is held only in the second case, so its
 * task stays reachable.
 */
export interface ThreadAutomation {
  readonly id: string;
  readonly name: string;
  readonly kind: "schedule" | "webhook" | "watch";
  readonly paused: boolean;
  readonly ended: boolean;
  /** Its own task, linked under the conversation; null when it runs in the conversation itself. */
  readonly taskId: string | null;
  /** When a schedule next fires; null for a watch, a webhook or a paused one. */
  readonly nextFireAt: string | null;
}

/**
 * One of the reader's tasks as the Host's task list reports it: the Thread,
 * what it last said, and why its latest Run failed when it did.
 */
export interface TaskEntry {
  readonly failure: string | null;
  readonly failureCode?: string | null;
  readonly lastReply: string | null;
  readonly thread: ThreadSummary;
}

/**
 * Where a person puts a group in their list: Pinned or the rest, and what stands directly above it
 * there, an open task or another group; null for that section's top.
 */
export interface TaskGroupPlacement {
  /** A relative move in a partially read list, resolved before sending. */
  readonly step?: -1 | 1;
  readonly pinned: boolean;
  readonly after: string | null;
}

/** Where a person puts a task: as a group, or inside one, where only its tasks stand. */
export interface TaskPlacement extends TaskGroupPlacement {
  /** The group it goes in, or null for none; absent, it keeps its own. */
  readonly groupId?: string | null;
}

export const mainDoneTasks = "*";

export interface TaskListState {
  readonly hasMoreGroups?: boolean;
  readonly entries: readonly TaskEntry[];
  readonly window: TaskPage["window"];
}

export interface RunQueueEntry {
  maintenance?: Run["maintenance"];
  createdAt: string;
  id: string;
  startHoldReason?: import("@opensteer/core").RunStartHoldReason | null;
  status: "queued" | "starting" | "running" | "waiting";
  threadId: string;
  runOrdinal: number;
}

export interface MessageEntry {
  readonly itemId?: string;
  readonly itemRevision?: string;
  readonly previewTruncated?: boolean;
  /** The stream has a queued input, while the full queue view may still be on its way. */
  readonly queuePending?: true;
  readonly localDelivery?: {
    readonly inTranscript?: true;
    readonly phase: "waiting" | "sending" | "rejected" | "restoring";
    readonly attempted: boolean;
    readonly issue?: import("../feedback/client-issue.js").ClientIssue;
  };
  readonly clientSendKey?: string;
  /**
   * A message to the person: one sent with `send_to_person`, or a chat's reply whose Run went on in
   * the background. Never folded into a Run's steps.
   */
  readonly direct?: true;
  /** Semantic phase reported or promoted for an assistant reply. */
  readonly phase?: import("@opensteer/core").MessagePhase;
  /** Transcript order position from the Home (`TranscriptItem.position`). */
  readonly position?: string;
  /** False for work drawn for its sender before the Run has received it. */
  published?: boolean;
  quote?: MessageQuote;
  sequence?: string;
  author: MessageAuthor;
  attachments?: readonly ArtifactContentPart[];
  /**
   * The browser pages the message includes, in order: each names the exact
   * session and tab, with the title and address seen when it was included.
   * The transcript model always sets it, empty when there are none; `body`
   * carries only the message's words.
   */
  pages?: readonly BrowserPageContentPart[];
  /** Explicit native place references retained for message reads and rendering. */
  places?: readonly (ComputerAppContentPart | PhoneContentPart)[];
  body: string;
  createdAt: string;
  /**
   * Set once a person edited the message while it waited; the content above
   * is already the edit. Its mark opens the history (`listMessageRevisions`).
   */
  edit?: MessageEdit;
  /** Why a sent message did not, or may not, reach the Run it was sent to. */
  delivery?: {
    reason: string;
    status: "failed" | "unconfirmed";
  };
  id: string;
  kind: "message";
  messageKind: Extract<MessageKind, "assistant" | "input" | "continuation">;
  /**
   * How an input was sent: a report is left for the agent's next turn, a queue
   * or steer is work for it. Absent on the agent's own replies.
   */
  policy?: ThreadInputPolicy;
  /** The AI picked for this message, while it waits. */
  readonly execution?: import("./execution-preferences.js").SentExecution | undefined;
  runId: string | null;
  /** True while the body is being assembled from streamed deltas. */
  streaming?: boolean;
}

export interface DelegationEntry {
  childRunId: string;
  childThread: { id: string; title: string };
  createdAt: string;
  delegationId: string;
  delivery: DelegationDelivery;
  failure: RunFailure | null;
  id: string;
  kind: "delegation";
  outcome: DelegationOutcome;
  resultPreview: string | null;
  runId: string | null;
  taskPreview: string;
}

export interface AssignmentEntry {
  assignment: AssignmentSummary;
  createdAt: string;
  id: string;
  kind: "assignment";
  runId: string | null;
}

/**
 * Where an assignment's outcome reached the conversation that asked for it.
 * The message itself is written for the model; people read the assignment.
 */
export interface AssignmentReturnEntry {
  assignmentId: string;
  createdAt: string;
  /** The return message's id. */
  id: string;
  kind: "assignment-return";
  /** The Run that took the return, or null for a stop, which starts none. */
  runId: string | null;
  sequence: string;
}

export interface ReasoningEntry {
  readonly itemId?: string;
  readonly itemRevision?: string;
  readonly previewTruncated?: boolean;
  readonly deferredWork?: import("@opensteer/protocol/transcript").TranscriptDeferredWork;
  completedAt?: string | null | undefined;
  createdAt: string;
  id: string;
  kind: "reasoning";
  runId: string | null;
  state: "done" | "streaming";
  text: string;
}

/**
 * Where a Run began acting in a browser tab. It marks the point, not a span:
 * the Host cannot see when the Run stops working there. The title and site are
 * what the page showed then; navigating inside the tab does not change them.
 */
export interface PluginEntry {
  createdAt: string;
  id: string;
  kind: "plugin";
  pluginId: string;
  version: number;
  title: string;
  runId: string;
}

export interface PlaceEntry {
  createdAt: string;
  id: string;
  kind: "place";
  tabId: import("@opensteer/core").TabId;
  runId: string;
  site: string | null;
  title: string;
}

export interface ToolEntry {
  readonly itemId?: string;
  readonly itemRevision?: string;
  readonly deferredWork?: import("@opensteer/protocol/transcript").TranscriptDeferredWork;
  /** The call's arguments, once its body is read; a row never needs them. */
  arguments: unknown;
  callId: string;
  completedAt?: string | null | undefined;
  createdAt: string;
  id: string;
  /**
   * What an integration gateway or computer call addressed, as the Home
   * resolved it when it recorded the call. Null for every other tool, and for
   * a call whose reference resolved to nothing.
   */
  integration: IntegrationCallSubject | null;
  isError: boolean;
  kind: "tool";
  /** The subagent that made the call; absent for the Run's own agent. */
  nodeId?: string;
  /** Undefined until the call completes; canonical text is ready for every client. */
  output: ToolOutput | undefined;
  outputPreview?: { bytes: number; cut: boolean; digest: string } | undefined;
  runId: string | null;
  /**
   * `failed` is the tool's own report of an error. `declined` is a call the
   * person said no to, so nothing it asked for was done. `stopped` is a call
   * that never returned (the Run ended, or the engine gave up on it), so what
   * it did is unknown.
   */
  state: "declined" | "done" | "failed" | "running" | "stopped";
  /** What the call was, as the Home recorded it: everything its row reads. */
  step: import("@opensteer/protocol").ToolStep;
  /** Accumulated streamed output (stdout chunks, partial arguments) for live display. */
  streamText: string;
  /** Null only when an older page starts after this call's tool.started event. */
  tool: ToolIdentity | null;
}

export interface RequestReceiptEntry {
  createdAt: string;
  /** It was declined, so nothing it asked for was given. */
  declined?: true;
  /** The request ended without a decision. */
  unanswered?: true;
  id: string;
  kind: "request";
  outcome: string;
  /** A settled agent question's record, which the thread shows as its own row. */
  question?: AnsweredQuestion;
  requestId: string;
  requestKind: Request["kind"] | null;
  runId: string | null;
  /**
   * For a Request that can fail at what it asked, a saved-password sign-in,
   * whether it did; absent for one whose answer is only a decision.
   */
  succeeded?: boolean;
  title: string;
  /**
   * When a native harness Request began holding its Run. Durable tool-call
   * holds are not measured here.
   */
  waitedSince?: string;
}

/**
 * A live Request still open: the Run that asked has waited on it since
 * `createdAt`. Nothing draws it. Its answer, or its cancellation, takes its
 * place as the receipt, which keeps when the wait began.
 */
export interface RequestWaitEntry {
  createdAt: string;
  id: string;
  kind: "request-wait";
  requestId: string;
  runId: string | null;
}

export type RunEntryStatus =
  "completed" | "failed" | "interrupted" | "queued" | "running" | "starting" | "waiting";

export interface RunEntry {
  readonly returnForAssignmentId?: string;
  compaction?: import("@opensteer/core").NativeCompactionActivity;
  executionChange?: import("@opensteer/protocol/transcript").RunExecutionChange;
  retry?: import("@opensteer/core").RunRetry;
  /** Absent on an older Host: its waking input is unknown. */
  startedBy?: MessageAuthor;
  startedAt?: string;
  personWaiting?: boolean;
  /** Which attempt is executing, once a restart replaced the first one. */
  attempt?: number;
  /** Its engine finished a turn while work it started in the background still runs. */
  background?: boolean;
  createdAt: string;
  /** When it ended, which settles what a page before its end left open. */
  endedAt?: string;
  /** Why an interrupted Run ended without a person asking to stop it. */
  interruptedCause?: import("@opensteer/core").RunInterruptedCause;
  /** When late confirmation proved this Run stopped after an earlier unconfirmed stop. */
  stopConfirmedAt?: string;
  error: {
    code: string;
    message: string;
    ownerMessage?: string | undefined;
    providerCode?: string | null | undefined;
    usageLimitResetAt?: string | null | undefined;
    /** Nobody waited for it, and the Run before it failed too (`RunFailure.repeated`). */
    repeated?: true | undefined;
    retryable: boolean;
  } | null;
  /** The account that ran this turn, even after the thread switches accounts. */
  harnessInstanceId?: string;
  id: string;
  kind: "run";
  /**
   * The message this Run answered with, as the Host recorded it when the Run
   * completed; null until then, and for a Run that ended any other way or
   * wrote nothing.
   */
  replyMessageId: string | null;
  runId: string | null;
  status: RunEntryStatus;
  /** True after the user asked to stop, until a terminal event confirms it. */
  stopping?: boolean;
  /** What the engine said this Run consumed. Absent when it said nothing. */
  usage?: RunUsage;
  /** What the attempts a restart replaced consumed; part of `usage`. */
  priorUsage?: RunUsage;
}

/**
 * Where a message stood before its sender took it back. It keeps the message's
 * id so that a page folded later still cancels the entry an earlier page
 * carries, and the conversation never shows a withdrawn message as sent.
 */
export interface WithdrawnEntry {
  createdAt: string;
  id: string;
  kind: "withdrawn";
}

export interface DeliveryEntry {
  published?: boolean;
  /** The input's association, retained when its Message is on another history page. */
  inputRunId?: string | null;
  createdAt: string;
  delivery: MessageEntry["delivery"] | null;
  id: string;
  kind: "delivery";
  runId: null;
  /** The message waits again: the Run it was handed to never took it, and no Run holds it. */
  waiting?: true;
}

/**
 * A helper's card in the conversation. Its own work is read only through a node watch.
 */
export interface NodeEntry {
  /** Its engine can stop it without stopping the Run. */
  stopSupported?: boolean;
  stopping?: boolean;
  sequence?: import("@opensteer/core").Sequence;
  completedAt: string | null;
  createdAt: string;
  id: string;
  kind: "node";
  model: string | null;
  effort: string | null;
  nodeKind: import("@opensteer/core").ExecutionNodeKind;
  phaseIndex: number | null;
  phases: readonly string[];
  progress: string | null;
  nodeId: string;
  /** The tool call of the agent that started it, which the subagent stands for. */
  originCallId: string | null;
  parentNodeId: string | null;
  prompt: string | null;
  result: string | null;
  runId: string | null;
  status: "running" | "completed" | "failed" | "interrupted";
  title: string;
  /** Its own share, which the Run's usage already includes. */
  usage?: RunUsage;
}

export type TranscriptEntry =
  | PluginEntry
  | SelectionEntry
  | NodeEntry
  | AssignmentEntry
  | AssignmentReturnEntry
  | DelegationEntry
  | DeliveryEntry
  | MessageEntry
  | PlaceEntry
  | ReasoningEntry
  | RequestReceiptEntry
  | RequestWaitEntry
  | RunEntry
  | ToolEntry
  | WithdrawnEntry;

export interface SelectionEntry {
  runId: null;
  kind: "selection";
  id: string;
  createdAt: string;
  harnessInstanceId: string;
  modelSelection: ModelSelection;
  providerSessionId: string | null;
}

export interface BrowserTabSummary {
  documentId?: string | undefined;
  active: boolean;
  /** The site's icon as a data URL, while the page names one that loads. */
  favicon?: string | undefined;
  sizedByAgent?: boolean | undefined;
  /** The page is loading; absent from an older Browser Runtime. */
  loading?: boolean | undefined;
  navigationFailed?: boolean | undefined;
  /** The last wake opened this tab again at its address (ms since the epoch). */
  reopenedAt?: number | undefined;
  id: BrowserSurfaceId;
  title: string;
  url: string;
}

/**
 * The geometry of the picture a view shows: what pointer input, the caret, menus and autofill
 * boxes map onto. Pictures travel only over the media link and are drawn by the media viewer;
 * this is what a view knows of the one it drew.
 */
export interface BrowserPictureGeometry {
  readonly surfaceId: BrowserSurfaceId;
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly rasterWidth: number;
  readonly rasterHeight: number;
  readonly geometryRevision: number;
  /** The top-left region of the page the picture shows, when it is not the whole viewport. */
  readonly capture?: BrowserCaptureDescriptor | undefined;
}

export interface BrowserFrameView {
  readonly header: BrowserPictureGeometry;
}

export interface BrowserProfileDeletionSummary {
  profileId: string;
  computerId: string;
  state: "pending-computer" | "pending-restart";
}

export interface BrowserProfileSummary {
  madeFor?: string | undefined;
  keptFromAgents?: boolean | undefined;
  colour?: number | undefined;
  /** The computer it lives on; null for an old profile not opened yet, or from an older Host. */
  homeRunnerId: string | null;
  id: string;
  name: string;
}

/** A public incarnation and its one Home profile. Never a credential. */
export interface HostedBrowserPlacement {
  readonly browserId: string;
  readonly computerId: string;
  readonly profileId: string;
}
/** Why a cloud browser cannot open now: the Account does not name it, or says it was erased. */
export type HostedMissing = "unlisted" | "erased";

export interface BrowserPlacementSummary {
  /** The computer's cloud browser, the main one where it has several. */
  hosted?: HostedBrowserPlacement | undefined;
  /** Its other cloud browsers. */
  hostedOthers?:
    | readonly (HostedBrowserPlacement & { readonly missing?: HostedMissing | undefined })[]
    | undefined;
  /** How many more it has room for. */
  hostedRoom?: number | undefined;
  hostedIcons?: true | undefined;
  available: boolean;
  environmentIds: string[];
  kind: "runner";
  label: string;
  runnerId: string;
  runtimeId: string | null;
  unavailableReason?: string | undefined;
}

/**
 * Identity is chosen when a Browser Session opens and never changes: either an
 * existing profile, or fresh (signed out, state discarded when it ends). The
 * client always states one — the Host never picks for it.
 */
export type BrowserStartIdentity =
  { readonly kind: "fresh" } | { readonly kind: "profile"; readonly profileId: string };

/**
 * A tab's control (or Watch) sockets as views read them: their state, cursor hints and editing.
 * Pictures are not here; they come over the media link.
 */
export interface BrowserFrameStore {
  readonly cursor?: import("./browser-cursor.js").BrowserCursorStore;
  /** Identifies the Control or Watch store. */
  readonly mode?: "control" | "watch";
  /** Changes only when what a view showed of this tab loses authorization. */
  readonly invalidationKey?: (sessionId: string, surfaceId: string) => string | number;
  readonly editing?: BrowserEditingStore;
  /** Application/auth scope shared by Control and Watch presenters. */
  readonly scope?: object;
  subscribe: (sessionId: string, listener: () => void, surfaceId: string) => () => void;
}

/**
 * One durable use of a browser by a conversation: its membership (no Run, no
 * page), a page a person included (no Run), or a page a Run used. The title
 * and site are what that page showed at its latest use, so a link to a
 * browser that has ended can still say which site it was.
 */
export interface BrowserSessionUseSummary {
  readonly sessionId: string;
  readonly threadId: string;
  readonly runId: string | null;
  readonly tabId?: string | null | undefined;
  readonly firstUsedAt: string;
  readonly lastUsedAt: string;
  readonly pageTitle?: string | null | undefined;
  /** The page's origin, never its path or query. */
  readonly pageSite?: string | null | undefined;
}

export interface BrowserInventory {
  readonly generation: number;
  readonly revision: number;
  readonly inventoryRevision?: number | undefined;
}

export interface PersonalTabLineage {
  readonly whole?: boolean;
  id: import("@opensteer/protocol").BrowserSessionId;
  revision: number;
  createdAt: string;
  unavailableReason?: string | undefined;
  session: import("@opensteer/protocol").HostedBrowserSession;
  tabs?:
    | Array<{
        kind: "browser";
        id: BrowserSurfaceId;
        sessionId: import("@opensteer/protocol").BrowserSessionId;
        title: string;
        site: string;
        iconRef?: string | null | undefined;
        order: number;
        openerId: BrowserSurfaceId | null;
        state: "suspended" | "restoring" | "live";
        createdAt?: string | undefined;
      }>
    | undefined;
}

export interface BrowserSessionSummary {
  /** Host freshness for bootstrap lifecycle reconciliation. */
  updatedAt?: string;
  navigationVersion?: 1 | undefined;
  opener?: BrowserSessionOpener;
  access: "read" | "read-write";
  /**
   * An agent is acting in this browser now: it sent a command within the
   * last few seconds. An attached Run that is thinking is not acting.
   */
  acting?: boolean;
  attachedRunIds: string[];
  createdAt?: string;
  /** The page a person sees: its title and site (origin), never path or query. */
  page?: { readonly title: string; readonly url: string } | null;
  /**
   * The conversations using this browser that the reader can open, as the
   * catalog names them, most recently active first and bounded per browser.
   */
  threadIds?: readonly string[];
  dialog: BrowserDialog | null;
  error: string | null;
  id: string;
  origin: "agent" | "trigger" | "person";
  placement: { kind: "runner"; runnerId: string };
  /** A temporary session can be signed in without a saved profile. */
  profileId: string | null;
  runtimeId: string;
  state: HostedBrowserSessionState;
  viewerError: string | null;
  viewerState: "connecting" | "disconnected" | "synchronized";
  watchViewerError?: string | null;
  watchViewerState?: "connecting" | "disconnected" | "synchronized";
}

/**
 * Pointer and wheel input always names the modifier keys held, an empty list
 * for a touch: targeted control refuses it otherwise (epoch 41), and an
 * exception thrown into a touch handler ends a Release mobile app.
 */
type BrowserCommandFor<Message> = Message extends BrowserClientMessage
  ? Message extends { readonly type: "input.pointer" | "input.wheel" }
    ? Message & Required<Pick<Message, "modifiers">>
    : Message
  : never;
export type BrowserCommand = BrowserCommandFor<BrowserClientMessage>;

export type HostConnectionState = "connected" | "connecting" | "offline";
type HostSessionState = "authenticated" | "authentication-required" | "checking";
export type ThreadLookupState = "failed" | "loading" | "missing";

export type ComputerViewRemovedListener = (
  view: Extract<
    import("@opensteer/protocol").HostToClientMessage,
    { type: "host.computer-view.removed" }
  >,
) => void;

export interface HostSnapshot {
  /** The person's tab catalog and layout, shared by every surface; patched row by row. */
  readonly tabs: import("./tab-store.js").TabStore;
  /** Bumped by `host.plugins-changed` and every reconnect; plugin lists reread on change. */
  readonly pluginsRevision: number;
  /** Bumped on reconnects and broad plugin notices without `pluginIds`; every mounted `usePlugin` rereads. */
  readonly pluginsResyncRevision?: number;
  /** Per-plugin record revision bumped for every ID in `host.plugins-changed.pluginIds`; `usePlugin` rereads. */
  readonly pluginRecordVersions?: Readonly<Record<string, number>>;
  /**
   * Per-plugin view revision bumped only for `viewPluginIds` in `host.plugins-changed`; `useAppView`
   * reloads its frame only when this changes.
   */
  readonly pluginViewVersions?: Readonly<Record<string, number>>;
  /**
   * Per-plugin data revision bumped only for `dataPluginIds` in `host.plugins-changed`: the plugin
   * said its data changed. Moves no list, record or page; see `pluginDataVersion`.
   */
  readonly pluginDataVersions?: Readonly<Record<string, number>>;
  /**
   * What each connected agent is doing now and where, by connection id: what the Home that owns
   * it said on this socket (`host.agent-live`), dropped as each socket attaches (the Home then
   * tells each agent with open work again). Read it through `agentLiveOf`.
   */
  readonly agentLive?: Readonly<Record<string, import("@opensteer/core").AgentLive>>;
  /**
   * Per conversation this client shows, whether its browser usage has been
   * read: `loading` only until the first answer, never on a later reread.
   */
  readonly browserUsage?: Record<
    string,
    { readonly loading: boolean; readonly error: string | null }
  >;
  /**
   * Every assignment this client holds, revision-merged from assignment
   * events, history pages, Thread reads and cancel receipts. Cards, strips and
   * task details read it here and nowhere else.
   */
  assignments: Record<string, AssignmentSummary>;
  /**
   * The automations anchored to each conversation this client has open, read
   * with its assignments. A conversation not read yet, or on a Host that cannot
   * list them by conversation, has no entry.
   */
  threadAutomations: Readonly<Record<string, readonly ThreadAutomation[]>>;
  /** Null until the Host has identified the deployment owning this session. */
  deploymentId: string | null;
  /**
   * The pending Requests this person is the one to answer, wherever they were
   * asked, each with the handed-out work it holds up. "Asking" on a task, a
   * sidebar row and the questions above a conversation all read this.
   */
  waitingRequests: readonly WaitingRequestView[];
  /**
   * Whether `waitingRequests` is the list the Home states now: read at the pending count and
   * Requests revision its shell gives. False until the first read after attach lands, and while
   * a change waits to be read. What is answered where (`askTarget`) waits for it.
   */
  waitingRequestsCurrent: boolean;
  /**
   * The resource kinds whose first read has landed for this viewer. Until a kind is here, its
   * fields are unknown rather than empty: a surface says it is loading, never "none".
   */
  loadedResources: readonly import("@opensteer/protocol/resources").PersonalResourceKind[];
  /** Kinds whose newest read could not be installed (too large or malformed); the last complete one stays. */
  unreadableResources?: readonly import("@opensteer/protocol/resources").PersonalResourceKind[];
  runQueue: RunQueueEntry[];
  browserAvailable: boolean;
  ownBrowserStarting?: true | undefined;
  browserPlacements: BrowserPlacementSummary[];
  /** Personal status stays separate from the profile catalog shared with other surfaces. */
  browserSignInCopies?: readonly import("@opensteer/protocol/browser-sources").SignInCopyStatus[];
  browserProfiles: BrowserProfileSummary[];
  /** Private AI engine sign-in storage, partitioned out of `browserProfiles` on install. */
  engineSignInProfiles?: BrowserProfileSummary[] | undefined;
  /**
   * The computers this person may make a profile on, as the Host decides.
   * Absent from a Host older than profile homes, which is offered no choice.
   */
  browserProfileHomes?: readonly string[] | undefined;
  browserProfileDeletions?: BrowserProfileDeletionSummary[] | undefined;
  browserSessions: BrowserSessionSummary[];
  browserExit?:
    import("@opensteer/control-plane-protocol/browser-exit").BrowserExitView | undefined;
  /** Recorded browser uses of the conversations this client shows, including ended sessions. */
  readonly browserUses: readonly BrowserSessionUseSummary[];
  connection: HostConnectionState;
  /** The connection has been down long enough to say so, or stopped trying. */
  connectionInterrupted: boolean;
  /** Reachability reported by the platform, distinct from Host availability. */
  network: ClientNetworkState;

  deploymentShape: DeploymentShape | null;
  personalSettings: import("@opensteer/protocol").HostBootstrap["personalSettings"];
  can: {
    readonly createTasks: boolean;
    readonly useVoice: boolean;
    readonly manageComputers: boolean;
    readonly managePrivateResources: boolean;
  } | null;
  /** How many Requests wait on the person, as the shell states it: the app's own icon shows it. */
  pendingRequestCount?: number;
  /**
   * The main computer as the Home publishes it: a move, or paused. Absent until the shell
   * arrives, and from a Home the Opensteer account does not manage.
   */
  mainComputer?: import("@opensteer/protocol/personal-sync").MainComputerStatus | undefined;
  /** Steady-clock start (`performance.now()`) of the current pause, reckoned when received live. */
  mainComputerPauseStart?: number | undefined;
  environments: EnvironmentSummary[];
  /**
   * What this person chose last, as the Host remembers it for them in this
   * Deployment. Empty until the first bootstrap lands, and the Host's word
   * thereafter: every app they open reads the same record.
   */
  executionPreferences: ExecutionPreferences;
  harnesses: HarnessSummary[];
  /** The person's Voice Thread, once it exists: their spoken manager. */
  voiceThreadId: string | null;
  threadVisits: Record<string, string>;
  /** Per loaded transcript, the Host time of its newest published, settled assistant reply. */
  publishedReplyAt: Record<string, string>;

  tasks: TaskListState | null;

  activeTasks: readonly TaskEntry[];

  doneTasks: Record<string, TaskListState>;
  /** Days untouched before the reader's tasks move to Done; null until the Host says. */
  quietTaskDays: QuietTaskDays | null;
  /** The person's groups of tasks; null until the Host says, or from one without them. */
  taskGroups: readonly TaskGroup[] | null;
  /**
   * The company this Home works for, as the Home says it; null without one. Its times are as of
   * the last change: `company.get` has them now.
   */
  company?: import("@opensteer/protocol").CompanyState | null;
  /** The Home serves `company-v1`: a person can join a company here. */
  companyAvailable?: boolean;
  identityConfig: IdentityConfig | null;
  machines: MachineSummary[];
  /** Active "new device connected" notices, ordered newest first. */
  deviceConnectedNotices?: readonly DeviceConnectedNotice[];
  agentAccessNotices?: readonly AgentAccessNotice[];
  /** Removed devices' names for historical tasks/runs, never listed under Devices. */
  removedDevices?: readonly RemovedDeviceSummary[];
  /** Bumped when a machine's access sessions change, so readers refetch. */
  machineRevision: number;
  /** The personal owner's name; null before bootstrap or from a Host that has none. */
  ownerProfile: OwnerProfileView | null;
  revision: number;
  session: HostSessionState;
  /**
   * How the authenticated session reached the Host. Null before bootstrap and
   * for older Hosts that do not report it; null grants no local authority.
   */
  sessionSurface: "canonical" | "personal-remote" | null;
  triggerRevision: number;
  /** Resolution state for Threads referenced (e.g. by URL) but not yet loaded. */
  threadLookups: Record<string, ThreadLookupState>;
  /** The Home serves `chat-tasks-v1`: a task can be a chat, a personal manager for one. */
  chatTasksAvailable?: boolean;
  /** The Home serves `sign-in-consent-v1`: an approval says that `browserProfileAccessWarning` stood there. */
  signInConsentAvailable?: boolean;
  /** The Home serves `task-preview-v1`: a task's own `localhost` page can be shown here. */
  taskPreviewAvailable?: boolean;
  /** The Home serves `task-id-v1`: this app names the task it starts, and opens it at once. */
  taskIdAvailable?: boolean;
  replyFoldersAvailable?: boolean;
  /**
   * Where the person has just put tasks and groups, by ID and in the order they did, until the
   * Home answers each (`placeTask`, `moveTaskGroup`): the task list shows each directly below its
   * `after`, or atop its section, at once, whatever keys the Home then gives it. A refused
   * placement leaves, and what it moved goes back.
   */
  taskPlacements?: ReadonlyMap<string, TaskPlacement> | undefined;
  /** The Host serves `agent-images-v1`: transcript images load from the hosting computer. */
  /** Undefined until the Host has said what it can do. */
  agentImagesAvailable?: boolean | undefined;
  transcriptMediaAvailable?: boolean;
  /** The Host serves `browser-sign-in-copy-v1`: a person can copy sign-ins between browsers. */
  browserSignInCopyAvailable?: boolean;
  threads: ThreadSummary[];
  user: AuthenticatedUser | null;
  /** The signed-in person's relation to this Home, as the Home says it. Absent from older Homes. */
  role?: "owner" | "member";
  /** Recovery can replace the session with no other visible change, ending what was bound to it. */
  sessionId?: AuthSessionId;
}

/** A fixture's waiting messages, with what the Home says of each one's own pick. */
export type FixtureInputQueue = Omit<ThreadInputQueue, "items"> & {
  readonly items: readonly (ThreadInputQueue["items"][number] &
    Pick<import("@opensteer/protocol").WaitingInputView["input"], "waitsFor" | "waitingReason"> & {
      readonly execution?: import("./execution-preferences.js").SentExecution;
    })[];
};

export interface TranscriptFixtureSnapshot extends HostSnapshot {
  requests: Record<string, Request[]>;
  inputQueues: Record<string, FixtureInputQueue>;
  transcriptWindows: Record<string, TranscriptWindow>;
  transcripts: Record<string, TranscriptEntry[]>;
}

export interface CreateHarnessInstanceInput {
  driverKind: string;
  environmentId: string;
  name: string;
  stateKind: "ambient" | "isolated";
}

export interface SendMessageInput {
  delivery?: "auto" | "queue" | "steer";
  execution?: import("./execution-preferences.js").SentExecution;
  compaction?: import("@opensteer/core").CompactionSendChoice;
  body: string;
  content?: readonly ContentPart[];
  quotedMessageId?: string;
  threadId: string;
}

export interface UpdateThreadExecutionInput {
  accessMode?: ThreadAccessMode | undefined;
  harnessInstanceId: string;
  modelSelection: ModelSelection;
  threadId: string;
}

export interface UpdateThreadAccessModeInput {
  accessMode: ThreadAccessMode;
  threadId: string;
}

export interface ResolveRequestInput {
  requestId: string;
  response: RequestResponse;
}

export interface CreateChannelConnectionInput {
  credentials: Readonly<Record<string, string>>;
  provider: string;
  routingMode: "dedicated" | "shared";
  deploymentId: string;
}

export interface CreatedChannelConnection {
  account: ChannelAccount;
  connection: IntegrationConnection;
}

export interface PasswordSignInInput {
  email: string;
  password: string;
}

export type PasswordSignUpInput = PasswordSignInInput;

export type InitialOwnerClaimInput = PasswordSignInInput;

export interface TriggerDetail {
  anchorThread?: Thread | null | undefined;
  activation: TriggerWatchActivation | null;
  anchorThreadTitle: string;
  createdByThreadTitle: string | null;
  downstreamRuns: { occurrenceId: string; run: Run; threadTitle: string }[];
  downstreamRunsTruncated: boolean;
  occurrences: TriggerOccurrence[];
  revision: TriggerRevision;
  secretNames?: readonly string[];
  secretsUnreadable?: boolean;
  trigger: Trigger;
  webhook?: { scope: "local" | "public"; url?: string | null | undefined } | null | undefined;
}

export interface CreatedTrigger {
  revision: TriggerRevision;
  trigger: Trigger;
  wasDuplicate: boolean;
  webhook?: { scope?: "local" | "public" | undefined; url: string } | undefined;
}

/** One page of a computer's session history, newest session first. */
export interface MachineAccessHistoryPage {
  readonly nextCursor: string | null;
  readonly sessions: readonly ShellSessionHistoryEntry[];
}

/**
 * One device editing one waiting message. `revision` is the version the
 * lease was taken at. `touch` on every keystroke; renewals go out at most
 * every half minute. `save` replaces the message in place and ends the edit,
 * if the message is still at `expectedRevision`: the version the person's
 * words were written against (`WaitingDraft.baseRevision`). It rejects with
 * code `conflict` when the message was already taken or changed elsewhere,
 * leaving the person's text with them.
 */
export interface WaitingMessageEditor {
  /** The full body at `revision`, read under the lease: the only thing an edit opens from. */
  readonly content: readonly ContentPart[];
  readonly leaseId: string;
  readonly revision: number;
  touch(): void;
  /** The full body at `revision`, read under this lease: what a locked draft opens from. */
  read(revision: number): Promise<readonly ContentPart[]>;
  save(content: readonly ContentPart[], expectedRevision: number): Promise<MessageEdit>;
  /** Let the queue move while keeping an unanswered save available for replay. */
  releaseLease(): Promise<void>;
  cancel(): Promise<void>;
}

/** The task whose folder `@` finds files in, or where a task not started yet would work. */
export type FileSearchPlace =
  { readonly threadId: string } | { readonly environmentId: string; readonly folder?: string };

/** A task at work on the Cloud Computer's own Linux, or one that left programs running there. */
export interface RunningTask {
  readonly title: string;
  readonly working: boolean;
  readonly programs: readonly string[];
}

/** What the Cloud Computer's own Linux runs now, as far as its Home can say. */
export interface WorkspaceRunning {
  readonly tasks?: readonly RunningTask[] | undefined;
  /** Services tasks set up there. Absent from a Home or a computer that does not list them. */
  readonly services?: readonly Pick<KeptService, "name" | "label">[] | undefined;
}

/** A service a task set up on one of the person's computers. It goes on by itself. */
export interface KeptService {
  readonly environmentId: string;
  readonly runnerId: string | null;
  readonly name: string;
  readonly threadId: string;
  readonly label: string;
  /** Its task's title, while that task still is there. */
  readonly title: string | null;
  readonly stopping?: true | undefined;
}

export interface HostClient extends TabsClient {
  /** Settles after an immediate local shell read, including a cache miss. */
  readonly initialSavedState?: Promise<void>;
  readonly connection: import("../connections/connection-controller.js").ClientConnection;
  /**
   * The person's own copy of everything in this Opensteer, as one file: the Home's export, for
   * the owner only. Absent where this client can't download it.
   */
  exportEverything?(): Promise<{ readonly blob: Blob; readonly filename: string }>;
  openConnection(
    attempt: import("../connections/connection-controller.js").ConnectionAttempt,
  ): Promise<import("../connections/connection-controller.js").ConnectionLease>;
  /**
   * What this device's own activation of a tab bound — its page session, its
   * view of a window or phone, or its app — until the tab leaves the list.
   */
  tabViewer(tabId: string): import("@opensteer/protocol").TabViewer | null;
  /**
   * Clears a resource-supplied live page binding when the surface turns out to
   * be asleep or unavailable, so the view falls back to `activateTab`.
   */
  invalidatePageBinding?(tabId: string, expectedSessionId?: string): boolean;
  /**
   * The page a viewer of this tab holds now, exactly (its address, icon and
   * size owner); undefined until a viewer of it is admitted. A list row reads
   * the tab's row instead, which carries only its site. The same object
   * returns until the page changes.
   */
  browserViewerSurface(
    sessionId: string,
    surfaceId: string,
  ): import("@opensteer/protocol/browser-tabs").BrowserViewerSurface | undefined;
  /** A Host without a network supplies its own; every other client reaches updates by route. */
  readonly desktopUpdates?: DesktopUpdates;
  readonly iphoneSetup?: import("./iphone-setup.js").IphoneSetupPort | undefined;
  readonly browserPasskeys?: BrowserPasskeys;

  /** Popups this client's own input opens from one tab, as each one opens. */
  readonly subscribeBrowserPopups?: (
    sessionId: string,
    surfaceId: string,
    listener: (popupId: string) => void,
  ) => () => void;
  readonly browserHistory: BrowserHistoryClient;
  readonly browserPreferences: BrowserPreferences;
  readonly subscribeComputerViewRemoved?: (listener: ComputerViewRemovedListener) => () => void;
  retainComputerView(
    viewId: string,
    generation: number,
    options?: { readonly visible?: boolean },
  ): ComputerViewRetention;
  /** The opaque windows of one approved app, for opening one exactly as a tab. */
  listComputerAppWindows(
    machineId: string,
    app: Extract<ComputerViewTarget, { kind: "app" }>["app"],
  ): Promise<readonly OwnerWindowInfo[]>;
  listApprovedComputerApps(): Promise<readonly ApprovedComputerApp[]>;
  closeComputerView(
    viewId: string,
    generation: number,
    options?: ComputerViewMutationOptions,
  ): Promise<ComputerView>;
  renewComputerView(
    viewId: string,
    generation: number,
    options?: ComputerViewMutationOptions,
  ): Promise<ComputerView>;
  readonly browserFrames: BrowserFrameStore;
  readonly browserWatchFrames: BrowserFrameStore;
  readonly assetUrls?: import("./asset-urls.js").AssetUrlStore;
  readonly references: import("../references/store.js").ReferenceStore;
  readonly transcriptFiles: import("./transcript-files.js").TranscriptFileController;
  readonly rpc: HostApiClient;
  createAttachment(input: {
    readonly name: string;
    readonly mediaType: string;
    readonly sizeBytes: number;
    readonly idempotencyKey: string;
  }): Promise<Attachment>;
  uploadAttachment(input: {
    readonly attachmentId: string;
    readonly source: Blob;
    readonly signal?: AbortSignal;
  }): Promise<Attachment>;
  /** The plugin's page, opened at `path` (and its query) when one is named; its root otherwise. */
  viewPluginPage(
    pluginId: string,
    theme: "light" | "dark",
    signal?: AbortSignal,
    path?: string,
  ): Promise<{ readonly title: string; readonly url: string }>;
  getAttachment(attachmentId: string): Promise<Attachment>;
  readAttachment(attachmentId: string, signal?: AbortSignal): Promise<Blob>;
  discardAttachment(attachmentId: string): Promise<void>;
  activateThread(threadId: string): void;
  deactivateThread?(threadId: string): void;
  getThreadTranscript(
    threadId: string,
  ): import("./scoped-thread-reader.js").ThreadViewSource | undefined;
  getThreadItemText(
    threadId: string,
    nodeId?: string,
  ): import("./item-text-store.js").ItemTextStore | undefined;
  getCachedTranscriptItem?(
    threadId: string,
    itemId: string,
    nodeId?: string,
  ): import("@opensteer/protocol/transcript").TranscriptItemResult | undefined;
  subscribeTranscriptBody?(
    threadId: string,
    itemId: string,
    nodeId: string | undefined,
    listener: () => void,
  ): () => void;
  /**
   * Whether a watched subagent's own transcript is up to date, and which subscription it is of. A
   * client without this has every step at hand.
   */
  getNodeTranscript?(
    threadId: string,
    nodeId: string,
  ):
    | {
        getSnapshot(): { readonly generation: number; readonly synchronized: boolean };
        subscribe(listener: () => void): () => void;
      }
    | undefined;
  readTranscriptItem(
    threadId: string,
    itemId: string,
    nodeId?: string,
  ): Promise<import("@opensteer/protocol/transcript").TranscriptItemResult | undefined>;
  watchPersonalResource(
    kind: import("@opensteer/protocol/resources").PersonalResourceKind,
    listener: () => void,
  ): () => void;
  /**
   * Keeps another Thread's transcript, pending Requests and assignments live
   * while held, without changing the active conversation or its read state.
   * Returns the release; holds are counted.
   */
  observeThread(threadId: string): () => void;
  /** Reads only a listed transcript on an existing connection, without visiting the task. */
  prefetchThread?(threadId: string): void;
  /** Starts a local checkpoint read for a likely navigation without observing the Thread. */
  warmThreadCheckpoint?(threadId: string): void;
  watchNode(threadId: string, nodeId: string): import("./node-detail.js").NodeDetailSubscription;
  /** Names a Thread for good; its engine never renames it afterwards. */
  renameThread(threadId: string, title: string): Promise<ThreadSummary>;
  /** Has a task that waits for another computer go on at the main one. */
  continueOnMainComputer(threadId: string): Promise<void>;
  /** The exact assignment; a 403 or 404 also drops whatever this client held for it. */
  getAssignment(assignmentId: string): Promise<AssignmentView>;
  cancelAssignment(assignmentId: string): Promise<AssignmentSummary>;
  searchThreadMessages(input: {
    threadId: string;
    query: string;
    before?: string;
  }): Promise<ThreadMessagePage>;
  /**
   * What the Host decided this viewer should be told — a reply, a Request, a
   * failure — each delivered once while this client is attached. Nothing is
   * replayed: what was missed is still unread in its Thread.
   */
  subscribeNotifications(listener: (notification: NotificationView) => void): () => void;
  /** Invalidates remote administration on Host changes and stream recovery. */
  subscribePluginsChanged(
    listener: (message: { type: "host.plugins-changed" } & PluginChange) => void,
  ): () => void;
  /** The plugin engine's state as the Host reports it; nothing to reread. */
  subscribePluginEngine(listener: (engine: PluginEngineStateView) => void): () => void;
  subscribePersonalRemoteAccess(listener: () => void): () => void;
  /** Told when this person approves or revokes a connected agent on any device. */
  subscribeConnectionsChanged(listener: () => void): () => void;
  /** The Home reads this app's window live, so a call's agent can see and change what is on it. */
  /** Answers agents for what is on this window until released (`AppScreen`). One at a time. */
  bindScreen?(
    answer: (
      request: Pick<WorkspaceRequest, "target">,
      signal: AbortSignal,
    ) => Promise<WorkspaceResult>,
  ): () => void;
  /** This window holds that live call until released: the call's agent reads and changes it alone. */
  holdCall?(sessionId: string): () => void;
  visitThread(threadId: string, visitedAt: string): Promise<void>;
  /** Sets shared Done or reopens the task. */
  setTaskDone(threadId: string, done: boolean): Promise<void>;
  /**
   * Puts an open task in the person's list, at once on screen and then on the Home: into Pinned
   * or out of it (`pinned`), directly below `after` in that section, or at its top when `after`
   * is null. Only while `tasksArrangeable`.
   */
  placeTask(threadId: string, place: TaskPlacement): Promise<void>;
  /**
   * Adds a group at the top of the person's list, or, made from one of its open tasks, where that
   * task stands, in Pinned too, holding it. Finds theirs when one already has this name. Returns its ID.
   */
  createTaskGroup(name: string, threadId?: string): Promise<string>;
  renameTaskGroup(groupId: string, name: string): Promise<void>;
  /**
   * Puts a group and its tasks into Pinned or out of it, directly below `after` in that section, or
   * at its top when `after` is null.
   */
  moveTaskGroup(groupId: string, place: TaskGroupPlacement): Promise<void>;
  /**
   * Deletes a group. Its open tasks stay in the list where it stood, in no group; a pinned one's go
   * to the top of the rest.
   */
  deleteTaskGroup(groupId: string): Promise<void>;
  /**
   * Stops a connected agent: its work ends, its pending asks close, and every call it makes is
   * refused until `agentResume`. True when this stopped it; false when it was already stopped.
   */
  agentStop(connectionId: AgentConnectionId): Promise<boolean>;
  /** Lets a stopped agent work again from its next call. False when it was not stopped. */
  agentResume(connectionId: AgentConnectionId): Promise<boolean>;

  loadEarlierTasks(): Promise<void>;
  /**
   * One Request of a task by id, settled or not; null once the Host has none.
   * Asks for device Requests as the rest of this client's Request reads do.
   */
  readRequest(threadId: string, requestId: string): Promise<RequestView | null>;

  loadDoneTasks(deploymentId?: string): Promise<void>;
  loadEarlierDoneTasks(deploymentId?: string): Promise<void>;
  finishAiSetup(): Promise<void>;
  setIdleCompactionPolicy(policy: import("@opensteer/core").IdleCompactionPolicy): Promise<void>;
  setUsageLimitRecoveryPolicy(
    policy: import("@opensteer/core").UsageLimitRecoveryPolicy,
  ): Promise<void>;
  setThreadLimitRecovery(input: {
    readonly threadId: string;
    readonly runId: string;
    readonly resetAt: string;
    readonly autoResume: boolean;
  }): Promise<ThreadSummary>;
  setQuietTaskDays(days: QuietTaskDays): Promise<void>;
  /** False when the Account already had a newer name, which the snapshot then shows. */
  setOwnerName(
    name: PersonName | null,
    /** `ownerProfile.version` when the person began editing. */
    expectedVersion: string | null,
  ): Promise<{ readonly applied: boolean }>;

  dispatch(
    command: ClientCommandInput,
    options?: { readonly preserveOrigin?: boolean; readonly expectedLogin?: ClientScope },
  ): Promise<HostApiCommandOutput>;
  /** Where a message sent now comes from; `dispatch` adds it to a message or a new task. */
  messageOrigin?(): import("@opensteer/core").MessageOrigin | undefined;
  dispose(): void;
  getSnapshot(): HostSnapshot;
  /** Reads these resource kinds again, for a screen that said it could not load them. */
  retryResources?(
    kinds: readonly import("@opensteer/protocol/resources").PersonalResourceKind[],
  ): void;
  /** A reader of its own (see `SnapshotReader`), for a client whose fields are read on demand. */
  readonly snapshotReader?: () => import("./host-snapshot-store.js").SnapshotReader;
  load(): Promise<void>;
  /**
   * Extends the transcript backward while staying attached to the live tail. With `throughItemId`,
   * extends backward until that item (or message id) is loaded, rejecting as not found when gone.
   * With `chat`, passes over what a chat's own Runs did, until `showWholeTranscript`.
   */
  loadEarlierTranscript(
    threadId: string,
    options?: { readonly throughItemId?: string | undefined; readonly chat?: boolean },
  ): Promise<boolean>;
  /** Lets go of history read with `chat`, so what is loaded leaves nothing out. */
  showWholeTranscript(threadId: string): void;
  /** Hydrates completed work items folded into `workAnchorId`. */
  loadDeferredWork(threadId: string, workAnchorId: string): Promise<boolean>;
  loadMoreOverlays(threadId: string, kind: "requests" | "nodes"): Promise<void>;
  /**
   * Takes back one of the reader's own queued messages before any Run picks
   * it up. The snapshot's queue drops it at once; a lost answer is retried
   * under the same key rather than as a second cancellation.
   */
  cancelThreadInput(threadId: string, messageId: string): Promise<void>;
  /**
   * Starts editing one waiting message in place on this device: takes its
   * edit lease (another device's only with `takeOver`), so no Run takes it
   * while the person types. The editor renews the lease as `touch` is called
   * and ends it on `save` or `cancel`; a lease that lapsed is not an error
   * until a save finds the message already taken.
   */
  editWaitingMessage(
    threadId: string,
    messageId: string,
    options?: { readonly takeOver?: boolean },
  ): Promise<WaitingMessageEditor>;
  /** Ends whichever device's edit lease holds a waiting message, so its queue can move. */
  releaseWaitingMessage(threadId: string, messageId: string): Promise<void>;
  /**
   * Whether this device holds that edit lease: an editor open here, rather
   * than another device. Settled before the Host reports the take, so a
   * queue read never shows this device's own edit as someone else's.
   */
  ownsEditLease(leaseId: string): boolean;
  /** One page of a message's versions, newest first. */
  listMessageRevisions(
    threadId: string,
    messageId: string,
    before?: number,
  ): Promise<{ readonly revisions: readonly MessageRevisionView[]; readonly hasMore: boolean }>;
  /**
   * Reads the Host's durable pending-input truth into `snapshot.inputQueues`;
   * transcript pagination is not authoritative. Activating a Thread reads its
   * queue and every event that touches it reads again, so no surface calls
   * this itself.
   */
  loadThreadInputQueue(threadId: string): Promise<import("@opensteer/protocol").PersonalInputQueue>;
  loadMachineAccessHistory(input: {
    readonly before?: string;
    readonly limit: number;
    readonly runnerId: string;
  }): Promise<MachineAccessHistoryPage>;
  readonly retainBrowserViewer: (
    sessionId: string,
    surfaceId: string,
    options?: {
      // Only a holder whose own browser holds the tab may set this; other engines refuse to observe sleeping tabs.
      readonly asleep?: boolean;
      /** True when the person selected this tab interactively (marks personUsed on Control admission). */
      readonly selected?: boolean;
      /** False: keep the tab without a socket: no viewer to the Home. */
      readonly connect?: boolean;
    },
  ) => () => void;
  getAccess(signal?: AbortSignal): Promise<import("@opensteer/protocol").AccessView>;
  setAccess(
    change: import("@opensteer/protocol").AccessChange,
    expectedRevision?: string,
  ): Promise<import("../access/client.js").AccessSaveResult>;
  readonly retainBrowserWatch: (sessionId: string, surfaceId: string) => () => void;
  /** Authenticated WebSocket URL for the dedicated binary `/v1/media` plane. */
  readonly mediaWebSocketUrl?: () => string;
  /**
   * Opens the owner's live display socket for one phone session, under this
   * client's login as browser viewers are. The caller owns the socket; the
   * shared phone display streams pool it.
   */
  connectComputerDisplay(
    source: NativeViewerSource,
    options?: { readonly editing?: 1 },
  ): WebSocketClient;
  /**
   * The platform's lifecycle as this client applies it to its own sockets:
   * hidden, shown again, and each network change, after which every socket it
   * handed out is suspect. Owners of display sockets follow it the same way. A
   * client hidden when this is called says so at once.
   */
  subscribeLifecycle?(
    listener: (event: "background" | "foreground" | "network") => void,
  ): () => void;
  placeActivity(placeKey: string): readonly PlaceActivity[];
  subscribePlaceActivity(placeKey: string, listener: () => void): () => void;
  /** Every place with an agent present now, and any change to them (`actingTabCount`). */
  activePlaces(): Iterable<string>;
  subscribeActivePlaces(listener: () => void): () => void;
  /** Newest ordered place.entered for this nonterminal Run, independent of loaded history. */
  runPlace(runId: string): import("./run-place.js").RunPlace | null;
  subscribeRunPlace(runId: string, listener: () => void): () => void;
  readBrowserContextCandidate(sessionId: string, tabId: string): Promise<BrowserContextCandidate>;
  browserWatchState(sessionId: string, surfaceId: string): BrowserWatchState;
  /**
   * The interactive view of one exact tab, as `retainBrowserViewer(sessionId, surfaceId)`
   * holds it: connecting, live, or unavailable with the reason. Its changes reach
   * `browserFrames.subscribe(sessionId, listener, surfaceId)`.
   */
  subscribeBrowserViewer?: (
    sessionId: string,
    surfaceId: string,
    listener: () => void,
  ) => () => void;
  browserViewerState(sessionId: string, surfaceId: string): BrowserWatchState;
  subscribeBrowserWatch(sessionId: string, surfaceId: string, listener: () => void): () => void;
  /** A page tab's stored site icon, whether or not this device has the page awake. */
  readBrowserTabIcon(tabId: string, iconRef: string): Promise<string | null>;
  /** The icon a tab that has closed last showed, or null where that was another site's page. */
  readClosedTabIcon(tabId: string, site: string): Promise<string | null>;
  /**
   * A small still of a page tab from a picture the Home already carried, or none. `have` is the
   * revision this device holds, answered `unchanged` when it is still the newest. Reading it
   * starts no stream and never wakes the tab.
   */
  readBrowserTabStill(tabId: string, have?: string): Promise<BrowserTabStillResult>;
  /**
   * Direct authenticated HTTP image source for a persisted tab preview (`tab.preview`), keyed by
   * content-addressed `ref` for zero-RPC, offline-capable disk caching.
   */
  tabPreviewSource?(
    tabId: string,
    preview: import("@opensteer/core").TabPreview,
  ): import("./tab-preview.js").TabPreviewSource | null;
  /**
   * Refreshes the cached Authorization header (coalesced across cards) when a persisted preview
   * image fails to load with a stale or unprimed credential. Returns the current header if any.
   */
  refreshTabPreviewAuth?(): Promise<string | null>;
  /**
   * Uploads a tab preview image (JPEG/WebP/PNG) captured on this device (e.g. local phone WebView
   * or desktop tab) to the Host's persistent preview store.
   */
  uploadTabPreview?(
    tabId: string,
    bytes: Uint8Array,
    mediaType: "image/webp" | "image/jpeg" | "image/png",
    options?: {
      readonly generation?: number;
      readonly url?: string;
      readonly documentId?: string;
    },
  ): Promise<import("@opensteer/core").TabPreview | null>;
  /**
   * Only a person's explicit Retry may reopen a terminal realtime refusal.
   * When `resources` is named, reads each kind fresh from the Host and resolves
   * once those inventories have installed into the snapshot.
   */
  refresh(options?: {
    readonly retryConnection?: boolean;
    readonly resources?: readonly import("@opensteer/protocol/resources").PersonalResourceKind[];
  }): Promise<void>;
  /**
   * Records a choice the person made in setup or settings as what their next Thread starts
   * from, and updates the snapshot with the Host's merged answer. A pick made for a message or a
   * task is remembered by the Host with that command.
   */
  rememberExecution(choice: ExecutionChoice): Promise<ExecutionPreferences>;
  /**
   * Goes on after a stop: releases a held queue or, with `runId`, continues the task's latest
   * Run. Idempotent on the Host.
   */
  resumeThreadInputQueue(threadId: string, runId?: string): Promise<void>;
  /** Puts a waiting message in front of another, or at the back for null. */
  moveThreadInput(
    threadId: string,
    messageId: string,
    beforeMessageId: string | null,
  ): Promise<void>;
  recheckThreadStop(threadId: string): Promise<{ readonly proven: boolean }>;
  /** Ends what a task left running after its replies. Its computer hears it now, or once it is back. */
  stopBackgroundWork(threadId: string): Promise<void>;
  /** The latest output of what a task left running, by item id. */
  readBackgroundWork(threadId: string, signal: AbortSignal): Promise<ReadonlyMap<string, string>>;
  /**
   * What ends when the Cloud Computer's own Linux starts again; undefined while nobody can say it.
   * An older Home refuses it.
   */
  workspaceRunning(signal: AbortSignal): Promise<WorkspaceRunning>;
  /** Ends one service. Its computer hears it now, or once it is back. */
  stopKeptService(service: KeptService): Promise<void>;
  /** Files of a task's folder by name, on the computer that folder is on. */
  searchFiles(
    place: FileSearchPlace,
    query: string,
    signal: AbortSignal,
  ): Promise<FileSearchAnswer>;
  /** One piece of a file for a task's folder; `bringFile` sends a whole one. */
  putFile(
    piece: Omit<FilePutInput, "place"> & { readonly place: FileSearchPlace },
    bytes: Blob,
    signal: AbortSignal,
  ): Promise<FilePutAnswer>;
  sendBrowserCommand(sessionId: string, command: BrowserCommand): void;
  stopMachineAccessSession(sessionId: string): Promise<boolean>;
  /**
   * Promotes one of the reader's own queued messages into the Run the queue
   * read named as steerable. The snapshot's queue drops it at once and the
   * transcript shows it; the Host restores it to the queue if the Run refuses.
   * A lost answer is retried under the same key, never as a second promotion.
   */
  steerThreadInput(threadId: string, messageId: string): Promise<void>;
  /** Stops the task's current work: the Run under way when the Host receives it. */
  stopRun(threadId: string, expectedRunId?: string): Promise<void>;
  stopTask(threadId: string): Promise<void>;
  stopNode(threadId: string, nodeId: string): Promise<void>;
  subscribe(listener: () => void): () => void;
  updateThreadAccess(threadId: string, accessMode: ThreadAccessMode): Promise<ThreadSummary>;
  /** Changes a Thread's own account and model without a message. */
  updateThreadExecution(
    threadId: string,
    selection: Pick<ExecutionSelection, "harnessInstanceId" | "modelSelection">,
  ): Promise<ThreadSummary>;
  bindDeviceSession(input: {
    readonly machineId: string;
    readonly proof: import("@opensteer/protocol").DeviceSessionBindingProof;
  }): Promise<void>;
  attachIphoneScreen(
    input: IphoneScreenAttachInput,
  ): Promise<import("@opensteer/protocol").IphoneScreenAttachResult>;
  detachIphoneScreen(input: {
    readonly deviceId: string;
    readonly driverRunnerId?: string;
    readonly expectedGeneration: number;
    readonly idempotencyKey?: string;
  }): Promise<import("@opensteer/protocol").IphoneScreenDetachResult>;
  /** Dev mock preview only: executes a `window.opensteer` bridge call against a mock client. */
  handleAppBridgeMock?(
    pluginId: string,
    kind: "info" | "rpc",
    payload: Record<string, unknown>,
  ): Promise<unknown>;
}

export class HostClientRequestError extends Error {
  readonly code: string;
  /**
   * The Host's stable discriminator within that code, carried through
   * unchanged so a surface branches on `unsupported-version` rather than on
   * the sentence beside it. Undefined for refusals that need no distinction.
   */
  readonly reason: string | undefined;
  /** The Host's own word on whether the same call may succeed later. */
  readonly retryable: boolean;
  readonly status: number;
  readonly provenance: import("../connections/operation-error.js").ClientFailureProvenance;

  constructor(options: {
    readonly code: string;
    readonly message: string;
    readonly reason?: string;
    readonly retryable?: boolean;
    readonly status: number;
    readonly provenance?: import("../connections/operation-error.js").ClientFailureProvenance;
  }) {
    super(options.message);
    this.name = "HostClientRequestError";
    this.code = options.code;
    this.reason = options.reason;
    this.retryable = options.retryable ?? false;
    this.status = options.status;
    this.provenance = options.provenance ?? failureProvenance(options.reason ?? "");
  }
}

/**
 * Whether the Host answered no, rather than the answer never arriving. A
 * refused command changed nothing and may be changed and sent anew; anything
 * else may have landed, so it is only ever repeated as the same command.
 */
export function isHostRefusal(error: unknown): boolean {
  return (
    error instanceof HostClientRequestError &&
    error.provenance === "host" &&
    error.status < 500 &&
    error.status !== 408 &&
    error.status !== 429
  );
}

/**
 * Every HostSnapshot field a resource detail fills, with the kinds it reads. A real client's
 * snapshot watches these kinds the first time anything reads the field, so a screen that shows
 * one never stays empty for want of a separate watch.
 */
export const resourceBackedFields = {
  personalSettings: ["settings"],
  quietTaskDays: ["settings"],
  taskGroups: ["settings"],
  executionPreferences: ["settings"],
  voiceThreadId: ["settings"],
  company: ["settings"],
  identityConfig: ["identity"],
  ownerProfile: ["owner-profile"],
  environments: ["environment", "harness-catalog"],
  machines: ["machine"],
  deviceConnectedNotices: ["machine"],
  agentAccessNotices: ["machine"],
  removedDevices: ["machine"],
  machineRevision: ["machine"],
  harnesses: ["harness"],
  tabs: ["tab", "tab-layout"],
  browserSignInCopies: ["browser-profile"],
  browserProfiles: ["browser-profile"],
  engineSignInProfiles: ["browser-profile"],
  browserProfileDeletions: ["browser-profile"],
  browserPlacements: ["browser-placement"],

  browserExit: ["browser-placement"],
  browserProfileHomes: ["browser-home"],
  browserAvailable: ["browser-availability"],
  ownBrowserStarting: ["browser-availability"],
} as const satisfies Partial<
  Record<
    keyof HostSnapshot,
    readonly import("@opensteer/protocol/resources").PersonalResourceKind[]
  >
>;
