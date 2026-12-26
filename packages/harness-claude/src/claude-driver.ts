import {
  backgroundWakeId,
  toolOutputWithImages,
  workerEligibility,
  type HarnessProcessLaunchWrapper,
  type WorkerEngine,
} from "@opensteer/harness";
import { type ModelSelection, backgroundLightModels } from "@opensteer/core";
import {
  type HarnessWorkerContext,
  type HarnessWorkerLaunch,
  type HarnessWorkerSignInFailure,
  type HarnessLog,
  type HarnessModelDescriptor,
  type HarnessSetupMethod,
  resolveLightModel,
} from "@opensteer/harness";
import { ClaudeWorkflowNodes } from "./workflow-nodes.js";
import {
  CLAUDE_WORKFLOW_TASK_TYPE,
  hasClaudeWorkflowSnapshot,
  parseClaudeWorkflowRunHandles,
} from "./workflow-progress.js";
import { workflowSessionRoot } from "./workflow-transcript.js";
import { type ClaudeExecutableInspection } from "./executable.js";
import { supervisedClaudeSpawn } from "./sdk-process.js";
import { examineClaudeRelay } from "./worker-check.js";
import { claudeRenewalDue } from "./worker-relay.js";
import {
  ClaudeRenewalError,
  holdClaudeStart,
  openClaudeWorkerRelay,
  readClaudeSignIn,
  renewClaudeSignIn,
  type ClaudeRenewal,
  type ClaudeStartHold,
} from "./worker-sign-in.js";
import { homedir, tmpdir } from "node:os";
import { isRecord } from "@opensteer/shared/isRecord";
import { nodeErrorCode } from "@opensteer/shared/nodeError";
import { noFollowFlag } from "@opensteer/shared/privateFiles";
import {
  engineDiagnosticSecrets,
  networkEnvironmentNames,
  redactNetworkCredentials,
} from "@opensteer/shared/safeMessage";
import { ClaudeContextMeasurement } from "./context-measurement.js";
import {
  claudeAutoUnavailableNotice,
  claudeBypassUnavailableNotice,
  claudeRemovalRefusal,
  isClaudeRemovalSafetyCheck,
  readClaudeModeLimits,
  type ClaudeModeLimits,
} from "./claude-modes.js";
import { claudePlanUsage, type ClaudePlanUsage } from "./plan-limits.js";
import { ClaudeSessionWork, type ClaudeSessionCron } from "./session-work.js";
import {
  claudeCommandCatalog,
  claudeSkillMentions,
  mentionableClaudeSkills,
  opensWithSlashCommand,
  withClaudeSkillDispatch,
  type ClaudeSkillTarget,
} from "./skill-dispatch.js";
import {
  listClaudeMcpServers,
  signInToClaudeMcpServer,
  type ClaudeMcpServerControl,
} from "./mcp-servers.js";
import { mergeEnvironment } from "@opensteer/shared/userEnvironment";
import { MutationQueue } from "@opensteer/shared/mutationQueue";
import { z } from "zod";
import { randomUUID } from "node:crypto";
import { closeSync, constants, openSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { basename, isAbsolute, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import {
  createSdkMcpServer,
  forkSession as anthropicForkSession,
  getSessionMessages as anthropicGetSessionMessages,
  resolveSettings as anthropicResolveSettings,
  tool,
  query as anthropicQuery,
  startup as anthropicStartup,
  type AccountInfo,
  type CanUseTool,
  type ElicitationRequest,
  type ElicitationResult,
  type GetSessionMessagesOptions,
  type HookCallback,
  type McpServerConfig,
  type McpSetServersResult,
  type ModelInfo,
  type Options,
  type PermissionMode,
  type PermissionResult,
  type ResolvedSettings,
  type ResolveSettingsOptions,
  type SDKMessage,
  type SDKAssistantMessageError,
  type SDKMessageOrigin,
  type SDKResultMessage,
  type SDKTaskNotificationMessage,
  type SDKTaskProgressMessage,
  type SDKUserMessage,
  type SessionMessage,
  type UserDialogRequest,
  type UserDialogResult,
} from "@anthropic-ai/claude-agent-sdk";
import {
  attachmentMaxBytes,
  attachmentImageMaxPixels,
  attachmentNativeImageMediaTypes,
  HarnessIdSchema,
  ModelIdSchema,
  ModelProviderIdSchema,
  OpensteerError,
  type ExecutionNodeId,
  type MessageId,
  RequestFormAnswersSchema,
  RunUsageSchema,
  createId,
  harnessSessionBrokenFailureCode,
  harnessUsageLimitFailureCode,
  heldToolCallTimeoutMs,
  normalizeToolOutput,
  recoveryNoteCauses,
  opensteerToolNamespace,
  type HarnessInstanceId,
  type PendingRequest,
  type RequestFormAnswers,
  type RequestFormField,
  type RequestId,
  type RequestResponse,
  type RunUsage,
  type ThreadAccessMode,
  type ToolIdentity,
  type UserId,
} from "@opensteer/core";
import {
  Deferred,
  createProviderProtocolLogger,
  createStderrTailCollector,
  waitForStderrTail,
  withBackgroundTextDirectory,
  backgroundTextResult,
  collectStreamText,
  linkDirectory,
  type ProviderProtocolLogger,
  type StderrTailCollector,
  type SupervisedProcess,
  type HarnessGenerateTextInput,
  type HarnessGenerateTextResult,
  HarnessSessionRegistry,
  SubagentNodes,
  TurnPublisher,
  assertFreshProviderSessionContext,
  initialContinuationContextPrompt,
  clampConnectionLabel,
  type ClassifiedProviderFailure,
  harnessTurnPreamble,
  harnessInputHeader,
  harnessSentLine,
  escapeOpensteerPromptMarkers,
  meetsMinimumVersion,
  nativeImageBase64Budget,
  prepareNativeImage,
  resolvedInputParts,
  resolvedInputSequence,
  opensteerToolIdentity,
  ProviderRetryTracker,
  formatRetryBudgetMessage,
  providerSecretFile,
  reasoningEffortLabel,
  runHarnessCliLogout,
  runEndedEvent,
  runFailedEvent,
  runStartedEvent,
  secretInputAuthentication,
  titleCase,
  toHarnessTransportError,
  type HarnessAdapter,
  type HarnessAuthenticationContext,
  type HarnessAuthenticationResult,
  type HarnessAuthenticationSelection,
  type HarnessAuthenticationStart,
  type HarnessCapabilities,
  type HarnessDriver,
  type HarnessDriverCreateContext,
  type HarnessEvent,
  type HarnessInspectionContext,
  type HarnessInspectionResult,
  type HarnessLogoutSelection,
  type HarnessMcpServers,
  type HarnessObservedConnection,
  type HarnessProviderState,
  type HarnessProviderStoreScope,
  profileHarnessProviderStoreScope,
  spawnSupervised,
  supervisedSdkProcess,
  type HarnessInput,
  type HarnessSession,
  type HarnessSessionContext,
  type HarnessSourceDescriptor,
  type HarnessSteerInput,
  type HarnessRunInput,
  type ResolvedAttachment,
} from "@opensteer/harness";
import {
  ClaudeHarnessConfigSchema,
  MINIMUM_CLAUDE_CODE_VERSION,
  type ClaudeHarnessConfig,
} from "./config.js";
import {
  claudeEchoedPromptUuids,
  claudeRootRefusalGuidance,
  claudeTaskListId,
  extractAssistantRateLimitRejection,
  formatClaudeFrameTag,
  isClaudeBypassPermissionsDisabledText,
  isClaudeConversationNotFoundResult,
  isClaudeConversationNotFoundText,
  isClaudeEmptyTaskNotificationResult,
  isClaudeRootRefusalText,
  isClaudeTurnOutputFrame,
  parseGatewayCooldownResetAt,
  parseRateLimitResetAt,
  stripEdeDiagnosticLines,
  stripEdeDiagnostics,
  withoutClaudeCanUseToolShadowedWarning,
} from "./claude-errors.js";
import {
  claudeProgramWasReplaced,
  claudeResumeSessionAt,
  liveProcessMissedTranscriptMessages,
  readClaudeRunningCount,
  readClaudeTranscriptMessages,
  type ClaudeRunningCount,
  type ClaudeTranscriptMessage,
} from "./claude-resume.js";

const requiredRuntimeCapabilities = ["interrupt_receipt_v1", "interrupt_cancel_queued_v1"] as const;

/** The tools that start a subagent or workflow; `Task` is the subagent tool's older name. */
const claudeDelegationTools = ["Agent", "Task", "Workflow"] as const;
/** The tools Claude Code can move to the background while they run. */
const claudeMovableTools: ReadonlySet<string> = new Set(["Agent", "Bash", "PowerShell", "Task"]);
/** Timeout for utility inspection starts; Run queries use `claudeQueryInitializeTimeoutMs`. */
const startupTimeoutMs = 30_000;
/** On a starved computer, ending a start early could lose the sign-in it is renewing. */
const renewingStartupTimeoutMs = 4 * startupTimeoutMs;
/** Generous Run initialization deadline (5m, matching T3 Code). */
const claudeQueryInitializeTimeoutMs = 5 * 60_000;
/** Bounded deadline for post-init `setMcpServers()` (90s, matching T3 Code). */
const claudeSetMcpServersTimeoutMs = 90_000;
/** How long the Home gets before a second try to reach Opensteer's own tools. */
const claudeToolsRetryMs = 1_000;
const toolsMissingNotice =
  "Opensteer could not give this agent its tools, so it works without them for now: it cannot ask you a question, write to other tasks, or use your browser, computers and plugins through Opensteer. Your next message tries again.";
const toolsMissingPrompt =
  "Opensteer's tools could not be reached for this message: do what you can without them, and say what you could not do.";
/** Bounded child-exit wait before escalating to SIGKILL on teardown (10s). */
const claudeCloseSigkillTimeoutMs = 10_000;
/** Bounded stderr EOF flush window for fast-crash diagnostics (250ms). */
const claudeStderrFlushTimeoutMs = 250;
const maxStderrBytes = 256 * 1_024;
const maxErrorMessageBytes = 32 * 1_024;
const maxTurnInputBytes = 4 * 1_024 * 1_024;
const maxBufferedChildStreamEvents = 256;

const subagentAttributionWaitMs = 2_000;
/**
 * How long an idle Run with no background work left waits for the turn a
 * finished task wakes, the CLI's own grace for it; nothing says one is queued.
 */
const backgroundWakeGraceMs = 5_000;
/** The longest one model request may stay silent before the Run fails, as in T3 Code. */
const claudeSilentRequestMs = 10 * 60_000;
/**
 * How long a steer keeps trying to move one tool to the background: Claude
 * Code can take seconds to register a running shell as a task it can move.
 */
const claudeSteerMoveAttempts = 15;
const claudeSteerMoveIntervalMs = 1_000;
/** How long a tool call of a turn no Run has taken waits for that Run, in the seconds hooks count. */
const claudeRunWaitSeconds = 24 * 60 * 60;
const claudePlanUsageTimeoutMs = 5_000;
const claudePendingToolsMs = 10_000;
const claudeToolsStatusMs = 5_000;
/**
 * Claude Code stops a background command after 30 minutes, or after the
 * timeout the agent gives it, which it caps at two hours unless told
 * otherwise. A server the agent leaves running outlives that.
 */
const claudeMaxCommandMs = 7 * 24 * 60 * 60_000;

/** `supportedModels()` lists the model it recommends under this value, beside the model's own rows. */
const claudeRecommendedModelValue = "default";
const claudeEffortOptionId = "effort";
/**
 * The reasoning choice that sends no level. Claude Code lists the levels a
 * model takes but not the one it uses unasked, so leaving the choice to Claude
 * Code is offered as a choice of its own, and it is the default.
 */
const claudeEngineDefaultEffort = "default";
const claudeFastModeOptionId = "fast";
const claudeUltracodeOptionId = "ultracode";
const claudeContextOptionId = "context";
const claudeThinkingOptionId = "thinking";
/** Claude's background shells and monitors: the commands `background_wait` may mark awaited. */
const claudeCommandTaskTypes: ReadonlySet<string> = new Set([
  "local_bash",
  "monitor_mcp",
  "monitor_ws",
]);
const localMcpServerName = "opensteer-local";
const builtInMcpServerNames: ReadonlySet<string> = new Set(["opensteer", localMcpServerName]);
const backgroundWaitTool = `mcp__${localMcpServerName}__background_wait`;
const claudeResumeCompactLabel = "Compact and continue";
const claudeResumeKeepHistoryLabel = "Keep full history";
const claudeResumeNeverAskLabel = "Don't ask again";
const currentRunContextHeading = "Opensteer current Run context — computer inventory:";
/**
 * Model inspection, sign-in renewal, the worker engine check and background
 * text are starts Opensteer makes for itself, not the person's agent at work:
 * they run with none of the person's hooks, skills, connectors or remote
 * control.
 */
const claudeUtilityManagedSettings = Object.freeze({
  disableAllHooks: true,
  disableBundledSkills: true,
  disableClaudeAiConnectors: true,
  disableRemoteControl: true,
}) satisfies NonNullable<Options["managedSettings"]>;
/** The environment half of `claudeUtilityManagedSettings`. */
const claudeUtilityEnvironment = Object.freeze({
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
  CLAUDE_CODE_DISABLE_BUNDLED_SKILLS: "1",
  CLAUDE_CODE_DISABLE_WORKFLOWS: "1",
  ENABLE_CLAUDEAI_MCP_SERVERS: "false",
});

const providerRouteFlags = [
  "CLAUDE_CODE_USE_ANTHROPIC_AWS",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_FOUNDRY",
  "CLAUDE_CODE_USE_MANTLE",
  "CLAUDE_CODE_USE_VERTEX",
] as const;

const inheritedEnvironmentKeys = [
  "COMSPEC",
  "HOME",
  "LANG",
  "LC_ALL",
  "LOGNAME",
  "PATH",
  "PATHEXT",
  "SHELL",
  "SYSTEMROOT",
  "TEMP",
  "TMP",
  "TMPDIR",
  "USER",
  "USERPROFILE",
  // How the engine reaches the network: a proxy and the certificates it trusts.
  ...networkEnvironmentNames,
] as const;

export function claudeAccessModeConfiguration(accessMode: ThreadAccessMode): {
  readonly allowDangerouslySkipPermissions: boolean;
  readonly permissionMode: PermissionMode;
} {
  switch (accessMode) {
    case "approval-required":
      return { allowDangerouslySkipPermissions: false, permissionMode: "default" };
    case "auto-accept-edits":
      return { allowDangerouslySkipPermissions: false, permissionMode: "acceptEdits" };
    case "auto":
      return { allowDangerouslySkipPermissions: false, permissionMode: "auto" };
    case "full-access":
      return { allowDangerouslySkipPermissions: true, permissionMode: "bypassPermissions" };
  }
}

type SessionMode =
  | { readonly type: "start" }
  | { readonly providerSessionReference: string; readonly type: "resume" };

export interface ClaudeQueryHandle extends AsyncIterable<SDKMessage> {
  close(): void;
  interrupt(): Promise<unknown>;
  stopTask(taskId: string): Promise<void>;
  backgroundTasks?(toolUseId?: string): Promise<boolean>;
  mcpServerStatus?(): Promise<{ readonly name: string; readonly status: string }[]>;
  setModel?(model: string): Promise<void>;
  setPermissionMode?(mode: PermissionMode): Promise<unknown>;
  applyFlagSettings?(settings: {
    effortLevel?: NonNullable<Options["effort"]>;
    fastMode?: boolean | null;
    ultracode?: boolean | null;
  }): Promise<unknown>;
  initializationResult?(): Promise<unknown>;
  setMcpServers?(servers: Record<string, McpServerConfig>): Promise<McpSetServersResult>;
  [Symbol.asyncDispose]?(): PromiseLike<void>;
}

export interface ClaudeAgentSdk {
  forkSession?: typeof anthropicForkSession;
  query(parameters: {
    readonly options: Options;
    readonly prompt: string | AsyncIterable<SDKUserMessage>;
  }): ClaudeQueryHandle;
  getSessionMessages?(
    sessionId: string,
    options?: GetSessionMessagesOptions,
  ): Promise<SessionMessage[]>;
  resolveSettings?(options?: ResolveSettingsOptions): Promise<ResolvedSettings>;
  /**
   * When true, `query()` omits `options.mcpServers` and registers MCP servers
   * post-init via `initializationResult()` + `setMcpServers()`.
   */
  readonly twoPhaseMcpRegistration?: boolean;
  inspectModels?(
    options: Options,
    initializeTimeoutMs: number,
    signal: AbortSignal,
    /** The answers are returned at once, but the engine is not ended before this is over. */
    hold?: ClaudeStartHold,
  ): Promise<ClaudeInspection>;
  /** Starts Claude with the options' MCP servers and hands over their controls. */
  mcpServers?(options: Options, initializeTimeoutMs: number): Promise<ClaudeMcpServerControl>;
  /** Starts Claude and initializes it, with nothing asked of it yet. */
  startup?(parameters: {
    readonly options: Options;
    readonly initializeTimeoutMs: number;
  }): Promise<{ close(): void }>;
}

export interface ClaudeInspection {
  readonly account: AccountInfo | undefined;
  readonly models: readonly ModelInfo[];
  readonly commands?: ReturnType<typeof claudeCommandCatalog>;
  readonly planUsage?: ClaudePlanUsage;
}

export interface ClaudeHarnessDependencies {
  readonly executable: string;
  readonly nodeExecutable?: string;
  readonly sdk: ClaudeAgentSdk;
  readonly extraMcpServers?: Readonly<Record<string, McpServerConfig>>;
  readonly initializeTimeoutMs?: number;
  readonly setMcpServersTimeoutMs?: number;
  readonly closeTimeoutMs?: number;
  readonly inspectExecutable?: (
    executable: string,
    environment: NodeJS.ProcessEnv,
  ) => Promise<ClaudeExecutableInspection>;
  readonly spawnAuthenticationProcess?: (
    options: ClaudeAuthenticationProcessOptions,
  ) => ClaudeAuthenticationProcess;
}

export interface ClaudeAuthenticationProcessOptions {
  readonly nodeExecutable?: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly environment: Readonly<Record<string, string>>;
  readonly executable: string;
  readonly signal: AbortSignal;
}

export interface ClaudeAuthenticationProcess {
  readonly child: { readonly stdin: NodeJS.WritableStream };
  readonly exited: Promise<{
    readonly code: number | null;
    readonly signal: NodeJS.Signals | null;
  }>;
  readonly stdout: AsyncIterable<Buffer>;
  readonly stderr: AsyncIterable<Buffer>;
  terminate(graceMs?: number): Promise<void>;
}

interface PendingApproval {
  readonly abort: () => void;
  readonly responses: ReadonlyMap<string, PermissionResult>;
  readonly resolve: (result: PermissionResult) => void;
  readonly type: "approval";
}

interface PendingInput {
  readonly abort: () => void;
  readonly input: Readonly<Record<string, unknown>>;
  readonly questions: readonly ParsedQuestion[];
  readonly resolve: (result: PermissionResult) => void;
  readonly type: "input";
}

interface PendingElicitationChoice {
  readonly abort: () => void;
  readonly responses: ReadonlyMap<
    string,
    { readonly result: ElicitationResult; readonly rememberKey?: string }
  >;
  readonly resolve: (result: ElicitationResult) => void;
  readonly type: "elicitation-choice";
}

interface ParsedElicitationField {
  readonly id: string;
  readonly propertyName: string;
  readonly kind: "string" | "boolean" | "number" | "integer" | "string-array";
  readonly required: boolean;
  readonly field: RequestFormField;
}

interface PendingElicitationForm {
  readonly abort: () => void;
  readonly fields: readonly ParsedElicitationField[];
  readonly resolve: (result: ElicitationResult) => void;
  readonly type: "elicitation-form";
}

interface PendingUserDialog {
  readonly abort: () => void;
  readonly questions: readonly ParsedQuestion[];
  readonly resolve: (result: UserDialogResult) => void;
  readonly type: "user-dialog";
}

type PendingProviderRequest =
  | PendingApproval
  | PendingInput
  | PendingElicitationChoice
  | PendingElicitationForm
  | PendingUserDialog;

interface ParsedQuestion {
  readonly id: string;
  readonly providerPrompt: string;
  readonly question: RequestFormField;
}

interface LiveQuery {
  query: ClaudeQueryHandle;
  input: ClaudeTurnInput;
  abort: AbortController;
  selection: ModelSelection;
  permissionMode: PermissionMode;
  executableRealpath: string | undefined;
  readonly emittedMessageUuids: Set<string>;
  transcriptPath: string | undefined;
  child?: SupervisedProcess | undefined;
  stderrCollector?: StderrTailCollector | undefined;
  readonly readerDone: Deferred<void>;
  closing?: Promise<void>;
  superseded?: boolean;
  /** Whether this process reached Opensteer's own tools, once it is known. */
  tools?: "reached" | "missing";
}

interface QueuedNotice {
  readonly event: string;
  readonly message: string;
  readonly fields?: Readonly<Record<string, string | number | boolean | null>>;
}

/**
 * A root text or thinking block while Claude streams it. Claude restates each
 * finished block as an `assistant` message, which can come before or after the
 * block's `content_block_stop`; `restated` records that it already has.
 */
interface StreamContentBlock {
  readonly kind: "text" | "thinking";
  readonly blockId: string;
  text: string;
  restated: boolean;
}

type TaskFrame = SDKTaskNotificationMessage | SDKTaskProgressMessage;

interface PendingTaskFrames {
  readonly frames: Set<TaskFrame>;
  latestProgress?: SDKTaskProgressMessage;
}

/** A root tool call that has not returned. */
interface OpenToolCall {
  readonly name: string;
  /** The API message that made it, with every other call of the same message. */
  readonly messageId: string | undefined;
  /** Whether it runs in the background; undefined until its arguments are complete. */
  background: boolean | undefined;
}

/** What is known of a background command, for when it stays behind. */
interface BackgroundCommand {
  readonly callId?: string;
  readonly kind: "command" | "monitor";
  readonly label?: string;
}

interface ActiveTurn {
  lastAssistantUuid?: string;
  readonly abortController: AbortController;
  /** Live background tasks, by task id: the roster Claude replaces on every change. */
  readonly background: Set<string>;
  readonly backgroundSeen: Set<string>;
  readonly finishedBackgroundCommands: Set<string>;
  readonly commands: Map<string, BackgroundCommand>;
  /** The root's calls of the Monitor tool: their tasks look like any other command. */
  readonly monitorCalls: Set<string>;
  backgroundHoldsCompletion?: boolean;
  readonly retry: ProviderRetryTracker;
  /** Ends the Run once a woken turn did not come. */
  endTimer?: NodeJS.Timeout;
  /** Between turns: the engine answered and only background work may still run. */
  idle: boolean;
  /** A finished task's notification may still wake a turn. */
  wakePending: boolean;
  /** Every `shouldQuery: true` client UUID pushed in this turn (initial + steered). */
  readonly promptUuids: Set<string>;
  /** Of those, the ones Claude has not said it started reading. */
  readonly unread: Set<string>;
  /**
   * Whether this Run gets the engine's frames. A warm engine may have started
   * a turn by itself; its frames stay held until the Run takes them, in order.
   */
  attached: boolean;
  /** Turns Claude started by itself that this Run took and that have not ended. */
  takenTurns: number;
  /** Commands an earlier Run left behind that this one waits for. */
  readonly awaitedEarlier: Set<string>;
  /** Runs out when a model request has been silent too long. */
  silence?: NodeJS.Timeout;
  /** Whether a loop is moving foreground work aside for an unread message. */
  movingWork: boolean;
  /** Snapshot of messages pushed before query open, enabling clean pre-init retry. */
  readonly initialMessages: SDKUserMessage[];
  /** True when the turn's inputs are trigger/watch/platform task notifications. */
  readonly isTaskNotificationTurn: boolean;
  /**
   * Messages steered into the Run, by client uuid, that no result has yet
   * reported consuming. Claude answers each, folded into the turn under way or
   * as a turn of its own, so the Run is not over while any is outstanding.
   */
  readonly unanswered: Set<string>;
  /**
   * Messages sent as context for the next one (`shouldQuery: false`). Claude
   * runs each as a command of its own and answers it at once with an empty
   * result, which is not a reply.
   */
  readonly contextOnly: Set<string>;
  /** The last result said more of the person's sends wait to run as turns. */
  queuedTurns: boolean;
  /** What the Run consumed, as of its latest turn; stated once, when it ends. */
  readonly contextMeasurement: ClaudeContextMeasurement;
  readonly compactionReason: "manual" | "automatic" | "idle" | "before-send";
  readonly maintenance: boolean;
  /** Claude reported a failed compaction, even if the command's own result says success. */
  compactionFailed?: boolean;
  usage?: RunUsage;
  usageBaseline?: ClaudeRunningCount | undefined;
  usageBaselineKnown?: boolean;
  transportError?: unknown;
  /** Each subagent's id, as Claude names it to `canUseTool`, mapped to the call that started it. */
  readonly agentCalls: Map<string, string>;
  readonly knownNodes: Set<string>;
  readonly knownTasks: Set<string>;
  readonly pendingChildFrames: Map<string, SDKMessage[]>;
  bufferedChildStreamEvents: number;
  readonly pendingTaskFrames: Map<string, PendingTaskFrames>;
  readonly pendingParents: Map<string, string>;
  readonly attributionListeners: Set<() => void>;
  readonly childItems: Set<string>;
  readonly childOpenTools: Map<string, ExecutionNodeId>;
  readonly childStreamText: Map<string, string>;
  readonly workflowTasks: Map<string, string>;
  readonly workflows: ClaudeWorkflowNodes;
  /** A subagent's own tool calls, mapped to the call that started that subagent. */
  readonly childToolCalls: Map<string, string>;
  readonly completion: Deferred<void>;
  stopping?: Promise<void>;
  /** This turn's subagents, keyed by the Agent call that started each. */
  readonly nodes: SubagentNodes;
  readonly environment: Readonly<Record<string, string>>;
  input: ClaudeTurnInput;
  readonly stderr: BoundedTextCollector;
  stderrCollector?: StderrTailCollector | undefined;
  readonly pendingNotices: QueuedNotice[];
  conversationNotFoundDetected?: boolean;
  rootRefusalDetected?: boolean;
  interrupted: boolean;
  readonly requestedBy: UserId;
  readonly runId: HarnessRunInput["runId"];
  readonly onWorking?: () => void;
  query?: ClaudeQueryHandle;
  sawInit: boolean;
  started: boolean;
  terminal: boolean;
  startupTimedOut: boolean;
}

interface ClaudeSkillPlugin {
  /** One synthetic plugin per namespace, each loaded as a session plugin. */
  readonly paths: readonly string[];
  /**
   * A directory whose `.claude/skills` holds the loose skills. Claude Code
   * loads the skills of every added directory under their bare names, beside
   * the person's own.
   */
  readonly looseRoot?: string;
}

/**
 * Moves the SDK's inline `--mcp-config` document, which carries the tool
 * endpoints' secret, into a private file the flag names instead: any user can
 * read a process's arguments, but only its owner can read that file.
 *
 * The document also names the in-process server. Claude Code ranks a
 * same-named server from the person's settings above an SDK server handed over
 * at initialize, but ranks `--mcp-config` above both, so Opensteer's own
 * servers win by name while every other server of the person's is untouched.
 */
function privateMcpConfig(
  args: readonly string[],
  directory: string,
  prepared?: string,
): { readonly args: string[]; readonly remove: () => void } {
  const at = args.indexOf("--mcp-config");
  const inline = at < 0 ? undefined : args[at + 1];
  if (inline === undefined || !inline.trimStart().startsWith("{")) {
    return { args: [...args], remove: () => undefined };
  }
  const document = JSON.parse(inline) as { mcpServers?: Record<string, unknown> };
  document.mcpServers = {
    ...document.mcpServers,
    [localMcpServerName]: { name: localMcpServerName, type: "sdk" },
  };
  const path = prepared ?? join(directory, `mcp-config-${randomUUID()}.json`);
  const fd = openSync(
    path,
    prepared ? constants.O_WRONLY | constants.O_TRUNC | noFollowFlag() : "wx",
    0o600,
  );
  try {
    writeFileSync(fd, JSON.stringify(document));
  } finally {
    closeSync(fd);
  }
  return {
    args: [...args.slice(0, at + 1), path, ...args.slice(at + 2)],
    remove: () => rmSync(path, { force: true }),
  };
}

/**
 * Lays out the Thread's selected skills the way Claude Code discovers them,
 * in addition to the person's own: each namespace as a synthetic plugin, whose
 * skills Claude names `namespace:skill`, and the loose skills in a directory
 * added to the session, under their bare names. Claude retains skill paths
 * across Runs of a provider session, so the layout is rebuilt in place inside
 * the deterministic per-Thread directory the Runner supplies.
 */
async function synthesizeSkillPlugin(
  context: Pick<HarnessSessionContext, "skills" | "threadStateDirectory">,
): Promise<ClaudeSkillPlugin | undefined> {
  const selected = context.skills?.skills ?? [];
  if (selected.length === 0) return undefined;
  const root = join(context.threadStateDirectory, "claude-plugin");
  await rm(root, { force: true, recursive: true });
  const paths: string[] = [];
  let looseRoot: string | undefined;
  for (const namespace of new Set(selected.map((skill) => skill.plugin))) {
    if (namespace === null) {
      looseRoot = join(root, "loose");
      await mkdir(join(looseRoot, ".claude", "skills"), { recursive: true, mode: 0o700 });
      for (const skill of selected.filter((skill) => skill.plugin === null)) {
        await linkDirectory(skill.path, join(looseRoot, ".claude", "skills", skill.localName));
      }
      continue;
    }
    const path = join(root, namespace);
    await mkdir(join(path, ".claude-plugin"), { mode: 0o700, recursive: true });
    await writeFile(
      join(path, ".claude-plugin", "plugin.json"),
      JSON.stringify({ name: namespace, version: "1.0.0" }),
      { mode: 0o600 },
    );
    await mkdir(join(path, "skills"), { mode: 0o700 });
    for (const skill of selected.filter((skill) => skill.plugin === namespace)) {
      await linkDirectory(skill.path, join(path, "skills", skill.localName));
    }
    paths.push(await realpath(path));
  }
  return { paths, ...(looseRoot ? { looseRoot } : {}) };
}

/** Every Claude adapter runs with the same provider capabilities. */
const claudeHarnessCapabilities: HarnessCapabilities = Object.freeze({
  approvals: true,
  attachments: true,
  messageAttachments: {
    nativeImages: {
      maxBytes: attachmentMaxBytes,
      maxPixels: attachmentImageMaxPixels,
      mediaTypes: attachmentNativeImageMediaTypes,
      steering: true,
    },
  },
  interruption: true,
  subagentStop: true,
  longRequestHold: true,
  // The Claude Agent SDK renders an MCP image content block to the model.
  mcpImageContent: true,
  resume: true,
  steering: true,
  toolCalls: true,
  userInput: true,
  warmReuse: true,
  warmSelection: { model: true, options: ["effort", "fast", "ultracode", "context"] },
});

export const claudeAgentSdk: ClaudeAgentSdk = {
  forkSession: anthropicForkSession,
  getSessionMessages: (sessionId, options) => anthropicGetSessionMessages(sessionId, options),
  inspectModels: inspectClaudeModels,
  mcpServers: openClaudeMcpServers,
  query: (parameters) => withoutClaudeCanUseToolShadowedWarning(() => anthropicQuery(parameters)),
  resolveSettings: (options) => anthropicResolveSettings(options),
  startup: (parameters) => anthropicStartup(parameters),
  twoPhaseMcpRegistration: true,
};

function spawnClaudeAuthenticationProcess(
  options: ClaudeAuthenticationProcessOptions,
): ClaudeAuthenticationProcess {
  const supervised = spawnSupervised({
    args: options.executable.endsWith(".js") ? [options.executable, ...options.args] : options.args,
    cwd: options.cwd,
    environment: options.environment,
    executable: options.executable.endsWith(".js")
      ? (options.nodeExecutable ?? process.execPath)
      : options.executable,
    maxOutputBytes: claudeAuthenticationOutputLimit,
    signal: options.signal,
  });
  if (!supervised.child.stdin) throw new Error("Claude authentication stdin is unavailable");
  return { ...supervised, child: { stdin: supervised.child.stdin } };
}

/** On the command line, where every supported Claude Code reads them; a later SDK changes its default. */
const claudeSettingsDelivery = "argv" satisfies Options["settingsDelivery"];

/** A start of Claude that reads the account and runs nothing, under none of the person's settings. */
const claudeInspectionOptions = {
  disallowedTools: [...claudeDelegationTools],
  managedSettings: claudeUtilityManagedSettings,
  settings: { disableAllHooks: true },
  settingsDelivery: claudeSettingsDelivery,
  permissionMode: "default",
  persistSession: false,
  settingSources: [],
  strictMcpConfig: true,
  tools: [],
} satisfies Options;

/**
 * The start that reads the account also reads the person's own commands and
 * skills, and the settings a Run reads can point Claude Code at another
 * service or name its models. So unlike the other utility starts it loads
 * their settings and plugins. Hooks, servers and connectors still stay off.
 */
const claudeAccountInspectionOptions = {
  ...claudeInspectionOptions,
  managedSettings: { ...claudeUtilityManagedSettings, disableBundledSkills: false },
  settingSources: ["user", "project", "local"],
} satisfies Options;
/** The start that lists the person's MCP servers loads what a Run would, connectors included. */
const claudeMcpServerOptions = {
  ...claudeInspectionOptions,
  managedSettings: { ...claudeUtilityManagedSettings, disableClaudeAiConnectors: false },
  settingSources: ["user", "project", "local"],
  strictMcpConfig: false,
} satisfies Options;
const claudeMcpServerEnvironment = {
  ...claudeUtilityEnvironment,
  CLAUDE_CODE_AUTO_CONNECT_IDE: "0",
  ENABLE_CLAUDEAI_MCP_SERVERS: undefined,
};
const claudeAccountInspectionEnvironment = {
  ...claudeUtilityEnvironment,
  CLAUDE_CODE_AUTO_CONNECT_IDE: "0",
  CLAUDE_CODE_DISABLE_BUNDLED_SKILLS: undefined,
  CLAUDE_CODE_DISABLE_WORKFLOWS: undefined,
};

async function inspectClaudeModels(
  options: Options,
  initializeTimeoutMs: number,
  signal: AbortSignal,
  hold?: ClaudeStartHold,
): Promise<ClaudeInspection> {
  const warm = await anthropicStartup({ initializeTimeoutMs, options });
  hold?.initialized();
  const promptAbort = new AbortController();
  const abort = () => promptAbort.abort(signal.reason);
  if (signal.aborted) abort();
  else signal.addEventListener("abort", abort, { once: true });
  let query: ReturnType<typeof warm.query> | undefined;
  try {
    query = warm.query(pendingClaudePrompt(promptAbort.signal));
    const live = query;
    const [models, account, commands, skills, planUsage] = await Promise.all([
      live.supportedModels(),
      live.accountInfo(),
      live.supportedCommands().catch(() => []),
      live
        .reloadSkills()
        .then((reloaded) => reloaded.skills)
        .catch(() => []),
      readClaudePlanUsage(live),
    ]);
    return {
      account,
      commands: claudeCommandCatalog(commands, new Set(skills.map((skill) => skill.name))),
      models,
      ...(planUsage ? { planUsage } : {}),
    };
  } finally {
    const close = () => {
      signal.removeEventListener("abort", abort);
      promptAbort.abort(new Error("Claude inspection completed"));
      query?.close();
      warm.close();
    };
    if (hold) void hold.over().then(close);
    else close();
  }
}

/** The SDK has this control; its types leave it out. */
interface ClaudeMcpSignInControl {
  mcpAuthenticate(name: string): Promise<{ readonly authUrl?: string } | undefined>;
}

async function openClaudeMcpServers(
  options: Options,
  initializeTimeoutMs: number,
): Promise<ClaudeMcpServerControl> {
  const warm = await anthropicStartup({ initializeTimeoutMs, options });
  const prompt = new AbortController();
  const live = warm.query(pendingClaudePrompt(prompt.signal));
  const signIn = live as unknown as ClaudeMcpSignInControl;
  return {
    authenticate: async (name) => (await signIn.mcpAuthenticate(name))?.authUrl,
    close: () => {
      prompt.abort(new Error("Claude's MCP servers are no longer needed"));
      live.close();
      warm.close();
    },
    status: () => live.mcpServerStatus(),
  };
}

/** An observation, never a precondition: a slow or missing answer reads as no usage. */
async function readClaudePlanUsage(
  query: ReturnType<typeof anthropicQuery>,
): Promise<ClaudePlanUsage | undefined> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      // Without `skipBehaviors` it first scans every transcript of the last week.
      query.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }),
      new Promise<undefined>((resolveTimer) => {
        timer = setTimeout(() => resolveTimer(undefined), claudePlanUsageTimeoutMs);
      }),
    ]);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

