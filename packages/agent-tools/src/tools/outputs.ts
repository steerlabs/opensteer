import { directOutput } from "./tabs.js";
import {
  commandRequestOutcomeSchema,
  AgentOperationIdSchema,
  CommandAgentStatusSchema,
  RequestCancellationReasonSchema,
} from "@opensteer/core";
import { TabIdSchema } from "@opensteer/core";
import { AppSchema, AppListItemSchema } from "@opensteer/core";
import {
  WorkspaceReturnSchema,
  WorkspaceSnapshotSchema,
  WorkspaceStatusSchema,
  AgentBrowserSessionSummarySchema,
} from "@opensteer/protocol";
import { z } from "zod";
import {
  AppIdSchema,
  AssignmentIdSchema,
  AssignmentStatusSchema,
  BrowserProfileIdSchema,
  DeviceIdSchema,
  DelegationModelChoiceSchema,
  ExecutionNodeViewSchema,
  HarnessIdSchema,
  HarnessInstanceIdSchema,
  MessageIdSchema,
  AllowedModelsSchema,
  QuietTaskDaysSchema,
  TaskGroupViewSchema,
  IdleCompactionPolicyViewSchema,
  UsageLimitRecoveryPolicyViewSchema,
  ModelIdSchema,
  ModelProviderIdSchema,
  ModelSelectionSchema,
  PersonQuestionRecordSchema,
  PlaceContentPartSchema,
  ProviderSessionIdSchema,
  RequestIdSchema,
  RequestKindSchema,
  RequestStatusSchema,
  RequestPresentationSchema,
  RequestAnswererViewSchema,
  MessageAuthorViewSchema,
  TriggerIdSchema,
  RunSchema,
  TaskWorkSchema,
  ThreadDoneBySchema,
  ThreadIdSchema,
  PersonNameSchema,
  TriggerOccurrenceIdSchema,
  ThreadSchema,
  ThreadAccessModeSchema,
} from "@opensteer/core";
import {
  AutomationSecretNameSchema,
  MAX_AUTOMATION_SECRETS,
  TriggerScriptEventSchema,
  TriggerViewSchema,
  TriggerRevisionViewSchema,
  TriggerOccurrenceViewSchema,
  TriggerSummaryViewSchema,
  TriggerWatchActivationViewSchema,
  TriggerWebhookAddressViewSchema,
} from "@opensteer/triggers";
import { AgentLinkSchema } from "./agent-links.js";
export { AgentLinkSchema } from "./agent-links.js";

