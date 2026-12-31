import { DeviceIdSchema } from "./devices.js";
import { CompactionReturnHintSchema } from "./idle-compaction.js";
import { RunMaintenanceSchema, RunMaintenanceViewSchema } from "./idle-compaction.js";
import { IsoDateTimeSchema } from "./iso-date-time.js";
import {
  ThreadLimitRecoverySchema,
  ThreadLimitRecoveryViewSchema,
} from "./usage-limit-recovery.js";
import { z } from "zod";
import { ComputerAppIdentityViewSchema } from "./computer-app.js";
import { IdentityEmailSchema } from "./identity.js";
import {
  AssignmentIdSchema,
  BrowserSessionIdSchema,
  BrowserSurfaceIdSchema,
  CausalChainIdSchema,
  DeploymentIdSchema,
  EnvironmentIdSchema,
  ExecutionNodeIdSchema,
  HarnessInstanceIdSchema,
  HostInstanceIdSchema,
  MessageIdSchema,
  ProviderSessionIdSchema,
  RunAttemptIdSchema,
  RunIdSchema,
  RunnerIdSchema,
  SequenceSchema,
  TaskGroupIdSchema,
  ThreadIdSchema,
  TriggerIdSchema,
  TriggerOccurrenceIdSchema,
  TriggerRevisionIdSchema,
  TriggerWatchActivationIdSchema,
  UserIdSchema,
} from "./ids.js";
import { MarkColorSchema } from "./marks.js";
import { isBareOrigin } from "./origins.js";
import { IconNameSchema } from "./icons.js";
import { TaskOrderKeySchema } from "./task-order.js";

export { IsoDateTimeSchema } from "./iso-date-time.js";

/**
 * An IANA time zone this runtime's `Intl` recognizes, such as
 * "America/New_York". It names where a person is, so a time they say aloud
 * can be turned into an instant.
 */
export const TimeZoneSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .refine(isTimeZone, "Time zone must be an IANA name such as America/New_York");
export type TimeZone = z.infer<typeof TimeZoneSchema>;

/**
 * Where a person sent a message from, as their app observed it. Facts for the
 * agent, never authority. The zone is checked for shape only: a message is
 * never refused because a reader's time zone data predates the sender's.
 */
export const MessageOriginSchema = z.strictObject({
  app: z.enum(["web", "desktop", "ios", "android"]),
  device: z.enum(["phone", "tablet", "computer"]),
  timeZone: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[A-Za-z0-9_+:/-]+$/u)
    .optional(),
});
export type MessageOrigin = z.infer<typeof MessageOriginSchema>;