/** Claude adds these to every other settings source's, and starts none of them. */
function deniedClaudeMcpServers(names: readonly string[] = []) {
  return names.length > 0 ? { deniedMcpServers: names.map((serverName) => ({ serverName })) } : {};
}

async function* pendingClaudePrompt(signal: AbortSignal): AsyncGenerator<never> {
  if (signal.aborted) return;
  await new Promise<void>((resolve) => {
    signal.addEventListener("abort", () => resolve(), { once: true });
  });
  yield* [] as never[];
}

const claudeAuthenticationTimeoutMs = 10 * 60_000;
const claudeAuthenticationOutputLimit = 256 * 1_024;
const claudeAuthenticationTailChars = 4 * 1_024;
const claudeAuthenticationDetailChars = 400;
const claudeAuthenticationDetailBytes = 500;

async function authenticateClaudeHarness(
  config: ClaudeHarnessConfig,
  context: HarnessAuthenticationContext,
  dependencies: ClaudeHarnessDependencies,
  methodId: "claude-subscription" | "claude-console" | "claude-sso" = "claude-subscription",
): Promise<HarnessAuthenticationStart> {
  if (config.provider !== "anthropic") {
    throw new OpensteerError({
      code: "conflict",
      message: "Claude subscription sign in is unavailable for cloud-provider profiles",
    });
  }
  if (context.signal.aborted) throw context.signal.reason ?? new Error("Claude sign-in canceled");
  const lifetime = new AbortController();
  const environment = await claudeAuthenticationEnvironment(
    context.environment,
    context.providerState,
  );
  // Cancelling before the flow is pending still throws to the caller; once it
  // is pending the same signal must settle the pending result as a cancel.
  let cancelSignIn = () => void process.terminate().catch(() => undefined);
  const abort = () => cancelSignIn();
  const loginArgs =
    methodId === "claude-console"
      ? ["auth", "login", "--console"]
      : methodId === "claude-sso"
        ? ["auth", "login", "--sso"]
        : ["auth", "login"];
  const process = (dependencies.spawnAuthenticationProcess ?? spawnClaudeAuthenticationProcess)({
    args: loginArgs,
    cwd: context.workingDirectory,
    environment,
    ...(dependencies.nodeExecutable ? { nodeExecutable: dependencies.nodeExecutable } : {}),
    executable: dependencies.executable,
    signal: lifetime.signal,
  });
  context.signal.addEventListener("abort", abort, { once: true });
  const { completed, failure, url } = readClaudeAuthenticationOutput(process, environment);
  let authorization: ClaudeAuthorizationOutcome;
  try {
    authorization = await waitForClaudeAuthorizationUrl(url, completed, failure, context.signal);
  } catch (error) {
    context.signal.removeEventListener("abort", abort);
    await process.terminate().catch(() => undefined);
    throw error;
  }
  if (authorization.kind === "ready") {
    context.signal.removeEventListener("abort", abort);
    await removeClaudeProfileApiKey(context.providerState);
    return { status: "ready" };
  }
  let settled = false;
  let resolveResult!: (result: HarnessAuthenticationResult) => void;
  const result = new Promise<HarnessAuthenticationResult>((resolve) => {
    resolveResult = resolve;
  });
  let authenticationTimer: NodeJS.Timeout | undefined;
  const finish = async (outcome: HarnessAuthenticationResult, terminate = false) => {
    if (settled) {
      await result;
      return;
    }
    settled = true;
    if (authenticationTimer) clearTimeout(authenticationTimer);
    context.signal.removeEventListener("abort", abort);
    lifetime.abort(new Error("Claude authentication finished"));
    if (terminate) await process.terminate().catch(() => undefined);
    // Claim completion before writing. A concurrent cancellation must not
    // return while the previous profile key could still be removed.
    if (outcome.status === "ready") {
      try {
        await removeClaudeProfileApiKey(context.providerState);
      } catch {
        resolveResult({
          detail: "Claude signed in but could not remove the stored Anthropic API key",
          status: "failed",
        });
        return;
      }
    }
    resolveResult(outcome);
  };
  authenticationTimer = setTimeout(
    () => void finish({ detail: "Claude sign-in timed out", status: "failed" }, true),
    claudeAuthenticationTimeoutMs,
  );
  authenticationTimer.unref?.();
  cancelSignIn = () =>
    void finish({ detail: "Claude sign-in was canceled", status: "failed" }, true);
  process.child.stdin.on(
    "error",
    (error: Error) =>
      void finish(
        {
          detail: clipUtf8(
            `Claude sign-in could not send input: ${error.message}`,
            claudeAuthenticationDetailBytes,
          ),
          status: "failed",
        },
        true,
      ),
  );
  void completed.then(
    async (exit) => {
      if (exit.code === 0) await finish({ status: "ready" });
      else
        await finish({
          detail: failure(exit),
          status: "failed",
        });
    },
    async () => {
      await finish({ detail: "Claude sign-in process failed", status: "failed" });
    },
  );
  return {
    cancel: async () => finish({ detail: "Claude sign-in was canceled", status: "failed" }, true),
    challenge: {
      authorizationUrl: authorization.url,
      inputPrompt: "Paste code here if prompted",
      kind: "browser-code",
    },
    result,
    status: "pending",
    submit: async (value: string) => {
      if (settled)
        throw new OpensteerError({
          code: "conflict",
          message: "Claude sign-in is no longer pending",
        });
      const code = value.trim();
      if (code.length === 0 || code.length > 2_048) {
        throw new OpensteerError({
          code: "bad_request",
          message: "Enter the Claude one-time code",
        });
      }
      process.child.stdin.write(code + "\n", (error) => {
        if (!error) return;
        void finish(
          {
            detail: clipUtf8(
              `Claude sign-in could not receive the one-time code: ${error.message}`,
              claudeAuthenticationDetailBytes,
            ),
            status: "failed",
          },
          true,
        );
      });
    },
  };
}

function authenticateClaudeApiKey(
  config: ClaudeHarnessConfig,
  context: HarnessAuthenticationContext,
): HarnessAuthenticationStart {
  if (
    config.provider !== "anthropic" &&
    config.provider !== "anthropic-compatible" &&
    config.provider !== "foundry"
  ) {
    throw new OpensteerError({
      code: "conflict",
      message: "API keys cannot be used with this Claude cloud-provider route",
    });
  }
  if (context.providerState.kind !== "isolated") {
    throw new OpensteerError({
      code: "conflict",
      message: "Add a private Claude profile to store an API key",
    });
  }
  const inputLabel =
    config.provider === "foundry"
      ? "Azure AI Foundry API key"
      : config.provider === "anthropic-compatible"
        ? "Gateway API key"
        : "Anthropic API key";
  return secretInputAuthentication({
    cancelledDetail: "Claude API-key setup was canceled",
    engineLabel: "Claude",
    inputLabel,
    ...(config.provider === "anthropic" ? { inputPlaceholder: "sk-ant-…" } : {}),
    maximumLength: claudeProfileApiKeyMaxLength,
    requiredMessage: `${inputLabel} is required`,
    signal: context.signal,
    store: async (apiKey) => {
      await claudeProfileApiKey(context.providerState).write(apiKey);
    },
    storeFailedDetail: "Claude could not store the API key",
  });
}

async function claudeAuthenticationEnvironment(
  supplied: Readonly<Record<string, string>>,
  providerState: HarnessProviderState,
): Promise<Record<string, string>> {
  const environment = await claudeProviderEnvironment(supplied, "anthropic", providerState);
  // The driver's own sign-in and sign-out subprocesses are the only Claude
  // processes allowed to run these commands; every model-executed session keeps
  // them disabled through buildClaudeEnvironment.
  for (const key of [
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "CLAUDE_CODE_OAUTH_REFRESH_TOKEN",
    "DISABLE_LOGIN_COMMAND",
    "DISABLE_LOGOUT_COMMAND",
  ]) {
    delete environment[key];
  }
  return Object.fromEntries(
    Object.entries(environment).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  );
}

type ClaudeAuthorizationOutcome =
  { readonly kind: "ready" } | { readonly kind: "url"; readonly url: string };

function readClaudeAuthenticationOutput(
  process: ClaudeAuthenticationProcess,
  environment: Readonly<Record<string, string>>,
) {
  const tail = new BoundedTextTail(claudeAuthenticationTailChars);
  const failure = (exit: Awaited<ClaudeAuthenticationProcess["exited"]>) =>
    claudeSignInFailureDetail(exit, tail, environment);
  let buffered = "";
  let resolved = false;
  let resolveUrl!: (outcome: ClaudeAuthorizationOutcome) => void;
  let rejectUrl!: (error: unknown) => void;
  const url = new Promise<ClaudeAuthorizationOutcome>((resolve, reject) => {
    resolveUrl = resolve;
    rejectUrl = reject;
  });
  // The process supervisor bounds retained output, so the stream keeps draining
  // here and a breach surfaces as a stream error instead of stalling the CLI.
  const consume = async (stream: AsyncIterable<Buffer>) => {
    try {
      for await (const chunk of stream) {
        const text = chunk.toString("utf8");
        tail.append(text);
        if (resolved) continue;
        buffered = `${buffered}${text}`;
        const match = buffered.match(/https:\/\/[^\s<>"']+/u);
        if (match) {
          resolved = true;
          resolveUrl({ kind: "url", url: match[0].replace(/[.,;]+$/u, "") });
          buffered = "";
        }
      }
    } catch (error) {
      rejectUrl(error);
    }
  };
  void consume(process.stdout);
  void consume(process.stderr);
  return { completed: process.exited, failure, url };
}

async function waitForClaudeAuthorizationUrl(
  url: Promise<ClaudeAuthorizationOutcome>,
  completed: ClaudeAuthenticationProcess["exited"],
  failure: (exit: Awaited<ClaudeAuthenticationProcess["exited"]>) => string,
  signal: AbortSignal,
): Promise<ClaudeAuthorizationOutcome> {
  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new OpensteerError({ code: "timeout", message: "Claude sign-in timed out" })),
      claudeAuthenticationTimeoutMs,
    );
    timer.unref?.();
  });
  const abort = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason ?? new Error("Claude sign-in canceled"));
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
  const exited = completed.then((exit): ClaudeAuthorizationOutcome => {
    // An already signed-in CLI, or one that completed through its localhost
    // callback, exits successfully without ever printing a browser URL.
    if (exit.code === 0) return { kind: "ready" };
    throw new OpensteerError({
      code: "harness_error",
      message: failure(exit),
    });
  });
  void exited.catch(() => undefined);
  try {
    return await Promise.race([url, timeout, abort, exited]);
  } finally {
    if (timer) clearTimeout(timer);
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

/**
 * Reports why the official CLI refused the sign-in. The retained output tail is
 * redacted, and only its most recent characters survive because a protocol
 * authentication detail is capped well below the retained window.
 */
function claudeSignInFailureDetail(
  exit: Awaited<ClaudeAuthenticationProcess["exited"]>,
  tail: BoundedTextTail,
  environment: Readonly<Record<string, string>>,
): string {
  const base = `Claude sign-in failed (exit ${exit.code ?? "unknown"})`;
  const output = sanitizeErrorMessage(
    tail.value(),
    environment,
    claudeAuthenticationTailChars,
  ).trim();
  if (output.length === 0) return base;
  return clipUtf8(
    `${base}: ${output.slice(-claudeAuthenticationDetailChars)}`,
    claudeAuthenticationDetailBytes,
  );
}

/**
 * Simultaneous isolated Claude subscription accounts on macOS are gated
 * behind a Keychain qualification that has not been performed. Settings must be able to say so before the person picks the
 * source, not only once they have clicked Add.
 */
const anthropicSourceDetail =
  process.platform === "darwin"
    ? "A Claude subscription or an Anthropic API key. On a Mac, a second Claude account can only use an API key."
    : "A Claude subscription or an Anthropic API key.";

const claudeSources: readonly HarnessSourceDescriptor[] = [
  {
    detail: anthropicSourceDetail,
    fields: [],
    kind: "first-party",
    label: "Anthropic",
    quota: "windows",
    sourceId: "anthropic",
    stateKinds: ["ambient", "isolated"],
  },
  {
    detail: "Route Claude Code through an Anthropic-compatible gateway or corporate proxy.",
    fields: [
      {
        detail: "Base URL set as ANTHROPIC_BASE_URL for this account.",
        id: "baseUrl",
        kind: "url",
        label: "Gateway URL",
        placeholder: "https://gateway.example.com",
        required: true,
      },
    ],
    kind: "compatible-endpoint",
    label: "Anthropic-compatible gateway",
    quota: "none",
    sourceId: "anthropic-compatible",
    stateKinds: ["isolated"],
  },
  {
    detail: "Signed in through this computer's AWS credentials.",
    fields: [
      {
        id: "awsRegion",
        kind: "text",
        label: "AWS region",
        placeholder: "us-east-1",
        required: false,
      },
      {
        id: "awsProfile",
        kind: "text",
        label: "AWS profile",
        placeholder: "default",
        required: false,
      },
      {
        id: "baseUrl",
        kind: "url",
        label: "Bedrock endpoint URL",
        placeholder: "https://bedrock-runtime.us-east-1.amazonaws.com",
        required: false,
      },
    ],
    kind: "cloud-identity",
    label: "Amazon Bedrock",
    quota: "none",
    sourceId: "bedrock",
    stateKinds: ["ambient", "isolated"],
  },
  {
    detail: "Signed in through this computer's Google Cloud credentials.",
    fields: [
      {
        id: "gcpProject",
        kind: "text",
        label: "Google Cloud project ID",
        placeholder: "my-gcp-project",
        required: false,
      },
      {
        id: "gcpRegion",
        kind: "text",
        label: "Vertex AI region",
        placeholder: "global",
        required: false,
      },
    ],
    kind: "cloud-identity",
    label: "Google Vertex AI",
    quota: "none",
    sourceId: "vertex",
    stateKinds: ["ambient", "isolated"],
  },
  {
    detail: "Signed in through this computer's Azure credentials or a Foundry API key.",
    fields: [
      {
        id: "foundryResource",
        kind: "text",
        label: "Foundry resource name",
        placeholder: "my-foundry-resource",
        required: false,
      },
      {
        id: "baseUrl",
        kind: "url",
        label: "Foundry base URL",
        placeholder: "https://my-resource.services.ai.azure.com/anthropic",
        required: false,
      },
    ],
    kind: "cloud-identity",
    label: "Azure AI Foundry",
    quota: "none",
    sourceId: "foundry",
    stateKinds: ["ambient", "isolated"],
  },
] as const satisfies readonly HarnessSourceDescriptor[];

/**
 * The route Claude Code takes for one account. It follows from the source the
 * account was added for and from nothing else: a stored `provider` that
 * disagreed with the source would route a Run past the credentials the person
 * actually connected.
 */
function claudeProviderForSource(sourceId: string): ClaudeHarnessConfig["provider"] {
  switch (sourceId) {
    case "anthropic":
      return "anthropic";
    case "anthropic-compatible":
      return "anthropic-compatible";
    case "bedrock":
      return "bedrock";
    case "vertex":
      return "vertex";
    case "foundry":
      return "foundry";
    default:
      throw new OpensteerError({
        code: "bad_request",
        message: `Claude Code cannot drive the source ${sourceId}`,
      });
  }
}

/** One place derives the route, so no caller can read a stale stored `provider`. */
function claudeConfigForSource(config: unknown, sourceId: string): ClaudeHarnessConfig {
  return {
    ...ClaudeHarnessConfigSchema.parse(config),
    provider: claudeProviderForSource(sourceId),
  };
}

/** What a cloud route needs from the computer when it reports no models. */
const cloudIdentityDetails: Readonly<Record<string, string>> = {
  bedrock: "No AWS credentials for Amazon Bedrock are available on this computer",
  foundry: "No Azure credentials for Azure AI Foundry are available on this computer",
  vertex: "No Google Cloud credentials for Vertex AI are available on this computer",
};

/**
 * A cloud route's sign-in is the computer's own credential chain, and a
 * missing one surfaces as a failed startup rather than as a signed-out
 * account. Reporting that as an inspection error would put a stack trace where
 * "sign in to AWS" belongs, so the failure becomes a missing cloud identity —
 * for Anthropic, where a real sign-in exists, the error still stands.
 */
async function inspectCloudTolerantly(
  provider: ClaudeHarnessConfig["provider"],
  signal: AbortSignal,
  inspect: () => Promise<ClaudeInspection>,
): Promise<ClaudeInspection | undefined> {
  if (provider === "anthropic" || provider === "anthropic-compatible") return inspect();
  try {
    return await inspect();
  } catch (error) {
    // A cancelled inspection observed nothing about the computer's credential
    // chain, so it must not answer as a missing cloud identity: that would ask
    // a person to sign in to a cloud they may well be signed in to already.
    if (signal.aborted) throw error;
    return undefined;
  }
}

function claudeCloudIdentityRequired(
  provider: ClaudeHarnessConfig["provider"],
  setupMethods: readonly HarnessSetupMethod[] = [],
): HarnessInspectionResult {
  return {
    connections: [
      {
        authKind: "cloud-identity",
        connectionSlot: "primary",
        label: "Claude Code",
        status: "authentication-required",
      },
    ],
    detail:
      cloudIdentityDetails[provider] ??
      "This computer has no cloud credentials for the configured Claude route",
    // The machine's own credentials are the sign-in unless an isolated Foundry
    // profile offers an API key setup method.
    setupMethods,
    status: "authentication-required",
  };
}

export class ClaudeHarnessDriver implements HarnessDriver {
  readonly kind = HarnessIdSchema.parse("claude");
  readonly sources = claudeSources;
  /** `claudeAccessModeConfiguration` translates every one of them explicitly. */
  readonly accessModes = [
    "approval-required",
    "auto-accept-edits",
    "auto",
    "full-access",
  ] as const satisfies readonly ThreadAccessMode[];
  readonly capabilities = claudeHarnessCapabilities;
  readonly configSchema = ClaudeHarnessConfigSchema;
  /** Enterprise cloud & config variables inherited for Claude Code. */
  readonly environmentVariables = [
    "CLAUDE_CONFIG_DIR",
    "CLAUDE_CODE_GIT_BASH_PATH",
    "CLAUDE_CODE_USE_POWERSHELL_TOOL",
    "ANTHROPIC_BASE_URL",
    "AWS_PROFILE",
    "AWS_REGION",
    "AWS_DEFAULT_REGION",
    "ANTHROPIC_BEDROCK_BASE_URL",
    "ANTHROPIC_VERTEX_PROJECT_ID",
    "CLOUD_ML_REGION",
    "GOOGLE_APPLICATION_CREDENTIALS",
    "ANTHROPIC_FOUNDRY_RESOURCE",
    "ANTHROPIC_FOUNDRY_BASE_URL",
    "AZURE_TENANT_ID",
    "AZURE_CLIENT_ID",
  ] as const;
  /**
   * A Claude profile's provider home is its own session store: the CLI keeps
   * conversations beside the credentials that created them, so nothing here can
   * be shared across profiles without moving that state first.
   */
  readonly providerStoreScope: HarnessProviderStoreScope = profileHarnessProviderStoreScope;
  readonly #dependencies: ClaudeHarnessDependencies;

  constructor(dependencies: ClaudeHarnessDependencies) {
    this.#dependencies = dependencies;
  }

  async #runtimeDependencies(environment: NodeJS.ProcessEnv): Promise<ClaudeHarnessDependencies> {
    const inspect = this.#dependencies.inspectExecutable;
    if (!inspect) return this.#dependencies;
    const result = await inspect(this.#dependencies.executable, environment);
    if (result.status !== "available")
      throw new OpensteerError({ code: "not_found", message: result.detail });
    return { ...this.#dependencies, executable: result.executable };
  }

  async authenticate(
    context: HarnessAuthenticationContext,
    selection: HarnessAuthenticationSelection = { methodId: "claude-subscription" },
  ): Promise<HarnessAuthenticationStart> {
    if (selection.connectionSlot && selection.connectionSlot !== "primary") {
      throw new OpensteerError({ code: "bad_request", message: "Unknown Claude connection" });
    }
    const config = claudeConfigForSource(context.config, context.sourceId);
    if (
      selection.methodId === "claude-subscription" ||
      selection.methodId === "claude-console" ||
      selection.methodId === "claude-sso"
    ) {
      return authenticateClaudeHarness(
        config,
        context,
        await this.#runtimeDependencies(context.environment),
        selection.methodId,
      );
    }
    if (selection.methodId === "claude-api-key") {
      return authenticateClaudeApiKey(config, context);
    }
    throw new OpensteerError({ code: "bad_request", message: "Unknown Claude setup method" });
  }

  readonly mcpServers: HarnessMcpServers = {
    // Its claude.ai connectors belong to the account, whichever home it runs in.
    stateKinds: ["ambient", "isolated"],
    list: async (context, off) => {
      const control = await this.#openMcpServers(context, off);
      try {
        return await listClaudeMcpServers(control, {
          off,
          ownNames: builtInMcpServerNames,
          signal: context.signal,
        });
      } finally {
        control.close();
      }
    },
    signIn: async (context, name) =>
      signInToClaudeMcpServer(await this.#openMcpServers(context), name, context.signal),
  };

  async #openMcpServers(
    context: HarnessInspectionContext,
    off: readonly string[] = [],
  ): Promise<ClaudeMcpServerControl> {
    const { executable, sdk } = await this.#runtimeDependencies(context.environment);
    if (!sdk.mcpServers) {
      throw new OpensteerError({
        code: "conflict",
        message: "This Runner build can't read Claude's MCP servers",
      });
    }
    const config = claudeConfigForSource(context.config, context.sourceId);
    const environment = {
      ...(await claudeProviderEnvironment(context.environment, config, context.providerState)),
      ...claudeMcpServerEnvironment,
    };
    const signInFile =
      config.provider === "anthropic" ? await claudeSignInFile(context) : undefined;
    context.signal.throwIfAborted();
    const hold = signInFile ? await holdClaudeStart(signInFile) : undefined;
    try {
      const control = await sdk.mcpServers(
        {
          ...claudeMcpServerOptions,
          cwd: context.workingDirectory,
          env: environment,
          pathToClaudeCodeExecutable: executable,
          settings: { ...claudeMcpServerOptions.settings, ...deniedClaudeMcpServers(off) },
        },
        hold?.renews ? renewingStartupTimeoutMs : startupTimeoutMs,
      );
      hold?.initialized();
      // Ended while it renews the account's own sign-in, a start would sign the account out.
      return hold ? { ...control, close: () => void hold.over().then(control.close) } : control;
    } catch (error) {
      hold?.failed();
      throw error;
    }
  }

  async logout(
    context: HarnessAuthenticationContext,
    selection: HarnessLogoutSelection = {},
  ): Promise<void> {
    const config = claudeConfigForSource(context.config, context.sourceId);
    if (selection.connectionSlot && selection.connectionSlot !== "primary") {
      throw new OpensteerError({ code: "bad_request", message: "Unknown Claude connection" });
    }
    if (
      (config.provider === "anthropic-compatible" || config.provider === "foundry") &&
      context.providerState.kind === "isolated"
    ) {
      await removeClaudeProfileApiKey(context.providerState);
      return;
    }
    if (config.provider !== "anthropic") {
      throw new OpensteerError({
        code: "conflict",
        message: "Claude subscription sign out is unavailable for cloud-provider profiles",
      });
    }
    await removeClaudeProfileApiKey(context.providerState);
    const dependencies = await this.#runtimeDependencies(context.environment);
    const lifetime = new AbortController();
    const process = (dependencies.spawnAuthenticationProcess ?? spawnClaudeAuthenticationProcess)({
      args: ["auth", "logout"],
      cwd: context.workingDirectory,
      environment: await claudeAuthenticationEnvironment(
        context.environment,
        context.providerState,
      ),
      ...(dependencies.nodeExecutable ? { nodeExecutable: dependencies.nodeExecutable } : {}),
      executable: dependencies.executable,
      signal: lifetime.signal,
    });
    const abort = () => lifetime.abort(context.signal.reason);
    if (context.signal.aborted) abort();
    else context.signal.addEventListener("abort", abort, { once: true });
    try {
      await runHarnessCliLogout({
        engineLabel: "Claude",
        process,
        timeoutMs: claudeAuthenticationTimeoutMs,
      });
    } finally {
      context.signal.removeEventListener("abort", abort);
    }
  }

  async removeProfile(context: HarnessAuthenticationContext): Promise<void> {
    // Removing the Opensteer record never removes ambient provider files: an
    // ambient profile shares the machine's own Claude configuration.
    if (context.providerState.kind !== "isolated") return;
    if (claudeProviderForSource(context.sourceId) === "anthropic") await this.logout(context);
  }

  async inspect(context: HarnessInspectionContext): Promise<HarnessInspectionResult> {
    let dependencies: ClaudeHarnessDependencies;
    try {
      dependencies = await this.#runtimeDependencies(context.environment);
    } catch (error) {
      return {
        status: "unavailable",
        detail: error instanceof Error ? error.message : String(error),
      };
    }
    const config = claudeConfigForSource(context.config, context.sourceId);
    const inspectModels = this.#dependencies.sdk.inspectModels;
    if (!inspectModels) {
      return {
        detail: "Claude model inspection is unavailable in this Runner build",
        status: "unavailable",
      };
    }
    const abortController = new AbortController();
    let hold: ClaudeStartHold | undefined;
    // A start this close to the sign-in's expiry also renews it. Ended before
    // the new one is on disk, it would lose what the provider has already
    // exchanged for the old one and sign the account out.
    const end = (reason: unknown) => {
      if (hold) void hold.over().then(() => abortController.abort(reason));
      else abortController.abort(reason);
    };
    const canceled = Promise.withResolvers<never>();
    canceled.promise.catch(() => undefined);
    const abort = () => {
      end(context.signal.reason);
      canceled.reject(context.signal.reason);
    };
    if (context.signal.aborted) abort();
    else context.signal.addEventListener("abort", abort, { once: true });
    try {
      const environment: Record<string, string | undefined> = {
        ...(await claudeProviderEnvironment(context.environment, config, context.providerState)),
        ...claudeAccountInspectionEnvironment,
      };
      const signInFile =
        config.provider === "anthropic" ? await claudeSignInFile(context) : undefined;
      context.signal.throwIfAborted();
      const held = signInFile ? await holdClaudeStart(signInFile) : undefined;
      hold = held;
      if (config.provider === "anthropic-compatible" && !environment["ANTHROPIC_API_KEY"]) {
        return claudeAuthenticationRequired(config, context.providerState);
      }
      const inspecting = inspectCloudTolerantly(config.provider, context.signal, () =>
        inspectModels(
          {
            abortController,
            cwd: context.workingDirectory,
            ...claudeAccountInspectionOptions,
            env: environment,
            pathToClaudeCodeExecutable: dependencies.executable,
          },
          held?.renews ? renewingStartupTimeoutMs : startupTimeoutMs,
          abortController.signal,
          held,
        ),
      );
      if (held) void inspecting.then(held.initialized, held.failed);
      const inspection = await (held ? Promise.race([inspecting, canceled.promise]) : inspecting);
      if (!inspection) {
        return claudeCloudIdentityRequired(
          config.provider,
          config.provider === "foundry" && context.providerState.kind === "isolated"
            ? claudeSetupMethods(config, context.providerState)
            : [],
        );
      }
      const { account, commands, models, planUsage } = inspection;
      if (config.provider === "anthropic" && !isClaudeAccountAuthenticated(account)) {
        return claudeAuthenticationRequired(config, context.providerState);
      }
      // A cloud route authenticates outside the CLI, so an empty catalog is
      // the only evidence the machine's credentials did not reach the
      // provider.
      if (
        config.provider !== "anthropic" &&
        config.provider !== "anthropic-compatible" &&
        models.length === 0
      ) {
        return claudeCloudIdentityRequired(
          config.provider,
          config.provider === "foundry" && context.providerState.kind === "isolated"
            ? claudeSetupMethods(config, context.providerState)
            : [],
        );
      }
      const descriptors = claudeCatalogModels(models);
      if (descriptors.length === 0) {
        return { detail: "Claude did not report any available models", status: "unavailable" };
      }
      const hasStoredApiKey =
        context.providerState.kind === "isolated" &&
        (await claudeProfileApiKey(context.providerState).read()) !== undefined;
      const connection = claudeConnectionSummary(account, config.provider, hasStoredApiKey);
      const usage =
        config.provider === "anthropic"
          ? claudePlanUsage(planUsage, descriptors, new Date().toISOString())
          : undefined;
      return {
        ...(commands ? { commands } : {}),
        connections: [usage ? { ...connection, usage } : connection],
        detail: "Claude Code is signed in and ready",
        models: descriptors,
        firstParty: config.provider === "anthropic" && usesAnthropic(inspection),
        lightModel: resolveLightModel(descriptors, claudeLightModels),
        setupMethods: claudeSetupMethods(config, context.providerState),
        workerEligibility: workerEligibility(connection.authKind, { subscription: true }),
        status: "ready",
      };
    } finally {
      context.signal.removeEventListener("abort", abort);
      end(new Error("Claude inspection completed"));
    }
  }

  async create(context: HarnessDriverCreateContext): Promise<HarnessAdapter> {
    const config = claudeConfigForSource(context.config, context.sourceId);
    return new ClaudeHarnessAdapter(context.instanceId, config, this.#dependencies, context.log);
  }
}

function claudeConnectionSummary(
  account: AccountInfo | undefined,
  provider: ClaudeHarnessConfig["provider"],
  hasStoredApiKey = false,
): HarnessObservedConnection {
  const accountLabel = clampConnectionLabel(account?.email ?? account?.organization);
  const authKind = claudeAuthKind(account, provider, hasStoredApiKey);
  const billingLabel = clampConnectionLabel(
    account?.subscriptionType ??
      account?.tokenSource ??
      account?.apiKeySource ??
      account?.apiProvider ??
      (provider === "anthropic" ? undefined : provider),
  );
  return {
    ...(accountLabel ? { accountLabel } : {}),
    ...(authKind ? { authKind } : {}),
    ...(billingLabel ? { billingLabel: titleCase(billingLabel.replaceAll("_", " ")) } : {}),
    connectionSlot: "primary",
    label: "Claude Code",
    ...(provider === "anthropic" ||
    provider === "anthropic-compatible" ||
    (provider === "foundry" && hasStoredApiKey)
      ? { logoutSupported: true }
      : {}),
    status: "connected" as const,
  };
}

/**
 * How the connection is authorised, read from the account rather than from the
 * label the CLI happened to report: a cloud route is the machine's identity
 * (unless backed by an isolated stored API key), a plan is a person's
 * subscription, and a key source is a key.
 */
function claudeAuthKind(
  account: AccountInfo | undefined,
  provider: ClaudeHarnessConfig["provider"],
  hasStoredApiKey = false,
): HarnessObservedConnection["authKind"] {
  if (provider === "anthropic-compatible") return "api-key";
  if (provider === "foundry" && hasStoredApiKey) return "api-key";
  if (provider !== "anthropic") return "cloud-identity";
  if (account?.subscriptionType !== undefined && account.subscriptionType !== "none") {
    return "subscription";
  }
  if (
    claudeCredentialSourcePresent(account?.apiKeySource) ||
    claudeCredentialSourcePresent(account?.tokenSource)
  )
    return "api-key";
  return undefined;
}

const claudeSubscriptionSetupMethods = [
  {
    connectionSlot: "primary",
    detail: "Sign in with your Claude Pro, Max, Team, or Enterprise account.",
    kind: "browser-code",
    label: "Claude account",
    methodId: "claude-subscription",
  },
  {
    connectionSlot: "primary",
    detail: "Sign in through Anthropic Console for API billing.",
    kind: "browser-code",
    label: "Anthropic Console",
    methodId: "claude-console",
  },
  {
    connectionSlot: "primary",
    detail: "Sign in through your organization's Enterprise SSO.",
    kind: "browser-code",
    label: "Enterprise SSO",
    methodId: "claude-sso",
  },
] as const;

const claudeApiKeySetupMethod = {
  connectionSlot: "primary",
  detail: "Store an Anthropic API key in this private Claude profile.",
  inputLabel: "Anthropic API key",
  inputPlaceholder: "sk-ant-…",
  kind: "secret-input",
  label: "Anthropic API key",
  methodId: "claude-api-key",
} as const;

const claudeGatewayApiKeySetupMethod = {
  connectionSlot: "primary",
  detail: "Store the gateway API key in this private Claude profile.",
  inputLabel: "Gateway API key",
  kind: "secret-input",
  label: "Gateway API key",
  methodId: "claude-api-key",
} as const;

const claudeFoundryApiKeySetupMethod = {
  connectionSlot: "primary",
  detail: "Store an Azure AI Foundry API key in this private Claude profile.",
  inputLabel: "Azure AI Foundry API key",
  kind: "secret-input",
  label: "Foundry API key",
  methodId: "claude-api-key",
} as const;

function claudeSetupMethods(
  config: Pick<ClaudeHarnessConfig, "provider">,
  providerState: HarnessProviderState,
): readonly HarnessSetupMethod[] {
  if (config.provider === "anthropic-compatible") {
    return providerState.kind === "isolated" ? [claudeGatewayApiKeySetupMethod] : [];
  }
  if (config.provider === "foundry") {
    return providerState.kind === "isolated" ? [claudeFoundryApiKeySetupMethod] : [];
  }
  if (config.provider !== "anthropic") return [];
  if (providerState.kind !== "isolated") return claudeSubscriptionSetupMethods;
  // The same macOS gate the Anthropic source's detail states up front.
  return process.platform === "darwin"
    ? [claudeApiKeySetupMethod]
    : [...claudeSubscriptionSetupMethods, claudeApiKeySetupMethod];
}

function claudeAuthenticationRequired(
  config: ClaudeHarnessConfig,
  providerState: HarnessProviderState,
): HarnessInspectionResult {
  const setupMethods = claudeSetupMethods(config, providerState);
  return {
    connections: [
      {
        connectionSlot: "primary",
        label: "Claude Code",
        status: "authentication-required",
      },
    ],
    detail:
      config.provider === "anthropic-compatible"
        ? "Enter your gateway API key to connect this Claude account."
        : "Sign in to Claude Code on this Runner before using the Claude engine",
    setupMethods,
    status: "authentication-required",
  };
}

function claudeCredentialSourcePresent(source: string | undefined): boolean {
  return source !== undefined && source.trim() !== "" && source !== "none";
}

/**
 * Claude reports authentication structurally rather than through error prose. A
 * first-party profile that is not signed in carries no account identity and no
 * token source, while Bedrock, Vertex, Foundry, and gateway routes authenticate
 * outside the CLI and report only their `apiProvider`.
 */
function isClaudeAccountAuthenticated(account: AccountInfo | undefined): boolean {
  if (!account) return false;
  if (account.apiProvider !== undefined && account.apiProvider !== "firstParty") return true;
  return (
    account.email !== undefined ||
    account.organization !== undefined ||
    (account.subscriptionType !== undefined && account.subscriptionType !== "none") ||
    claudeCredentialSourcePresent(account.tokenSource) ||
    claudeCredentialSourcePresent(account.apiKeySource)
  );
}

/** True when a Claude `stream_event` carries substantive model output or a new content block. */
function isSubstantiveClaudeStreamEvent(event: unknown): boolean {
  if (!isRecord(event) || typeof event.type !== "string") return false;
  if (event.type === "content_block_delta") {
    const delta = isRecord(event.delta) ? event.delta : undefined;
    if (!delta || typeof delta.type !== "string") return false;
    switch (delta.type) {
      case "text_delta":
        return typeof delta.text === "string" && delta.text.length > 0;
      case "thinking_delta":
        return typeof delta.thinking === "string" && delta.thinking.length > 0;
      case "input_json_delta":
        return typeof delta.partial_json === "string" && delta.partial_json.length > 0;
      default:
        return false;
    }
  }
  if (event.type === "content_block_start") {
    const block = isRecord(event.content_block) ? event.content_block : undefined;
    return block?.type === "text" || block?.type === "thinking" || block?.type === "tool_use";
  }
  return false;
}

class ClaudeHarnessAdapter implements HarnessAdapter {
  readonly capabilities = claudeHarnessCapabilities;
  readonly instanceId: HarnessInstanceId;
  readonly #config: ClaudeHarnessConfig;
  readonly #dependencies: ClaudeHarnessDependencies;
  readonly #log: HarnessLog | undefined;
  readonly #sessions = new HarnessSessionRegistry<ClaudeHarnessSession>("Claude");
  /** What a task was already told about its settings, whichever session said it. */
  readonly #told = new Set<string>();

  constructor(
    instanceId: HarnessInstanceId,
    config: ClaudeHarnessConfig,
    dependencies: ClaudeHarnessDependencies,
    log?: HarnessLog,
  ) {
    this.instanceId = instanceId;
    this.#config = config;
    this.#dependencies = dependencies;
    this.#log = log;
  }

  async workerEngine(context: Pick<HarnessWorkerContext, "environment" | "providerState">) {
    if (this.#config.provider !== "anthropic" || !(await claudeSubscriptionFile(context)))
      return undefined;
    return this.#installedWorkerEngine(context);
  }

  async #installedWorkerEngine({
    environment,
  }: Pick<HarnessWorkerContext, "environment">): Promise<WorkerEngine | undefined> {
    const { executable, inspectExecutable } = this.#dependencies;
    const inspected = await inspectExecutable?.(executable, environment);
    if (inspected && inspected.status !== "available") return undefined;
    return claudeWorkerEngine(this.#dependencies, {
      environment,
      executable: inspected?.executable ?? executable,
      version: inspected?.version,
    });
  }

  async workerLaunch(context: HarnessWorkerContext) {
    if (this.#config.provider !== "anthropic") return undefined;
    if (!context.threadStateDirectory) return undefined;
    const { inspectExecutable, nodeExecutable, sdk } = this.#dependencies;
    const engine = await this.#installedWorkerEngine(context);
    if (!engine) return undefined;
    const { executable } = engine;
    const plan = await claudeWorkerLaunch(context, executable, {
      ...(inspectExecutable ? { inspectExecutable } : {}),
      ...(nodeExecutable ? { nodeExecutable } : {}),
      sdk,
      engine,
      log: this.#log,
    });
    if (!plan) return undefined;
    const skillPlugin = await synthesizeSkillPlugin({
      threadStateDirectory: context.threadStateDirectory,
      skills: context.skills,
    });
    return {
      ...plan,
      ...(executable.endsWith(".js")
        ? { executable: nodeExecutable ?? process.execPath, script: executable }
        : { executable }),
      mcpConfig: join(context.threadStateDirectory, `mcp-config-${randomUUID()}.json`),
      ...(skillPlugin
        ? {
            skillPlugin,
            requiredDirectories: [
              ...(skillPlugin.looseRoot ? [skillPlugin.looseRoot] : []),
              ...skillPlugin.paths,
            ],
            requiredFiles: skillPlugin.paths.map((path) =>
              join(path, ".claude-plugin", "plugin.json"),
            ),
          }
        : {}),
    };
  }

  async generateText({
    context,
    modelSelection,
    prompt,
    signal,
  }: HarnessGenerateTextInput): Promise<HarnessGenerateTextResult> {
    return backgroundTextResult(signal, async () => {
      const environment = await claudeProviderEnvironment(
        context.environment,
        this.#config,
        context.providerState,
      );
      return withBackgroundTextDirectory(context, signal, async (directory) => {
        signal.throwIfAborted();
        const abortController = new AbortController();
        const abort = () => abortController.abort();
        signal.addEventListener("abort", abort, { once: true });
        let child: SupervisedProcess | undefined;
        let stderr: Promise<string> | undefined;
        let query: ClaudeQueryHandle | undefined;
        try {
          const options: Options = {
            abortController,
            cwd: directory,
            env: { ...environment, ...claudeUtilityEnvironment },
            pathToClaudeCodeExecutable: this.#dependencies.executable,
            managedSettings: claudeUtilityManagedSettings,
            settings: { disableAllHooks: true },
            settingsDelivery: claudeSettingsDelivery,
            skills: [],
            plugins: [],
            tools: [],
            mcpServers: {},
            strictMcpConfig: true,
            settingSources: [],
            persistSession: false,
            maxTurns: 1,
            permissionMode: "default",
            title: "Thread title",
            canUseTool: async () => ({
              behavior: "deny",
              message: "Tools are disabled for Thread titles",
            }),
            spawnClaudeCodeProcess: ({ args, command, cwd, env }) => {
              const inherited: Record<string, string> = {};
              for (const [name, value] of Object.entries(env))
                if (value !== undefined) inherited[name] = value;
              child = spawnSupervised({
                ...context.wrapProcessLaunch({
                  executable: command,
                  args,
                  cwd: cwd ?? directory,
                  environment: inherited,
                }),
                maxOutputBytes: 8192,
              });
              stderr = collectStreamText(child.stderr);
              void stderr.catch(() => undefined);
              const stop = () => void child?.terminate(0).catch(() => undefined);
              abortController.signal.addEventListener("abort", stop, { once: true });
              if (abortController.signal.aborted) stop();
              return supervisedSdkProcess(child);
            },
          };
          query = withoutClaudeCanUseToolShadowedWarning(() =>
            this.#dependencies.sdk.query({
              prompt,
              options: {
                ...options,
                model: claudeModel(modelSelection),
                ...claudeEffortOptions(modelSelection.options),
              },
            }),
          );
          let text = "";
          for await (const message of query) {
            signal.throwIfAborted();
            if (message.type === "result") {
              if (message.subtype === "success") text = message.result;
              else {
                throw new Error(message.errors.join(" "));
              }
            }
          }
          return text;
        } finally {
          signal.removeEventListener("abort", abort);
          abortController.abort();
          try {
            query?.close();
          } finally {
            await child?.terminate(0);
            await child?.exited;
            await stderr;
          }
        }
      });
    });
  }

  async startSession(context: HarnessSessionContext): Promise<HarnessSession> {
    this.#sessions.assertOpen();
    assertFreshProviderSessionContext(context);
    const fork = context.nativeFork;
    const sdk = this.#dependencies.sdk;
    // The SDK history API reads the process profile, even when the CLI runs in a private one.
    const home =
      context.providerState.providerHomeDirectory ??
      context.environment.CLAUDE_CONFIG_DIR ??
      (context.environment.HOME && join(context.environment.HOME, ".claude"));
    const local =
      process.env.CLAUDE_CONFIG_DIR ?? (process.env.HOME && join(process.env.HOME, ".claude"));
    if (
      fork &&
      !context.worker &&
      sdk.forkSession &&
      (sdk !== claudeAgentSdk || (home && local && resolve(home) === resolve(local)))
    ) {
      const copy = await sdk
        .forkSession(fork.reference, { dir: context.workspacePath, upToMessageId: fork.turnId })
        .catch(() => null);
      if (copy && copy.sessionId !== fork.reference)
        return this.resumeSession(copy.sessionId, { ...context, initialContext: null });
    }
    // Claude names the conversation, so a fresh session picks a reference this
    // adapter is not already serving before it asks the runtime for one.
    let reference = randomUUID();
    while (this.#sessions.holds(reference)) reference = randomUUID();
    return this.#sessions.open(reference, () => this.#open(reference, context, { type: "start" }));
  }

  async resumeSession(
    providerSessionReference: string,
    context: HarnessSessionContext,
  ): Promise<HarnessSession> {
    this.#sessions.assertOpen();
    const reference = validateProviderSessionReference(providerSessionReference);
    return this.#sessions.open(reference, () =>
      this.#open(reference, context, { providerSessionReference: reference, type: "resume" }),
    );
  }

  async close(): Promise<void> {
    await this.#sessions.close();
  }

  async #open(
    reference: string,
    context: HarnessSessionContext,
    mode: SessionMode,
  ): Promise<ClaudeHarnessSession> {
    let dependencies = this.#dependencies;
    if (context.worker) {
      dependencies = {
        ...dependencies,
        executable: context.worker.script ?? context.worker.executable,
      };
    } else if (dependencies.inspectExecutable) {
      const result = await dependencies.inspectExecutable(
        dependencies.executable,
        context.environment,
      );
      if (result.status !== "available")
        throw new OpensteerError({ code: "not_found", message: result.detail });
      dependencies = { ...dependencies, executable: result.executable };
    }
    return ClaudeHarnessSession.open(
      reference,
      context,
      mode,
      this.#config,
      dependencies,
      (session) => this.#sessions.release(session),
      this.#told,
      this.#log,
    );
  }
}

