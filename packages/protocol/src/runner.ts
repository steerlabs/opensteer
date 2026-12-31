import {
  BrowserExitTargetSchema,
  ExitKey,
  ExitRevision,
} from "@opensteer/control-plane-protocol/browser-exit";
import {
  HostAppRequestSchema,
  HostAppsSyncSchema,
  RunnerAppResultSchema,
  RunnerAppStateSchema,
  RunnerAppsSyncResultSchema,
} from "./apps.js";
import { RunMaintenanceSchema, isLoopbackHostname } from "@opensteer/core";
import { DelegationModelChoiceSchema } from "@opensteer/core";
import { ComputerFolderSchema, ThreadFolderSchema } from "@opensteer/core";
import { RunnerSkillMetadataReportSchema } from "./runner-skill-metadata.js";
import {
  DriverBackendSchema,
  InputScopeSchema,
  computerUseDriverProtocolVersion,
} from "./computer-use-driver.js";
import { RunnerSettingsReportSchema } from "./runner-agent-home-settings.js";

import { HostRunFileRequestSchema, RunnerRunFileResultSchema } from "./run-files.js";
import {
  AgentHomeHandoverOfferSchema,
  AgentInstructionsTextSchema,
  HostHomeFileRequestSchema,
  HostOutputImageUploadSchema,
  RunnerAgentHomeReportSchema,
  RunnerHomeFileResultSchema,
  RunnerOutputImagePublishSchema,
} from "./home-files.js";
import { ChannelRuntimeCapabilitySchema } from "@opensteer/channel-core";
import {
  AssignmentRunContextSchema,
  CommandIdSchema,
  DeviceFactsSchema,
  EnvironmentIdSchema,
  ExecutionNodeIdSchema,
  HarnessIdSchema,
  HarnessInstanceIdSchema,
  HarnessInstanceStateKindSchema,
  HarnessRuntimeRevisionSchema,
  IsoDateTimeSchema,
  LiveRunProgressSchema,
  messageAuthorCanWriteKind,
  MessageAuthorSchema,
  MessageContentSchema,
  MessageIdSchema,
  MessageKindSchema,
  MessageOriginSchema,
  MessageQuoteSchema,
  MessageSchema,
  ModelIdSchema,
  ModelProviderIdSchema,
  ModelSelectionSchema,
  ProviderContinuationIdentitySchema,
  ProviderContinuationIdentityViewSchema,
  ProviderSessionIdSchema,
  RequestIdSchema,
  RequestResponseSchema,
  RunIdSchema,
  RunnerCapabilitySchema,
  runnerEventDataSchemas,
  RunnerIdSchema,
  RunThreadStateSchema,
  SequenceSchema,
  ThreadAccessModeSchema,
  ThreadIdSchema,
  threadReportBatchMaxEntries,
  threadReportBatchMaxSerializedBytes,
  TaskPurposeSchema,
  TriggerIdSchema,
  TriggerOccurrenceIdSchema,
  TriggerRevisionIdSchema,
  TriggerWatchActivationIdSchema,
  UserIdSchema,
  utf8ByteLength,
  type EnvironmentId,
  type Run,
} from "@opensteer/core";
import { ComputerAppPlatformSchema } from "@opensteer/integration-core/computer-app";
import { TriggerExecutionOutputSchema, TriggerScriptEventSchema } from "@opensteer/triggers/models";
import { AutomationScriptSchema } from "@opensteer/triggers/script";
import { z } from "zod";
import { PinnedPluginSchema, RunAgentToolsPlanSchema, RunPluginsPlanSchema } from "./run-plans.js";
import { RunAttachmentPlanSchema } from "./attachments.js";
import { BrowserEngineSchema } from "./browser-profile-storage.js";
import { CorrelationIdSchema, ProtocolErrorSchema } from "./common.js";
import { iphoneIntegrationsProtocolVersion, iphoneOutdatedReason } from "./iphone-apps.js";
import { RunnerAuxiliaryRequestIdSchema, RunnerAuxiliaryTicketSchema } from "./runner-auxiliary.js";
import {
  RunnerAuxiliaryModuleSchema,
  RunnerBootIdSchema,
  RunnerChallengeIdSchema,
  RunnerConnectionFenceSchema,
  RunnerDeviceSchema,
  RunnerModuleNameSchema,
  type RunnerConnectionFence,
  type RunnerModuleName,
} from "./runner-identity.js";
import { MachineAccessRunContextSchema, RunnerShellModuleSchema } from "./shell.js";
import {
  VoiceRefusalReasonSchema,
  VoiceSayIdSchema,
  VoiceSayTextSchema,
  VoiceSdpSchema,
  VoiceSessionIdSchema,
  VoiceViewSchema,
} from "./voice.js";

/** Who an account of an engine talks to; see `HarnessSourceDescriptorSchema`. */
export const HarnessSourceIdSchema = z
  .string()
  .regex(/^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/)
  .max(100);

export const runHistoryMaxMessages = 200;
export const runHistoryMaxSerializedBytes = 384 * 1_024;
export const runHarnessConfigMaxSerializedBytes = 128 * 1_024;

const RunHarnessConfigSchema = z.unknown().refine((config) => {
  try {
    const serialized = JSON.stringify(config);
    return (
      serialized !== undefined &&
      new TextEncoder().encode(serialized).byteLength <= runHarnessConfigMaxSerializedBytes
    );
  } catch {
    return false;
  }
}, `Harness configuration must not exceed ${runHarnessConfigMaxSerializedBytes} serialized bytes`);

export const RunHistoryWindowSchema = z.strictObject({
  byteCount: z.number().int().nonnegative().max(runHistoryMaxSerializedBytes),
  hasEarlier: z.boolean(),
  itemCount: z.number().int().nonnegative().max(runHistoryMaxMessages),
});
export type RunHistoryWindow = z.infer<typeof RunHistoryWindowSchema>;

export const RunInitialContextSchema = z
  .strictObject({
    messages: z.array(MessageSchema).max(runHistoryMaxMessages),
    throughSequence: SequenceSchema.nullable(),
    omittedCount: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  })
  .superRefine((context, refinement) => {
    if (utf8ByteLength(JSON.stringify(context.messages)) > runHistoryMaxSerializedBytes) {
      refinement.addIssue({
        code: "custom",
        message: "Initial context exceeds the history byte limit",
      });
    }
  });
export type RunInitialContext = z.infer<typeof RunInitialContextSchema>;

export const executionLeaseMsSchema = z.number().int().min(10_000).max(3_600_000);

const capabilityTokenSchema = z.string().min(1).max(4_096);

export const RunExecutionContextSchema = z.strictObject({
  maintenance: RunMaintenanceSchema.optional(),
  maintenanceExpiresAt: z.number().int().nonnegative().optional(),
  /** A Home before team removal still sends null here; nothing reads it. */
  teamTurnContext: z.null().optional(),
  personalContext: z.boolean(),
  /**
   * The task and every task it descends from are the person's own: no
   * connected agent's lineage and no chat in it.
   */
  personLineage: z.boolean(),
  accessMode: ThreadAccessModeSchema,
  assignment: AssignmentRunContextSchema.nullable(),
  /** Scoped to files already admitted to this provider session and this frozen Run. */
  attachments: RunAttachmentPlanSchema.optional(),
  agentTools: RunAgentToolsPlanSchema,
  runToken: capabilityTokenSchema,
  plugins: RunPluginsPlanSchema,
  bindingGeneration: z.number().int().positive(),
  environmentId: EnvironmentIdSchema,
  /**
   * How long the Run survives without a renewal from the Host. The Runner
   * stops the Run itself once this passes unrenewed, so it never acts on
   * authority the Host may already have withdrawn.
   */
  executionLeaseMs: executionLeaseMsSchema,
  /**
   * When to ask for a fresh Run token, from a Host that answers
   * `runner.grants.refresh`. Absent, the Run keeps the token it was given.
   */
  credentialRefreshAfterMs: z.number().int().min(1_000).max(86_400_000).optional(),
  /**
   * The ordinal this execution's first event takes. A restarted Run's next
   * attempt continues the Run's events where the Host's committed ones end;
   * absent, an execution starts at zero.
   */
  firstOrdinal: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  harness: z.strictObject({
    config: RunHarnessConfigSchema,
    driverKind: HarnessIdSchema,
    name: z.string().min(1).max(120),
    runtimeRevision: HarnessRuntimeRevisionSchema,
    sourceId: HarnessSourceIdSchema,
    stateKind: HarnessInstanceStateKindSchema,
  }),
  harnessInstanceId: HarnessInstanceIdSchema,
  history: z.array(MessageSchema).max(runHistoryMaxMessages),
  historyWindow: RunHistoryWindowSchema,
  nativeFork: z
    .strictObject({ reference: z.string().min(1).max(2048), turnId: z.string().min(1).max(255) })
    .optional(),
  initialContext: RunInitialContextSchema.nullable(),
  modelSelection: ModelSelectionSchema,
  providerSessionId: ProviderSessionIdSchema,
  providerSessionStateLayout: z.enum(["thread", "session"]),
  providerSessionReference: z.string().min(1).max(2_048).nullable(),
  machineAccess: MachineAccessRunContextSchema,
  requestedBy: UserIdSchema,
  /** Sent by Hosts from before `message-origin-v1`; unused. */
  requesterTimeZone: z.string().max(64).nullable().optional(),
  runId: RunIdSchema,
  threadId: ThreadIdSchema,
  /** The task's title, sent only to a Runner advertising `task-title-v1`. */
  title: z.string().max(500).optional(),
  taskPurpose: TaskPurposeSchema,
  /**
   * Present only for a voice call's one Run, sent only to a Runner advertising
   * `voice-run-v1`. The execution holds the call until it ends and is never
   * resumed or restarted; its offer arrives through the `start` voice command.
   */
  voiceCall: z
    .strictObject({
      sessionId: VoiceSessionIdSchema,
      /** When the Host admitted the call; it ends at most `voiceMaxCallMs` later. */
      admittedAt: IsoDateTimeSchema,
    })
    .optional(),
  threadState: RunThreadStateSchema,
});

/**
 * One immutable Thread input claimed by the Host for delivery to a harness.
 * Delivery policy is intentionally absent: queueing and Run creation are Host
 * concerns, while a harness only sees the inputs assigned to this execution.
 */
export const HarnessInputSchema = z
  .strictObject({
    author: MessageAuthorSchema,
    content: MessageContentSchema,
    createdAt: IsoDateTimeSchema,
    kind: MessageKindSchema.exclude(["assistant"]),
    messageId: MessageIdSchema,
    /** Sent only to a Runner advertising `message-origin-v1`. */
    origin: MessageOriginSchema.optional(),
    quote: MessageQuoteSchema.optional(),
  })
  .superRefine((input, context) => {
    if (!messageAuthorCanWriteKind(input.author, input.kind)) {
      context.addIssue({
        code: "custom",
        message: `Message kind ${input.kind} cannot be authored by ${input.author.kind}`,
        path: ["author"],
      });
    }
  });
export type HarnessInput = z.infer<typeof HarnessInputSchema>;

export const HarnessRunReportsSchema = z
  .strictObject({
    messages: z.array(HarnessInputSchema).max(threadReportBatchMaxEntries),
    omittedCount: z.number().int().nonnegative(),
    throughSequence: SequenceSchema.nullable(),
  })
  .refine(
    ({ messages }) =>
      utf8ByteLength(JSON.stringify(messages)) <= threadReportBatchMaxSerializedBytes,
    `Run report context must not exceed ${threadReportBatchMaxSerializedBytes} serialized bytes`,
  );
export type HarnessRunReports = z.infer<typeof HarnessRunReportsSchema>;

const runnerCommandBase = z.strictObject({
  commandId: CommandIdSchema,
  correlationId: CorrelationIdSchema,
  environmentId: EnvironmentIdSchema,
});

/**
 * The most messages one execution starts with. A Run's first attempt starts
 * with its one queued message; an attempt a restart began, with every message
 * steered into it before it started.
 */
export const runExecuteInputsMax = 32;

/**
 * Where a Run, automation or watch works on the Runner that executes it. This union is the
 * WorkspaceProvider seam: a new kind of workspace is one more member.
 * - `agent-home`: this Runner's computer holds Agent home, and the work happens in it.
 * - `away`: Agent home is on the Home computer. The work happens in a folder this computer's
 *   Runner owns, the same on every Run, and no Agent home file is written there;
 *   `instructions` is the Home's AGENTS.md text, read live for a Run with personal context by the
 *   Home's Runner exactly as a Run on the Home reads it (`host.home-files.instructions`), and null
 *   without personal context or without the file.
 */
export const RunWorkspaceSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("agent-home"), folder: ComputerFolderSchema }),
  z.strictObject({
    kind: z.literal("away"),
    instructions: AgentInstructionsTextSchema.nullable(),
  }),
]);
export type RunWorkspace = z.infer<typeof RunWorkspaceSchema>;

/**
 * The workspace of work on `runnerId`, before any AGENTS.md is read: Agent home where it is,
 * away (without instructions) everywhere else.
 */
export function runWorkspaceOn(
  runnerId: string,
  agentHome: z.infer<typeof ComputerFolderSchema>,
): RunWorkspace {
  return agentHome.computerId === runnerId
    ? { kind: "agent-home", folder: agentHome }
    : { kind: "away", instructions: null };
}

const ExecuteRunSchema = runnerCommandBase.extend({
  type: z.literal("run.execute"),
  workspace: RunWorkspaceSchema,
  /** Optional working folder for this thread (relative to agentHome on Home, or absolute). */
  folder: ThreadFolderSchema.optional(),
  /** Only for Homes and Runners that both serve reply-folders-v1. */
  saveReplyFolder: z.literal(true).optional(),
  context: RunExecutionContextSchema,
  inputs: z
    .array(HarnessInputSchema)
    .min(1)
    .max(runExecuteInputsMax)
    .refine(
      (inputs) => new Set(inputs.map((input) => input.messageId)).size === inputs.length,
      "Each input is a different message",
    ),
  reports: HarnessRunReportsSchema,
});

export const TriggerCapabilityPlanSchema = z.strictObject({
  token: capabilityTokenSchema,
});

export const WatchCapabilityPlanSchema = TriggerCapabilityPlanSchema.extend({
  expiresAt: IsoDateTimeSchema,
});

export const WatchReconcileActivationSchema = z.strictObject({
  workspace: RunWorkspaceSchema,
  activationId: TriggerWatchActivationIdSchema,
  anchorThreadId: ThreadIdSchema,
  capabilities: z.strictObject({
    browserCdp: WatchCapabilityPlanSchema.nullable(),
    mcp: WatchCapabilityPlanSchema,
  }),
  executionGeneration: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  revisionId: TriggerRevisionIdSchema,
  triggerId: TriggerIdSchema,
});
export type WatchReconcileActivation = z.infer<typeof WatchReconcileActivationSchema>;

export const TriggerExecutionContextSchema = z.strictObject({
  anchorThreadId: ThreadIdSchema,
  browserCdp: TriggerCapabilityPlanSchema.nullable(),
  event: TriggerScriptEventSchema,
  executionGeneration: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  mcp: TriggerCapabilityPlanSchema,
  occurrenceId: TriggerOccurrenceIdSchema,
  revisionId: TriggerRevisionIdSchema,
  script: AutomationScriptSchema,
  secrets: z.record(z.string(), z.string()).optional(),
  triggerId: TriggerIdSchema,
  webhookBodyBase64: z
    .string()
    .max(400 * 1_024)
    .optional(),
});
export type TriggerExecutionContext = z.infer<typeof TriggerExecutionContextSchema>;

const ExecuteTriggerSchema = runnerCommandBase.extend({
  workspace: RunWorkspaceSchema,
  context: TriggerExecutionContextSchema,
  type: z.literal("trigger.execute"),
});

export const attemptStopStateCapability = "attempt-stop-state-v1" as const;
const AttemptStopSchema = z.strictObject({
  id: CommandIdSchema,
  bootId: z.string(),
});
const AttemptStopStateSchema = z.enum(["ended", "still-ending", "never-seen"]);
export type AttemptStopState = z.infer<typeof AttemptStopStateSchema>;

const ReconcileWatchesSchema = runnerCommandBase.extend({
  desired: z.array(WatchReconcileActivationSchema).max(32),
  reconcileGeneration: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  stop: AttemptStopSchema.extend({
    activationId: TriggerWatchActivationIdSchema,
    executionGeneration: z.number().int().positive(),
  }).optional(),
  type: z.literal("watch.reconcile"),
});

const StopNodeSchema = runnerCommandBase.extend({
  type: z.literal("node.stop"),
  runId: RunIdSchema,
  threadId: ThreadIdSchema,
  nodeId: ExecutionNodeIdSchema,
  bindingGeneration: z.number().int().positive(),
});