function isTimeZone(value: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

export const DeploymentLifecycleSchema = z.enum(["active", "transferring", "sealed"]);
export type DeploymentLifecycle = z.infer<typeof DeploymentLifecycleSchema>;

export const RuntimeModeSchema = z.enum(["development", "production"]);
export type RuntimeMode = z.infer<typeof RuntimeModeSchema>;

/** Every Home is personal; the signed documents keep the word. */
export const DeploymentKindSchema = z.enum(["personal"]);
export type DeploymentKind = z.infer<typeof DeploymentKindSchema>;
export const DeploymentShapeSchema = z.strictObject({ kind: DeploymentKindSchema });
export const DeploymentShapeViewSchema = z.object(DeploymentShapeSchema.shape);
export type DeploymentShape = z.infer<typeof DeploymentShapeSchema>;

/**
 * The Runner a Personal Deployment runs on is the Deployment, not an accessory
 * it can retire: that computer is the Home itself, with its Host, its data and
 * Agent home. The store
 * refuses the revocation and the Machines projection reports the same rule as
 * `revocable: false`, so the page and the command path cannot disagree.
 */
export function runnerRunsItsDeployment(input: {
  readonly deploymentIsPersonal: boolean;
  readonly ownerKind: "deployment" | "user";
  readonly runnerKind: "main" | "local" | "managed";
}): boolean {
  return (
    input.deploymentIsPersonal && input.runnerKind === "main" && input.ownerKind === "deployment"
  );
}

export const CanonicalOriginSchema = z
  .url()
  .refine((value) => isBareOrigin(value) && new URL(value).origin === value, {
    message: "Canonical origin must be a normalized, uncredentialed HTTP(S) origin",
  });

export const DeploymentSchema = z.object({
  activeHostInstanceId: HostInstanceIdSchema,
  canonicalOrigin: CanonicalOriginSchema,
  createdAt: IsoDateTimeSchema,
  id: DeploymentIdSchema,
  lifecycle: DeploymentLifecycleSchema,
  updatedAt: IsoDateTimeSchema,
  deploymentShape: DeploymentShapeSchema,
});
export type Deployment = z.infer<typeof DeploymentSchema>;

const UserSchema = z.object({
  createdAt: IsoDateTimeSchema,
  disabledAt: IsoDateTimeSchema.nullable(),
  displayName: z.string().trim().min(1).max(120),
  email: IdentityEmailSchema,
  emailVerified: z.boolean(),
  id: UserIdSchema,
  image: z.url().nullable(),
  updatedAt: IsoDateTimeSchema,
});
export type User = z.infer<typeof UserSchema>;

/** Opens plugins that are signed Mac apps of their own. */
export const macPluginAppsCapability = "mac-plugin-apps-v1" as const;

// The wire contract stays limited to the capabilities every Runner actually advertises.
export const RunnerCapabilitySchema = z.enum([
  "background-text-v1",
  // Reports settings.json in the Agent home its welcome names, before it attaches.
  "agent-home-settings-v1",
  // Creates/canonicalizes Agent home and serves rooted Agent-home file operations over the primary connection.
  "agent-home-files-v1",
  // Takes over Agent home from the Host after a move (a welcome's `agentHomeHandover`) and gives
  // the Host a copy of it (`host.home-files.pack`): a main Runner on its own machine.
  "agent-home-transfer-v1",
  // Takes part in a move's copies, which travel while everybody works (`host.home-files.copy`).
  "agent-home-copy-v1",
  "interface-update-v1",
  "task-files-v1",
  "file-search-v1",
  "file-pieces-v1",
  "reply-folders-v1",
  // Reports computer power transitions (such as going to sleep) on the primary connection.
  "runner-power-state-v1",
  // Says it was asked to stop (update, quit, restart) before it starts stopping.
  "runner-planned-stop-v1",
  "runner-update-stop-v1",
  // Takes another key for an account it already holds one for, which is no work.
  "key-renewal-v1",
  "trigger-stop-generation-v1",
  "attempt-stop-state-v1",
  // Tells the Home when the person stopped agents on its computer, and when they resume.
  "runner-agent-stop-v1",
  // A Mac beside its Opensteer app: it opens an MCP session whose launch is `mac-app`, and removes
  // that app when its plugin leaves.
  macPluginAppsCapability,
  // Serves the plugins that come with it (Calendar, Photos and the like) as MCP servers: it
  // accepts an MCP session whose launch is `builtin`, and reports their tools itself. A phone
  // without it drops its connection on any MCP frame, so the Home opens none there.
  "builtin-plugins-v1",
  "settings-plugin-policy-v1",
  "assignments-v1",
  // Runs a successor attempt of a Run from the Host's next ordinal, and stops
  // exactly the execution an interrupt names.
  "attempts-v1",
  "earlier-boots-contained-v1",
  "run-events-v2",
  // Accepts a `browser-page` content part in a Run's inputs; an older Runner's
  // strict input schema refuses the whole Run.
  "browser-page-input-v1",
  // Its engines support creating an empty browser identity before sign-in.
  "browser-profile-create-v1",
  "environment-list-v1",
  // Can parse and execute v3 Trigger and Watch programs; independent of tool discovery.
  "trigger-program-v5",
  // Runs wrapperless automation scripts with the shipped opensteer CLI and raw webhook body files.
  "automation-script-v1",
  "native-place-input-v1",
  "execution-plane-v2",
  "filesystem",
  "model-server-discovery-v1",
  // Lists an account's own MCP servers, leaves chosen ones out and signs in to one.
  "mcp-servers-v1",
  // Executes a voice call as its Run's one execution (`voiceCall` on run.execute).
  "voice-run-v1",
  // Accepts compact screen and request facts on the live call.
  "voice-view-v1",
  "network-egress",
  "native-session-continuation-v1",
  "claude-compaction-v1",
  // Older Hosts require it; the `requesterTimeZone` it names is read and unused.
  "requester-time-zone-v1",
  // Reads a person's input `origin`; the Run's clock comes from its own computer.
  "message-origin-v1",
  "agent-tools-plan-v1",
  // A message steered into a Run and accepted by its engine is answered in that
  // Run, as a turn of its own if the engine was already answering.
  "steer-answer-v1",
  "thread-state-v1",
  "task-done-v1",
  "person-show-v1",
  // Parses what a connected agent's direct work adds to an integrations frame: `alwaysAsk` on
  // `login.authorize` and `noLaunch` on computer-use windows and bind. An older Runner's
  // strict schemas refuse those frames, so the Home never sends them to one.
  "agent-session-guards-v1",
  // Emits durable `run.retry` events when the Host acknowledges `runRetryEvents: true` on welcome.
  "run-retry-v1",
  // Emits `phase` on `assistant.message` and durable `assistant.message.phase` promotion events when the Host acknowledges `messagePhaseEvents: true`.
  "message-phase-v1",
  // Reports when a starting Run finished engine startup and dispatched its prompt (`runner.run-working`).
  "run-working-v1",
  // Keeps a Run's live text to itself while the Host says nobody reads it (`host.live.readers`).
  "live-readers-v1",
  "run-placement-v1",
  "workspace-disk-v1",
  // Reads the task's title on a Run's context.
  "task-title-v1",
  "code-skill-v1",
  // Has `opensteer:manager`, and passes over a bundled skill it doesn't have. An older Runner fails
  // the whole Run that names one.
  "manager-skill-v1",
  // Reports persisted signed device facts (`runner.device.facts`); v2 also accepts
  // `host.device.look`. A released Runner is v1.
  "runner-device-facts-v1",
  "runner-device-facts-v2",
  "browser-exit-v1",
  // Accepts `folder` on `run.execute` to run a task in a subfolder or directory.
  "thread-folders-v1",
  "machine-access-asleep-v1",
  // Syncs pinned plugin packages off the Run path via `host.plugins.sync` / `runner.plugins.sync-request`.
  "plugin-sync-v1",
  // Kept for 0.1.808: runs the plugin servers this tree places and confirms an MCP session's
  // close, which a 0.1.808 Runner does not (its strict frames refuse `host.app.start` naming
  // `targetRunnerId`, `snapshotDigest`, `packageSource` or `prepare`, and `host.integrations.mcp.open`
  // naming a plugin ID). Removal order: this value, and the Runner's advert, stay until no supported
  // Home gates on it; the Home's gates go first, once no supported Runner lacks it.
  "plugin-servers-v1",
  "task-owned-preview-v1",
  // Keeps one automatic-updates preference for its computer's engines and accepts
  // `harness.automatic-updates.set`, which an older Runner's strict commands refuse.
  "automatic-engine-updates-v1",
  // Lists with a task's background work also what its agent detached.
  "left-work-v1",
  // Lists the services its tasks set up on the computer, and ends one the Home names.
  "kept-services-v1",
]);
export type RunnerCapability = z.infer<typeof RunnerCapabilitySchema>;

/**
 * Why this Runner cannot run agents at all, in the words every picker and
 * refusal shows; null when it can. A Runner without the Host-built tool plan
 * would run engines with no Opensteer tools.
 */
export function runnerAgentToolsFailure(capabilities: readonly string[]): string | null {
  return capabilities.includes("agent-tools-plan-v1")
    ? null
    : "Update this computer to use Opensteer tools.";
}

export const ExecutionEnvironmentKindSchema = z.enum(["main", "local", "managed"]);
export type ExecutionEnvironmentKind = z.infer<typeof ExecutionEnvironmentKindSchema>;

export const HarnessIdSchema = z
  .string()
  .regex(/^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/)
  .max(100)
  .brand<"HarnessId">();
export type HarnessId = z.infer<typeof HarnessIdSchema>;

/** Where one configured harness instance keeps its provider-owned account state. */
export const HarnessInstanceStateKindSchema = z.enum(["ambient", "isolated"]);
export type HarnessInstanceStateKind = z.infer<typeof HarnessInstanceStateKindSchema>;

/** Optional accent tint to distinguish multiple accounts of the same engine. */
export const HarnessAccentColorSchema = z.enum([
  "ember",
  "blue",
  "green",
  "amber",
  "violet",
  "rose",
  "teal",
  "slate",
]);
export type HarnessAccentColor = z.infer<typeof HarnessAccentColorSchema>;

/**
 * Monotonic fence for the runtime-affecting definition of a harness instance.
 * Presentation-only changes such as renaming an instance do not change it. The
 * bound is the durable column's, so a value that survives a round trip through
 * the Host's record is exactly a value this schema accepts.
 */
export const HarnessRuntimeRevisionSchema = z.number().int().positive().max(2_147_483_647);
export type HarnessRuntimeRevision = z.infer<typeof HarnessRuntimeRevisionSchema>;

/**
 * A model provider is independent from the harness that drives it. For
 * example, a Codex-compatible harness may expose OpenAI, Azure, or an
 * operator-defined provider. Never infer this value from `driverKind`.
 */
export const ModelProviderIdSchema = z
  .string()
  .trim()
  .regex(/^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/)
  .max(100)
  .brand<"ModelProviderId">();
export const ModelIdSchema = z.string().trim().min(1).max(255).brand<"ModelId">();

export const ModelOptionValueSchema = z.union([
  z.string().max(255),
  z.number().finite(),
  z.boolean(),
]);

const modelSelectionShape = {
  modelId: ModelIdSchema,
  /**
   * The id the account's endpoint answers to, when it differs from modelId.
   * The Host copies it from the catalog descriptor the selection matched and
   * never accepts it from a client; a Run sends it verbatim while the
   * canonical (providerId, modelId) pair stays the grouping key.
   */
  nativeModelId: z.string().min(1).max(255).optional(),
  options: z
    .record(
      z
        .string()
        .regex(/^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/)
        .max(100),
      ModelOptionValueSchema,
    )
    .refine(
      (options) => Object.keys(options).length <= 16,
      "A model selection has too many options",
    ),
  providerId: ModelProviderIdSchema,
} as const;
export const ModelSelectionSchema = z.strictObject(modelSelectionShape);
export const ModelSelectionViewSchema = z.object(modelSelectionShape);
export type ModelSelection = z.infer<typeof ModelSelectionSchema>;

/**
 * A model named for new delegated work: the canonical pair and the options the
 * caller wants, admitted against the running account's live catalog. The id an
 * endpoint answers to is the Host's to copy from that catalog, never a caller's.
 */
export const DelegationModelChoiceSchema = z.strictObject({
  modelId: ModelIdSchema,
  options: modelSelectionShape.options.default({}),
  providerId: ModelProviderIdSchema,
});
export type DelegationModelChoice = z.infer<typeof DelegationModelChoiceSchema>;

/**
 * Identifies the native provider state store that can resume a Thread.
 * Different harness instances are continuation-compatible only when both
 * fields match exactly. Harness drivers may derive the key from private local
 * state, but the Runner must replace it with its stable signed opaque
 * projection before the identity crosses the Runner boundary.
 */
const providerContinuationIdentityShape = {
  continuationKey: z.string().regex(/^runner:v1:[A-Za-z0-9_-]{43}$/),
  driverKind: HarnessIdSchema,
} as const;
export const ProviderContinuationIdentitySchema = z.strictObject(providerContinuationIdentityShape);
export const ProviderContinuationIdentityViewSchema = z.object(providerContinuationIdentityShape);
export type ProviderContinuationIdentity = z.infer<typeof ProviderContinuationIdentitySchema>;

export function sameProviderContinuationIdentity(
  left: ProviderContinuationIdentity,
  right: ProviderContinuationIdentity,
): boolean {
  return left.driverKind === right.driverKind && left.continuationKey === right.continuationKey;
}

export const ThreadStatusSchema = z.enum(["idle", "running", "waiting", "failed", "archived"]);
export type ThreadStatus = z.infer<typeof ThreadStatusSchema>;
export const TaskPurposeSchema = z.enum(["task", "voice", "background-job"]);
export type TaskPurpose = z.infer<typeof TaskPurposeSchema>;
/** Why a Done task is Done, when the Host rather than a person put it there. */
export const ThreadDoneReasonSchema = z.enum(["quiet"]);
export type ThreadDoneReason = z.infer<typeof ThreadDoneReasonSchema>;
export const ThreadDoneBySchema = z.enum(["person", "agent", "quiet"]);
export type ThreadDoneBy = z.infer<typeof ThreadDoneBySchema>;
/** Days a person's task sits untouched before the Host moves it to Done; 0 never. */
export const QuietTaskDaysSchema = z.union([
  z.literal(0),
  z.literal(1),
  z.literal(3),
  z.literal(7),
]);
export type QuietTaskDays = z.infer<typeof QuietTaskDaysSchema>;
export const defaultQuietTaskDays: QuietTaskDays = 3;

/**
 * Provider-neutral control over how an agent may act during a Run. Harnesses
 * must translate every mode explicitly; provider defaults are never the
 * authority for an Opensteer Thread.
 */
export const ThreadAccessModeSchema = z.enum([
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
]);
export type ThreadAccessMode = z.infer<typeof ThreadAccessModeSchema>;
/** The kinds of things of which a company can allow only its own. */
export const CompanyOnlySchema = z.enum(["accounts", "plugins", "agents", "computers"]);
export type CompanyOnly = z.infer<typeof CompanyOnlySchema>;
export function threadAccessModeAtMost(mode: ThreadAccessMode, ceiling: ThreadAccessMode): boolean {
  return (
    ThreadAccessModeSchema.options.indexOf(mode) <= ThreadAccessModeSchema.options.indexOf(ceiling)
  );
}
/**
 * The mode an engine runs work in, or null when it can't keep the promise. The person's own choice
 * is never swapped: the engine has it or not. Under the company's ceiling, which lowers it, the
 * engine's next stricter mode does. `offered` is undefined for an engine that has not said.
 */
export function enforceableAccessMode(
  offered: readonly ThreadAccessMode[] | undefined,
  mode: ThreadAccessMode,
  ceiling: ThreadAccessMode | null,
): ThreadAccessMode | null {
  const has = (candidate: ThreadAccessMode) => !offered || offered.includes(candidate);
  if (ceiling === null) return has(mode) ? mode : null;
  return (
    ThreadAccessModeSchema.options.findLast(
      (candidate) =>
        has(candidate) &&
        threadAccessModeAtMost(candidate, mode) &&
        threadAccessModeAtMost(candidate, ceiling),
    ) ?? null
  );
}
/** A direct connection's Auto still asks about every write. A task's Auto has its own reviewer. */
export function operationReview(
  mode: ThreadAccessMode,
  effect: "read" | "write",
  actor: "direct" | "task",
) {
  if (effect === "read") return "structural-read";
  if (mode === "full-access") return "full-access";
  if (mode === "auto" && actor === "task") return "automatic";
  return "ask";
}

export const DEFAULT_THREAD_ACCESS_MODE: ThreadAccessMode = "full-access";

export const threadFolderMaxBytes = 1_024;
const windowsDrivePathPattern = /^[A-Za-z]:[\\/]/u;

const bidiControlCharacterPattern = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;

function hasControlCharacter(value: string): boolean {
  if (bidiControlCharacterPattern.test(value)) return true;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export function isAbsoluteThreadFolder(value: string): boolean {
  return value.startsWith("/") || value.startsWith("\\") || windowsDrivePathPattern.test(value);
}

/**
 * Normalizes a thread working folder path:
 * - Relative paths use forward slashes, collapse duplicate slashes, and forbid `.` / `..` segments.
 * - Absolute paths are trimmed without altering OS root syntax (the Runner canonicalizes them).
 */
export function normalizeThreadFolder(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed || hasControlCharacter(trimmed)) return null;
  if (new TextEncoder().encode(trimmed).byteLength > threadFolderMaxBytes) return null;
  if (isAbsoluteThreadFolder(trimmed)) {
    const absSegments = trimmed.replaceAll("\\", "/").split("/");
    if (absSegments.some((segment) => segment === "." || segment === "..")) return null;
    return trimmed;
  }
  const parts = trimmed
    .replaceAll("\\", "/")
    .split("/")
    .filter((segment) => segment.length > 0);
  if (parts.length === 0 || parts.some((segment) => segment === "." || segment === "..")) {
    return null;
  }
  const normalized = parts.join("/");
  return new TextEncoder().encode(normalized).byteLength <= threadFolderMaxBytes
    ? normalized
    : null;
}

/**
 * A folder chosen for a new task. `~` isn't expanded, so it would make a folder with that name in
 * Agent home. A task that already works in one keeps it.
 */
export function newThreadFolder(value: string): string | null {
  const folder = normalizeThreadFolder(value);
  return folder === "~" || folder?.startsWith("~/") ? null : folder;
}

export const ThreadFolderSchema = z
  .string()
  .trim()
  .min(1)
  .max(threadFolderMaxBytes)
  .refine(
    (value) => normalizeThreadFolder(value) !== null,
    "Folder must be a valid relative subfolder or absolute path without control characters or '..' traversal",
  );
export type ThreadFolder = z.infer<typeof ThreadFolderSchema>;

export const NewThreadFolderSchema = ThreadFolderSchema.refine(
  (value) => newThreadFolder(value) !== null,
  "`~` isn't expanded here. Give the folder's full path, or one inside Agent home",
);

export const RelativeThreadFolderSchema = ThreadFolderSchema.refine(
  (value) => !isAbsoluteThreadFolder(value),
  "Folder must be a relative subfolder inside Agent home",
);

export const ThreadSchema = z.object({
  returnHint: CompactionReturnHintSchema.nullable().optional(),
  accessMode: ThreadAccessModeSchema,
  askedAt: IsoDateTimeSchema.optional(),

  continuationIdentity: ProviderContinuationIdentitySchema.nullable(),
  createdAt: IsoDateTimeSchema,
  createdBy: UserIdSchema,
  doneAt: IsoDateTimeSchema.nullable().default(null),
  /** Null while open and when a person or its own agent marked it Done. */
  doneReason: ThreadDoneReasonSchema.nullable().default(null),
  /** Who marked the task Done: the person, an agent/automation, or quiet auto-close. */
  doneBy: ThreadDoneBySchema.nullable().optional(),
  environmentId: EnvironmentIdSchema,
  /** Optional working directory for this task (relative to Agent home, or absolute). Null uses Agent home. */
  folder: ThreadFolderSchema.nullable().optional(),
  harnessInstanceId: HarnessInstanceIdSchema,
  id: ThreadIdSchema,
  lineageRootThreadId: ThreadIdSchema,
  inputQueuePaused: z.boolean(),
  /**
   * Whether this Thread is one of its person's sidebar tasks. Derived, never stored: true exactly
   * when `purpose` is `task` and `parentThreadId` is null.
   */
  listed: z.boolean(),
  modelSelection: ModelSelectionSchema,
  parentThreadId: ThreadIdSchema.nullable(),
  pendingRequests: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  purpose: TaskPurposeSchema,
  // Older durable Thread events did not record which native session was selected.
  providerSessionId: ProviderSessionIdSchema.nullable().default(null),
  /** A connected agent or a chat started this task, so the person's own engine rules do not apply. */
  startedByOther: z.boolean().optional(),
  status: ThreadStatusSchema,
  title: z.string().trim().min(1).max(240),
  icon: IconNameSchema.nullable().default(null),
  /** The task's own colour, fixed at creation; see `MarkColorSchema`. */
  color: MarkColorSchema.optional(),
  /**
   * In its person's Pinned list, above every other task; never while Done. Absent from older
   * Homes, whose lists have no Pinned: absent reads as not pinned.
   */
  pinned: z.boolean().optional(),
  /**
   * Where it stands in its list (`compareTaskPlace`). Absent from older Homes, whose lists stand
   * newest asked first: absent reads as `taskOrderKeyAt(askedAt)`.
   */
  orderKey: TaskOrderKeySchema.optional(),
  /**
   * The person's task group it is in (`task-groups.ts`), kept while Pinned or Done; null in none.
   * Only a top-level task is in one. Absent from older Homes, whose lists have no groups.
   */
  groupId: TaskGroupIdSchema.nullable().optional(),
  /**
   * The person talks with this task as with someone they text. They read its replies to them and
   * what it sends them (`send_to_person`); a Run nobody wrote to finishes quietly. Absent from
   * older Homes: absent reads as not a chat.
   */
  chat: z.boolean().optional(),
  updatedAt: IsoDateTimeSchema,
  lastVisitedAt: IsoDateTimeSchema.nullable().default(null),
  latestRunCompletedAt: IsoDateTimeSchema.nullable().default(null),
  markedUnreadAt: IsoDateTimeSchema.nullable().optional(),
  snoozedUntil: IsoDateTimeSchema.nullable().optional(),
  latestDirectMessageAt: IsoDateTimeSchema.nullable().optional(),
  /** Reported reset time when the latest Run stopped on a usage limit. */
  usageLimitResetAt: IsoDateTimeSchema.nullable().optional(),
  /** Provider-specific failure code when the latest Run failed (e.g. ChatGPT sharing limit). */
  failureProviderCode: z.string().min(1).max(160).nullable().optional(),
  /** Per-thread usage-limit auto-resume state, bound to one failed Run and reset timestamp. */
  limitRecovery: ThreadLimitRecoverySchema.nullable().optional(),
});
export const ThreadViewSchema = z.object({
  ...ThreadSchema.shape,
  // A colour a newer Host added reads as none rather than failing the view.
  color: MarkColorSchema.optional().catch(undefined),
  limitRecovery: ThreadLimitRecoveryViewSchema.nullable().optional().catch(null),
  pinned: z.boolean().optional().catch(undefined),
  orderKey: TaskOrderKeySchema.optional().catch(undefined),
  groupId: TaskGroupIdSchema.nullable().optional().catch(null),
  chat: z.boolean().optional().catch(undefined),
  doneReason: ThreadDoneReasonSchema.nullable().default(null).catch(null),
  doneBy: ThreadDoneBySchema.nullable().optional().catch(null),
  folder: ThreadFolderSchema.nullable().optional().catch(null),
  continuationIdentity: ProviderContinuationIdentityViewSchema.nullable(),
  modelSelection: ModelSelectionViewSchema,
});
export type Thread = z.infer<typeof ThreadSchema>;

export const ThreadVisitSchema = z.object({
  threadId: ThreadIdSchema,
  lastVisitedAt: IsoDateTimeSchema,
});
export type ThreadVisit = z.infer<typeof ThreadVisitSchema>;

const messageContentMaxParts = 64;
export const messageContentMaxSerializedBytes = 350 * 1_024;
/** The most UTF-16 units one text part of a message may hold. */
export const messageTextPartMaxLength = 256 * 1_024;
/** A message without empty lines before it or white space after it. Its first line keeps its indentation: pasted code means something by it. */
export const trimMessageText = (text: string): string =>
  text.replace(/^(?:[ \t]*\r?\n)+/u, "").trimEnd();

export const BrowserPageContentPartSchema = z.object({
  type: z.literal("browser-page"),
  /** The draft picked this page up by itself rather than the person choosing it. */
  auto: z.boolean().optional(),
  /** The exact document the page showed when it was included. */
  documentId: z.string().min(1).max(255).optional(),
  /** The session the page was seen in, or `noBrowserSessionId`: the tab alone names the page. */
  sessionId: BrowserSessionIdSchema,
  tabId: BrowserSurfaceIdSchema,
  title: z.string().max(256),
  url: z.string().max(2048),
});
export const ComputerAppContentPartSchema = z.object({
  type: z.literal("computer-app"),
  machineId: DeviceIdSchema,
  app: ComputerAppIdentityViewSchema,
  name: z.string().min(1).max(255),
  auto: z.literal(false).optional(),
});
export const PhoneContentPartSchema = z.object({
  type: z.literal("phone"),
  machineId: DeviceIdSchema,
  display: z.string().min(1).max(255),
  name: z.string().min(1).max(255),
  auto: z.literal(false).optional(),
});
export const PlaceContentPartSchema = z.discriminatedUnion("type", [
  BrowserPageContentPartSchema,
  ComputerAppContentPartSchema,
  PhoneContentPartSchema,
]);
export type PlaceContentPart = z.infer<typeof PlaceContentPartSchema>;
export const ArtifactContentPartSchema = z.object({
  type: z.literal("artifact"),
  artifactId: z.string().min(1).max(255),
  mediaType: z.string().min(1).max(255),
  name: z.string().min(1).max(1_024),
  sizeBytes: z.number().int().nonnegative().optional(),
});
const TextContentPartSchema = z.object({
  type: z.literal("text"),
  text: z.string().max(messageTextPartMaxLength),
});
export const ContentPartSchema = z.discriminatedUnion("type", [
  TextContentPartSchema,
  BrowserPageContentPartSchema,
  ComputerAppContentPartSchema,
  PhoneContentPartSchema,
  ArtifactContentPartSchema,
]);
export type ContentPart = z.infer<typeof ContentPartSchema>;
export function isPlaceContentPart(part: ContentPart): part is PlaceContentPart {
  return part.type === "browser-page" || part.type === "computer-app" || part.type === "phone";
}

/** The signed Runner advertisement is the boundary for new message part kinds. */
export function placeInputFailure(
  content: readonly ContentPart[],
  capabilities: readonly string[],
): string | null {
  if (
    content.some((part) => part.type === "browser-page") &&
    !capabilities.includes("browser-page-input-v1")
  ) {
    return "Update this Runner so agents can read the browser pages people include with messages.";
  }
  if (
    content.some((part) => part.type === "computer-app" || part.type === "phone") &&
    !capabilities.includes("native-place-input-v1")
  ) {
    return "Update this Runner so agents can read the apps and phones people include with messages.";
  }
  return null;
}

/** Display text for a reference; summaries must never fall back to its address. */
export function placeContentLabel(part: PlaceContentPart): string {
  switch (part.type) {
    case "browser-page":
      return part.title || "Browser page";
    case "computer-app":
      return part.name;
    case "phone":
      return part.name;
  }
}

/**
 * Whether message content says something: a file, a page, or text that is not blank.
 * A message that says nothing is not shown, and is never a Run's reply.
 */
export function contentSaysSomething(
  content: ReadonlyArray<{ readonly type: string; readonly text?: unknown }>,
): boolean {
  return content.some(
    (part) =>
      part.type === "artifact" ||
      part.type === "browser-page" ||
      part.type === "computer-app" ||
      part.type === "phone" ||
      (part.type === "text" && typeof part.text === "string" && part.text.trim() !== ""),
  );
}
export type ArtifactContentPart = Extract<ContentPart, { readonly type: "artifact" }>;
export type ComputerAppContentPart = Extract<ContentPart, { readonly type: "computer-app" }>;
export type PhoneContentPart = Extract<ContentPart, { readonly type: "phone" }>;
export type BrowserPageContentPart = Extract<ContentPart, { readonly type: "browser-page" }>;

function messageContent<Part extends z.ZodType>(part: Part) {
  return z
    .array(part)
    .min(1)
    .max(messageContentMaxParts)
    .refine(
      (content) =>
        new TextEncoder().encode(JSON.stringify(content)).byteLength <=
        messageContentMaxSerializedBytes,
      `Message content must not exceed ${messageContentMaxSerializedBytes} serialized bytes`,
    );
}

export const MessageContentSchema = messageContent(ContentPartSchema);
export const TextMessageContentSchema = messageContent(TextContentPartSchema);

export const MessageKindSchema = z.enum(["input", "assistant", "run-result", "continuation"]);
export type MessageKind = z.infer<typeof MessageKindSchema>;

export const TriggerOccurrenceSourceKindSchema = z.enum(["manual", "schedule", "webhook", "watch"]);

const messageAuthorVariants = [
  z.strictObject({
    displayName: z.string().trim().min(1).max(160),
    kind: z.literal("human"),
    principalId: z.string().trim().min(1).max(255),
    userId: UserIdSchema.optional(),
  }),
  z.strictObject({
    displayName: z.string().trim().min(1).max(240),
    kind: z.literal("agent"),
    runId: RunIdSchema,
    threadId: ThreadIdSchema,
  }),
  z.strictObject({
    displayName: z.string().trim().min(1).max(160),
    kind: z.literal("trigger"),
    occurrenceId: TriggerOccurrenceIdSchema,
    source: TriggerOccurrenceSourceKindSchema,
    triggerId: TriggerIdSchema,
  }),
  z.strictObject({
    activationId: TriggerWatchActivationIdSchema,
    displayName: z.string().trim().min(1).max(160),
    kind: z.literal("watch"),
    revisionId: TriggerRevisionIdSchema,
    triggerId: TriggerIdSchema,
  }),
  z.strictObject({
    cause: z.string().trim().min(1).max(120),
    kind: z.literal("platform"),
    referenceId: z.string().trim().min(1).max(255).optional(),
  }),
  z.strictObject({
    displayName: z.string().trim().min(1).max(160),
    kind: z.literal("connection"),
    connectionId: z.string().min(1).max(255),
  }),
] as const;
export const MessageAuthorSchema = z.discriminatedUnion("kind", messageAuthorVariants);
export const MessageAuthorViewSchema = z.discriminatedUnion("kind", [
  z.object(messageAuthorVariants[0].shape),
  z.object(messageAuthorVariants[1].shape),
  z.object(messageAuthorVariants[2].shape),
  z.object(messageAuthorVariants[3].shape),
  z.object(messageAuthorVariants[4].shape),
  z.object(messageAuthorVariants[5].shape),
]);
export type MessageAuthor = z.infer<typeof MessageAuthorSchema>;

/** Host-resolved attribution for an earlier message explicitly quoted by a person. */
export const MessageQuoteSchema = z.object({
  messageId: MessageIdSchema,
  threadId: ThreadIdSchema,
  author: MessageAuthorSchema,
  excerpt: z.string().max(4000),
});
export const MessageQuoteViewSchema = z.object({
  ...MessageQuoteSchema.shape,
  author: MessageAuthorViewSchema,
});
export type MessageQuote = z.infer<typeof MessageQuoteSchema>;

/** The single canonical compatibility rule between durable message kind and author. */
export function messageAuthorCanWriteKind(
  author: Pick<MessageAuthor, "kind">,
  kind: MessageKind,
): boolean {
  return (
    (kind === "input" && author.kind !== "platform") ||
    ((kind === "assistant" || kind === "run-result") && author.kind === "agent") ||
    (kind === "continuation" && author.kind === "platform")
  );
}

const replyTargetShape = {
  conversationId: z.string().trim().min(1).max(255),
  kind: z.literal("channel"),
} as const;
export const ReplyTargetSchema = z.discriminatedUnion("kind", [z.strictObject(replyTargetShape)]);
export const ReplyTargetViewSchema = z.discriminatedUnion("kind", [z.object(replyTargetShape)]);
export type ReplyTarget = z.infer<typeof ReplyTargetSchema>;

const messageShape = {
  author: MessageAuthorSchema,
  content: MessageContentSchema,
  createdAt: IsoDateTimeSchema,
  id: MessageIdSchema,
  kind: MessageKindSchema,
  quote: MessageQuoteSchema.optional(),
  runId: RunIdSchema.nullable(),
  sequence: SequenceSchema,
  threadId: ThreadIdSchema,
} as const;

function validateMessage(
  message: { readonly author: MessageAuthor; readonly kind: MessageKind },
  context: z.RefinementCtx,
): void {
  if (!messageAuthorCanWriteKind(message.author, message.kind)) {
    context.addIssue({
      code: "custom",
      message: `Message kind ${message.kind} cannot be authored by ${message.author.kind}`,
      path: ["author"],
    });
  }
}

export const ThreadInputPolicySchema = z.enum(["report", "queue", "steer"]);
export type ThreadInputPolicy = z.infer<typeof ThreadInputPolicySchema>;

export const MessageSchema = z.strictObject(messageShape).superRefine(validateMessage);
export const MessageViewSchema = z
  .object({
    ...messageShape,
    clientSendKey: z.string().min(1).max(255).optional(),
    author: MessageAuthorViewSchema,
    addressedToUserId: UserIdSchema.optional(),
    /**
     * How an input was delivered, where a read has its Thread input at hand.
     * Runners never receive it: their Message contract stays strict.
     */
    policy: ThreadInputPolicySchema.optional(),
    /** Whether this read's input has reached the published conversation. */
    published: z.boolean().optional(),
    quote: MessageQuoteViewSchema.optional(),
    edit: z.lazy(() => MessageEditViewSchema).optional(),
  })
  .superRefine(validateMessage);
/**
 * A message a person edited in place while it waited; absent when never
 * edited. Runners never receive it: the content they get is already the edit.
 */
export const MessageEditSchema = z.strictObject({
  revision: z.number().int().positive(),
  editedAt: IsoDateTimeSchema,
});
export const MessageEditViewSchema = z.object(MessageEditSchema.shape);
export type MessageEdit = z.infer<typeof MessageEditSchema>;
export type Message = z.infer<typeof MessageSchema>;
export type MessageView = z.infer<typeof MessageViewSchema>;

export const ThreadInputStateSchema = z.enum([
  "pending",
  "claimed",
  "delivered",
  "unknown",
  "cancelled",
]);
export type ThreadInputState = z.infer<typeof ThreadInputStateSchema>;

const threadInputShape = {
  freshContext: z.boolean().optional(),
  assignmentId: AssignmentIdSchema.nullable(),
  cancelReason: z.string().max(500).nullable(),
  causalChainId: CausalChainIdSchema,
  createdAt: IsoDateTimeSchema,
  deliveredAt: IsoDateTimeSchema.nullable(),
  messageId: MessageIdSchema,
  policy: ThreadInputPolicySchema,
  replyTarget: ReplyTargetSchema.nullable(),
  runId: RunIdSchema.nullable(),
  state: ThreadInputStateSchema,
  threadId: ThreadIdSchema,
  updatedAt: IsoDateTimeSchema,
} as const;
export const ThreadInputSchema = z.strictObject(threadInputShape);
export const ThreadInputViewSchema = z.object({
  ...threadInputShape,
  replyTarget: ReplyTargetViewSchema.nullable(),
});
export type ThreadInput = z.infer<typeof ThreadInputSchema>;

/** A report is published while waiting; queued and steered work must be received. */
export function threadInputIsPublished(input: Pick<ThreadInput, "policy" | "state">): boolean {
  return input.state === "delivered" || (input.policy === "report" && input.state !== "cancelled");
}

/**
 * One device's claim on a waiting message while a person edits it. While it is
 * live nothing takes that message and nothing behind it overtakes it, except a
 * person's explicit steer or move. It lapses on its own.
 */
export const ThreadInputEditLeaseViewSchema = z.object({
  leaseId: z.string().min(1).max(64),
  deviceLabel: z.string().min(1).max(120),
  expiresAt: IsoDateTimeSchema,
});
export type ThreadInputEditLeaseView = z.infer<typeof ThreadInputEditLeaseViewSchema>;
export const threadInputEditLeaseMs = 2 * 60_000;

/**
 * The messages waiting behind a Thread's current work: queued inputs that no
 * Run has picked up yet, in the order the next Run takes them. A message that already seeds
 * a Run, or that a promotion has handed to one, belongs to the transcript, not
 * here. Every action acts on the same durable message; the Host says per item
 * which it will accept from the reader.
 */
export const ThreadInputQueueViewSchema = z.object({
  threadId: ThreadIdSchema,
  paused: z.boolean(),
  steerRunId: RunIdSchema.nullable(),
  items: z
    .array(
      z.object({
        message: MessageViewSchema,
        input: ThreadInputViewSchema,
        canCancel: z.boolean(),
        canEdit: z.boolean(),
        canMove: z.boolean(),
        canSteer: z.boolean(),
        lease: ThreadInputEditLeaseViewSchema.nullable(),
      }),
    )
    .max(100),
});
export type ThreadInputQueue = z.infer<typeof ThreadInputQueueViewSchema>;

/**
 * One version of a message a person edited while it waited. Revision 0 is the
 * original, by the message's author; each later one is a person's edit. The
 * history stays on the Host it was written on.
 */
export const MessageRevisionViewSchema = z.object({
  revision: z.number().int().nonnegative(),
  content: MessageContentSchema,
  author: MessageAuthorViewSchema,
  deviceLabel: z.string().min(1).max(120).nullable(),
  createdAt: IsoDateTimeSchema,
});
export type MessageRevisionView = z.infer<typeof MessageRevisionViewSchema>;

/**
 * The one rule for rearranging a queue: `moving` stands immediately in front
 * of `before`, or at the back when `before` is null, and everything else keeps
 * its order. In front of itself is where it already stands.
 */
export function moveQueueItem<Item>(
  items: readonly Item[],
  moving: Item,
  before: Item | null,
): Item[] {
  const rest = items.filter((item) => item !== moving);
  rest.splice(
    before === moving
      ? items.indexOf(moving)
      : before === null
        ? rest.length
        : rest.indexOf(before),
    0,
    moving,
  );
  return rest;
}

/**
 * How many Threads may be above a task. Not a policy on delegation: the recursive queries that walk
 * a task's parent links stop here, and would give wrong answers about a task nested deeper.
 */
export const taskLineageMaxDepth = 64;
export const threadInputMaxPendingEntries = 100;
export const threadInputMaxPendingSerializedBytes = 4 * 1_024 * 1_024;
export const threadReportMaxPendingEntries = 1_000;
export const threadReportMaxPendingSerializedBytes = 32 * 1_024 * 1_024;
export const threadReportBatchMaxEntries = 50;
// Larger than the largest legal Message content plus its bounded author and
// receipt metadata, so every individual report can fit an otherwise empty batch.
export const threadReportBatchMaxSerializedBytes = 512 * 1_024;

export const RunStatusSchema = z.enum([
  "queued",
  "starting",
  "running",
  "waiting",
  "completed",
  "failed",
  "interrupted",
]);
type RunStatus = z.infer<typeof RunStatusSchema>;

export const nonTerminalRunStatuses = [
  "queued",
  "starting",
  "running",
  "waiting",
] as const satisfies readonly RunStatus[];
export const ActiveRunStatusSchema = z.enum(nonTerminalRunStatuses);

/**
 * The Run failure code a harness reports when the account behind the engine
 * has no capacity left rather than the work being wrong. The web offers a
 * switch to a compatible account on it, so the code is shared rather than
 * spelled out at each end.
 */
export const runTerminationUnprovenCode = "execution_termination_unproven";
export const harnessUsageLimitFailureCode = "harness_usage_limit";
/** A Run whose engine the kernel killed for lack of memory (the Runner saw its cgroup count it). */
export const runOutOfMemoryCode = "run_out_of_memory";

/**
 * Why a Run was interrupted without a person asking to stop it: a Runner's cause, or
 * `request-hold`, the Host's own. A tool call the Host held for a person ends its Run when its
 * time runs out, the person writes meanwhile, or the answer needs a fresh Run. That Run handed
 * its turn to the person instead of stopping: its Request stays open and the answer continues
 * the task, so no surface says it stopped.
 */
export const RunInterruptedCauseSchema = z.enum(["lease-lost", "engine-retired", "request-hold"]);
export type RunInterruptedCause = z.infer<typeof RunInterruptedCauseSchema>;

/** Why a Runner ended a Run no person stopped, as its `run.interrupted` event says. */
export const RunnerInterruptedCauseSchema = RunInterruptedCauseSchema.exclude(["request-hold"]);
export type RunnerInterruptedCause = z.infer<typeof RunnerInterruptedCauseSchema>;

/**
 * A Run's `interruptedCause` as every app since it shipped reads it, refusing any other value.
 * Frozen: a later cause reaches readers only as `stopCause`.
 */
export const LegacyRunInterruptedCauseSchema = z.enum(["lease-lost", "engine-retired"]);
type LegacyRunInterruptedCause = z.infer<typeof LegacyRunInterruptedCauseSchema>;

/**
 * A Run's cause by name, any a newer Home adds included: a reader acts on the causes it
 * knows and reads any other as a plain stop.
 */
export const RunStopCauseSchema = z.string().min(1).max(64);

/** A cause as a Run's view carries it: always as `stopCause`, and as `interruptedCause` when every app knows it. */
export function runStopCauseFields(cause: RunInterruptedCause): {
  readonly stopCause: RunInterruptedCause;
  readonly interruptedCause?: LegacyRunInterruptedCause;
} {
  const legacy = LegacyRunInterruptedCauseSchema.safeParse(cause);
  return { stopCause: cause, ...(legacy.success ? { interruptedCause: legacy.data } : {}) };
}

/** The cause a reader acts on: `stopCause` when this release knows it, else a Home's from before it. */
export function readRunStopCause(view: {
  readonly stopCause?: string | undefined;
  readonly interruptedCause?: LegacyRunInterruptedCause | null | undefined;
}): RunInterruptedCause | undefined {
  return (
    RunInterruptedCauseSchema.safeParse(view.stopCause).data ?? view.interruptedCause ?? undefined
  );
}

/** Why a queued Run is being held back from starting on its device. */
/**
 * Why a queued Run has not started: the previous Run's stop is unconfirmed (held until it is
 * proven). There is no count of Runs, so a Run never waits for another to end.
 */
export const RunStartHoldReasonSchema = z.enum(["previous-stop-unconfirmed"]);
export type RunStartHoldReason = z.infer<typeof RunStartHoldReasonSchema>;

/**
 * The Run failure code a harness reports when the provider's native session
 * state is permanently corrupted and can no longer accept prompts (for
 * example, a stripped thinking signature in persisted history). The Host
 * retires that ProviderSession and opens a fresh one so the next Run
 * continues seamlessly with portable Thread context.
 */
export const harnessSessionBrokenFailureCode = "harness_session_broken";

/** The longest a Run's failure message may be, in UTF-16 units. */
export const runFailureMessageMaxLength = 20_000;

const runFailureShape = {
  code: z.string().min(1).max(255),
  message: z.string().max(runFailureMessageMaxLength),
  /**
   * Optional detail shown only to the person on their own screens (task view,
   * task list preview, notifications). Never sent to a connected agent, a chat
   * reply, a delegation result, or a follow-up Run's context.
   */
  ownerMessage: z.string().max(runFailureMessageMaxLength).optional(),
  /** Provider-specific code preserved alongside a shared code such as `harness_usage_limit`. */
  providerCode: z.string().min(1).max(160).nullable().optional(),
  retryable: z.boolean(),
  status: z.literal("failed"),
  /** Reported ISO-8601 reset timestamp when the Run failed on a usage limit. */
  usageLimitResetAt: IsoDateTimeSchema.nullable().optional(),
  /**
   * The Host's: nobody waited for the Run, and the one before it failed too, so the person has
   * heard. A chat says such a failure no more, until one of its Runs succeeds.
   */
  repeated: z.literal(true).optional(),
} as const;
export const RunFailureSchema = z.strictObject(runFailureShape);
export const RunFailureViewSchema = z.object(runFailureShape);
export type RunFailure = z.infer<typeof RunFailureSchema>;

/** The longest a Run's provider-retry summary message may be, in UTF-8 bytes / UTF-16 units. */
export const runRetryMessageMaxLength = 256;

const runRetryShape = {
  attempt: z.number().int().min(1),
  code: z.string().min(1).max(128).nullable().optional(),
  maxAttempts: z.number().int().min(1).nullable().optional(),
  message: z.string().max(runRetryMessageMaxLength),
  retryDelayMs: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).nullable().optional(),
  status: z.enum(["retrying", "recovered"]),
} as const;
export const RunRetrySchema = z.strictObject(runRetryShape);
export const RunRetryViewSchema = z.object(runRetryShape);
export type RunRetry = z.infer<typeof RunRetrySchema>;