class ClaudeHarnessSession implements HarnessSession {
  #providerSessionReference: string;
  readonly events: AsyncIterable<HarnessEvent>;
  readonly #config: ClaudeHarnessConfig;
  readonly #log: HarnessLog | undefined;
  readonly #protocolLogger: ProviderProtocolLogger;
  #context: HarnessSessionContext;
  readonly #dependencies: ClaudeHarnessDependencies;
  readonly #publisher: TurnPublisher;
  readonly #lifetimeAbortListener: () => void;
  readonly #onClose: (session: ClaudeHarnessSession) => void;
  readonly #pendingRequests = new Map<RequestId, PendingProviderRequest>();
  readonly #acceptedElicitations = new Set<string>();
  /** Changes to the background roster and the SDK tool use the same queue. */
  readonly #backgroundChanges = new MutationQueue();
  /** The engine's frames, one at a time: a Run first replays what was held for it. */
  readonly #frames = new MutationQueue();
  readonly #work = new ClaudeSessionWork(() => this.#context.onBackgroundWork);
  /** Settles once a Run holds this session; a turn Claude started by itself acts only then. */
  #attached = new Deferred<void>();
  /** The account's record of what each task was already told once. */
  readonly #told: Set<string>;
  #modeLimits: ClaudeModeLimits | undefined;
  /** Skills a person can name inside a sentence, once Claude has listed them. */
  #mentionable: readonly string[] = [];
  #title: string | undefined;
  /** Whether Claude reports when it starts reading each message, as every supported one does. */
  #reportsReading = false;
  readonly #skillPlugin: ClaudeSkillPlugin | undefined;
  readonly #startedToolCalls = new Set<string>();
  /** The root's calls still running, in the order Claude made them. */
  readonly #openRootToolCalls = new Map<string, OpenToolCall>();
  /**
   * Calls opened from the stream, before their arguments had arrived. The
   * complete block restates each once, because `tool.started` is the record
   * of what a call was asked to do, and streamed arguments are only deltas.
   */
  readonly #streamedArgumentToolCalls = new Set<string>();
  readonly #streamToolCalls = new Map<number, string>();
  readonly #streamBlocks = new Map<number, StreamContentBlock>();
  /** Streamed blocks that ended before their `assistant` restatement arrived, by kind. */
  readonly #unrestatedBlocks = { text: 0, thinking: 0 };
  /**
   * The id of the API message Claude is streaming at the root, from its
   * `message_start`: an `assistant` message with another id restates none
   * of its blocks.
   */
  #streamMessageId: string | undefined;
  #streamModel = "";
  #streaming = false;
  /**
   * The newest thinking block of a message, while nothing else followed it.
   * Claude 5.1 and later write what they say before a tool call as a second
   * thinking block; that one is a message to the person.
   */
  #lastThinking:
    { readonly messageId: string; readonly text: string; readonly follows: boolean } | undefined;
  /**
   * The text of this Claude turn's newest `assistant.message`: its result
   * restates the last text block, which is already recorded.
   */
  #lastTextSegment: string | undefined;
  #stopCandidate: MessageId | undefined;
  /**
   * A text segment held until the turn goes on past it. Text Claude delivered
   * whole, without streaming it, may be an API failure's detail rather than
   * something the agent said. A streamed block that ended waits for what
   * follows it in its API message: the next block records it, ahead of that
   * block's steps, and so does a message that ends normally; a message that
   * ends refused, or that the CLI abandoned, records nothing of it.
   */
  #heldText: { readonly text: string; readonly streamed: boolean } | undefined;
  #live: LiveQuery | undefined;
  #ledger: SDKResultMessage | undefined;
  #lastTurn: ActiveTurn | undefined;
  #settled: Deferred<void> | undefined;
  #reusable = true;
  #sessionApprovalGranted = false;
  /** The mode Full access runs in when Claude's settings refuse it. */
  #bypassFallback: "auto" | "default" | undefined;
  #lastClaudeConfigDir: string | undefined;
  #activeTurn: ActiveTurn | undefined;
  #thinkingBlockCounter = 0;
  #closed = false;
  #hasProviderTranscript: boolean;
  #latestAssistantText = "";
  #lastAssistantError: ClaudeAssistantError | undefined;
  /**
   * The provider's last word on whether this account's plan still admits work.
   * It is session-scoped because Claude reports it when it changes, not per
   * turn, so the most recent reading is the only reading there is.
   */
  #planRejection: { readonly resetAt?: string } | undefined;
  #stopPromise: Promise<void> | undefined;

  get providerSessionReference(): string {
    return this.#providerSessionReference;
  }