const InterruptExecutionSchema = runnerCommandBase.extend({
  stop: AttemptStopSchema.optional(),
  /** Present when only that execution of the Run is to stop: a restart's predecessor. */
  bindingGeneration: z.number().int().positive().optional(),
  type: z.literal("run.interrupt"),
  runId: RunIdSchema,
  threadId: ThreadIdSchema,
});

export const triggerStopGenerationCapability = "trigger-stop-generation-v1" as const;

const InterruptTriggerExecutionSchema = runnerCommandBase.extend({
  stop: AttemptStopSchema.optional(),
  executionGeneration: z.number().int().positive().optional(),
  occurrenceId: TriggerOccurrenceIdSchema,
  type: z.literal("trigger.interrupt"),
});

const ResolveRequestSchema = runnerCommandBase.extend({
  bindingGeneration: z.number().int().positive().optional(),
  type: z.literal("request.resolve"),
  requestId: RequestIdSchema,
  response: RequestResponseSchema,
  runId: RunIdSchema,
});

const SteerExecutionSchema = runnerCommandBase.extend({
  type: z.literal("run.steer"),
  input: HarnessInputSchema,
  runId: RunIdSchema,
  threadId: ThreadIdSchema,
});

const UpdateHarnessSchema = runnerCommandBase.extend({
  /**
   * From a Home before `automaticEngineUpdatesCapability`, for one engine's
   * switch: it sets the computer's one preference and updates nothing.
   */
  automaticUpdates: z.boolean().optional(),
  driverKind: HarnessIdSchema,
  environmentId: EnvironmentIdSchema,
  type: z.literal("harness.update"),
});

/**
 * The Runner keeps one automatic-updates preference for every engine on its
 * computer that it can update by itself, and takes
 * `harness.automatic-updates.set`. An older Runner's strict command parser
 * refuses that command, so a Home sends it only where this is advertised.
 */
export const automaticEngineUpdatesCapability = "automatic-engine-updates-v1" as const;

/**
 * The Runner lists with a task's background work also what its agent detached (`nohup`, `setsid`).
 * Only where this is advertised can a Home say what ends with the computer. It may otherwise know
 * of less than runs there.
 */
export const leftWorkCapability = "left-work-v1" as const;

/**
 * The Runner sends `runner.services` and accepts `host.service.stop`. Without it a Home knows of no
 * service a task keeps, and says nothing about them.
 */
export const keptServicesCapability = "kept-services-v1" as const;

/** This computer's one automatic-updates preference. */
const SetAutomaticEngineUpdatesSchema = runnerCommandBase.extend({
  enabled: z.boolean(),
  environmentId: EnvironmentIdSchema,
  type: z.literal("harness.automatic-updates.set"),
});

const InstallHarnessSchema = runnerCommandBase.extend({
  driverKind: HarnessIdSchema,
  environmentId: EnvironmentIdSchema,
  type: z.literal("harness.install"),
});

export const runnerCommandMaxSerializedBytes = 1_024 * 1_024 - 4 * 1_024;

export const RunnerCommandSchema = z
  .discriminatedUnion("type", [
    ExecuteRunSchema,
    ExecuteTriggerSchema,
    ReconcileWatchesSchema,
    InterruptExecutionSchema,
    StopNodeSchema,
    InterruptTriggerExecutionSchema,
    ResolveRequestSchema,
    SteerExecutionSchema,
    UpdateHarnessSchema,
    SetAutomaticEngineUpdatesSchema,
    InstallHarnessSchema,
  ])
  .refine(
    (command) =>
      new TextEncoder().encode(JSON.stringify(command)).byteLength <=
      runnerCommandMaxSerializedBytes,
    `Runner command must not exceed ${runnerCommandMaxSerializedBytes} serialized bytes`,
  );
export type RunnerCommand = z.infer<typeof RunnerCommandSchema>;

function pendingEventVariant<T extends keyof typeof runnerEventDataSchemas>(type: T) {
  return z.strictObject({
    bindingGeneration: z.number().int().positive(),
    data: runnerEventDataSchemas[type],
    emittedAt: IsoDateTimeSchema,
    environmentId: EnvironmentIdSchema,
    ordinal: z.number().int().nonnegative(),
    runId: RunIdSchema,
    threadId: ThreadIdSchema,
    type: z.literal(type),
  });
}

export const pendingAgentEventMaxSerializedBytes = 480 * 1_024;

const pendingEventVariants = [
  pendingEventVariant("request.cancelled"),
  pendingEventVariant("request.opened"),
  pendingEventVariant("assistant.message"),
  pendingEventVariant("assistant.message.phase"),
  pendingEventVariant("voice.heard"),
  pendingEventVariant("message.injected"),
  pendingEventVariant("reasoning.completed"),
  pendingEventVariant("run.completed"),
  pendingEventVariant("run.failed"),
  pendingEventVariant("run.interrupted"),
  pendingEventVariant("run.started"),
  pendingEventVariant("run.status"),
  pendingEventVariant("run.context-measured"),
  pendingEventVariant("run.compaction"),
  pendingEventVariant("run.retry"),
  pendingEventVariant("run.usage"),
  pendingEventVariant("run.phase"),
  pendingEventVariant("node.started"),
  pendingEventVariant("node.updated"),
  pendingEventVariant("node.completed"),
  pendingEventVariant("node.message"),
  pendingEventVariant("tool.completed"),
] as const;

const currentToolStart = pendingEventVariant("tool.started");
function pendingEventFits(event: unknown) {
  return utf8ByteLength(JSON.stringify(event)) <= pendingAgentEventMaxSerializedBytes;
}
const pendingEventLimit = `Pending agent event must not exceed ${pendingAgentEventMaxSerializedBytes} serialized bytes`;

export const PendingAgentEventSchema = z
  .discriminatedUnion("type", [...pendingEventVariants, currentToolStart])
  .refine(pendingEventFits, pendingEventLimit);

export const runEventsVersion = 2;
export const runEventsCapability = "run-events-v2";
export const runRetryCapability = "run-retry-v1";
export const messagePhaseCapability = "message-phase-v1";
export const runPlacementCapability = "run-placement-v1";
export const workspaceDiskCapability = "workspace-disk-v1";
export const runWorkingCapability = "run-working-v1";
export const taskTitleCapability = "task-title-v1";
/** The Runner has the skill `opensteer:code`; one without it refuses a Run that names it. */
export const codeSkillCapability = "code-skill-v1";
/**
 * A Runner that has `opensteer:manager`. It passes over a skill it doesn't have, so a skill added
 * after this one needs no name of its own here.
 */
export const managerSkillCapability = "manager-skill-v1";
/** The Runner sends a Run's live text only while the Host says somebody reads it. */
export const liveReadersCapability = "live-readers-v1";
export const runEventsUpdateReason = "Update Opensteer on the Host and this computer to run tasks.";
export const PendingAgentEventV2Schema = z
  .discriminatedUnion("type", [
    ...pendingEventVariants,
    currentToolStart.extend({
      data: currentToolStart.shape.data.extend({ provisional: z.literal(true).optional() }),
    }),
  ])
  .refine(pendingEventFits, pendingEventLimit);
export type PendingAgentEventV2 = z.infer<typeof PendingAgentEventV2Schema>;

export type PendingAgentEvent = z.infer<typeof PendingAgentEventSchema>;

/**
 * Whether the Host records an event of a Run in this status. A Run that has not started can
 * start, end, or say how full its engine's session is; everything else needs a started Run.
 */
export function runTakesEvent(status: Run["status"], type: PendingAgentEvent["type"]): boolean {
  if (type === "run.started") return status === "starting";
  if (type === "run.failed" || type === "run.interrupted" || type === "run.context-measured")
    return status === "starting" || status === "running" || status === "waiting";
  return status === "running" || status === "waiting";
}

const reportsTogether: ReadonlySet<PendingAgentEvent["type"]> = new Set([
  "assistant.message",
  "node.message",
  "reasoning.completed",
  "run.context-measured",
  "run.usage",
  "tool.completed",
  "tool.started",
] as const);

/**
 * Whether an event only says what the Run did: recording it starts, ends and asks nothing, so the
 * Host may write it in one commit with the reports of the same Run that wait beside it.
 */
export function reportsWithOthers(type: PendingAgentEvent["type"]): boolean {
  return reportsTogether.has(type);
}

/**
 * Who an account of an engine talks to. A source is the provider an account
 * signs in with and is billed by — the lab itself, a compatible endpoint the
 * person points the engine at, a cloud identity, or a hosted gateway. The
 * engine declares the sources it can drive; the Host and every client only
 * ever read the declaration.
 */
export const HarnessSourceKindSchema = z.enum([
  "first-party",
  "compatible-endpoint",
  "cloud-identity",
  "gateway",
]);
export type HarnessSourceKind = z.infer<typeof HarnessSourceKindSchema>;
/**
 * One value the person supplies when adding an account of this source — a
 * base URL for a compatible endpoint, a region for a cloud identity. Secrets
 * are never fields: they go through a setup method so they reach the Runner
 * and nothing else.
 */
const HarnessSourceFieldOptionSchema = z.object({
  label: z.string().trim().min(1).max(120),
  value: z.string().min(1).max(255),
});
export const HarnessSourceFieldSchema = z.object({
  defaultValue: z.string().min(1).max(255).optional(),
  detail: z.string().trim().min(1).max(300).optional(),
  id: z
    .string()
    .regex(/^[a-z][a-zA-Z0-9]*$/)
    .max(60),
  kind: z.enum(["url", "text", "select"]),
  label: z.string().trim().min(1).max(80),
  options: z.array(HarnessSourceFieldOptionSchema).min(1).max(16).optional(),
  placeholder: z.string().trim().min(1).max(200).optional(),
  required: z.boolean().optional(),
});
export type HarnessSourceField = z.infer<typeof HarnessSourceFieldSchema>;
const HarnessSetupMethodIdSchema = z
  .string()
  .regex(/^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/)
  .max(100);
export const HarnessSourceDescriptorSchema = z.object({
  detail: z.string().trim().min(1).max(300).optional(),
  // Unknown optional inputs can be skipped independently. A required unknown
  // input makes the whole source unsupported; the sources field below omits it.
  fields: z
    .array(z.unknown())
    .max(8)
    .transform((fields) =>
      fields.filter(
        (field) =>
          !(
            field !== null &&
            typeof field === "object" &&
            "kind" in field &&
            typeof field.kind === "string" &&
            !HarnessSourceFieldSchema.shape.kind.safeParse(field.kind).success &&
            "required" in field &&
            field.required === false
          ),
      ),
    )
    .pipe(z.array(HarnessSourceFieldSchema).max(8))
    .default([]),
  kind: HarnessSourceKindSchema,
  label: z.string().trim().min(1).max(80),
  modelSettings: z.boolean().optional(),
  /** What usage this source can ever report. "none" means a bar would be a lie. */
  quota: z.enum(["windows", "none"]),
  sourceId: HarnessSourceIdSchema,
  /**
   * An isolated account can be signed in with a key alone, by this method, with nobody there.
   * `needsNoFields`: the source's fields serve only its other methods.
   */
  unattended: z
    .object({ methodId: HarnessSetupMethodIdSchema, needsNoFields: z.boolean().optional() })
    .optional(),
  /** Which profile state kinds may hold an account of this source. */
  // Added state choices do not invalidate the understood choices.
  stateKinds: z
    .array(z.string())
    .max(100)
    .transform((kinds) =>
      kinds.filter((kind) => HarnessInstanceStateKindSchema.safeParse(kind).success),
    )
    .pipe(z.array(HarnessInstanceStateKindSchema).min(1).max(2)),
});
export type HarnessSourceDescriptor = z.infer<typeof HarnessSourceDescriptorSchema>;

export const HarnessInstallationSchema = z.object({
  /**
   * Present only where Opensteer can keep this installation current by itself:
   * a CLI whose package manager installs an exact version. From a Runner with
   * `automaticEngineUpdatesCapability` it is the computer's one preference,
   * the same on every such installation.
   */
  automaticUpdates: z.boolean().optional(),
  modelUpdateHint: z.string().trim().min(1).max(500).optional(),
  detail: z.string().trim().min(1).max(2_000).optional(),
  latestVersion: z.string().trim().min(1).max(120).nullable(),
  manualCommand: z.string().trim().min(1).max(500).optional(),
  scope: z.enum(["ambient", "all"]),
  update: z.enum(["available", "current", "manual", "unknown", "updating", "succeeded", "failed"]),
  version: z.string().trim().min(1).max(120),
});
export type HarnessInstallation = z.infer<typeof HarnessInstallationSchema>;

/** A Runner-managed release may coexist with a user-installed CLI. */
const HarnessManagedRuntimeSchema = z.object({
  kind: z.enum(["bundled", "downloaded"]),
  version: z.string().trim().min(1).max(120),
});
export type HarnessManagedRuntime = z.infer<typeof HarnessManagedRuntimeSchema>;

export const HarnessInstallStateSchema = z.object({
  detail: z.string().trim().min(1).max(2_000).optional(),
  manualCommand: z.string().trim().min(1).max(500).optional(),
  status: z.enum(["available", "manual", "installing", "succeeded", "failed"]),
});
export type HarnessInstallState = z.infer<typeof HarnessInstallStateSchema>;

const knownAccessModes = z
  .array(z.string())
  .max(100)
  .transform((modes) => modes.filter((mode) => ThreadAccessModeSchema.safeParse(mode).success));

const runnableHarnessDriver = z.object({
  /** Can run a live WebRTC conversation under the same authority as other Runs. */
  voiceCalls: z.boolean().optional(),
  /** The accounts whose MCP servers it can list and sign in to: those that load the person's own. */
  mcpServers: z.array(z.string()).max(8).optional(),
  /**
   * The Thread access modes this engine can enforce for a Run. The Host refuses
   * a Thread any mode absent from this list. Distinct from the machine-access
   * modes in `harnessCatalog`, which say where the engine's command sandbox can
   * reach the relay socket.
   */
  // Only understood access alternatives can be offered to a Thread.
  accessModes: knownAccessModes.pipe(z.array(ThreadAccessModeSchema).min(1).max(4)),
  /**
   * Said by the Home alone, whenever a company limits access: the modes nobody may choose here now,
   * whether or not the engine has them, and why. Work that asks for one runs in the next stricter
   * mode the engine has.
   */
  withheldAccessModes: z
    .object({
      modes: knownAccessModes.pipe(z.array(ThreadAccessModeSchema).max(4)),
      reason: z.string().max(500),
    })
    .optional(),
  driverKind: HarnessIdSchema,
  /**
   * Whether this engine renders an MCP image content block to the model.
   *
   * Absent on an older Runner and therefore treated as not rendering one: a
   * tool that answers with a picture sends the block only to an engine that
   * says it shows it, and tells every other model in words that the picture
   * is unavailable there. Silence is not a declaration.
   */
  mcpImageContent: z.boolean().optional(),
  /** Absent on older Runners, whose engines keep a short MCP call limit. */
  longRequestHold: z.boolean().optional(),
  /** Absent on older Runners. File paths are always readable when advertised. */
  messageAttachments: z
    .object({
      nativeImages: z
        .object({
          maxBytes: z.number().int().positive(),
          maxPixels: z.number().int().positive(),
          mediaTypes: z.array(z.string().min(1)).min(1),
          steering: z.boolean(),
        })
        .nullable(),
    })
    .optional(),
  note: z.string().trim().min(1).max(500).optional(),
  managedRuntime: HarnessManagedRuntimeSchema.optional(),
  /** Absent on Runners that predate installed-engine maintenance. */
  installation: HarnessInstallationSchema.optional(),
  /** Absent when the engine is already installed or on Runners without in-place install. */
  install: HarnessInstallStateSchema.optional(),
  readiness: z.enum(["configured", "runtime-check"]),
  /** Absent on an older Runner and therefore treated as unsupported. */
  steering: z.boolean().optional(),
  // Sources are independent alternatives. Never offer one whose required
  // configuration includes a field this Host cannot ask the person to supply.
  sources: z
    .array(z.unknown())
    .max(32)
    .transform((sources) =>
      sources.filter((source) => {
        if (source === null || typeof source !== "object") return true;
        if (
          "kind" in source &&
          typeof source.kind === "string" &&
          !HarnessSourceKindSchema.safeParse(source.kind).success
        )
          return false;
        return !(
          "fields" in source &&
          Array.isArray(source.fields) &&
          source.fields.some(
            (field: unknown) =>
              field !== null &&
              typeof field === "object" &&
              "kind" in field &&
              typeof field.kind === "string" &&
              !HarnessSourceFieldSchema.shape.kind.safeParse(field.kind).success &&
              (!("required" in field) || field.required !== false),
          )
        );
      }),
    )
    .pipe(z.array(HarnessSourceDescriptorSchema).min(1).max(32))
    .superRefine((sources, context) => {
      const seen = new Set<string>();
      for (const [index, source] of sources.entries()) {
        if (seen.has(source.sourceId)) {
          context.addIssue({
            code: "custom",
            message: `Source ${source.sourceId} is declared more than once`,
            path: [index, "sourceId"],
          });
        }
        seen.add(source.sourceId);
      }
    }),
});
const unavailableHarnessDriver = z.object({
  driverKind: HarnessIdSchema,
  /** A below-minimum installation remains repairable while the driver is unavailable. */
  installation: HarnessInstallationSchema.optional(),
  /** Advertises whether this Runner can install the missing CLI in place. */
  install: HarnessInstallStateSchema.optional(),
  readiness: z.literal("unavailable"),
  reason: z.string().trim().min(1).max(500),
  /** Said by the Home alone: the company rules it out, so asking the engine again changes nothing. */
  withheld: z.literal(true).optional(),
});