/**
 * What one Run consumed, as the provider reported it. Opensteer never
 * estimates: a field is present only when the engine stated it, and `costUsd`
 * is the provider's own number.
 *
 * The counts mean the same for every engine, whatever its provider's own
 * split. `inputTokens` is input read neither from nor into the prompt cache:
 * cache reads are `cachedInputTokens` and cache writes `cacheWriteTokens`, so
 * a driver whose provider counts them inside its input subtracts them.
 * `outputTokens` includes reasoning, and `reasoningTokens` is the part of it
 * spent reasoning.
 *
 * Token counts are bounded to the safe integer range because that is what
 * their bigint columns and JSON both carry, and `costUsd` to what its
 * `numeric(18, 8)` column holds.
 */
const runUsageShape = {
  cachedInputTokens: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  cacheWriteTokens: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  costUsd: z.number().nonnegative().max(1_000_000_000).optional(),
  inputTokens: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  outputTokens: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  reasoningTokens: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
} as const;
export const RunUsageSchema = z.strictObject(runUsageShape);
export const RunUsageViewSchema = z.object(runUsageShape);
export type RunUsage = z.infer<typeof RunUsageSchema>;

const runShape = {
  maintenance: RunMaintenanceSchema.nullable().optional(),
  accessMode: ThreadAccessModeSchema,
  activationInputId: MessageIdSchema,
  assignmentId: AssignmentIdSchema.nullable(),
  causalChainId: CausalChainIdSchema,
  completedAt: IsoDateTimeSchema.nullable(),
  createdAt: IsoDateTimeSchema,
  environmentId: EnvironmentIdSchema,
  failure: RunFailureSchema.nullable(),
  harnessInstanceId: HarnessInstanceIdSchema,
  id: RunIdSchema,
  interruptedCause: LegacyRunInterruptedCauseSchema.nullable().optional(),
  modelSelection: ModelSelectionSchema,
  replyTarget: ReplyTargetSchema.nullable(),
  providerSessionId: ProviderSessionIdSchema.nullable(),
  requestedBy: UserIdSchema,
  retry: RunRetrySchema.nullable().optional(),
  runOrdinal: z.number().int().nonnegative(),
  startedAt: IsoDateTimeSchema.nullable(),
  status: RunStatusSchema,
  stopCause: RunStopCauseSchema.optional(),
  stopConfirmedAt: IsoDateTimeSchema.nullable().optional(),
  threadId: ThreadIdSchema,
  seedInputId: MessageIdSchema,
  usage: RunUsageSchema.optional(),
} as const;
export const RunSchema = z.strictObject(runShape);
export const RunViewSchema = z.object({
  ...runShape,
  maintenance: RunMaintenanceViewSchema.nullable().optional(),
  failure: RunFailureViewSchema.nullable(),
  modelSelection: ModelSelectionViewSchema,
  retry: RunRetryViewSchema.nullable().optional(),
  usage: RunUsageViewSchema.optional(),
  replyTarget: ReplyTargetViewSchema.nullable(),
});
export type Run = z.infer<typeof RunSchema>;