  private constructor(
    providerSessionReference: string,
    context: HarnessSessionContext,
    mode: SessionMode,
    config: ClaudeHarnessConfig,
    dependencies: ClaudeHarnessDependencies,
    onClose: (session: ClaudeHarnessSession) => void,
    told: Set<string>,
    skillPlugin: ClaudeSkillPlugin | undefined,
    log?: HarnessLog,
  ) {
    this.#told = told;
    this.#providerSessionReference = providerSessionReference;
    this.#context = context;
    this.#config = config;
    this.#dependencies = dependencies;
    this.#log = log;
    this.#protocolLogger = createProviderProtocolLogger({
      directory: context.protocolLogDirectory,
      driver: "claude",
      sessionKey: context.threadId,
      secrets: engineDiagnosticSecrets(context.environment, 4),
    });
    this.#onClose = onClose;
    this.#skillPlugin = skillPlugin;
    this.#hasProviderTranscript = mode.type === "resume";
    this.#publisher = new TurnPublisher();
    this.events = this.#publisher.events;
    this.#lifetimeAbortListener = () => void this.stop();
    context.signal.addEventListener("abort", this.#lifetimeAbortListener, { once: true });
  }

  static async open(
    providerSessionReference: string,
    context: HarnessSessionContext,
    mode: SessionMode,
    config: ClaudeHarnessConfig,
    dependencies: ClaudeHarnessDependencies,
    onClose: (session: ClaudeHarnessSession) => void,
    told: Set<string>,
    log?: HarnessLog,
  ): Promise<ClaudeHarnessSession> {
    if (context.signal.aborted) {
      throw new OpensteerError({
        code: "harness_error",
        message: "Claude session was cancelled before startup",
      });
    }
    if (!isAbsolute(context.workspacePath) || !isAbsolute(context.providerState.privateStateRoot)) {
      throw new OpensteerError({
        code: "bad_request",
        message: "Claude harness requires absolute workspace and state paths",
      });
    }
    return new ClaudeHarnessSession(
      providerSessionReference,
      context,
      mode,
      config,
      dependencies,
      onClose,
      told,
      context.worker ? context.worker.skillPlugin : await synthesizeSkillPlugin(context),
      log,
    );
  }

  async execute(run: HarnessRunInput): Promise<void> {
    this.#assertUsable();
    if (this.#activeTurn) {
      throw new OpensteerError({
        code: "conflict",
        message: "Claude session already has an active turn",
      });
    }
    if (run.maintenance && !this.#hasProviderTranscript && !this.#live)
      throw new OpensteerError({
        code: "conflict",
        message: "Compaction requires an existing native session",
      });
    if (run.maintenance && this.#work.holding)
      throw new OpensteerError({
        code: "conflict",
        message: "Claude is working on a turn of its own",
      });
    const environment = mergeEnvironments(this.#context.environment, run.environment);
    const nodes = new SubagentNodes((event) => {
      if (event.type === "node.completed") {
        for (const [callId, nodeId] of active.childOpenTools) {
          if (nodeId !== event.data.nodeId) continue;
          active.childOpenTools.delete(callId);
          this.#publish({
            data: {
              callId,
              nodeId,
              isError: true,
              outcome: "cancelled",
              output: normalizeToolOutput("Claude subagent ended before this tool returned"),
            },
            type: "tool.completed",
          });
        }
      }
      this.#publish(event);
    });
    const workflows = new ClaudeWorkflowNodes(
      nodes,
      (key, line) => this.#projectChildLine(line, key, active),
      () => !active.terminal && !active.interrupted && !active.abortController.signal.aborted,
      async (agentId, key) => {
        active.agentCalls.set(agentId, key);
        active.knownNodes.add(key);
        await this.#correlated(active, key);
      },
    );
    const active: ActiveTurn = {
      contextMeasurement: new ClaudeContextMeasurement(
        this.#contextWindows.get(claudeModel(this.#context.modelSelection)),
      ),
      maintenance: run.maintenance !== undefined,
      compactionReason:
        run.maintenance?.reason ??
        (run.inputs.some((input) =>
          input.content.some(
            (part) => part.type === "text" && /^\/compact(?:\s|$)/iu.test(part.text),
          ),
        )
          ? "manual"
          : "automatic"),
      abortController: new AbortController(),
      agentCalls: new Map(),
      knownNodes: new Set(),
      knownTasks: new Set(),
      pendingChildFrames: new Map(),
      bufferedChildStreamEvents: 0,
      pendingTaskFrames: new Map(),
      pendingParents: new Map(),
      attributionListeners: new Set(),
      childItems: new Set(),
      childOpenTools: new Map(),
      childStreamText: new Map(),
      workflowTasks: new Map(),
      workflows,
      background: new Set(),
      backgroundSeen: new Set(),
      finishedBackgroundCommands: new Set(),
      commands: new Map(),
      monitorCalls: new Set(),
      retry: new ProviderRetryTracker({
        publish: (event) => this.#publish(event),
        onBudgetExceeded: (record) => {
          if (active.terminal || active.interrupted) return;
          active.interrupted = true;
          const failure = new OpensteerError({
            code: "harness_error",
            message: formatRetryBudgetMessage(record, active.retry.budgetMs),
            retryable: true,
          });
          this.#abortActive(active, failure);
          this.#publishFailure(active, failure);
        },
        log: this.#log,
        logContext: { harness: "claude", runId: run.runId },
        secrets: engineDiagnosticSecrets(environment, 4),
      }),
      idle: false,
      wakePending: false,
      promptUuids: new Set(),
      unread: new Set(),
      attached: false,
      takenTurns: 0,
      awaitedEarlier: new Set(),
      movingWork: false,
      initialMessages: [],
      isTaskNotificationTurn:
        run.inputs.length > 0 &&
        run.inputs.every(
          (entry) =>
            entry.author.kind === "trigger" ||
            entry.author.kind === "watch" ||
            entry.author.kind === "platform",
        ),
      unanswered: new Set(),
      contextOnly: new Set(),
      queuedTurns: false,
      childToolCalls: new Map(),
      completion: new Deferred<void>(),
      nodes,
      environment,
      input: new ClaudeTurnInput(),
      interrupted: run.signal.aborted,
      requestedBy: run.requestedBy,
      runId: run.runId,
      ...(run.onWorking ? { onWorking: run.onWorking } : {}),
      sawInit: this.#live !== undefined,
      started: false,
      stderr: new BoundedTextCollector(maxStderrBytes),
      pendingNotices: [],
      terminal: false,
      startupTimedOut: false,
    };
    this.#latestAssistantText = "";
    this.#lastAssistantError = undefined;
    // A plan refusal is this turn's fact: the next turn asks the provider again.
    this.#planRejection = undefined;
    this.#startedToolCalls.clear();
    this.#openRootToolCalls.clear();
    this.#streamedArgumentToolCalls.clear();
    this.#streamToolCalls.clear();
    this.#streamBlocks.clear();
    this.#unrestatedBlocks.text = 0;
    this.#unrestatedBlocks.thinking = 0;
    this.#streamMessageId = undefined;
    this.#streaming = false;
    this.#lastThinking = undefined;
    this.#lastTextSegment = undefined;
    this.#stopCandidate = undefined;
    this.#heldText = undefined;
    this.#activeTurn = active;
    this.#settled = new Deferred<void>();
    const abort = () => {
      active.interrupted = true;
      active.retry.dispose();
      this.#abortActive(active, run.signal.reason ?? new Error("Claude turn interrupted"));
    };
    if (!run.signal.aborted) run.signal.addEventListener("abort", abort, { once: true });

    try {
      if (run.signal.aborted) {
        this.#publishInterrupted(active);
        return;
      }
      await this.#runTurn(run, active);
    } finally {
      active.retry.dispose();
      clearTimeout(active.silence);
      run.signal.removeEventListener("abort", abort);
      this.#lastTurn = active;
      if (this.#activeTurn === active) this.#activeTurn = undefined;
      this.#attached = new Deferred<void>();
      active.completion.resolve();
    }
  }

  get usable(): boolean {
    return (
      !this.#closed &&
      !this.#publisher.unusable &&
      this.#reusable &&
      (!this.#lastTurn || this.#live !== undefined)
    );
  }

  rebind(context: HarnessSessionContext): void {
    if (this.#activeTurn || this.#closed || context.voiceCall || this.#context.voiceCall)
      throw new Error("Claude session cannot be rebound");
    if (
      context.threadId !== this.#context.threadId ||
      context.accessMode !== this.#context.accessMode
    )
      throw new Error("Claude session binding changed identity or permission mode");
    this.#context.signal.removeEventListener("abort", this.#lifetimeAbortListener);
    this.#context = context;
    context.signal.throwIfAborted();
    context.signal.addEventListener("abort", this.#lifetimeAbortListener, { once: true });
  }

  async releaseForReuse(): Promise<boolean> {
    const active = this.#lastTurn;
    if (
      !this.#live ||
      this.#sessionApprovalGranted ||
      !this.#reusable ||
      this.#closed ||
      this.#publisher.unusable ||
      this.#activeTurn ||
      !active ||
      !this.#isQuiescent(active)
    ) {
      return false;
    }
    if (
      !this.#context.worker &&
      !this.#work.active &&
      this.#live.executableRealpath !== undefined
    ) {
      const currentRealpath = await realpath(this.#dependencies.executable).catch(() => undefined);
      if (claudeProgramWasReplaced(this.#live.executableRealpath, currentRealpath)) {
        this.#protocolLogger.logMeta("warm_invalidated_binary_replaced", {
          previous: this.#live.executableRealpath,
          current: currentRealpath ?? null,
        });
        this.#log?.("info", "claude.warm_invalidated", { reason: "binary_replaced" });
        await this.#closeQuery(this.#live);
        return false;
      }
    }
    return true;
  }

  /** Whether nothing of the Run is left in the engine but the commands that stay behind. */
  #isQuiescent(active: ActiveTurn, staying: readonly string[] = []): boolean {
    return (
      !active.interrupted &&
      !active.startupTimedOut &&
      !active.abortController.signal.aborted &&
      this.#pendingRequests.size === 0 &&
      this.#openRootToolCalls.size === 0 &&
      active.childOpenTools.size === 0 &&
      active.nodes.liveKeys().every((key) => staying.includes(key.slice("task:".length))) &&
      active.pendingChildFrames.size === 0 &&
      active.pendingTaskFrames.size === 0 &&
      active.pendingParents.size === 0 &&
      active.background.size === 0 &&
      !this.#workflowRunning(active) &&
      !active.wakePending &&
      active.unanswered.size === 0 &&
      !active.queuedTurns &&
      this.#streamBlocks.size === 0 &&
      this.#streamToolCalls.size === 0 &&
      this.#streamedArgumentToolCalls.size === 0
    );
  }

  async #closeQuery(target: LiveQuery | undefined = this.#live): Promise<void> {
    if (!target) return;
    if (this.#live === target) this.#forgetLive();
    if (target.closing) return target.closing;
    target.closing = (async () => {
      this.#protocolLogger.logOutgoing("query.close", {
        sessionId: this.#providerSessionReference,
        hasChild: target.child !== undefined,
      });
      target.input.end();
      try {
        target.query.close();
      } catch {
        // Ignore teardown close errors when the transport is already down.
      }
      if (!target.abort.signal.aborted) target.abort.abort();
      const child = target.child;
      if (child) {
        const timeoutMs = this.#dependencies.closeTimeoutMs ?? claudeCloseSigkillTimeoutMs;
        let exited = false;
        const exitPromise = child.exited.then(
          () => {
            exited = true;
          },
          () => {
            exited = true;
          },
        );
        let timer: NodeJS.Timeout | undefined;
        await Promise.race([
          exitPromise,
          new Promise<void>((resolveTimer) => {
            timer = setTimeout(resolveTimer, timeoutMs);
            timer.unref?.();
          }),
        ]);
        if (timer) clearTimeout(timer);
        if (!exited) {
          this.#protocolLogger.logMeta("query_close_sigkill_fallback", {
            sessionId: this.#providerSessionReference,
            timeoutMs,
          });
          await child.terminate(0).catch(() => undefined);
          let killTimer: NodeJS.Timeout | undefined;
          await Promise.race([
            exitPromise,
            new Promise<void>((resolveTimer) => {
              killTimer = setTimeout(resolveTimer, 2_000);
              killTimer.unref?.();
            }),
          ]);
          if (killTimer) clearTimeout(killTimer);
        }
      }
      const dispose = target.query[Symbol.asyncDispose];
      if (typeof dispose === "function") {
        let disposeTimer: NodeJS.Timeout | undefined;
        await Promise.race([
          Promise.resolve()
            .then(() => dispose.call(target.query))
            .catch(() => undefined),
          new Promise<void>((resolveTimer) => {
            disposeTimer = setTimeout(resolveTimer, 2_000);
            disposeTimer.unref?.();
          }),
        ]);
        if (disposeTimer) clearTimeout(disposeTimer);
      }
    })();
    return target.closing;
  }

  /** The live process ended or is about to, with everything it kept. */
  #forgetLive(): void {
    this.#live = undefined;
    this.#ledger = undefined;
    this.#work.end();
  }

  async #applySelection(): Promise<void> {
    const live = this.#live;
    if (!live) return;
    const next = this.#context.modelSelection;
    if (JSON.stringify(live.selection) === JSON.stringify(next)) return;
    const effort = claudeEffortOptions(next.options).effort;
    if (
      (effort === undefined && claudeEffortOptions(live.selection.options).effort !== undefined) ||
      // Claude Code reads the thinking switch only as it starts.
      claudeThinks(next) !== claudeThinks(live.selection) ||
      !live.query.setModel ||
      !live.query.applyFlagSettings
    ) {
      // A turn Claude already started keeps the selection it started with.
      if (!this.#work.holding) await this.#closeQuery(live);
      return;
    }
    try {
      const model = claudeModel(next);
      if (model !== claudeModel(live.selection)) {
        this.#protocolLogger.logOutgoing("query.set_model", { model });
        await live.query.setModel(model);
      }
      const flagSettings = {
        ...(effort ? { effortLevel: effort } : {}),
        fastMode: next.options[claudeFastModeOptionId] === true ? true : null,
        ultracode: next.options[claudeUltracodeOptionId] === true ? true : null,
      };
      this.#protocolLogger.logOutgoing("query.apply_flag_settings", flagSettings);
      await live.query.applyFlagSettings(flagSettings);
      live.selection = next;
    } catch (error) {
      await this.#closeQuery(live);
      throw error;
    }
  }

  async #readQuery(live: LiveQuery): Promise<void> {
    try {
      for await (const message of live.query) {
        this.#protocolLogger.logIncoming(formatClaudeFrameTag(message), message);
        if (live.superseded || this.#live !== live) return;
        if (
          (message.type === "assistant" || message.type === "user") &&
          message.parent_tool_use_id === null &&
          typeof message.uuid === "string" &&
          message.uuid.length > 0
        ) {
          // After a compaction Claude states the messages it kept once more.
          if (message.type === "assistant" && live.emittedMessageUuids.has(message.uuid)) continue;
          live.emittedMessageUuids.add(message.uuid);
        }
        await this.#frames.run(() => this.#receive(message, live));
      }
    } catch (error) {
      if (!live.superseded && this.#live === live && this.#activeTurn) {
        this.#activeTurn.transportError = error;
      }
    } finally {
      live.readerDone.resolve();
      if (!live.superseded && this.#live === live) {
        live.query.close();
        live.abort.abort();
        this.#forgetLive();
        this.#reusable = false;
        live.input.end();
        this.#settled?.resolve();
      }
    }
  }

  async #receive(message: SDKMessage, live: LiveQuery): Promise<void> {
    if (live.superseded || this.#live !== live) return;
    if (message.type === "system" && message.subtype === "task_notification") {
      const active = this.#runningTurn();
      const running = this.#work.isRunning(message.task_id);
      await this.#work.finish(message, active !== undefined);
      if (active && running) {
        active.awaitedEarlier.delete(message.task_id);
        // Claude reads about it in this Run: at its next step, or in a turn of its own.
        active.wakePending = true;
        this.#endIfSettled(active);
      }
    }
    if (
      (message.type === "system" &&
        "task_id" in message &&
        typeof message.task_id === "string" &&
        this.#work.owns(message.task_id)) ||
      this.#handledWithoutRun(message)
    )
      return;
    const active = this.#activeTurn;
    if (active) await this.#dispatch(message, active, live);
  }

  /** The Run that gets the engine's frames now, if one does. */
  #runningTurn(): ActiveTurn | undefined {
    const active = this.#activeTurn;
    return active && active.attached && !active.terminal ? active : undefined;
  }

  /** Between Runs, a turn Claude starts by itself is kept for the Run it wakes. */
  #handledWithoutRun(message: SDKMessage): boolean {
    if (this.#runningTurn()) return false;
    if (claudeFocusedPane(message)) this.#reusable = false;
    else if (this.#work.hold(message) && !this.#context.onBackgroundWork) this.#reusable = false;
    return true;
  }

  async #dispatch(message: SDKMessage, active: ActiveTurn, live: LiveQuery): Promise<void> {
    if (
      message.type === "system" &&
      (message.subtype === "background_tasks_changed" ||
        message.subtype === "task_started" ||
        message.subtype === "task_updated" ||
        message.subtype === "task_notification")
    ) {
      await this.#backgroundChanges.run(async () => {
        if (live.superseded || this.#live !== live) return;
        await this.#handleMessage(message, active);
        this.#publishBackgroundPhase(active);
      });
      return;
    }
    await this.#handleMessage(message, active);
    if (message.type === "user") this.#publishBackgroundPhase(active);
  }

  /** Gives a Run the engine: first whatever Claude did by itself since the last one. */
  async #attach(active: ActiveTurn, live: LiveQuery): Promise<void> {
    await this.#frames.run(async () => {
      const { frames, turns } = this.#work.take();
      active.attached = true;
      active.takenTurns = turns;
      this.#attached.resolve();
      try {
        for (const frame of frames) {
          if (this.#runningTurn() !== active) return;
          await this.#dispatch(frame, active, live);
        }
      } catch (error) {
        active.transportError = error;
        this.#reusable = false;
        this.#settled?.resolve();
      }
    });
  }

  /** Lets a tool of a turn Claude started by itself run only once a Run holds the session. */
  async #awaitRun(): Promise<ActiveTurn | undefined> {
    while (!this.#closed && !this.#activeTurn?.attached) await this.#attached.promise;
    return this.#activeTurn;
  }

  async stopNode(nodeId: ExecutionNodeId): Promise<void> {
    const active = this.#activeTurn;
    const key = active?.nodes.keyForNode(nodeId);
    const taskId =
      key && active
        ? key.startsWith("task:")
          ? key.slice("task:".length)
          : [...active.agentCalls].find(
              ([id, value]) => value === key && active.knownTasks.has(id),
            )?.[0]
        : undefined;
    if (!active || active.terminal || active.interrupted || !key || !taskId || !active.query)
      throw new OpensteerError({
        code: "conflict",
        message: "Claude has no stoppable task for this work",
      });
    await active.query.stopTask(taskId);
  }

  async interrupt(): Promise<void> {
    const active = this.#activeTurn;
    if (!active || active.terminal) return;
    active.interrupted = true;
    active.retry.dispose();
    this.#abortActive(active, new Error("Claude turn interrupted"));
    await active.completion.promise;
  }

  async steer(input: HarnessSteerInput): Promise<void> {
    this.#assertUsable();
    const active = this.#activeTurn;
    if (!active || active.terminal) {
      throw new OpensteerError({
        code: "conflict",
        message: "Claude session has no active turn to steer",
      });
    }
    // The push is synchronous, so an already-aborted signal is the only point
    // at which the message can still be withheld. Pushing it anyway would let
    // the model read a message the Host will never record as delivered.
    if (input.signal?.aborted) {
      throw new OpensteerError({
        code: "conflict",
        message: "Claude steering was cancelled before the message entered the turn",
      });
    }
    // It only says why Claude started the turn this Run already took.
    if (this.#work.took(backgroundWakeId(input.input))) return;
    await this.#pushInput(active, input.input, {
      attachments: input.attachments,
      priority: "next",
      shouldQuery: true,
      signal: input.signal,
      steered: true,
    });
    if (input.input.author.kind === "human") void this.#moveWorkAside(active);
  }

  /**
   * Claude reads a message only between steps, so a person's message moves a
   * long foreground command or subagent to the background, where it goes on.
   */
  async #moveWorkAside(active: ActiveTurn): Promise<void> {
    if (active.movingWork) return;
    active.movingWork = true;
    const attempts = new Map<string, number>();
    try {
      while (
        this.#runningTurn() === active &&
        !active.interrupted &&
        [...active.unread].some((uuid) => active.unanswered.has(uuid))
      ) {
        for (const [callId, call] of this.#openRootToolCalls) {
          const tried = attempts.get(callId) ?? 0;
          if (!this.#canMoveAside(callId, call) || tried >= claudeSteerMoveAttempts) continue;
          attempts.set(callId, tried + 1);
          const moved = await active.query?.backgroundTasks?.(callId).catch(() => false);
          if (moved) call.background = true;
        }
        await delay(claudeSteerMoveIntervalMs, undefined, { ref: false });
      }
    } finally {
      active.movingWork = false;
    }
  }

  #canMoveAside(callId: string, call: OpenToolCall): boolean {
    // Unknown until its arguments are complete.
    if (call.background !== false || !claudeMovableTools.has(call.name)) return false;
    if (this.#streaming && call.messageId === this.#streamMessageId) return false;
    // Claude starts the next call of one message once this one leaves the foreground, so a call
    // that later ones wait for has to finish where it is.
    let after = false;
    for (const [otherId, other] of this.#openRootToolCalls) {
      if (after && other.messageId === call.messageId) return false;
      if (otherId === callId) after = true;
    }
    return true;
  }

  async resolveRequest(requestId: RequestId, response: RequestResponse): Promise<void> {
    this.#assertUsable();
    const pending = this.#pendingRequests.get(requestId);
    if (!pending) {
      throw new OpensteerError({ code: "not_found", message: "Claude request not found" });
    }
    this.#protocolLogger.logOutgoing("request.resolved", {
      requestId,
      pendingType: pending.type,
      responseKind: response.kind,
    });
    if (pending.type === "approval") {
      if (response.kind !== "choice") throw invalidClaudeRequestResponse();
      const result = pending.responses.get(response.optionId);
      if (!result) throw invalidClaudeRequestResponse();
      if (result.behavior === "allow" && result.updatedPermissions?.length)
        this.#sessionApprovalGranted = true;
      this.#pendingRequests.delete(requestId);
      pending.abort();
      const note = response.text?.trim();
      pending.resolve(result.behavior === "deny" && note ? { ...result, message: note } : result);
      return;
    }
    if (pending.type === "elicitation-choice") {
      if (response.kind !== "choice") throw invalidClaudeRequestResponse();
      const entry = pending.responses.get(response.optionId);
      if (!entry) throw invalidClaudeRequestResponse();
      if (entry.rememberKey) this.#acceptedElicitations.add(entry.rememberKey);
      this.#pendingRequests.delete(requestId);
      pending.abort();
      pending.resolve(entry.result);
      return;
    }
    if (pending.type === "elicitation-form") {
      if (response.kind !== "form") throw invalidClaudeRequestResponse();
      const parsed = RequestFormAnswersSchema.parse(response.answers);
      const content = coerceElicitationAnswers(pending.fields, parsed);
      this.#pendingRequests.delete(requestId);
      pending.abort();
      pending.resolve({ action: "accept", content });
      return;
    }
    if (pending.type === "user-dialog") {
      if (response.kind !== "form") throw invalidClaudeRequestResponse();
      const parsed = RequestFormAnswersSchema.parse(response.answers);
      validateAnswers(pending.questions, parsed);
      const firstQuestion = pending.questions[0];
      const answer = firstQuestion ? parsed[firstQuestion.id]?.[0] : undefined;
      this.#pendingRequests.delete(requestId);
      pending.abort();
      pending.resolve({
        behavior: "completed",
        result:
          answer === claudeResumeCompactLabel
            ? "compact"
            : answer === claudeResumeNeverAskLabel
              ? "never"
              : "continue",
      });
      return;
    }
    if (response.kind !== "form") throw invalidClaudeRequestResponse();
    const parsed = RequestFormAnswersSchema.parse(response.answers);
    validateAnswers(pending.questions, parsed);
    const providerAnswers = Object.fromEntries(
      pending.questions.map(({ id, providerPrompt, question }) => {
        const values = parsed[id];
        if (!values) throw new Error(`Validated answer ${id} disappeared`);
        return [providerPrompt, question.multiSelect ? values.join(", ") : values[0]];
      }),
    );
    this.#pendingRequests.delete(requestId);
    pending.abort();
    pending.resolve({
      behavior: "allow",
      updatedInput: { ...pending.input, answers: providerAnswers },
    });
  }

  stop(): Promise<void> {
    this.#stopPromise ??= this.#stop();
    return this.#stopPromise;
  }

  #resolveClaudeConfigDir(
    environment: Readonly<Record<string, string | undefined>>,
  ): string | undefined {
    const homeDirectory =
      process.platform === "win32"
        ? environment.HOME?.trim() ||
          environment.USERPROFILE?.trim() ||
          (environment.HOMEDRIVE && environment.HOMEPATH
            ? `${environment.HOMEDRIVE}${environment.HOMEPATH}`.trim()
            : undefined)
        : environment.HOME;
    const raw =
      this.#context.providerState.providerHomeDirectory ??
      environment.CLAUDE_CONFIG_DIR ??
      (homeDirectory ? join(homeDirectory, ".claude") : undefined);
    return raw ? resolve(this.#context.workspacePath, raw) : undefined;
  }

  async #checkWarmFreshness(
    environment: Readonly<Record<string, string | undefined>>,
  ): Promise<void> {
    const live = this.#live;
    // Replacing the process would end the work it still runs.
    if (!live || this.#context.worker || this.#work.active) return;
    if (live.tools === "missing" || (await this.#toolsLost(live))) {
      this.#log?.("info", "claude.warm_invalidated", { reason: "tools_missing" });
      await this.#closeQuery(live);
      return;
    }
    const currentRealpath = await realpath(this.#dependencies.executable).catch(() => undefined);
    if (claudeProgramWasReplaced(live.executableRealpath, currentRealpath)) {
      this.#protocolLogger.logMeta("warm_invalidated_binary_replaced", {
        previous: live.executableRealpath ?? null,
        current: currentRealpath ?? null,
      });
      this.#log?.("info", "claude.warm_invalidated", { reason: "binary_replaced" });
      await this.#closeQuery(live);
      return;
    }
    const configDir = this.#resolveClaudeConfigDir(environment);
    const { missed, transcriptPath } = await liveProcessMissedTranscriptMessages({
      claudeConfigDir: configDir,
      sessionId: this.#providerSessionReference,
      emittedMessageUuids: live.emittedMessageUuids,
      cachedTranscriptPath: live.transcriptPath,
    });
    live.transcriptPath = transcriptPath;
    if (missed) {
      this.#protocolLogger.logMeta("warm_invalidated_transcript_modified", {
        sessionId: this.#providerSessionReference,
      });
      this.#log?.("info", "claude.warm_invalidated", { reason: "transcript_modified" });
      await this.#closeQuery(live);
    }
  }

  /**
   * Where a new process takes up the conversation. Only a Run that continues an
   * interrupted reply goes back before the interruption; to anyone's own message
   * after a Stop, it is history like the rest. Claude is never told to go on with
   * the cut turn by itself: it would take its first step before it reads the note
   * that says what was running and may have happened, and repeat it.
   */
  async #resumeSessionAt(
    claudeConfigDir: string | undefined,
    continuing: boolean,
  ): Promise<string | undefined> {
    if (!this.#hasProviderTranscript || !continuing) return undefined;
    let messages: readonly ClaudeTranscriptMessage[] | undefined;
    const getSessionMessages = this.#dependencies.sdk.getSessionMessages;
    const defaultConfigDir = process.env.CLAUDE_CONFIG_DIR
      ? resolve(process.env.CLAUDE_CONFIG_DIR)
      : process.env.HOME
        ? resolve(join(process.env.HOME, ".claude"))
        : undefined;
    const usesCustomConfigDir =
      this.#dependencies.sdk === claudeAgentSdk &&
      claudeConfigDir !== undefined &&
      defaultConfigDir !== undefined &&
      claudeConfigDir !== defaultConfigDir;
    try {
      if (getSessionMessages && !usesCustomConfigDir) {
        const sdkMessages = await getSessionMessages(this.#providerSessionReference, {
          dir: this.#context.workspacePath,
        });
        messages = sdkMessages.map((entry) => ({
          type: entry.type,
          uuid: entry.uuid,
          isQueuedCommand: Reflect.get(entry, "isQueuedCommand"),
          message: entry.message,
        }));
      } else if (claudeConfigDir && !this.#context.worker) {
        messages = await readClaudeTranscriptMessages(
          claudeConfigDir,
          this.#providerSessionReference,
        );
      }
    } catch (error) {
      this.#protocolLogger.logMeta("resume_inspect_failed", {
        sessionId: this.#providerSessionReference,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    const resumeSessionAt = messages && claudeResumeSessionAt(messages);
    if (resumeSessionAt !== undefined) {
      this.#protocolLogger.logMeta("resume_rewind", {
        sessionId: this.#providerSessionReference,
        resumeSessionAt,
      });
    }
    return resumeSessionAt;
  }

  /** Which modes Claude's settings turn off, read once per session. */
  async #readModeLimits(claudeConfigDir: string | undefined): Promise<ClaudeModeLimits> {
    const resolveSettings = this.#dependencies.sdk.resolveSettings;
    this.#modeLimits ??= await readClaudeModeLimits({
      claudeConfigDir,
      workspacePath: this.#context.workspacePath,
      ...(resolveSettings && !this.#context.worker
        ? {
            resolve: () =>
              resolveSettings({
                cwd: this.#context.workspacePath,
                settingSources:
                  this.#context.providerState.kind === "isolated"
                    ? ["project", "local"]
                    : ["user", "project", "local"],
              }),
          }
        : {}),
    });
    return this.#modeLimits;
  }

  /** Full access that Claude's settings refuse runs in the nearest mode they allow. */
  #fallBackFromBypass(limits: ClaudeModeLimits): "auto" | "default" {
    this.#bypassFallback = limits.autoDisabledBy ? "default" : "auto";
    return this.#bypassFallback;
  }

  /** Claude says at init which mode it runs in; settings are only one reason it is another. */
  async #tellMode(
    active: ActiveTurn,
    requested: PermissionMode,
    effective: PermissionMode,
  ): Promise<void> {
    if (this.#bypassFallback)
      this.#tellOnce(active, `bypass:${effective}`, {
        event: "claude.permission_mode_downgraded",
        message: claudeBypassUnavailableNotice(effective === "auto" ? "auto" : "default"),
        fields: { requested: "bypassPermissions", effective },
      });
    else if (requested === "auto" && effective !== "auto")
      this.#tellOnce(active, "auto-unavailable", {
        event: "claude.auto_mode_unavailable",
        message: claudeAutoUnavailableNotice(
          (await this.#readModeLimits(this.#lastClaudeConfigDir)).autoDisabledBy,
        ),
        fields: { requested, effective },
      });
  }

  /** Settings stay as they are between sessions, so a task hears of each once. */
  #tellOnce(active: ActiveTurn, key: string, notice: QueuedNotice): void {
    const told = `${this.#context.threadId}:${key}`;
    if (this.#told.has(told)) return;
    this.#told.add(told);
    active.pendingNotices.push(notice);
    if (active.sawInit) this.#flushPendingNotices(active);
  }

  #buildMcpServers(
    abortController: AbortController,
    builtInOnly = false,
  ): Record<string, McpServerConfig> {
    const builtIn: Record<string, McpServerConfig> = {
      [localMcpServerName]: createSdkMcpServer({
        name: localMcpServerName,
        tools: [
          tool(
            "background_wait",
            "Mark or clear live background commands and monitors whose result you need before this task can finish. Use Claude task IDs. Returns immediately.",
            { ids: z.array(z.string()), waiting: z.boolean().default(true) },
            ({ ids, waiting }) => this.#waitForBackgroundCommands(abortController, ids, waiting),
          ),
        ],
      }),
      opensteer: {
        alwaysLoad: false,
        timeout: heldToolCallTimeoutMs,
        headers: { Authorization: `Bearer ${this.#context.agentTools.token}` },
        type: "http",
        url: this.#context.agentTools.url,
      },
    };
    if (builtInOnly || !this.#dependencies.extraMcpServers) return builtIn;
    return {
      ...this.#dependencies.extraMcpServers,
      ...builtIn,
    };
  }

  async #raceWithTimeout<T>(
    promise: Promise<T>,
    timeoutMs: number,
    signal: AbortSignal,
    readerDone: Promise<void>,
  ): Promise<
    | { readonly kind: "ok"; readonly value: T }
    | { readonly kind: "timeout" }
    | { readonly kind: "aborted" }
    | { readonly kind: "exited" }
    | { readonly kind: "error"; readonly error: unknown }
  > {
    let timer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    const outcome = await Promise.race([
      promise.then(
        (value) => ({ kind: "ok" as const, value }),
        (error: unknown) => ({ kind: "error" as const, error }),
      ),
      readerDone.then(() => ({ kind: "exited" as const })),
      new Promise<{ readonly kind: "timeout" }>((resolveTimer) => {
        timer = setTimeout(() => resolveTimer({ kind: "timeout" }), timeoutMs);
        timer.unref?.();
      }),
      new Promise<{ readonly kind: "aborted" }>((resolveAbort) => {
        onAbort = () => resolveAbort({ kind: "aborted" });
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
      }),
    ]);
    if (timer) clearTimeout(timer);
    if (onAbort) signal.removeEventListener("abort", onAbort);
    return outcome;
  }

  async #openLiveQuery(
    active: ActiveTurn,
    environment: Record<string, string | undefined>,
    resumeSessionAt: string | undefined,
    permissionOverride: PermissionMode | undefined,
  ): Promise<LiveQuery> {
    const initializeTimeoutMs =
      this.#dependencies.initializeTimeoutMs ?? claudeQueryInitializeTimeoutMs;
    const setMcpTimeoutMs =
      this.#dependencies.setMcpServersTimeoutMs ?? claudeSetMcpServersTimeoutMs;
    const executableRealpath = this.#context.worker
      ? undefined
      : await realpath(this.#dependencies.executable).catch(() => undefined);

    const openOnce = async (
      builtInOnly: boolean,
      attempt: number,
    ): Promise<
      | {
          readonly status: "ready";
          readonly live: LiveQuery;
        }
      | {
          readonly status: "retry";
          readonly phase: "initialize" | "setMcpServers";
          readonly error?: unknown;
          readonly timedOut: boolean;
        }
    > => {
      const abort = new AbortController();
      const liveInput = new ClaudeTurnInput();
      const targetMcpServers = this.#buildMcpServers(abort, builtInOnly);
      const deferMcp =
        this.#dependencies.sdk.twoPhaseMcpRegistration === true && !this.#context.worker;
      let spawnedChild: SupervisedProcess | undefined;
      let spawnedStderrCollector: StderrTailCollector | undefined;
      const liveRef: { current?: LiveQuery } = {};
      const options = this.#queryOptions(environment, abort, {
        ...(deferMcp ? { omitMcpServers: true } : { mcpServers: targetMcpServers }),
        ...(permissionOverride ? { permissionOverride } : {}),
        resumeSessionAt,
        onSpawned: (child, stderrCollector) => {
          spawnedChild = child;
          spawnedStderrCollector = stderrCollector;
          if (liveRef.current) {
            liveRef.current.child = child;
            liveRef.current.stderrCollector = stderrCollector;
          }
          if (this.#activeTurn) this.#activeTurn.stderrCollector = stderrCollector;
        },
      });
      this.#protocolLogger.logOutgoing("query.open", {
        attempt,
        builtInOnly,
        deferMcp,
        model: options.model,
        permissionMode: options.permissionMode,
        resume: options.resume ?? null,
        sessionId: options.sessionId ?? null,
        resumeSessionAt: options.resumeSessionAt ?? null,
        mcpServerNames: Object.keys(targetMcpServers),
      });
      const query = withoutClaudeCanUseToolShadowedWarning(() =>
        this.#dependencies.sdk.query({ options, prompt: liveInput }),
      );
      const live: LiveQuery = {
        query,
        input: liveInput,
        abort,
        selection: this.#context.modelSelection,
        permissionMode: options.permissionMode ?? "default",
        executableRealpath,
        emittedMessageUuids: new Set(),
        transcriptPath: undefined,
        child: spawnedChild,
        stderrCollector: spawnedStderrCollector,
        readerDone: new Deferred<void>(),
      };
      liveRef.current = live;
      if (spawnedStderrCollector) active.stderrCollector = spawnedStderrCollector;
      this.#live = live;
      active.attached = true;
      this.#attached.resolve();
      void this.#readQuery(live);

      const deliver = async () => {
        // The first process of a session lists the person's skills only now.
        const initialMessages = await Promise.all(
          active.initialMessages.map((message) => this.#withSkills(message)),
        );
        const last = initialMessages.pop();
        if (last)
          initialMessages.push(
            live.tools === "missing" ? withLeadingText(last, toolsMissingPrompt) : last,
          );
        // A process that ended meanwhile takes nothing more; its reader reports why.
        if (this.#live === live) {
          for (const msg of initialMessages) liveInput.push(msg);
          active.input.drainTo(liveInput);
          active.input = liveInput;
        }
        return { status: "ready" as const, live };
      };

      const supportsSetMcpServers = deferMcp && typeof query.setMcpServers === "function";
      if (!supportsSetMcpServers) return deliver();

      if (typeof query.initializationResult === "function") {
        // Swallow early rejections here (matching T3 Code) so fast startup crashes
        // surface through `#readQuery` + `waitForStderrTail` rather than a generic init error.
        const initOutcome = await this.#raceWithTimeout(
          query.initializationResult().catch(() => undefined),
          initializeTimeoutMs,
          active.abortController.signal,
          live.readerDone.promise,
        );
        const initialization = initOutcome.kind === "ok" ? initOutcome.value : undefined;
        if (isRecord(initialization) && Array.isArray(initialization.commands))
          this.#mentionable = mentionableClaudeSkills(initialization.commands);
        if (initOutcome.kind === "timeout") {
          live.superseded = true;
          await this.#closeQuery(live);
          return { status: "retry", phase: "initialize", timedOut: true };
        }
        if (initOutcome.kind === "aborted" || initOutcome.kind === "exited") {
          return { status: "ready", live };
        }
      }

      this.#protocolLogger.logOutgoing("mcp.set_servers", {
        attempt,
        builtInOnly,
        servers: Object.keys(targetMcpServers),
      });
      const mcpOutcome = await this.#raceWithTimeout(
        query.setMcpServers!(targetMcpServers),
        setMcpTimeoutMs,
        active.abortController.signal,
        live.readerDone.promise,
      );
      if (mcpOutcome.kind === "aborted" || mcpOutcome.kind === "exited") {
        return { status: "ready", live };
      }
      if (mcpOutcome.kind === "timeout") {
        live.superseded = true;
        await this.#closeQuery(live);
        return { status: "retry", phase: "setMcpServers", timedOut: true };
      }
      if (mcpOutcome.kind === "error") {
        live.superseded = true;
        await this.#closeQuery(live);
        return {
          status: "retry",
          phase: "setMcpServers",
          error: mcpOutcome.error,
          timedOut: false,
        };
      }
      const errors = Object.keys(mcpOutcome.value?.errors ?? {});
      if (!errors.includes("opensteer")) live.tools = "reached";
      else if (attempt === 0) {
        // The Home may be starting, or answering all it can: the agent's own tools get a second try.
        live.superseded = true;
        await this.#closeQuery(live);
        await delay(claudeToolsRetryMs, undefined, { signal: active.abortController.signal }).catch(
          () => undefined,
        );
        return { status: "retry", phase: "setMcpServers", timedOut: false };
      } else this.#tellToolsMissing(active, live);
      const failedServers = errors.filter((name) => name !== "opensteer");
      if (failedServers.length > 0) {
        active.pendingNotices.push({
          event: "claude.mcp_servers_unavailable",
          message: `Some MCP servers could not connect (${failedServers.join(", ")}); continuing with available tools.`,
          fields: { servers: failedServers.join(",") },
        });
        if (active.sawInit) this.#flushPendingNotices(active);
      }
      return deliver();
    };

    const allServerNames = Object.keys(this.#buildMcpServers(new AbortController(), false));
    const externalServerNames = allServerNames.filter((name) => !builtInMcpServerNames.has(name));

    const first = await openOnce(false, 0);
    if (first.status === "ready") return first.live;

    this.#protocolLogger.logMeta("mcp_registration_retry", {
      phase: first.phase,
      timedOut: first.timedOut,
      externalServers: externalServerNames,
    });
    const second = await openOnce(false, 1);
    if (second.status === "ready") return second.live;

    if (second.phase === "setMcpServers" && externalServerNames.length > 0) {
      this.#protocolLogger.logMeta("mcp_fallback_builtin_only", {
        droppedServers: externalServerNames,
      });
      const fallback = await openOnce(true, 2);
      if (fallback.status === "ready") {
        active.pendingNotices.push({
          event: "claude.mcp_fallback_builtin_only",
          message: `Could not register external MCP server(s) (${externalServerNames.join(", ")}); continuing with Opensteer's built-in tools only.`,
          fields: { droppedServers: externalServerNames.join(",") },
        });
        if (active.sawInit) this.#flushPendingNotices(active);
        return fallback.live;
      }
    }

    if (second.timedOut) {
      throw new OpensteerError({
        code: "timeout",
        message:
          second.phase === "initialize"
            ? "Claude timed out while starting up. Retry the turn; if it keeps failing, check Claude and the server logs."
            : "Claude timed out while registering its MCP tools. Retry the turn; if it keeps failing, check Claude and the server logs.",
        retryable: true,
      });
    }
    throw toHarnessTransportError(
      second.error ?? new Error("Claude MCP registration failed"),
      "Claude MCP registration failed",
    );
  }

  async #flushStderr(active: ActiveTurn, live: LiveQuery | undefined): Promise<string> {
    const collector = live?.stderrCollector ?? active.stderrCollector;
    const flushed = await waitForStderrTail(collector, claudeStderrFlushTimeoutMs, maxStderrBytes);
    const collected = active.stderr.value().trim();
    const combined = collected || flushed;
    if (combined) {
      this.#protocolLogger.logMeta("stderr_flushed", {
        bytes: Buffer.byteLength(combined, "utf8"),
      });
    }
    return combined;
  }

  #emitNotice(active: ActiveTurn, notice: QueuedNotice): void {
    this.#log?.("warn", notice.event, notice.fields);
    this.#protocolLogger.logMeta(notice.event, {
      message: notice.message,
      ...notice.fields,
    });
    if (active.terminal || active.interrupted || active.maintenance) return;
    this.#ensureRunStarted(active);
    this.#publish({
      data: {
        content: [{ text: notice.message, type: "text" }],
        messageId: createId("message"),
        phase: "commentary",
      },
      type: "assistant.message",
    });
  }

  #flushPendingNotices(active: ActiveTurn): void {
    if (active.pendingNotices.length === 0) return;
    const notices = active.pendingNotices.splice(0);
    for (const notice of notices) this.#emitNotice(active, notice);
  }

  async #runTurn(run: HarnessRunInput, active: ActiveTurn): Promise<void> {
    let startupTimer: NodeJS.Timeout | undefined;
    let activeLive: LiveQuery | undefined;
    try {
      if (run.maintenance) {
        const seed = run.inputs[0];
        if (!seed)
          throw new OpensteerError({ code: "bad_request", message: "Compaction seed is missing" });
        await this.#pushInput(active, seed, { prompt: "/compact", shouldQuery: true });
      }
      const environment = this.#context.worker
        ? buildClaudeEnvironment(active.environment, this.#config)
        : await claudeProviderEnvironment(
            active.environment,
            this.#config,
            this.#context.providerState,
          );
      await this.#checkWarmFreshness(environment);
      await this.#applySelection();
      // An input that only says why Claude started a turn of its own is not sent back to it.
      const inputs = this.#live
        ? run.inputs.filter((input) => !this.#work.took(backgroundWakeId(input)))
        : run.inputs;
      if (!run.maintenance && (inputs.length > 0 || run.inputs.length === 0))
        await this.#pushTurnInputs(active, inputs, run, run.attachments);
      active.sawInit = this.#live !== undefined;
      active.usageBaseline = this.#ledger;
      active.usageBaselineKnown = !this.#live || this.#ledger !== undefined;
      // The Runner reads workflow progress through the account's transcript
      // tree, including when the engine has a private worker home.
      const profile = this.#resolveClaudeConfigDir(environment);
      this.#lastClaudeConfigDir = profile;
      if (profile)
        active.workflows.sessionRoot = workflowSessionRoot(
          profile,
          await realpath(this.#context.workspacePath),
          this.#providerSessionReference,
        );
      if (this.#live) {
        activeLive = this.#live;
        active.stderrCollector = activeLive.stderrCollector;
        this.#applyTitle(activeLive);
        active.sawInit = true;
        active.query = activeLive.query;
        if (!active.started && !active.terminal) {
          active.onWorking?.();
        }
        await this.#attach(active, activeLive);
        for (const msg of active.initialMessages) activeLive.input.push(msg);
        active.input.drainTo(activeLive.input);
        active.input = activeLive.input;
        // Another Run already showed the whole turn this one was started for.
        if (inputs.length === 0 && !run.maintenance && active.takenTurns === 0)
          this.#endAlreadyShown(active);
        await this.#settled!.promise;
      } else {
        if (profile && this.#context.providerState.kind === "isolated")
          await pointToPersonInstructions(profile, environment.HOME ?? homedir()).catch(
            (error: unknown) =>
              this.#log?.("warn", "claude.person_instructions_missing", {
                error: error instanceof Error ? error.message : String(error),
              }),
          );
        if (profile && this.#hasProviderTranscript)
          active.usageBaseline = await readClaudeRunningCount(
            profile,
            this.#providerSessionReference,
          );
        const resumeSessionAt = await this.#resumeSessionAt(
          profile,
          run.inputs.some(
            ({ author }) => author.kind === "platform" && recoveryNoteCauses.has(author.cause),
          ),
        );
        let permissionOverride: PermissionMode | undefined;
        if (this.#context.accessMode === "full-access") {
          const limits = await this.#readModeLimits(profile);
          permissionOverride =
            this.#bypassFallback ??
            (limits.bypassDisabled ? this.#fallBackFromBypass(limits) : undefined);
        }

        const runAttempt = async (): Promise<void> => {
          this.#settled = new Deferred<void>();
          active.transportError = undefined;
          active.sawInit = false;
          activeLive = await this.#openLiveQuery(
            active,
            environment,
            resumeSessionAt,
            permissionOverride,
          );
          active.query = activeLive.query;
          this.#applyTitle(activeLive);
          if (startupTimer) clearTimeout(startupTimer);
          const initDeadlineMs =
            this.#dependencies.initializeTimeoutMs ?? claudeQueryInitializeTimeoutMs;
          startupTimer = setTimeout(() => {
            if (active.sawInit || active.terminal) return;
            active.startupTimedOut = true;
            this.#abortActive(active, new Error("Claude runtime startup timed out"));
          }, initDeadlineMs);
          startupTimer.unref();
          await this.#settled.promise;
        };

        await runAttempt();

        // If Full access (bypassPermissions) was refused before init by a non-root
        // policy check, retry once in the mode it falls back to.
        if (
          !active.terminal &&
          !active.interrupted &&
          !active.sawInit &&
          !active.startupTimedOut &&
          this.#context.accessMode === "full-access" &&
          permissionOverride === undefined
        ) {
          const stderr = await this.#flushStderr(active, activeLive);
          const errText =
            active.transportError instanceof Error
              ? active.transportError.message
              : active.transportError
                ? String(active.transportError)
                : "";
          const combined = `${errText}\n${stderr}`;
          if (isClaudeBypassPermissionsDisabledText(combined)) {
            this.#reusable = true;
            permissionOverride = this.#fallBackFromBypass(await this.#readModeLimits(profile));
            if (activeLive) {
              activeLive.superseded = true;
              await this.#closeQuery(activeLive);
            }
            await runAttempt();
          }
        }
      }

      if (active.transportError) throw active.transportError;

      if (!active.terminal) {
        const stderr = await this.#flushStderr(active, activeLive);
        if (active.interrupted) this.#publishInterrupted(active);
        else if (active.startupTimedOut) {
          this.#publishFailure(
            active,
            new OpensteerError({
              code: "timeout",
              message: "Claude runtime did not initialize before the startup deadline",
              retryable: true,
            }),
          );
        } else if (active.rootRefusalDetected || isClaudeRootRefusalText(stderr)) {
          this.#publishFailure(
            active,
            new OpensteerError({
              code: "harness_error",
              message: claudeRootRefusalGuidance(),
              retryable: false,
            }),
          );
        } else if (
          active.conversationNotFoundDetected ||
          isClaudeConversationNotFoundText(stderr)
        ) {
          this.#publishFailure(
            active,
            new OpensteerError({
              code: harnessSessionBrokenFailureCode,
              message:
                "Claude Code could not find this conversation to resume. Opensteer will start a fresh Claude session with this thread's context.",
              retryable: true,
            }),
          );
        } else {
          const message = stderr
            ? `Claude runtime ended without a terminal result\n\nClaude runtime stderr:\n${stderr}`
            : "Claude runtime ended without a terminal result";
          this.#publishFailure(
            active,
            new OpensteerError({
              code: "harness_error",
              message,
              retryable: true,
            }),
          );
        }
      }
    } catch (error) {
      if (!active.terminal) {
        const stderr = await this.#flushStderr(active, activeLive);
        if (active.interrupted) this.#publishInterrupted(active);
        else if (active.startupTimedOut) {
          this.#publishFailure(
            active,
            new OpensteerError({
              cause: error,
              code: "timeout",
              message: "Claude runtime did not initialize before the startup deadline",
              retryable: true,
            }),
          );
        } else {
          const converted = toHarnessTransportError(error, "Claude turn failed");
          const combined = `${converted.message}\n${stderr}`;
          if (active.rootRefusalDetected || isClaudeRootRefusalText(combined)) {
            this.#publishFailure(
              active,
              new OpensteerError({
                cause: error,
                code: "harness_error",
                message: claudeRootRefusalGuidance(),
                retryable: false,
              }),
            );
          } else if (
            active.conversationNotFoundDetected ||
            isClaudeConversationNotFoundText(combined)
          ) {
            this.#publishFailure(
              active,
              new OpensteerError({
                cause: error,
                code: harnessSessionBrokenFailureCode,
                message:
                  "Claude Code could not find this conversation to resume. Opensteer will start a fresh Claude session with this thread's context.",
                retryable: true,
              }),
            );
          } else {
            const cleanMessage = stripEdeDiagnosticLines(converted.message) || converted.message;
            const message = stderr
              ? `${cleanMessage}\n\nClaude runtime stderr:\n${stderr}`
              : cleanMessage;
            this.#publishFailure(
              active,
              new OpensteerError({
                cause: error,
                code: converted.code,
                message,
                retryable: converted.retryable,
              }),
            );
          }
        }
      }
    } finally {
      if (startupTimer) clearTimeout(startupTimer);
      if (active.endTimer) clearTimeout(active.endTimer);
      if (active.stopping) await active.stopping;
      if (active.interrupted || active.startupTimedOut || !this.#reusable) {
        await this.#closeQuery(activeLive ?? this.#live);
      }
      delete active.query;
    }
  }

  /** A Run whose turn an earlier Run took and showed has nothing left to say. */
  #endAlreadyShown(active: ActiveTurn): void {
    this.#ensureRunStarted(active);
    this.#completeRun(active);
  }

  /** Names the conversation in Claude's own list after the task. */
  #applyTitle(live: LiveQuery): void {
    const title = claudeSessionTitle(this.#context.title);
    if (!title || title === this.#title) return;
    this.#title = title;
    // `rename_session` is a control request the SDK sends but does not type.
    const request: unknown = Reflect.get(live.query, "request");
    if (typeof request !== "function") return;
    void Promise.resolve(
      Reflect.apply(request, live.query, [{ source: "host", subtype: "rename_session", title }]),
    ).catch(() => {
      if (this.#title === title) this.#title = undefined;
    });
  }

  /** The message with the last skill it names as a command Claude runs. */
  async #withSkills(message: SDKUserMessage): Promise<SDKUserMessage> {
    const { content } = message.message;
    if (typeof content === "string" || message.origin?.kind !== "human") return message;
    const last = content.at(-1);
    // A command takes the rest of the message as its arguments, as the person wrote them.
    if (last?.type === "text" && opensWithSlashCommand(last.text)) return message;
    const known = new Set([
      ...this.#mentionable,
      ...(this.#context.skills?.skills ?? []).map((skill) => skill.fullName),
    ]);
    const mentioned = new Set(
      content
        .flatMap((block) => (block.type === "text" ? claudeSkillMentions(block.text) : []))
        .filter((name) => known.has(name)),
    );
    if (mentioned.size === 0) return message;
    const targets = new Map<string, ClaudeSkillTarget>();
    for (const name of mentioned)
      // Only a message that names several needs to know which Claude may not load by itself.
      targets.set(name, mentioned.size > 1 ? await this.#skillTarget(name) : {});
    return withClaudeSkillDispatch(message, targets);
  }

  async #skillTarget(name: string): Promise<ClaudeSkillTarget> {
    const selected = this.#context.skills?.skills.find((skill) => skill.fullName === name);
    const folders = selected
      ? [selected.path]
      : [
          join(this.#context.workspacePath, ".claude", "skills", name),
          ...(this.#lastClaudeConfigDir ? [join(this.#lastClaudeConfigDir, "skills", name)] : []),
        ];
    for (const folder of folders) {
      const path = join(folder, "SKILL.md");
      const text = await readFile(path, "utf8").catch(() => undefined);
      if (text === undefined) continue;
      const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/u.exec(text)?.[1] ?? "";
      return /^disable-model-invocation:\s*true\s*$/mu.test(frontmatter)
        ? { userOnlyPath: path }
        : {};
    }
    return {};
  }

  async #pushTurnInputs(
    active: ActiveTurn,
    inputs: readonly HarnessInput[],
    turn: Pick<HarnessRunInput, "context" | "reports">,
    attachments?: ReadonlyMap<string, ResolvedAttachment>,
  ): Promise<void> {
    if (inputs.length === 0) {
      throw new OpensteerError({
        code: "bad_request",
        message: "Claude turn inputs cannot be empty",
      });
    }
    const reportPrompt = harnessTurnPreamble(turn, (input) =>
      contentToPrompt(input, attachments, false),
    );
    const initialContext = initialContinuationContextPrompt(this.#context);
    const deliveryImageCount = inputs.reduce(
      (count, input) => count + resolvedInputParts(input, attachments).images.length,
      0,
    );
    const prompts = inputs.map((input) => contentToPrompt(input, attachments));
    assertClaudeInputBytes(
      [
        ...prompts,
        ...(reportPrompt ? [reportPrompt] : []),
        currentRunContextPrompt(this.#context.machineAccessNotice),
        ...(initialContext ? [initialContext] : []),
      ],
      maxTurnInputBytes,
    );
    for (const [index, input] of inputs.entries()) {
      await this.#pushInput(active, input, {
        attachments,
        deliveryImageCount,
        ...(index === 0 && initialContext ? { initialContext } : {}),
        ...(index === 0 && reportPrompt ? { reportPrompt } : {}),
        ...(index === inputs.length - 1
          ? { currentRunContext: this.#context.machineAccessNotice }
          : {}),
        shouldQuery: index === inputs.length - 1,
      });
    }
  }

  async #pushInput(
    active: ActiveTurn,
    input: HarnessInput,
    options: {
      readonly attachments?: ReadonlyMap<string, ResolvedAttachment> | undefined;
      readonly initialContext?: string;
      readonly currentRunContext?: string;
      readonly priority?: SDKUserMessage["priority"];
      readonly prompt?: string;
      readonly reportPrompt?: string;
      readonly signal?: AbortSignal | undefined;
      readonly shouldQuery: boolean;
      /** A message steered into the Run, which the Run then owes an answer. */
      readonly steered?: boolean;
      /** Images across every message of this delivery, which share one request. */
      readonly deliveryImageCount?: number;
    },
  ): Promise<void> {
    const projected = options.prompt ?? contentToPrompt(input, options.attachments);
    const command = options.prompt ? undefined : slashCommandText(input, options.attachments);
    // Claude runs a command only from the last text block, exactly as the person wrote it, so
    // what Opensteer adds goes in a block of its own before it.
    const prompt =
      command === undefined
        ? options.reportPrompt
          ? `${options.reportPrompt}\n\n${projected}`
          : projected
        : command;
    assertClaudeInputBytes(
      options.currentRunContext
        ? [prompt, currentRunContextPrompt(options.currentRunContext)]
        : [prompt],
      maxTurnInputBytes,
    );
    const images = resolvedInputParts(input, options.attachments).images;
    const blocks: ClaudeContentBlock[] = [];
    if (options.initialContext) blocks.push({ text: options.initialContext, type: "text" });
    const context = [
      command !== undefined || images.length > 0 ? options.reportPrompt : undefined,
      command === undefined ? undefined : claudeCommandContext(input),
    ].filter((text): text is string => Boolean(text));
    if (context.length > 0) blocks.push({ text: context.join("\n\n"), type: "text" });
    if (images.length === 0) blocks.push({ text: prompt, type: "text" });
    else {
      const maxBytes = nativeImageBase64Budget({
        count: options.deliveryImageCount ?? images.length,
        perImage: claudeImageMaxBase64,
        total: claudeDeliveryImageMaxBase64,
      });
      // One image at a time keeps decoding memory bounded to a single picture.
      for (const part of resolvedInputSequence(input, options.attachments)) {
        if (part.type === "text") {
          if (command === undefined) blocks.push({ text: part.text, type: "text" });
          continue;
        }
        const prepared = await prepareNativeImage(part.attachment, {
          ...claudeNativeImageLimits,
          maxBytes,
        });
        blocks.push({
          source: {
            data: prepared.bytes.toString("base64"),
            media_type: claudeImageMediaType(prepared.mediaType),
            type: "base64",
          },
          type: "image",
        });
      }
      if (command !== undefined) blocks.push({ text: command, type: "text" });
    }
    // A client uuid lets each result say which of these messages it consumed.
    const uuid = randomUUID();
    const built = contentToUserMessage(input, prompt, { ...options, blocks, uuid });
    // The first process of a session has not listed the person's skills yet.
    const sdkMessage =
      this.#live || options.steered || active.query ? await this.#withSkills(built) : built;
    if (options.signal?.aborted)
      throw new OpensteerError({
        code: "conflict",
        message: "Claude input was cancelled before delivery",
      });
    if (active.interrupted || active.terminal)
      throw new OpensteerError({
        code: "conflict",
        message: "Claude input stream is already closed",
      });
    if (!options.shouldQuery) active.contextOnly.add(uuid);
    else {
      active.promptUuids.add(uuid);
      active.unread.add(uuid);
      if (options.steered) active.unanswered.add(uuid);
    }
    if (options.steered) {
      this.#releaseHeldText();
      this.#stopCandidate = undefined;
    }
    this.#protocolLogger.logOutgoing("user.message", {
      uuid,
      shouldQuery: options.shouldQuery,
      steered: options.steered === true,
      priority: options.priority ?? null,
      originKind: sdkMessage.origin?.kind ?? null,
      blockCount: blocks.length,
    });
    if (!options.steered && !active.query) {
      active.initialMessages.push(sdkMessage);
    } else {
      active.input.push(sdkMessage);
    }
  }

  #queryOptions(
    environment: Record<string, string | undefined>,
    abortController: AbortController,
    config: {
      readonly mcpServers?: Record<string, McpServerConfig>;
      readonly omitMcpServers?: boolean;
      readonly permissionOverride?: PermissionMode;
      readonly resumeSessionAt?: string | undefined;
      readonly onSpawned?: (child: SupervisedProcess, stderrCollector: StderrTailCollector) => void;
    } = {},
  ): Omit<Options, "maxTurns" | "maxBudgetUsd"> {
    const access = config.permissionOverride
      ? {
          allowDangerouslySkipPermissions: config.permissionOverride === "bypassPermissions",
          permissionMode: config.permissionOverride,
        }
      : claudeAccessModeConfiguration(this.#context.accessMode);
    const systemAppend = this.#systemPromptAppend();
    const opensteerTools = this.#context.agentTools.tools.map((name) => `mcp__opensteer__${name}`);
    const { options: selectedOptions } = this.#context.modelSelection;
    const resumeSessionAt = config.resumeSessionAt;
    const title = claudeSessionTitle(this.#context.title);
    if (!this.#hasProviderTranscript) this.#title = title;
    const options: Omit<Options, "maxTurns" | "maxBudgetUsd"> = {
      abortController,
      // The Host plan is the authority for product tools. Letting
      // Claude ask again would turn a durable capability decision into
      // provider-specific approval noise; the Host still reauthorizes every
      // actual call against the live Run binding.
      allowedTools: [...new Set(["ToolSearch", backgroundWaitTool, ...opensteerTools])],
      canUseTool: async (name, input, options) => {
        const current = await this.#awaitRun();
        return current
          ? this.#canUseTool(current)(name, input, options)
          : { behavior: "deny", interrupt: true, message: "The Claude session is closed" };
      },
      hooks: {
        // Bypassed and allowed tools ask nobody, so this is where a tool waits for a Run.
        PreToolUse: [
          {
            hooks: [
              async () => {
                // Claude lets a tool go once its hook runs out of time, so this answers first.
                const run = await Promise.race([
                  this.#awaitRun(),
                  delay((claudeRunWaitSeconds - 60) * 1_000, undefined, { ref: false }),
                ]);
                if (
                  run &&
                  !run.maintenance &&
                  !run.interrupted &&
                  !run.abortController.signal.aborted
                )
                  return {};
                return {
                  hookSpecificOutput: {
                    hookEventName: "PreToolUse",
                    permissionDecision: "deny",
                    permissionDecisionReason: "Nothing is running this task now.",
                  },
                };
              },
            ],
            timeout: claudeRunWaitSeconds,
          },
        ],
        Stop: [{ hooks: [this.#noteScheduledJobs] }],
      },
      onElicitation: (request, options) => this.#onElicitation(request, options),
      onUserDialog: (request, options) => this.#onUserDialog(request, options),
      supportedDialogKinds: ["resume_return"],
      cwd: this.#context.workspacePath,
      additionalDirectories: [
        ...this.#context.writableRoots.filter((root) => root !== this.#context.workspacePath),
        ...(this.#context.attachmentDirectory ? [this.#context.attachmentDirectory] : []),
        ...(this.#skillPlugin?.looseRoot ? [this.#skillPlugin.looseRoot] : []),
      ],
      env: {
        ...environment,
        ENABLE_TOOL_SEARCH: "true",
        ...(environment.BASH_MAX_TIMEOUT_MS === undefined
          ? { BASH_MAX_TIMEOUT_MS: String(claudeMaxCommandMs) }
          : {}),
        CLAUDE_CODE_TASK_LIST_ID: claudeTaskListId(environment, this.#context.threadId),
        ...(this.#hasProviderTranscript && environment.MCP_CONNECTION_NONBLOCKING === undefined
          ? { MCP_CONNECTION_NONBLOCKING: "0" }
          : {}),
      },
      // A resumed session keeps its stored title, so `#applyTitle` renames that one.
      ...(title ? { title } : {}),
      promptSuggestions: false,
      includePartialMessages: true,
      thinking: claudeThinks(this.#context.modelSelection)
        ? { type: "adaptive", display: "summarized" }
        : { type: "disabled" },
      // Opensteer's servers join the person's own; when two-phase registration
      // is active, `mcpServers` is registered post-init via `setMcpServers()`.
      ...(config.omitMcpServers
        ? {}
        : {
            mcpServers: config.mcpServers ?? this.#buildMcpServers(abortController),
            // `privateMcpConfig` moves them off the command line, and Claude Code before 2.1.326
            // takes them no other way.
            mcpServersDelivery: "argv" as const,
          }),
      // A catalog folds a foreign endpoint's spelling onto the canonical pair
      // and keeps the original as `nativeModelId`; that original is the only
      // string such an account answers to. Claude Code's own catalog sets none.
      model: claudeModel(this.#context.modelSelection),
      pathToClaudeCodeExecutable: this.#dependencies.executable,
      permissionMode: access.permissionMode,
      ...(access.allowDangerouslySkipPermissions ? { allowDangerouslySkipPermissions: true } : {}),
      ...(this.#skillPlugin
        ? {
            plugins: this.#skillPlugin.paths.map((path) => ({
              path,
              skipMcpDiscovery: true,
              type: "local" as const,
            })),
          }
        : {}),
      persistSession: true,
      // Claude Code runs as the person installed it: their settings, hooks,
      // instruction files, MCP servers, skills, plugins and full tool set. On a
      // private profile `CLAUDE_CONFIG_DIR` is that profile's home, so "user"
      // reads the profile's own settings.
      settingSources: ["user", "project", "local"],
      systemPrompt: {
        append: systemAppend,
        excludeDynamicSections: true,
        preset: "claude_code",
        type: "preset",
      },
      stderr: (chunk) => {
        this.#protocolLogger.logStderr(chunk);
        this.#activeTurn?.stderr.append(chunk);
      },
      // The Runner's containment and the process supervisor have to enclose the
      // whole harness process tree, and a custom spawn is the SDK's only seam
      // for that. The SDK reads nothing but stdin and stdout from what this
      // returns — the `stderr` option above is wired by the spawn it replaces —
      // so stderr is drained through `createStderrTailCollector` here.
      spawnClaudeCodeProcess: ({ args, command, cwd, env, signal }) => {
        const spawnEnvironment: Record<string, string> = {};
        for (const [name, value] of Object.entries(env)) {
          if (value !== undefined) spawnEnvironment[name] = value;
        }
        const mcpConfig = privateMcpConfig(
          args,
          this.#context.threadStateDirectory,
          this.#context.worker?.mcpConfig,
        );
        let supervised: SupervisedProcess;
        try {
          // The wrapper runs last so the Runner's containment sees the complete
          // command: every provider flag the SDK added is already in place.
          const launch = this.#context.wrapProcessLaunch({
            args: mcpConfig.args,
            cwd: cwd ?? this.#context.workspacePath,
            environment: spawnEnvironment,
            executable: this.#context.worker?.executable ?? command,
          });
          supervised = launch.start?.(signal) ?? spawnSupervised({ ...launch, signal });
        } catch (error) {
          mcpConfig.remove();
          throw error;
        }
        // The supervisor exits only once the whole tree has, so nothing can
        // still be reading the file when it goes.
        void supervised.exited.then(mcpConfig.remove, mcpConfig.remove);
        const stderrCollector = createStderrTailCollector(supervised.child.stderr, {
          maxChars: maxStderrBytes,
          maxLines: 512,
          protocolLogger: this.#protocolLogger,
          secrets: engineDiagnosticSecrets(spawnEnvironment, 4),
          onLine: (line) => {
            this.#activeTurn?.stderr.append(`${line}\n`);
          },
        });
        config.onSpawned?.(supervised, stderrCollector);
        return supervisedSdkProcess(supervised);
      },
      ...(this.#hasProviderTranscript
        ? {
            resume: this.#providerSessionReference,
            ...(resumeSessionAt ? { resumeSessionAt } : {}),
          }
        : { sessionId: this.#providerSessionReference }),
      // The Host admits only a level Claude Code listed for this model.
      ...claudeEffortOptions(selectedOptions),
      // Flag settings opt into fast mode and surface thinking summaries in SDK output.
      settingsDelivery: claudeSettingsDelivery,
      settings: {
        showThinkingSummaries: true,
        ...deniedClaudeMcpServers(this.#context.mcpServersOff),
        // A worker's workspace is on another filesystem, where hooks cannot run.
        ...(this.#context.worker ? { disableAllHooks: true } : {}),
        ...(selectedOptions[claudeFastModeOptionId] === true ? { fastMode: true } : {}),
        ...(selectedOptions[claudeUltracodeOptionId] === true ? { ultracode: true } : {}),
      },
    };
    return options;
  }

  /** Claude's own list of its wake-ups, `/loop` and cron jobs, whole as each turn ends. */
  readonly #noteScheduledJobs: HookCallback = async (input) => {
    if (input.hook_event_name === "Stop" && input.session_crons)
      this.#work.schedule(input.session_crons as readonly ClaudeSessionCron[]);
    return {};
  };

  async #onElicitation(
    request: ElicitationRequest,
    options: { readonly signal: AbortSignal; readonly requestId: string },
  ): Promise<ElicitationResult> {
    this.#protocolLogger.logIncoming("elicitation.request", {
      requestId: options.requestId,
      serverName: request.serverName,
      mode: request.mode ?? "form",
    });
    const active = this.#activeTurn;
    if (
      !active ||
      active.maintenance ||
      active.terminal ||
      active.interrupted ||
      active.abortController.signal.aborted ||
      options.signal.aborted
    ) {
      return { action: "cancel" };
    }
    this.#ensureRunStarted(active);
    const callId = `mcp-elicitation:${options.requestId}`;

    if (request.mode === "url") {
      const requestId = createId("request");
      const detail = [
        request.description,
        request.message,
        request.url ? `URL: ${request.url}` : undefined,
      ]
        .filter((value): value is string => Boolean(value))
        .join("\n\n");
      const responses = new Map<
        string,
        { readonly result: ElicitationResult; readonly rememberKey?: string }
      >([
        ["accept", { result: { action: "accept" } }],
        ["decline", { result: { action: "decline" } }],
        ["cancel", { result: { action: "cancel" } }],
      ]);
      return this.#openElicitationChoiceRequest(
        requestId,
        callId,
        request.title ?? request.displayName ?? `${request.serverName} requires action`,
        detail,
        [
          { hint: "allow-once", id: "accept", label: "Allow" },
          { hint: "reject-once", id: "decline", label: "Decline" },
          { hint: "reject-once", id: "cancel", label: "Cancel" },
        ],
        responses,
        options.signal,
      );
    }

    const fields = parseElicitationSchemaFields(request.requestedSchema);
    if (fields === null) {
      this.#protocolLogger.logMeta("elicitation_unsupported_schema", {
        serverName: request.serverName,
      });
      return { action: "cancel" };
    }
    if (fields.length === 0) {
      const rememberKey = `${request.serverName}\u0000${request.message}`;
      if (this.#acceptedElicitations.has(rememberKey)) {
        return { action: "accept", content: {} };
      }
      const requestId = createId("request");
      const detail = [request.description, request.message]
        .filter((value): value is string => Boolean(value))
        .join("\n\n");
      const responses = new Map<
        string,
        { readonly result: ElicitationResult; readonly rememberKey?: string }
      >([
        ["allow-once", { result: { action: "accept", content: {} } }],
        ["allow-run", { result: { action: "accept", content: {} }, rememberKey }],
        ["reject", { result: { action: "decline" } }],
      ]);
      return this.#openElicitationChoiceRequest(
        requestId,
        callId,
        request.title ?? request.displayName ?? `Allow ${request.serverName}?`,
        detail,
        [
          { hint: "allow-once", id: "allow-once", label: "Allow once" },
          { hint: "allow-for-run", id: "allow-run", label: "Allow for this session" },
          { hint: "reject-once", id: "reject", label: "Decline" },
        ],
        responses,
        options.signal,
      );
    }

    const requestId = createId("request");
    return new Promise<ElicitationResult>((resolveElicitation) => {
      const abort = () => {
        const pending = this.#pendingRequests.get(requestId);
        if (!pending) return;
        this.#pendingRequests.delete(requestId);
        pending.abort();
        if (!this.#publisher.streamClosed) {
          this.#publish({
            data: { reason: "source-closed", requestId },
            type: "request.cancelled",
          });
        }
        resolveElicitation({ action: "cancel" });
      };
      this.#pendingRequests.set(requestId, {
        abort: () => options.signal.removeEventListener("abort", abort),
        fields,
        resolve: resolveElicitation,
        type: "elicitation-form",
      });
      this.#publish({
        data: {
          request: this.#pendingRequest(
            requestId,
            callId,
            "harness.input",
            {
              fields: fields.map(({ field }) => field),
              kind: "form",
              title: request.title ?? request.displayName ?? request.message,
            },
            undefined,
          ),
        },
        type: "request.opened",
      });
      options.signal.addEventListener("abort", abort, { once: true });
      if (options.signal.aborted) abort();
    });
  }

  #openElicitationChoiceRequest(
    requestId: RequestId,
    callId: string,
    title: string,
    detail: string,
    requestOptions: Extract<PendingRequest["presentation"], { kind: "choice" }>["options"],
    responses: ReadonlyMap<
      string,
      { readonly result: ElicitationResult; readonly rememberKey?: string }
    >,
    signal: AbortSignal,
  ): Promise<ElicitationResult> {
    return new Promise<ElicitationResult>((resolveElicitation) => {
      const abort = () => {
        const pending = this.#pendingRequests.get(requestId);
        if (!pending) return;
        this.#pendingRequests.delete(requestId);
        pending.abort();
        if (!this.#publisher.streamClosed) {
          this.#publish({
            data: { reason: "source-closed", requestId },
            type: "request.cancelled",
          });
        }
        resolveElicitation({ action: "cancel" });
      };
      this.#pendingRequests.set(requestId, {
        abort: () => signal.removeEventListener("abort", abort),
        responses,
        resolve: resolveElicitation,
        type: "elicitation-choice",
      });
      this.#publish({
        data: {
          request: this.#pendingRequest(
            requestId,
            callId,
            "harness.approval",
            {
              detail,
              kind: "choice",
              options: requestOptions,
              risk: "medium",
              title,
            },
            undefined,
          ),
        },
        type: "request.opened",
      });
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort();
    });
  }

  async #onUserDialog(
    request: UserDialogRequest,
    options: { readonly signal: AbortSignal; readonly requestId: string },
  ): Promise<UserDialogResult> {
    this.#protocolLogger.logIncoming("user_dialog.request", {
      requestId: options.requestId,
      dialogKind: request.dialogKind,
    });
    const active = this.#activeTurn;
    if (
      request.dialogKind !== "resume_return" ||
      !active ||
      active.maintenance ||
      active.terminal ||
      active.interrupted ||
      active.abortController.signal.aborted ||
      options.signal.aborted
    ) {
      return { behavior: "cancelled" };
    }
    this.#ensureRunStarted(active);
    const ageMinutes =
      typeof request.payload.sessionAgeMinutes === "number" &&
      Number.isFinite(request.payload.sessionAgeMinutes)
        ? Math.max(0, Math.floor(request.payload.sessionAgeMinutes))
        : 0;
    const estimatedTokens =
      typeof request.payload.estimatedTokens === "number" &&
      Number.isFinite(request.payload.estimatedTokens)
        ? Math.max(0, Math.floor(request.payload.estimatedTokens))
        : 0;
    const ageText =
      ageMinutes >= 60 ? `${Math.floor(ageMinutes / 60)}h ${ageMinutes % 60}m` : `${ageMinutes}m`;
    const prompt = `This session is ${ageText} old and uses ${estimatedTokens.toLocaleString("en-US")} tokens. Compact it before continuing?`;
    const question: ParsedQuestion = {
      id: "question_1",
      providerPrompt: prompt,
      question: {
        choices: [
          {
            description: "Resume with a summary and use fewer tokens.",
            label: claudeResumeCompactLabel,
            value: claudeResumeCompactLabel,
          },
          {
            description: "Resume without changing the conversation.",
            label: claudeResumeKeepHistoryLabel,
            value: claudeResumeKeepHistoryLabel,
          },
          {
            description: "Keep full history and skip future resume prompts.",
            label: claudeResumeNeverAskLabel,
            value: claudeResumeNeverAskLabel,
          },
        ],
        custom: false,
        id: "question_1",
        multiSelect: false,
        prompt,
        secret: false,
      },
    };
    const requestId = createId("request");
    const callId = request.toolUseID ?? `user-dialog:${options.requestId}`;
    return new Promise<UserDialogResult>((resolveDialog) => {
      const abort = () => {
        const pending = this.#pendingRequests.get(requestId);
        if (!pending) return;
        this.#pendingRequests.delete(requestId);
        pending.abort();
        if (!this.#publisher.streamClosed) {
          this.#publish({
            data: { reason: "source-closed", requestId },
            type: "request.cancelled",
          });
        }
        resolveDialog({ behavior: "cancelled" });
      };
      this.#pendingRequests.set(requestId, {
        abort: () => options.signal.removeEventListener("abort", abort),
        questions: [question],
        resolve: resolveDialog,
        type: "user-dialog",
      });
      this.#publish({
        data: {
          request: this.#pendingRequest(
            requestId,
            callId,
            "harness.input",
            {
              fields: [question.question],
              kind: "form",
              title: "Resume session",
            },
            undefined,
          ),
        },
        type: "request.opened",
      });
      options.signal.addEventListener("abort", abort, { once: true });
      if (options.signal.aborted) abort();
    });
  }

  #waitForBackgroundCommands(query: AbortController, ids: readonly string[], waiting: boolean) {
    const active = this.#activeTurn;
    return this.#backgroundChanges.run(async () => {
      const current =
        active &&
        this.#activeTurn === active &&
        this.#live?.abort === query &&
        !active.maintenance &&
        !active.terminal &&
        !active.interrupted &&
        !active.abortController.signal.aborted
          ? active
          : undefined;
      const earlier = new Set(current && this.#work.runningIds());
      const live = new Set([
        ...earlier,
        ...(current
          ? [...current.background].filter(
              (id) => current.nodes.state(`task:${id}`)?.kind === "task",
            )
          : []),
      ]);
      const requested = new Set(ids);
      const unknown = [...requested].filter((id) => !live.has(id));
      if (!current || unknown.length > 0) {
        return {
          isError: true,
          content: [
            {
              type: "text" as const,
              text: `Unknown or stale background command IDs: ${unknown.join(", ") || "(none)"}. Live IDs: ${[...live].join(", ") || "(none)"}.`,
            },
          ],
        };
      }
      for (const id of requested) {
        if (!earlier.has(id)) current.nodes.update(`task:${id}`, { awaited: waiting });
        else if (waiting) current.awaitedEarlier.add(id);
        else current.awaitedEarlier.delete(id);
      }
      this.#publishBackgroundPhase(current);
      return {
        content: [
          {
            type: "text" as const,
            text: waiting
              ? "Marked background commands awaited."
              : "Cleared background command waits.",
          },
        ],
      };
    });
  }

  #canUseTool(active: ActiveTurn): CanUseTool {
    return async (toolName, input, options) => {
      if (active.maintenance) {
        active.transportError = new Error("Unexpected tool use during compaction");
        this.#abortActive(active, active.transportError);
        return { behavior: "deny", interrupt: true, message: "Compaction cannot use tools" };
      }
      if (
        active.terminal ||
        active.interrupted ||
        active.abortController.signal.aborted ||
        options.signal.aborted
      ) {
        return { behavior: "deny", interrupt: true, message: "Opensteer interrupted the turn" };
      }
      this.#ensureRunStarted(active);
      // Starting a subagent is not itself an action: everything it does asks.
      // A plugin safety check can still require approval of the launch itself.
      if ((toolName === "Agent" || toolName === "Task") && !options.decisionReason) {
        return { behavior: "allow", updatedInput: { ...input } };
      }
      const nodeId = await this.#requestingNode(active, options);
      if (
        active.terminal ||
        active.interrupted ||
        active.abortController.signal.aborted ||
        options.signal.aborted
      )
        return { behavior: "deny", interrupt: true, message: "Opensteer interrupted the turn" };
      if (toolName === "AskUserQuestion") {
        return this.#requestInput(input, options, nodeId);
      }
      return this.#requestApproval(toolName, input, options, active, nodeId);
    };
  }

  async #requestingNode(
    active: ActiveTurn,
    options: Parameters<CanUseTool>[2],
  ): Promise<ExecutionNodeId | undefined> {
    const lookup = () => {
      const key =
        (options.agentID ? active.agentCalls.get(options.agentID) : undefined) ??
        active.childToolCalls.get(options.toolUseID);
      return key === undefined ? undefined : active.nodes.nodeId(key);
    };
    const known = lookup();
    if (known || !options.agentID || options.signal.aborted) return known;
    return new Promise((resolveNode) => {
      const finish = () => {
        clearTimeout(timer);
        active.attributionListeners.delete(changed);
        options.signal.removeEventListener("abort", finish);
        active.abortController.signal.removeEventListener("abort", finish);
        resolveNode(lookup());
      };
      const changed = () => {
        if (lookup()) finish();
      };
      const timer = setTimeout(finish, subagentAttributionWaitMs);
      active.attributionListeners.add(changed);
      options.signal.addEventListener("abort", finish, { once: true });
      active.abortController.signal.addEventListener("abort", finish, { once: true });
      changed();
    });
  }

  #requestApproval(
    toolName: string,
    input: Readonly<Record<string, unknown>>,
    options: Parameters<CanUseTool>[2],
    active: ActiveTurn,
    nodeId: ExecutionNodeId | undefined,
  ): Promise<PermissionResult> {
    const reason = stripVTControlCharacters(options.decisionReason ?? "").trim();
    if (
      toolName === "Bash" &&
      this.#live?.permissionMode === "bypassPermissions" &&
      options.matchedAskRule === undefined &&
      isClaudeRemovalSafetyCheck(reason)
    )
      return Promise.resolve({ behavior: "deny", message: claudeRemovalRefusal(reason) });
    const requestId = createId("request");
    const callId = requireNonEmptyString(options.toolUseID, "Claude tool call id");
    // The person approves the command itself; Claude's own words only summarize it.
    const command = typeof input.command === "string" && input.command.trim() ? input.command : "";
    const summary = options.description ?? options.title;
    const detail = [
      command || summary || describeToolRequest(toolName, input),
      ...(command ? [summary] : []),
      reason,
    ]
      .filter((value): value is string => Boolean(value))
      .join("\n\n");
    const responses = new Map<string, PermissionResult>([
      [
        "allow-once",
        {
          behavior: "allow",
          decisionClassification: "user_temporary",
          updatedInput: { ...input },
        },
      ],
      [
        "reject",
        {
          behavior: "deny",
          decisionClassification: "user_reject",
          message: "The user denied this action",
        },
      ],
    ]);
    const requestOptions: Extract<PendingRequest["presentation"], { kind: "choice" }>["options"] = [
      { hint: "allow-once", id: "allow-once", label: "Allow once" },
    ];
    if (options.suggestions && options.suggestions.length > 0) {
      responses.set("allow-run", {
        behavior: "allow",
        decisionClassification: "user_permanent",
        updatedInput: { ...input },
        updatedPermissions: options.suggestions.map((suggestion) => ({
          ...suggestion,
          destination: "session",
        })),
      });
      requestOptions.push({
        hint: "allow-for-run",
        id: "allow-run",
        label: "Allow for this Run",
      });
    }
    requestOptions.push({ hint: "reject-once", id: "reject", label: "Reject" });
    return new Promise<PermissionResult>((resolvePermission) => {
      const abort = () => {
        const pending = this.#pendingRequests.get(requestId);
        if (!pending) return;
        this.#pendingRequests.delete(requestId);
        pending.abort();
        this.#publish({
          data: { reason: "source-closed", requestId },
          type: "request.cancelled",
        });
        resolvePermission({
          behavior: "deny",
          interrupt: active.interrupted || active.abortController.signal.aborted,
          message: "Opensteer cancelled the pending approval",
        });
      };
      this.#pendingRequests.set(requestId, {
        abort: () => options.signal.removeEventListener("abort", abort),
        responses,
        resolve: resolvePermission,
        type: "approval",
      });
      this.#publish({
        data: {
          request: this.#pendingRequest(
            requestId,
            callId,
            "harness.approval",
            {
              detail,
              kind: "choice",
              options: requestOptions,
              risk: classifyToolRisk(toolName),
              title: options.displayName ?? options.title ?? `Allow ${toolName}?`,
            },
            nodeId,
          ),
        },
        type: "request.opened",
      });
      options.signal.addEventListener("abort", abort, { once: true });
      if (options.signal.aborted) abort();
    });
  }

  #requestInput(
    input: Readonly<Record<string, unknown>>,
    options: Parameters<CanUseTool>[2],
    nodeId: ExecutionNodeId | undefined,
  ): Promise<PermissionResult> {
    const questions = parseQuestions(input);
    const requestId = createId("request");
    const callId = requireNonEmptyString(options.toolUseID, "Claude tool call id");
    const { signal } = options;
    return new Promise<PermissionResult>((resolvePermission) => {
      const abort = () => {
        const pending = this.#pendingRequests.get(requestId);
        if (!pending) return;
        this.#pendingRequests.delete(requestId);
        pending.abort();
        this.#publish({
          data: { reason: "source-closed", requestId },
          type: "request.cancelled",
        });
        resolvePermission({
          behavior: "deny",
          interrupt: true,
          message: "Opensteer cancelled the pending input request",
        });
      };
      this.#pendingRequests.set(requestId, {
        abort: () => signal.removeEventListener("abort", abort),
        input,
        questions,
        resolve: resolvePermission,
        type: "input",
      });
      this.#publish({
        data: {
          request: this.#pendingRequest(
            requestId,
            callId,
            "harness.input",
            {
              fields: questions.map(({ question }) => ({
                ...(question.choices ? { choices: question.choices } : {}),
                custom: question.custom,
                id: question.id,
                multiSelect: question.multiSelect,
                prompt: question.prompt,
                secret: question.secret,
              })),
              kind: "form",
              title: "More information needed",
            },
            nodeId,
          ),
        },
        type: "request.opened",
      });
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort();
    });
  }

  #pendingRequest(
    id: RequestId,
    callId: string,
    kind: "harness.approval" | "harness.input",
    presentation: PendingRequest["presentation"],
    nodeId: ExecutionNodeId | undefined,
  ): PendingRequest {
    const active = this.#activeTurn;
    if (!active || active.terminal) {
      throw new OpensteerError({
        code: "harness_error",
        message: "Claude opened a Request without an active turn",
      });
    }
    return {
      callId,
      cancellationReason: null,
      createdAt: new Date().toISOString(),
      id,
      kind,
      mode: "live",
      ...(nodeId ? { originatingNodeId: nodeId } : {}),
      originatingOccurrenceId: null,
      originatingRunId: active.runId,
      originatingThreadId: this.#context.threadId,
      payload: { kind },
      presentation,
      requestedBy: active.requestedBy,
      requiredActor: "requester",
      resolvedAt: null,
      resolvedBy: null,
      response: null,
      status: "pending",
    };
  }

  async #handleMessage(message: SDKMessage, active: ActiveTurn): Promise<void> {
    if (
      active.maintenance &&
      ((message.type === "assistant" &&
        message.message.content.some((block) => block.type === "tool_use")) ||
        (message.type === "stream_event" &&
          message.event.type === "content_block_start" &&
          message.event.content_block.type === "tool_use"))
    ) {
      active.transportError = new Error("Unexpected tool use during compaction");
      this.#abortActive(active, active.transportError);
      return;
    }

    if (active.terminal || active.interrupted) return;
    this.#watchRequest(message, active);
    // Claude reports where each uuid-stamped message is in its queue in a frame
    // the SDK does not type. Results already say which messages a turn consumed.
    const frame: string = message.type;
    if (frame === "command_lifecycle") {
      const uuid: unknown = Reflect.get(message, "command_uuid");
      const state: unknown = Reflect.get(message, "state");
      if (typeof uuid !== "string" || !active.promptUuids.has(uuid)) return;
      this.#reportsReading = true;
      if (state === "queued") return;
      active.unread.delete(uuid);
      // Claude took it off its queue unread, so no turn will answer it.
      if (state === "cancelled" || state === "discarded" || state === "refused")
        active.unanswered.delete(uuid);
      if (state !== "started") this.#endIfSettled(active);
      return;
    }

    // Mods can hold a tool call until someone interacts with a terminal pane.
    // Close the query via the failure path; interrupt may never be acknowledged.
    const subtype: unknown = Reflect.get(message, "subtype");
    if (message.type === "system" && subtype === "ui_panes") {
      const plugin = claudeFocusedPane(message);
      if (plugin) {
        this.#markUnusable(
          `The Claude Code plugin "${plugin}" is waiting for input in its terminal pane, which Opensteer cannot show. Disable the plugin for Opensteer sessions, or run the task in the Claude Code terminal.`,
        );
      }
      return;
    }

    if (message.type === "system" && message.subtype === "init") {
      if (
        typeof message.session_id === "string" &&
        message.session_id.length > 0 &&
        message.session_id !== this.#providerSessionReference
      ) {
        const previous = this.#providerSessionReference;
        this.#providerSessionReference = message.session_id;
        this.#protocolLogger.logMeta("session_id_adopted", {
          previous,
          adopted: message.session_id,
        });
        this.#log?.("info", "claude.session_id_adopted", {
          previous,
          adopted: message.session_id,
        });
        if (this.#lastClaudeConfigDir) {
          active.workflows.sessionRoot = workflowSessionRoot(
            this.#lastClaudeConfigDir,
            await realpath(this.#context.workspacePath),
            this.#providerSessionReference,
          );
        }
      }
      this.#validateInit(message);
      if (this.#live && message.permissionMode) {
        if (this.#live.permissionMode !== message.permissionMode) {
          this.#protocolLogger.logMeta("init_permission_mode_diff", {
            requested: this.#live.permissionMode,
            reported: message.permissionMode,
          });
        }
        const requested = this.#live.permissionMode;
        this.#live.permissionMode = message.permissionMode;
        if (!active.sawInit) await this.#tellMode(active, requested, message.permissionMode);
      }
      this.#checkTools(active, message.mcp_servers);
      if (
        !active.sawInit &&
        message.mcp_servers.some(({ name, status }) => name === "opensteer" && status === "pending")
      )
        void this.#checkPendingTools(active);
      // Every turn opens with its own init: one after the first is a turn a
      // finished task woke, or a message steered in, inside this same Run.
      if (active.sawInit && active.idle && !active.terminal) {
        active.idle = false;
        active.wakePending = false;
        active.queuedTurns = false;
        if (active.endTimer) clearTimeout(active.endTimer);
        this.#publish({ data: { phase: "turn" }, type: "run.phase" });
      }
      const firstInit = !active.sawInit;
      active.sawInit = true;
      this.#hasProviderTranscript = true;
      if (firstInit && !active.started && !active.terminal) {
        active.onWorking?.();
      }
      this.#flushPendingNotices(active);
      return;
    }
    if (message.type === "system" && message.subtype === "background_tasks_changed") {
      const previous = new Set(active.background);
      active.background.clear();
      for (const task of message.tasks)
        if (!task.ambient && !this.#work.owns(task.task_id))
          this.#backgroundTask(active, task.task_id, task.description, null, task.task_type);
      for (const taskId of previous) {
        const key = active.agentCalls.get(taskId) ?? `task:${taskId}`;
        if (!active.background.has(taskId) && active.nodes.nodeId(key)) active.wakePending = true;
      }
      this.#endIfSettled(active);
      return;
    }
    if (message.type === "system" && message.subtype === "task_updated") {
      if (message.patch.is_backgrounded === true) {
        this.#backgroundTask(
          active,
          message.task_id,
          message.patch.description ?? null,
          null,
          null,
        );
      }
      return;
    }
    if (message.type === "system" && message.subtype === "task_notification") {
      const key = active.agentCalls.get(message.task_id) ?? message.tool_use_id;
      if (
        !message.ambient &&
        !active.knownTasks.has(message.task_id) &&
        !(key && active.knownNodes.has(key)) &&
        !active.nodes.nodeId(`task:${message.task_id}`)
      ) {
        this.#bufferTaskFrame(active, message);
        return;
      }
      const workflowKey = active.workflowTasks.get(message.task_id);
      if (workflowKey) await active.workflows.update(workflowKey, message);
      this.#settleBackgroundTask(active, message);
      return;
    }
    // A compaction the person asked for reports its start ahead of the turn's init.
    if (this.#noteCompaction(message, active)) return;
    // Output-only pre-init guard: passive/system/plugin frames before `init`
    // (e.g. `hook_started`, `commands_changed`, unknown future system subtypes)
    // are logged and ignored; only turn-output frames before `init` are rejected
    // (while letting pre-init conversation-not-found / root-refusal results
    // flow to structured classification).
    if (!active.sawInit) {
      if (message.type === "result") {
        if (isClaudeConversationNotFoundResult(message)) {
          active.conversationNotFoundDetected = true;
          this.#publishFailure(
            active,
            new OpensteerError({
              code: harnessSessionBrokenFailureCode,
              message:
                "Claude Code could not find this conversation to resume. Opensteer will start a fresh Claude session with this thread's context.",
              retryable: true,
            }),
          );
          return;
        }
        const preInitResultText =
          message.subtype === "success" ? message.result : message.errors.join("\n");
        if (isClaudeRootRefusalText(preInitResultText)) {
          active.rootRefusalDetected = true;
          this.#publishFailure(
            active,
            new OpensteerError({
              code: "harness_error",
              message: claudeRootRefusalGuidance(),
              retryable: false,
            }),
          );
          return;
        }
      }
      if (isClaudeTurnOutputFrame(message)) {
        const frameTag = formatClaudeFrameTag(message);
        this.#protocolLogger.logMeta("unexpected_pre_init_output_frame", {
          type: message.type,
          subtype: typeof subtype === "string" ? subtype : null,
          frameTag,
        });
        this.#markUnusable(
          `Claude emitted turn-output event (${frameTag}) before its required initialization event`,
        );
      }
      this.#protocolLogger.logMeta("pre_init_passive_frame", {
        type: message.type,
        subtype: typeof subtype === "string" ? subtype : null,
      });
      this.#noteInformation(message, active);
      return;
    }

    if (message.type === "system" && message.subtype === "task_started") {
      active.knownTasks.add(message.task_id);
      if (claudeCommandTaskTypes.has(message.task_type ?? ""))
        this.#noteCommand(active, message.task_id, {
          callId: message.tool_use_id ?? null,
          label: message.description,
          taskType: message.task_type ?? null,
        });
      if (message.tool_use_id && !claudeCommandTaskTypes.has(message.task_type ?? "")) {
        const key = message.tool_use_id;
        active.agentCalls.set(message.task_id, key);
        const workflow = message.task_type === CLAUDE_WORKFLOW_TASK_TYPE;
        if (!active.knownNodes.has(key)) {
          active.nodes.ensure(key, {
            kind: workflow ? "workflow" : "subagent",
            nativeRef: message.task_id,
            originCallId: key,
            title: message.workflow_name ?? message.description,
            prompt: message.prompt ?? null,
            parentKey: message.parent_task_id
              ? (active.agentCalls.get(message.parent_task_id) ?? null)
              : null,
          });
          active.knownNodes.add(key);
        }
        active.nodes.update(key, {
          stopSupported: true,
          title: message.workflow_name ?? message.description,
          prompt: message.prompt ?? null,
        });
        if (message.parent_task_id) active.pendingParents.set(key, message.parent_task_id);
        if (workflow) {
          active.workflowTasks.set(message.task_id, key);
          active.background.add(message.task_id);
          active.backgroundSeen.add(message.task_id);
          await active.workflows.update(key, message, {
            name: message.workflow_name ?? message.description,
          });
        }
        await this.#correlated(active, key);
      }
      if (message.is_backgrounded === true)
        this.#backgroundTask(
          active,
          message.task_id,
          message.description,
          message.tool_use_id ?? null,
          message.task_type ?? null,
        );
      const pending = active.pendingTaskFrames.get(message.task_id);
      active.pendingTaskFrames.delete(message.task_id);
      for (const frame of pending?.frames ?? []) await this.#handleMessage(frame, active);
      return;
    }
    if (message.type === "system" && message.subtype === "task_progress") {
      const taskKey = `task:${message.task_id}`;
      const key =
        active.agentCalls.get(message.task_id) ??
        (active.nodes.nodeId(taskKey) ? taskKey : message.tool_use_id);
      if (!key || (!active.knownNodes.has(key) && !active.nodes.nodeId(key))) {
        if (!active.knownTasks.has(message.task_id)) this.#bufferTaskFrame(active, message);
        return;
      }
      if (active.workflowTasks.has(message.task_id) || hasClaudeWorkflowSnapshot(message))
        await active.workflows.update(key, message);
      active.nodes.progress(
        key,
        message.summary ??
          [message.description, message.last_tool_name].filter(Boolean).join(" · "),
      );
      return;
    }
    // A subagent's messages are its own steps and result: they never become
    // Opensteer task messages or the root answer's text.
    if ("parent_tool_use_id" in message && message.parent_tool_use_id) {
      await this.#handleSubagentMessage(message, message.parent_tool_use_id, active);
      return;
    }

    if (active.contextMeasurement.accept(message, Date.now())) this.#publishContext(active);
    if (message.type === "system") {
      this.#noteInformation(message, active);
      if (subtype === "api_retry") {
        this.#ensureRunStarted(active);
        const attempt = Reflect.get(message, "attempt");
        const maxRetries = Reflect.get(message, "max_retries");
        const retryDelayMs = Reflect.get(message, "retry_delay_ms");
        const errorStatus = Reflect.get(message, "error_status");
        const errorText = Reflect.get(message, "error");
        const errorMessage =
          typeof errorText === "string" && errorText.trim()
            ? errorText.trim()
            : typeof errorStatus === "number"
              ? `Claude API error (${errorStatus})`
              : "Claude is retrying the request";
        active.retry.noteRetry({
          attempt: typeof attempt === "number" ? attempt : null,
          maxAttempts: typeof maxRetries === "number" ? maxRetries : null,
          retryDelayMs: typeof retryDelayMs === "number" ? retryDelayMs : null,
          code: typeof errorStatus === "number" ? `http_${errorStatus}` : null,
          message: errorMessage,
        });
      }
    }
    if (active.idle && (message.type === "stream_event" || message.type === "assistant")) {
      active.idle = false;
      active.wakePending = false;
      if (active.endTimer) clearTimeout(active.endTimer);
      this.#publish({ data: { phase: "turn" }, type: "run.phase" });
    }
    if (message.type === "stream_event") {
      this.#ensureRunStarted(active);
      if (isSubstantiveClaudeStreamEvent(message.event)) active.retry.recover();
      this.#handleStreamEvent(message.event);
      return;
    }
    if (message.type === "assistant") {
      if (message.uuid) active.lastAssistantUuid = message.uuid;
      this.#ensureRunStarted(active);
      if (!message.error && message.message.content.length > 0) active.retry.recover();
      // A message the stream did not carry, such as the CLI's non-streaming
      // retry of a stream that failed, ends whatever that stream left open.
      if (this.#streamMessageId !== undefined && message.message.id !== this.#streamMessageId)
        this.#endStreamMessage();
      const detail = this.#handleAssistantContent(
        message.message.content,
        !!message.error,
        message.message,
      );
      this.#lastAssistantError = message.error ? { code: message.error, detail } : undefined;
      const assistantRateLimit = extractAssistantRateLimitRejection(message);
      if (assistantRateLimit) this.#planRejection = assistantRateLimit;
      await this.#openSubagents(message.message.content, null, active);
      return;
    }
    if (message.type === "user") {
      if (!("isReplay" in message && message.isReplay === true)) this.#ensureRunStarted(active);
      const content = message.message.content;
      const first = Array.isArray(content) ? content[0] : undefined;
      const text = typeof content === "string" ? content : first?.type === "text" ? first.text : "";
      if (message.isSynthetic && text.startsWith("Stop hook feedback:\n")) {
        this.#releaseHeldText();
        const messageId = this.#stopCandidate;
        this.#stopCandidate = undefined;
        if (messageId)
          this.#publish({
            type: "assistant.message.phase",
            data: { messageId, phase: "final_answer" },
          });
      } else if (!message.isSynthetic) {
        this.#releaseHeldText();
        this.#stopCandidate = undefined;
      }
      // The request that carries a tool's result also carries every notification that waited.
      if (this.#handlesToolResult(message.message.content)) active.wakePending = false;
      this.#handleUserContent(message.message.content, message.tool_use_result);
      await this.#settleSubagents(message.message.content, message.tool_use_result, active);
      return;
    }
    // Claude states a subscription's remaining capacity rather than describing
    // it in prose: `rejected` is the plan refusing further work, which is the
    // one condition another account can answer.
    if (message.type === "rate_limit_event") {
      const { status, resetsAt } = message.rate_limit_info;
      const resetAt = parseRateLimitResetAt(resetsAt);
      this.#planRejection = status === "rejected" ? (resetAt ? { resetAt } : {}) : undefined;
      return;
    }
    if (message.type === "result") {
      const model = claudeModel(this.#context.modelSelection);
      const windowTokens = message.modelUsage?.[model]?.contextWindow;
      if (windowTokens) {
        this.#contextWindows.set(model, windowTokens);
        active.contextMeasurement.holds(windowTokens);
        this.#publishContext(active);
      }
      if (active.takenTurns > 0) active.takenTurns -= 1;
      // Detect broken/missing native session BEFORE `#ensureRunStarted` so a
      // pre-start broken session qualifies for transparent Attempt 2 rotation.
      if (isClaudeConversationNotFoundResult(message)) {
        active.conversationNotFoundDetected = true;
        this.#heldText = undefined;
        this.#publishFailure(
          active,
          new OpensteerError({
            code: harnessSessionBrokenFailureCode,
            message:
              "Claude Code could not find this conversation to resume. Opensteer will start a fresh Claude session with this thread's context.",
            retryable: true,
          }),
        );
        return;
      }
      const rawResultText =
        message.subtype === "success" ? message.result : message.errors.join("\n");
      if (isClaudeRootRefusalText(rawResultText)) {
        active.rootRefusalDetected = true;
        this.#heldText = undefined;
        this.#publishFailure(
          active,
          new OpensteerError({
            code: "harness_error",
            message: claudeRootRefusalGuidance(),
            retryable: false,
          }),
        );
        return;
      }

      const consumed = claudeEchoedPromptUuids(message);
      const matchesOwnPrompt = consumed.some((uuid) => active.promptUuids.has(uuid));
      // Filter empty 0-turn `task-notification` results and 0-turn results
      // belonging exclusively to another prompt UUID so stray background/hook
      // notifications never prematurely terminate an active turn.
      if (
        !matchesOwnPrompt &&
        ((isClaudeEmptyTaskNotificationResult(message) && !active.isTaskNotificationTurn) ||
          (consumed.length > 0 &&
            !consumed.every((uuid) => active.contextOnly.has(uuid)) &&
            message.subtype === "success" &&
            !message.is_error &&
            message.num_turns === 0))
      ) {
        this.#protocolLogger.logMeta("empty_task_notification_dropped", {
          origin: message.origin?.kind ?? null,
          numTurns: message.num_turns,
          consumed,
        });
        return;
      }

      this.#ensureRunStarted(active);
      // Claude's own account of what this Run cost, before the Run ends. A
      // later result belongs to a turn this Run no longer owns, so the
      // already-claimed terminal is what excludes it.
      const usage = active.terminal
        ? undefined
        : claudeUsageDelta(active.usageBaseline, message, active.usageBaselineKnown === true);
      this.#ledger = message;
      if (usage) active.usage = usage;
      for (const uuid of consumed) {
        active.unanswered.delete(uuid);
        active.unread.delete(uuid);
      }
      active.queuedTurns = (message.queued_turn_count ?? 0) > 0;
      if (
        message.terminal_reason === "aborted_streaming" ||
        message.terminal_reason === "aborted_tools"
      ) {
        active.interrupted = true;
        this.#publishInterrupted(active);
        return;
      }
      const reported = classifyClaudeResult(
        message,
        this.#lastAssistantError,
        this.#latestAssistantText,
        this.#planRejection,
      );
      const signIn = this.#context.worker?.signInFailure?.();
      if (reported && signIn?.refused) this.#context.worker?.signInRefused?.();
      const failure = workerSignInFailure(reported, signIn);
      // Claude goes on to the next turn after a failed one, so a message it has yet to read
      // still gets its answer.
      if (failure && this.#owesTurn(active)) {
        this.#heldText = undefined;
        this.#emitNotice(active, { event: "claude.earlier_turn_failed", message: failure.message });
        return;
      }
      if (failure) {
        // Whole text held here is the failure's detail; streamed text is
        // still the reader's live tail, which the Runner keeps on its own.
        this.#heldText = undefined;
        this.#publishFailure(active, failure);
        return;
      }
      if (message.subtype !== "success") return;
      this.#releaseHeldText();
      const lastTextSegment = this.#lastTextSegment;
      this.#lastTextSegment = undefined;
      // Claude's receipt for context sent ahead of the message that asks.
      if (consumed.length > 0 && consumed.every((uuid) => active.contextOnly.has(uuid))) return;
      if (active.maintenance && active.compactionFailed) {
        this.#publishFailure(
          active,
          new OpensteerError({
            code: "harness_error",
            message: "Claude could not create a summary",
          }),
        );
        return;
      }
      // Each text block was recorded as it ended; the result restates the
      // last one, and is the answer itself only when no block carried it.
      const text = message.result;
      // Not a segment the next result could restate: a later turn in this Run that ends with
      // the same words has said them again.
      if (text.trim() && text.trim() !== lastTextSegment?.trim()) this.#publishText(text);
      // The turn answered. Work it started in the background keeps the Run,
      // and so does a steered message Claude runs as a turn of its own.
      if (
        this.#awaitsWork(active) ||
        active.wakePending ||
        active.unanswered.size > 0 ||
        active.queuedTurns ||
        this.#owesTurn(active)
      ) {
        active.idle = true;
        this.#publishBackgroundPhase(active, true);
        this.#endIfSettled(active);
        return;
      }
      this.#completeRun(active);
    }
  }

  /** Turns still to come: one Claude started by itself, or one for a message it has not read. */
  #owesTurn(active: ActiveTurn): boolean {
    return active.takenTurns > 0 || (this.#reportsReading && active.unread.size > 0);
  }

  /**
   * Whether work in the background keeps the Run open: a subagent, a workflow,
   * or a command the agent said it waits for. Any other command goes on
   * without the Run where the Runner keeps the session for it.
   */
  #awaitsWork(active: ActiveTurn): boolean {
    return (
      active.awaitedEarlier.size > 0 ||
      this.#workflowRunning(active) ||
      [...active.background].some((taskId) => !this.#staysBehind(active, taskId))
    );
  }

  #staysBehind(active: ActiveTurn, taskId: string): boolean {
    const node = active.nodes.state(`task:${taskId}`);
    return this.#context.onBackgroundWork !== undefined && node?.kind === "task" && !node.awaited;
  }

  /** Moves what the reply leaves running from the Run to the session, before the Run ends. */
  #leaveWork(active: ActiveTurn): void {
    const staying = [...active.background].filter((taskId) => this.#staysBehind(active, taskId));
    for (const taskId of staying) active.background.delete(taskId);
    if (!this.#reusable || !this.#isQuiescent(active, staying)) {
      this.#reusable = false;
      return;
    }
    for (const taskId of staying) {
      const key = `task:${taskId}`;
      const { callId, kind, label } = active.commands.get(taskId) ?? {};
      this.#work.leave(taskId, {
        kind: kind ?? "command",
        label: label ?? "Background command",
        ...(callId ? { callId } : {}),
      });
      active.nodes.complete(key, "completed", { result: "Still running in the background" });
    }
  }

  #publishBackgroundPhase(active: ActiveTurn, entering = false): void {
    if (!active.idle || active.terminal || active.interrupted) return;
    const holdsCompletion =
      active.wakePending ||
      active.unanswered.size > 0 ||
      active.queuedTurns ||
      active.awaitedEarlier.size > 0 ||
      this.#owesTurn(active) ||
      active.nodes.liveKeys().some((key) => active.nodes.state(key)?.kind !== "task") ||
      [...active.background].some((id) => active.nodes.state(`task:${id}`)?.awaited !== false);
    if (!entering && holdsCompletion === active.backgroundHoldsCompletion) return;
    active.backgroundHoldsCompletion = holdsCompletion;
    this.#publish({ data: { phase: "background", holdsCompletion }, type: "run.phase" });
  }

  #ensureRunStarted(active: ActiveTurn): void {
    if (active.started) return;
    active.started = true;
    this.#publish(runStartedEvent());
  }

  /** The Run is done: its last turn answered and nothing it started still runs. */
  #completeRun(active: ActiveTurn): void {
    active.retry.dispose();
    if (active.endTimer) clearTimeout(active.endTimer);
    if (!this.#publisher.claimTerminal(active)) return;
    this.#leaveWork(active);
    this.#cancelPendingRequests("Claude Run ended before the user responded", "run-ended");
    active.nodes.endAll();
    this.#publishUsage(active);
    this.#publish(runEndedEvent("completed", { nativeTurnId: active.lastAssistantUuid }));
    this.#settled?.resolve();
  }

  /**
   * Ends a Run between turns once its background work is gone. A finished
   * task's notification may still wake a turn, which nothing announces, so
   * the Run waits the CLI's own grace for one first.
   */
  #endIfSettled(active: ActiveTurn): void {
    if (!active.idle || active.terminal || this.#awaitsWork(active)) return;
    // A message Claude has not answered yet starts a turn of its own.
    if (active.unanswered.size > 0 || active.queuedTurns || this.#owesTurn(active)) return;
    if (!active.wakePending) {
      this.#completeRun(active);
      return;
    }
    if (active.endTimer) clearTimeout(active.endTimer);
    active.endTimer = setTimeout(() => {
      if (
        active.idle &&
        !this.#awaitsWork(active) &&
        active.unanswered.size === 0 &&
        !active.queuedTurns &&
        !this.#owesTurn(active)
      ) {
        active.wakePending = false;
        this.#completeRun(active);
      }
    }, backgroundWakeGraceMs);
    active.endTimer.unref();
  }

  /** A task left running past its turn: a background subagent, or a shell as a task node. */
  #backgroundTask(
    active: ActiveTurn,
    taskId: string,
    description: string | null,
    toolUseId: string | null,
    taskType: string | null,
  ): void {
    // The roster can announce a command before its start and finish bookends.
    if (active.finishedBackgroundCommands.has(taskId)) return;
    active.background.add(taskId);
    active.backgroundSeen.add(taskId);
    if (active.agentCalls.has(taskId) || (toolUseId && active.nodes.nodeId(toolUseId))) return;
    if (taskType !== null && !claudeCommandTaskTypes.has(taskType)) return;
    const key = `task:${taskId}`;
    const command = this.#noteCommand(active, taskId, {
      callId: toolUseId,
      label: description,
      taskType,
    });
    this.#ensureRunStarted(active);
    active.nodes.ensure(key, {
      kind: "task",
      nativeRef: taskId,
      originCallId: command.callId ?? null,
      stopSupported: true,
      title: description,
    });
    if (toolUseId) active.nodes.update(key, { originCallId: toolUseId, title: description });
  }

  /** Adds what a frame says of a command: the roster that moves one aside names no call. */
  #noteCommand(
    active: ActiveTurn,
    taskId: string,
    stated: {
      readonly callId: string | null;
      readonly label: string | null;
      readonly taskType: string | null;
    },
  ): BackgroundCommand {
    const known = active.commands.get(taskId);
    const callId = stated.callId ?? known?.callId;
    const label = stated.label ?? known?.label;
    const command: BackgroundCommand = {
      ...(callId ? { callId } : {}),
      kind:
        stated.taskType?.startsWith("monitor") || (callId && active.monitorCalls.has(callId))
          ? "monitor"
          : (known?.kind ?? "command"),
      ...(label ? { label } : {}),
    };
    active.commands.set(taskId, command);
    return command;
  }

  /** A background task finished; its notification may wake a turn of its own. */
  #settleBackgroundTask(
    active: ActiveTurn,
    message: Extract<SDKMessage, { type: "system"; subtype: "task_notification" }>,
  ): void {
    active.background.delete(message.task_id);
    if (active.backgroundSeen.has(message.task_id) && !message.ambient && !message.skip_transcript)
      active.wakePending = true;
    const outcome =
      message.status === "completed"
        ? "completed"
        : message.status === "failed"
          ? "failed"
          : "interrupted";
    const taskKey = `task:${message.task_id}`;
    const command = active.nodes.nodeId(taskKey) !== undefined;
    if (command) active.finishedBackgroundCommands.add(message.task_id);
    const callId = active.agentCalls.get(message.task_id) ?? message.tool_use_id;
    if (callId && active.workflowTasks.has(message.task_id))
      active.workflows.complete(callId, outcome, message.summary || undefined);
    else
      active.nodes.complete(command ? taskKey : (callId ?? taskKey), outcome, {
        result: message.summary || null,
      });
    this.#endIfSettled(active);
  }

  /** What the Run consumed, stated once and always before its terminal event. */
  #publishUsage(active: ActiveTurn): void {
    this.#publishContext(active);
    const usage = active.usage;
    if (!usage) return;
    delete active.usage;
    this.#publish({ data: usage, type: "run.usage" });
  }

  /** How much each model holds, as finished turns of this session said. */
  readonly #contextWindows = new Map<string, number>();

  /** The size of the conversation, each time Claude states a new one. */
  #publishContext(active: ActiveTurn): void {
    const measurement = active.contextMeasurement.take();
    if (measurement) this.#publish({ data: measurement, type: "run.context-measured" });
  }

  /** Whether the frame only reports how a compaction goes. */
  #noteCompaction(message: SDKMessage, active: ActiveTurn): boolean {
    if (message.type !== "system") return false;
    const reason = active.compactionReason;
    if (message.subtype === "compact_boundary") {
      const { post_tokens: after, pre_tokens: before } = message.compact_metadata;
      this.#ensureRunStarted(active);
      this.#publish({
        type: "run.compaction",
        data: {
          status: "created",
          reason,
          ...(isTokenCount(before) ? { beforeTokens: before } : {}),
          ...(isTokenCount(after) && after > 0 ? { afterTokens: after } : {}),
        },
      });
      active.contextMeasurement.compacted(isTokenCount(after) ? after : 0, Date.now());
      this.#publishContext(active);
      return true;
    }
    if (message.subtype !== "status") return false;
    if (message.compact_result === "failed") {
      this.#ensureRunStarted(active);
      active.compactionFailed = true;
      this.#publish({ type: "run.compaction", data: { status: "failed", reason } });
    } else if (message.status === "compacting") {
      this.#ensureRunStarted(active);
      this.#publish({ type: "run.compaction", data: { status: "running", reason } });
    } else return false;
    return true;
  }

  /** What Claude Code tells its terminal and a person here would otherwise never learn. */
  #noteInformation(message: SDKMessage, active: ActiveTurn): void {
    if (message.type !== "system") return;
    if (message.subtype === "model_refusal_fallback") {
      if (message.scope !== "local")
        this.#noteModelSwitch(message.original_model, message.fallback_model);
    } else if (message.subtype === "informational" && message.level !== "info") {
      // A Stop hook's own message repeats after every turn; one that ends the turn explains it.
      if (
        message.level === "notice" &&
        message.content.startsWith("Stop says: ") &&
        message.prevent_continuation !== true
      )
        return;
      const restriction: unknown = Reflect.get(message, "model_restriction");
      if (
        isRecord(restriction) &&
        typeof restriction.requested_model === "string" &&
        typeof restriction.effective_model === "string"
      )
        this.#noteModelSwitch(restriction.requested_model, restriction.effective_model);
    } else return;
    active.pendingNotices.push({
      event: `claude.${message.subtype}`,
      message: message.content,
    });
    if (active.sawInit) this.#flushPendingNotices(active);
  }

  /** Claude moved the whole conversation to another model, so the task follows it. */
  #noteModelSwitch(original: string, fallback: string): void {
    const live = this.#live;
    const from = original.trim().replace(/\[1m\]$/iu, "");
    const to = fallback.trim().replace(/\[1m\]$/iu, "");
    if (!live || !from || !to || from === to) return;
    // The next Run's selection is compared with the model Claude now runs.
    const { nativeModelId: _native, ...selection } = live.selection;
    live.selection = { ...selection, modelId: ModelIdSchema.parse(to) };
    this.#context.onModelChanged?.({ from, to });
  }

  /**
   * Whether the connection to Opensteer's own tools broke while Claude waited for a message, as it
   * does with the line to the Home. Claude then stops looking for them, and the agent would work
   * the next message without them.
   */
  async #toolsLost(live: LiveQuery): Promise<boolean> {
    if (live.tools !== "reached") return false;
    const servers = await Promise.race([
      live.query.mcpServerStatus?.().catch(() => undefined),
      delay(claudeToolsStatusMs, undefined, { ref: false }),
    ]);
    const status = servers?.find(({ name }) => name === "opensteer")?.status;
    return status !== undefined && status !== "connected";
  }

  /** Opensteer's own tools did not come up: the person reads it, and the next Run starts afresh. */
  #tellToolsMissing(active: ActiveTurn, live: LiveQuery): void {
    live.tools = "missing";
    active.pendingNotices.push({
      event: "claude.mcp_servers_unavailable",
      message: toolsMissingNotice,
      fields: { servers: "opensteer" },
    });
    if (active.sawInit) this.#flushPendingNotices(active);
  }

  /** Whether Opensteer's own tools came up. Settings tells of the person's servers. */
  #checkTools(
    active: ActiveTurn,
    servers: readonly { readonly name: string; readonly status: string }[],
  ): void {
    const live = this.#live;
    // Once reached, a lost connection says itself in the call that needed it.
    if (!live || live.tools !== undefined) return;
    const status = servers.find(({ name }) => name === "opensteer")?.status;
    if (status === "connected") live.tools = "reached";
    else if (status === "failed") this.#tellToolsMissing(active, live);
  }

  /** Still connecting as the turn began, they are looked for again once Claude has had time. */
  async #checkPendingTools(active: ActiveTurn): Promise<void> {
    await delay(claudePendingToolsMs, undefined, { ref: false });
    if (this.#runningTurn() !== active || !active.query?.mcpServerStatus) return;
    const servers = await active.query.mcpServerStatus().catch(() => []);
    if (this.#runningTurn() === active) this.#checkTools(active, servers);
  }

  /**
   * Partial messages are on, so a request the API received streams within
   * seconds; a gateway can hold one open for good without Claude Code noticing.
   * Tools, questions and approvals run between requests, and a subagent's own
   * frames say nothing about the root's request.
   */
  #watchRequest(message: SDKMessage, active: ActiveTurn): void {
    const frame: string = message.type;
    if ("parent_tool_use_id" in message && message.parent_tool_use_id) return;
    if (
      message.type === "system" &&
      message.subtype.startsWith("task_") &&
      !(message.subtype === "task_started" && (message.spawn_depth ?? 1) <= 1)
    )
      return;
    clearTimeout(active.silence);
    delete active.silence;
    const requested =
      (message.type === "system" &&
        message.subtype === "status" &&
        message.status === "requesting") ||
      (frame === "command_lifecycle" &&
        Reflect.get(message, "state") === "started" &&
        active.promptUuids.has(String(Reflect.get(message, "command_uuid"))));
    if (!requested) return;
    active.silence = setTimeout(() => {
      if (active.terminal || active.interrupted || this.#pendingRequests.size > 0) return;
      active.interrupted = true;
      const failure = new OpensteerError({
        code: "timeout",
        message: `Claude sent nothing for ${claudeSilentRequestMs / 60_000} minutes, so this reply was stopped. The API, or a gateway in front of it, is not responding. Send a message to try again.`,
        retryable: true,
      });
      this.#abortActive(active, failure);
      this.#publishFailure(active, failure);
    }, claudeSilentRequestMs);
    active.silence.unref();
  }

  #handlesToolResult(content: unknown): boolean {
    return (
      Array.isArray(content) &&
      content.some((block: unknown) => isRecord(block) && block.type === "tool_result")
    );
  }

  #handleStreamEvent(event: SDKMessage extends never ? never : unknown): void {
    if (!isRecord(event) || typeof event.type !== "string") return;
    if (event.type === "message_start") {
      // Block indices start again in each API message, so what the previous
      // one left open can never stop.
      this.#endStreamMessage();
      const message = isRecord(event.message) ? event.message : undefined;
      this.#streamMessageId = typeof message?.id === "string" ? message.id : undefined;
      this.#streamModel = typeof message?.model === "string" ? message.model : "";
      this.#streaming = true;
      return;
    }
    if (event.type === "message_stop") {
      this.#streaming = false;
      return;
    }
    if (event.type === "message_delta") {
      // An API message ends with its stop reason. One the model refused, or
      // one the CLI closes with none because it abandoned the attempt, is
      // replaced by a retry: its last text is not what the agent said.
      const stopReason = isRecord(event.delta) ? event.delta.stop_reason : undefined;
      if (this.#heldText?.streamed && (stopReason === null || stopReason === "refusal"))
        this.#heldText = undefined;
      else this.#releaseHeldText();
      return;
    }
    if (event.type === "content_block_start") {
      this.#releaseHeldText();
      const contentBlock = isRecord(event.content_block) ? event.content_block : undefined;
      if (contentBlock?.type !== "thinking")
        this.#publishUpdateBefore(contentBlock?.type, this.#streamMessageId, this.#streamModel);
      if (contentBlock?.type === "tool_use") {
        this.#stopCandidate = undefined;
        const callId = requireNonEmptyString(contentBlock.id, "Claude tool call id");
        const name = requireNonEmptyString(contentBlock.name, "Claude tool name");
        if (typeof event.index === "number") this.#streamToolCalls.set(event.index, callId);
        if (!this.#startedToolCalls.has(callId)) {
          this.#startedToolCalls.add(callId);
          this.#openRootToolCalls.set(callId, {
            background: undefined,
            messageId: this.#streamMessageId,
            name,
          });
          this.#streamedArgumentToolCalls.add(callId);
          this.#publish({
            data: {
              arguments: contentBlock.input ?? {},
              callId,
              provisional: true,
              tool: claudeToolIdentity(name),
            },
            type: "tool.started",
          });
        }
      }
      if (
        (contentBlock?.type === "thinking" || contentBlock?.type === "text") &&
        typeof event.index === "number"
      ) {
        this.#streamBlocks.set(event.index, {
          kind: contentBlock.type,
          blockId: contentBlock.type === "thinking" ? this.#nextThinkingBlockId() : "",
          text: "",
          restated: false,
        });
      }
      return;
    }
    if (event.type === "content_block_stop") {
      const index = typeof event.index === "number" ? event.index : undefined;
      if (index === undefined) return;
      this.#streamToolCalls.delete(index);
      const block = this.#streamBlocks.get(index);
      if (!block) return;
      this.#streamBlocks.delete(index);
      if (!block.restated) this.#unrestatedBlocks[block.kind] += 1;
      if (block.kind === "thinking") this.#noteThinking(this.#streamMessageId, block.text);
      if (!block.text.trim()) return;
      if (block.kind === "text") this.#holdText(block.text, true);
      else
        this.#publish({
          data: { blockId: block.blockId, text: truncateThinkingText(block.text) },
          type: "reasoning.completed",
        });
      return;
    }
    if (event.type !== "content_block_delta") return;
    const delta = isRecord(event.delta) ? event.delta : undefined;
    const index = typeof event.index === "number" ? event.index : undefined;
    const block = index === undefined ? undefined : this.#streamBlocks.get(index);
    if (delta?.type === "text_delta" && typeof delta.text === "string") {
      if (block?.kind === "text") this.#appendStreamBlock(block, delta.text);
      else this.#publish({ data: { text: delta.text }, type: "assistant.delta" }, "disposable");
      return;
    }
    if (delta?.type === "thinking_delta" && typeof delta.thinking === "string") {
      if (block?.kind === "thinking") this.#appendStreamBlock(block, delta.thinking);
      return;
    }
    if (delta?.type === "input_json_delta" && typeof delta.partial_json === "string") {
      const callId = index === undefined ? undefined : this.#toolCallIdAtIndex(index);
      if (callId) {
        this.#publish(
          {
            data: { callId, text: normalizeToolOutput(delta.partial_json).text },
            type: "tool.delta",
          },
          "disposable",
        );
      }
    }
  }

  /**
   * A block's live text starts at its first visible character, so a block of
   * only whitespace never opens a live row that nothing would complete.
   */
  #appendStreamBlock(block: StreamContentBlock, text: string): void {
    const visibleBefore = block.text.trim() !== "";
    block.text += text;
    if (!block.text.trim()) return;
    const live = visibleBefore ? text : block.text;
    this.#publish(
      block.kind === "text"
        ? { data: { text: live }, type: "assistant.delta" }
        : { data: { blockId: block.blockId, text: live }, type: "reasoning.delta" },
      "disposable",
    );
  }

  /**
   * A root `assistant` message: Claude's restatement of finished blocks it
   * streamed, or blocks it never streamed. An error is the CLI's own message:
   * it restates nothing, and its text is the failure's detail, never a
   * message of the turn.
   */
  #handleAssistantContent(
    content: unknown,
    error: boolean,
    { id: messageId, model }: { readonly id: string; readonly model: string },
  ): string {
    if (!Array.isArray(content)) return "";
    let text = "";
    for (const block of content) {
      if (!isRecord(block) || typeof block.type !== "string") continue;
      if (block.type === "text" && typeof block.text === "string") {
        text += block.text;
        if (!error && !this.#restatesStreamedBlock("text")) {
          this.#lastThinking = undefined;
          if (block.text.trim()) this.#holdText(block.text, false);
        }
        continue;
      }
      this.#releaseHeldText();
      if (block.type === "tool_use") {
        this.#stopCandidate = undefined;
        const callId = requireNonEmptyString(block.id, "Claude tool call id");
        const name = requireNonEmptyString(block.name, "Claude tool name");
        const restates = this.#streamedArgumentToolCalls.delete(callId);
        if (!restates) this.#publishUpdateBefore(block.type, messageId, model);
        this.#stopCandidate = undefined;
        if (restates) {
          for (const [index, streamingCallId] of this.#streamToolCalls) {
            if (streamingCallId === callId) this.#streamToolCalls.delete(index);
          }
        }
        if (restates || !this.#startedToolCalls.has(callId)) {
          this.#startedToolCalls.add(callId);
          this.#openRootToolCalls.set(callId, {
            background: isRecord(block.input) && block.input.run_in_background === true,
            messageId,
            name,
          });
          if (name === "Monitor") this.#activeTurn?.monitorCalls.add(callId);
          this.#publish({
            data: { arguments: block.input ?? {}, callId, tool: claudeToolIdentity(name) },
            type: "tool.started",
          });
        }
      }
      if (
        !error &&
        block.type === "thinking" &&
        typeof block.thinking === "string" &&
        !this.#restatesStreamedBlock("thinking")
      ) {
        this.#noteThinking(messageId, block.thinking);
        if (block.thinking.trim())
          this.#publish({
            data: {
              blockId: this.#nextThinkingBlockId(),
              text: truncateThinkingText(block.thinking),
            },
            type: "reasoning.completed",
          });
      }
    }
    if (text) this.#latestAssistantText = text;
    return text;
  }

  #noteThinking(messageId: string | undefined, text: string): void {
    if (messageId === undefined) return;
    this.#lastThinking = { follows: this.#lastThinking?.messageId === messageId, messageId, text };
  }

  /** What Claude wrote for the person just before a tool call, when it wrote it as thinking. */
  #publishUpdateBefore(kind: unknown, messageId: string | undefined, model: string): void {
    const update = this.#lastThinking;
    this.#lastThinking = undefined;
    if (
      kind === "tool_use" &&
      update?.follows &&
      update.messageId === messageId &&
      update.text.trim() &&
      claudeWritesUpdatesAsThinking(model)
    )
      this.#publishText(update.text);
  }

  /**
   * Whether an `assistant` block of this kind restates one the stream already
   * carries: the open block, or one that ended before its restatement came.
   */
  #restatesStreamedBlock(kind: StreamContentBlock["kind"]): boolean {
    for (const block of this.#streamBlocks.values()) {
      if (block.kind !== kind || block.restated) continue;
      block.restated = true;
      return true;
    }
    if (this.#unrestatedBlocks[kind] === 0) return false;
    this.#unrestatedBlocks[kind] -= 1;
    return true;
  }

  /**
   * The root API message Claude was streaming can stream nothing more: a new
   * one started, or a message the stream did not carry arrived. Its streamed
   * text that waited for the message's end, and a text block it left open,
   * are an attempt the retry restates; the reader's live text of them stays
   * until the retry's segment completes it. A thought it left open completes
   * on what it streamed, so its live row does not outlast the Run's reply.
   */
  #endStreamMessage(): void {
    if (this.#heldText?.streamed) this.#heldText = undefined;
    else this.#releaseHeldText();
    for (const block of this.#streamBlocks.values()) {
      if (block.kind !== "thinking" || !block.text.trim()) continue;
      this.#publish({
        data: { blockId: block.blockId, text: truncateThinkingText(block.text) },
        type: "reasoning.completed",
      });
    }
    this.#streamBlocks.clear();
    this.#streamToolCalls.clear();
    this.#unrestatedBlocks.text = 0;
    this.#unrestatedBlocks.thinking = 0;
    this.#streamMessageId = undefined;
    this.#streaming = false;
  }

  #holdText(text: string, streamed: boolean): void {
    this.#releaseHeldText();
    this.#heldText = { streamed, text };
  }

  #releaseHeldText(): void {
    const held = this.#heldText;
    this.#heldText = undefined;
    if (held) this.#publishTextSegment(held.text);
  }

  /** One prose segment of the root turn, recorded in the order Claude wrote it. */
  #publishTextSegment(text: string): void {
    this.#lastTextSegment = text;
    this.#publishText(text);
  }

  #publishText(text: string): void {
    this.#stopCandidate = createId("message");
    this.#publish({
      data: { content: [{ text, type: "text" }], messageId: this.#stopCandidate },
      type: "assistant.message",
    });
  }

  #handleUserContent(content: unknown, toolUseResult: unknown): void {
    if (!Array.isArray(content)) return;
    const workflowLaunch =
      isRecord(toolUseResult) && toolUseResult.taskType === CLAUDE_WORKFLOW_TASK_TYPE;
    this.#releaseHeldText();
    for (const block of content) {
      if (!isRecord(block) || block.type !== "tool_result") continue;
      const callId = requireNonEmptyString(block.tool_use_id, "Claude tool result id");
      this.#openRootToolCalls.delete(callId);
      this.#publish({
        data: {
          callId,
          isError: block.is_error === true,
          output: {
            ...toolOutputWithImages(
              workflowLaunch ? "Workflow launch acknowledged" : (block.content ?? null),
              this.#context.imageStore,
            ),
            ...claudeExitCode(block, toolUseResult),
          },
        },
        type: "tool.completed",
      });
    }
  }

  #workflowRunning(active: ActiveTurn): boolean {
    return [...active.workflowTasks.values()].some((key) => active.nodes.nodeId(key) !== undefined);
  }

  #bufferTaskFrame(active: ActiveTurn, message: TaskFrame): void {
    let pending = active.pendingTaskFrames.get(message.task_id);
    if (!pending) {
      pending = { frames: new Set() };
      active.pendingTaskFrames.set(message.task_id, pending);
    }
    if (message.subtype === "task_progress" && !hasClaudeWorkflowSnapshot(message)) {
      if (pending.latestProgress) pending.frames.delete(pending.latestProgress);
      pending.latestProgress = message;
    }
    pending.frames.add(message);
  }

  async #correlated(active: ActiveTurn, key: string): Promise<void> {
    for (const [child, parentTask] of active.pendingParents) {
      const parentKey = active.agentCalls.get(parentTask);
      if (!parentKey) continue;
      active.nodes.update(child, { parentKey });
      active.pendingParents.delete(child);
    }
    const refs = [
      key,
      ...[...active.agentCalls].filter(([, call]) => call === key).map(([ref]) => ref),
    ];
    for (const ref of refs) {
      const pending = active.pendingChildFrames.get(ref) ?? [];
      active.pendingChildFrames.delete(ref);
      for (const message of pending) {
        if (message.type === "stream_event") active.bufferedChildStreamEvents -= 1;
        await this.#handleSubagentMessage(message, key, active);
      }
    }
    for (const changed of active.attributionListeners) changed();
  }

  async #openSubagents(
    content: unknown,
    parentCallId: string | null,
    active: ActiveTurn,
  ): Promise<void> {
    if (!Array.isArray(content)) return;
    for (const block of content) {
      if (!isRecord(block) || block.type !== "tool_use") continue;
      const name = typeof block.name === "string" ? block.name : "";
      if (!(claudeDelegationTools as readonly string[]).includes(name)) continue;
      const callId = requireNonEmptyString(block.id, "Claude tool call id");
      const input = isRecord(block.input) ? block.input : {};
      const metadata = {
        model: typeof input.model === "string" && input.model !== "inherit" ? input.model : null,
        effort: typeof input.effort === "string" ? input.effort : null,
        originCallId: callId,
        parentKey: parentCallId,
        prompt: typeof input.prompt === "string" ? input.prompt : null,
        title: typeof input.description === "string" ? input.description : null,
      };
      if (active.knownNodes.has(callId)) active.nodes.update(callId, metadata);
      else {
        active.nodes.ensure(callId, {
          ...metadata,
          kind: name === "Workflow" ? "workflow" : "subagent",
          nativeRef: callId,
        });
        active.knownNodes.add(callId);
      }
      await this.#correlated(active, callId);
    }
  }

  async #settleSubagents(
    content: unknown,
    toolUseResult: unknown,
    active: ActiveTurn,
  ): Promise<void> {
    if (!Array.isArray(content)) return;
    for (const block of content) {
      if (!isRecord(block) || block.type !== "tool_result") continue;
      const callId = typeof block.tool_use_id === "string" ? block.tool_use_id : "";
      if (!active.nodes.nodeId(callId)) continue;
      const output = isRecord(toolUseResult) ? toolUseResult : {};
      if (typeof output.agentId === "string") {
        active.agentCalls.set(output.agentId, callId);
        await this.#correlated(active, callId);
      }
      const handles = parseClaudeWorkflowRunHandles(output);
      if (handles || active.workflows.has(callId)) {
        if (output.taskType === CLAUDE_WORKFLOW_TASK_TYPE && typeof output.taskId === "string") {
          active.agentCalls.set(output.taskId, callId);
          active.workflowTasks.set(output.taskId, callId);
          active.knownTasks.add(output.taskId);
          active.nodes.update(callId, { stopSupported: true });
          active.background.add(output.taskId);
          active.backgroundSeen.add(output.taskId);
        }
        await active.workflows.update(
          callId,
          {},
          {
            ...(handles ? { handles } : {}),
            ...(typeof output.workflowName === "string" ? { name: output.workflowName } : {}),
          },
        );
        continue;
      }
      active.nodes.update(callId, {
        model: typeof output.resolvedModel === "string" ? output.resolvedModel : null,
        effort: typeof output.effort === "string" ? output.effort : null,
      });
      if (output.status === "async_launched") {
        if (typeof output.agentId === "string") {
          active.background.add(output.agentId);
          active.backgroundSeen.add(output.agentId);
        }
        continue;
      }
      active.nodes.complete(callId, block.is_error === true ? "failed" : "completed", {
        result: claudeTextContent(output.content) ?? claudeTextContent(block.content),
      });
    }
  }

  async #handleSubagentMessage(
    message: SDKMessage,
    parentRef: string,
    active: ActiveTurn,
  ): Promise<void> {
    if (message.type !== "stream_event" && message.type !== "assistant" && message.type !== "user")
      return;
    const key = active.agentCalls.get(parentRef) ?? parentRef;
    if (!active.knownNodes.has(key)) {
      // Stream frames only supply live progress; transcripts and task frames carry durable state.
      if (message.type === "stream_event") {
        if (active.bufferedChildStreamEvents >= maxBufferedChildStreamEvents) return;
        active.bufferedChildStreamEvents += 1;
      }
      const frames = active.pendingChildFrames.get(parentRef) ?? [];
      frames.push(message);
      active.pendingChildFrames.set(parentRef, frames);
      return;
    }
    if (!active.nodes.nodeId(key)) return;
    this.#ensureRunStarted(active);
    if (message.type === "stream_event") {
      const event: unknown = message.event;
      if (!isRecord(event)) return;
      if (event.type === "message_start") {
        active.childStreamText.set(key, "");
        const header = isRecord(event.message) ? event.message : {};
        active.nodes.update(key, { model: typeof header.model === "string" ? header.model : null });
      }
      const delta = isRecord(event.delta) ? event.delta : {};
      if (delta.type === "text_delta" && typeof delta.text === "string") {
        const text = (active.childStreamText.get(key) ?? "") + delta.text;
        active.childStreamText.set(key, text.slice(-240));
        active.nodes.progress(key, text);
      }
      return;
    }
    this.#projectChildLine(message, key, active);
    await this.#openSubagents(message.message.content, key, active);
    if (message.type === "user")
      await this.#settleSubagents(message.message.content, message.tool_use_result, active);
  }

  #projectChildLine(line: unknown, key: string, active: ActiveTurn): void {
    const nodeId = active.nodes.nodeId(key);
    if (!nodeId || active.terminal || !isRecord(line)) return;
    const message = isRecord(line.message) ? line.message : {};
    const content = message.content;
    if (!Array.isArray(content)) return;
    if (line.type === "assistant") {
      active.nodes.update(key, {
        model: typeof message.model === "string" ? message.model : null,
        effort: typeof line.effort === "string" ? line.effort : null,
      });
      let text = "";
      for (const [index, block] of content.entries()) {
        if (!isRecord(block)) continue;
        if (block.type === "text" && typeof block.text === "string") text += block.text;
        if (block.type === "thinking" && typeof block.thinking === "string") {
          const blockId = `${String(line.uuid)}:thinking:${index}`.slice(0, 255);
          const item = `${key}:${blockId}`;
          if (!active.childItems.has(item)) {
            active.childItems.add(item);
            active.nodes.reasoning(key, blockId, block.thinking);
          }
        }
        if (block.type !== "tool_use") continue;
        const callId = requireNonEmptyString(block.id, "Claude tool call id");
        const name = requireNonEmptyString(block.name, "Claude tool name");
        const item = `${key}:tool:${callId}`;
        active.childToolCalls.set(callId, key);
        for (const changed of active.attributionListeners) changed();
        if (active.childItems.has(item)) continue;
        active.childItems.add(item);
        active.childOpenTools.set(callId, nodeId);
        this.#publish({
          data: { arguments: block.input ?? {}, callId, nodeId, tool: claudeToolIdentity(name) },
          type: "tool.started",
        });
      }
      const item = `${key}:${String(line.uuid)}:text`;
      if (text && !active.childItems.has(item)) {
        active.childItems.add(item);
        active.nodes.message(key, text);
      }
      return;
    }
    for (const block of content) {
      if (!isRecord(block) || block.type !== "tool_result") continue;
      const callId = requireNonEmptyString(block.tool_use_id, "Claude tool result id");
      this.#openRootToolCalls.delete(callId);
      const item = `${key}:result:${callId}`;
      if (active.childItems.has(item)) continue;
      active.childItems.add(item);
      active.childOpenTools.delete(callId);
      this.#publish({
        data: {
          callId,
          isError: block.is_error === true,
          nodeId,
          output: {
            ...toolOutputWithImages(block.content ?? null, this.#context.imageStore),
            ...claudeExitCode(block, line.tool_use_result),
          },
        },
        type: "tool.completed",
      });
    }
  }

  #toolCallIdAtIndex(index: number): string | undefined {
    return this.#streamToolCalls.get(index);
  }

  #nextThinkingBlockId(): string {
    this.#thinkingBlockCounter += 1;
    return `thinking_${this.#thinkingBlockCounter}`;
  }

  #validateInit(message: Extract<SDKMessage, { type: "system"; subtype: "init" }>): void {
    if (!meetsMinimumVersion(message.claude_code_version, MINIMUM_CLAUDE_CODE_VERSION)) {
      this.#markUnusable(
        `Claude Code ${message.claude_code_version} is older than Opensteer supports; update it to ${MINIMUM_CLAUDE_CODE_VERSION} or newer`,
      );
    }
    const opensteer = message.mcp_servers.find(({ name }) => name === "opensteer");
    if (opensteer && opensteer.source !== undefined && opensteer.source !== "dynamic") {
      this.#markUnusable(
        `Claude Code loaded an MCP server named opensteer from ${opensteer.source} settings in place of Opensteer's own`,
      );
    }
    const local = message.mcp_servers.find(({ name }) => name === localMcpServerName);
    if (local && local.source !== undefined && local.source !== "sdk") {
      this.#markUnusable(
        `Claude Code loaded an MCP server named ${localMcpServerName} from ${local.source} settings in place of Opensteer's own`,
      );
    }
    // The person's plugins are theirs, but none may stand in for the skills
    // supplied from this Thread's synthetic plugin directories.
    for (const path of this.#skillPlugin?.paths ?? []) {
      const name = basename(path);
      if (message.plugins.some((plugin) => plugin.name === name && plugin.path !== path)) {
        this.#markUnusable(`Claude replaced the Opensteer synthetic plugin "${name}"`);
      }
    }
    const advertised = new Set(message.capabilities ?? []);
    const missing = requiredRuntimeCapabilities.filter((capability) => !advertised.has(capability));
    if (missing.length > 0) {
      this.#markUnusable(`Claude runtime is missing required capabilities: ${missing.join(", ")}`);
    }
  }

  #systemPromptAppend(): string {
    return [
      this.#context.platformGuide,
      `Before ending a turn that still needs the result of a background command or monitor, call ${backgroundWaitTool} with its Claude task ID.`,
      this.#context.onBackgroundWork
        ? `A background command keeps running after your reply, until its timeout: 30 minutes unless you set one. Start a server or watcher that should stay up with timeout ${claudeMaxCommandMs}.`
        : undefined,
      this.#config.systemPrompt,
      this.#context.instructions,
    ]
      .filter((value): value is string => Boolean(value))
      .join("\n\n");
  }

  #publishFailure(active: ActiveTurn, error: OpensteerError | ClaudeProviderFailure): void {
    active.retry.dispose();
    if (!this.#publisher.claimTerminal(active)) return;
    if (
      "preserveSession" in error &&
      error.preserveSession &&
      this.#live !== undefined &&
      active.sawInit
    )
      this.#leaveWork(active);
    else this.#reusable = false;
    this.#cancelPendingRequests("Claude Run ended before the user responded", "run-ended");
    active.nodes.endAll();
    this.#publishUsage(active);
    const usageLimit = "category" in error && error.category === "usage_limit";
    this.#publish(
      runFailedEvent({
        code: usageLimit
          ? harnessUsageLimitFailureCode
          : error.code === "harness_error"
            ? "claude_harness_error"
            : error.code,
        message: sanitizeErrorMessage(error.message, active.environment, maxErrorMessageBytes),
        retryable: error.retryable,
        ...("resetAt" in error && error.resetAt ? { usageLimitResetAt: error.resetAt } : {}),
      }),
    );
  }

  #publishInterrupted(active: ActiveTurn): void {
    active.retry.dispose();
    if (!this.#publisher.claimTerminal(active)) return;
    this.#releaseHeldText();
    this.#reusable = false;
    this.#cancelPendingRequests("Claude Run was interrupted", "run-ended");
    active.nodes.endAll();
    this.#publishUsage(active);
    this.#publish(runEndedEvent("interrupted"));
  }

  #publish(event: HarnessEvent, delivery: "must-deliver" | "disposable" = "must-deliver"): void {
    if (
      this.#activeTurn?.maintenance &&
      (event.type === "assistant.message" || event.type === "assistant.delta")
    )
      return;
    this.#publisher.publish(event, delivery);
    if (
      event.type === "run.completed" ||
      event.type === "run.failed" ||
      event.type === "run.interrupted"
    ) {
      this.#settled?.resolve();
    }
  }

  #abortActive(active: ActiveTurn, reason: unknown): void {
    active.stopping ??= (async () => {
      const tasks = [...active.workflowTasks].filter(([, key]) => active.nodes.nodeId(key));
      if (active.query && tasks.length > 0) {
        let timer: NodeJS.Timeout | undefined;
        try {
          await Promise.race([
            Promise.allSettled(tasks.map(([taskId]) => active.query!.stopTask(taskId))),
            new Promise<void>((resolveStop) => {
              timer = setTimeout(resolveStop, 5_000);
            }),
          ]);
        } finally {
          clearTimeout(timer);
        }
      }
      if (active.query) {
        this.#protocolLogger.logOutgoing("query.interrupt", {
          sessionId: this.#providerSessionReference,
        });
        let timer: NodeJS.Timeout | undefined;
        try {
          await Promise.race([
            active.query.interrupt().catch(() => undefined),
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, 10_000);
            }),
          ]);
        } finally {
          clearTimeout(timer);
        }
      }
      if (!active.abortController.signal.aborted) active.abortController.abort(reason);
      active.input.end();
      await this.#closeQuery();
      this.#settled?.resolve();
      this.#cancelPendingRequests("Opensteer cancelled the pending Claude request", "run-ended");
    })();
  }

  #cancelPendingRequests(message: string, reason: "run-ended" | "source-closed"): void {
    let publishError: unknown;
    for (const [requestId, pending] of this.#pendingRequests) {
      this.#pendingRequests.delete(requestId);
      pending.abort();
      if (!this.#publisher.streamClosed) {
        try {
          this.#publish({ data: { reason, requestId }, type: "request.cancelled" });
        } catch (error) {
          publishError ??= error;
        }
      }
      switch (pending.type) {
        case "approval":
        case "input":
          pending.resolve({ behavior: "deny", interrupt: true, message });
          break;
        case "elicitation-choice":
        case "elicitation-form":
          pending.resolve({ action: "cancel" });
          break;
        case "user-dialog":
          pending.resolve({ behavior: "cancelled" });
          break;
      }
    }
    if (publishError) throw publishError;
  }

  async #stop(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    const active = this.#activeTurn;
    if (active && !active.terminal) {
      active.interrupted = true;
      active.retry.dispose();
      this.#abortActive(active, new Error("Claude session stopped"));
      await active.completion.promise;
    }
    this.#attached.resolve();
    await this.#closeQuery();
    this.#cancelPendingRequests("Claude session stopped", "run-ended");
    this.#context.signal.removeEventListener("abort", this.#lifetimeAbortListener);
    this.#publisher.closeStream();
    await this.#protocolLogger.close();
    this.#onClose(this);
  }

  #assertUsable(): void {
    if (this.#publisher.unusable) throw this.#publisher.unusable;
    if (this.#closed) {
      throw new OpensteerError({ code: "harness_error", message: "Claude session is closed" });
    }
  }

  #markUnusable(message: string): never {
    const error = new OpensteerError({ code: "harness_error", message });
    this.#publisher.latchUnusable(error);
    throw error;
  }
}