const AiAccountModelOptionSchema = z.union([
  z.object({
    id: z.string().min(1).max(100),
    values: z.array(z.string().max(255)).min(1).max(32),
    default: z.string().max(255).optional(),
  }),
  z.object({
    id: z.string().min(1).max(100),
    values: z.tuple([z.literal(false), z.literal(true)]),
    default: z.boolean().optional(),
  }),
]);
export const AiAccountModelSchema = z.object({
  modelId: ModelIdSchema,
  providerId: ModelProviderIdSchema,
  displayName: z.string().min(1).max(120).optional(),
  options: z.array(AiAccountModelOptionSchema).min(1).max(16).optional(),
});
export type AiAccountModel = z.infer<typeof AiAccountModelSchema>;
export const AiAccountStatusSchema = z.enum([
  "disabled",
  "disconnected",
  "unreported",
  "ready",
  "authentication-required",
  "preparing",
  "unavailable",
  "error",
]);
export type AiAccountStatus = z.infer<typeof AiAccountStatusSchema>;
const AiAccountModelLimitsSchema = z.object({
  contextWindow: z.number().int().positive(),
  maxOutputTokens: z.number().int().positive().optional(),
});
const AiAccountSchema = z.object({
  aiAccountId: HarnessInstanceIdSchema,
  computerId: DeviceIdSchema.optional(),
  name: z.string().min(1).max(120),
  engine: HarnessIdSchema,
  enabled: z.boolean(),
  isDefault: z.boolean(),
  status: AiAccountStatusSchema,
  detail: z.string().min(1).max(500).optional(),
  lightModel: DelegationModelChoiceSchema.optional(),
  models: z.array(AiAccountModelSchema).max(8),
  modelsOmitted: z.number().int().nonnegative(),
  modelLimits: z.record(z.string(), AiAccountModelLimitsSchema).optional(),
});
const AiAccountModelChoiceSchema = z.object({
  modelId: ModelIdSchema,
  providerId: ModelProviderIdSchema,
  options: ModelSelectionSchema.shape.options,
});
export const AiAccountListOutputSchema = z.object({
  accounts: z
    .array(AiAccountSchema)
    .max(64)
    .refine((rows) => rows.reduce((count, row) => count + row.models.length, 0) <= 40),
  nextCursor: z.string().min(1).max(2_048).optional(),
  cursorKind: z.enum(["accounts", "models"]).optional(),
  delegationDefault: z
    .object({ aiAccountId: HarnessInstanceIdSchema, model: AiAccountModelChoiceSchema })
    .optional(),
  accessCeiling: ThreadAccessModeSchema,
  limits: z.object({
    maxWaitMs: z.number().int(),
    taskDeadlineAt: z.string().nullable(),
  }),
});
export type AiAccountListOutput = z.infer<typeof AiAccountListOutputSchema>;
export const DefaultsOutputSchema = z.object({
  allowedModels: AllowedModelsSchema.optional(),
  accessMode: ThreadAccessModeSchema,
  selection: z
    .object({ aiAccountId: HarnessInstanceIdSchema, model: AiAccountModelChoiceSchema })
    .nullable(),
});
export const DefaultsReadOutputSchema = DefaultsOutputSchema.extend({
  quietTaskDays: QuietTaskDaysSchema,
  /** In the order they stand in the person's list, top first. */
  taskGroups: z.array(TaskGroupViewSchema.omit({ orderKey: true, pinned: true })),
  aiSetup: z.enum(["due", "done"]).nullable(),
  idleCompactionPolicy: IdleCompactionPolicyViewSchema,
  usageLimitRecovery: UsageLimitRecoveryPolicyViewSchema,
  /** Null until the person sets one in Settings → Account. */
  ownerName: PersonNameSchema.nullable(),
  ownerNameVersion: z.string().nullable(),
});
export const DefaultsUpdateOutputSchema = DefaultsOutputSchema.partial().extend({
  ok: z.literal(true),
});

export const WindowSchema = z.object({
  byteCount: z.number(),
  hasMore: z.boolean(),
  itemCount: z.number(),
  nextCursor: z.string().nullable(),
  totalItems: z.number(),
  taskId: ThreadIdSchema.optional(),
});
const task = ThreadSchema.shape;
const PageSchema = { hasMore: z.boolean(), nextCursor: z.string().nullable() };