/**
 * One execution of a Run. Steering restarts and execution recovery create successors;
 * each records where and with what it ran, how it ended, and what it consumed.
 * The Run's usage is the sum over its attempts.
 */
const runAttemptShape = {
  createdAt: IsoDateTimeSchema,
  /** When it was sent to a Runner; null for a replacement that never was. */
  dispatchedAt: IsoDateTimeSchema.nullable(),
  /**
   * Whether its engine was already running for the Thread (`warm`) or started
   * for it (`cold`); null until the Runner reports it.
   */
  engineStart: z.enum(["cold", "warm"]).nullable(),
  endedAt: IsoDateTimeSchema.nullable(),
  id: RunAttemptIdSchema,
  modelSelection: ModelSelectionSchema.nullable(),
  ordinal: z.number().int().min(1),
  outcome: z.enum(["completed", "failed", "interrupted", "cancelled"]).nullable(),
  reason: z.enum(["initial", "steer_restart", "recovery"]),
  runId: RunIdSchema,
  runnerId: RunnerIdSchema.nullable(),
  /** When its engine accepted the work. */
  startedAt: IsoDateTimeSchema.nullable(),
  status: z.enum(["current", "superseded"]),
  usage: RunUsageSchema.nullable(),
} as const;
export const RunAttemptSchema = z.strictObject(runAttemptShape);
export const RunAttemptViewSchema = z.object({
  ...runAttemptShape,
  modelSelection: ModelSelectionViewSchema.nullable(),
  usage: RunUsageViewSchema.nullable(),
});
export type RunAttempt = z.infer<typeof RunAttemptSchema>;