/**
 * The exit code of a shell command. Claude states one only in a failure, and
 * says instead what it means when a code other than zero is no failure, so a
 * finished command with neither ended with zero.
 */
function claudeExitCode(
  block: Record<string, unknown>,
  toolUseResult: unknown,
): { readonly exitCode?: number } {
  if (block.is_error === true) {
    const stated =
      typeof toolUseResult === "string" && typeof block.content === "string"
        ? /^Exit code (\d+)(?:\n|$)/u.exec(block.content)
        : null;
    return stated ? { exitCode: Number(stated[1]) } : {};
  }
  return isRecord(toolUseResult) &&
    typeof toolUseResult.stdout === "string" &&
    toolUseResult.interrupted === false &&
    toolUseResult.backgroundTaskId === undefined &&
    toolUseResult.returnCodeInterpretation === undefined
    ? { exitCode: 0 }
    : {};
}

const isTokenCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/** One line, as Claude's list of conversations shows it. */
function claudeSessionTitle(title: string | undefined): string | undefined {
  return title?.replace(/\s+/gu, " ").trim() || undefined;
}

/** Claude 5.1 and later write what they say before a tool call as a second thinking block. */
function claudeWritesUpdatesAsThinking(model: string): boolean {
  const version = /claude-[a-z]+-(\d+)(?:-(\d{1,2}))?(?!\d)/u.exec(model);
  if (!version) return false;
  const major = Number(version[1]);
  return major > 5 || (major === 5 && Number(version[2] ?? 0) >= 1);
}