export const RunnerHarnessDriverSchema = z.discriminatedUnion("readiness", [
  runnableHarnessDriver,
  unavailableHarnessDriver,
]);
export const RunnerHarnessDriverViewSchema = RunnerHarnessDriverSchema;
export type RunnerHarnessDriver = z.infer<typeof RunnerHarnessDriverSchema>;

export const HarnessModelOptionSchema = z.discriminatedUnion("type", [
  z.strictObject({
    defaultValue: z.string().max(255).optional(),
    id: z
      .string()
      .regex(/^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/)
      .max(100),
    label: z.string().trim().min(1).max(120),
    type: z.literal("select"),
    values: z
      .array(
        z.strictObject({
          description: z.string().trim().min(1).max(500).optional(),
          label: z.string().trim().min(1).max(120),
          value: z.string().min(1).max(255),
        }),
      )
      .min(1)
      .max(32),
  }),
  z.strictObject({
    defaultValue: z.boolean(),
    id: z
      .string()
      .regex(/^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/)
      .max(100),
    label: z.string().trim().min(1).max(120),
    type: z.literal("toggle"),
  }),
]);
export type HarnessModelOption = z.infer<typeof HarnessModelOptionSchema>;
const HarnessModelOptionViewSchema = z.discriminatedUnion("type", [
  z.object({
    ...HarnessModelOptionSchema.options[0].shape,
    values: z
      .array(
        z.object({
          description: z.string().trim().min(1).max(500).optional(),
          label: z.string().trim().min(1).max(120),
          value: z.string().min(1).max(255),
        }),
      )
      .min(1)
      .max(32),
  }),
  z.object(HarnessModelOptionSchema.options[1].shape),
]);

export const HarnessSubProviderSchema = z.strictObject({
  id: z.string().trim().min(1).max(100),
  label: z.string().trim().min(1).max(120),
  setupMethodId: z
    .string()
    .regex(/^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/)
    .max(100)
    .optional(),
  unavailableReason: z.string().trim().min(1).max(500).optional(),
});
export const HarnessSubProviderViewSchema = z.object(HarnessSubProviderSchema.shape);
export type HarnessSubProvider = z.infer<typeof HarnessSubProviderSchema>;

export const HarnessUpdateRequiredModelSchema = z.strictObject({
  displayName: z.string().trim().min(1).max(120),
  minVersion: z.string().trim().min(1).max(64),
  modelId: ModelIdSchema,
  providerId: ModelProviderIdSchema,
  reason: z.string().trim().min(1).max(500),
});
export const HarnessUpdateRequiredModelViewSchema = z.object(
  HarnessUpdateRequiredModelSchema.shape,
);
export type HarnessUpdateRequiredModel = z.infer<typeof HarnessUpdateRequiredModelSchema>;

export const HarnessDefaultModelAliasSchema = z.strictObject({
  label: z.string().trim().min(1).max(160),
  modelId: ModelIdSchema,
  providerId: ModelProviderIdSchema,
});
export const HarnessDefaultModelAliasViewSchema = z.object(HarnessDefaultModelAliasSchema.shape);
export type HarnessDefaultModelAlias = z.infer<typeof HarnessDefaultModelAliasSchema>;

export const HarnessCatalogCompletenessSchema = z.enum(["complete", "partial"]);
export type HarnessCatalogCompleteness = z.infer<typeof HarnessCatalogCompletenessSchema>;

export const HarnessModelDescriptorSchema = z.strictObject({
  /**
   * Whether this model reads images. Absent means the engine's own catalog
   * does not say. A picture a person sends then goes to the engine, which takes
   * it or says it cannot. A tool's picture does not: nobody would see it and
   * nobody could report it, so the tool describes it in words instead.
   */
  acceptsImages: z.boolean().optional(),
  /** Search aliases (e.g., short lab slugs like "opus", "sonnet", "spark"). */
  aliases: z.array(z.string().trim().min(1).max(120)).max(24).optional(),
  contextWindow: z.number().int().positive().max(10_000_000).optional(),
  description: z.string().trim().min(1).max(500).optional(),
  displayName: z.string().trim().min(1).max(120),
  isDefault: z.boolean(),
  /** Legacy / superseded model folded behind "Show more" unless selected or searched. */
  isLegacy: z.boolean().optional(),
  maxOutputTokens: z.number().int().positive().max(10_000_000).optional(),
  modelId: ModelIdSchema,
  /**
   * The id this account's endpoint answers to, when it differs from modelId.
   * A Run sends it verbatim; the canonical pair stays the grouping key.
   */
  nativeModelId: z.string().min(1).max(255).optional(),
  /** The model's only blocker is an unknown context window a person can supply. */
  needsContextWindow: z.literal(true).optional(),
  options: z.array(HarnessModelOptionSchema).max(16),
  providerId: ModelProviderIdSchema,
  /** ISO date or timestamp; clients derive a 7-day "New" badge deterministically. */
  releasedAt: z.iso.date().or(IsoDateTimeSchema).optional(),
  /** Compact display label for tight picker pills. */
  shortName: z.string().trim().min(1).max(80).optional(),
  /** References `catalog.subProviders[].id` for grouped multi-backend catalogs. */
  subProviderId: z.string().trim().min(1).max(100).optional(),
  unavailableReason: z.string().trim().min(1).max(500).optional(),
  /**
   * Said by the Home alone, beside `unavailableReason`: the company rules the model out here, so
   * asking the engine again changes nothing. Never for the person's own limit, which they can lift.
   */
  withheld: z.literal(true).optional(),
});
export const HarnessModelDescriptorViewSchema = z.object({
  ...HarnessModelDescriptorSchema.shape,
  options: z.array(HarnessModelOptionViewSchema).max(16),
});
export type HarnessModelDescriptor = z.infer<typeof HarnessModelDescriptorSchema>;

/** A person's explicit limit for one native endpoint model id. */
export const HarnessModelSettingsSchema = z
  .strictObject({
    contextWindow: z.number().int().positive().max(10_000_000),
    maxOutputTokens: z.number().int().positive().max(10_000_000).optional(),
  })
  .refine(
    ({ contextWindow, maxOutputTokens }) =>
      maxOutputTokens === undefined || maxOutputTokens < contextWindow,
    {
      message: "Maximum output tokens must be below the context window",
      path: ["maxOutputTokens"],
    },
  );
export type HarnessModelSettings = z.infer<typeof HarnessModelSettingsSchema>;
/** One account catalog cannot exceed this many native model ids. */
export const maxHarnessModelsPerCatalog = 8_192;
/** A person can add this many models to an account, listed after the engine's own. */
export const maxExtraHarnessModels = 64;
export const HarnessModelSettingsMapSchema = z
  .record(z.string().min(1).max(255), HarnessModelSettingsSchema)
  .refine(
    (models) => Object.keys(models).length <= maxHarnessModelsPerCatalog,
    `At most ${maxHarnessModelsPerCatalog} model settings are allowed`,
  );
export type HarnessModelSettingsMap = z.infer<typeof HarnessModelSettingsMapSchema>;
const HarnessModelSettingsViewSchema = HarnessModelSettingsSchema.strip();
export const HarnessModelSettingsMapViewSchema = z
  .record(z.string().min(1).max(255), HarnessModelSettingsViewSchema)
  .refine(
    (models) => Object.keys(models).length <= maxHarnessModelsPerCatalog,
    `At most ${maxHarnessModelsPerCatalog} model settings are allowed`,
  );

/**
 * A complete account catalog travels in one Runner frame. The frame's byte
 * limit remains the primary transport bound; this count also keeps a compact
 * or malicious catalog from growing without limit before serialization.
 */
const HarnessConnectionSlotSchema = z
  .string()
  .regex(/^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/)
  .max(100);
const HarnessSetupMethodBaseSchema = {
  connectionSlot: HarnessConnectionSlotSchema.optional(),
  detail: z.string().trim().min(1).max(500).optional(),
  label: z.string().trim().min(1).max(120),
  methodId: HarnessSetupMethodIdSchema,
} as const;
/**
 * Every advertised setup method is something a person completes interactively,
 * so a catalog's `setupMethods` is exactly the set the sign-in dialog can offer.
 * There is deliberately no "the Runner handles it silently" kind: a method the
 * UI could not drive would be advertised and then refused. `local-import` is
 * the person saying "use the key this computer already holds" — one click, no
 * input — and the Runner then copies that key into the account.
 */
export const HarnessSetupMethodSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    ...HarnessSetupMethodBaseSchema,
    kind: z.enum(["device-code", "browser-code", "local-import"]),
  }),
  z.strictObject({
    ...HarnessSetupMethodBaseSchema,
    inputLabel: z.string().trim().min(1).max(120),
    inputPlaceholder: z.string().trim().min(1).max(200).optional(),
    kind: z.literal("secret-input"),
  }),
]);
const HarnessSetupMethodViewSchema = z.discriminatedUnion("kind", [
  z.object(HarnessSetupMethodSchema.options[0].shape),
  z.object(HarnessSetupMethodSchema.options[1].shape),
]);
export type HarnessSetupMethod = z.infer<typeof HarnessSetupMethodSchema>;

/**
 * Whose capacity a window is about.
 *
 * An absent scope is the account as a whole, which is what every provider that
 * meters a plan reports today. A model scope is a limit the provider states
 * for one model only: a reader planning around another model must ignore it,
 * because a window that cannot constrain the work in hand would otherwise read
 * as capacity that is gone.
 */
export const HarnessObservedUsageScopeSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("account") }),
  z.strictObject({
    kind: z.literal("model"),
    modelId: ModelIdSchema,
    providerId: ModelProviderIdSchema,
  }),
]);
const HarnessObservedUsageScopeViewSchema = z.discriminatedUnion("kind", [
  z.object(HarnessObservedUsageScopeSchema.options[0].shape),
  z.object(HarnessObservedUsageScopeSchema.options[1].shape),
]);
export type HarnessObservedUsageScope = z.infer<typeof HarnessObservedUsageScopeSchema>;

export const harnessObservedUsageLabelMaxLength = 24;
export const harnessObservedUsageMaxWindows = 8;

const HarnessObservedUsageWindowBaseSchema = z.strictObject({
  /** The provider's own short framing of the window — "5h", "weekly", "Gemini 5h". */
  label: z.string().trim().min(1).max(harnessObservedUsageLabelMaxLength),
  /**
   * Providers whose models draw from this window when it represents a shared
   * pool rather than the whole account or one model. An empty array marks an
   * informational bucket whose model membership is unknown, so readers show it
   * at the account level without letting it constrain specific models. Absent
   * falls back to `scope` (account-wide when `scope` is absent). Mutually
   * exclusive with `scope`.
   */
  providerIds: z.array(ModelProviderIdSchema).max(16).optional(),
  resetsAt: IsoDateTimeSchema.nullable(),
  /** Absent means the account as a whole unless `providerIds` narrows it. */
  scope: HarnessObservedUsageScopeSchema.optional(),
  usedPercent: z.number().min(0).max(100),
});
export const HarnessObservedUsageWindowSchema = HarnessObservedUsageWindowBaseSchema.superRefine(
  (window, context) => {
    if (window.scope !== undefined && window.providerIds !== undefined) {
      context.addIssue({
        code: "custom",
        message: "providerIds cannot be combined with scope",
        path: ["providerIds"],
      });
    }
  },
);
const HarnessObservedUsageWindowViewSchema = z.object({
  ...HarnessObservedUsageWindowBaseSchema.shape,
  scope: HarnessObservedUsageScopeViewSchema.optional(),
});
export type HarnessObservedUsageWindow = z.infer<typeof HarnessObservedUsageWindowSchema>;

interface UsageWindowScopeLike {
  readonly providerIds?: readonly string[] | undefined;
  readonly scope?:
    | { readonly kind: "account" }
    | { readonly kind: "model"; readonly modelId: string; readonly providerId: string }
    | undefined;
}

/** Whether a window applies to every model on the connection rather than a pool or single model. */
export function usageWindowIsAccountWide(window: UsageWindowScopeLike): boolean {
  return window.scope?.kind !== "model" && window.providerIds === undefined;
}

/** Whether a window constrains a specific canonical `(providerId, modelId)` pair. */
export function usageWindowAppliesToModel(
  window: UsageWindowScopeLike,
  model: { readonly modelId: string; readonly providerId: string },
): boolean {
  if (window.scope?.kind === "model") {
    return window.scope.providerId === model.providerId && window.scope.modelId === model.modelId;
  }
  if (window.providerIds !== undefined) {
    return window.providerIds.some((providerId) => providerId === model.providerId);
  }
  return true;
}

/** Whether a window can constrain at least one model belonging to `providerId`. */
export function usageWindowAppliesToProvider(
  window: UsageWindowScopeLike,
  providerId: string,
): boolean {
  if (window.scope?.kind === "model") return window.scope.providerId === providerId;
  if (window.providerIds !== undefined) {
    return window.providerIds.some((candidate) => candidate === providerId);
  }
  return true;
}

/**
 * Whether a window's reset time has already passed at `now`. An unknown or
 * unparseable reset cannot be shown to have elapsed, so the reading is kept.
 */
export function usageWindowHasReset(resetsAt: string | null, now: number): boolean {
  if (resetsAt === null) return false;
  const reset = Date.parse(resetsAt);
  return !Number.isNaN(reset) && reset <= now;
}

/**
 * Whether an account-wide `limitReached` flag still stands at `now`.
 *
 * When one or more account-wide windows are at 100%, those windows explain the
 * limit and it expires once every one of them has reset. When no account-wide
 * window is at 100% (for example a spend control or a limit reported without
 * account-wide windows), the provider's flag stands until the next observation.
 */
export function accountWideLimitActive(
  usage: {
    readonly limitReached: boolean;
    readonly windows: readonly (UsageWindowScopeLike & {
      readonly resetsAt: string | null;
      readonly usedPercent: number;
    })[];
  },
  now: number,
): boolean {
  if (!usage.limitReached) return false;
  const exhaustedAccountWindows = usage.windows.filter(
    (window) => usageWindowIsAccountWide(window) && window.usedPercent >= 100,
  );
  if (exhaustedAccountWindows.length === 0) return true;
  return exhaustedAccountWindows.some((window) => !usageWindowHasReset(window.resetsAt, now));
}

/**
 * When a usage-limited account can run `model` again, by one reading: the latest reset among the
 * windows that reading found exhausted for that model. Null when it found none, or when one of
 * them has no reset — a limit nobody can date is never waited out on a guess. Read at the
 * reading's own time, so the answer does not change as its windows pass.
 */
export function usageLimitLiftsAt(
  usage: {
    readonly limitReached: boolean;
    readonly observedAt: string;
    readonly windows: readonly (UsageWindowScopeLike & {
      readonly resetsAt: string | null;
      readonly usedPercent: number;
    })[];
  },
  model: { readonly modelId: string; readonly providerId: string },
): number | null {
  const observedAt = Date.parse(usage.observedAt);
  if (Number.isNaN(observedAt)) return null;
  // The account as a whole blocked with no exhausted account-wide window to date it: no model
  // window's reset lifts that.
  if (
    usage.limitReached &&
    !usage.windows.some((window) => usageWindowIsAccountWide(window) && window.usedPercent >= 100)
  )
    return null;
  const exhausted = usage.windows.filter(
    (window) =>
      window.usedPercent >= 100 &&
      usageWindowAppliesToModel(window, model) &&
      !usageWindowHasReset(window.resetsAt, observedAt),
  );
  if (exhausted.length === 0) return null;
  const resets = exhausted.map((window) =>
    window.resetsAt === null ? Number.NaN : Date.parse(window.resetsAt),
  );
  return resets.some(Number.isNaN) ? null : Math.max(...resets);
}

/**
 * Whether one reading found `model` unable to run when it was taken: the account as a whole
 * blocked, or a window that applies to the model spent and not yet reset.
 */