/** One subagent a Run's engine started, as the Host recorded it. */
const executionNodeShape = {
  /** Its engine can stop it without stopping the Run. */
  stopSupported: z.boolean().optional(),
  /** A background command the agent waits on; absent or false for anything else. */
  awaited: z.boolean().optional(),
  /** A stop was asked for and has not ended it yet. */
  stopping: z.boolean().optional(),
  attemptId: RunAttemptIdSchema,
  effort: z.string().min(1).max(64).nullable(),
  endedAt: IsoDateTimeSchema.nullable(),
  id: ExecutionNodeIdSchema,
  kind: z.enum(["subagent", "task", "workflow"]),
  model: z.string().min(1).max(255).nullable(),
  parentNodeId: ExecutionNodeIdSchema.nullable(),
  /** Which of its workflow's phases a member belongs to. */
  phaseIndex: z.number().int().min(0).nullable(),
  /** A workflow's phases, in order, by title; empty for anything else. */
  phases: z.array(z.string().min(1).max(120)),
  prompt: z
    .string()
    .max(8 * 1_024)
    .nullable(),
  result: z
    .string()
    .max(16 * 1_024)
    .nullable(),
  runId: RunIdSchema,
  startedAt: IsoDateTimeSchema,
  status: z.enum(["running", "completed", "failed", "interrupted"]),
  title: z.string().min(1).max(240),
  /** Its own share, which the Run's usage already includes. */
  usage: RunUsageSchema.nullable(),
} as const;
export const ExecutionNodeSchema = z.strictObject(executionNodeShape);
export const ExecutionNodeViewSchema = z.object({
  ...executionNodeShape,
  usage: RunUsageViewSchema.nullable(),
});
export type ExecutionNode = z.infer<typeof ExecutionNodeSchema>;
export type ExecutionNodeView = z.infer<typeof ExecutionNodeViewSchema>;