/** The plugin that waits for input in a terminal pane, which nothing here can show. */
function claudeFocusedPane(message: SDKMessage): string | undefined {
  const subtype: unknown = Reflect.get(message, "subtype");
  if (message.type !== "system" || subtype !== "ui_panes") return undefined;
  const paneId: unknown = Reflect.get(message, "focus_requested_id");
  if (typeof paneId !== "string" || !paneId.trim()) return undefined;
  const panes: unknown = Reflect.get(message, "panes");
  const pane: unknown = Array.isArray(panes)
    ? panes.find((entry: unknown) => isRecord(entry) && entry.id === paneId)
    : undefined;
  return isRecord(pane) && typeof pane.plugin === "string" && pane.plugin.trim()
    ? pane.plugin.trim()
    : paneId.trim();
}

function validateProviderSessionReference(reference: string): string {
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(reference)
  ) {
    throw new OpensteerError({
      code: "bad_request",
      message: "Claude provider session reference must be a UUID",
    });
  }
  return reference;
}

function mergeEnvironments(
  sessionEnvironment: Readonly<Record<string, string>>,
  turnEnvironment: Readonly<Record<string, string>>,
): Readonly<Record<string, string>> {
  return { ...sessionEnvironment, ...turnEnvironment };
}

/** How the computer's own Claude is run when its sign-in needs renewing. */
export interface ClaudeWorkerRenewal extends ClaudeRenewalDependencies {
  readonly log?: HarnessLog | undefined;
  /** Placed with a subscription only once it was seen to run through the relay. */
  readonly engine: WorkerEngine;
}