export const ThreadDetailSchema = z.object({
  work: TaskWorkSchema.optional(),
  link: AgentLinkSchema.optional(),
  id: task.id,
  title: task.title,
  status: task.status,
  purpose: task.purpose,
  aiAccountId: task.harnessInstanceId,
  modelSelection: task.modelSelection,
  accessMode: task.accessMode,
  parentTaskId: task.parentThreadId,
  pendingRequests: task.pendingRequests,
  inputQueuePaused: task.inputQueuePaused,
  folder: task.folder,
  groupId: task.groupId,
  chat: task.chat,
  icon: task.icon,
  color: task.color.optional(),
  listed: task.listed.optional(),
  doneAt: task.doneAt,
  doneBy: ThreadDoneBySchema.nullable().optional(),
  lastVisitedAt: task.lastVisitedAt.optional(),
  createdAt: task.createdAt,
  updatedAt: task.updatedAt,
});
export const ThreadSummarySchema = z.object({
  work: TaskWorkSchema.optional(),
  link: AgentLinkSchema.optional(),
  delegationId: AssignmentIdSchema.nullable(),
  doneAt: task.doneAt.optional(),
  doneBy: ThreadDoneBySchema.nullable().optional(),
  lastVisitedAt: task.lastVisitedAt.optional(),
  id: ThreadIdSchema,
  accessMode: task.accessMode.optional(),
  color: task.color.optional(),
  createdAt: task.createdAt.optional(),
  folder: task.folder,
  groupId: task.groupId,
  icon: task.icon,
  parentTaskId: task.parentThreadId,
  pendingRequests: task.pendingRequests,
  status: task.status,
  taskStatus: AssignmentStatusSchema.nullable(),
  title: z.string().nullable(),
  updatedAt: task.updatedAt,
  newMessages: z.number().int().positive().optional(),
  firstNewAt: task.updatedAt.optional(),
  questionsAnswered: z.number().int().positive().optional(),
  questionsDismissed: z.number().int().positive().optional(),
});
export const ThreadListOutputSchema = z.object({
  tasks: z.array(ThreadSummarySchema).max(50),
  ...PageSchema,
});
export const TaskSchema = z.object({
  link: AgentLinkSchema.optional(),
  delegationId: AssignmentIdSchema.nullable(),
  taskId: ThreadIdSchema,
  runId: RunSchema.shape.id.nullable(),
  runStatus: RunSchema.shape.status.nullable(),
  status: AssignmentStatusSchema,
  title: z.string(),
  objective: z.string().nullable(),
  delivery: z.enum(["pending", "returned-here", "inbox-claimed"]).optional(),
  next: z.string().optional(),
  result: z.string().nullable(),
  pendingRequests: task.pendingRequests,
  parentTaskId: ThreadIdSchema.nullable(),
  createdAt: task.createdAt,
  finishedAt: z.string().nullable(),
});
export const ThreadMessageOutputSchema = z.object({
  workspaceReturn: WorkspaceReturnSchema.optional(),
  next: z.string().optional(),
  paused: z.boolean().optional(),
  link: AgentLinkSchema.optional(),
  delegationId: AssignmentIdSchema.nullable(),
  disposition: z.enum(["cancelled", "pending", "steering", "run-queued"]),
  messageId: MessageIdSchema,
  runId: RunSchema.shape.id.nullable(),
});
export const ThreadInterruptOutputSchema = z.object({
  scope: z.enum(["run", "task-and-delegations"]).optional(),
  queuePaused: z.boolean().optional(),
  next: z.string().optional(),
  link: AgentLinkSchema.optional(),
  interruptedRunId: RunSchema.shape.id.nullable(),
  interruptedRunIds: z.array(RunSchema.shape.id).optional(),
  unconfirmedRunIds: z.array(RunSchema.shape.id).optional(),
});
export const TaskDecisionSchema = z.object({
  status: z.literal("pending"),
  requestId: RequestIdSchema,
  link: AgentLinkSchema,
  waitingFor: z.enum(["approval", "person-action"]),
  next: z.string(),
});
export const TaskDecisionFields = {
  requestId: RequestIdSchema.optional(),
  requestLink: AgentLinkSchema.optional(),
  waitingFor: z.enum(["approval", "person-action"]).optional(),
};
export const ThreadUpdateOutputSchema = z.object({
  taskId: ThreadIdSchema.optional(),
  status: z.literal("partial").optional(),
  next: z.string().optional(),
  applied: z.array(z.enum(["title", "done"])).optional(),
  remaining: z.array(z.enum(["title", "done"])).optional(),
  link: AgentLinkSchema.optional(),
  title: task.title,
  doneAt: task.doneAt,
  doneWhenRunEnds: z.boolean(),
});
export const PluginInstallOutputSchema = z.object({
  pluginId: z.string().nullable(),
  issues: z
    .array(
      z.object({
        message: z.string().optional(),
        component: z.enum(["manifest", "mcp", "skill"]).optional(),
        entry: z.string().nullable().optional(),
        severity: z.string().optional(),
        code: z.string().optional(),
      }),
    )
    .optional(),
});
export const PersonMessageOutputSchema = z.object({
  messageId: MessageIdSchema,
  link: AgentLinkSchema.optional(),
});
export const PersonShowOutputSchema = z.object({
  ...directOutput,
  status: z.enum([
    ...directOutput.status.unwrap().options,
    ...WorkspaceStatusSchema.options,
    "no-screen-open",
    "already-requested",
  ]),
  screenId: z.string().optional(),
  foreground: z.boolean().optional(),
  view: WorkspaceSnapshotSchema.optional(),
  link: z.string().optional(),
});
const [humanAuthor, agentAuthor, triggerAuthor, watchAuthor, platformAuthor, connectionAuthor] =
  MessageAuthorViewSchema.options;