/**
 * How long a Run in the background phase may sit silent with no durable
 * progress before the Host stops it. Set on entering `background`, cleared
 * when a new foreground turn begins (`turn`), and pushed forward on every
 * non-terminal durable progress event while in `background` — so active
 * background work is never cut off by wall-clock duration, while a silent
 * background Run still ends cleanly.
 */
export const runBackgroundMaxMs = 4 * 60 * 60 * 1_000;

export const AssignmentOriginSchema = z.enum(["run", "trigger", "watch"]);
export type AssignmentOrigin = z.infer<typeof AssignmentOriginSchema>;
export const AssignmentStatusSchema = z.enum(["open", "completed", "failed", "cancelled"]);
export type AssignmentStatus = z.infer<typeof AssignmentStatusSchema>;
export const AssignmentReturnStatusSchema = z.enum(["pending", "delivered", "undeliverable"]);
export type AssignmentReturnStatus = z.infer<typeof AssignmentReturnStatusSchema>;
export const assignmentObjectiveMaxBytes = 2 * 1_024;
export const assignmentResultMaxBytes = 64 * 1_024;

const assignmentShape = {
  createdAt: IsoDateTimeSchema,
  finishedAt: IsoDateTimeSchema.nullable(),
  id: AssignmentIdSchema,
  initialInputMessageId: MessageIdSchema,
  initialRunId: RunIdSchema,
  objective: z.string().trim().min(1).max(assignmentObjectiveMaxBytes),
  origin: AssignmentOriginSchema,
  parentAssignmentId: AssignmentIdSchema.nullable(),
  parentOccurrenceId: TriggerOccurrenceIdSchema.nullable(),
  parentRunId: RunIdSchema.nullable(),
  parentThreadId: ThreadIdSchema,
  parentWatchActivationId: TriggerWatchActivationIdSchema.nullable(),
  replyTarget: ReplyTargetSchema.nullable(),
  revision: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  resultRunId: RunIdSchema.nullable(),
  resultText: z.string().max(assignmentResultMaxBytes).nullable(),
  returnAttemptedAt: IsoDateTimeSchema.nullable(),
  returnMessageId: MessageIdSchema.nullable(),
  returnReason: z.string().trim().min(1).max(500).nullable(),
  returnStatus: AssignmentReturnStatusSchema,
  status: AssignmentStatusSchema,
  updatedAt: IsoDateTimeSchema,
  workerThreadId: ThreadIdSchema,
} as const;