export function usageLimitBlocks(
  usage: Parameters<typeof usageLimitLiftsAt>[0],
  model: Parameters<typeof usageLimitLiftsAt>[1],
): boolean {
  const observedAt = Date.parse(usage.observedAt);
  if (Number.isNaN(observedAt)) return false;
  return (
    accountWideLimitActive(usage, observedAt) ||
    usage.windows.some(
      (window) =>
        window.usedPercent >= 100 &&
        usageWindowAppliesToModel(window, model) &&
        !usageWindowHasReset(window.resetsAt, observedAt),
    )
  );
}

/** Providers roll their windows over on their own clocks; a little after the stated time, the
 * capacity is surely back. */
export const usageResetGraceMs = 30_000;

/**
 * When a task paused by a usage limit at `pausedAt` continues on its own, by its account's reading:
 * a grace after `usageLimitLiftsAt`. Only a reset after the pause counts, so a reading from before
 * the refusal, or one the provider has not yet rolled over, cannot wake a task into the same limit
 * again. Null when nothing dates the limit: the task then waits for its person. The Home arms its
 * wake-up by this rule and every client says the same time.
 */
export function usageLimitResumesAt(
  usage: Parameters<typeof usageLimitLiftsAt>[0],
  model: Parameters<typeof usageLimitLiftsAt>[1],
  pausedAt: number,
): number | null {
  const liftsAt = usageLimitLiftsAt(usage, model);
  return liftsAt !== null && liftsAt > pausedAt ? liftsAt + usageResetGraceMs : null;
}

/**
 * Provider-neutral consumption against one connection's account. Only what a
 * reader can act on crosses the wire: how much of each window is spent, when
 * it comes back, and whether the account as a whole is out. Plan and credit
 * wording stays in `billingLabel`.
 */
export const HarnessObservedUsageSchema = z.strictObject({
  /** True only when the account as a whole is blocked; scoped window exhaustion lives on each window. */
  limitReached: z.boolean(),
  /**
   * When the Runner took the reading. It travels with the usage rather than
   * with the catalog so a reader can always tell a fresh percentage from one
   * that has aged out.
   */
  observedAt: IsoDateTimeSchema,
  windows: z.array(HarnessObservedUsageWindowSchema).max(harnessObservedUsageMaxWindows),
});
const HarnessObservedUsageViewSchema = z.object({
  ...HarnessObservedUsageSchema.shape,
  windows: z.array(HarnessObservedUsageWindowViewSchema).max(harnessObservedUsageMaxWindows),
});
export type HarnessObservedUsage = z.infer<typeof HarnessObservedUsageSchema>;

/**
 * How a connection is authorised, as data rather than as a label a driver
 * formats: a subscription carries a person's identity and plan windows, a key
 * carries neither, a cloud identity belongs to the machine.
 */
export const HarnessAuthKindSchema = z.enum(["subscription", "api-key", "cloud-identity", "none"]);
export type HarnessAuthKind = z.infer<typeof HarnessAuthKindSchema>;
export const HarnessObservedConnectionSchema = z.strictObject({
  accountLabel: z.string().trim().min(1).max(200).optional(),
  authKind: HarnessAuthKindSchema.optional(),
  billingLabel: z.string().trim().min(1).max(200).optional(),
  connectionSlot: HarnessConnectionSlotSchema,
  label: z.string().trim().min(1).max(120),
  logoutSupported: z.boolean().optional(),
  status: z.enum(["connected", "authentication-required", "unavailable"]),
  usage: HarnessObservedUsageSchema.optional(),
});
const HarnessObservedConnectionViewSchema = z.object({
  ...HarnessObservedConnectionSchema.shape,
  usage: HarnessObservedUsageViewSchema.optional(),
});
export type HarnessObservedConnection = z.infer<typeof HarnessObservedConnectionSchema>;

const HarnessSetupCatalogFields = {
  connections: z.array(HarnessObservedConnectionSchema).max(32).default([]),
  setupMethods: z.array(HarnessSetupMethodSchema).max(16).default([]),
} as const;
const HarnessSetupCatalogViewFields = {
  connections: z.array(HarnessObservedConnectionViewSchema).max(32).default([]),
  setupMethods: z.array(HarnessSetupMethodViewSchema).max(16).default([]),
} as const;

/** The most commands and skills one engine's catalog lists. */
export const maxHarnessCommands = 500;

export const HarnessCommandSchema = z.strictObject({
  name: z
    .string()
    .min(1)
    .max(256)
    // One visible word: what a person picks is what is written.
    .regex(/^[^/\s\p{Cc}\p{Cf}][^\s\p{Cc}\p{Cf}]*$/u),
  description: z.string().max(2_048).optional(),
  argumentHint: z.string().max(512).optional(),
  kind: z.enum(["command", "skill"]),
});
export type HarnessCommand = z.infer<typeof HarnessCommandSchema>;

export const HarnessInstanceCatalogSchema = z.discriminatedUnion("status", [
  z.strictObject({
    ...HarnessSetupCatalogFields,
    commands: z.array(HarnessCommandSchema).max(maxHarnessCommands).optional(),
    completeness: HarnessCatalogCompletenessSchema.default("complete"),
    continuationIdentity: ProviderContinuationIdentitySchema,
    defaultAlias: HarnessDefaultModelAliasSchema.optional(),
    driverKind: HarnessIdSchema,
    harnessInstanceId: HarnessInstanceIdSchema,
    lightModel: DelegationModelChoiceSchema.optional(),
    models: z.array(HarnessModelDescriptorSchema).min(1).max(maxHarnessModelsPerCatalog),
    status: z.literal("ready"),
    /** Wire only. Elapsed time since this Runner observed a successful
     * sign-in. The Home consumes this proof before storing the catalog. */
    signInAgeMs: z.int().nonnegative().optional(),
    steering: z.boolean().default(false),
    subProviders: z.array(HarnessSubProviderSchema).max(64).default([]),
    /**
     * Projected continuation keys this profile's native session store answered
     * under before. They exist only so a Host can move Threads pinned to a
     * retired identity onto the current one; nothing resumes through them.
     */
    supersededContinuationIdentities: z
      .array(ProviderContinuationIdentitySchema.shape.continuationKey)
      .max(256)
      .default([]),
    updateRequiredModels: z.array(HarnessUpdateRequiredModelSchema).max(64).default([]),
    detail: z.string().trim().min(1).max(500).optional(),
  }),
  z.strictObject({
    ...HarnessSetupCatalogFields,
    driverKind: HarnessIdSchema,
    harnessInstanceId: HarnessInstanceIdSchema,
    models: z.array(HarnessModelDescriptorSchema).max(0),
    status: z.literal("authentication-required"),
    subProviders: z.array(HarnessSubProviderSchema).max(64).default([]),
    detail: z.string().trim().min(1).max(500),
  }),
  z.strictObject({
    connections: z.array(HarnessObservedConnectionSchema).max(0).default([]),
    setupMethods: z.array(HarnessSetupMethodSchema).max(0).default([]),
    driverKind: HarnessIdSchema,
    harnessInstanceId: HarnessInstanceIdSchema,
    models: z.array(HarnessModelDescriptorSchema).max(0),
    status: z.literal("preparing"),
    detail: z.string().trim().min(1).max(500),
  }),
  z.strictObject({
    ...HarnessSetupCatalogFields,
    driverKind: HarnessIdSchema,
    harnessInstanceId: HarnessInstanceIdSchema,
    models: z.array(HarnessModelDescriptorSchema).max(0),
    status: z.enum(["unavailable", "error"]),
    subProviders: z.array(HarnessSubProviderSchema).max(64).default([]),
    detail: z.string().trim().min(1).max(500),
  }),
]);
export const HarnessInstanceCatalogViewSchema = z.discriminatedUnion("status", [
  z.object({
    ...HarnessInstanceCatalogSchema.options[0].shape,
    ...HarnessSetupCatalogViewFields,
    capturedAt: IsoDateTimeSchema.optional(),
    commands: z.array(HarnessCommandSchema.strip()).max(maxHarnessCommands).optional(),
    completeness: HarnessCatalogCompletenessSchema.default("complete"),
    continuationIdentity: ProviderContinuationIdentityViewSchema,
    defaultAlias: HarnessDefaultModelAliasViewSchema.optional(),
    lastReadyAt: IsoDateTimeSchema.optional(),
    lightModel: DelegationModelChoiceSchema.strip().optional(),
    models: z.array(HarnessModelDescriptorViewSchema).min(1).max(maxHarnessModelsPerCatalog),
    retained: z.boolean().optional(),
    subProviders: z.array(HarnessSubProviderViewSchema).max(64).default([]),
    updateRequiredModels: z.array(HarnessUpdateRequiredModelViewSchema).max(64).default([]),
  }),
  z.object({
    ...HarnessInstanceCatalogSchema.options[1].shape,
    ...HarnessSetupCatalogViewFields,
    capturedAt: IsoDateTimeSchema.optional(),
    lastReadyAt: IsoDateTimeSchema.optional(),
    models: z.array(HarnessModelDescriptorViewSchema).max(0),
    subProviders: z.array(HarnessSubProviderViewSchema).max(64).default([]),
  }),
  z.object({
    ...HarnessInstanceCatalogSchema.options[2].shape,
    capturedAt: IsoDateTimeSchema.optional(),
    connections: z.array(HarnessObservedConnectionViewSchema).max(0).default([]),
    lastReadyAt: IsoDateTimeSchema.optional(),
    models: z.array(HarnessModelDescriptorViewSchema).max(0),
    setupMethods: z.array(HarnessSetupMethodViewSchema).max(0).default([]),
  }),
  z.object({
    ...HarnessInstanceCatalogSchema.options[3].shape,
    ...HarnessSetupCatalogViewFields,
    capturedAt: IsoDateTimeSchema.optional(),
    lastReadyAt: IsoDateTimeSchema.optional(),
    models: z.array(HarnessModelDescriptorViewSchema).max(0),
    subProviders: z.array(HarnessSubProviderViewSchema).max(64).default([]),
  }),
]);
export type HarnessInstanceCatalog = z.infer<typeof HarnessInstanceCatalogSchema>;
export type HarnessInstanceCatalogView = z.infer<typeof HarnessInstanceCatalogViewSchema>;

export const HarnessAuthenticationStateSchema = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("not-started") }),
  z.strictObject({
    challenge: z.discriminatedUnion("kind", [
      z.strictObject({
        kind: z.literal("device-code"),
        userCode: z.string().trim().min(1).max(256),
        verificationUrl: z.url().max(2_048),
      }),
      z.strictObject({
        authorizationUrl: z.url().max(2_048),
        inputPrompt: z.string().trim().min(1).max(200),
        kind: z.literal("browser-code"),
      }),
      z.strictObject({
        inputLabel: z.string().trim().min(1).max(120),
        inputPlaceholder: z.string().trim().min(1).max(200).optional(),
        kind: z.literal("secret-input"),
      }),
    ]),
    connectionSlot: HarnessConnectionSlotSchema.optional(),
    methodId: HarnessSetupMethodIdSchema.optional(),
    status: z.literal("pending"),
  }),
  z.strictObject({ status: z.literal("ready") }),
  z.strictObject({
    detail: z.string().trim().min(1).max(500),
    status: z.literal("failed"),
  }),
]);
export const HarnessAuthenticationStateViewSchema = z.discriminatedUnion("status", [
  z.object(HarnessAuthenticationStateSchema.options[0].shape),
  z.object({
    ...HarnessAuthenticationStateSchema.options[1].shape,
    challenge: z.discriminatedUnion("kind", [
      z.object(HarnessAuthenticationStateSchema.options[1].shape.challenge.options[0].shape),
      z.object(HarnessAuthenticationStateSchema.options[1].shape.challenge.options[1].shape),
      z.object(HarnessAuthenticationStateSchema.options[1].shape.challenge.options[2].shape),
    ]),
  }),
  z.object(HarnessAuthenticationStateSchema.options[2].shape),
  z.object(HarnessAuthenticationStateSchema.options[3].shape),
]);
export type HarnessAuthenticationState = z.infer<typeof HarnessAuthenticationStateSchema>;

/**
 * Whether a browser sign-in finishes only on the engine's own computer: its
 * authorization sends the browser back to a loopback `redirect_uri`, which a
 * browser anywhere else cannot reach. Read from the address itself, so it holds
 * for every engine without each one declaring it.
 */
export function harnessChallengeReturnsToLoopback(
  challenge: Extract<HarnessAuthenticationState, { status: "pending" }>["challenge"],
): boolean {
  if (challenge.kind !== "browser-code") return false;
  try {
    const redirect = new URL(challenge.authorizationUrl).searchParams.get("redirect_uri");
    return redirect !== null && isLoopbackHostname(new URL(redirect).hostname);
  } catch {
    return false;
  }
}

/**
 * The model servers an account of a Model server source can talk to, by the
 * API each one answers. `generic` is any server with an OpenAI model list.
 */
export const ModelServerRuntimeSchema = z.enum(["generic", "ollama", "lmstudio", "omlx"]);
export type ModelServerRuntime = z.infer<typeof ModelServerRuntimeSchema>;

/**
 * A model server as the Runner found it: on its own computer, or at an address
 * the person gave. It says what the server is and whether an account could use
 * it now. It never carries a credential; one the server's own settings hold
 * stays on the Runner.
 */
const modelServerFields = {
  baseUrl: z.url({ protocol: /^https?$/u }).max(2_048),
  /** Why the server cannot serve an account yet, or why no model can run. */
  detail: z.string().trim().min(1).max(500).optional(),

  models: z.number().int().nonnegative().max(maxHarnessModelsPerCatalog).optional(),
  runnableModels: z.number().int().nonnegative().max(maxHarnessModelsPerCatalog).optional(),
  runtime: ModelServerRuntimeSchema,
  status: z.enum(["ready", "needs-key", "not-running", "unavailable"]),
};
export const ModelServerSchema = z.strictObject(modelServerFields);
export const ModelServerViewSchema = z.object(modelServerFields);
export type ModelServer = z.infer<typeof ModelServerSchema>;
/** One per runtime the Runner looks for, or the one address it was given. */
export const maxModelServers = 8;

/** An MCP server's name exactly as its engine spells it, which is what every request names. */
export const McpServerNameSchema = z.string().min(1).max(256);

/**
 * One of the person's own MCP servers, as one account's engine loads it on its
 * computer. It never carries a credential, an address or a command.
 */
const mcpServerFields = {
  name: McpServerNameSchema,
  /** The name to show; the engine's own can carry a prefix nobody chose. */
  title: z.string().trim().min(1).max(120),
  /** Where the engine got it, when that isn't the person's own list. */
  origin: z.string().trim().min(1).max(60).optional(),
  /** `off` is the person's choice here; the engine's own configuration stays as it is. */
  status: z.enum(["on", "off", "sign-in", "failed"]),
  /** Why it failed. */
  detail: z.string().trim().min(1).max(300).optional(),
  /** The engine always loads it, so it can't be turned off here. */
  fixed: z.literal(true).optional(),
};
export const McpServerSchema = z.strictObject(mcpServerFields);
export const McpServerViewSchema = z.object(mcpServerFields);
export type McpServer = z.infer<typeof McpServerSchema>;
export const maxMcpServers = 200;

/**
 * How many AI engine profiles one work location may hold.
 *
 * This is a protocol bound before it is a product one: a reconcile carries the
 * environment's *complete* desired set, so a set that does not fit in one
 * message is a set the Runner can never be told about. The durable store
 * enforces the same number when a profile is created, which is what keeps the
 * bound reachable as a conflict somebody can read rather than as an
 * unrepresentable desired state discovered at reconcile time.
 */
export const maxHarnessInstancesPerEnvironment = 100;

const HarnessInspectionDefinitionSchema = z.strictObject({
  config: RunHarnessConfigSchema,
  driverKind: HarnessIdSchema,
  id: HarnessInstanceIdSchema,
  name: z.string().trim().min(1).max(120),
  runtimeRevision: HarnessRuntimeRevisionSchema,
  sourceId: HarnessSourceIdSchema,
  stateKind: HarnessInstanceStateKindSchema,
});

const RunnerHarnessDriversSchema = z
  .array(z.unknown())
  .max(100)
  // Engines/readiness alternatives unknown to this Host cannot be selected.
  .transform((drivers) =>
    drivers.filter((driver) => {
      if (driver === null || typeof driver !== "object") return true;
      if (
        "driverKind" in driver &&
        typeof driver.driverKind === "string" &&
        !HarnessIdSchema.safeParse(driver.driverKind).success
      )
        return false;
      return !(
        "readiness" in driver &&
        typeof driver.readiness === "string" &&
        !RunnerHarnessDriverSchema.options.some(
          (option) => option.shape.readiness.safeParse(driver.readiness).success,
        )
      );
    }),
  )
  .pipe(z.array(RunnerHarnessDriverSchema).max(100))
  .superRefine((drivers, context) => {
    const seen = new Set<string>();
    for (const [index, driver] of drivers.entries()) {
      if (seen.has(driver.driverKind)) {
        context.addIssue({
          code: "custom",
          message: `Harness driver ${driver.driverKind} is advertised more than once`,
          path: [index, "driverKind"],
        });
      }
      seen.add(driver.driverKind);
    }
  });