/** Authors as tools present them: an agent names its task, an automation or watch its automation. */
const ToolMessageAuthorSchema = z.discriminatedUnion("kind", [
  humanAuthor,
  agentAuthor.omit({ threadId: true }).extend({ taskId: ThreadIdSchema }),
  triggerAuthor.omit({ triggerId: true }).extend({ automationId: TriggerIdSchema }),
  watchAuthor.omit({ triggerId: true }).extend({ automationId: TriggerIdSchema }),
  platformAuthor,
  connectionAuthor,
]);
const [deviceAnswerer, agentAnswerer] = RequestAnswererViewSchema.options;
const ToolRequestAnswererSchema = z.union([
  deviceAnswerer,
  agentAnswerer.omit({ threadId: true }).extend({ taskId: ThreadIdSchema }),
]);
type ToolMessageAuthor = z.infer<typeof ToolMessageAuthorSchema>;
export function toolMessageAuthor(
  author: z.infer<typeof MessageAuthorViewSchema>,
): ToolMessageAuthor {
  if (author.kind === "agent") {
    const { threadId, ...rest } = author;
    return { ...rest, taskId: threadId };
  }
  if (author.kind === "trigger" || author.kind === "watch") {
    const { triggerId, ...rest } = author;
    return { ...rest, automationId: triggerId };
  }
  return author;
}
export function toolRequestAnswerer(
  answerer: z.infer<typeof RequestAnswererViewSchema>,
): z.infer<typeof ToolRequestAnswererSchema> {
  if (!("kind" in answerer)) return answerer;
  const { threadId, ...rest } = answerer;
  return { ...rest, taskId: threadId };
}
export const RequestOutputSchema = z.object({
  link: AgentLinkSchema.optional(),
  id: RequestIdSchema,
  kind: RequestKindSchema,
  // A command Request reads its value-free status, as every agent surface does.
  status: z.union([RequestStatusSchema, CommandAgentStatusSchema]),
  type: z.string().optional(),
  waitingFor: z.enum(["approval", "person-action", "answer", "execution"]).optional(),
  profile: z.object({ id: BrowserProfileIdSchema, name: z.string() }).optional(),
  cancellationReason: RequestCancellationReasonSchema.optional(),
  outcome: commandRequestOutcomeSchema.optional(),
  reason: z.string().nullable().optional(),
  originatingTaskId: ThreadIdSchema.nullable().optional(),
  connectionId: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string().optional(),
  resolvedAt: z.string().nullable().optional(),
  title: z.string().optional(),
  revision: z.string().optional(),
  presentation: RequestPresentationSchema.optional(),
  question: PersonQuestionRecordSchema.optional(),
  settlementProvenance: ToolRequestAnswererSchema.nullable().optional(),
});
export const RequestListOutputSchema = z.object({
  requests: z.array(RequestOutputSchema),
  window: WindowSchema.partial({ totalItems: true }),
});
export const RequestWithdrawOutputSchema = z.object({
  request: RequestOutputSchema,
  next: z.string().optional(),
  replayed: z.boolean().optional(),
  timedOut: z.boolean().optional(),
  deliveredHere: z.boolean().optional(),
});
/**
 * What a connected agent's ask_person, saved_login_request or card_request reports: its operation,
 * not a task.
 */
export const AgentPersonOutputSchema = z.object({
  link: AgentLinkSchema.optional(),
  replayed: z.boolean().optional(),
  operationId: AgentOperationIdSchema,
  requestId: RequestIdSchema.nullable().optional(),
  status: z.enum(["pending", "completed", "failed", "unknown"]),
  summary: z.record(z.string(), z.unknown()).nullable().optional(),
  next: z.string().optional(),
  answer: z.string().optional(),
  loginStatus: z.string().optional(),
  loginRef: z.string().optional(),
  cardStatus: z.string().optional(),
  cardRef: z.string().optional(),
  reason: z.string().optional(),
});