export const AssignmentSchema = z
  .strictObject(assignmentShape)
  .superRefine((assignment, context) => {
    const origin =
      assignment.parentRunId !== null
        ? "run"
        : assignment.parentOccurrenceId !== null
          ? "trigger"
          : "watch";
    const parents =
      Number(assignment.parentRunId !== null) +
      Number(assignment.parentOccurrenceId !== null) +
      Number(assignment.parentWatchActivationId !== null);
    if (parents !== 1 || origin !== assignment.origin) {
      context.addIssue({
        code: "custom",
        message: "Assignment origin and return address disagree",
      });
    }
    const terminal = assignment.status !== "open";
    if (terminal !== (assignment.finishedAt !== null)) {
      context.addIssue({ code: "custom", message: "Assignment terminal time is inconsistent" });
    }
    if (
      assignment.status === "open" &&
      (assignment.resultText !== null || assignment.resultRunId !== null)
    ) {
      context.addIssue({ code: "custom", message: "Open Assignment cannot have a result" });
    }
    if (
      (assignment.status === "completed" || assignment.status === "failed") &&
      (assignment.resultText === null || assignment.resultRunId === null)
    ) {
      context.addIssue({
        code: "custom",
        message: "Finished Assignment must have an exact result",
      });
    }
    if (assignment.status === "failed" && assignment.resultText === "") {
      context.addIssue({
        code: "custom",
        message: "Failed Assignment must have a nonempty result",
      });
    }
    if (
      assignment.returnStatus === "delivered" &&
      assignment.returnMessageId === null &&
      assignment.resultText !== "" &&
      assignment.returnReason !== "read-by-assigner"
    ) {
      context.addIssue({
        code: "custom",
        message: "Delivered Assignment must have a return receipt",
      });
    }
    if (assignment.returnStatus === "undeliverable" && assignment.returnReason === null) {
      context.addIssue({ code: "custom", message: "Undeliverable Assignment must have a reason" });
    }
  });