const runnerMessageBase = {} as const;

/**
 * The fence every post-authentication frame repeats in both directions. A
 * message that names a superseded connection is refused rather than applied to
 * whichever socket happens to be current.
 */
const fencedMessageBase = { ...RunnerConnectionFenceSchema.shape } as const;

/**
 * Capability advertised by Runners that notify the Home when their computer is
 * about to sleep: macOS/Windows desktop Runners, and of the Linux ones only a Cloud
 * Computer, which its Home can wake. Never Android.
 */
export const runnerPowerStateCapability = "runner-power-state-v1" as const;

export const RunnerPowerSleepingSchema = z.strictObject({
  ...fencedMessageBase,
  type: z.literal("runner.power.sleeping"),
});
export type RunnerPowerSleeping = z.infer<typeof RunnerPowerSleepingSchema>;

/**
 * Capability advertised by Runners that tell the Home when they were asked to
 * stop: an app update, a quit, a restart. The Runner stays connected until the
 * Home records it (`host.stopping.recorded`), and the Home counts a Run lost
 * only once its Runner disconnects, so a Run lost with this boot resumes as a
 * restart, not a crash.
 */
export const runnerPlannedStopCapability = "runner-planned-stop-v1" as const;

/** A stop for a Runner update, only when both peers understand the reason. */
export const runnerUpdateStopCapability = "runner-update-stop-v1" as const;

/**
 * The Runner takes another key for an account it already holds one for as a bare `submit`, which
 * is no work: it keeps no computer awake and changes nothing that would have to be read again.
 */
export const keyRenewalCapability = "key-renewal-v1" as const;

export const RunnerStoppingSchema = z.strictObject({
  ...fencedMessageBase,
  requestId: CorrelationIdSchema,
  type: z.literal("runner.stopping"),
  updating: z.literal(true).optional(),
});
export type RunnerStopping = z.infer<typeof RunnerStoppingSchema>;

/** The Home's answer to `runner.stopping`, once the stop is recorded (or could not be). */
export const HostStoppingRecordedSchema = z.strictObject({
  ...fencedMessageBase,
  requestId: CorrelationIdSchema,
  type: z.literal("host.stopping.recorded"),
});

export const runnerRestartingCloseCode = 4012;

/**
 * Capability advertised by Runners that tell the Home when the person stopped
 * agents on their computer (the desktop app's "Stop everything on this Mac")
 * and when they resume. Sent only to a Home whose welcome accepts it.
 */
export const runnerAgentStopCapability = "runner-agent-stop-v1" as const;
/**
 * A Runner that parses the `alwaysAsk` and `noLaunch` fields a connected agent's direct work adds.
 * The token keeps its released name: Runners negotiate it.
 */
export const agentSessionGuardsCapability = "agent-session-guards-v1" as const;
/** A Runner that accepts optional `folder` on `run.execute` to run tasks in a specific directory. */
export const threadFoldersCapability = "thread-folders-v1" as const;
/**
 * A Runner that takes `asleep` for a computer in a Run's machine access. Any other refuses the
 * whole `run.execute`, so it is told `offline`.
 */
export const machineAccessAsleepCapability = "machine-access-asleep-v1" as const;
/** A Runner that can warm its plugin cache outside of a Run. */
export const pluginSyncCapability = "plugin-sync-v1" as const;
/**
 * Kept for 0.1.808: a Runner that runs the plugin servers this tree places and confirms an MCP
 * session's close. The Home starts a plugin server, or opens any MCP session, only on a Runner
 * that advertises it, and refuses to place or start one anywhere else with
 * `pluginServersUpdateReason`: a 0.1.808 Runner's strict frames refuse a plugin server's frames,
 * ending its connection, and it never confirms a close, so a session there could only end unknown.
 *
 * Removal order: a Runner keeps advertising this, and `RunnerCapabilitySchema` keeps the value,
 * until no supported Home gates on it; a Home stops gating only once no supported Runner lacks it.
 */
export const pluginServersCapability = "plugin-servers-v1" as const;
export const pluginServersUpdateReason = "Update this computer to run plugin servers.";
/** Why a plugin server is refused on a phone, which runs none. */
export const pluginServersPhoneReason = "Plugin servers can't run on a phone.";

export const runExecuteRequiredCapabilities = [
  "execution-plane-v2",
  "native-session-continuation-v1",
  "assignments-v1",
  "thread-state-v1",
  "agent-tools-plan-v1",
  "settings-plugin-policy-v1",
  "message-origin-v1",
  "steer-answer-v1",
  threadFoldersCapability,
  pluginSyncCapability,
] as const satisfies readonly z.infer<typeof RunnerCapabilitySchema>[];

export const hostPluginsSyncMaxVersionsPerChunk = 128;

export const HostPluginsSyncSchema = z
  .strictObject({
    ...fencedMessageBase,
    type: z.literal("host.plugins.sync"),
    manifestId: z.string().min(1).max(128),
    chunkIndex: z.number().int().nonnegative().max(1023),
    chunkCount: z.number().int().positive().max(1024),
    versions: z.array(PinnedPluginSchema).max(hostPluginsSyncMaxVersionsPerChunk),
    token: capabilityTokenSchema,
    tokenExpiresAt: IsoDateTimeSchema,
  })
  .superRefine((value, context) => {
    if (value.chunkIndex >= value.chunkCount) {
      context.addIssue({
        code: "custom",
        message: "chunkIndex must be less than chunkCount",
        path: ["chunkIndex"],
      });
    }
  });
export type HostPluginsSync = z.infer<typeof HostPluginsSyncSchema>;

export const RunnerPluginsSyncRequestSchema = z.strictObject({
  ...fencedMessageBase,
  type: z.literal("runner.plugins.sync-request"),
});
export type RunnerPluginsSyncRequest = z.infer<typeof RunnerPluginsSyncRequestSchema>;

/** The person stopped agents on this computer; nothing new starts until they resume. */
export const RunnerAgentsStoppedSchema = z.strictObject({
  ...fencedMessageBase,
  /** When the person stopped them, as this computer saved it. */
  stoppedAt: IsoDateTimeSchema,
  type: z.literal("runner.agents.stopped"),
});
export type RunnerAgentsStopped = z.infer<typeof RunnerAgentsStoppedSchema>;

/**
 * Capability advertised by Runners that report signed device facts (`runner.device.facts`) and
 * read them again when the Home asks (`host.device.look`).
 */
export const runnerDeviceFactsCapability = "runner-device-facts-v2" as const;
/** A released Runner's: its facts are read, and it is never asked to look. */
export const releasedRunnerDeviceFactsCapability = "runner-device-facts-v1" as const;

export const ExitReportSchema = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("revoked"), revision: ExitRevision }),
  z.strictObject({ op: z.literal("enrol"), requestId: z.uuid(), publicKey: ExitKey }),
  z.strictObject({ op: z.literal("declined"), requestId: z.uuid() }),
  z.strictObject({
    op: z.literal("beat"),
    revision: ExitRevision,
    up: z.boolean(),
    sequence: z.int().positive(),
  }),
]);
export type ExitReport = z.infer<typeof ExitReportSchema>;
export const ExitControlSchema = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("enable"), requestId: z.uuid(), revision: ExitRevision }),
  z.strictObject({ op: z.literal("remove"), revision: ExitRevision }),
  z.strictObject({
    op: z.literal("target"),
    revision: ExitRevision,
    sequence: z.int().positive(),
    target: BrowserExitTargetSchema,
  }),
]);
export type ExitControl = z.infer<typeof ExitControlSchema>;

export const RunnerDeviceFactsSchema = z.strictObject({
  ...fencedMessageBase,
  facts: DeviceFactsSchema,
  type: z.literal("runner.device.facts"),
});
export type RunnerDeviceFacts = z.infer<typeof RunnerDeviceFactsSchema>;

/** Read this device's facts again, and report them if they changed (or whenever `force` is set). */
export const HostDeviceLookSchema = z.strictObject({
  ...fencedMessageBase,
  /** Report what this device reads now even when it matches its last report. */
  force: z.literal(true).optional(),
  type: z.literal("host.device.look"),
});
export type HostDeviceLook = z.infer<typeof HostDeviceLookSchema>;

/** The person resumed agents on this computer; held work may start now. */
export const RunnerAgentsResumedSchema = z.strictObject({
  ...fencedMessageBase,
  type: z.literal("runner.agents.resumed"),
});
export type RunnerAgentsResumed = z.infer<typeof RunnerAgentsResumedSchema>;

/**
 * Everything an agent-executing machine offers. Only this module carries an
 * environment, harnesses and storage: a Runner that exists to relay a browser
 * or a messaging transport has no work location and must not be made to invent
 * one.
 */
export const RunnerAgentsModuleSchema = z.object({
  // Exactly one. A Runner holds a single unscoped harness registry and its
  // identity refuses any other environment, so advertising a list the
  // reconciler could never honor per-environment only invited callers to
  // loop over it.
  environmentIds: z.array(EnvironmentIdSchema).length(1),
  computerTool: z.literal(1).optional(),
  reconcileHarnessInspection: z
    .number()
    .int()
    .positive()
    .transform((version) => (version === 1 ? (1 as const) : undefined))
    .optional(),
  /** Absent on Runners that cannot give a Run files or take them from it. */
  runFiles: z.literal(1).optional(),
  harnessDrivers: RunnerHarnessDriversSchema,
  // Present exactly when this Runner advertises local-directory. It carries
  // the disk's durable identity plus what that disk currently holds, so a
  // reconnect is reconciled without asking binding by binding.

  loginFill: z
    .number()
    .int()
    .positive()
    .transform((version) => (version === 1 ? (1 as const) : undefined))
    .optional(),
});
export type RunnerAgentsModule = z.infer<typeof RunnerAgentsModuleSchema>;

export const RunnerBrowserModuleSchema = z
  .object({
    standardCdp: z.literal(1).optional().catch(undefined),
    standardCdpLineage: z.literal(1).optional().catch(undefined),
    standardCdpDefaults: z.literal(1).optional().catch(undefined),
    /** The runtime enforces a connected agent's CDP itself when a command says it is one's. */
    connectionCommands: z.literal(1).optional().catch(undefined),
    /** It reads the attach ticket's `signInConsent` claim, so the Home may issue one. */
    signInConsent: z.literal(1).optional().catch(undefined),
    wholeContextCdp: z.literal(1).optional().catch(undefined),
    standardCdpLeaseRecovery: z.literal(1).optional().catch(undefined),
    standardCdpAttemptRecovery: z.literal(1).optional().catch(undefined),
    cardFill: z
      .number()
      .int()
      .positive()
      .transform((v) => (v === 1 ? (1 as const) : undefined))
      .optional(),
    localProfileStorage: z
      .object({ storageInstanceId: z.uuid(), engine: BrowserEngineSchema })
      .optional()
      .catch(undefined),
    /** Page-provider contract, available only after the engine Security probe. */
    passkeys: z
      .number()
      .int()
      .positive()
      .transform((version) => (version === 1 ? version : undefined))
      .optional(),
    navigationVersion: z
      .number()
      .int()
      .positive()
      .transform((version) => (version === 1 ? version : undefined))
      .optional(),
    navigationAttributionVersion: z
      .number()
      .int()
      .positive()
      .transform((version) => (version === 1 ? version : undefined))
      .optional(),
    tabRestoreVersion: z
      .number()
      .int()
      .positive()
      .transform((version) => (version === 1 ? version : undefined))
      .optional(),
    popupFollowVersion: z
      .number()
      .int()
      .positive()
      .transform((version) => (version === 1 ? version : undefined))
      .optional(),
    /** It reads the attach ticket's `actor` claim, so the Home may issue one. */
    actorClaim: z
      .number()
      .int()
      .positive()
      .transform((version) => (version === 1 ? version : undefined))
      .optional(),
    /**
     * It keeps Opensteer's own pages with the person: it takes the Account's origins among the
     * Home's addresses, and gives no agent a page, request or cookie of either.
     */
    ownPages: z
      .number()
      .int()
      .positive()
      .transform((version) => (version === 1 ? (1 as const) : undefined))
      .optional(),
    /** Person tabs can reattach after an interrupted transport, including on the same boot. */
    personTransportReattach: z
      .number()
      .int()
      .positive()
      .transform((version) => (version === 1 ? (1 as const) : undefined))
      .optional(),
    /**
     * Its pages can offer and fill a person's saved logins, and from 2 offer
     * to save one the person typed (`person-fill.ts`).
     */
    personFill: z
      .number()
      .int()
      .positive()
      .transform((version) => (version === 1 || version === 2 ? version : undefined))
      .optional(),
    // Older signed Runner descriptors have no version. Keep them admissible so
    // their agents, shell and integrations modules continue to work; browser
    // placement checks the capability version before it can be used.
    wireVersion: z.number().int().positive().optional(),
    runtimeId: z.string().min(1).max(255),
    /**
     * The browser this Runner serves applies a Host-originated `state.import`
     * to a live context. Absent on an older Runner, which is never sent a frame
     * it cannot parse.
     */
    stateImport: z.literal(true).optional(),
    /**
     * The browser this Runner serves answers a Host-originated `state.export`
     * for a live context. Absent on an older Runner, which is never sent the frame.
     */
    stateExport: z.literal(true).optional(),
    /** The browser this Runner serves answers `state.storage`. Absent: it carries cookies only. */
    siteStorage: z.literal(true).optional(),
    /**
     * The browser this Runner serves stages page-bound files through
     * `Opensteer.stageFile` and accepts file inputs and drag data inside each
     * session's staged folder. Absent on an older Runner.
     */
    fileStaging: z.literal(true).optional(),
    /** Authorizes saved-login field fills on the Mac running this browser. */
    // Unsupported optional feature versions are disabled, never reinterpreted.
    signIn: z
      .object({ version: z.number().int().positive() })
      .transform((value) => (value.version === 3 ? { version: 3 as const } : undefined))
      .optional(),
    basicInput: z
      .number()
      .int()
      .positive()
      .transform((version) => (version === 1 ? (1 as const) : undefined))
      .optional(),
    surfaceState: z
      .number()
      .int()
      .positive()
      .transform((version) => (version === 1 ? (1 as const) : undefined))
      .optional(),
    /** Typed session-scoped agent actions, independent of CDP. */
    agentActions: z
      .number()
      .int()
      .positive()
      .transform((version) => (version === 1 ? version : undefined))
      .optional(),
    /**
     * The browser this Runner serves applies the agent CDP boundary: page-level
     * methods, parameters and events only. The Host gives agents no CDP on a
     * browser without it.
     */
    cdpBoundary: z
      .number()
      .int()
      .positive()
      .transform((version) => (version === 1 ? version : undefined))
      .optional(),
    /**
     * Independent human/agent targets, exact viewer surface metadata and dialog
     * IDs. Pages follow the person's view (`viewport.follow`) and start at the
     * attach ticket's size. The Host translates viewer messages for older Runners.
     */
    sharedControl: z
      .number()
      .int()
      .positive()
      .transform((version) => (version === 1 ? version : undefined))
      .optional(),
    /** Can return a bounded still of an already live document without taking a viewer. */
    tabPreview: z
      .number()
      .int()
      .positive()
      .transform((version) => (version === 1 ? (1 as const) : undefined))
      .optional(),
    /** Supports per-page mobile layout and reports the effective layout on tab records. */
    mobileViewport: z
      .number()
      .int()
      .positive()
      .transform((version) => (version === 1 ? (1 as const) : undefined))
      .optional(),
    /**
     * The editing contract (`editing.ts`): keystrokes with text, commands,
     * live compositions, verified text edits and editing context. V1 includes an
     * isolated engine clipboard; v2 advertises that separately.
     */
    editing: z
      .number()
      .int()
      .positive()
      .transform((version): 1 | 2 | undefined =>
        version === 1 || version === 2 ? version : undefined,
      )
      .optional(),
    /** Required for editing v2; true means the engine isolates clipboard operations. */
    clipboard: z.boolean().optional(),
  })
  .transform(({ editing, clipboard, localProfileStorage, ...module }) => {
    const version = editing === 2 && clipboard === undefined ? undefined : editing;
    return {
      ...module,
      ...(localProfileStorage
        ? {
            localProfileStorage,
          }
        : {}),
      ...(version ? { editing: version } : {}),
      ...(version === 2 ? { clipboard } : {}),
    };
  });