export const RequestCreationOutputSchema = z.object({
  question: PersonQuestionRecordSchema.optional(),
  link: AgentLinkSchema.optional(),
  kind: RequestKindSchema,
  replayed: z.boolean(),
  requestId: RequestIdSchema.nullable(),
  status: RequestStatusSchema.or(z.literal("blocked")),
  next: z.string().min(1),
});
export const BrowserProfileOutputSchema = z.object({
  id: BrowserProfileIdSchema,
  name: z.string(),
  home: z
    .object({
      computerId: DeviceIdSchema.optional(),
      name: z.string().optional(),
      reachable: z.boolean(),
    })
    .nullable(),
});
export const BrowserProfileListOutputSchema = z.object({
  profiles: z.array(BrowserProfileOutputSchema),
  sites: z.array(z.object({ site: z.string() })).optional(),
});
const BrowserRequestOutputSchema = RequestCreationOutputSchema.omit({ replayed: true }).extend({
  replayed: z.boolean().optional(),
  site: z.string(),
  reason: z.string().optional(),
});
export const CopyChromeCookiesOutputSchema = BrowserRequestOutputSchema.extend({
  cookiesStatus: z.enum(["pending", "declined", "copied", "unavailable"]),
  sourceName: z.string().optional(),
  profileName: z.string().nullable().optional(),
}).refine(
  ({ cookiesStatus, sourceName, profileName, reason, requestId, status }) =>
    (cookiesStatus === "copied"
      ? sourceName !== undefined && profileName !== undefined
      : sourceName === undefined && profileName === undefined) &&
    (cookiesStatus === "unavailable" ? reason !== undefined : reason === undefined) &&
    (requestId !== null || status === (cookiesStatus === "copied" ? "fulfilled" : "blocked")) &&
    (cookiesStatus !== "pending" || requestId !== null),
  "Cookie details and request status must match the cookie outcome",
);
export const UseSavedLoginOutputSchema = BrowserRequestOutputSchema.extend({
  loginStatus: z.enum(["pending", "declined", "ready", "unavailable"]),
  loginRef: z.string().optional(),
  account: z.string().optional(),
}).refine(
  ({ loginStatus, loginRef, account, reason, requestId, status }) =>
    (loginStatus === "ready"
      ? loginRef !== undefined && account !== undefined
      : loginRef === undefined && account === undefined) &&
    (loginStatus === "unavailable" ? reason !== undefined : reason === undefined) &&
    (requestId !== null || status === (loginStatus === "ready" ? "fulfilled" : "blocked")) &&
    (loginStatus !== "pending" || requestId !== null),
  "Login details and request status must match the login outcome",
);
export const BrowserSessionSchema = AgentBrowserSessionSummarySchema;
export const BrowserSessionListOutputSchema = z.object({ sessions: z.array(BrowserSessionSchema) });
export const BrowserSessionOpenOutputSchema = z.object({
  session: BrowserSessionSchema,
  wasExisting: z.boolean(),
});
export const BrowserSessionCloseOutputSchema = z.object({
  closed: z.boolean(),
  sessionId: z.string().nullable(),
});