export const AssignmentViewSchema = z.object({
  ...assignmentShape,
  replyTarget: ReplyTargetViewSchema.nullable(),
});
export type Assignment = z.infer<typeof AssignmentSchema>;
export type AssignmentView = z.infer<typeof AssignmentViewSchema>;

export const AssignmentSummarySchema = z.object({
  createdAt: IsoDateTimeSchema,
  currentRunId: RunIdSchema.nullable(),
  currentRunStatus: RunStatusSchema.nullable(),
  finishedAt: IsoDateTimeSchema.nullable(),
  id: AssignmentIdSchema,
  initialRunId: RunIdSchema,
  modelLabel: ModelIdSchema.nullable(),
  objectivePreview: z.string().max(assignmentObjectiveMaxBytes),
  origin: AssignmentOriginSchema,
  parentThreadId: ThreadIdSchema,
  resultPreview: z
    .string()
    .max(8 * 1_024)
    .nullable(),
  returnStatus: AssignmentReturnStatusSchema,
  revision: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  status: AssignmentStatusSchema,
  updatedAt: IsoDateTimeSchema,
  workerThread: z.object({
    environmentId: EnvironmentIdSchema,
    id: ThreadIdSchema,
    pendingRequests: z.number().int().nonnegative(),
    /** No longer sent: `pendingRequests` counts every kind. Version-64 apps still parse it. */
    pendingDeviceAccessRequests: z.number().int().nonnegative().optional(),
    status: ThreadStatusSchema,
    title: z.string().trim().min(1).max(240),
    /** The worker's mark, as on `Thread`; absent from summaries written before marks. */
    icon: IconNameSchema.nullable().default(null),
    color: MarkColorSchema.optional().catch(undefined),
  }),
});
export type AssignmentSummary = z.infer<typeof AssignmentSummarySchema>;

export const AssignmentRunContextSchema = z.object({
  id: AssignmentIdSchema,
  objective: z.string().trim().min(1).max(assignmentObjectiveMaxBytes),
  origin: AssignmentOriginSchema,
  parentThreadId: ThreadIdSchema,
});
export type AssignmentRunContext = z.infer<typeof AssignmentRunContextSchema>;

/** A failure is quoted to the next Run so it can be read; its full text stays on the Run. */
export const runThreadStateFailureMaxChars = 300;

/**
 * What the Host knew about a Thread when it dispatched a Run and the engine's
 * own history cannot show: a previous Run that did not complete, and how the
 * Thread's previous task ended. Facts only; the agent decides what they mean.
 */
export const RunThreadStateSchema = z.strictObject({
  previousAssignment: z
    .strictObject({
      finishedAt: IsoDateTimeSchema,
      id: AssignmentIdSchema,
      origin: AssignmentOriginSchema,
      /** Null when the requester can no longer read the Thread it answers to. */
      parentThreadId: ThreadIdSchema.nullable(),
      returnStatus: AssignmentReturnStatusSchema,
      status: AssignmentStatusSchema.exclude(["open"]),
    })
    .nullable(),
  previousRun: z
    .strictObject({
      endedAt: IsoDateTimeSchema,
      failure: z
        .strictObject({
          code: z.string().min(1).max(255),
          message: z.string().max(runThreadStateFailureMaxChars),
        })
        .nullable(),
      seedMessageId: MessageIdSchema,
      status: z.enum(["failed", "interrupted"]),
    })
    .nullable(),
});
export type RunThreadState = z.infer<typeof RunThreadStateSchema>;

/**
 * The compact, ordered read model used to project a Thread's non-terminal
 * Runs. Queue ownership belongs to the Host; harnesses only receive the head
 * entry after every lower ordinal is terminal.
 */
export const ThreadRunQueueEntrySchema = RunSchema.pick({
  maintenance: true,
  createdAt: true,
  id: true,
  status: true,
  threadId: true,
  runOrdinal: true,
})
  .extend({ status: ActiveRunStatusSchema })
  .strict();
export const ThreadRunQueueEntryViewSchema = z.object({
  ...ThreadRunQueueEntrySchema.shape,
  maintenance: RunMaintenanceViewSchema.nullable().optional(),
});
export type ThreadRunQueueEntry = z.infer<typeof ThreadRunQueueEntrySchema>;

export const ExecutionBindingStatusSchema = z.enum([
  "starting",
  "ready",
  "running",
  "stopped",
  "broken",
]);

export const ThreadExecutionBindingSchema = z.object({
  bindingGeneration: z.number().int().positive(),
  createdAt: IsoDateTimeSchema,
  harnessInstanceId: HarnessInstanceIdSchema,
  leaseExpiresAt: IsoDateTimeSchema,
  providerSessionId: ProviderSessionIdSchema,
  providerSessionReference: z.string().min(1).max(2048).nullable(),
  runnerBootId: z.string().min(1).max(255),
  runnerId: RunnerIdSchema,
  status: ExecutionBindingStatusSchema,
  threadId: ThreadIdSchema,
});
export type ThreadExecutionBinding = z.infer<typeof ThreadExecutionBindingSchema>;

/**
 * Work a teammate asked this Home for that had not started when teams ended with this update:
 * cancelled once by the update, kept in its task with this sentence.
 */
export const teamWorkEndedCancelReason = "team-work-ended";
const teamWorkEndedSentence = "Not run: work asked for by a team ended with this update.";

/**
 * A message sent to a task whose computer was removed: a task stays on its computer, so it can
 * never run again. The Host records it with this reason and every app says it in these words.
 */
export const computerRemovedCancelReason = "computer-removed";
export const taskComputerRemovedSentence =
  "This task’s computer was removed, so this task can’t run again.";

export function threadInputDelivery(input: {
  readonly cancelReason: string | null;
  readonly disconnectedAgent?: string | null | undefined;
  readonly policy: ThreadInputPolicy;
  readonly state: "cancelled" | "delivered" | "unknown";
}): { status: "failed" | "unconfirmed"; reason: string } | null {
  if (input.state === "delivered") return null;
  if (input.state === "unknown") {
    return { reason: "Message delivery could not be confirmed.", status: "unconfirmed" };
  }
  return { reason: cancellationReason(input), status: "failed" };
}

/**
 * A cancelled steer never reached its Run, and a promoted queue input whose
 * Run ended before receipt is the same story. A message a Stop cancelled
 * before its reply read it was stopped by the reader. Any other cancelled
 * queue input simply never got its turn, and the conversation has to say so
 * rather than show it as sent.
 */
function cancellationReason(input: {
  readonly cancelReason: string | null;
  readonly disconnectedAgent?: string | null | undefined;
  readonly policy: ThreadInputPolicy;
}): string {
  if (input.cancelReason === "authority-revoked" && input.disconnectedAgent)
    return `Not sent. ${input.disconnectedAgent} is no longer connected.`;
  if (input.cancelReason === "stopped") return "Not sent: you stopped the reply.";
  if (input.cancelReason === "run-ended-before-start")
    return "The run ended before Opensteer could confirm delivery.";
  if (input.cancelReason === teamWorkEndedCancelReason) return teamWorkEndedSentence;
  if (input.cancelReason === computerRemovedCancelReason)
    return `Not sent: ${taskComputerRemovedSentence.charAt(0).toLowerCase()}${taskComputerRemovedSentence.slice(1)}`;
  const detail = input.cancelReason?.replaceAll("-", " ");
  const wasSteer = input.policy === "steer" || input.cancelReason === "run-ended-delivery-unknown";
  if (wasSteer) return detail ? `Steer was not delivered: ${detail}.` : "Steer was not delivered.";
  return detail ? `Not sent: ${detail}.` : "Not sent.";
}