export type RunnerBrowserModule = z.infer<typeof RunnerBrowserModuleSchema>;

export const RunnerMessagingModuleSchema = z.object({
  capabilities: z.array(ChannelRuntimeCapabilitySchema).min(1).max(64),
  /** Takes `host.deliveries.available`, so it need not keep asking for work. */
  deliveryWake: z
    .number()
    .int()
    .positive()
    .transform((version) => (version === 1 ? (1 as const) : undefined))
    .optional(),
});
export type RunnerMessagingModule = z.infer<typeof RunnerMessagingModuleSchema>;

/** Mac execution trusts Host owner decisions; Android keeps its independent contract. */
export const runnerIntegrationsProtocolVersion = 6;
export const androidIntegrationsProtocolVersion = 4;

export const RunnerIntegrationsModuleSchema = z
  .object({
    screenDrivers: z
      .number()
      .int()
      .positive()
      .transform((version) => (version === 1 ? (1 as const) : undefined))
      .optional(),
    screenDriverStandby: z
      .number()
      .int()
      .positive()
      .transform((version) => (version === 1 ? (1 as const) : undefined))
      .optional(),
    /** Absent on Runners whose apps cannot move files for an operation. */
    appFiles: z
      .number()
      .int()
      .positive()
      .transform((v) => (v === 1 ? (1 as const) : undefined))
      .optional(),
    cardUse: z
      .number()
      .int()
      .positive()
      .transform((v) => (v === 1 ? (1 as const) : undefined))
      .optional(),
    /** Deletes a removed plugin's data on request; older Runners keep it until they update. */
    pluginDataRemoval: z
      .number()
      .int()
      .positive()
      .transform((v) => (v === 1 ? (1 as const) : undefined))
      .optional(),
    computerUseVersion: z
      .number()
      .int()
      .positive()
      .transform((version) => (version === 2 ? (2 as const) : undefined))
      .optional(),
    macSessionVersion: z
      .number()
      .int()
      .positive()
      .transform((v) => (v === 1 ? (1 as const) : undefined))
      .optional(),
    /** Ciphertext may reach the executor only when every Mac hop supports this version. */
    loginText: z
      .number()
      .int()
      .positive()
      .transform((version) => (version === 1 ? (1 as const) : undefined))
      .optional(),
    /** Only the Personal desktop's live vault authority supplies this control path. */
    passwordSignIn: z
      .number()
      .int()
      .positive()
      .transform((version) => (version === 2 ? (2 as const) : undefined))
      .optional(),
    ownerViewVersion: z.number().int().positive().max(1000).optional(),
    /**
     * The person's input into exact Mac app windows, shared with the agent's
     * actions. Only version 2 is understood; the exclusive version 1 is disabled.
     */
    macOwnerInputVersion: z
      .number()
      .int()
      .positive()
      .transform((version) => (version === 2 ? version : undefined))
      .optional(),
    macWindowVideoVersion: z
      .number()
      .int()
      .positive()
      .transform((version) => (version === 1 ? version : undefined))
      .optional(),
    /** Selected-text Cut; requires integrations.editing and Host display.start confirmation. */
    displayCut: z
      .number()
      .int()
      .positive()
      .transform((version) => (version === 1 ? version : undefined))
      .optional(),
    /** Android display editing. A Host confirms support on display.start before new frames flow. */
    editing: z
      .number()
      .int()
      .positive()
      .transform((version) => (version === 1 ? version : undefined))
      .optional(),
    /**
     * Android accepts the person's display input alongside the agent's acts,
     * with no Take over. A Host confirms it on display.start before sending input.
     */
    sharedInput: z
      .number()
      .int()
      .positive()
      .transform((version) => (version === 1 ? version : undefined))
      .optional(),
    /** Shared encoder cap for Mac and Android, confirmed by the Host on display.start. */
    displayProfile: z
      .number()
      .int()
      .positive()
      .transform((version) => (version === 1 ? version : undefined))
      .optional(),
    phoneOwnerControl: z
      .number()
      .int()
      .positive()
      .transform((version) => (version === 1 ? version : undefined))
      .optional(),
    /**
     * The Driver Protocol v12 driver behind computer use on a Windows or Linux
     * computer: its backend and how it delivers input. Read tolerantly — an
     * unknown backend reads as no driver, never as a Mac.
     */
    computerUseDriver: z
      .object({
        protocolVersion: z.number().int().positive().max(1_000),
        backend: z
          .string()
          .transform((backend) => DriverBackendSchema.safeParse(backend).data)
          .optional(),
        inputScope: z
          .string()
          .transform((scope) => InputScopeSchema.safeParse(scope).data)
          .optional(),
        backgroundControl: z.boolean(),
        sharedDesktopInput: z.boolean(),
      })
      .optional(),
    platform: ComputerAppPlatformSchema,
    // Android, Mac and iPhone have independent protocol versions.
    protocolVersion: z.number().int().positive().optional(),
  })
  .refine(
    (module) => module.screenDrivers === undefined || module.platform === "darwin",
    "Only Mac integrations can serve screen drivers",
  )

  .refine(
    (module) =>
      module.screenDriverStandby === undefined ||
      (module.platform === "darwin" && module.screenDrivers === 1),
    "Screen driver standby requires Mac screen drivers",
  );
export type RunnerIntegrationsModule = z.infer<typeof RunnerIntegrationsModuleSchema>;

/**
 * What an Android phone's owner does about an app too old for this Host. A
 * current app updates itself from its Host when refused; an app too old to do
 * that shows this sentence, and only setup over USB can update it.
 */
export const agentPhoneOutdatedReason =
  "This phone's Opensteer app is out of date. Plug the phone into a computer and add it again to update it.";

export function runnerSupportsScreenDrivers(module: RunnerIntegrationsModule | undefined): boolean {
  return (
    module?.platform === "darwin" &&
    module.protocolVersion === runnerIntegrationsProtocolVersion &&
    module.screenDrivers === 1
  );
}

export function runnerSupportsComputerUse(module: RunnerIntegrationsModule | undefined): boolean {
  if (
    module?.protocolVersion !== runnerIntegrationsProtocolVersion ||
    module.computerUseVersion !== 2
  )
    return false;
  if (module.platform === "darwin") return true;
  // A Windows or Linux computer has computer use exactly when its desktop names a v12 driver.
  return (
    (module.platform === "win32" || module.platform === "linux") &&
    module.computerUseDriver?.backend !== undefined &&
    module.computerUseDriver.protocolVersion >= computerUseDriverProtocolVersion
  );
}

/**
 * Whether these integrations may offer protected login text, password sign-in or card use.
 * Password sign-in and card use exist only because a Mac and its Apple account provide them;
 * protected login text also reaches an Android phone's own fields. A Windows or Linux computer
 * offers none of them, whatever its descriptor says, so every reader asks through here.
 */
export function runnerOffersProtectedInputFeature(
  module: RunnerIntegrationsModule | undefined,
  feature: "loginText" | "passwordSignIn" | "cardUse",
): boolean {
  if (module === undefined || module[feature] === undefined) return false;
  if (feature === "loginText") return module.platform === "darwin" || module.platform === "android";
  return module.platform === "darwin";
}

/**
 * Whether acting on this computer takes its one physical input seat: its driver can only act
 * through the person's shared pointer and keyboard. A Mac's helper acts in the background.
 */
export function runnerComputerUseNeedsInputSeat(
  module: RunnerIntegrationsModule | undefined,
): boolean {
  const driver = module?.computerUseDriver;
  if (!driver || module?.platform === "darwin") return false;
  return driver.sharedDesktopInput && !driver.backgroundControl;
}

export function runnerIntegrationsCompatibilityReason(
  module: RunnerIntegrationsModule | undefined,
): string | null {
  if (module?.platform === "ios")
    return module.protocolVersion === iphoneIntegrationsProtocolVersion
      ? null
      : iphoneOutdatedReason;
  if (
    module?.protocolVersion ===
    (module?.platform === "android"
      ? androidIntegrationsProtocolVersion
      : runnerIntegrationsProtocolVersion)
  )
    return null;
  return module?.platform === "android"
    ? agentPhoneOutdatedReason
    : "Update Opensteer on this computer to use app approvals and local MCP servers.";
}

export const RunnerModulesSchema = z
  .object({
    agents: RunnerAgentsModuleSchema.optional(),
    browser: RunnerBrowserModuleSchema.optional(),
    integrations: RunnerIntegrationsModuleSchema.optional(),
    messaging: RunnerMessagingModuleSchema.optional(),
    shell: RunnerShellModuleSchema.optional(),
  })
  .superRefine((modules, context) => {
    if (
      !modules.agents &&
      !modules.browser &&
      !modules.integrations &&
      !modules.messaging &&
      !modules.shell
    ) {
      context.addIssue({ code: "custom", message: "A Runner must advertise at least one module" });
    }
  });
export type RunnerModules = z.infer<typeof RunnerModulesSchema>;

export function advertisedRunnerModules(modules: RunnerModules): readonly RunnerModuleName[] {
  return RunnerModuleNameSchema.options.filter((name) => modules[name] !== undefined);
}

export const RunnerDescriptorSchema = z
  .object({
    agentsStoppedSince: IsoDateTimeSchema.nullable().optional(),
    bootId: RunnerBootIdSchema,
    /** Stable identity of the host OS boot; changes on machine reboot. */
    machineBootId: z.string().trim().min(1).max(128).optional(),
    // Capability names are an extensible set, independent of required semantics.
    capabilities: z
      .array(z.string())
      .max(100)
      .transform((names) => names.filter((name) => RunnerCapabilitySchema.safeParse(name).success))
      .pipe(z.array(RunnerCapabilitySchema).max(100)),
    /**
     * The computer this Runner runs on. Absent from an older Runner, and from
     * the Deployment's own browser and messaging services, which are not
     * computers anybody recognises by shape.
     */
    device: RunnerDeviceSchema.optional(),
    /** Last-known signed facts about this device's OS permissions, power and helpers. */
    deviceFacts: DeviceFactsSchema.optional(),
    // Unknown module names are stripped by the owning modules object.
    modules: RunnerModulesSchema,
    name: z.string().trim().min(1).max(120),
    runnerId: RunnerIdSchema,
    runnerKind: z.enum(["main", "local", "managed"]),
    runtimeVersion: z.string().min(1).max(120),
  })
  .superRefine((descriptor, context) => {
    const phone = descriptor.modules.integrations;
    if (
      phone?.platform === "android" &&
      (phone.protocolVersion !== androidIntegrationsProtocolVersion ||
        phone.ownerViewVersion !== undefined)
    ) {
      context.addIssue({
        code: "custom",
        message: agentPhoneOutdatedReason,
        path: ["modules", "integrations"],
      });
    }
    if (new Set(descriptor.capabilities).size !== descriptor.capabilities.length) {
      context.addIssue({ code: "custom", message: "Runner capabilities must be unique" });
    }
  });
export type RunnerDescriptor = z.infer<typeof RunnerDescriptorSchema>;

/** The environments this Runner may execute on, which is empty without agents. */
export function runnerEnvironmentIds(
  descriptor: Pick<RunnerDescriptor, "modules">,
): readonly EnvironmentId[] {
  return descriptor.modules.agents?.environmentIds ?? [];
}

/**
 * Whether a module can serve work right now, which the descriptor never says.
 * A descriptor is a claim about what the machine offers; readiness is the
 * Runner's own check of whether the thing behind that claim actually answered.
 * A heartbeat renews connection authority and deliberately reports nothing
 * here, so a live socket alone can never make a module routable.
 */
export const RunnerModuleReadinessSchema = z.enum(["ready", "degraded", "unavailable"]);
export type RunnerModuleReadiness = z.infer<typeof RunnerModuleReadinessSchema>;

export const RunnerModuleReadinessReportSchema = z.strictObject({
  checkedAt: IsoDateTimeSchema,
  detail: z.string().trim().min(1).max(500).nullable(),
  module: RunnerModuleNameSchema,
  readiness: RunnerModuleReadinessSchema,
});
export type RunnerModuleReadinessReport = z.infer<typeof RunnerModuleReadinessReportSchema>;

/** Primary Runner identity proof format; independent of the browser/client API epoch. */
export const runnerProofFormatVersion = 2;
export const runnerProofFormatUpdateReason =
  "Runner proof format differs from this Host. Update Opensteer on the Host and this computer; update Agent Phone over USB once for proof format v2.";

export const RunnerChallengeSchema = z.object({
  ...runnerMessageBase,
  challengeId: RunnerChallengeIdSchema,
  expiresAt: IsoDateTimeSchema,
  hostSessionId: z.string().regex(/^[A-Za-z0-9_-]{32,255}$/),
  nonce: z.string().regex(/^[A-Za-z0-9_-]{32,255}$/),
  // Missing on a pre-v2 Host, so the producer can report an actionable refusal.
  proofFormatVersion: z.number().int().positive().optional(),
  runEventsVersion: z.number().int().positive().optional(),
  /** Advertised by Hosts whose strict catalog schema accepts `usage.windows[].providerIds`. */
  usageWindowProviderIds: z.literal(true).optional(),
  /** Advertised by Hosts whose strict `runner.harness-catalog` schema accepts `reconciled`. */
  harnessCatalogReconciled: z.literal(true).optional(),
  /** Advertised by Hosts whose strict catalog schema accepts v2 fields (`subProviders`, `updateRequiredModels`, `completeness`, `defaultAlias`, and model metadata). */
  harnessCatalogV2: z.literal(true).optional(),
  /** Older Hosts strictly parse catalogs and cannot accept sign-in evidence. */
  catalogSignInAge: z.literal(true).optional(),
  /**
   * Keeps what a task leaves running, and reads a command's exit code, the sizes around a
   * compaction and an engine's own commands. An older Host is sent none of these.
   */
  taskWork: z.literal(true).optional(),
  /** Keeps the services tasks set up on their computer (`runner.services`). */
  keptServices: z.literal(true).optional(),
  /** Allows the Runner to refresh engine details on the existing connection. */
  harnessDriverUpdates: z.literal(true).optional(),
  /**
   * Kept for 0.1.808: advertised by Hosts that read `confirmed` on `runner.integrations.mcp.closed`.
   * A Runner sends `confirmed` only to one of them; a 0.1.808 Home's strict schema refuses it.
   */
  mcpClosedConfirmed: z.literal(true).optional(),
  type: z.literal("host.challenge"),
});
export type RunnerChallenge = z.infer<typeof RunnerChallengeSchema>;

const runnerProofBase = {
  ...runnerMessageBase,
  challengeId: RunnerChallengeIdSchema,
  descriptor: RunnerDescriptorSchema,
  proofFormatVersion: z.literal(runnerProofFormatVersion),
  signature: z.string().regex(/^[A-Za-z0-9_-]{86}$/),
} as const;

export const RunnerAuthenticateSchema = z.strictObject({
  ...runnerProofBase,
  type: z.literal("runner.authenticate"),
});

export const RunnerEnrollmentCredentialSchema = z.strictObject({
  enrollmentToken: z.string().min(32).max(4_096),
  kind: z.literal("host-enrollment-token"),
});
export type RunnerEnrollmentCredential = z.infer<typeof RunnerEnrollmentCredentialSchema>;

export const RunnerEnrollSchema = z.strictObject({
  ...runnerProofBase,
  credential: RunnerEnrollmentCredentialSchema,
  publicKeyPem: z.string().min(64).max(16_384),
  type: z.literal("runner.enroll"),
});

const RunnerProofSchema = z.discriminatedUnion("type", [
  RunnerAuthenticateSchema,
  RunnerEnrollSchema,
]);
export type RunnerProof = z.infer<typeof RunnerProofSchema>;

/** Envelope parsing must preserve the descriptor value exactly as received. */
const runnerWireProofBase = {
  challengeId: RunnerChallengeIdSchema,
  descriptor: z
    .unknown()
    .refine(
      (value) => value !== null && typeof value === "object" && !Array.isArray(value),
      "Runner descriptor must be a JSON object",
    ),
  proofFormatVersion: z.number().int().positive().optional(),
  signature: runnerProofBase.signature,
};
export const RunnerWireAuthenticateSchema = z.strictObject({
  ...runnerWireProofBase,
  type: z.literal("runner.authenticate"),
});
export const RunnerWireProofSchema = z.discriminatedUnion("type", [
  RunnerWireAuthenticateSchema,
  z.strictObject({
    ...runnerWireProofBase,
    credential: RunnerEnrollmentCredentialSchema,
    publicKeyPem: RunnerEnrollSchema.shape.publicKeyPem,
    type: z.literal("runner.enroll"),
  }),
]);
export type RunnerWireProof = z.infer<typeof RunnerWireProofSchema>;
/** Identity-only update verification shares the raw v2 proof, never a domain projection. */
export const RunnerUpdateProofSchema = RunnerWireAuthenticateSchema;
export type RunnerUpdateProof = z.infer<typeof RunnerUpdateProofSchema>;