export const SafeTriggerSchema = TriggerViewSchema.omit({
  webhookRouteKey: true,
  anchorThreadId: true,
  createdByThreadId: true,
}).extend({
  link: AgentLinkSchema.optional(),
  taskId: ThreadIdSchema,
  createdByTaskId: ThreadIdSchema.nullable(),
});
const AutomationRevisionSchema = TriggerRevisionViewSchema.omit({
  triggerId: true,
  createdByThreadId: true,
}).extend({ automationId: TriggerViewSchema.shape.id, createdByTaskId: ThreadIdSchema.nullable() });
const AutomationOccurrenceSchema = TriggerOccurrenceViewSchema.omit({
  triggerId: true,
  environmentId: true,
  event: true,
}).extend({
  event: z.object(TriggerScriptEventSchema.omit({ trigger: true }).shape).extend({
    automation: z
      .object(TriggerScriptEventSchema.shape.trigger.omit({ anchorThreadId: true }).shape)
      .extend({ taskId: ThreadIdSchema }),
  }),
  automationId: TriggerViewSchema.shape.id,
});
const AutomationWatchSchema = TriggerWatchActivationViewSchema.omit({
  triggerId: true,
  environmentId: true,
  anchorThreadId: true,
}).extend({
  taskId: ThreadIdSchema,
  automationId: TriggerViewSchema.shape.id,
});
export const AutomationSummarySchema = TriggerSummaryViewSchema.omit({
  webhookRouteKey: true,
  anchorThreadId: true,
  anchorThreadTitle: true,
  createdByThreadId: true,
}).extend({
  taskId: ThreadIdSchema,
  taskTitle: z.string(),
  latestOccurrence: TriggerSummaryViewSchema.shape.latestOccurrence
    .unwrap()
    .omit({ environmentId: true })
    .nullable(),
  link: AgentLinkSchema.optional(),
  createdByTaskId: ThreadIdSchema.nullable(),
});
export const TriggerOutputSchema = z.object({
  next: z.string().optional(),
  action: z.string().optional(),
  automation: SafeTriggerSchema.optional(),
  revision: AutomationRevisionSchema.optional(),
  automations: z.array(AutomationSummarySchema).optional(),
  occurrences: z.array(AutomationOccurrenceSchema).optional(),
  occurrence: AutomationOccurrenceSchema.optional(),
  watch: AutomationWatchSchema.nullable().optional(),
  canceledOccurrenceIds: z.array(TriggerOccurrenceIdSchema).optional(),
  activation: AutomationWatchSchema.nullable().optional(),
  taskTitle: z.string().optional(),
  createdByTaskTitle: z.string().nullable().optional(),
  downstreamRuns: z
    .array(
      z.object({
        occurrenceId: TriggerOccurrenceIdSchema,
        run: z
          .object(
            RunSchema.omit({
              environmentId: true,
              harnessInstanceId: true,
              assignmentId: true,
              threadId: true,
              replyTarget: true,
            }).shape,
          )
          .extend({
            link: AgentLinkSchema.optional(),
            taskId: ThreadIdSchema,
            aiAccountId: HarnessInstanceIdSchema,
            delegationId: AssignmentIdSchema.nullable(),
          }),
        taskTitle: z.string(),
      }),
    )
    .max(100)
    .optional(),
  downstreamRunsTruncated: z.boolean().optional(),
  replayed: z.boolean().optional(),
  secretNames: z.array(AutomationSecretNameSchema).max(MAX_AUTOMATION_SECRETS).optional(),
  webhook: TriggerWebhookAddressViewSchema.nullable().optional(),
});

export const TriggerWriteOutputSchema = z.union([
  z.object({
    status: z.enum([
      "pending",
      "declined",
      "withdrawn",
      "closed",
      "answered",
      "person-says-done",
      "done-by-person",
    ]),
    requestId: RequestIdSchema,
    link: AgentLinkSchema.optional(),
    waitingFor: z.enum(["approval", "person-action"]).optional(),
    onPending: z.enum(["hold", "notify", "return"]).optional(),
    accessNote: z.string().optional(),
    action: z.string().optional(),
    next: z.string().optional(),
    outcome: z.unknown().optional(),
  }),
  TriggerOutputSchema.extend({
    accessNote: z.string().optional(),
    webhook: z.object({ scope: z.enum(["public", "local"]), url: z.url() }).optional(),
  }),
]);

export { AgentMediaContentSchema, ComputerUseOutputSchema } from "./computer-outputs.js";

/** A timeline entry addressed by its stable item ID. */
export const ThreadItemSchema = z.object({
  subagentId: ExecutionNodeViewSchema.shape.id.optional(),
  link: AgentLinkSchema.optional(),
  itemId: z.string(),
  type: z.string(),
  status: z.string(),
  runId: RunSchema.shape.id.nullable(),
  author: ToolMessageAuthorSchema.optional(),
  title: z.string().nullable(),
  text: z.string().nullable(),
  textTruncated: z.boolean(),
  textState: z.enum(["complete", "cut", "withheld", "oversized", "absent"]).optional(),
  nextTextOffset: z.number().int().nonnegative().nullable(),
  places: z.array(PlaceContentPartSchema).max(64).optional(),
  createdAt: z.string(),
});
export type ThreadItem = z.infer<typeof ThreadItemSchema>;