type ClaudeRenewalDependencies = Pick<
  ClaudeHarnessDependencies,
  "inspectExecutable" | "nodeExecutable" | "sdk"
>;

/**
 * The exact copy of Claude that Runs use, set up to renew one account's
 * sign-in. The self-check builds its renewal here too, so a copy is trusted
 * only for what was seen of it.
 */
async function claudeRenewal(
  dependencies: ClaudeRenewalDependencies,
  {
    additions = {},
    environment,
    executable,
    log,
    providerState,
    signal,
    version,
    wrapProcessLaunch,
  }: {
    readonly environment: Readonly<Record<string, string>>;
    readonly providerState: HarnessProviderState;
    readonly executable: string;
    readonly version: string | undefined;
    readonly log?: HarnessLog | undefined;
    /** The self-check's stand-ins, its containment, and the end of its time. */
    readonly additions?: Readonly<Record<string, string>>;
    readonly wrapProcessLaunch?: HarnessProcessLaunchWrapper;
    readonly signal?: AbortSignal;
  },
): Promise<ClaudeRenewal> {
  const { inspectExecutable, nodeExecutable, sdk } = dependencies;
  // An update moves the link it was found by; the copy itself stays.
  const copy = await realpath(executable).catch(() => executable);
  return {
    executable: copy,
    version,
    currentVersion: async () => {
      if (!inspectExecutable) return version;
      const inspected = await inspectExecutable(copy, environment);
      return inspected.status === "available" ? inspected.version : undefined;
    },
    start: async () => {
      if (!sdk.startup) throw new Error("This Runner build cannot start Claude for a renewal");
      const cwd = environment.HOME && isAbsolute(environment.HOME) ? environment.HOME : tmpdir();
      // Without a signal, never aborted: only `stop` ends a renewal that has started.
      const abortController = new AbortController();
      const abort = () => abortController.abort(signal?.reason);
      if (signal?.aborted) abort();
      else signal?.addEventListener("abort", abort, { once: true });
      let engine: SupervisedProcess | undefined;
      const started = await sdk.startup({
        initializeTimeoutMs: renewingStartupTimeoutMs,
        options: {
          ...claudeInspectionOptions,
          abortController,
          cwd,
          env: {
            ...(await claudeProviderEnvironment(environment, "anthropic", providerState)),
            ...claudeUtilityEnvironment,
            ...additions,
          },
          pathToClaudeCodeExecutable: copy,
          spawnClaudeCodeProcess: supervisedClaudeSpawn({
            cwd,
            executable: copy,
            nodeExecutable,
            wrapProcessLaunch,
            started: (process) => (engine = process),
          }),
        },
      });
      const closed = Promise.withResolvers<{ code: null; signal: null }>();
      return {
        exited: engine?.exited ?? closed.promise,
        end: () => {
          started.close();
          closed.resolve({ code: null, signal: null });
        },
        stop: async () => {
          await engine?.terminate();
          closed.resolve({ code: null, signal: null });
        },
      };
    },
    finished: ({ abandoned, elapsedMs, error, exit, renewed, started }) =>
      log?.(renewed ? "info" : "warn", "claude.sign-in-renewal", {
        executable: copy,
        version: version ?? null,
        started,
        exitCode: exit?.code ?? null,
        exitSignal: exit?.signal ?? null,
        ...(abandoned ? { abandoned } : {}),
        elapsedMs,
        expiryMoved: renewed,
        // Only this Runner's words: Claude's own may name the account.
        ...(error === undefined
          ? {}
          : {
              error:
                error instanceof ClaudeRenewalError
                  ? error.message
                  : "Claude Code could not be started",
            }),
      }),
  };
}

/** What the engine itself would use instead of the stored sign-in, or a route elsewhere. */
const claudeOverridingEnvironment = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_REFRESH_TOKEN",
  ...providerRouteFlags,
] as const;

/** How long placing a Run waits for a renewal; the Runner allows three seconds in all. */
const claudePlacementRenewalWaitMs = 2_000;

/**
 * An installed Claude, examined with the environment its Runs get, in a start
 * that loads nothing of the person's.
 */
export function claudeWorkerEngine(
  dependencies: ClaudeRenewalDependencies,
  installed: {
    readonly environment: Readonly<Record<string, string>>;
    readonly executable: string;
    readonly version: string | undefined;
    /** Tests stand in for another. */
    readonly platform?: NodeJS.Platform;
    /** Tests wait less for a sign-in that will not come. */
    readonly renewalHoldMs?: number;
  },
): WorkerEngine {
  const { environment, executable, version } = installed;
  const { nodeExecutable, sdk } = dependencies;
  const platform = installed.platform ?? process.platform;
  return {
    name: "Claude Code",
    executable,
    // 2: it must also be seen to renew a sign-in.
    revision: 2,
    // Read anew by the inspection each launch starts with.
    version: () => Promise.resolve(version),
    examine: (examination) =>
      examineClaudeRelay({
        ...examination,
        environment,
        executable,
        ...(nodeExecutable ? { nodeExecutable } : {}),
        ...(installed.renewalHoldMs ? { renewalHoldMs: installed.renewalHoldMs } : {}),
        sdk,
        runEnvironment: (supplied) => buildClaudeEnvironment(supplied, "anthropic"),
        managedSettings: claudeUtilityManagedSettings,
        // On macOS the sign-in is in the keychain, which workers are never served
        // from, and a check there would leave its own entry behind.
        ...(platform === "darwin"
          ? {}
          : {
              renewal: (
                surroundings: Readonly<Record<string, string>>,
                additions: Readonly<Record<string, string>>,
              ) =>
                claudeRenewal(dependencies, {
                  environment: { ...environment, ...surroundings },
                  providerState: examinedProviderState(examination.directory),
                  executable,
                  version,
                  additions,
                  wrapProcessLaunch: examination.wrapProcessLaunch,
                  signal: examination.signal,
                }),
            }),
      }),
  };
}

/** An account like one that uses the computer's own sign-in, in the check's folder. */
const examinedProviderState = (directory: string): HarnessProviderState => ({
  kind: "ambient",
  continuationKey: "engine-check",
  privateStateRoot: directory,
  providerHomeDirectory: undefined,
  store: { id: "engine-check", directory },
});

/**
 * The file of the computer's Claude subscription, when that is what this
 * account's Runs use. macOS keeps the sign-in in the keychain; workers serve
 * Linux computers.
 */
async function claudeSubscriptionFile(
  context: Pick<HarnessWorkerContext, "environment" | "providerState">,
): Promise<string | undefined> {
  const file = await claudeSignInFile(context);
  return file && (await readClaudeSignIn(file)).state === "signed-in" ? file : undefined;
}

/** Where Claude would keep the subscription this account's Runs use, if it has one. */
async function claudeSignInFile({
  environment,
  providerState,
}: Pick<HarnessWorkerContext, "environment" | "providerState">): Promise<string | undefined> {
  if (claudeOverridingEnvironment.some((name) => environment[name])) return undefined;
  const directory =
    providerState.kind === "isolated"
      ? providerState.providerHomeDirectory
      : (environment.CLAUDE_CONFIG_DIR ?? (environment.HOME && join(environment.HOME, ".claude")));
  if (!directory || !isAbsolute(directory)) return undefined;
  if (providerState.kind === "isolated" && (await claudeProfileApiKey(providerState).read()))
    return undefined;
  return join(directory, ".credentials.json");
}

/**
 * Select only credentials that cannot renew. An API key goes to the worker
 * as is. A subscription is never given to the engine Opensteer starts on a
 * worker: it holds a placeholder for a per-Run relay on the computer, which
 * forwards with the computer's current sign-in and has the computer's own
 * Claude renew it. The sign-in file itself stays in the shared home, which a
 * worker mounts; the engine there is pointed away from it.
 */
async function claudeWorkerSignIn(
  context: HarnessWorkerContext,
  executable: string,
  renewal: ClaudeWorkerRenewal,
): Promise<Pick<HarnessWorkerLaunch, "credentials" | "relay" | "signInRefused"> | undefined> {
  const { engineVerdicts, environment, providerState } = context;
  const apiKey =
    providerState.kind === "isolated" ? await claudeProfileApiKey(providerState).read() : undefined;
  if (apiKey) return { credentials: { ANTHROPIC_API_KEY: apiKey } };
  const file = await claudeSubscriptionFile(context);
  if (!file) return undefined;
  // An engine not seen to run through the relay keeps its Runs on the computer,
  // where they work as before.
  if (!(await engineVerdicts?.placeable(renewal.engine))) return undefined;
  const copy = await claudeRenewal(renewal, {
    environment,
    providerState,
    executable,
    version: await renewal.engine.version(),
    log: renewal.log,
  });
  // A sign-in this computer cannot renew just now would fail the Run on a
  // worker. On the computer Claude has its own ways to renew it.
  const usable = async () => {
    const read = await readClaudeSignIn(file);
    return read.state === "signed-in" && !claudeRenewalDue(read.credential);
  };
  if (!(await usable())) {
    await renewClaudeSignIn(file, copy, claudePlacementRenewalWaitMs);
    if (!(await usable())) return undefined;
  }
  return {
    credentials: {},
    relay: () => openClaudeWorkerRelay(file, copy),
    signInRefused: () => engineVerdicts?.distrust(renewal.engine),
  };
}

export async function claudeWorkerLaunch(
  context: HarnessWorkerContext,
  executable: string,
  renewal: ClaudeWorkerRenewal,
): Promise<HarnessWorkerLaunch | undefined> {
  const signIn = await claudeWorkerSignIn(context, executable, renewal);
  if (!signIn) return undefined;
  const { environment, providerState } = context;
  const store =
    providerState.providerHomeDirectory ??
    environment.CLAUDE_CONFIG_DIR ??
    (environment.HOME && join(environment.HOME, ".claude"));
  if (!store || !isAbsolute(store)) return undefined;
  return {
    ...signIn,
    executable,
    homeVariable: "CLAUDE_CONFIG_DIR",
    store,
    // With no team or task-list override, Claude keys tasks by session
    // and restores a plan by its transcript slug. Legacy todos are not
    // read on resume. Global settings and process registries stay private.
    links: ["projects", "file-history", "tasks", "plans"],
  };
}

/**
 * An account with a folder of its own still follows the person's instructions. Claude Code found
 * them in `~/.claude` above the work folder until 2.1.347, which stopped that for such an account;
 * its folder now points there. Either version loads each file once, and files the account's folder
 * already has are left alone.
 */
async function pointToPersonInstructions(claudeConfigDir: string, home: string): Promise<void> {
  const unlessPresent = (error: unknown) => {
    if (nodeErrorCode(error) !== "EEXIST") throw error;
  };
  await writeFile(join(claudeConfigDir, "CLAUDE.md"), "@~/.claude/CLAUDE.md\n", {
    flag: "wx",
  }).catch(unlessPresent);
  const rules = join(home, ".claude", "rules");
  if (await stat(rules).catch(() => undefined))
    await symlink(rules, join(claudeConfigDir, "rules"), "junction").catch(unlessPresent);
}

async function claudeProviderEnvironment(
  supplied: Readonly<Record<string, string>>,
  configOrProvider: ClaudeHarnessConfig | ClaudeHarnessConfig["provider"],
  providerState: HarnessProviderState,
): Promise<Record<string, string | undefined>> {
  const config: ClaudeHarnessConfig =
    typeof configOrProvider === "string" ? { provider: configOrProvider } : configOrProvider;
  const providerHome = providerState.providerHomeDirectory;
  if (providerState.kind === "isolated" && !providerHome) {
    throw new Error("Isolated Claude profile has no provider home");
  }
  if (providerState.kind === "isolated") {
    const environment = buildClaudeEnvironment(
      { ...supplied, CLAUDE_CONFIG_DIR: providerHome! },
      config,
      { isolated: true },
    );
    if (config.provider === "anthropic" || config.provider === "anthropic-compatible") {
      const apiKey = await claudeProfileApiKey(providerState).read();
      if (apiKey !== undefined) environment.ANTHROPIC_API_KEY = apiKey;
    } else if (config.provider === "foundry") {
      const apiKey = await claudeProfileApiKey(providerState).read();
      if (apiKey !== undefined) environment.ANTHROPIC_FOUNDRY_API_KEY = apiKey;
    }
    return environment;
  }
  return buildClaudeEnvironment(supplied, config);
}

const claudeProfileApiKeyFileName = ".opensteer-anthropic-api-key";
/** Generous next to the longest key Anthropic issues, and far short of a file. */
const claudeProfileApiKeyMaxBytes = 32 * 1_024;
const claudeProfileApiKeyMaxLength = 16_384;

/** The Anthropic key this profile holds, when the profile keeps one of its own. */
function claudeProfileApiKey(providerState: HarnessProviderState) {
  return providerSecretFile(providerState, claudeProfileApiKeyFileName, {
    description: "Anthropic API key",
    maximumBytes: claudeProfileApiKeyMaxBytes,
  });
}

async function removeClaudeProfileApiKey(providerState: HarnessProviderState): Promise<void> {
  // An ambient profile never held a key of its own; the machine's own Claude
  // configuration is not Opensteer's to edit.
  if (providerState.kind !== "isolated") return;
  await claudeProfileApiKey(providerState).remove();
}

const claudeBedrockEnvKeys = [
  "AWS_PROFILE",
  "AWS_REGION",
  "AWS_DEFAULT_REGION",
  "ANTHROPIC_BEDROCK_BASE_URL",
] as const;
const claudeVertexEnvKeys = [
  "ANTHROPIC_VERTEX_PROJECT_ID",
  "CLOUD_ML_REGION",
  "GOOGLE_APPLICATION_CREDENTIALS",
] as const;
const claudeFoundryEnvKeys = [
  "ANTHROPIC_FOUNDRY_RESOURCE",
  "ANTHROPIC_FOUNDRY_BASE_URL",
  "ANTHROPIC_FOUNDRY_API_KEY",
  "AZURE_TENANT_ID",
  "AZURE_CLIENT_ID",
] as const;