const watchLogTailSchema = z
  .string()
  .max(16 * 1_024)
  .refine((value) => utf8ByteLength(value) <= 16 * 1_024, "Watch log tail exceeds 16 KiB");

/**
 * What the Host asks of a voice call. Every command names the call's Run, so a
 * delayed command for a replaced call never reaches its successor. Stopping a
 * call is `run.interrupt` on its Run, like any other Stop.
 */
const voiceCallAddress = { sessionId: VoiceSessionIdSchema, runId: RunIdSchema };
export const RunnerVoiceCommandSchema = z.discriminatedUnion("action", [
  /**
   * Hands the client's offer to this Runner's execution of the Run, which
   * creates the call and answers. The offer travels only here.
   */
  z.strictObject({ action: z.literal("start"), ...voiceCallAddress, offer: VoiceSdpSchema }),
  z.strictObject({ action: z.literal("renew"), ...voiceCallAddress }),
  /** Speaks once per id, in the order the call accepted them. */
  z.strictObject({
    action: z.literal("say"),
    ...voiceCallAddress,
    id: VoiceSayIdSchema,
    text: VoiceSayTextSchema,
  }),
  z.strictObject({ action: z.literal("context"), ...voiceCallAddress, view: VoiceViewSchema }),
]);
export type RunnerVoiceCommand = z.infer<typeof RunnerVoiceCommandSchema>;
export const RunnerVoiceResultSchema = z.discriminatedUnion("ok", [
  z.strictObject({ ok: z.literal(true), answer: VoiceSdpSchema.optional() }),
  z.strictObject({
    ok: z.literal(false),
    reason: VoiceRefusalReasonSchema,
    message: z.string().min(1).max(500),
  }),
]);
export type RunnerVoiceResult = z.infer<typeof RunnerVoiceResultSchema>;

export const BackgroundTextAttemptIdSchema = z.string().min(1).max(200);
/**
 * Background text attempts one Runner runs at once. The Host sends no more than
 * this, starting each attempt's deadline when it sends; the Runner holds any
 * excess until a slot frees, so a busy Runner never fails a candidate.
 */
export const backgroundTextAttemptsPerRunner = 2;
export const BackgroundTextFailureSchema = z.enum([
  "refused",
  "signed-out",
  "usage-limit",
  "timeout",
  "unavailable",
  "failed",
]);
export type BackgroundTextFailure = z.infer<typeof BackgroundTextFailureSchema>;
export const BackgroundTextResultSchema = z.discriminatedUnion("ok", [
  z.strictObject({ ok: z.literal(true), text: z.string().max(20_000) }),
  z.strictObject({ ok: z.literal(false), failure: BackgroundTextFailureSchema }),
]);
export const HostBackgroundTextSchema = z.strictObject({
  ...fencedMessageBase,
  type: z.literal("host.background-text"),
  attemptId: BackgroundTextAttemptIdSchema,
  environmentId: EnvironmentIdSchema,
  harnessInstanceId: HarnessInstanceIdSchema,
  harnessRevision: HarnessRuntimeRevisionSchema,
  modelSelection: ModelSelectionSchema,
  prompt: z.string().min(1).max(20_000),
  deadline: IsoDateTimeSchema,
});
export const RunnerBackgroundTextResultSchema = z.strictObject({
  ...fencedMessageBase,
  type: z.literal("runner.background-text-result"),
  attemptId: BackgroundTextAttemptIdSchema,
  result: BackgroundTextResultSchema,
});

/** 1 PiB: above any computer a Runner runs on, and still an exact JavaScript integer. */
const maxMachineMemoryBytes = 2 ** 50;

/** Where a computer draws its power from right now. */
export const RunnerMachinePowerSchema = z.strictObject({
  source: z.enum(["ac", "battery"]),
  batteryPercent: z.number().int().min(0).max(100).optional(),
});
export type RunnerMachinePower = z.infer<typeof RunnerMachinePowerSchema>;

/**
 * Live facts about the computer a Runner runs on, carried on each heartbeat
 * and kept by the Host in memory only. Memory is what the Runner itself may
 * use: its container's limit when it runs under one, the computer's otherwise.
 * `loadAverage1m` is absent where the platform has none (Windows); `power` is
 * absent when the Runner could not read it.
 */
export const RunnerMachineFactsSchema = z.strictObject({
  memoryTotalBytes: z.number().int().positive().max(maxMachineMemoryBytes),
  memoryAvailableBytes: z.number().int().nonnegative().max(maxMachineMemoryBytes),
  cpuCount: z.number().int().positive().max(65_536),
  loadAverage1m: z.number().nonnegative().max(1_000_000).optional(),
  power: RunnerMachinePowerSchema.optional(),
});
export type RunnerMachineFacts = z.infer<typeof RunnerMachineFactsSchema>;

/** A connected computer's last reported facts, with the Runs the Host has it executing now. */
export const LiveMachineFactsSchema = RunnerMachineFactsSchema.extend({
  runningTasks: z.number().int().nonnegative(),
});
export type LiveMachineFacts = z.infer<typeof LiveMachineFactsSchema>;

/** Only for the person's Diagnostics. Never part of shared machine facts or a health report. */
export const WorkspaceDiskSchema = z.strictObject({
  freeBytes: z.number().int().nonnegative(),
  folders: z
    .array(
      z.strictObject({
        name: z
          .string()
          .min(1)
          .max(255)
          .regex(/^[^/\p{Cc}\p{Cf}]+$/u),
        bytes: z.number().int().nonnegative(),
      }),
    )
    .max(3),
});
export type WorkspaceDisk = z.infer<typeof WorkspaceDiskSchema>;

export const RunnerAgentInstructionsReportSchema = z.strictObject({
  ...fencedMessageBase,
  type: z.literal("runner.agent-instructions.report"),
  environmentId: EnvironmentIdSchema,
  readSequence: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  readAt: IsoDateTimeSchema,
  result: z.discriminatedUnion("status", [
    z.strictObject({ status: z.literal("present"), text: AgentInstructionsTextSchema }),
    z.strictObject({ status: z.literal("missing") }),
    z.strictObject({ status: z.literal("unusable"), message: z.string().min(1).max(500) }),
  ]),
});
export type RunnerAgentInstructionsReport = z.infer<typeof RunnerAgentInstructionsReportSchema>;

export const backgroundWorkMaxItems = 64;

/** One thing a task left running after its reply. */
export const BackgroundWorkItemSchema = z.strictObject({
  id: z.string().min(1).max(2048),
  kind: z.enum(["command", "scheduled", "monitor"]),
  label: z.string().max(500),
});
export type BackgroundWorkItem = z.infer<typeof BackgroundWorkItemSchema>;
/** The latest of what one of them printed. */
export const BackgroundWorkOutputSchema = z.strictObject({
  id: z.string().min(1).max(2048),
  text: z.string().max(4096),
});
export type BackgroundWorkOutput = z.infer<typeof BackgroundWorkOutputSchema>;

export const keptServicesMaxItems = 256;

/**
 * A service of the computer's own that a task set up (`systemd-run --user`). It outlives the Run,
 * the task and the Runner, until someone ends it or the computer starts again.
 */
export const KeptServiceSchema = z.strictObject({
  /** What the computer calls it. */
  name: z.string().min(1).max(255),
  threadId: ThreadIdSchema,
  /** The Run it was first seen after, where this Runner knows. */
  runId: RunIdSchema.optional(),
  /**
   * When that Run began, by the computer's clock. It decides where the Home does not know the Run,
   * as after a restore from before it.
   */
  since: IsoDateTimeSchema.optional(),
  /** What it is, for people: its program, folder and port. */
  label: z.string().max(500),
});
export type KeptService = z.infer<typeof KeptServiceSchema>;

export const RunnerOperationalMessageSchema = z.discriminatedUnion("type", [
  /** Every service its tasks keep on this computer now. A later list replaces it. */
  z.strictObject({
    ...fencedMessageBase,
    type: z.literal("runner.services"),
    environmentId: EnvironmentIdSchema,
    services: z.array(KeptServiceSchema).max(keptServicesMaxItems),
    /** There are more than fit, so one that is not named may still run. */
    more: z.literal(true).optional(),
  }),
  /** Everything a task has running now. A later list of the same boot replaces it. */
  z.strictObject({
    ...fencedMessageBase,
    type: z.literal("runner.background-work"),
    threadId: ThreadIdSchema,
    sequence: z.number().int().positive(),
    items: z.array(BackgroundWorkItemSchema).max(backgroundWorkMaxItems),
  }),
  /** What a task is told once about work it left running. Sent again until acknowledged. */
  z.strictObject({
    ...fencedMessageBase,
    type: z.literal("runner.background-report"),
    reportId: z.uuid(),
    threadId: ThreadIdSchema,
    /** The Run that started the work. */
    runId: RunIdSchema,
    text: z.string().min(1).max(16000),
    /** Starts a turn. Otherwise the task reads it with its next message. */
    wakes: z.boolean(),
  }),
  z.strictObject({
    ...fencedMessageBase,
    type: z.literal("runner.background-work.output"),
    requestId: CorrelationIdSchema,
    output: z.array(BackgroundWorkOutputSchema).max(backgroundWorkMaxItems),
  }),
  /** An engine moved a task's conversation to another of its models, and said so in the task. */
  z.strictObject({
    ...fencedMessageBase,
    type: z.literal("runner.model-changed"),
    threadId: ThreadIdSchema,
    runId: RunIdSchema,
    from: ModelIdSchema,
    to: ModelIdSchema,
  }),
  RunnerBackgroundTextResultSchema,
  RunnerSkillMetadataReportSchema,
  RunnerSettingsReportSchema,
  RunnerAgentInstructionsReportSchema,
  RunnerAgentHomeReportSchema,
  RunnerAppResultSchema,
  RunnerAppStateSchema,
  RunnerAppsSyncResultSchema,
  RunnerPluginsSyncRequestSchema,
  RunnerRunFileResultSchema,
  RunnerHomeFileResultSchema,
  RunnerOutputImagePublishSchema,
  z.strictObject({
    ...fencedMessageBase,
    type: z.literal("runner.heartbeat"),
    activeRunIds: z.array(RunIdSchema).max(1_000),
    activeTriggerOccurrenceIds: z.array(TriggerOccurrenceIdSchema).max(1_000),
    activeWatchActivationIds: z.array(TriggerWatchActivationIdSchema).max(1_000),
    machine: RunnerMachineFactsSchema.optional(),
    workspaceDisk: WorkspaceDiskSchema.optional(),
    sentAt: IsoDateTimeSchema,
  }),
  z.strictObject({
    ...fencedMessageBase,
    modules: z.array(RunnerModuleReadinessReportSchema).min(1).max(5),
    type: z.literal("runner.modules.report"),
  }),
  // A released Runner says it beside its facts, which are what is read.
  z.strictObject({
    ...fencedMessageBase,
    fullDiskAccess: z.boolean(),
    type: z.literal("runner.shell.full-disk-access"),
  }),
  z.strictObject({
    ...fencedMessageBase,
    module: RunnerAuxiliaryModuleSchema,
    requestId: RunnerAuxiliaryRequestIdSchema,
    type: z.literal("runner.auxiliary.ticket-request"),
  }),
  /** A fresh token for a Run this connection holds, while its grant stands. */
  z.strictObject({
    ...fencedMessageBase,
    requestId: RunnerAuxiliaryRequestIdSchema,
    runId: RunIdSchema,
    type: z.literal("runner.grants.refresh"),
  }),
  z.strictObject({
    ...fencedMessageBase,
    type: z.literal("runner.command-accepted"),
    commandId: CommandIdSchema,
    correlationId: CorrelationIdSchema,
    stopState: AttemptStopStateSchema.optional(),
  }),
  z.strictObject({
    ...fencedMessageBase,
    type: z.literal("runner.command-rejected"),
    commandId: CommandIdSchema,
    correlationId: CorrelationIdSchema,
    error: ProtocolErrorSchema,
  }),
  z.strictObject({
    ...fencedMessageBase,
    type: z.literal("runner.command-uncertain"),
    commandId: CommandIdSchema,
    correlationId: CorrelationIdSchema,
    message: z.string().min(1).max(2_000),
  }),
  z.strictObject({
    ...fencedMessageBase,
    type: z.literal("runner.event"),
    event: PendingAgentEventV2Schema,
  }),
  /**
   * What a Run's streams are saying before they complete. Live progress is
   * never durable and never acknowledged: a frame that is lost costs a reader
   * some streaming text, which the completing durable event replaces.
   */
  z.strictObject({
    ...fencedMessageBase,
    bindingGeneration: z.number().int().positive(),
    environmentId: EnvironmentIdSchema,
    progress: LiveRunProgressSchema,
    assistantMessageId: MessageIdSchema.optional(),
    type: z.literal("runner.live"),
  }),
  z.strictObject({
    ...fencedMessageBase,
    environmentId: EnvironmentIdSchema,
    executionGeneration: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    output: TriggerExecutionOutputSchema,
    type: z.literal("runner.trigger-result"),
  }),
  z.strictObject({
    ...fencedMessageBase,
    activationId: TriggerWatchActivationIdSchema,
    executionGeneration: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    healthySince: IsoDateTimeSchema.nullable(),
    lastError: z.string().max(20_000).nullable(),
    lastExitCode: z.number().int().nullable(),
    observed: z.enum(["starting", "running", "backoff", "halted", "expired", "stopped"]),
    restartCount: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    stderrTail: watchLogTailSchema,
    stdoutTail: watchLogTailSchema,
    type: z.literal("runner.watch-status"),
  }),
  z.strictObject({
    ...fencedMessageBase,
    type: z.literal("runner.session-bound"),
    bindingGeneration: z.number().int().positive(),
    /** Whether the engine was already running for the Thread; older Runners leave it out. */
    engineStart: z.enum(["cold", "warm"]).optional(),
    harnessInstanceId: HarnessInstanceIdSchema,
    providerSessionId: ProviderSessionIdSchema,
    providerSessionReference: z.string().min(1).max(2_048),
    runId: RunIdSchema,
    threadId: ThreadIdSchema,
  }),
  /**
   * The engine finished startup and handed this attempt's prompt to its model/runtime,
   * before any provider turn activity (`run.started`) has arrived. Moves the UI from
   * "Starting" to "Working" without claiming durable input delivery proof.
   */
  z.strictObject({
    ...fencedMessageBase,
    type: z.literal("runner.run-working"),
    bindingGeneration: z.number().int().positive(),
    runId: RunIdSchema,
    threadId: ThreadIdSchema,
  }),
  z.strictObject({
    ...fencedMessageBase,
    harnessInstanceId: HarnessInstanceIdSchema,
    type: z.literal("runner.harness-catalog-invalidated"),
  }),
  z.strictObject({
    ...fencedMessageBase,
    ...runnableHarnessDriver.pick({ driverKind: true, sources: true, managedRuntime: true }).shape,
    steering: z.boolean(),
    type: z.literal("runner.harness-driver"),
  }),
  z.strictObject({
    ...fencedMessageBase,
    driverKind: HarnessIdSchema,
    installation: HarnessInstallationSchema,
    type: z.literal("runner.harness-installation"),
  }),
  z.strictObject({
    ...fencedMessageBase,
    driverKind: HarnessIdSchema,
    install: HarnessInstallStateSchema,
    type: z.literal("runner.harness-install"),
  }),
  /**
   * Every Run this Runner holds — executing, or ended with events the Host has
   * not acknowledged — sent once on each new connection before any other work.
   * It is complete by construction: a Run it omits is one this Runner does not
   * hold, and the Host settles it accordingly.
   */
  z.strictObject({
    ...fencedMessageBase,
    complete: z.literal(true),
    executions: z
      .array(
        z.strictObject({
          bindingGeneration: z.number().int().positive(),
          environmentId: EnvironmentIdSchema,
          nextOrdinal: z.number().int().nonnegative(),
          runId: RunIdSchema,
          terminal: z.boolean(),
          threadId: ThreadIdSchema,
        }),
      )
      .max(1_000),
    firings: z
      .array(
        z.strictObject({
          environmentId: EnvironmentIdSchema,
          executionGeneration: z.number().int().positive(),
          occurrenceId: TriggerOccurrenceIdSchema,
          terminal: z.boolean(),
        }),
      )
      .max(1_000)
      .optional(),
    type: z.literal("runner.executions.attach"),
  }),
  z.strictObject({
    ...fencedMessageBase,
    requestId: CorrelationIdSchema,
    target: z.discriminatedUnion("kind", [
      z.strictObject({
        executionGeneration: z.number().int().positive(),
        kind: z.literal("firing"),
        occurrenceId: TriggerOccurrenceIdSchema,
      }),
      z.strictObject({
        activationId: TriggerWatchActivationIdSchema,
        executionGeneration: z.number().int().positive(),
        kind: z.literal("watch"),
      }),
    ]),
    type: z.literal("runner.proxy-token.renew"),
  }),
  z.strictObject({
    ...fencedMessageBase,
    catalogs: z.array(HarnessInstanceCatalogSchema).max(maxHarnessInstancesPerEnvironment),
    /** Present on `host.reconcile-harnesses` replies when the Host advertised `harnessCatalogReconciled`. */
    reconciled: z.boolean().optional(),
    requestId: CorrelationIdSchema,
    type: z.literal("runner.harness-catalog"),
  }),
  z.strictObject({
    ...fencedMessageBase,
    driverKind: HarnessIdSchema,
    harnessInstanceId: HarnessInstanceIdSchema,
    requestId: CorrelationIdSchema,
    state: HarnessAuthenticationStateSchema,
    type: z.literal("runner.harness-authentication"),
  }),
  z.strictObject({
    ...fencedMessageBase,
    /** Why the Runner could not look at all; `servers` is then empty. */
    error: z.string().trim().min(1).max(500).optional(),
    requestId: CorrelationIdSchema,
    servers: z.array(ModelServerSchema).max(maxModelServers),
    type: z.literal("runner.model-servers"),
  }),
  z.strictObject({
    ...fencedMessageBase,
    /** Why the Runner could not answer; `servers` is then empty. */
    error: z.string().trim().min(1).max(500).optional(),
    requestId: CorrelationIdSchema,
    servers: z.array(McpServerSchema).max(maxMcpServers),
    type: z.literal("runner.mcp-servers"),
  }),
  z.strictObject({
    ...fencedMessageBase,
    type: z.literal("runner.voice"),
    requestId: CorrelationIdSchema,
    result: RunnerVoiceResultSchema,
  }),
  z.strictObject({
    ...fencedMessageBase,
    type: z.literal("runner.thread.stop.recheck.result"),
    requestId: CorrelationIdSchema,
    proven: z.boolean(),
  }),
  RunnerPowerSleepingSchema,
  RunnerStoppingSchema,
  RunnerAgentsStoppedSchema,
  RunnerAgentsResumedSchema,
  RunnerDeviceFactsSchema,
  z.strictObject({
    ...fencedMessageBase,
    type: z.literal("runner.browser-exit"),
    report: ExitReportSchema,
  }),
]);
export type RunnerOperationalMessage = z.infer<typeof RunnerOperationalMessageSchema>;