export const ThreadWaitOutputSchema = z.object({
  workspaceReturn: WorkspaceReturnSchema.optional(),
  afterMessageId: MessageIdSchema.optional(),
  next: z.string().optional(),
  work: TaskWorkSchema.optional(),
  status: z.enum(["running", "settled", "offline", "timed_out"]),
  pendingRequest: z
    .object({ id: z.string(), kind: z.string(), link: AgentLinkSchema.optional() })
    .optional(),
  run: z
    .object({
      id: RunSchema.shape.id,
      status: RunSchema.shape.status,
      link: AgentLinkSchema.optional(),
    })
    .optional(),
  items: z.array(ThreadItemSchema).max(100),
  hasMore: z.boolean(),
  task: TaskSchema.optional(),
});
export const ThreadConfigureOutputSchema = z.object({
  next: z.string().optional(),
  link: AgentLinkSchema.optional(),
  taskId: ThreadIdSchema,
  aiAccountId: HarnessInstanceIdSchema,
  modelSelection: z.object({
    modelId: ModelIdSchema,
    providerId: ModelProviderIdSchema,
    options: ModelSelectionSchema.shape.options,
  }),
  providerSessionId: ProviderSessionIdSchema.nullable(),
});
export const ThreadQueueOutputSchema = z.object({
  wasPaused: z.boolean().optional(),
  action: z.enum(["list", "cancel", "move", "steer", "resume"]).optional(),
  affectedMessageId: MessageIdSchema.optional(),
  next: z.string().optional(),
  link: AgentLinkSchema.optional(),
  paused: z.boolean(),
  items: z
    .array(
      z.object({
        link: AgentLinkSchema.optional(),
        messageId: MessageIdSchema,
        revision: z.number().int().nonnegative(),
        author: ToolMessageAuthorSchema,
        preview: z.string().max(500),
        truncated: z.boolean(),
        canCancel: z.boolean(),
        canMove: z.boolean(),
        canSteer: z.boolean(),
      }),
    )
    .max(100),
});

export const SubagentCancelOutputSchema = z.object({
  subagentId: ExecutionNodeViewSchema.shape.id,
  status: z.literal("stopping"),
});

export const ThreadReadOutputSchema = z
  .object({
    subagent: ExecutionNodeViewSchema.optional(),
    task: ThreadDetailSchema,
    next: z.string().optional(),
    recentRuns: z
      .array(
        z.object({
          link: AgentLinkSchema.optional(),
          runId: RunSchema.shape.id,
          status: RunSchema.shape.status,
          delegationId: AssignmentIdSchema.nullable(),
          modelId: ModelIdSchema,
          createdAt: z.string(),
          startedAt: z.string().nullable(),
          completedAt: z.string().nullable(),
          /** Why it failed. */
          failure: z.object({ code: z.string(), message: z.string() }).optional(),
        }),
      )
      .max(50),
    recentPlaces: z
      .array(
        z.object({
          runId: RunSchema.shape.id,
          tabId: TabIdSchema,
          title: z.string(),
          site: z.string().nullable(),
        }),
      )
      .max(10),
    pendingRequests: z.array(RequestOutputSchema).max(25).optional(),
    pendingRequestsTruncated: z.boolean().optional(),
    items: z.array(ThreadItemSchema).max(100),
    ...PageSchema,
  })
  .refine(
    (result) => new TextEncoder().encode(JSON.stringify(result)).byteLength <= 432 * 1024,
    "Task history exceeds the agent output byte limit",
  );

export const UseCardOutputSchema = BrowserRequestOutputSchema.extend({
  cardStatus: z.enum(["pending", "declined", "ready", "unavailable", "needs-approval"]),
  cardRef: z.string().optional(),
  brand: z.string().optional(),
  lastFour: z.string().optional(),
}).refine(
  ({ cardStatus, cardRef, brand, lastFour, reason, requestId, status }) =>
    (cardStatus === "ready"
      ? cardRef !== undefined && brand !== undefined && lastFour !== undefined
      : cardRef === undefined && brand === undefined && lastFour === undefined) &&
    (cardStatus === "unavailable" ? reason !== undefined : reason === undefined) &&
    (requestId !== null || status === (cardStatus === "ready" ? "fulfilled" : "blocked")) &&
    (cardStatus !== "pending" || requestId !== null),
  "Card details and request status must match the card outcome",
);
export type UseCardOutput = z.infer<typeof UseCardOutputSchema>;

export const AppPublishOutputSchema = z.object({
  appId: AppIdSchema,
  version: z.number().int().positive(),
});
export const AppListOutputSchema = z.object({ apps: z.array(AppListItemSchema).max(500) });
export const AppLifecycleOutputSchema = z.object({ app: z.object(AppSchema.shape) });
export const AppDeleteOutputSchema = z.object({ appId: AppIdSchema, deleted: z.literal(true) });