function buildClaudeEnvironment(
  supplied: Readonly<Record<string, string>>,
  configOrProvider: ClaudeHarnessConfig | ClaudeHarnessConfig["provider"],
  options?: { readonly isolated?: boolean },
): Record<string, string | undefined> {
  const config: ClaudeHarnessConfig =
    typeof configOrProvider === "string" ? { provider: configOrProvider } : configOrProvider;
  const { provider } = config;
  assertProviderConfiguration(supplied, provider);
  const inherited: Record<string, string> = {};
  for (const key of inheritedEnvironmentKeys) {
    const value = supplied[key] ?? process.env[key];
    if (value !== undefined) inherited[key] = value;
  }
  const environment: Record<string, string | undefined> = mergeEnvironment(
    inherited,
    supplied,
    process.platform,
  );

  for (const flag of providerRouteFlags) {
    delete environment[flag];
  }
  // Isolate route-specific variables so foreign cloud or ambient proxy settings
  // can never redirect credentials across accounts.
  if (provider !== "bedrock") {
    for (const key of claudeBedrockEnvKeys) delete environment[key];
  }
  if (provider !== "vertex") {
    for (const key of claudeVertexEnvKeys) delete environment[key];
  }
  if (provider !== "foundry") {
    for (const key of claudeFoundryEnvKeys) delete environment[key];
  }
  if (provider !== "anthropic" && provider !== "anthropic-compatible") {
    delete environment.ANTHROPIC_BASE_URL;
    delete environment.ANTHROPIC_AUTH_TOKEN;
    delete environment.ANTHROPIC_API_KEY;
    delete environment.CLAUDE_CODE_OAUTH_TOKEN;
  }
  if (options?.isolated) {
    // An isolated profile must never inherit an ambient proxy URL or auth token
    // (which could exfiltrate its stored API key to an unrelated endpoint).
    delete environment.ANTHROPIC_BASE_URL;
    delete environment.ANTHROPIC_AUTH_TOKEN;
    delete environment.ANTHROPIC_FOUNDRY_API_KEY;
    if (provider !== "anthropic") {
      delete environment.ANTHROPIC_API_KEY;
      delete environment.CLAUDE_CODE_OAUTH_TOKEN;
    }
  }
  if (provider === "anthropic-compatible" && config.baseUrl) {
    environment.ANTHROPIC_BASE_URL = config.baseUrl;
  }
  if (provider === "bedrock") {
    environment.CLAUDE_CODE_USE_BEDROCK = "1";
    if (config.awsRegion) environment.AWS_REGION = config.awsRegion;
    if (config.awsProfile) environment.AWS_PROFILE = config.awsProfile;
    if (config.baseUrl) environment.ANTHROPIC_BEDROCK_BASE_URL = config.baseUrl;
  }
  if (provider === "vertex") {
    environment.CLAUDE_CODE_USE_VERTEX = "1";
    if (config.gcpProject) environment.ANTHROPIC_VERTEX_PROJECT_ID = config.gcpProject;
    if (config.gcpRegion) environment.CLOUD_ML_REGION = config.gcpRegion;
  }
  if (provider === "foundry") {
    environment.CLAUDE_CODE_USE_FOUNDRY = "1";
    if (config.foundryResource) environment.ANTHROPIC_FOUNDRY_RESOURCE = config.foundryResource;
    if (config.baseUrl) environment.ANTHROPIC_FOUNDRY_BASE_URL = config.baseUrl;
  }

  // An engine that updates or reports on its own while a Run uses it can end
  // that Run; Opensteer updates the engines it runs itself.
  environment.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";
  environment.CLAUDE_AGENT_SDK_CLIENT_APP = "opensteer/0.0.0";
  // A model-executed session must never sign this profile — or the machine's
  // own ambient Claude configuration — in or out.
  environment.DISABLE_LOGIN_COMMAND = "1";
  environment.DISABLE_LOGOUT_COMMAND = "1";
  environment.DISABLE_UPGRADE_COMMAND = "1";
  // Already implied by the setting above; said outright so that no engine
  // Opensteer starts, on a worker or for a renewal, replaces the shared copy.
  environment.DISABLE_AUTOUPDATER = "1";
  // The person decides which account their tasks run on. Since 2.1.341 Claude Code can refuse to go
  // on with a conversation after they signed in as someone else; a task would stop there.
  environment.CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG = "1";
  return environment;
}

function assertProviderConfiguration(
  supplied: Readonly<Record<string, string>>,
  provider: ClaudeHarnessConfig["provider"],
): void {
  const selectedFlag =
    provider === "anthropic" || provider === "anthropic-compatible"
      ? undefined
      : provider === "bedrock"
        ? "CLAUDE_CODE_USE_BEDROCK"
        : provider === "vertex"
          ? "CLAUDE_CODE_USE_VERTEX"
          : "CLAUDE_CODE_USE_FOUNDRY";
  const allowedFlags = new Set<string>(selectedFlag ? [selectedFlag] : []);
  for (const flag of providerRouteFlags) {
    if (!allowedFlags.has(flag) && isTruthyEnvironmentValue(supplied[flag])) {
      throw new OpensteerError({
        code: "bad_request",
        message: `${flag} conflicts with configured Claude provider ${provider}`,
      });
    }
  }
  if (
    provider !== "anthropic" &&
    provider !== "anthropic-compatible" &&
    (supplied.ANTHROPIC_API_KEY || supplied.ANTHROPIC_AUTH_TOKEN)
  ) {
    throw new OpensteerError({
      code: "bad_request",
      message: `Anthropic API credentials conflict with configured Claude provider ${provider}`,
    });
  }
}

function isTruthyEnvironmentValue(value: string | undefined): boolean {
  return value !== undefined && !["", "0", "false", "no"].includes(value.toLowerCase());
}

function contentToPrompt(
  input: HarnessInput,
  attachments?: ReadonlyMap<string, ResolvedAttachment>,
  allowImages = true,
): string {
  const projected = resolvedInputParts(input, attachments);
  if (!allowImages && projected.images.length > 0)
    throw new OpensteerError({
      code: "bad_request",
      message: "Claude report context cannot contain native image input",
    });
  if (claudeReadsHeader(input)) return harnessInputHeader(input, projected.body);
  const body =
    input.author.kind === "human" ? projected.body : escapeOpensteerPromptMarkers(projected.body);
  const sent = harnessSentLine(input);
  return sent ? `${sent}\n\n${body}` : body;
}

/** A person's text that Claude has to run as a command: exactly what they wrote. */
function slashCommandText(
  input: HarnessInput,
  attachments: ReadonlyMap<string, ResolvedAttachment> | undefined,
): string | undefined {
  if (input.author.kind !== "human") return undefined;
  const { body } = resolvedInputParts(input, attachments);
  return opensWithSlashCommand(body) ? body : undefined;
}

/** What Opensteer says about a message whose own text must stay a command. */
function claudeCommandContext(input: HarnessInput): string | undefined {
  return input.quote ? harnessInputHeader(input, "").trimEnd() : harnessSentLine(input);
}

/**
 * Whether Claude reads a text input under the shared header. Claude Code's own
 * origin names a person or a peer agent in full, but an automation only as a
 * notification, without its name or occurrence, and it has no place for a quote.
 */
function claudeReadsHeader(input: HarnessInput): boolean {
  return (
    input.quote !== undefined || input.author.kind === "trigger" || input.author.kind === "watch"
  );
}

type ClaudeContentBlock =
  | { readonly text: string; readonly type: "text" }
  | {
      readonly source: {
        readonly data: string;
        readonly media_type: "image/png" | "image/jpeg" | "image/webp";
        readonly type: "base64";
      };
      readonly type: "image";
    };

/**
 * Claude Code fits the images of the prompt that starts a turn to 2000×2000
 * and 5 MiB of base64, but sends a message added to a running turn as it is
 * and fails the turn when an image exceeds 5 MiB. Every image is fitted here to
 * what Claude Code itself would send, so both paths deliver the same picture.
 */
const claudeNativeImageLimits = {
  maxEdge: 2_000,
  mediaTypes: attachmentNativeImageMediaTypes,
} as const;
const claudeImageMaxBase64 = 5 * 1_024 * 1_024;
/** The Messages API takes 32 MiB per request; a delivery's images leave 8 MiB for the rest. */
const claudeDeliveryImageMaxBase64 = 24 * 1_024 * 1_024;

function claudeImageMediaType(value: string): "image/png" | "image/jpeg" | "image/webp" {
  if (value === "image/png" || value === "image/jpeg" || value === "image/webp") return value;
  throw new OpensteerError({
    code: "bad_request",
    message: `Claude cannot accept ${value} image input`,
  });
}

function assertClaudeInputBytes(prompts: readonly string[], maxBytes: number): void {
  const bytes = prompts.reduce((total, prompt) => total + Buffer.byteLength(prompt, "utf8"), 0);
  if (bytes > maxBytes) {
    throw new OpensteerError({
      code: "bad_request",
      message: `Claude turn input is ${bytes} bytes, exceeding the configured ${maxBytes}-byte limit`,
    });
  }
}

/** The message with a block of Opensteer's before it: a command is read only from the last block. */
function withLeadingText(message: SDKUserMessage, text: string): SDKUserMessage {
  const { content } = message.message;
  const own = typeof content === "string" ? [{ text: content, type: "text" as const }] : content;
  return {
    ...message,
    message: { ...message.message, content: [{ text, type: "text" }, ...own] },
  };
}

function currentRunContextPrompt(machineAccessNotice: string): string {
  return `${currentRunContextHeading}\n${machineAccessNotice}`;
}

/**
 * Mirrors the message the SDK writes for a one-shot string prompt so streaming
 * input reaches the runtime as the same user turn.
 */
function contentToUserMessage(
  input: HarnessInput,
  prompt: string,
  options: {
    readonly blocks?: readonly ClaudeContentBlock[];
    readonly currentRunContext?: string;
    readonly priority?: SDKUserMessage["priority"];
    readonly shouldQuery: boolean;
    readonly uuid?: SDKUserMessage["uuid"];
  },
): SDKUserMessage {
  return {
    message: {
      content: [
        ...(options.currentRunContext
          ? [
              {
                text: currentRunContextPrompt(options.currentRunContext),
                type: "text" as const,
              },
            ]
          : []),
        ...(options.blocks ?? [{ text: prompt, type: "text" as const }]),
      ],
      role: "user",
    },
    origin: claudeMessageOrigin(input, prompt),
    parent_tool_use_id: null,
    ...(options.priority ? { priority: options.priority } : {}),
    shouldQuery: options.shouldQuery,
    session_id: "",
    timestamp: input.createdAt,
    type: "user",
    ...(options.uuid ? { uuid: options.uuid } : {}),
  };
}

function claudeMessageOrigin(input: HarnessInput, body: string): SDKMessageOrigin {
  const author = input.author;
  switch (author.kind) {
    case "human":
      return { kind: "human" };
    case "agent":
      return { body, from: author.threadId, kind: "peer", name: author.displayName };
    case "connection":
      return { body, from: author.connectionId, kind: "peer", name: author.displayName };
    case "trigger":
      return author.source === "schedule"
        ? { kind: "task-notification", subkind: "scheduled-trigger" }
        : { kind: "task-notification" };
    case "watch":
      return { kind: "task-notification" };
    case "platform":
      return { kind: "task-notification" };
  }
}

function parseQuestions(input: Readonly<Record<string, unknown>>): readonly ParsedQuestion[] {
  if (!Array.isArray(input.questions) || input.questions.length < 1 || input.questions.length > 4) {
    throw new OpensteerError({
      code: "harness_error",
      message: "Claude AskUserQuestion must contain between one and four questions",
    });
  }
  return input.questions.map((candidate, index) => {
    if (!isRecord(candidate)) {
      throw new OpensteerError({
        code: "harness_error",
        message: "Claude emitted an invalid question",
      });
    }
    const providerPrompt = requireNonEmptyString(candidate.question, "Claude question prompt");
    const choices = parseQuestionChoices(candidate.options);
    const id = `question_${index + 1}`;
    return {
      id,
      providerPrompt,
      question: {
        ...(choices ? { choices: [...choices] } : {}),
        // AskUserQuestion promises the model the person can always answer "Other".
        custom: true,
        id,
        multiSelect: candidate.multiSelect === true,
        prompt: providerPrompt,
        secret: false,
      },
    };
  });
}

function parseQuestionChoices(value: unknown): RequestFormField["choices"] {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 100) {
    throw new OpensteerError({
      code: "harness_error",
      message: "Claude emitted an invalid question choices list",
    });
  }
  const choices = value.map((option) => {
    if (!isRecord(option)) {
      throw new OpensteerError({
        code: "harness_error",
        message: "Claude emitted an invalid question choice",
      });
    }
    const label = requireNonEmptyString(option.label, "Claude question choice label");
    const description =
      option.description === undefined
        ? undefined
        : requireNonEmptyString(option.description, "Claude question choice description");
    return { ...(description ? { description } : {}), label, value: label };
  });
  return choices.length > 0 ? choices : undefined;
}

function validateAnswers(questions: readonly ParsedQuestion[], answers: RequestFormAnswers): void {
  const expected = new Set(questions.map(({ id }) => id));
  const actual = Object.keys(answers);
  const unexpected = actual.filter((id) => !expected.has(id));
  const missing = questions.filter(({ id }) => !(id in answers)).map(({ id }) => id);
  if (unexpected.length > 0 || missing.length > 0) {
    throw new OpensteerError({
      code: "bad_request",
      message: [
        unexpected.length > 0 ? `unexpected answers: ${unexpected.join(", ")}` : "",
        missing.length > 0 ? `missing answers: ${missing.join(", ")}` : "",
      ]
        .filter(Boolean)
        .join("; "),
    });
  }
  for (const { id, question } of questions) {
    const values = answers[id];
    if (!values || values.length === 0) {
      throw new OpensteerError({ code: "bad_request", message: `Answer ${id} must not be empty` });
    }
    if (!question.multiSelect && values.length !== 1) {
      throw new OpensteerError({
        code: "bad_request",
        message: `Answer ${id} accepts exactly one value`,
      });
    }
  }
}

function invalidClaudeRequestResponse(): OpensteerError {
  return new OpensteerError({
    code: "bad_request",
    message: "Response does not match the pending Claude Request",
  });
}

function describeToolRequest(toolName: string, input: Readonly<Record<string, unknown>>): string {
  const encoded = safeJson(input);
  const clipped = clipUtf8(encoded, 8 * 1_024);
  return `Claude wants to use ${toolName} with: ${clipped}`;
}

function classifyToolRisk(toolName: string): "low" | "medium" | "high" {
  if (/^(Read|Glob|Grep|WebSearch)$/u.test(toolName)) return "low";
  if (/^(Bash|PowerShell|Write|Edit|NotebookEdit|WebFetch)$/u.test(toolName)) return "high";
  return "medium";
}

function claudeToolIdentity(name: string): ToolIdentity {
  const mcpPrefix = "mcp__";
  if (name.startsWith(mcpPrefix)) {
    const separator = name.indexOf("__", mcpPrefix.length);
    if (separator > mcpPrefix.length && separator + 2 < name.length) {
      const server = name.slice(mcpPrefix.length, separator);
      const tool = name.slice(separator + 2);
      // The driver's own local server is Opensteer's too, not another app's.
      return server === localMcpServerName
        ? { name: tool, namespace: opensteerToolNamespace }
        : opensteerToolIdentity(server, tool);
    }
  }
  return { name, namespace: "claude" };
}

interface ClaudeAssistantError {
  readonly code: SDKAssistantMessageError;
  readonly detail: string;
}

type ClaudeProviderFailure = ClassifiedProviderFailure & { readonly message: string };

const claudeTerminalFailures: Partial<
  Record<NonNullable<SDKResultMessage["terminal_reason"]>, string>
> = {
  api_error: "Claude gave up after repeated API errors.",
  blocking_limit: "Claude's context window is full.",
  budget_exhausted: "Claude exhausted its token budget.",
  image_error: "Claude could not process an image in the conversation.",
  malformed_tool_use_exhausted: "Claude gave up after repeated malformed tool calls.",
  model_error: "Claude's model returned an error.",
  prompt_too_long: "Claude's context window is full.",
  rapid_refill_breaker: "Claude's context refilled too quickly after compaction.",
  structured_output_retry_exhausted: "Claude could not produce the requested structured output.",
  tool_deferred_unavailable: "Claude could not resume a deferred tool call.",
  turn_setup_failed: "Claude could not start the turn.",
};

/**
 * A Run on a worker that failed because the computer's sign-in could not serve
 * it says so in Opensteer's words, not the engine's advice to sign in there,
 * and its conversation continues once the computer can serve it again.
 */
function workerSignInFailure(
  failure: ClaudeProviderFailure | undefined,
  signIn: HarnessWorkerSignInFailure | undefined,
): ClaudeProviderFailure | undefined {
  if (!failure || !signIn) return failure;
  return {
    category: signIn.signedOut ? "auth_error" : "provider_error",
    code: signIn.signedOut ? "authentication_failed" : "worker_sign_in_unavailable",
    message: signIn.message,
    preserveSession: true,
    retryable: !signIn.signedOut,
  };
}

function classifyClaudeResult(
  result: SDKResultMessage,
  assistantError: ClaudeAssistantError | undefined,
  assistantText: string,
  planRejection: { readonly resetAt?: string } | undefined,
): ClaudeProviderFailure | undefined {
  const reason = result.terminal_reason;
  const status = result.subtype === "success" ? result.api_error_status : undefined;
  const terminalDetail = reason === undefined ? undefined : claudeTerminalFailures[reason];
  if (result.subtype === "success" && !result.is_error && !terminalDetail && (status ?? 0) < 400)
    return undefined;
  const authenticationFailed =
    status != null
      ? status === 401 || status === 403
      : assistantError?.code === "authentication_failed" ||
        assistantError?.code === "cloud_credential_error";
  const serverError =
    status != null
      ? status >= 500
      : assistantError?.code === "overloaded" || assistantError?.code === "server_error";
  const transient =
    serverError ||
    status === 429 ||
    (status == null && assistantError?.code === "rate_limit") ||
    reason === "model_error";

  const filteredErrors = result.subtype === "success" ? [] : stripEdeDiagnostics(result.errors);
  const reported =
    result.subtype === "success"
      ? stripEdeDiagnosticLines(result.result)
      : filteredErrors.join("\n");
  const assistantErrorDetail = stripEdeDiagnosticLines(assistantError?.detail ?? "");
  const cleanAssistantText = stripEdeDiagnosticLines(assistantText);

  // Detect gateway 503 wrapping upstream 429 rate-limit error with `(reset after ...)`
  // or 429 gateway credential cooldown reset timestamps.
  const gatewayCooldown =
    result.subtype === "success" && (result.is_error || status === 429 || status === 503)
      ? parseGatewayCooldownResetAt(reported, status ?? undefined)
      : undefined;
  if (gatewayCooldown?.wrapped429) {
    return {
      category: "usage_limit",
      code: "api_error_429",
      message: "Claude API rate limit reached. Try again later.",
      preserveSession: true,
      resetAt: gatewayCooldown.resetAt,
      retryable: true,
    };
  }

  const detail =
    assistantErrorDetail ||
    (reported.startsWith("API Error:") ? reported : "") ||
    terminalDetail ||
    reported ||
    cleanAssistantText ||
    "Claude execution failed";
  if (authenticationFailed) {
    return {
      category: "auth_error",
      code: "authentication_failed",
      message: status === 403 ? detail : `${detail}. Sign in to Claude again.`,
      preserveSession: false,
      retryable: false,
    };
  }
  const explicitQuota =
    /\b(?:insufficient_quota|usage_limit_exceeded|(?:account|monthly|weekly|subscription) (?:quota|usage limit) (?:exhausted|exceeded|reached))\b/iu;
  if (
    !serverError &&
    ((planRejection !== undefined && (status == null || status === 429)) ||
      gatewayCooldown !== undefined ||
      explicitQuota.test(reported) ||
      (status === 429 && explicitQuota.test(assistantErrorDetail)))
  ) {
    const resetAt = gatewayCooldown?.resetAt ?? planRejection?.resetAt;
    return {
      category: "usage_limit",
      code: status === 429 ? "api_error_429" : "rate_limit",
      message: detail,
      preserveSession: true,
      retryable: true,
      ...(resetAt ? { resetAt } : {}),
    };
  }
  return {
    category: "provider_error",
    code:
      status === 429 || status === 529
        ? "claude_harness_error"
        : status != null
          ? `api_error_${status}`
          : terminalDetail && reason
            ? reason
            : "claude_harness_error",
    message:
      status === 529
        ? "Claude API is overloaded (529). Try again shortly."
        : status === 429
          ? "Claude API rate limit reached. Try again later."
          : result.subtype === "success"
            ? detail
            : `${result.subtype}: ${detail}`,
    preserveSession:
      (transient || terminalDetail !== undefined || status != null) &&
      reason !== "turn_setup_failed" &&
      reason !== "tool_deferred_unavailable",
    retryable: transient || (reason === "api_error" && status == null),
  };
}

function parseElicitationSchemaFields(
  schema: Record<string, unknown> | undefined,
): readonly ParsedElicitationField[] | null {
  if (!schema) return [];
  const rawProperties = schema.properties;
  if (!isRecord(rawProperties)) return [];
  const entries = Object.entries(rawProperties);
  if (entries.length === 0) return [];
  const requiredSet = new Set(
    Array.isArray(schema.required)
      ? schema.required.filter((entry): entry is string => typeof entry === "string")
      : [],
  );
  const fields: ParsedElicitationField[] = [];
  for (const [index, [propertyName, definition]] of entries.entries()) {
    if (!isRecord(definition)) return null;
    const type = definition.type;
    const prompt =
      (typeof definition.title === "string" && definition.title.trim()) ||
      (typeof definition.description === "string" && definition.description.trim()) ||
      propertyName;
    const id = `field_${index + 1}`;
    const required = requiredSet.has(propertyName);
    const isSecret =
      definition.format === "password" ||
      /(?:password|secret|token|api[_-]?key)/iu.test(propertyName);
    if (type === "boolean") {
      fields.push({
        id,
        propertyName,
        kind: "boolean",
        required,
        field: {
          choices: [
            { label: "Yes", value: "true" },
            { label: "No", value: "false" },
          ],
          custom: false,
          id,
          multiSelect: false,
          prompt,
          secret: false,
        },
      });
      continue;
    }
    if (type === "number" || type === "integer") {
      fields.push({
        id,
        propertyName,
        kind: type,
        required,
        field: {
          custom: true,
          id,
          multiSelect: false,
          prompt,
          secret: false,
        },
      });
      continue;
    }
    if (type === "array") {
      const items = isRecord(definition.items) ? definition.items : undefined;
      const enumValues = Array.isArray(items?.enum)
        ? items.enum.filter((entry): entry is string => typeof entry === "string")
        : [];
      fields.push({
        id,
        propertyName,
        kind: "string-array",
        required,
        field: {
          ...(enumValues.length > 0
            ? { choices: enumValues.map((value) => ({ label: value, value })) }
            : {}),
          custom: enumValues.length === 0,
          id,
          multiSelect: true,
          prompt,
          secret: false,
        },
      });
      continue;
    }
    if (type === "string" || type === undefined) {
      const enumValues = Array.isArray(definition.enum)
        ? definition.enum.filter((entry): entry is string => typeof entry === "string")
        : [];
      fields.push({
        id,
        propertyName,
        kind: "string",
        required,
        field: {
          ...(enumValues.length > 0
            ? { choices: enumValues.map((value) => ({ label: value, value })) }
            : {}),
          custom: enumValues.length === 0,
          id,
          multiSelect: false,
          prompt,
          secret: isSecret,
        },
      });
      continue;
    }
    return null;
  }
  return fields;
}

function coerceElicitationAnswers(
  fields: readonly ParsedElicitationField[],
  answers: RequestFormAnswers,
): Record<string, string | number | boolean | string[]> {
  const expected = new Set(fields.map(({ id }) => id));
  const unexpected = Object.keys(answers).filter((id) => !expected.has(id));
  if (unexpected.length > 0) {
    throw new OpensteerError({
      code: "bad_request",
      message: `unexpected answers: ${unexpected.join(", ")}`,
    });
  }
  const content: Record<string, string | number | boolean | string[]> = {};
  for (const field of fields) {
    const values = answers[field.id];
    if (!values || values.length === 0) {
      if (field.required) {
        throw new OpensteerError({
          code: "bad_request",
          message: `Answer ${field.id} must not be empty`,
        });
      }
      continue;
    }
    if (field.kind === "string-array") {
      content[field.propertyName] = [...values];
      continue;
    }
    if (values.length !== 1) {
      throw new OpensteerError({
        code: "bad_request",
        message: `Answer ${field.id} accepts exactly one value`,
      });
    }
    const raw = values[0]!;
    if (field.kind === "boolean") {
      if (raw !== "true" && raw !== "false") {
        throw new OpensteerError({
          code: "bad_request",
          message: `Answer ${field.id} must be true or false`,
        });
      }
      content[field.propertyName] = raw === "true";
    } else if (field.kind === "number" || field.kind === "integer") {
      const parsedNumber = Number(raw);
      if (
        !Number.isFinite(parsedNumber) ||
        (field.kind === "integer" && !Number.isInteger(parsedNumber))
      ) {
        throw new OpensteerError({
          code: "bad_request",
          message: `Answer ${field.id} must be a valid ${field.kind}`,
        });
      }
      content[field.propertyName] = parsedNumber;
    } else {
      content[field.propertyName] = raw;
    }
  }
  return content;
}

/** Cumulative process accounting, including native subagents and compaction. */
function claudeRunUsage(message: ClaudeRunningCount): RunUsage | undefined {
  const models = Object.values(message.modelUsage);
  if (models.length === 0) return undefined;
  const totals = models.reduce(
    (sum, model) => ({
      cacheWriteTokens: sum.cacheWriteTokens + model.cacheCreationInputTokens,
      cachedInputTokens: sum.cachedInputTokens + model.cacheReadInputTokens,
      inputTokens: sum.inputTokens + model.inputTokens,
      outputTokens: sum.outputTokens + model.outputTokens,
    }),
    { cacheWriteTokens: 0, cachedInputTokens: 0, inputTokens: 0, outputTokens: 0 },
  );
  // The provider's numbers are evidence, not a contract: anything that is not
  // a usable count leaves the Run with no usage rather than a repaired one.
  const parsed = RunUsageSchema.safeParse({
    cacheWriteTokens: Math.round(totals.cacheWriteTokens),
    cachedInputTokens: Math.round(totals.cachedInputTokens),
    costUsd: message.total_cost_usd,
    inputTokens: Math.round(totals.inputTokens),
    outputTokens: Math.round(totals.outputTokens),
  });
  return parsed.success ? parsed.data : undefined;
}

function claudeUsageDelta(
  baseline: ClaudeRunningCount | undefined,
  current: ClaudeRunningCount,
  baselineKnown: boolean,
): RunUsage | undefined {
  if (!baselineKnown) return undefined;
  const totals = claudeRunUsage(current);
  if (!totals || !baseline) return totals;
  const previous = claudeRunUsage(baseline);
  if (!previous) return undefined;
  for (const [model, entry] of Object.entries(baseline.modelUsage)) {
    const next = current.modelUsage[model];
    if (!next) return undefined;
    for (const key of [
      "inputTokens",
      "outputTokens",
      "cacheReadInputTokens",
      "cacheCreationInputTokens",
    ] as const) {
      if (next[key] < entry[key]) return undefined;
    }
  }
  const result = RunUsageSchema.safeParse(
    Object.fromEntries(
      Object.entries(totals).map(([key, value]) => [
        key,
        typeof value === "number" ? value - (previous[key as keyof RunUsage] ?? 0) : value,
      ]),
    ),
  );
  return result.success ? result.data : undefined;
}

function sanitizeErrorMessage(
  message: string,
  environment: Readonly<Record<string, string>>,
  maxBytes: number,
): string {
  let sanitized = redactNetworkCredentials(message, engineDiagnosticSecrets(environment, 4));
  sanitized = sanitized.replace(/os_secret_[A-Za-z0-9_-]+/gu, "[OPAQUE_CREDENTIAL]");
  return clipUtf8(sanitized, maxBytes);
}

const maxThinkingTextChars = 250_000;

/** The text of a Claude content array or string, or null when it has none. */
function claudeTextContent(content: unknown): string | null {
  if (typeof content === "string") return content || null;
  if (!Array.isArray(content)) return null;
  const text = content
    .flatMap((block: unknown) =>
      isRecord(block) && block.type === "text" && typeof block.text === "string"
        ? [block.text]
        : [],
    )
    .join("\n");
  return text || null;
}

function truncateThinkingText(text: string): string {
  return text.length > maxThinkingTextChars ? `${text.slice(0, maxThinkingTextChars)}…` : text;
}

function clipUtf8(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
  const suffix = "\n[truncated]";
  const suffixBytes = Buffer.byteLength(suffix, "utf8");
  const target = Math.max(0, maxBytes - suffixBytes);
  let clipped = Buffer.from(value, "utf8").subarray(0, target).toString("utf8");
  while (Buffer.byteLength(clipped, "utf8") > target) clipped = clipped.slice(0, -1);
  return `${clipped}${suffix}`;
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return "[non-serializable input]";
  }
}

function requireNonEmptyString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new OpensteerError({ code: "harness_error", message: `${label} is missing` });
  }
  return value;
}

/**
 * The session's input stream stays open across Runs so the runtime keeps a
 * streaming session; the turn ends on the SDK result message, never on input
 * exhaustion.
 */
class ClaudeTurnInput implements AsyncIterable<SDKUserMessage> {
  readonly #queued: SDKUserMessage[] = [];
  #ended = false;
  #wake: (() => void) | undefined;

  push(message: SDKUserMessage): void {
    if (this.#ended) {
      throw new OpensteerError({
        code: "conflict",
        message: "Claude turn input stream is already closed",
      });
    }
    this.#queued.push(message);
    this.#wake?.();
  }

  drainTo(target: ClaudeTurnInput): void {
    for (const message of this.#queued.splice(0)) target.push(message);
  }

  end(): void {
    if (this.#ended) return;
    this.#ended = true;
    this.#wake?.();
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<SDKUserMessage, void> {
    for (;;) {
      const next = this.#queued.shift();
      if (next) {
        yield next;
        continue;
      }
      if (this.#ended) return;
      await new Promise<void>((resolveWake) => {
        this.#wake = resolveWake;
      });
      this.#wake = undefined;
    }
  }
}

/** Retains only the trailing window of provider output for a failure report. */
class BoundedTextTail {
  readonly #maxChars: number;
  #text = "";

  constructor(maxChars: number) {
    this.#maxChars = maxChars;
  }

  append(chunk: string): void {
    const combined = `${this.#text}${chunk}`;
    this.#text =
      combined.length > this.#maxChars
        ? combined.slice(combined.length - this.#maxChars)
        : combined;
  }

  value(): string {
    return this.#text;
  }
}

class BoundedTextCollector {
  readonly #maxBytes: number;
  #bytes = 0;
  #chunks: string[] = [];
  #truncated = false;

  constructor(maxBytes: number) {
    this.#maxBytes = maxBytes;
  }

  append(chunk: string): void {
    if (this.#truncated || chunk.length === 0) return;
    const remaining = this.#maxBytes - this.#bytes;
    if (remaining <= 0) {
      this.#truncated = true;
      return;
    }
    const clipped = clipUtf8(chunk, remaining);
    const bytes = Buffer.byteLength(clipped, "utf8");
    this.#chunks.push(clipped);
    this.#bytes += bytes;
    if (bytes < Buffer.byteLength(chunk, "utf8") || this.#bytes >= this.#maxBytes) {
      this.#truncated = true;
    }
  }

  value(): string {
    const combined = this.#chunks.join("");
    return this.#truncated && !combined.endsWith("[truncated]")
      ? clipUtf8(`${combined}\n[truncated]`, this.#maxBytes)
      : combined;
  }
}

const claudeLightModels = backgroundLightModels("claude");

/** The person's settings may send Claude Code to a cloud, a gateway or a router's own models. */
function usesAnthropic({ account, models }: ClaudeInspection): boolean {
  const recommended = models.find(({ value }) => value === claudeRecommendedModelValue);
  return (
    (account?.apiProvider ?? "firstParty") === "firstParty" &&
    (recommended?.resolvedModel ?? "claude-").startsWith("claude-")
  );
}

function claudeCatalogModels(models: readonly ModelInfo[]): readonly HarnessModelDescriptor[] {
  const providerId = ModelProviderIdSchema.parse("anthropic");
  const groups = new Map<string, ModelInfo[]>();
  for (const model of models) {
    const modelId = ModelIdSchema.parse(model.resolvedModel ?? model.value);
    const group = groups.get(modelId) ?? [];
    group.push(model);
    groups.set(modelId, group);
  }
  return [...groups.entries()].map(([modelId, aliases]) => {
    const representative =
      aliases.find((model) => model.value === modelId) ??
      aliases.find((model) => model.value !== claudeRecommendedModelValue) ??
      aliases[0];
    if (!representative) throw new Error("Claude returned an empty model alias group");
    const supportedEfforts = [
      ...new Set(
        aliases.flatMap((model) =>
          model.supportsEffort ? (model.supportedEffortLevels ?? []) : [],
        ),
      ),
    ];
    if ((supportedEfforts as readonly string[]).includes(claudeEngineDefaultEffort)) {
      throw new Error(`Claude Code lists a reasoning level named ${claudeEngineDefaultEffort}`);
    }
    return {
      // Every model Claude Code offers reads images; the CLI has never
      // listed one that does not.
      acceptsImages: true,
      ...(representative.description
        ? { description: representative.description.slice(0, 500) }
        : {}),
      displayName: representative.displayName,
      isDefault: aliases.some((model) => model.value === claudeRecommendedModelValue),
      modelId: ModelIdSchema.parse(modelId),
      options: [
        ...(supportedEfforts.length > 0
          ? [
              {
                defaultValue: claudeEngineDefaultEffort,
                id: claudeEffortOptionId,
                label: "Reasoning",
                type: "select" as const,
                values: [
                  {
                    description: "Claude Code chooses for this model",
                    label: "Default",
                    value: claudeEngineDefaultEffort,
                  },
                  ...supportedEfforts.map((value) => ({
                    label: reasoningEffortLabel(value),
                    value,
                  })),
                ],
              },
            ]
          : []),
        ...(aliases.some((model) => model.supportsFastMode === true)
          ? [
              {
                defaultValue: false,
                id: claudeFastModeOptionId,
                label: "Fast mode",
                type: "toggle" as const,
              },
            ]
          : []),
      ],
      providerId,
    };
  });
}

/** The model as Claude Code takes it: a larger context is a suffix on the id. */
function claudeModel({ modelId, nativeModelId, options }: ModelSelection): string {
  const model = nativeModelId ?? modelId;
  return options[claudeContextOptionId] === "1m" ? `${model}[1m]` : model;
}

const claudeThinks = ({ options }: ModelSelection) => options[claudeThinkingOptionId] !== false;

function claudeEffortOptions(options: ModelSelection["options"]): Pick<Options, "effort"> {
  const effort = options[claudeEffortOptionId];
  return typeof effort === "string" && effort !== claudeEngineDefaultEffort
    ? { effort: effort as NonNullable<Options["effort"]> }
    : {};
}