/**
 * What a Runner's own code produces, before the transport stamps the fence.
 *
 * Only the socket knows which connection it is: threading the fence through
 * every place that reports an event would give a hundred call sites the chance
 * to stamp a stale one.
 */
export type RunnerOperationalReport = DistributiveOmit<
  RunnerOperationalMessage,
  keyof RunnerConnectionFence
>;

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
export type RunnerCommandAccepted = Extract<
  RunnerOperationalMessage,
  { readonly type: "runner.command-accepted" }
>;

export const RunnerToHostMessageSchema = z.discriminatedUnion("type", [
  RunnerAuthenticateSchema,
  RunnerEnrollSchema,
  ...RunnerOperationalMessageSchema.options,
]);
export type RunnerToHostMessage = z.infer<typeof RunnerToHostMessageSchema>;

export const HostToRunnerMessageSchema = z.discriminatedUnion("type", [
  z.strictObject({
    ...fencedMessageBase,
    type: z.literal("host.browser-exit"),
    control: ExitControlSchema,
  }),
  HostDeviceLookSchema,
  HostStoppingRecordedSchema,
  /** Ends one service, if it still is that task's. The next `runner.services` says whether it did. */
  z.strictObject({
    ...fencedMessageBase,
    type: z.literal("host.service.stop"),
    environmentId: EnvironmentIdSchema,
    threadId: ThreadIdSchema,
    name: z.string().min(1).max(255),
  }),
  /** Ends what a task had running in list `through`. The next list says what became of it. */
  z.strictObject({
    ...fencedMessageBase,
    type: z.literal("host.background-work.stop"),
    threadId: ThreadIdSchema,
    through: z.number().int().positive(),
  }),
  z.strictObject({
    ...fencedMessageBase,
    type: z.literal("host.background-work.read"),
    requestId: CorrelationIdSchema,
    threadId: ThreadIdSchema,
  }),
  z.strictObject({
    ...fencedMessageBase,
    type: z.literal("host.background-report.ack"),
    reportId: z.uuid(),
  }),
  z.strictObject({
    ...fencedMessageBase,
    type: z.literal("host.thread.stop.recheck"),
    requestId: CorrelationIdSchema,
    threadId: ThreadIdSchema,
  }),
  z.strictObject({ ...fencedMessageBase, type: z.literal("host.live.resync"), runId: RunIdSchema }),
  /**
   * The Runs whose live text somebody reads now; the newest says all of it. Sent only to a Runner
   * advertising `live-readers-v1`, which sends every Run's until the first one on a connection.
   */
  z.strictObject({
    ...fencedMessageBase,
    type: z.literal("host.live.readers"),
    runIds: z.array(RunIdSchema).max(1_000),
  }),
  HostBackgroundTextSchema,
  RunnerChallengeSchema,
  HostAppsSyncSchema,
  HostPluginsSyncSchema,
  ...HostAppRequestSchema.options,
  ...HostRunFileRequestSchema.options,
  ...HostHomeFileRequestSchema.options,
  HostOutputImageUploadSchema,
  z.strictObject({
    ...fencedMessageBase,
    /**
     * What this enrollment may ever advertise. The Runner is told so a module
     * it cannot use fails at start-up rather than at the first routed request.
     */
    allowedModules: z.array(RunnerModuleNameSchema).min(1).max(5),
    connectionLeaseExpiresAt: IsoDateTimeSchema,
    environmentIds: z.array(EnvironmentIdSchema).max(100),
    heartbeatIntervalMs: z.number().int().min(1_000).max(300_000),
    acceptsPowerState: z.literal(true).optional(),
    /** The Home records `runner.stopping` and answers `host.stopping.recorded`. */
    acceptsPlannedStop: z.literal(true).optional(),
    acceptsUpdateStop: z.literal(true).optional(),
    acceptsBrowserExit: z.literal(true).optional(),
    /** The Home understands `runner.device.facts` and may send `host.device.look`. */
    acceptsDeviceFacts: z.literal(true).optional(),
    /** The Home understands `runner.agents.stopped` and `runner.agents.resumed`. */
    acceptsAgentStop: z.literal(true).optional(),
    acceptsHomeFiles: z.literal(true).optional(),
    acceptsAttemptStopState: z.literal(true).optional(),
    /** The Home understands `firings` on attach, `firingResults`, `firingAcks`, and proxy token renewal. */
    acceptsAutomationScripts: z.literal(true).optional(),
    agentHome: ComputerFolderSchema.optional(),
    agentHomeIsProvisional: z.literal(true).optional(),
    /**
     * Opensteer moved here and its Agent home waits on the Host: this main Runner fetches it
     * once into the provisional Agent home, before it reports Agent home. Sent only to a main
     * Runner advertising `agent-home-transfer-v1`.
     */
    agentHomeHandover: AgentHomeHandoverOfferSchema.optional(),
    /** Present and true when the Host accepts `run.retry` events; sent only to a Runner advertising `run-retry-v1`. */
    runRetryEvents: z.literal(true).optional(),
    /** Present and true when the Host accepts `phase` on `assistant.message` and `assistant.message.phase`; sent only to a Runner advertising `message-phase-v1`. */
    messagePhaseEvents: z.literal(true).optional(),
    /** Present and true when the Host accepts `runner.run-working`; sent only to a Runner advertising `run-working-v1`. */
    acceptsRunWorking: z.literal(true).optional(),
    acceptsRunPlacement: z.literal(true).optional(),
    acceptsWorkspaceDisk: z.literal(true).optional(),
    serverTime: IsoDateTimeSchema,
    type: z.literal("host.welcome"),
  }),
  z.strictObject({
    ...fencedMessageBase,
    connectionLeaseExpiresAt: IsoDateTimeSchema,
    type: z.literal("host.connection.lease-renewed"),
  }),
  z.strictObject({
    ...fencedMessageBase,
    expiresAt: IsoDateTimeSchema,
    module: RunnerAuxiliaryModuleSchema,
    requestId: RunnerAuxiliaryRequestIdSchema,
    ticket: RunnerAuxiliaryTicketSchema,
    type: z.literal("host.auxiliary.ticket"),
  }),
  /**
   * The answer to `runner.grants.refresh`. `refused` is final: the Run's grant
   * has ended. `unavailable` says only that the Host could not decide now, so
   * the Runner keeps its token and asks again.
   */
  z.strictObject({
    ...fencedMessageBase,
    requestId: RunnerAuxiliaryRequestIdSchema,
    result: z.discriminatedUnion("status", [
      z.strictObject({
        credentials: z.strictObject({
          run: capabilityTokenSchema,
        }),
        status: z.literal("issued"),
      }),
      z.strictObject({ status: z.literal("refused") }),
      z.strictObject({ status: z.literal("unavailable") }),
    ]),
    runId: RunIdSchema,
    type: z.literal("host.grants.credentials"),
  }),
  z.strictObject({
    ...fencedMessageBase,
    type: z.literal("host.command"),
    command: RunnerCommandSchema,
  }),
  /**
   * The Host's answer to `runner.executions.attach`, one result per Run. An
   * attached Run continues on this connection from `nextOrdinal`, the first
   * event the Host has not committed, and states an unacknowledged session
   * binding again, which the Host records idempotently; a revoked Run is
   * stopped and forgotten.
   */
  z.strictObject({
    ...fencedMessageBase,
    leaseMs: executionLeaseMsSchema,
    results: z
      .array(
        z.discriminatedUnion("status", [
          z.strictObject({
            nextOrdinal: z.number().int().nonnegative(),
            runId: RunIdSchema,
            status: z.literal("attached"),
          }),
          z.strictObject({
            reason: z.string().trim().min(1).max(500),
            runId: RunIdSchema,
            status: z.literal("revoked"),
          }),
        ]),
      )
      .max(1_000),
    firingResults: z
      .array(
        z.discriminatedUnion("status", [
          z.strictObject({
            occurrenceId: TriggerOccurrenceIdSchema,
            status: z.literal("attached"),
          }),
          z.strictObject({
            occurrenceId: TriggerOccurrenceIdSchema,
            reason: z.string().trim().min(1).max(500),
            status: z.literal("revoked"),
          }),
        ]),
      )
      .max(1_000)
      .optional(),
    type: z.literal("host.executions.attached"),
  }),
  /**
   * Events the Host has committed, per Run: every ordinal through
   * `throughOrdinal`, and the session binding when `sessionBound`. The Runner
   * stops holding them for replay.
   */
  z
    .strictObject({
      ...fencedMessageBase,
      acks: z
        .array(
          z.strictObject({
            runId: RunIdSchema,
            sessionBound: z.boolean(),
            throughOrdinal: z.number().int().min(-1),
          }),
        )
        .max(1_000),
      firingAcks: z
        .array(
          z.strictObject({
            executionGeneration: z.number().int().positive(),
            occurrenceId: TriggerOccurrenceIdSchema,
          }),
        )
        .max(1_000)
        .optional(),
      type: z.literal("host.executions.acked"),
    })
    .refine(
      (message) => message.acks.length > 0 || (message.firingAcks?.length ?? 0) > 0,
      "At least one Run or firing acknowledgement is required",
    ),
  z.strictObject({
    ...fencedMessageBase,
    browserCdp: WatchCapabilityPlanSchema.nullable(),
    mcp: WatchCapabilityPlanSchema.nullable(),
    reason: z.string().trim().min(1).max(500).optional(),
    requestId: CorrelationIdSchema,
    type: z.literal("host.proxy-token.renewed"),
  }),
  /**
   * The Host renewed these Runs' leases for `leaseMs` from the heartbeat sent
   * at `heartbeatSentAt`, after the renewal was durable.
   */
  z.strictObject({
    ...fencedMessageBase,
    heartbeatSentAt: IsoDateTimeSchema,
    leaseMs: executionLeaseMsSchema,
    runIds: z.array(RunIdSchema).max(1_000),
    type: z.literal("host.executions.renewed"),
  }),
  /**
   * The Host has ended these Runs without them. The Runner stops each one and
   * sends nothing more for it: its outcome is already durable on the Host.
   */
  z.strictObject({
    ...fencedMessageBase,
    revocations: z
      .array(
        z.strictObject({
          reason: z.string().trim().min(1).max(500),
          runId: RunIdSchema,
        }),
      )
      .min(1)
      .max(1_000),
    type: z.literal("host.runs.revoked"),
  }),
  // Two separate messages rather than one with an `authoritative` flag: a
  // reconcile carries the environment's *complete* desired profile set and the
  // Runner closes everything absent from it, while an inspection is a read of
  // whichever subset the caller happened to care about. A boolean between them
  // meant one dropped element of a partial list silently became a removal.
  z
    .strictObject({
      ...fencedMessageBase,
      harnesses: z.array(HarnessInspectionDefinitionSchema).max(maxHarnessInstancesPerEnvironment),
      inspect: z.array(HarnessInstanceIdSchema).max(maxHarnessInstancesPerEnvironment).optional(),
      requestId: CorrelationIdSchema,
      type: z.literal("host.reconcile-harnesses"),
    })
    .superRefine((message, context) => {
      const desired = new Set(message.harnesses.map((harness) => harness.id));
      if (message.inspect?.some((id) => !desired.has(id))) {
        context.addIssue({
          code: "custom",
          message: "Inspected harnesses must belong to the desired set",
          path: ["inspect"],
        });
      }
    }),
  z.strictObject({
    ...fencedMessageBase,
    harnesses: z.array(HarnessInspectionDefinitionSchema).max(maxHarnessInstancesPerEnvironment),
    requestId: CorrelationIdSchema,
    type: z.literal("host.inspect-harnesses"),
  }),
  z.strictObject({
    ...fencedMessageBase,
    request: z.discriminatedUnion("action", [
      z.strictObject({
        action: z.literal("start"),
        connectionSlot: HarnessConnectionSlotSchema.optional(),
        harness: HarnessInspectionDefinitionSchema,
        methodId: HarnessSetupMethodIdSchema,
      }),
      /** Signs in to one of the account's MCP servers. Sent only with `mcp-servers-v1`. */
      z.strictObject({
        action: z.literal("start-mcp-server"),
        harness: HarnessInspectionDefinitionSchema,
        mcpServer: McpServerNameSchema,
      }),
      z.strictObject({
        action: z.literal("submit"),
        driverKind: HarnessIdSchema,
        harnessInstanceId: HarnessInstanceIdSchema,
        value: z.string().min(1).max(16_384),
      }),
      z.strictObject({
        action: z.literal("logout"),
        connectionSlot: HarnessConnectionSlotSchema.optional(),
        harness: HarnessInspectionDefinitionSchema,
      }),
      z.strictObject({
        action: z.literal("remove"),
        harness: HarnessInspectionDefinitionSchema,
      }),
      z.strictObject({
        action: z.enum(["cancel", "read"]),
        driverKind: HarnessIdSchema,
        harnessInstanceId: HarnessInstanceIdSchema,
      }),
    ]),
    requestId: CorrelationIdSchema,
    type: z.literal("host.harness-authentication"),
  }),
  z.strictObject({
    ...fencedMessageBase,
    /**
     * The one server the person typed; absent, the Runner looks for the
     * servers installed on its own computer.
     */
    address: z.string().trim().min(1).max(2_048).optional(),
    requestId: CorrelationIdSchema,
    type: z.literal("host.discover-model-servers"),
  }),
  z.strictObject({
    ...fencedMessageBase,
    /** Turns one server on or off first; the answer then lists nothing. */
    change: z.strictObject({ enabled: z.boolean(), name: McpServerNameSchema }).optional(),
    harness: HarnessInspectionDefinitionSchema,
    requestId: CorrelationIdSchema,
    type: z.literal("host.mcp-servers"),
  }),
  z.strictObject({
    ...fencedMessageBase,
    type: z.literal("host.voice"),
    requestId: CorrelationIdSchema,
    userId: UserIdSchema,
    command: RunnerVoiceCommandSchema,
  }),
  z.strictObject({
    type: z.literal("host.error"),
    error: ProtocolErrorSchema,
  }),
]);
export type HostToRunnerMessage = z.infer<typeof HostToRunnerMessageSchema>;
