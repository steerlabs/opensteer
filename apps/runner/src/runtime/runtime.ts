import {
  harnessSessionBrokenFailureCode,
  harnessUsageLimitFailureCode,
  parseUsageLimitResetAt,
  runOutOfMemoryCode,
  runTerminationUnprovenCode,
  ModelIdSchema,
} from "@opensteer/core";
import {
  createToolImageStore,
  killedSupervisedProcesses,
  protocolLogDirectory,
  withGeneratedImageReplies,
  withStoredImages,
} from "@opensteer/harness";
import {
  cloudComputerDiskWasFull,
  cloudComputerDiskFullCode,
} from "@opensteer/control-plane-protocol";
import type { RunFileExecution } from "@opensteer/protocol";
import { redactToolArgumentsForStorage } from "@opensteer/protocol/command-table";
import { RunFileError, type RunFileAccess } from "../attachments/run-files.js";
import { AppServerManager } from "../apps/app-server-manager.js";
import { VoiceCalls } from "../voice/voice-calls.js";
import { z } from "zod";
import { AmbientCredentialWatcher } from "../harness/credential-watcher.js";
import type { ProviderModels } from "../harness/provider-models.js";

import { isOpensteerPersonalContextSkill } from "@opensteer/agent-tools";
import { systemClock, type Clock } from "@opensteer/shared/clock";
import {
  AutomaticEngineUpdates,
  previousVersionPlan,
  runEngineMaintenance,
  verifyEngineUpdate,
} from "../harness/engine-maintenance.js";
import { MutationQueue, KeyedMutationQueue } from "@opensteer/shared/mutationQueue";
import { setPrivateDirectoryMode } from "@opensteer/shared/privateFiles";
import {
  engineDiagnosticSecrets,
  networkEnvironmentNames,
  redactNetworkCredentials,
  safeMessage,
  shortNamedSecrets,
} from "@opensteer/shared/safeMessage";
import { selectEnvironment } from "@opensteer/shared/userEnvironment";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { randomUUID } from "node:crypto";
import { prepareWorkspaceDisk } from "../workers/workspace-disk.js";
import { ExtraComputers } from "../workers/extra-computers.js";
import { LostCommands, lossesVariable } from "../workers/lost-commands.js";
import { RunMemory } from "../workers/run-memory.js";
import {
  liveFolderNotice,
  pccRunReturnsNamedFiles,
  plannedComputer,
  sharedComputerEnvironment,
  sharedComputerNotice,
  keepEnvironment,
} from "../workers/shared-computer-notice.js";
import fsPromises, { mkdir, mkdtemp, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { delimiter, dirname, join, resolve } from "node:path";
import { defaultRunnerMaxConcurrentTriggerPrograms, type RunnerConfig } from "@opensteer/config";
import {
  createId,
  executionNodeMessageMaxLength,
  createToolArguments,
  harnessCatalog,
  harnessCatalogEntry,
  harnessRuntimeVersion,
  messageContentMaxSerializedBytes,
  messageTextPartMaxLength,
  OpensteerError,
  requestChoiceTextMaxLength,
  requestLabelMaxLength,
  requestTextMaxLength,
  requestTitleMaxLength,
  runFailureMessageMaxLength,
  runRetryMessageMaxLength,
  surrogateSafeCut,
  toolOutputTextMaxBytes,
  utf8ByteLength,
  utf8HeadAndTail,
  utf8Prefix,
  type ComputerFolder,
  type ContentPart,
  type ExecutionNodeId,
  type UserId,
  type EnvironmentId,
  type RequestPresentation,
  type HarnessId,
  type HarnessInstanceId,
  type LiveItem,
  type RequestId,
  type RuntimeMode,
  type RunId,
  type TaskPurpose,
  type ThreadId,
  type ToolOutputImage,
  type TriggerOccurrenceId,
  type TriggerWatchActivationId,
} from "@opensteer/core";
import {
  assertFreshProviderSessionContext,
  discoverModelServers,
  HarnessSteerDeliveryUnknownError,
  HarnessStopUnprovenError,
  identifyModelServer,
  isHarnessLiveEvent,
  isOpenStopProven,
  LiveSessionDirectory,
  normalizeReadyCatalogPayload,
  normalizeSubProviders,
  type HarnessGenerateTextResult,
  type HarnessDurableEvent,
  type EngineInstallPlan,
  type EngineUpdatePlan,
  type HarnessLiveEvent,
  type HarnessInstanceDefinition,
  type HarnessObservedConnection,
  type HarnessRegistry,
  type ResolvedEngineInstallation,
  type HarnessProcessLaunchWrapper,
  type HarnessSharedEngineLaunch,
  type HarnessSession,
  type ResolvedAttachment,
  signInRenewalsUnderWay,
} from "@opensteer/harness";
import {
  backgroundTextAttemptsPerRunner,
  HarnessInstanceCatalogSchema,
  HarnessObservedUsageSchema,
  PendingAgentEventV2Schema,
  pendingAgentEventMaxSerializedBytes,
  type HarnessObservedUsage,
  type PendingAgentEvent,
  type ProtocolError,
  type HostToRunnerMessage,
  type HarnessAuthenticationState,
  type HarnessInstallState,
  type HarnessInstallation,
  type HarnessInstanceCatalog,
  type McpServer,
  type ModelServer,
  type RunnerHarnessDriver,
  type RunnerCommand,
  type RunnerOperationalReport,
  type RunnerVoiceCommand,
  type RunnerVoiceResult,
  type RunWorkspace,
  type RunAttachmentPlan,
} from "@opensteer/protocol";
import type { TriggerExecutionOutput } from "@opensteer/triggers";
import {
  HostTransportError,
  type HostTransport,
  type ProviderContinuationIdentityProjector,
} from "@opensteer/runner-client";
import { ReplyFolders } from "../folders/reply-folders.js";
import { KeptUnits, ownsKeptListener, taskVariable } from "./kept-units.js";
import { BackgroundWork } from "./background-work.js";
import { CommandLedger, type CommandDecision } from "../agent/command-ledger.js";
import {
  runInstructionsDirectoryName,
  type AgentHomeAccess,
  type AgentHomeWorkspace,
} from "../folders/agent-home.js";
import { diskFull } from "../folders/brought-files.js";
import type { MachineFactsSource } from "../machine-facts.js";
import { planAgentSkills, type AgentSkillBundle } from "../skills/agent-skills.js";
import type { RunnerLogger } from "../host/host-connection.js";
import {
  launchPluginPackage,
  readComputerPluginPackage,
  resolveCachedRunPlugins,
} from "../skills/plugin-cache.js";
import type { PluginSyncPort } from "../skills/plugin-sync.js";
import { resolveSkillPlan } from "../skills/skill-plan.js";
import { type AgentHomeSkills, discoverAgentHomeSkills } from "../skills/agent-home-skills.js";
import {
  type AgentHomeSettingsRead,
  readAgentHomeSettings,
  watchAgentHomeSettings,
} from "../settings/agent-home-settings.js";
import { BrowserCdpRelay } from "../browser/browser-cdp-relay.js";
import { CredentialProxy } from "../credentials/credential-proxy.js";
import { RunCredentials } from "../credentials/run-credentials.js";
import { EngineStarts } from "./engine-starts.js";
import {
  ExecutionContainment,
  executionScopeVariable,
  readMachineBootId,
  type TerminationProof,
  type RunnerShutdownProof,
} from "./execution-containment.js";
import {
  runnerMemoryBytes,
  warmEngineIdleCap,
  warmEngineKey,
  WarmEnginePool,
  type WarmEngine,
} from "./warm-engine-pool.js";
import { type MemoryKills } from "./memory-kills.js";
import { startProgramEndpoints, type ProgramEndpointSet } from "../agent/program-endpoints.js";
import { AutomationScriptExecutor, type AutomationScriptEvent } from "../agent/script-executor.js";
import { WatchSupervisor } from "../triggers/watch-supervisor.js";
import { installOpensteerCli, type OpensteerCli } from "../agent/opensteer-cli.js";
import {
  isMachineAccessRoutes,
  isMachineAccessSetup,
  machineAccessLaunchIdentity,
  machineAccessTargets,
  planMachineAccess,
  renderMachineAccessNotice,
  setupMachineAccess,
  type MachineAccessSetup,
  type MachineAccessUnavailableReason,
  type MachineAccessValidationHook,
} from "../shell/machine-access-setup.js";
import {
  existingIsolatedHarnessProviderState,
  harnessProfileDirectory,
  prepareHarnessProviderState,
  removeHarnessProviderState,
  type HarnessProviderStateOptions,
} from "../harness/harness-provider-state.js";
import {
  boundedMcpServers,
  readMcpServerChoices,
  updateMcpServerChoices,
} from "../harness/mcp-server-choices.js";
import { AttachmentCache } from "../attachments/attachment-cache.js";
import { LiveProgressBuffer } from "./live-progress.js";
import { RunJournal, RunJournalError } from "./run-journal.js";
import { HeldForReaders, thoughtHoldMs, type RecordedEvent } from "./held-for-readers.js";
import { RunStart } from "./run-start.js";

/** A Run's fresh capability tokens, or null once its grant has ended. */
export type RefreshedRunCredentials = { readonly run: string } | null;

/** Which engines a driver advertisement says this computer can run, and through what. */
export type HarnessDriverAvailability =
  | Pick<Extract<RunnerHarnessDriver, { readiness: "unavailable" }>, "driverKind" | "readiness">
  | Pick<
      Exclude<RunnerHarnessDriver, { readiness: "unavailable" }>,
      "driverKind" | "readiness" | "managedRuntime" | "sources" | "steering"
    >;

export type ProxyTokenRenewalTarget = Extract<
  RunnerOperationalReport,
  { readonly type: "runner.proxy-token.renew" }
>["target"];

export type ProxyTokenRenewalResult = Pick<
  Extract<HostToRunnerMessage, { readonly type: "host.proxy-token.renewed" }>,
  "browserCdp" | "mcp" | "reason"
>;

export interface RunnerMessageSink {
  send(
    message: RunnerOperationalReport,
    options?: { readonly waitForDelivery: true },
  ): Promise<void>;
  /** Undefined when the Host gave no answer; the Run keeps its tokens and retries. */
  refreshRunCredentials?(runId: RunId): Promise<RefreshedRunCredentials | undefined>;
  requestPluginSync?(): void;
  /** On-demand renewal of a watch or firing's Host capability token over the WebSocket. */
  renewProxyToken?(target: ProxyTokenRenewalTarget): Promise<ProxyTokenRenewalResult | undefined>;
  /** Uploads a recorded tool output image into Host-owned storage before the event is emitted. */
  publishOutputImage?(image: ToolOutputImage, signal: AbortSignal): Promise<void>;
}

/** What a Run may reach on disk (`RunnerRuntime.#runFolders`). */
interface RunFolders {
  readonly workingDirectory: string;
  readonly writableRoots: readonly string[];
  readonly fileRoot: string;
  /** Agent home, for the person's skills and settings; null without personal context. */
  readonly agentHome: string | null;
}

export interface RunnerRuntimeOptions {
  readonly providerModels?: ProviderModels;
  /** Execution leases and activity checkpoints; request, engine and transport budgets stay real. */
  readonly executionClock?: Clock;
  readonly backgroundActivityCheckpointMs?: number | undefined;
  readonly journalShutdownDrainMs?: number | undefined;
  readonly maxInFlightUnackedEvents?: number | undefined;
  readonly maxInFlightUnackedBytes?: number | undefined;
  readonly maxConnectionInFlightEvents?: number | undefined;
  readonly maxConnectionInFlightBytes?: number | undefined;
  /**
   * How long a stopped Run's engine gets before its processes are ended, and
   * how long a session on a shared engine gets to settle its stop before the
   * Run's end is unknown. Tests shorten them.
   */
  readonly stopTimings?: {
    readonly graceMs?: number;
    readonly sharedEngineSettleMs?: number;
    readonly uncontainedRetryMs?: number;
    readonly unprovenLastResortMs?: number;
  };
  /** Schedules credential refresh only; leases, sockets and engine timers stay real. */
  readonly credentialRefreshClock?: Pick<Clock, "schedule">;
  readonly attachmentCache?: AttachmentCache;
  readonly agentSkills: AgentSkillBundle;
  /** Available-memory callback for warm-engine pressure eviction; defaults to `machineFacts` or platform fallback. */
  readonly availableMemory?: () => number | undefined;
  readonly browserHarnessExecutable: string;
  readonly bootId: string;
  /** Proves each execution's processes gone; built from the boot and data directory when omitted. */
  readonly containment?: ExecutionContainment;
  /** Whether this Runner's startup reap verified that all earlier boots' processes are gone. */
  readonly runnerId?: string;
  readonly earlierBootsContained?: boolean;
  /** The Runner's whole data directory: the root model-executed tools must never read. */
  readonly dataDirectory: string;
  readonly deploymentShape: RunnerConfig["deploymentShape"];
  readonly environmentId: RunnerCommand["environmentId"];
  readonly harnesses: HarnessRegistry;
  readonly hostTransport: HostTransport;
  readonly pluginSync?: PluginSyncPort;
  readonly logger?: RunnerLogger;
  /** Shared live machine-facts sampler (provides macOS `vm_stat` available memory for warm-engine eviction). */
  readonly machineFacts?: MachineFactsSource;
  /**
   * The kernel's count of the Runner's processes killed for lack of memory,
   * where the Runner can read one (its Linux cgroup); marked as each Run starts
   * and read again only when a Run failed.
   */
  readonly memoryKills?: MemoryKills;
  /** This is a Cloud Computer: many Runs share it, and nobody sits in front of it. */
  readonly cloudComputer?: boolean;
  /**
   * Whether a SIGKILL its supervisor did not send ended an engine process of
   * this containment scope. By default, the supervised processes' own record.
   */
  readonly engineKilled?: (scope: string) => boolean;
  /** AI engines this computer starts at the same moment. By default one per processor. */
  readonly enginesStartingAtOnce?: number;
  /**
   * The person stopped agents on this computer. While true, new Runs and
   * Trigger programs are refused as not ready, so the Home keeps them queued.
   */
  readonly maxConcurrentTriggerPrograms?: number;
  readonly maxJournalMemoryBytes?: number;
  readonly machineAccess?: {
    readonly helperBinary: string;
    readonly validationHook?: MachineAccessValidationHook;
  };
  readonly mode?: RuntimeMode;
  /**
   * Where model server apps keep their own settings — the person's home on
   * their own computer. Tests point it at a temporary home.
   */
  readonly modelServerHome?: string;
  readonly nativeFsHelperBinary?: string;
  readonly networkSecrets?: readonly string[];
  readonly nodeExecutable?: string;
  readonly privateStateDirectory: string;
  readonly projectContinuationIdentity: ProviderContinuationIdentityProjector;
  /** This computer can get a new key and keep its engines' stores, as a restored one does. */
  readonly storesOutliveKey?: boolean;
  /** Keep the engines current from the beginning, until the person turns that off. */
  readonly automaticEngineUpdates?: boolean | undefined;
  readonly scriptExecutor?: Pick<AutomationScriptExecutor, "execute">;
  readonly agentHome: AgentHomeAccess;
  readonly watchSupervisor?: Pick<
    WatchSupervisor,
    "activeActivationIds" | "close" | "connectionLost" | "reconcile"
  > &
    Partial<Pick<WatchSupervisor, "stopAttempt">>;
}

type HarnessAuthenticationResponse = Pick<
  Extract<RunnerOperationalReport, { readonly type: "runner.harness-authentication" }>,
  "driverKind" | "harnessInstanceId" | "state"
>;

interface HarnessAuthenticationEntry {
  /** The MCP server this signs in to, when it isn't the account itself. */
  readonly mcpServer?: string;
  /** A successful sign-in can finish while its Home is offline. */
  readonly signedInAt?: number;
  readonly connectionSlot?: string;
  /** Settles only after provider startup or a pending sign-in has ended. */
  readonly completion?: Promise<void>;
  readonly driverKind: HarnessAuthenticationResponse["driverKind"];
  /** Epoch milliseconds after which this interaction may no longer be replayed. */
  readonly expiresAt: number;
  readonly methodId?: string;
  readonly state: HarnessAuthenticationState;
  /** Holds the stop reservation while cancellation is active or awaiting an explicit retry. */
  readonly stopping?: Promise<void>;
  /** The reserved stop attempt ended without proving the process gone and may be retried. */
  readonly stoppingFailed?: boolean;
  readonly cancel?: () => Promise<void>;
  readonly submit?: (value: string) => Promise<void>;
  readonly renew?: ((value: string) => Promise<void>) | undefined;
}

/**
 * What a Run has reported that the Host has not acknowledged: its durable
 * events by ordinal and its session binding. They survive a lost connection
 * and are replayed, in order, on the next one.
 */
interface RunReports {
  readonly events: RunJournal;
  readonly start: RunStart;
  readonly held: HeldForReaders;
  readonly queue: MutationQueue;
  sessionBound: Extract<RunnerOperationalReport, { readonly type: "runner.session-bound" }> | null;
  /** Pre-start prompt-dispatched signal, cleared once a durable event supersedes it. */
  runWorking: Extract<RunnerOperationalReport, { readonly type: "runner.run-working" }> | null;
  delivery?: RunDelivery;
  discarded?: true;
  readFailure?: { readonly ordinal: number; readonly attempts: number };
  terminal: PendingAgentEvent | null;
  terminalPending?: true;
}

interface RunDelivery {
  readonly connection: RunnerMessageSink;
  readonly replayBudget: RunReplayBudget;
  readonly live: {
    readonly beforeOrdinal: number;
    readonly send: () => Promise<void>;
    readonly done: () => void;
  }[];
  sessionBoundSent: boolean;
  runWorkingSent: boolean;
  /** The highest ordinal sent on the current connection, in order. */
  sentThrough: number;
  readonly unacked: Map<number, number>;
  unackedBytes: number;
  writingOrdinal?: number;
  readRetry?: NodeJS.Timeout;
  stopReceiptSent?: PendingAgentEvent;
  sending?: Promise<void>;
  failed?: true;
}

/** Reserves credit before the socket queues a frame and returns it on ACK. */
class RunReplayBudget {
  readonly #maxEvents: number;
  readonly #maxBytes: number;
  readonly #waiting = new Map<
    RunDelivery,
    { readonly bytes: number; readonly ready: PromiseWithResolvers<boolean> }
  >();
  #events = 0;
  #bytes = 0;

  constructor(maxEvents: number, maxBytes: number) {
    this.#maxEvents = maxEvents;
    this.#maxBytes = maxBytes;
  }

  reserve(delivery: RunDelivery, bytes: number): boolean | Promise<boolean> {
    if (this.#waiting.size === 0 && this.#tryReserve(bytes)) return true;
    const ready = Promise.withResolvers<boolean>();
    this.#waiting.set(delivery, { bytes, ready });
    return ready.promise;
  }

  cancel(delivery: RunDelivery): void {
    const waiting = this.#waiting.get(delivery);
    if (!waiting) return;
    this.#waiting.delete(delivery);
    waiting.ready.resolve(false);
    this.#wake();
  }

  release(bytes: number): void {
    this.#events -= 1;
    this.#bytes -= bytes;
    this.#wake();
  }

  #tryReserve(bytes: number): boolean {
    // A single event can exceed an injected byte limit.
    if (
      this.#events >= this.#maxEvents ||
      (this.#events > 0 && this.#bytes + bytes > this.#maxBytes)
    )
      return false;
    this.#events += 1;
    this.#bytes += bytes;
    return true;
  }

  #wake(): void {
    for (const [delivery, { bytes, ready }] of this.#waiting) {
      if (!this.#tryReserve(bytes)) return;
      this.#waiting.delete(delivery);
      ready.resolve(true);
    }
  }
}

/** One Run executing on this Runner, as the computer it runs on may show it. */
export interface RunnerLocalActivity {
  readonly runId: RunId;
  readonly threadId: ThreadId;
  /** When this Runner admitted the Run, as an ISO time. */
  readonly startedAt: string;
  readonly purpose: TaskPurpose;
  /** The engine doing the work, as the person named it. */
  readonly engine: string;
}

interface ActiveRun {
  interruptionCause?: "lease-lost";
  /** When this Runner admitted the Run. */
  readonly admittedAt: number;
  /** Gives back this Run's place among the engines that are starting (`EngineStarts`). */
  engineUp?: () => void;
  /** Runs while a finished thought waits for what follows it (`HeldForReaders`). */
  thoughtTimer?: NodeJS.Timeout;
  shutdown?: boolean;
  readonly abort: AbortController;
  readonly command: Extract<RunnerCommand, { readonly type: "run.execute" }>;
  environment?: Readonly<Record<string, string>>;
  proxiedSecret?: string;
  redaction?: {
    readonly runToken: string | undefined;
    readonly environment: Readonly<Record<string, string>> | undefined;
    readonly proxiedSecret: string | undefined;
    readonly value: RunDiagnosticRedaction;
  };
  readonly journal: RunReports;
  journalError?: RunJournalError;
  inBackground: boolean;
  lastDurableActivityAt: number;
  /** Local time after which the Run stops unless the Host renews its lease. */
  leaseDeadline: number;
  /**
   * Whether `leaseDeadline` was measured from a moment this Runner chose
   * before the Host granted the lease, so it can never outlast the Host's
   * record. The deadline taken at admission was not: it is replaced, not
   * extended, by the first grant that is.
   */
  leaseCorrelated: boolean;
  readonly leaseGrant: {
    readonly promise: Promise<void>;
    readonly resolve: () => void;
  };
  readonly leaseMs: number;
  /** Streaming text not yet completed by a durable event. */
  readonly live: LiveProgressBuffer;
  assistantMessageId?: import("@opensteer/core").MessageId;
  /** Maps harness-chosen assistant message IDs to the durable IDs emitted to the Host. */
  readonly driverMessageIds: Map<
    import("@opensteer/core").MessageId,
    import("@opensteer/core").MessageId
  >;
  readonly cancelledRequestIds: Set<RequestId>;
  readonly pendingRequestIds: Set<RequestId>;
  requestAnswersRevoked?: true;
  /**
   * The Host already ended this Run without it. Nothing more is sent for it:
   * its outcome is durable there, and a late event would only be refused.
   */
  revoked?: boolean;
  /** An explicit Stop wins over an engine completion while this Run is still held. */
  interrupted?: true;
  forcedStop?: Promise<TerminationProof>;
  parked?: true;
  readonly saturatedToolDeltaCallIds: Set<string>;
  readonly toolDeltaBytes: Map<string, number>;
  readonly toolNodeIds: Map<string, ExecutionNodeId>;
  /** What it may reach on disk, from `runFolders`; set once it has a working directory. */
  folders?: RunFolders;
  /**
   * What the engine reaches the Host and the browser through, while this Run
   * holds them; cut on interrupt. A Run that hands its engine on lets go of
   * both, so nothing it does later reaches the Run that takes the engine.
   */
  browserCdpRelay?: BrowserCdpRelay;
  credentialProxy?: CredentialProxy;
  /** What the engine's `ssh` reaches the Host through, while this Run holds it. */
  machineAccessRelay?: MachineAccessSetup["relay"];
  /** Its access was cut; nothing lends this Run a relay again. */
  localAccessEnded?: boolean;
  /** The Run's current Host tokens once it executes, replaced by each refresh. */
  credentials?: RunCredentials;
  /** Refreshing the Run's tokens, which ends with its execution. */
  readonly credentialLifetime: AbortController;
  /** The containment scope of the Run's processes: its own, or its warm engine's. */
  containmentScope: string;
  voiceCall?: import("@opensteer/harness").HarnessVoiceCall;
  session?: HarnessSession;
  settling?: boolean;
  readonly fileTasks: Set<Promise<unknown>>;
  readonly fileAbort: AbortController;
  readonly steerTasks: Set<Promise<CommandDecision>>;
  task?: Promise<void>;
}

type EngineSessionEndResult =
  | { readonly proven: true; readonly termination: "proven" }
  | {
      readonly proven: false;
      readonly termination: Exclude<TerminationProof, "proven">;
      readonly engineStopping?: Promise<void> | undefined;
      readonly lastResort?: (() => Promise<void>) | undefined;
    };

type ExecutionEndReport = Extract<
  RunnerOperationalReport,
  {
    readonly type: "runner.event" | "runner.trigger-result" | "runner.watch-status";
  }
>;

interface UnverifiedRunEnd {
  /** An engine stop that has not settled yet. */
  readonly engineStopped?: { readonly done: boolean };
  readonly journalUndeliverable?: true;
  readonly scope: string;
  readonly report: Extract<ExecutionEndReport, { type: "runner.event" }>;
}

interface ActiveTriggerProgram {
  readonly abort: AbortController;
  readonly command: Extract<RunnerCommand, { readonly type: "trigger.execute" }>;
  sink: RunnerMessageSink;
  task?: Promise<void>;
}

/**
 * The most Runs one Runner holds at once: running, plus ended ones whose events the Host has yet
 * to acknowledge. Not a limit on work: the heartbeat and the attach lists carry at most 1,000
 * Runs on the wire, and the attach list carries both, so a Run past them could not be reported.
 */
export const maxRunningRuns = 1_000;
const liveFlushIntervalMs = 50;
/** How long, and how much of, ended Runs' unacknowledged journals are kept. */
const settledJournalRetentionMs = 24 * 60 * 60_000;
const maxSettledJournalBytes = 64 * 1_024 * 1_024;
const maxJournalReadFailures = 3;
/** How long a finished sign-in waits for the Host to have what ended before it. */
const signInOutcomeWaitMs = 10_000;
const heldReportMs = 250;
const journalReadRetryMs = 50;
const liveMaxPendingBytes = 32 * 1_024;
const liveMaxInFlightBytes = 256 * 1_024;
/** Wrapper bytes for `{"event":<json>,"type":"runner.event"}` minus the NDJSON newline. */
const runnerEventEnvelopeOverheadBytes = 30;
const runtimeTaskStopWaitMs = 30_000;
/**
 * How long from being asked to stop the Runner lets a renewal of a sign-in
 * finish. Most take well under a second; with a slow sign-in service Claude may
 * take 40. What stops the Runner must allow for more: systemd's unit on a PCC
 * computer, the Home's compose file, and the desktop app, which allows this
 * much longer once the Runner says that it is finishing one.
 */
const signInRenewalStopWaitMs = 45_000;
/** Automation scripts that begin closer together than this leave no time to sleep in between. */
const closeLooksMs = 5 * 60_000;
/** About ten minutes of trying; an engine that cannot say its version by then is not just slow. */
const maxInstallationReads = 15;
export const runnerFinishingSignInMs = signInRenewalStopWaitMs + 5_000;
/** How long a stopped Run's engine gets to wind down before the Runner ends its processes. */
const executionStopGraceMs = 3_000;
/**
 * How long a session on a shared engine may take to settle its stop: Codex
 * sends `turn/interrupt` without waiting for its reply, then runs up to four
 * unload rounds (each bounded by 10 s for the `thread/unsubscribe` reply and
 * 10 s for `thread/closed`, up to 80 s), and retires its server if any
 * conversation still has not closed.
 */
const sharedEngineStopSettleMs = 90_000;
const uncontainedRetryMs = 5_000;
/** How soon after an unproven stop the Runner runs its scoped last resort and re-checks. */
const unprovenStopLastResortMs = 10_000;
/** Matches the Host coordinator's hard attempt lifetime so neither side outlives the other. */
const harnessAuthenticationLifetimeMs = 15 * 60_000;
/** Starting a dozen servers on a busy computer takes far longer than any other question to it. */
const mcpServersReadTimeoutMs = 40_000;
/** An app asks once more after a slow answer. That starts no servers again. */
const slowMcpServersMs = 8_000;
const slowMcpServersKeptMs = 3_000;
const toolDeltaOmissionMarker = "\n… additional live output omitted; final tool output follows …\n";
const toolDeltaContentMaxBytes = toolOutputTextMaxBytes - utf8ByteLength(toolDeltaOmissionMarker);

const terminalEventTypes = new Set<HarnessDurableEvent["type"]>([
  "run.completed",
  "run.failed",
  "run.interrupted",
]);

class RunPreparationError extends Error {}

export class RunnerRuntime {
  readonly appServers: AppServerManager;
  readonly #attachmentCache: AttachmentCache | undefined;
  readonly #agentSkills: AgentSkillBundle;
  readonly #browserHarnessExecutable: string;
  readonly #dataDirectory: string;
  readonly #imageStore: ReturnType<typeof createToolImageStore>;
  #messagingWorkRoot: Promise<string> | undefined;
  readonly #environmentId: RunnerCommand["environmentId"];
  readonly #harnesses: HarnessRegistry;
  readonly #providerModels: ProviderModels | undefined;
  readonly #harnessAuthenticationLifetime = new AbortController();
  readonly #harnessAuthenticationStartups = new Set<Promise<void>>();
  readonly #harnessAuthenticationStartupsByInstance = new Map<string, Promise<void>>();
  readonly #harnessAuthentications = new Map<string, HarnessAuthenticationEntry>();
  readonly #signInListeners = new Set<(id: HarnessInstanceId) => void>();
  /** How often each account was signed in to here, so work of a former login can be told apart. */
  readonly #signInRevisions = new Map<HarnessInstanceId, number>();
  /** The accounts signed in here whose next key simply takes the place of the last. */
  readonly #keyRenewals = new Map<string, (value: string) => Promise<void>>();
  readonly #harnessMaintenance = new Set<HarnessInstanceId>();
  readonly #driverMaintenance = new Set<HarnessId>();
  readonly #driverInstallationFacts = new Map<HarnessId, HarnessInstallation>();
  readonly #driverInstallationGenerations = new Map<HarnessId, number>();
  readonly #activeDriverInstallationInspections = new Map<
    HarnessId,
    { readonly generation: number; readonly controller: AbortController }
  >();
  readonly #driverInstallationInspections = new Set<Promise<void>>();
  /** Engines whose version or installer could not be read: how often in a row, and the next try. */
  readonly #driverInstallationRetries = new Map<
    HarnessId,
    { readonly failures: number; readonly timer: NodeJS.Timeout }
  >();
  readonly #foregroundInstallationProbes = new Set<Promise<void>>();
  readonly #driverInstallationOperations = new Map<HarnessId, HarnessInstallation>();
  readonly #driverInstallOperations = new Map<HarnessId, HarnessInstallState>();
  readonly #pendingDriverInstallationAdvertisements = new Map<
    HarnessId,
    { readonly installation: HarnessInstallation; readonly generation?: number }
  >();
  readonly #pendingDriverInstallAdvertisements = new Map<HarnessId, HarnessInstallState>();
  readonly #enginesChangedListeners = new Set<() => void>();
  readonly #pendingHarnessCatalogInvalidations = new Set<HarnessInstanceId>();
  readonly #installationQueues = new KeyedMutationQueue();
  readonly #automaticUpdates: AutomaticEngineUpdates;
  #engineCheckTimer?: ReturnType<typeof setInterval>;
  #credentialWatcher: AmbientCredentialWatcher | null = null;
  readonly #ambientCredentialUpdatedAt = new Map<
    HarnessInstanceId,
    { readonly driverKind: HarnessId; readonly at: number }
  >();
  readonly #lastRunnableDrivers = new Set<HarnessId>();
  readonly #installationLifetime = new AbortController();
  readonly #installationTasks = new Set<Promise<void>>();
  readonly #hostTransport: HostTransport;
  readonly #pluginSync: PluginSyncPort | undefined;
  readonly #ledger = new CommandLedger();
  readonly #logger: RunnerLogger | undefined;
  readonly #safeMessageOptions: typeof safeMessageOptions;
  readonly #memoryKills: MemoryKills | undefined;
  readonly #engineKilled: (scope: string) => boolean;
  readonly #maxConcurrentTriggerPrograms: number;
  readonly #engineStarts: EngineStarts;
  readonly #maxJournalMemoryBytes: number | undefined;
  #liveReaders: ReadonlySet<RunId> | null = null;
  readonly #maxInFlightUnackedEvents: number;
  readonly #maxInFlightUnackedBytes: number;
  readonly #maxConnectionInFlightEvents: number;
  readonly #maxConnectionInFlightBytes: number;
  readonly #backgroundActivityCheckpointMs: number;
  readonly #journalShutdownDrainMs: number;
  readonly #credentialRefreshClock: Pick<Clock, "schedule">;
  readonly #executionClock: Clock | undefined;
  readonly #executionNow: () => number;
  readonly #stopGraceMs: number;
  readonly #sharedEngineSettleMs: number;
  readonly #uncontainedRetryMs: number;
  readonly #unprovenLastResortMs: number;
  readonly #machineAccess: RunnerRuntimeOptions["machineAccess"];
  readonly replyFolders: ReplyFolders | undefined;
  readonly #privateStateDirectory: string;
  /** Only on a Cloud Computer, where many Runs start at once. */
  readonly #runMemory: RunMemory | undefined;
  readonly #extraComputers: ExtraComputers | undefined;

  readonly #voice: VoiceCalls;
  readonly #modelServerHome: string | undefined;
  readonly #projectContinuationIdentity: ProviderContinuationIdentityProjector;
  readonly #storesOutliveKey: boolean;
  readonly #scriptExecutor: Pick<AutomationScriptExecutor, "execute">;
  readonly #runs = new Map<RunId, ActiveRun>();
  readonly #containment: ExecutionContainment;
  readonly #earlierBootsContained: boolean;
  /** Engines kept running between a Thread's Runs. */
  readonly #warm: WarmEnginePool;
  readonly #background = new BackgroundWork(
    (report) => {
      if (report.type === "runner.background-work") this.#activityChanged();
      return this.#hostKeepsBackgroundWork
        ? this.#connection?.send(report, { waitForDelivery: true })
        : undefined;
    },
    (reportId) => {
      void this.#keptUnits?.acknowledge(reportId);
      void this.#lostCommands?.acknowledge(reportId);
    },
  );
  readonly #keptUnits: KeptUnits | undefined;
  readonly #lostCommands: LostCommands | undefined;
  /** Shared engine scopes (`engine-<harnessInstanceId>`) prepared by this boot. */
  readonly #sharedEngineScopes = new Set<string>();
  readonly #pluginPackageLeases = new Map<string, () => Promise<void>>();
  /**
   * Threads whose last execution left processes or a shared engine session the
   * Runner could not prove ended. Nothing new starts on one until every pending
   * scope and engine stop for it has settled.
   */
  readonly #uncontainedThreads = new Map<
    ThreadId,
    {
      readonly scopes: Set<string>;
      readonly engineStops: Set<{
        done: boolean;
        readonly settled: Promise<void>;
        readonly lastResort?: () => Promise<void>;
        retiring?: Promise<boolean> | undefined;
      }>;
      readonly cancel: () => void;
      readonly runLastResort: () => Promise<boolean>;
    }
  >();
  /**
   * Runs that have ended but whose last events the Host has not acknowledged,
   * oldest first. They are kept for replay until it does, within
   * `settledJournalRetentionMs` and `maxSettledJournalBytes` after the lease expires.
   * A Host that was down restarts its leases at boot, so the outcomes still
   * count when it returns.
   */
  readonly #settledRuns = new Map<RunId, ActiveRun & { readonly settledAt: number }>();
  readonly #journalCleanups = new Set<Promise<void>>();
  readonly #journalDrainChecks = new Set<() => void>();
  /** The connection Runs report on, once the Host has reattached them to it. */
  #connection: RunnerMessageSink | null = null;
  #replayBudget: RunReplayBudget | undefined;
  readonly #publishingImages = new Set<string>();
  readonly #imagePublishLifetime = new AbortController();
  /** When this Runner last announced its Runs; the answer's leases run from here. */
  #attachRequestedAt: number | undefined;
  #stopLeaseWatchdog: (() => void) | undefined;
  readonly #sessions: LiveSessionDirectory;
  readonly #threads = new Map<ThreadId, RunId>();
  readonly #triggerPrograms = new Map<TriggerOccurrenceId, ActiveTriggerProgram>();
  #ranScripts = false;
  /** When an automation script last began here, and until when the next one is expected. */
  #lookedAt = -Infinity;
  #nextLookBy = -Infinity;
  /** When a Run last ended here or a file was last asked for, on the process's own clock. */
  #askedAt: number | undefined;
  readonly #bootId: string;
  readonly #endedAttempts = new Map<string, ExecutionEndReport | "ended" | "never-seen">();
  readonly #unverifiedTriggerEnds = new Map<
    string,
    Extract<ExecutionEndReport, { type: "runner.trigger-result" }>
  >();
  readonly #unverifiedRunEnds = new Map<string, UnverifiedRunEnd>();
  readonly #agentHome: AgentHomeAccess;
  readonly #nativeFsHelperBinary: string | undefined;
  #hostSupportsRunRetry = true;
  /** Records whether the connected Host confirmed `run.retry` support on `host.welcome`. */
  setHostRunRetryEvents(supported: boolean): void {
    this.#hostSupportsRunRetry = supported;
  }
  #hostSupportsMessagePhase = true;
  /** Records whether the connected Host confirmed `message-phase-v1` support on `host.welcome`. */
  setHostMessagePhaseEvents(supported: boolean): void {
    this.#hostSupportsMessagePhase = supported;
  }
  #hostSupportsRunPlacement = false;
  setHostRunPlacement(supported: boolean) {
    this.#hostSupportsRunPlacement = supported;
  }
  #hostKeepsBackgroundWork = false;
  /** Whether the connected Host keeps work left running. Without it, a Run leaves nothing behind. */
  setHostBackgroundWork(supported: boolean) {
    this.#hostKeepsBackgroundWork = supported;
  }
  #hostServicesOf: EnvironmentId | undefined;
  /** Where the connected Host keeps the services of tasks. Without it, it is told of none. */
  setHostServices(environmentId: EnvironmentId | undefined) {
    this.#hostServicesOf = environmentId;
  }
  #hostSupportsRunWorking = true;
  /** Records whether the connected Host confirmed `runner.run-working` support on `host.welcome`. */
  setHostRunWorking(supported: boolean): void {
    this.#hostSupportsRunWorking = supported;
  }
  #skillObserver:
    ((bindingGeneration: number, scan: AgentHomeSkills | undefined) => Promise<void>) | undefined;
  /** Hears every scan of Agent home's skills, so the Host's inventory follows what agents add. */
  observeAgentHomeSkills(
    observer:
      ((bindingGeneration: number, scan: AgentHomeSkills | undefined) => Promise<void>) | undefined,
  ): void {
    this.#skillObserver = observer;
  }
  async #scanAgentHomeSkills(
    path: string,
    bindingGeneration: number,
    signal?: AbortSignal,
  ): Promise<AgentHomeSkills> {
    let scan: AgentHomeSkills;
    try {
      scan = await discoverAgentHomeSkills(path, signal);
    } catch (error) {
      if (!signal?.aborted) this.#notifySkillObserver(bindingGeneration, undefined);
      throw error;
    }
    this.#notifySkillObserver(bindingGeneration, scan);
    return scan;
  }
  #notifySkillObserver(bindingGeneration: number, scan: AgentHomeSkills | undefined): void {
    const observer = this.#skillObserver;
    if (!observer) return;
    void observer(bindingGeneration, scan).catch((error: unknown) => {
      this.#logger?.error("Failed to report Agent home skills", {
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }
  #settingsObserver: ((snapshot: AgentHomeSettingsRead) => Promise<void>) | undefined;
  #settingsHome: string | undefined;
  #stopSettingsWatch: (() => void) | undefined;
  #settingsReports: Promise<void> = Promise.resolve();
  async ensureAgentHome(
    agentHome: ComputerFolder,
    signal: AbortSignal,
    requireCanonical: boolean,
  ): Promise<string> {
    const canonical = this.#agentHome.ensure
      ? await this.#agentHome.ensure(agentHome, signal, requireCanonical)
      : (
          await this.#agentHome.prepare({
            workspace: { kind: "agent-home", folder: agentHome },
            personalContext: false,
            signal,
          })
        ).path;
    this.#settingsHome = canonical;
    return canonical;
  }

  homeFileOptions(): { readonly dataDirectory: string; readonly helperBinary: string } | undefined {
    return this.#nativeFsHelperBinary
      ? { dataDirectory: this.#dataDirectory, helperBinary: this.#nativeFsHelperBinary }
      : undefined;
  }

  /**
   * Hears every read of Agent home's settings.json while a Host connection is open.
   * The Host names Agent home in its welcome; otherwise a Run makes it known.
   * Resolves once the first read is reported.
   */
  async observeAgentHomeSettings(
    observer: ((snapshot: AgentHomeSettingsRead) => Promise<void>) | undefined,
    home?: { readonly agentHome: ComputerFolder; readonly signal: AbortSignal },
  ): Promise<void> {
    this.#settingsObserver = observer;
    this.#stopSettingsWatch?.();
    this.#stopSettingsWatch = undefined;
    if (!observer) return;
    if (home) {
      const workspace = await this.#agentHome
        .prepare({
          workspace: { kind: "agent-home", folder: home.agentHome },
          personalContext: false,
          signal: home.signal,
        })
        .catch(() => undefined);
      if (this.#settingsObserver !== observer) return;
      if (workspace) this.#settingsHome = workspace.path;
    }
    if (!this.#settingsHome) return;
    if (!this.#stopSettingsWatch) this.#watchAgentHomeSettings(this.#settingsHome);
    return this.#settingsReports;
  }
  #readAgentHomeSettingsInBackground(path: string): void {
    void this.#readAgentHomeSettings(path).catch((error: unknown) => {
      this.#logger?.error("Failed to report Agent home settings", {
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }
  #readAgentHomeSettings(path: string): Promise<void> {
    const known = this.#settingsHome === path;
    this.#settingsHome = path;
    if (!this.#settingsObserver) return Promise.resolve();
    if (!known || !this.#stopSettingsWatch) {
      this.#stopSettingsWatch?.();
      this.#watchAgentHomeSettings(path);
      return this.#settingsReports;
    }
    return this.#reportAgentHomeSettings();
  }
  #watchAgentHomeSettings(path: string): void {
    try {
      this.#stopSettingsWatch = watchAgentHomeSettings(path, () => {
        void this.#reportAgentHomeSettings();
      });
    } catch {
      this.#stopSettingsWatch = undefined;
    }
    void this.#reportAgentHomeSettings();
  }
  #reportAgentHomeSettings(): Promise<void> {
    this.#settingsReports = this.#settingsReports.then(async () => {
      const home = this.#settingsHome;
      const observer = this.#settingsObserver;
      if (!home || !observer) return;
      await observer(await readAgentHomeSettings(home)).catch(() => undefined);
    });
    return this.#settingsReports;
  }

  readonly #watchSupervisor: Pick<
    WatchSupervisor,
    "activeActivationIds" | "close" | "connectionLost" | "reconcile"
  > &
    Partial<Pick<WatchSupervisor, "stopAttempt">>;
  #draining = false;
  /** Until when, by `performance.now()`, a Runner that is stopping lets a renewal finish. */
  #renewalsEndBy: number | undefined;
  readonly #activityListeners = new Set<() => void>();

  constructor(options: RunnerRuntimeOptions) {
    this.#executionClock = options.executionClock;
    this.#executionNow = options.executionClock?.now ?? (() => Date.now());
    this.#stopGraceMs = options.stopTimings?.graceMs ?? executionStopGraceMs;
    this.#sharedEngineSettleMs =
      options.stopTimings?.sharedEngineSettleMs ?? sharedEngineStopSettleMs;
    this.#uncontainedRetryMs = options.stopTimings?.uncontainedRetryMs ?? uncontainedRetryMs;
    this.#unprovenLastResortMs =
      options.stopTimings?.unprovenLastResortMs ?? unprovenStopLastResortMs;
    this.#earlierBootsContained = options.earlierBootsContained === true;
    this.#credentialRefreshClock = options.credentialRefreshClock ?? systemClock;
    this.#attachmentCache = options.attachmentCache;
    this.#agentSkills = options.agentSkills;
    this.#browserHarnessExecutable = resolve(options.browserHarnessExecutable);
    this.#dataDirectory = resolve(options.dataDirectory);
    this.#nativeFsHelperBinary = options.nativeFsHelperBinary;
    this.#imageStore = createToolImageStore(this.#dataDirectory);
    this.#environmentId = options.environmentId;
    this.#harnesses = options.harnesses;
    this.#ensureInstallDirectoriesOnPath();
    for (const driver of this.#harnesses.listDrivers()) {
      if (this.#harnesses.canRunDriver(driver.kind)) {
        this.#lastRunnableDrivers.add(driver.kind);
      }
    }
    this.#providerModels = options.providerModels;
    this.#hostTransport = options.hostTransport;
    this.#pluginSync = options.pluginSync;
    this.#safeMessageOptions =
      options.networkSecrets === undefined
        ? safeMessageOptions
        : { ...safeMessageOptions, secrets: options.networkSecrets };
    this.#logger = options.logger
      ? scrubbingLogger(options.logger, this.#safeMessageOptions.secrets)
      : undefined;
    this.#memoryKills = options.memoryKills;
    this.#engineKilled = options.engineKilled ?? engineKilledBySignal;
    this.#engineStarts = new EngineStarts(options.enginesStartingAtOnce);
    this.#maxConcurrentTriggerPrograms = boundedPositiveInteger(
      options.maxConcurrentTriggerPrograms ?? defaultRunnerMaxConcurrentTriggerPrograms,
      1,
      1_000,
      "maxConcurrentTriggerPrograms",
    );
    this.#maxJournalMemoryBytes = options.maxJournalMemoryBytes;
    this.#maxInFlightUnackedEvents = options.maxInFlightUnackedEvents ?? 256;
    this.#maxInFlightUnackedBytes = options.maxInFlightUnackedBytes ?? 4 * 1_024 * 1_024;
    // Half of what the Host takes in about Runs before it ends the connection. All Runs of this
    // computer share it: with too little, a large team's reports reach the Host one by one, and it
    // commits each alone where it could have written several of a Run together.
    this.#maxConnectionInFlightEvents = options.maxConnectionInFlightEvents ?? 2_048;
    // Leave headroom in the 8 MiB socket queue for fences, heartbeats and control frames.
    this.#maxConnectionInFlightBytes = options.maxConnectionInFlightBytes ?? 4 * 1_024 * 1_024;
    this.#backgroundActivityCheckpointMs = options.backgroundActivityCheckpointMs ?? 15 * 60_000;
    this.#journalShutdownDrainMs = options.journalShutdownDrainMs ?? 5_000;
    this.#machineAccess = options.machineAccess;
    this.#privateStateDirectory = resolve(options.privateStateDirectory);
    if (
      this.#nativeFsHelperBinary &&
      (process.platform === "darwin" || process.platform === "linux")
    )
      this.replyFolders = new ReplyFolders(join(this.#dataDirectory, "private", "reply-folders"), {
        helper: this.#nativeFsHelperBinary,
      });
    this.#automaticUpdates = new AutomaticEngineUpdates(
      this.#privateStateDirectory,
      options.automaticEngineUpdates,
    );
    const machineBootId = process.platform === "linux" ? readMachineBootId() : undefined;
    this.#keptUnits = machineBootId
      ? new KeptUnits({
          background: this.#background,
          file: join(this.#privateStateDirectory, "kept-units.json"),
          send: ({ services, more }) => {
            const environmentId = this.#hostServicesOf;
            if (environmentId)
              void this.#connection
                ?.send({
                  type: "runner.services",
                  environmentId,
                  services: [...services],
                  ...(more ? { more } : {}),
                })
                .catch(() => this.#keptUnits?.unsent());
          },
          machineBootId,
        })
      : undefined;
    this.#lostCommands = options.cloudComputer
      ? new LostCommands({
          directory: join(this.#privateStateDirectory, "lost-commands"),
          runOf: (threadId) => {
            // An older Home would never take the news.
            if (!this.#hostKeepsBackgroundWork) return undefined;
            const active = [...this.#runs.values()].find(
              ({ command }) => command.context.threadId === threadId,
            );
            if (!active) return this.#background.runOf(threadId);
            // Whoever stopped it wants no news that would start it again.
            return active.interrupted || active.revoked || active.shutdown
              ? undefined
              : active.command.context.runId;
          },
          tell: (report) => this.#background.tell(report),
        })
      : undefined;
    this.#voice = new VoiceCalls(join(this.#privateStateDirectory, "voice"));
    this.#modelServerHome = options.modelServerHome;
    this.#projectContinuationIdentity = options.projectContinuationIdentity;
    this.#storesOutliveKey = options.storesOutliveKey === true;
    // Scripts reach Opensteer through this Runner's own `opensteer` command.
    const cli = installOpensteerCli(join(this.#privateStateDirectory, "opensteer-cli"));
    this.#scriptExecutor =
      options.scriptExecutor ?? scriptExecutorFor(options, this.#privateStateDirectory, cli);
    this.#agentHome = options.agentHome;
    this.#watchSupervisor =
      options.watchSupervisor ??
      new WatchSupervisor({
        cli,
        environmentId: options.environmentId,
        isAnchorHeld: (anchorThreadId) => this.#uncontainedThreads.has(anchorThreadId),
        nodeExecutable: options.nodeExecutable ?? process.execPath,
        planLaunch: (executionId) => this.#planProgramLaunch(executionId),
        privateStateDirectory: this.#privateStateDirectory,
        terminate: (executionId) => this.#containment.terminate(executionId),
        onStopped: (report) => this.#rememberEndReceipt(report),
        hostTransport: this.#hostTransport,
        agentHome: options.agentHome,
      });
    this.#sessions = new LiveSessionDirectory(options.bootId);
    this.#bootId = options.bootId;
    this.#containment =
      options.containment ??
      new ExecutionContainment({ bootId: options.bootId, dataDirectory: options.dataDirectory });
    this.appServers = new AppServerManager({
      privateDirectory: join(options.dataDirectory, "private", "app-servers"),
      pluginDataDirectory: join(options.dataDirectory, "plugin-data"),
      resolveRoot: (spec, signal) =>
        spec.snapshotDigest
          ? launchPluginPackage({
              stateDirectory: options.dataDirectory,
              digest: spec.snapshotDigest,
              fetchSnapshot: () =>
                readComputerPluginPackage(
                  this.#hostTransport,
                  spec.snapshotDigest!,
                  spec.packageSource,
                  signal,
                ),
            })
          : options.agentHome.folder(spec.folder, spec.agentHome, {
              sourceOnTarget:
                spec.targetRunnerId === spec.folder.computerId &&
                spec.agentHome.computerId === spec.folder.computerId &&
                spec.agentHome.path === spec.folder.path,
            }),
      planLaunch: (id) => this.#planProgramLaunch(id),
      terminate: (id, stopEngine) => this.#containment.terminate(id, stopEngine),
    });
    const availableMemory =
      options.availableMemory ??
      (options.machineFacts?.availableMemoryBytes
        ? () => options.machineFacts!.availableMemoryBytes!()
        : undefined);
    const memoryBytes = () => options.machineFacts?.totalMemoryBytes?.() ?? runnerMemoryBytes();
    this.#runMemory = options.cloudComputer ? new RunMemory(memoryBytes()) : undefined;
    this.#extraComputers = options.cloudComputer ? new ExtraComputers() : undefined;
    // So that the first Run is told right, too.
    this.#extraComputers?.enabled();
    this.#warm = new WarmEnginePool({
      ...(availableMemory ? { availableMemory } : {}),
      maxIdle: warmEngineIdleCap(memoryBytes()),
      pinned: (engine) => this.#background.keepsEngine(engine.scope),
      retire: async (engine, reason) => {
        await this.#retireWarmEngine(engine, { reason });
      },
    });
  }

  voice(userId: UserId, command: RunnerVoiceCommand): Promise<RunnerVoiceResult> {
    return this.#voice.handle(userId, command);
  }

  idleForUpdate(allowBackground: "none" | "quiet" | "any" = "none"): boolean {
    return (
      !this.#draining &&
      this.#runs.size === 0 &&
      this.#triggerPrograms.size === 0 &&
      (allowBackground === "any" || !this.#background.holdsComputer(allowBackground === "none")) &&
      this.#backgroundText.size === 0 &&
      // Also one that waits for its code: only this process can finish it.
      !this.hasActiveAuthenticationAttempts() &&
      this.#installationTasks.size === 0 &&
      // Stopped, or put to sleep, during one, this computer could lose the sign-in.
      signInRenewalsUnderWay().length === 0
    );
  }

  /**
   * Whether something ended here that the Home has not acknowledged. Only this process can still
   * tell it. A Home that refuses this version (`refused`) takes nothing more from it, unless it
   * is connected all the same.
   */
  owesEnds(refused = false): boolean {
    if (refused && this.#connection === null) return false;
    return (
      this.#settledRuns.size > 0 ||
      this.#unverifiedRunEnds.size > 0 ||
      this.#unverifiedTriggerEnds.size > 0 ||
      [...this.#endedAttempts.values()].some(
        (end) => typeof end !== "string" && end.type !== "runner.watch-status",
      ) ||
      // A Home that keeps no such work never takes these.
      (this.#hostKeepsBackgroundWork && this.#background.owesEnds())
    );
  }

  /** A sleeping computer keeps these in memory. A replacement Runner cannot. */
  canRestart(includeWatches = true): boolean {
    return (
      this.idleForUpdate() &&
      !this.hasActiveAuthenticationAttempts() &&
      !this.owesEnds() &&
      (!includeWatches || this.activeWatchActivationIds().length === 0) &&
      this.#background.canRestart()
    );
  }

  activeRunIds(): readonly RunId[] {
    return [...this.#runs.keys()];
  }

  /**
   * It woke for an automation's look, and nobody has asked anything of it since. After a wake
   * without a look somebody may be waiting.
   */
  onlyLooked(): boolean {
    return this.#ranScripts && this.#runs.size === 0 && this.#askedAt === undefined;
  }

  /** The whole computer slept, with this in its memory. */
  woke(): void {
    this.#ranScripts = false;
    this.#askedAt = undefined;
  }

  /** Somebody opened a file here, and may open the next. */
  asked(): void {
    this.#askedAt = performance.now();
  }

  /**
   * Automations that look more often than every five minutes: the next look is due before a sleep
   * would pay. By the wall clock, because the process's own stands still while the computer sleeps.
   */
  expectsLook(): boolean {
    const left = this.#nextLookBy - Date.now();
    // More than any two looks can be apart: the clock was set back.
    return left > 0 && left <= closeLooksMs + 30_000;
  }

  /** How long no Run has been here, and nobody asked for a file. */
  runsQuietMs(): number {
    if (this.#runs.size > 0) return 0;
    return this.#askedAt === undefined ? Infinity : performance.now() - this.#askedAt;
  }

  /** Never borrow the scope of another task on this computer, even on a shared engine. */
  async ownsPreviewListener(threadId: ThreadId, pid: number): Promise<boolean> {
    if (await ownsKeptListener(threadId, pid)) return true;
    const scopes = () => {
      const ids = new Set<string>();
      const idle = this.#warm.idleScope(threadId);
      if (idle) ids.add(idle);
      for (const run of this.#runs.values()) {
        if (
          run.command.context.threadId === threadId &&
          !run.revoked &&
          !run.forcedStop &&
          !run.shutdown
        )
          ids.add(run.containmentScope);
      }
      return ids;
    };
    for (const scope of scopes()) {
      if (
        (await this.#containment.ownsListener(scope, pid, this.#sharedEngineScopes)) &&
        scopes().has(scope)
      )
        return true;
    }
    return false;
  }

  /** Containment execution IDs of idle warm or shared engines this boot owns. */
  parkedEngineScopes(): readonly string[] {
    return [...new Set([...this.#warm.idleScopes(), ...this.#sharedEngineScopes])];
  }

  /** Threads still awaiting containment proof from an earlier Run. */
  uncontainedThreadCount(): number {
    return this.#uncontainedThreads.size;
  }

  /**
   * A Run needs lease renewal while running or while it still has unsent
   * journal events waiting to reach the Host. Once a settled Run's terminal
   * event has been transmitted on the current connection, it leaves heartbeats
   * so a silently dropped outcome can expire cleanly (while staying in attach
   * inventory for replay on reconnect).
   */
  executionLeaseRunIds(): readonly RunId[] {
    return [
      ...[...this.#runs.values()].filter(({ journal }) => !journal.discarded),
      ...[...this.#settledRuns.values()].filter(({ journal }) => {
        if (journal.discarded) return false;
        if (journal.terminalPending) return true;
        if (journal.events.empty) return false;
        const delivery = journal.delivery;
        if (!delivery || delivery.connection !== this.#connection) return true;
        return (
          delivery.writingOrdinal !== undefined ||
          delivery.sentThrough < journal.events.nextOrdinal - 1
        );
      }),
    ].map(({ command }) => command.context.runId);
  }

  /** The Runs still doing work here; one being stopped is no longer listed. */
  localActivity(): readonly RunnerLocalActivity[] {
    return [...this.#runs.values()]
      .filter((active) => !active.interrupted && !active.abort.signal.aborted)
      .map(({ admittedAt, command: { context } }) => ({
        runId: context.runId,
        threadId: context.threadId,
        startedAt: new Date(admittedAt).toISOString(),
        purpose: context.taskPurpose,
        engine: context.harness.name,
      }));
  }

  subscribeLocalActivity(listener: () => void): () => void {
    this.#activityListeners.add(listener);
    return () => this.#activityListeners.delete(listener);
  }

  /**
   * The person stopped one Run on this computer. It ends as the Home's own
   * Stop ends it, through the same interrupt, so the Home records it as
   * interrupted; a Home out of reach hears it when the Runner reconnects.
   */
  stopRunLocally(runId: RunId): boolean {
    const active = this.#runs.get(runId);
    if (!active || active.interrupted) return false;
    active.interrupted = true;
    this.#background.stop(active.command.context.threadId);
    this.#endLocalAccess(active);
    active.abort.abort(new Error("The person stopped this Run on this computer"));
    this.#activityChanged();
    return true;
  }

  #activityChanged(): void {
    for (const listener of this.#activityListeners) {
      try {
        listener();
      } catch {
        // A watcher's failure never changes a Run.
      }
    }
  }

  /** An unacknowledged terminal outcome, after execution and cleanup have settled. */
  settledRunEvent(runId: RunId): PendingAgentEvent | undefined {
    const active = this.#settledRuns.get(runId);
    if (!active?.journal.terminal || active.journal.events.empty) return undefined;
    return { ...active.journal.terminal, ordinal: active.journal.events.nextOrdinal - 1 };
  }

  activeTriggerOccurrenceIds(): readonly TriggerOccurrenceId[] {
    return [...this.#triggerPrograms.keys()];
  }

  #managedRuntime(kind: HarnessId) {
    const entry = harnessCatalog.find((candidate) => candidate.kind === kind);
    if (!entry || entry.runtime.shape === "installed") return undefined;
    if (entry.runtime.shape === "downloaded") {
      const version = this.#harnesses.downloadedVersion(kind);
      return version ? ({ kind: "downloaded", version } as const) : undefined;
    }
    if (entry.runtime.shape === "sdk") {
      return { kind: "bundled", version: entry.runtime.version } as const;
    }
    return { kind: "bundled", version: harnessRuntimeVersion(entry.kind) } as const;
  }

  /** The live fields shared by the initial advertisement and later capability reports. */
  #driverDetails(kind: HarnessId, capabilities = this.#harnesses.driverCapabilities(kind)) {
    const managedRuntime = this.#managedRuntime(kind);
    return {
      ...(managedRuntime ? { managedRuntime } : {}),
      steering: capabilities?.steering ?? false,
      sources: (this.#harnesses.driverSources(kind) ?? []).map((source) => ({
        ...source,
        fields: source.fields.map(({ options, ...field }) => ({
          ...field,
          ...(options ? { options: options.map((option) => ({ ...option })) } : {}),
        })),
        stateKinds: [...source.stateKinds],
      })),
    };
  }

  /** Cheap to recheck without a process, version probe or network request. */
  harnessDriverAvailability(): readonly HarnessDriverAvailability[] {
    return this.#harnesses
      .listDrivers()
      .map(({ kind, readiness }) =>
        readiness.status === "unavailable"
          ? { driverKind: kind, readiness: readiness.status }
          : { driverKind: kind, readiness: readiness.status, ...this.#driverDetails(kind) },
      );
  }

  hasActiveAuthenticationAttempts(): boolean {
    if (this.#harnessAuthenticationStartups.size > 0) return true;
    for (const entry of this.#harnessAuthentications.values()) {
      if (entry.state.status === "pending" && entry.expiresAt > Date.now()) return true;
    }
    return false;
  }

  onEnginesChanged(listener: () => void): () => void {
    this.#enginesChangedListeners.add(listener);
    // Preparing a downloaded engine can change the sign-in methods it advertises.
    const unsubscribe = this.#harnesses.subscribePreparations(listener);
    return () => {
      unsubscribe();
      this.#enginesChangedListeners.delete(listener);
    };
  }

  #notifyEnginesChanged() {
    for (const listener of this.#enginesChangedListeners) {
      try {
        listener();
      } catch {
        // A disconnected listener cannot prevent installation cleanup.
      }
    }
  }

  async harnessDrivers(): Promise<readonly RunnerHarnessDriver[]> {
    this.#refreshModelMetadata();
    await this.#harnesses.restoreDriverSources();
    const drivers = this.#harnesses.listDrivers();
    const accessModes = await Promise.all(
      drivers.map(({ kind }) =>
        this.#harnesses.advertisedAccessModes(
          kind,
          () => this.#harnessEnvironment(kind),
          this.#installationLifetime.signal,
        ),
      ),
    );
    // Always revalidate Claude's local binary version immediately (stat-keyed disk
    // cache = <1ms when unchanged, zero network calls) so `runnerCapabilities`
    // advertises up-to-date `claude-compaction-v1` even after an external upgrade,
    // without blocking Runner registration on `npm view` / `brew info` / `npm root`.
    const claude = drivers.find(({ kind }) => kind === "claude");
    let claudeRefreshGeneration: number | undefined;
    if (claude) {
      const probeGeneration = this.#advanceDriverInstallationGeneration(claude.kind);
      const probe = this.#harnesses
        .driverLocalVersion(claude.kind, this.#installationLifetime.signal)
        .catch(() => undefined);
      const trackedProbe = probe.then(() => undefined);
      this.#foregroundInstallationProbes.add(trackedProbe);
      let version: string | undefined;
      try {
        version = await probe;
      } finally {
        this.#foregroundInstallationProbes.delete(trackedProbe);
      }
      if ((this.#driverInstallationGenerations.get(claude.kind) ?? 0) === probeGeneration) {
        if (version) {
          claudeRefreshGeneration = probeGeneration;
          const existing = this.#driverInstallationFacts.get(claude.kind);
          if (!existing || existing.version !== version) {
            this.#observeInstallation(claude.kind, {
              latestVersion: null,
              scope: "all",
              update: "unknown",
              version,
            });
          }
        } else {
          this.#driverInstallationFacts.delete(claude.kind);
          if (!this.#driverInstallationOperations.has(claude.kind)) {
            this.#pendingDriverInstallationAdvertisements.delete(claude.kind);
          }
        }
      }
    }
    // Kick off full update/ownership checks in the background (abortable on shutdown
    // and generation-fenced against foreground revalidations) and publish updates via
    // `runner.harness-installation` once settled.
    for (const { kind } of drivers) {
      // A fresh inventory supersedes earlier probes and disconnected reports.
      // The bundled copy can keep the driver ready after the CLI is removed.
      if (!this.#driverMaintenance.has(kind) && this.#harnesses.driverInstallationMissing(kind)) {
        this.#driverInstallationFacts.delete(kind);
        this.#driverInstallationOperations.delete(kind);
        this.#advanceDriverInstallationGeneration(kind);
        continue;
      }
      if (kind === "claude") {
        if (claudeRefreshGeneration !== undefined) {
          this.#refreshDriverInstallation(kind, claudeRefreshGeneration);
        }
        continue;
      }
      this.#refreshDriverInstallation(kind);
    }
    return drivers.map(({ kind, readiness }, index) => {
      const stored =
        this.#driverInstallationOperations.get(kind) ?? this.#driverInstallationFacts.get(kind);
      const installation = stored && withAutomaticUpdates(stored, this.#automaticUpdates.current);
      if (readiness.status === "unavailable") {
        const install =
          this.#driverInstallOperations.get(kind) ??
          this.#harnesses.driverInstall(kind)?.descriptor;
        return {
          driverKind: kind,
          ...(installation ? { installation } : {}),
          ...(install ? { install } : {}),
          readiness: "unavailable" as const,
          reason: readiness.reason,
        };
      }
      // Once a driver is runnable, any earlier install status (e.g. a prior failure)
      // is stale and the engine no longer needs installation.
      this.#driverInstallOperations.delete(kind);
      const capabilities = this.#harnesses.driverCapabilities(kind);
      const nativeImages = capabilities?.messageAttachments?.nativeImages;
      const mcpServers = this.#harnesses.mcpServerStateKinds(kind);
      return {
        // A runnable driver always declares at least one access mode; the Host
        // refuses every mode a driver does not advertise, so an empty list
        // would leave the engine unable to run any Thread at all.
        accessModes: [...accessModes[index]!],
        driverKind: kind,
        ...this.#driverDetails(kind, capabilities),
        ...(installation ? { installation } : {}),
        ...(capabilities?.voiceCalls ? { voiceCalls: true } : {}),
        ...(mcpServers.length > 0 ? { mcpServers: [...mcpServers] } : {}),
        mcpImageContent: capabilities?.mcpImageContent ?? false,
        ...(capabilities?.longRequestHold ? { longRequestHold: true } : {}),
        ...(this.#canDeliverMessageAttachments(kind)
          ? {
              messageAttachments: {
                nativeImages: nativeImages
                  ? {
                      ...nativeImages,
                      mediaTypes: [...nativeImages.mediaTypes],
                    }
                  : null,
              },
            }
          : {}),
        ...(readiness.note ? { note: readiness.note } : {}),
        readiness: readiness.status,
      };
    });
  }

  #advanceDriverInstallationGeneration(kind: HarnessId): number {
    const next = (this.#driverInstallationGenerations.get(kind) ?? 0) + 1;
    this.#driverInstallationGenerations.set(kind, next);
    const active = this.#activeDriverInstallationInspections.get(kind);
    if (active) {
      active.controller.abort(new Error("Superseded by newer driver installation verification"));
      this.#activeDriverInstallationInspections.delete(kind);
    }
    if (!this.#driverInstallationOperations.has(kind)) {
      this.#pendingDriverInstallationAdvertisements.delete(kind);
    }
    return next;
  }

  #idleForEngineUpdate(sink: RunnerMessageSink) {
    return (
      this.#connection === sink &&
      !this.#draining &&
      !this.#installationLifetime.signal.aborted &&
      !this.hasActiveAuthenticationAttempts() &&
      this.#runs.size === 0 &&
      this.#triggerPrograms.size === 0 &&
      !this.#background.holdsComputer() &&
      this.#backgroundText.size === 0 &&
      this.#uncontainedThreads.size === 0
    );
  }

  #refreshModelMetadata(onDemand = false) {
    if (!this.#providerModels || this.#installationLifetime.signal.aborted) return;
    void this.#providerModels
      .refresh(this.#installationLifetime.signal, onDemand)
      .then(async (changed) => {
        if (!changed || this.#installationLifetime.signal.aborted) return;
        const kinds = new Set(["claude", "codex", "antigravity"]);
        for (const { definition } of this.#harnesses.listInstances()) {
          if (kinds.has(definition.driverKind))
            this.#pendingHarnessCatalogInvalidations.add(definition.id);
        }
        for (const { kind } of this.#harnesses.listDrivers())
          if (kinds.has(kind)) this.#refreshDriverInstallation(kind);
        await this.#publishPendingHarnessCatalogInvalidations();
      })
      .catch(() => undefined);
  }

  async #installationSnapshot(kind: HarnessId, installation: ResolvedEngineInstallation) {
    const { enabled, due } = await this.#automaticUpdates.inspect(installation);
    const hint = this.#providerModels?.updateHint(kind, installation.descriptor.version);
    const descriptor: HarnessInstallation = {
      ...installation.descriptor,
      ...(hint ? { modelUpdateHint: hint } : {}),
      ...(enabled === undefined ? {} : { automaticUpdates: enabled }),
    };
    return { descriptor, due };
  }

  /** A terminal or vendor update can change models without going through our installer.
   * Retire idle processes only. Active sessions finish on the version they started. */
  #observeInstallation(kind: HarnessId, descriptor: HarnessInstallation) {
    const previous = this.#driverInstallationFacts.get(kind);
    this.#driverInstallationFacts.set(kind, descriptor);
    if (previous && previous.version !== descriptor.version) {
      const affected = new Set<HarnessInstanceId>();
      for (const { definition } of this.#harnesses.listInstances()) {
        if (
          definition.driverKind !== kind ||
          !this.#harnesses.installationAffects(kind, definition.stateKind)
        )
          continue;
        affected.add(definition.id);
        this.#harnesses.recycle(definition.id);
        this.#pendingHarnessCatalogInvalidations.add(definition.id);
      }
      if (affected.size) {
        void this.#warm.evict((engine) => affected.has(engine.harnessInstanceId));
        void this.#publishPendingHarnessCatalogInvalidations();
      }
    }
    return previous;
  }

  #refreshDriverInstallation(
    kind: HarnessId,
    expectedGeneration?: number,
    scheduled = false,
  ): void {
    if (this.#installationLifetime.signal.aborted) return;
    const generation = this.#driverInstallationGenerations.get(kind) ?? 0;
    if (expectedGeneration !== undefined && generation !== expectedGeneration) return;
    const active = this.#activeDriverInstallationInspections.get(kind);
    if (active?.generation === generation) return;
    if (active) {
      active.controller.abort(new Error("Superseded by newer driver installation check"));
      this.#activeDriverInstallationInspections.delete(kind);
    }
    clearTimeout(this.#driverInstallationRetries.get(kind)?.timer);
    const controller = new AbortController();
    const signal = AbortSignal.any([this.#installationLifetime.signal, controller.signal]);
    const entry = { controller, generation };
    this.#activeDriverInstallationInspections.set(kind, entry);
    const inspection = this.#harnesses
      // The launcher can stay unchanged when its underlying package is updated.
      .driverInstallation(kind, signal, scheduled ? "refresh" : "cached")
      .catch((error: unknown) => {
        if (!signal.aborted)
          this.#retryDriverInstallation(
            kind,
            scheduled,
            "AI engine version could not be read",
            error,
          );
        throw error;
      })
      .then(async (resolved) => {
        if (signal.aborted) return;
        if (resolved?.ownerError)
          this.#retryDriverInstallation(
            kind,
            scheduled,
            "AI engine's package manager did not answer",
            resolved.ownerError,
          );
        else this.#driverInstallationRetries.delete(kind);
        if (!resolved) return;
        const { descriptor, due } = await this.#installationSnapshot(kind, resolved);
        if (
          this.#installationLifetime.signal.aborted ||
          controller.signal.aborted ||
          (this.#driverInstallationGenerations.get(kind) ?? 0) !== generation
        ) {
          return;
        }
        if (this.#driverInstallationOperations.has(kind)) return;
        // What an earlier check learned about the same version still holds.
        if (
          resolved.ownerError &&
          this.#driverInstallationFacts.get(kind)?.version === descriptor.version
        )
          return;
        const previous = this.#observeInstallation(kind, descriptor);
        if (JSON.stringify(previous) !== JSON.stringify(descriptor))
          await this.#publishDriverInstallation(kind, descriptor, undefined, generation);
        const sink = this.#connection;
        if (
          scheduled &&
          due &&
          sink &&
          !signal.aborted &&
          this.#driverMaintenance.size === 0 &&
          this.#idleForEngineUpdate(sink) &&
          resolved.plan?.installationKey
        ) {
          await this.#startHarnessUpdate(kind, sink, resolved.plan);
        }
      })
      .catch(() => undefined)
      .finally(() => {
        this.#driverInstallationInspections.delete(inspection);
        if (this.#activeDriverInstallationInspections.get(kind) === entry) {
          this.#activeDriverInstallationInspections.delete(kind);
        }
      });
    this.#driverInstallationInspections.add(inspection);
  }

  /**
   * A computer that is busy, as after a start or a sleep, misses the deadline for reading a
   * version, or whose it is. Nobody else asks again before the next regular look, half an hour later.
   */
  #retryDriverInstallation(
    kind: HarnessId,
    scheduled: boolean,
    missed: string,
    error: unknown,
  ): void {
    const failures = (this.#driverInstallationRetries.get(kind)?.failures ?? 0) + 1;
    const retryInMs =
      failures < maxInstallationReads ? Math.min(1_000 * 2 ** (failures - 1), 60_000) : undefined;
    this.#logger?.error(missed, {
      detail: safeMessage(error, this.#safeMessageOptions),
      driverKind: kind,
      ...(retryInMs === undefined ? {} : { retryInMs }),
    });
    if (retryInMs === undefined) {
      this.#driverInstallationRetries.delete(kind);
      return;
    }
    const timer = setTimeout(
      () => this.#refreshDriverInstallation(kind, undefined, scheduled),
      retryInMs,
    );
    timer.unref();
    this.#driverInstallationRetries.set(kind, { failures, timer });
  }

  async #publishDriverInstallation(
    driverKind: HarnessId,
    installation: HarnessInstallation,
    fallback?: RunnerMessageSink,
    expectedGeneration?: number,
  ): Promise<void> {
    if (
      expectedGeneration !== undefined &&
      (this.#driverInstallationGenerations.get(driverKind) ?? 0) !== expectedGeneration
    ) {
      return;
    }
    const pendingEntry = {
      installation,
      ...(expectedGeneration !== undefined ? { generation: expectedGeneration } : {}),
    };
    this.#pendingDriverInstallationAdvertisements.set(driverKind, pendingEntry);
    const connection = this.#connection ?? fallback;
    if (!connection) return;
    await connection.send({
      driverKind,
      installation: withAutomaticUpdates(installation, this.#automaticUpdates.current),
      type: "runner.harness-installation",
    });
    if (this.#pendingDriverInstallationAdvertisements.get(driverKind) === pendingEntry) {
      this.#pendingDriverInstallationAdvertisements.delete(driverKind);
    }
  }

  async #publishDriverInstallationOutcome(
    driverKind: HarnessId,
    outcome: HarnessInstallation,
    fallback?: RunnerMessageSink,
  ): Promise<void> {
    try {
      await this.#publishDriverInstallation(driverKind, outcome, fallback);
    } catch {
      return;
    }
    if (this.#driverInstallationOperations.get(driverKind) !== outcome) return;
    this.#driverInstallationOperations.delete(driverKind);
    if (outcome.update !== "succeeded") return;
    const current = this.#driverInstallationFacts.get(driverKind);
    if (current)
      await this.#publishDriverInstallation(driverKind, current, fallback).catch(() => undefined);
  }

  async #publishDriverInstall(
    driverKind: HarnessId,
    install: HarnessInstallState,
    fallback?: RunnerMessageSink,
  ): Promise<void> {
    this.#pendingDriverInstallAdvertisements.set(driverKind, install);
    const connection = this.#connection ?? fallback;
    if (!connection) return;
    await connection.send({ driverKind, install, type: "runner.harness-install" });
    if (this.#pendingDriverInstallAdvertisements.get(driverKind) === install) {
      this.#pendingDriverInstallAdvertisements.delete(driverKind);
    }
  }

  async #publishDriverInstallOutcome(
    driverKind: HarnessId,
    outcome: HarnessInstallState,
    fallback?: RunnerMessageSink,
  ): Promise<void> {
    try {
      await this.#publishDriverInstall(driverKind, outcome, fallback);
    } catch {
      return;
    }
    if (this.#driverInstallOperations.get(driverKind) !== outcome) return;
    if (outcome.status === "succeeded") this.#driverInstallOperations.delete(driverKind);
  }

  async #publishPendingHarnessCatalogInvalidations(fallback?: RunnerMessageSink): Promise<void> {
    const connection = this.#connection ?? fallback;
    if (!connection) return;
    for (const harnessInstanceId of this.#pendingHarnessCatalogInvalidations) {
      try {
        await connection.send({ harnessInstanceId, type: "runner.harness-catalog-invalidated" });
        this.#pendingHarnessCatalogInvalidations.delete(harnessInstanceId);
      } catch {
        // The next connection replays every invalidation not confirmed sent.
      }
    }
  }

  /**
   * What a Run may reach on disk, decided once from whether it has personal context and whether
   * this computer holds Agent home: its working directory (also its environment's workspace and
   * its warm engine's), the roots it may write, the folder a file it sends by a relative path is
   * read from, and Agent home where it may read the person's skills and settings. Away from the
   * Agent home computer a personal Run works in this Runner's own workspace folder and has no
   * Agent home here; its AGENTS.md came from the Host. Without personal context the Run's own folder is all it has:
   * nothing of Agent home (memory, AGENTS.md, home skills, settings) is a root, a file source,
   * named in its environment or part of its warm engine. Nothing else reads Agent home's path on a
   * Run's behalf (`runtime-agent-home.test.ts`).
   */
  async #runFolders(
    context: { readonly personalContext: boolean; readonly providerSessionId: string },
    kind: RunWorkspace["kind"],
    workspace: AgentHomeWorkspace,
  ): Promise<RunFolders> {
    // On the Agent home computer, the person's own Run works in Agent home (or its task folder).
    if (context.personalContext && kind === "agent-home") {
      const workingDirectory = workspace.workingDirectory ?? workspace.path;
      return {
        workingDirectory,
        writableRoots:
          workingDirectory !== workspace.path
            ? [workingDirectory, workspace.path]
            : [workspace.path],
        fileRoot: workingDirectory,
        agentHome: workspace.path,
      };
    }
    // Away from it, in this Runner's own workspace folder (or an explicit absolute task folder),
    // not the account home: no shell startup files, SSH config or engine configuration in the
    // folder an engine edits, indexes or reads as its project. The same folder every time, so an
    // engine that keys its sessions by working folder resumes them, and no Agent home here (no
    // home skills, settings or memory prompts are read or written on this computer). In Full
    // access the Run still reaches the whole computer.
    if (context.personalContext) {
      const workingDirectory = workspace.workingDirectory ?? workspace.path;
      return {
        workingDirectory,
        writableRoots:
          workingDirectory !== workspace.path
            ? [workingDirectory, workspace.path]
            : [workspace.path],
        fileRoot: workingDirectory,
        agentHome: null,
      };
    }
    // Shared Messaging must not trigger native discovery of the owner's home instructions.
    const workingDirectory = join(
      await (this.#messagingWorkRoot ??= mkdtemp(join(tmpdir(), "opensteer-messaging-"))),
      context.providerSessionId,
    );
    await mkdir(workingDirectory, { recursive: true, mode: 0o700 });
    return {
      workingDirectory,
      writableRoots: [workingDirectory],
      fileRoot: workingDirectory,
      agentHome: null,
    };
  }

  withRunFiles<T>(
    execution: RunFileExecution,
    signal: AbortSignal,
    work: (access: RunFileAccess) => Promise<T>,
  ): Promise<T> {
    const active = this.#runs.get(execution.runId);
    if (
      !active ||
      active.settling ||
      active.abort.signal.aborted ||
      active.command.context.bindingGeneration !== execution.bindingGeneration ||
      !active.folders
    )
      return Promise.reject(
        new RunFileError("This task execution has ended; retry from the current task."),
      );
    const context = active.command.context;
    if (!this.#canDeliverMessageAttachments(context.harness.driverKind) || !this.#attachmentCache)
      return Promise.reject(new RunFileError("This engine or machine cannot receive files."));
    const cache = this.#attachmentCache;
    const fileRoot = active.folders.fileRoot;
    const extraRoots =
      active.folders.agentHome && active.folders.agentHome !== fileRoot
        ? [active.folders.agentHome]
        : [];
    const lifetime = new AbortController();
    const linked = AbortSignal.any([
      signal,
      active.abort.signal,
      active.fileAbort.signal,
      lifetime.signal,
    ]);
    const task = (async () => {
      const directory = await cache.directory(context.threadId);
      linked.throwIfAborted();
      return await work({ roots: [fileRoot, ...extraRoots, directory], directory, signal: linked });
    })();
    active.fileTasks.add(task);
    void task
      .finally(() => {
        lifetime.abort();
        active.fileTasks.delete(task);
      })
      .catch(() => undefined);
    return task;
  }

  #canDeliverMessageAttachments(driverKind: HarnessId): boolean {
    const capability = this.#harnesses.driverCapabilities(driverKind)?.messageAttachments;
    return Boolean(this.#attachmentCache && capability);
  }

  subscribeHarnessPreparation(listener: (instanceId: HarnessInstanceId) => void): () => void {
    return this.#harnesses.subscribePreparations(listener);
  }

  /** A session starts answering catalog reads before its execution leases attach. */
  subscribeHarnessSignIn(listener: (id: HarnessInstanceId) => void): () => void {
    this.#signInListeners.add(listener);
    return () => this.#signInListeners.delete(listener);
  }

  /**
   * Answers one catalog request. `authoritative` marks the Host's
   * `host.reconcile-harnesses`, whose list is the complete desired set for this
   * environment; an ordinary `host.inspect-harnesses` carries an arbitrary
   * subset and must never be allowed to close anything.
   */
  async inspectHarnesses(
    definitions: Extract<
      HostToRunnerMessage,
      { readonly type: "host.reconcile-harnesses" }
    >["harnesses"],
    signal: AbortSignal,
    authoritative = false,
  ): Promise<readonly HarnessInstanceCatalog[]> {
    this.#refreshModelMetadata(!authoritative);
    if (!authoritative) {
      await this.#recheckExternalDriverAvailability();
    }
    // Reconciliation runs on every connect, so a failure here must degrade to
    // per-profile error catalogs: throwing would tear the Host socket down and
    // turn one broken profile into a permanent reconnect loop.
    let preparationFailure: unknown;
    try {
      if (authoritative) await this.reconcileHarnesses(definitions);
      else {
        await mkdir(this.#privateStateDirectory, { mode: 0o700, recursive: true });
        await setPrivateDirectoryMode(this.#privateStateDirectory);
      }
    } catch (error) {
      preparationFailure = error;
    }
    return Promise.all(
      definitions.map(async (definition): Promise<HarnessInstanceCatalog> => {
        try {
          if (preparationFailure !== undefined) throw preparationFailure;
          const options = await this.#providerStateOptions(definition.driverKind);
          const publishAs = (continuationKey: string) =>
            this.#projectContinuationIdentity({
              continuationKey,
              driverKind: definition.driverKind,
            }).continuationKey;
          const { providerState, supersededContinuationKeys, formerNames } =
            await prepareHarnessProviderState(definition, {
              ...options,
              ...(this.#storesOutliveKey ? { publishAs } : {}),
            });
          const previousSteering = this.#harnesses.driverCapabilities(
            definition.driverKind,
          )?.steering;
          const result = await this.#harnesses.inspectDefinition(
            definition,
            options.environment,
            providerState,
            this.#privateStateDirectory,
            signal,
          );
          if (
            previousSteering !== this.#harnesses.driverCapabilities(definition.driverKind)?.steering
          )
            this.#notifyEnginesChanged();
          const redactDetail = (detail: string) =>
            redactNetworkCredentials(detail, this.#safeMessageOptions.secrets);
          if (result.status === "preparing") {
            return HarnessInstanceCatalogSchema.parse({
              connections: [],
              detail: redactDetail(result.detail),
              driverKind: definition.driverKind,
              harnessInstanceId: definition.id,
              models: [],
              setupMethods: [],
              status: "preparing",
            });
          }
          const connections = this.#sanitizeObservedConnections(definition, result.connections);
          if (result.status !== "ready") {
            const normalizedSubProviders = normalizeSubProviders(
              [],
              result.subProviders,
            ).subProviders;
            if (result.status === "authentication-required") {
              return HarnessInstanceCatalogSchema.parse({
                connections,
                detail: redactDetail(result.detail),
                driverKind: definition.driverKind,
                harnessInstanceId: definition.id,
                models: [],
                setupMethods: result.setupMethods ?? [],
                status: "authentication-required",
                subProviders: normalizedSubProviders,
              });
            }
            return HarnessInstanceCatalogSchema.parse({
              connections,
              detail: redactDetail(result.detail),
              driverKind: definition.driverKind,
              harnessInstanceId: definition.id,
              models: [],
              setupMethods: result.setupMethods ?? [],
              status: "unavailable",
              subProviders: normalizedSubProviders,
            });
          }
          const runtime =
            this.#providerModels &&
            (definition.driverKind === "codex" ||
              definition.driverKind === "claude" ||
              definition.driverKind === "grok" ||
              definition.driverKind === "muse" ||
              definition.driverKind === "kiro" ||
              definition.driverKind === "cursor")
              ? await this.#harnesses.catalogRuntime(definition, signal).catch(() => undefined)
              : undefined;
          const { models, updateRequiredModels = [] } =
            this.#providerModels?.catalog(
              definition,
              result,
              runtime?.version,
              runtime?.bundled ?? false,
            ) ?? result;
          const normalized = normalizeReadyCatalogPayload({
            completeness: result.completeness ?? "complete",
            ...(result.defaultAlias ? { defaultAlias: result.defaultAlias } : {}),
            models,
            subProviders: result.subProviders ?? [],
            updateRequiredModels,
          });
          return HarnessInstanceCatalogSchema.parse({
            ...(result.commands?.length ? { commands: result.commands } : {}),
            completeness: normalized.completeness,
            connections,
            // The Runner owns the continuation identity, and it identifies the
            // native session store rather than the profile or the account
            // signed into it: switching accounts is a visible catalog fact, not
            // a reason to fence a Thread off from its own provider history.
            continuationIdentity: {
              continuationKey: publishAs(providerState.continuationKey),
              driverKind: definition.driverKind,
            },
            ...(normalized.defaultAlias ? { defaultAlias: normalized.defaultAlias } : {}),
            ...(result.detail ? { detail: redactDetail(result.detail) } : {}),
            driverKind: definition.driverKind,
            harnessInstanceId: definition.id,
            models: normalized.models,
            lightModel: result.lightModel,
            setupMethods: result.setupMethods ?? [],
            status: "ready",
            steering: this.#harnesses.driverCapabilities(definition.driverKind)?.steering ?? false,
            subProviders: normalized.subProviders,
            supersededContinuationIdentities: [
              ...supersededContinuationKeys.map(publishAs),
              ...formerNames,
            ].slice(-256),
            updateRequiredModels: normalized.updateRequiredModels,
          });
        } catch (error) {
          this.#logger?.error("AI engine inspection failed", {
            driverKind: definition.driverKind,
            harnessInstanceId: definition.id,
            detail: safeMessage(error, this.#safeMessageOptions),
            ...(error instanceof OpensteerError && typeof error.details?.stderr === "string"
              ? {
                  stderr: redactNetworkCredentials(
                    error.details.stderr,
                    this.#safeMessageOptions.secrets,
                  ),
                }
              : {}),
          });
          return errorCatalog(definition, error, this.#safeMessageOptions);
        }
      }),
    );
  }

  /**
   * Usage telemetry is optional and comes from volatile third-party endpoints,
   * so an unrepresentable reading is logged and omitted rather than turning an
   * authenticated engine catalog into an error.
   */
  #sanitizeObservedConnections(
    definition: Pick<HarnessInstanceDefinition, "driverKind" | "id">,
    connections: readonly HarnessObservedConnection[] | undefined,
  ): Array<Omit<HarnessObservedConnection, "usage"> & { readonly usage?: HarnessObservedUsage }> {
    if (!connections || connections.length === 0) return [];
    return connections.map((connection) => {
      const { usage, ...rest } = connection;
      if (usage === undefined) return rest;
      const parsed = HarnessObservedUsageSchema.safeParse(usage);
      if (parsed.success) return { ...rest, usage: parsed.data };
      this.#logger?.error("Discarding invalid AI engine usage observation", {
        connectionSlot: connection.connectionSlot,
        detail: safeMessage(parsed.error, this.#safeMessageOptions),
        driverKind: definition.driverKind,
        harnessInstanceId: definition.id,
      });
      return rest;
    });
  }

  /**
   * The model servers on this computer, or the one at `address`.
   */
  async discoverModelServers(
    address: string | undefined,
    signal: AbortSignal,
  ): Promise<readonly ModelServer[]> {
    const options = {
      ...(this.#modelServerHome ? { home: this.#modelServerHome } : {}),
      signal,
    };
    return address === undefined
      ? discoverModelServers(options)
      : [await identifyModelServer(address, options)];
  }

  readonly #mcpServerReads = new Map<HarnessInstanceId, Promise<readonly McpServer[]>>();
  /** Each has an engine open that ends with it, also one nobody is told of any more. */
  readonly #openMcpServerReads = new Set<Promise<void>>();

  #mcpServerAccount(id: HarnessInstanceId) {
    return { profileDirectory: harnessProfileDirectory(this.#privateStateDirectory, id) };
  }

  /**
   * Lists an account's own MCP servers. Everyone asking at once shares one start of them, and
   * whoever asks right after a slow answer gets what came late.
   */
  listMcpServers(harness: HarnessInstanceDefinition): Promise<readonly McpServer[]> {
    const reading = this.#mcpServerReads.get(harness.id);
    if (reading) return reading;
    const deadline = AbortSignal.timeout(mcpServersReadTimeoutMs);
    const began = performance.now();
    let late: Promise<readonly McpServer[]> | undefined;
    const read = (async () => {
      const options = await this.#providerStateOptions(harness.driverKind);
      const { providerState } = await prepareHarnessProviderState(harness, options);
      const { off } = await readMcpServerChoices(providerState);
      const bounded = (servers: readonly McpServer[]) =>
        boundedMcpServers(servers, engineDiagnosticSecrets(options.environment));
      const servers = await this.#harnesses.listMcpServers(
        harness,
        {
          environment: options.environment,
          providerState,
          signal: AbortSignal.any([this.#harnessAuthenticationLifetime.signal, deadline]),
          workingDirectory: this.#privateStateDirectory,
        },
        off,
        (whole) => {
          late = whole.then(bounded);
          late.catch(() => undefined);
        },
      );
      return bounded(servers);
    })().catch((error: unknown) => {
      if (!deadline.aborted) throw error;
      throw new OpensteerError({
        code: "timeout",
        message: "The MCP servers didn’t answer in time. Try again.",
        retryable: true,
      });
    });
    const open = (reading: Promise<unknown>) => {
      const ended = reading.then(
        () => undefined,
        () => undefined,
      );
      this.#openMcpServerReads.add(ended);
      void ended.then(() => this.#openMcpServerReads.delete(ended));
    };
    open(read);
    const reads = this.#mcpServerReads;
    const follow = (current: Promise<readonly McpServer[]>, next?: typeof current) => {
      // A choice made meanwhile let go of it already.
      if (reads.get(harness.id) !== current) return;
      if (!next) return void reads.delete(harness.id);
      reads.set(harness.id, next);
      const over = () => follow(next);
      next.then(over, over);
    };
    read.then(
      (servers) => {
        const slow = performance.now() - began >= slowMcpServersMs;
        const kept = () => sleep(slowMcpServersKeptMs, servers, { ref: false });
        if (late) open(late);
        follow(read, late ? late.catch(() => servers) : slow ? kept() : undefined);
      },
      () => follow(read),
    );
    reads.set(harness.id, read);
    return read;
  }

  /** Applies from each task's next message: a running engine keeps the servers it started with. */
  async setMcpServer(
    harness: HarnessInstanceDefinition,
    change: { readonly enabled: boolean; readonly name: string },
  ): Promise<void> {
    await updateMcpServerChoices(this.#mcpServerAccount(harness.id), change);
    // One under way began before this choice: whoever asks from now on is not told what it finds.
    this.#mcpServerReads.delete(harness.id);
  }

  readonly #backgroundText = new Map<
    string,
    {
      accountId: HarnessInstanceId;
      driverKind: HarnessId;
      abort: AbortController;
      task: Promise<HarnessGenerateTextResult>;
    }
  >();

  async generateBackgroundText(
    request: Extract<HostToRunnerMessage, { type: "host.background-text" }>,
  ): Promise<HarnessGenerateTextResult> {
    if (this.#backgroundText.has(request.attemptId)) return { ok: false, failure: "unavailable" };
    // The Host keeps within this bound; an excess (a Host deadline passing while
    // this Runner still reaps) waits for a slot within its own deadline.
    while (this.#backgroundText.size >= backgroundTextAttemptsPerRunner && !this.#draining) {
      const waited = Date.parse(request.deadline) - Date.now();
      if (waited <= 0) return { ok: false, failure: "timeout" };
      const slot = new AbortController();
      await Promise.race([
        ...[...this.#backgroundText.values()].map((attempt) => attempt.task),
        sleep(waited, undefined, { signal: slot.signal }).catch(() => undefined),
      ]).finally(() => slot.abort());
    }
    const definition = this.#harnesses.state(request.harnessInstanceId)?.definition;
    if (
      this.#draining ||
      request.environmentId !== this.#environmentId ||
      !definition ||
      definition.runtimeRevision !== request.harnessRevision ||
      this.#harnessMaintenance.has(definition.id) ||
      this.#driverMaintenance.has(definition.driverKind) ||
      this.#backgroundText.has(request.attemptId)
    )
      return { ok: false, failure: "unavailable" };
    const remaining = Date.parse(request.deadline) - Date.now();
    if (remaining <= 0) return { ok: false, failure: "timeout" };
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), Math.min(remaining, 60_000));
    const task = Promise.resolve().then(async (): Promise<HarnessGenerateTextResult> => {
      let directory: string | undefined;
      try {
        const options = await this.#providerStateOptions(definition.driverKind);
        const { providerState } = await prepareHarnessProviderState(definition, options);
        const adapter = await this.#harnesses.adapter(definition.id);
        if (!adapter.generateText) return { ok: false, failure: "unavailable" };
        await mkdir(join(this.#privateStateDirectory, "background"), {
          recursive: true,
          mode: 0o700,
        });
        directory = await mkdtemp(join(this.#privateStateDirectory, "background", "text-"));
        abort.signal.throwIfAborted();
        return await adapter.generateText({
          context: {
            environment: options.environment,
            providerState,
            wrapProcessLaunch: (launch) => launch,
            scratchDirectory: directory,
          },
          modelSelection: request.modelSelection,
          prompt: request.prompt,
          signal: abort.signal,
        });
      } catch {
        return { ok: false, failure: abort.signal.aborted ? "timeout" : "failed" };
      } finally {
        if (directory) await rm(directory, { recursive: true, force: true });
      }
    });
    this.#backgroundText.set(request.attemptId, {
      accountId: definition.id,
      driverKind: definition.driverKind,
      abort,
      task,
    });
    try {
      return await task;
    } finally {
      clearTimeout(timer);
      this.#backgroundText.delete(request.attemptId);
    }
  }

  async #cancelBackgroundText(
    predicate: (attempt: { accountId: HarnessInstanceId; driverKind: HarnessId }) => boolean,
  ): Promise<void> {
    const attempts = [...this.#backgroundText.values()].filter(predicate);
    for (const attempt of attempts) attempt.abort.abort();
    await Promise.all(attempts.map((attempt) => attempt.task));
  }

  async reconcileHarnesses(
    definitions: Extract<
      HostToRunnerMessage,
      { readonly type: "host.reconcile-harnesses" }
    >["harnesses"],
  ): Promise<void> {
    await mkdir(this.#privateStateDirectory, { mode: 0o700, recursive: true });
    await setPrivateDirectoryMode(this.#privateStateDirectory);
    // An engine started under an account's former definition is not kept.
    await this.#warm.evict((engine) => {
      const next = definitions.find((definition) => definition.id === engine.harnessInstanceId);
      return (
        !next ||
        next.runtimeRevision !==
          this.#harnesses.state(engine.harnessInstanceId)?.definition.runtimeRevision
      );
    });
    await this.#cancelBackgroundText((attempt) => {
      const next = definitions.find((definition) => definition.id === attempt.accountId);
      return (
        !next ||
        next.runtimeRevision !==
          this.#harnesses.state(attempt.accountId)?.definition.runtimeRevision
      );
    });
    await this.#harnesses.reconcileInstances(definitions);
  }

  /** Whether this process has admitted work on one profile. */
  #harnessIsExecuting(harnessInstanceId: HarnessInstanceId): boolean {
    for (const active of this.#runs.values()) {
      if (active.command.context.harnessInstanceId === harnessInstanceId) return true;
    }
    return false;
  }

  /**
   * Serializes destructive provider maintenance with local Run admission.
   *
   * The Host's durable idle read cannot cover a Run that binds immediately
   * afterward. This fence is installed synchronously, before maintenance first
   * yields, and `#admitExecution` checks it synchronously before publishing a
   * Run in `#runs`. JavaScript therefore orders the two local outcomes without
   * another queue, mutex, or cross-process lock: existing work refuses the
   * maintenance, while maintenance that arrives first refuses later admission.
   */
  async #withHarnessMaintenance<T>(
    harnessInstanceId: HarnessInstanceId,
    action: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    if (
      this.#harnessMaintenance.has(harnessInstanceId) ||
      this.#harnessIsExecuting(harnessInstanceId)
    ) {
      throw new OpensteerError({
        code: "conflict",
        message: [...this.#runs.values()].some(
          (run) =>
            run.command.context.harnessInstanceId === harnessInstanceId &&
            run.command.context.voiceCall,
        )
          ? `This account has an active voice call; end it before ${action}`
          : `This AI engine is busy; wait before ${action}`,
        retryable: true,
      });
    }
    this.#harnessMaintenance.add(harnessInstanceId);
    this.#mcpServerReads.delete(harnessInstanceId);
    try {
      await this.#cancelBackgroundText((attempt) => attempt.accountId === harnessInstanceId);
      await this.#warm.evict((engine) => engine.harnessInstanceId === harnessInstanceId);
      return await operation();
    } finally {
      this.#harnessMaintenance.delete(harnessInstanceId);
    }
  }

  signInAgeMs(id: HarnessInstanceId, driver: HarnessId): number | undefined {
    const entry = this.#harnessAuthentications.get(id);
    const interactiveAt =
      entry?.signedInAt !== undefined &&
      entry.driverKind === driver &&
      entry.state.status === "ready"
        ? entry.signedInAt
        : undefined;
    const ambientEntry = this.#ambientCredentialUpdatedAt.get(id);
    const ambientAt =
      ambientEntry !== undefined && ambientEntry.driverKind === driver
        ? ambientEntry.at
        : undefined;
    const signedInAt =
      interactiveAt !== undefined && ambientAt !== undefined
        ? Math.max(interactiveAt, ambientAt)
        : (interactiveAt ?? ambientAt);
    if (signedInAt === undefined) return;
    const elapsed = Date.now() - signedInAt;
    return elapsed >= 0 ? elapsed : undefined;
  }

  /** Another key for an account that holds one, which is no work of anybody's. */
  renewsKey(
    request: Extract<
      HostToRunnerMessage,
      { readonly type: "host.harness-authentication" }
    >["request"],
  ): boolean {
    return (
      request.action === "submit" &&
      this.#keyRenewals.has(request.harnessInstanceId) &&
      this.#harnessAuthentications.get(request.harnessInstanceId)?.submit === undefined
    );
  }

  async handleHarnessAuthentication(
    request: Extract<
      HostToRunnerMessage,
      { readonly type: "host.harness-authentication" }
    >["request"],
    signal: AbortSignal = this.#harnessAuthenticationLifetime.signal,
  ): Promise<HarnessAuthenticationResponse> {
    if (request.action === "remove") {
      const harness = request.harness;
      return this.#withHarnessMaintenance(harness.id, "removing it", async () => {
        await this.#discardAuthentication(harness.id, true);
        // An ambient profile keeps no Opensteer-owned provider files, so removal
        // is a no-op against the provider: the machine's normal CLI stays signed
        // in and only the Runner-owned record is dropped.
        const options = await this.#providerStateOptions(harness.driverKind);
        const providerState =
          harness.stateKind === "isolated"
            ? await existingIsolatedHarnessProviderState(harness, options)
            : undefined;
        if (providerState) {
          await this.#harnesses.removeDefinition(
            harness,
            options.environment,
            providerState,
            this.#privateStateDirectory,
            this.#harnessAuthenticationLifetime.signal,
          );
        } else {
          await this.#harnesses.closeInstance(harness.id);
        }
        await removeHarnessProviderState(harness, options);
        return {
          driverKind: harness.driverKind,
          harnessInstanceId: harness.id,
          state: { status: "not-started" as const },
        };
      });
    }
    if (request.action === "logout") {
      const harness = request.harness;
      return this.#withHarnessMaintenance(harness.id, "signing it out", async () => {
        await this.#discardAuthentication(harness.id, true);
        const options = await this.#providerStateOptions(harness.driverKind);
        const { providerState } = await prepareHarnessProviderState(harness, options);
        await this.#harnesses.logoutDefinition(
          harness,
          options.environment,
          providerState,
          this.#privateStateDirectory,
          this.#harnessAuthenticationLifetime.signal,
          request.connectionSlot,
        );
        return {
          driverKind: harness.driverKind,
          harnessInstanceId: harness.id,
          state: { status: "not-started" as const },
        };
      });
    }
    if (request.action === "submit" && this.renewsKey(request)) {
      await this.#keyRenewals.get(request.harnessInstanceId)!(request.value);
      return {
        driverKind: request.driverKind,
        harnessInstanceId: request.harnessInstanceId,
        state: { status: "ready" },
      };
    }
    if (request.action === "submit") {
      const existing = await this.#liveAuthentication(request.harnessInstanceId);
      if (
        existing === undefined ||
        existing.driverKind !== request.driverKind ||
        existing.submit === undefined
      ) {
        throw new OpensteerError({
          code: "conflict",
          message: "No interactive sign-in is pending",
        });
      }
      await existing.submit(request.value);
      // Settling replaces the entry, so the answer is what the Runner holds now:
      // a stored key reaches the dialog as ready without another round trip.
      return {
        driverKind: request.driverKind,
        harnessInstanceId: request.harnessInstanceId,
        state: this.#harnessAuthentications.get(request.harnessInstanceId)?.state ?? {
          status: "not-started",
        },
      };
    }
    if (request.action !== "start" && request.action !== "start-mcp-server") {
      const existing = await this.#liveAuthentication(request.harnessInstanceId);
      if (existing && existing.driverKind !== request.driverKind) {
        throw new OpensteerError({
          code: "conflict",
          message: "AI engine sign-in targets a different harness driver",
        });
      }
      if (request.action === "cancel") {
        await this.#discardAuthentication(request.harnessInstanceId);
        return {
          driverKind: request.driverKind,
          harnessInstanceId: request.harnessInstanceId,
          state: { status: "not-started" },
        };
      }
      return {
        driverKind: request.driverKind,
        harnessInstanceId: request.harnessInstanceId,
        state: existing?.state ?? { status: "not-started" },
      };
    }

    const { harness } = request;
    const selection =
      request.action === "start-mcp-server"
        ? { mcpServer: request.mcpServer }
        : {
            ...(request.connectionSlot ? { connectionSlot: request.connectionSlot } : {}),
            methodId: request.methodId,
          };
    const { connectionSlot, mcpServer, methodId }: Partial<Record<string, string>> = selection;
    const existing = this.#harnessAuthentications.get(harness.id);
    if (this.#driverAuthenticationIsStopping(harness.driverKind)) {
      throw new OpensteerError({
        code: "conflict",
        message: "This AI engine sign-in is still stopping",
        retryable: true,
      });
    }
    if (existing && existing.expiresAt > Date.now()) {
      if (existing.driverKind !== harness.driverKind) {
        throw new OpensteerError({
          code: "conflict",
          message: "AI engine sign-in targets a different harness driver",
        });
      }
      // Only a live interaction is replayed. A start against a profile that
      // already reported ready is a deliberate re-authentication, so it must
      // run the provider's setup again instead of silently doing nothing.
      if (
        (existing.state.status === "not-started" || existing.state.status === "pending") &&
        existing.methodId === methodId &&
        existing.connectionSlot === connectionSlot &&
        existing.mcpServer === mcpServer
      ) {
        return {
          driverKind: harness.driverKind,
          harnessInstanceId: harness.id,
          state: existing.state,
        };
      }
    }
    if (this.#harnessMaintenance.has(harness.id)) {
      throw new OpensteerError({
        code: "conflict",
        message: "This AI engine is busy; wait before signing in",
        retryable: true,
      });
    }
    if (
      this.#driverMaintenance.has(harness.driverKind) &&
      this.#harnesses.installationAffects(harness.driverKind, harness.stateKind)
    ) {
      throw new OpensteerError({
        code: "conflict",
        message: "This AI engine is updating; wait before signing in",
        retryable: true,
      });
    }
    const priorStartup = this.#harnessAuthenticationStartupsByInstance.get(harness.id);
    const startup = new AbortController();
    // Disconnection can cancel an unacknowledged start. The Runner owns an
    // accepted attempt even if the provider is still preparing the challenge.
    const disconnected = () => startup.abort(signal.reason);
    if (signal.aborted) disconnected();
    else signal.addEventListener("abort", disconnected, { once: true });
    const startupSignal = AbortSignal.any([
      this.#harnessAuthenticationLifetime.signal,
      startup.signal,
      AbortSignal.timeout(harnessAuthenticationLifetimeMs),
    ]);
    let finishAuthenticationProcess!: () => void;
    const authenticationCompletion = new Promise<void>((resolvePromise) => {
      finishAuthenticationProcess = resolvePromise;
    });
    const startingEntry: HarnessAuthenticationEntry = {
      cancel: async () => startup.abort(new Error("AI engine sign-in canceled")),
      completion: authenticationCompletion,
      ...selection,
      driverKind: harness.driverKind,
      expiresAt: Date.now() + harnessAuthenticationLifetimeMs,
      state: { status: "not-started" },
    };
    this.#harnessAuthentications.set(harness.id, startingEntry);
    const startupTask = (async () => {
      try {
        await existing?.cancel?.().catch(() => undefined);
        await priorStartup;
        if (this.#harnessAuthentications.get(harness.id) !== startingEntry) {
          finishAuthenticationProcess();
          return;
        }
        if (startupSignal.aborted) throw startupSignal.reason;
        await mkdir(this.#privateStateDirectory, { mode: 0o700, recursive: true });
        await setPrivateDirectoryMode(this.#privateStateDirectory);
        const options = await this.#providerStateOptions(harness.driverKind);
        const { providerState } = await prepareHarnessProviderState(harness, options);
        if (this.#harnessAuthentications.get(harness.id) !== startingEntry) {
          finishAuthenticationProcess();
          return;
        }
        if (startupSignal.aborted) throw startupSignal.reason;
        const started =
          "mcpServer" in selection
            ? await this.#harnesses.signInToMcpServer(
                harness,
                {
                  environment: options.environment,
                  providerState,
                  signal: startupSignal,
                  workingDirectory: this.#privateStateDirectory,
                },
                selection.mcpServer,
              )
            : await this.#harnesses.authenticateDefinition(
                harness,
                options.environment,
                providerState,
                this.#privateStateDirectory,
                startupSignal,
                selection,
              );
        if (started.status === "pending") {
          void started.result.then(finishAuthenticationProcess, finishAuthenticationProcess);
        } else {
          finishAuthenticationProcess();
        }
        if (startupSignal.aborted) {
          this.#failAuthentication(harness.id, startingEntry, startupSignal.reason);
          if (started.status === "pending") {
            await started.cancel().then(finishAuthenticationProcess, () => undefined);
          }
          return;
        }
        if (this.#harnessAuthentications.get(harness.id) !== startingEntry) {
          if (started.status === "pending") {
            await started.cancel().then(finishAuthenticationProcess, () => undefined);
          }
          return;
        }
        if (started.status === "ready") {
          await this.#finishAuthentication(
            harness.id,
            startingEntry,
            { status: "ready" },
            startupSignal,
          );
          return;
        }
        const entry: HarnessAuthenticationEntry = {
          cancel: started.cancel,
          completion: authenticationCompletion,
          ...selection,
          driverKind: harness.driverKind,
          expiresAt: startingEntry.expiresAt,
          state: {
            challenge: started.challenge,
            ...("methodId" in selection ? selection : {}),
            status: "pending",
          },
          ...(started.submit ? { submit: started.submit } : {}),
          renew: started.renew,
        };
        this.#harnessAuthentications.set(harness.id, entry);
        void started.result.then(
          (state) => this.#finishAuthentication(harness.id, entry, state),
          (error) => this.#failAuthentication(harness.id, entry, error),
        );
      } catch (error) {
        finishAuthenticationProcess();
        this.#failAuthentication(harness.id, startingEntry, error);
      }
    })();
    this.#harnessAuthenticationStartups.add(startupTask);
    this.#harnessAuthenticationStartupsByInstance.set(harness.id, startupTask);
    const forgetStartup = () => {
      this.#harnessAuthenticationStartups.delete(startupTask);
      if (this.#harnessAuthenticationStartupsByInstance.get(harness.id) === startupTask) {
        this.#harnessAuthenticationStartupsByInstance.delete(harness.id);
      }
    };
    void startupTask.then(forgetStartup, forgetStartup);
    const wait = new AbortController();
    try {
      await Promise.race([
        startupTask,
        sleep(2_000, undefined, {
          signal: AbortSignal.any([startupSignal, wait.signal]),
        }).catch(() => undefined),
      ]);
    } finally {
      signal.removeEventListener("abort", disconnected);
      wait.abort();
    }
    return {
      driverKind: harness.driverKind,
      harnessInstanceId: harness.id,
      state: this.#harnessAuthentications.get(harness.id)?.state ?? { status: "not-started" },
    };
  }

  async #finishAuthentication(
    harnessInstanceId: HarnessInstanceId,
    entry: HarnessAuthenticationEntry,
    state: HarnessAuthenticationState,
    startupSignal?: AbortSignal,
  ): Promise<void> {
    if (this.#harnessAuthentications.get(harnessInstanceId) !== entry) return;
    const accountReady = state.status === "ready" && !entry.mcpServer;
    if (state.status === "ready") {
      // Whoever asks from now on hears what the sign-in changed.
      this.#mcpServerReads.delete(harnessInstanceId);
      this.#harnesses.recycle(harnessInstanceId);
      // A task's idle engine may still hold work it started, and its next message replaces one
      // that has other servers; the account's own sign-in leaves none that could go on.
      if (entry.mcpServer)
        await updateMcpServerChoices(this.#mcpServerAccount(harnessInstanceId)).catch(
          // The sign-in itself is kept by the engine; only idle engines miss it until they end.
          (error: unknown) =>
            this.#logger?.error("Failed to note an MCP server sign-in", {
              error: error instanceof Error ? error.message : String(error),
            }),
        );
      else {
        this.#signInRevisions.set(harnessInstanceId, this.#signInRevision(harnessInstanceId) + 1);
        await this.#warm.evict((engine) => engine.harnessInstanceId === harnessInstanceId);
        // The Host ends the limits it knows of at a sign-in, so it hears of the former login's first.
        await this.#journalsDrained(
          () =>
            !this.#hasUndeliveredOutcome(
              ({ command }) => command.context.harnessInstanceId === harnessInstanceId,
            ),
          signInOutcomeWaitMs,
        );
      }
      if (this.#harnessAuthentications.get(harnessInstanceId) !== entry) return;
      startupSignal?.throwIfAborted();
    }
    this.#harnessAuthentications.set(harnessInstanceId, {
      ...(entry.connectionSlot ? { connectionSlot: entry.connectionSlot } : {}),
      ...(entry.mcpServer ? { mcpServer: entry.mcpServer } : {}),
      ...(accountReady ? { signedInAt: Date.now() } : {}),
      driverKind: entry.driverKind,
      expiresAt: startupSignal ? Date.now() + harnessAuthenticationLifetimeMs : entry.expiresAt,
      ...(entry.methodId ? { methodId: entry.methodId } : {}),
      state,
    });
    // Notify any session that could already have answered a catalog read.
    // With no session, registration will read the sign-in age. Replaying
    // an old notification would discard that fresh observation.
    if (accountReady) {
      if (entry.renew) this.#keyRenewals.set(harnessInstanceId, entry.renew);
      for (const notify of this.#signInListeners) notify(harnessInstanceId);
    }
  }

  #signInRevision(harnessInstanceId: HarnessInstanceId): number {
    return this.#signInRevisions.get(harnessInstanceId) ?? 0;
  }

  #failAuthentication(
    harnessInstanceId: string,
    entry: HarnessAuthenticationEntry,
    error: unknown,
  ): void {
    if (this.#harnessAuthentications.get(harnessInstanceId) !== entry) return;
    this.#harnessAuthentications.set(harnessInstanceId, {
      driverKind: entry.driverKind,
      expiresAt: entry.expiresAt,
      state: {
        detail: error instanceof Error ? error.message.slice(0, 500) : "AI engine sign-in failed",
        status: "failed",
      },
    });
  }

  /**
   * Reads the interaction state the Host may still act on. An attempt that
   * outlived the Host's own bounded attempt lifetime is treated as absent and
   * cancelled here, so a dead device code can never be replayed forever.
   */
  async #liveAuthentication(
    harnessInstanceId: string,
  ): Promise<HarnessAuthenticationEntry | undefined> {
    const existing = this.#harnessAuthentications.get(harnessInstanceId);
    if (!existing) return undefined;
    if (existing.stopping) return existing;
    if (existing.expiresAt > Date.now()) return existing;
    await this.#discardAuthentication(harnessInstanceId);
    return undefined;
  }

  /** Cancels one interaction and forgets it only once its process is gone. */
  async #discardAuthentication(harnessInstanceId: string, awaitStartup = false): Promise<void> {
    if (awaitStartup) this.#keyRenewals.delete(harnessInstanceId);
    const existing = this.#harnessAuthentications.get(harnessInstanceId);
    const startup = this.#harnessAuthenticationStartupsByInstance.get(harnessInstanceId);
    if (!existing) {
      if (awaitStartup && startup) {
        await withTimeout(startup, runtimeTaskStopWaitMs, {
          timeoutError: () =>
            new OpensteerError({
              code: "conflict",
              message: "AI engine sign-in did not stop before the maintenance deadline",
              retryable: true,
            }),
        });
      }
      return;
    }
    if (existing.stopping && !existing.stoppingFailed) {
      if (!awaitStartup) {
        throw new OpensteerError({
          code: "conflict",
          message: "Opensteer is still stopping the sign-in; try again",
          retryable: true,
        });
      }
      await withTimeout(existing.stopping, runtimeTaskStopWaitMs, {
        timeoutError: () =>
          new OpensteerError({
            code: "conflict",
            message: "AI engine sign-in did not stop before the maintenance deadline",
            retryable: true,
          }),
      });
      return;
    }

    const cancel = existing.cancel;
    const cancellation = cancel ? Promise.resolve().then(cancel) : undefined;
    if (!cancellation && !existing.completion && !startup) {
      this.#harnessAuthentications.delete(harnessInstanceId);
      return;
    }
    const cancellationProof = cancellation;
    const stopping = startup
      ? Promise.all(
          [startup, existing.completion, cancellationProof].filter(
            (task): task is Promise<void> => task !== undefined,
          ),
        ).then(() => undefined)
      : existing.completion
        ? Promise.race(
            [existing.completion, cancellationProof].filter(
              (task): task is Promise<void> => task !== undefined,
            ),
          )
        : (cancellationProof ?? Promise.resolve());
    const stoppingEntry: HarnessAuthenticationEntry = {
      ...existing,
      stopping,
      stoppingFailed: false,
    };
    this.#harnessAuthentications.set(harnessInstanceId, stoppingEntry);
    void stopping.then(
      () => {
        if (this.#harnessAuthentications.get(harnessInstanceId) === stoppingEntry) {
          this.#harnessAuthentications.delete(harnessInstanceId);
        }
      },
      () => {
        if (this.#harnessAuthentications.get(harnessInstanceId) === stoppingEntry) {
          const failedEntry: HarnessAuthenticationEntry = {
            ...existing,
            stopping: Promise.resolve(),
            stoppingFailed: true,
          };
          this.#harnessAuthentications.set(harnessInstanceId, failedEntry);
          void existing.completion?.then(() => {
            if (this.#harnessAuthentications.get(harnessInstanceId) === failedEntry) {
              this.#harnessAuthentications.delete(harnessInstanceId);
            }
          });
        }
      },
    );

    if (!awaitStartup) {
      await cancellation;
      return;
    }
    const shutdown = startup
      ? Promise.all(
          [startup, existing.completion, cancellation].filter(
            (task): task is Promise<void> => task !== undefined,
          ),
        ).then(() => undefined)
      : existing.completion
        ? Promise.race(
            [existing.completion, cancellation].filter(
              (task): task is Promise<void> => task !== undefined,
            ),
          )
        : (cancellation ?? Promise.resolve());
    await withTimeout(shutdown, runtimeTaskStopWaitMs, {
      timeoutError: () =>
        new OpensteerError({
          code: "conflict",
          message: "AI engine sign-in did not stop before the maintenance deadline",
          retryable: true,
        }),
    });
  }

  #driverAuthenticationIsStopping(driverKind: HarnessId): boolean {
    for (const authentication of this.#harnessAuthentications.values()) {
      if (authentication.driverKind === driverKind && authentication.stopping) return true;
    }
    return false;
  }

  handleCommand(command: RunnerCommand, sink: RunnerMessageSink): Promise<CommandDecision> {
    if (command.environmentId !== this.#environmentId)
      return Promise.resolve(
        reject("forbidden", "Command targets a different execution environment", false),
      );
    if ("stop" in command && command.stop) return this.#stopAttempt(command, sink);
    return this.#ledger.execute(command, async () => {
      switch (command.type) {
        case "run.execute":
          return this.#admitExecution(command, sink);
        case "trigger.execute":
          return this.#admitTriggerProgram(command, sink);
        case "watch.reconcile": {
          const desired = command.desired.filter(
            (item) => !this.#uncontainedThreads.has(item.anchorThreadId),
          );
          await this.#watchSupervisor.reconcile({ ...command, desired }, sink);
          const desiredIds = new Set(desired.map(({ activationId }) => activationId));
          for (const report of this.#endedAttempts.values())
            if (
              typeof report !== "string" &&
              report.type === "runner.watch-status" &&
              !desiredIds.has(report.activationId)
            )
              void sink.send(report).catch(() => undefined);
          return { status: "accepted" };
        }
        case "trigger.interrupt":
          return this.#interruptTrigger(command.occurrenceId, command.executionGeneration);
        case "node.stop":
          return this.#stopNode(command);
        case "run.interrupt":
          return this.#interrupt(command.runId, command.threadId, sink, command.bindingGeneration);
        case "request.resolve":
          return this.#resolveRequest(command);
        case "run.steer":
          return this.#steer(command);
        case "harness.update":
          // A Home from before the one preference sends one engine's switch here.
          return command.automaticUpdates === undefined
            ? this.#startHarnessUpdate(command.driverKind, sink)
            : this.#setAutomaticUpdates(command.automaticUpdates, sink);
        case "harness.automatic-updates.set":
          return this.#setAutomaticUpdates(command.enabled, sink);
        case "harness.install":
          return this.#startHarnessInstall(command.driverKind, sink);
      }
    });
  }

  async #stopAttempt(
    command: Extract<
      RunnerCommand,
      { type: "run.interrupt" | "trigger.interrupt" | "watch.reconcile" }
    >,
    sink: RunnerMessageSink,
  ): Promise<CommandDecision> {
    if (command.stop?.bootId !== this.#bootId)
      return { status: "accepted", stopState: "never-seen" };
    if (command.type === "watch.reconcile") {
      const stop = command.stop!;
      return {
        status: "accepted",
        stopState:
          (await this.#watchSupervisor.stopAttempt?.(
            stop.activationId,
            stop.executionGeneration,
            sink,
          )) ?? "still-ending",
      };
    }
    const key =
      command.type === "run.interrupt"
        ? `${command.runId}:${command.bindingGeneration}`
        : `${command.occurrenceId}:${command.executionGeneration}`;
    const prior = this.#endedAttempts.get(key);
    if (prior) {
      if (typeof prior !== "string") {
        if (prior.type === "runner.event") this.#sendRunEndReceipt(prior, sink);
        else void sink.send(prior).catch(() => undefined);
      }
      return { status: "accepted", stopState: prior === "never-seen" ? prior : "ended" };
    }
    if (command.type === "run.interrupt") {
      const active = this.#runs.get(command.runId);
      if (
        this.#unverifiedRunEnds.has(key) ||
        (active && active.command.context.bindingGeneration === command.bindingGeneration)
      ) {
        await this.#interrupt(command.runId, command.threadId, sink, command.bindingGeneration);
        return {
          status: "accepted",
          stopState: this.#endedAttempts.has(key) ? "ended" : "still-ending",
        };
      }
    } else {
      const active = this.#triggerPrograms.get(command.occurrenceId);
      if (active && active.command.context.executionGeneration === command.executionGeneration) {
        this.#interruptTrigger(command.occurrenceId, command.executionGeneration);
        return { status: "accepted", stopState: "still-ending" };
      }
      const pending = this.#unverifiedTriggerEnds.get(key);
      if (pending) {
        const proof = await this.#containment.terminate(key).catch(() => "unknown");
        if (proof !== "proven") return { status: "accepted", stopState: "still-ending" };
        this.#unverifiedTriggerEnds.delete(key);
        this.#rememberEndReceipt(pending);
        void sink.send(pending).catch(() => undefined);
        return { status: "accepted", stopState: "ended" };
      }
    }
    this.#endedAttempts.set(key, "never-seen");
    return { status: "accepted", stopState: "never-seen" };
  }

  /**
   * Changes the computer's preference, then reports it on every engine it
   * covers before accepting, so the Host's answer already reads the new value.
   * An engine that is updating keeps its progress; only the preference changes.
   */
  async #setAutomaticUpdates(enabled: boolean, sink: RunnerMessageSink): Promise<CommandDecision> {
    await this.#automaticUpdates.setEnabled(enabled);
    const signal = this.#installationLifetime.signal;
    await Promise.all(
      this.#harnesses.listDrivers().map(async ({ kind }) => {
        if (this.#driverMaintenance.has(kind)) {
          // Its last report, which an update that hasn't started yet still stands by.
          const last =
            this.#driverInstallationOperations.get(kind) ?? this.#driverInstallationFacts.get(kind);
          if (last?.automaticUpdates !== undefined)
            await this.#publishDriverInstallation(kind, last, sink);
          return;
        }
        const resolved = await this.#harnesses.driverInstallation(kind, signal).catch(() => null);
        if (!resolved?.plan?.installationKey || this.#driverMaintenance.has(kind)) return;
        const { descriptor } = await this.#installationSnapshot(kind, resolved);
        const generation = this.#advanceDriverInstallationGeneration(kind);
        this.#observeInstallation(kind, descriptor);
        await this.#publishDriverInstallation(kind, descriptor, sink, generation);
      }),
    );
    return { status: "accepted" };
  }

  async #startHarnessUpdate(
    driverKind: HarnessId,
    sink: RunnerMessageSink,
    automatic?: EngineUpdatePlan,
  ): Promise<CommandDecision> {
    if (this.#driverMaintenance.has(driverKind)) {
      return reject("conflict", "This AI engine is already updating", true);
    }
    this.#driverMaintenance.add(driverKind);
    let admitted = false;
    try {
      if (!automatic)
        await this.#cancelBackgroundText((attempt) => attempt.driverKind === driverKind);
      for (const active of this.#runs.values()) {
        if (
          active.command.context.harness.driverKind === driverKind &&
          this.#harnesses.installationAffects(driverKind, active.command.context.harness.stateKind)
        ) {
          return reject(
            "conflict",
            "This AI engine is in use. End its active run before updating.",
            true,
          );
        }
      }
      for (const [harnessInstanceId, authentication] of this.#harnessAuthentications) {
        const definition = this.#harnesses.state(
          harnessInstanceId as HarnessInstanceId,
        )?.definition;
        if (
          definition?.driverKind !== driverKind ||
          !this.#harnesses.installationAffects(driverKind, definition.stateKind)
        )
          continue;
        if (authentication.stopping && !authentication.stoppingFailed)
          return reject(
            "conflict",
            "Opensteer couldn't stop the sign-in in progress; try again",
            true,
          );
        if (authentication.expiresAt <= Date.now()) {
          try {
            await this.#discardAuthentication(harnessInstanceId, true);
          } catch {
            return reject(
              "conflict",
              "Opensteer couldn't stop the sign-in in progress; try again",
              true,
            );
          }
          continue;
        }
        if (
          authentication.state.status === "not-started" ||
          authentication.state.status === "pending"
        )
          return reject(
            "conflict",
            "This AI engine is signing in. Finish or cancel sign-in before updating.",
            true,
          );
      }
      const resolved = await this.#harnesses
        .driverInstallation(driverKind, this.#installationLifetime.signal, "refresh")
        .catch(() => undefined);
      if (!resolved) return reject("not_found", "This installed AI engine is not available", false);
      if (!resolved.plan) {
        return reject(
          "conflict",
          resolved.descriptor.detail ?? "Update this AI engine with the tool that installed it.",
          false,
          { secrets: this.#safeMessageOptions.secrets },
        );
      }
      const { descriptor, due } = await this.#installationSnapshot(driverKind, resolved);
      if (descriptor.update === "current") {
        const generation = this.#advanceDriverInstallationGeneration(driverKind);
        this.#observeInstallation(driverKind, descriptor);
        await this.#publishDriverInstallation(driverKind, descriptor, sink, generation);
        return { status: "accepted" };
      }
      if (
        automatic &&
        (!due ||
          !this.#idleForEngineUpdate(sink) ||
          automatic.installationKey !== resolved.plan.installationKey ||
          automatic.targetVersion !== resolved.plan.targetVersion)
      )
        return reject("conflict", "This automatic update is no longer due.", true);
      this.#advanceDriverInstallationGeneration(driverKind);
      this.#observeInstallation(driverKind, descriptor);
      const updating: HarnessInstallation = { ...descriptor, update: "updating" };
      this.#driverInstallationOperations.set(driverKind, updating);
      try {
        await this.#publishDriverInstallation(driverKind, updating, sink);
      } catch (error) {
        this.#driverInstallationOperations.delete(driverKind);
        this.#pendingDriverInstallationAdvertisements.set(driverKind, {
          generation: this.#driverInstallationGenerations.get(driverKind) ?? 0,
          installation: descriptor,
        });
        throw error;
      }
      const task = this.#performHarnessUpdate(
        driverKind,
        resolved.plan,
        descriptor,
        sink,
        automatic !== undefined,
      );
      this.#installationTasks.add(task);
      void task.finally(() => this.#installationTasks.delete(task));
      admitted = true;
      return { status: "accepted" };
    } finally {
      if (!admitted) this.#driverMaintenance.delete(driverKind);
    }
  }

  async #performHarnessUpdate(
    driverKind: HarnessId,
    plan: EngineUpdatePlan,
    previous: HarnessInstallation,
    sink: RunnerMessageSink,
    automatic: boolean,
  ): Promise<void> {
    let outcome: HarnessInstallation;
    let observed = previous;
    let answered = false;
    try {
      answered = automatic && (await this.#engineAnswers(driverKind));
      await this.#warm.evict((engine) => {
        const definition = this.#harnesses.state(engine.harnessInstanceId)?.definition;
        return (
          definition?.driverKind === driverKind &&
          this.#harnesses.installationAffects(driverKind, definition.stateKind)
        );
      });
      const queued = this.#installationQueues.busy(plan.serializationKey);
      const operation = this.#installationQueues.run(plan.serializationKey, async () => {
        const signal = this.#installationLifetime.signal;
        // While waiting for the package manager, PATH or its release may have changed.
        if (queued || automatic) {
          const latest = await this.#harnesses.driverInstallation(driverKind, signal, "refresh");
          if (
            !latest?.plan ||
            latest.plan.serializationKey !== plan.serializationKey ||
            latest.plan.installationKey !== plan.installationKey ||
            latest.plan.targetVersion !== plan.targetVersion ||
            latest.descriptor.version !== previous.version
          ) {
            if (automatic) {
              if (latest) {
                observed = (await this.#installationSnapshot(driverKind, latest)).descriptor;
                this.#advanceDriverInstallationGeneration(driverKind);
                this.#observeInstallation(driverKind, observed);
              }
              return "deferred";
            }
            throw new Error(
              "The installation or available release changed. Refresh and try again.",
            );
          }
          if (
            automatic &&
            (!this.#idleForEngineUpdate(sink) ||
              !(await this.#automaticUpdates.inspect(latest, true)).due)
          )
            return "deferred";
        }
        return runEngineMaintenance("update", plan, signal);
      });
      const result = await operation.catch((error: unknown) => ({ error }));
      if (result === "deferred") {
        // No installer ran. Restore the normal state without reporting a failure
        // or interrupting sessions that have since started on the computer.
        outcome = observed;
        return;
      }
      // A failed or ended updater may still have replaced some of the engine's files.
      const affected = await this.#harnesses.invalidateDriver(driverKind);
      for (const harnessInstanceId of affected) {
        this.#pendingHarnessCatalogInvalidations.add(harnessInstanceId);
      }
      if (result) throw result.error;
      const refreshed = await this.#harnesses.driverInstallation(
        driverKind,
        this.#installationLifetime.signal,
        "verify",
      );
      if (refreshed) {
        observed = (await this.#installationSnapshot(driverKind, refreshed)).descriptor;
        this.#advanceDriverInstallationGeneration(driverKind);
        this.#driverInstallationFacts.set(driverKind, observed);
      }
      const verified = verifyEngineUpdate(previous, plan, refreshed && observed);
      // Nobody is there to see that a version prints its number and then doesn't start.
      const back = answered && previousVersionPlan(plan, previous.version);
      if (back && !(await this.#engineAnswers(driverKind))) {
        await this.#installationQueues.run(plan.serializationKey, () =>
          runEngineMaintenance("update", back, this.#installationLifetime.signal),
        );
        await this.#harnesses.invalidateDriver(driverKind);
        observed = previous;
        throw new Error(
          `Version ${verified.version} did not start, so ${previous.version} is back.`,
        );
      }
      outcome =
        verified.version === previous.version
          ? verified
          : { ...verified, detail: "Update finished.", update: "succeeded" };
    } catch (error) {
      outcome = {
        ...observed,
        detail: safeMessage(error, this.#safeMessageOptions).slice(0, 2_000),
        update: "failed",
      };
    } finally {
      this.#driverInstallationOperations.set(driverKind, outcome!);
      // What was asked before the update ended must not answer over how it ended.
      this.#advanceDriverInstallationGeneration(driverKind);
      await Promise.allSettled([
        this.#publishDriverInstallationOutcome(driverKind, outcome!, sink),
        this.#publishPendingHarnessCatalogInvalidations(sink),
      ]);
      this.#driverMaintenance.delete(driverKind);
    }
  }

  /** Whether the engine starts for any of its accounts here, signed in or not. */
  async #engineAnswers(driverKind: HarnessId): Promise<boolean> {
    const definitions = this.#harnesses
      .listInstances()
      .flatMap(({ definition }) =>
        definition.driverKind === driverKind &&
        this.#harnesses.installationAffects(driverKind, definition.stateKind)
          ? [definition]
          : [],
      );
    const catalogs = await this.inspectHarnesses(definitions, this.#installationLifetime.signal);
    // An engine that ends at its start is an "error" there, one that isn't there "unavailable".
    return catalogs.some(({ status }) => status !== "error" && status !== "unavailable");
  }

  async #startHarnessInstall(
    driverKind: HarnessId,
    sink: RunnerMessageSink,
  ): Promise<CommandDecision> {
    if (this.#driverMaintenance.has(driverKind)) {
      return reject("conflict", "This AI engine is already installing or updating", true);
    }
    this.#driverMaintenance.add(driverKind);
    let admitted = false;
    try {
      const resolved = this.#harnesses.driverInstall(driverKind);
      if (!resolved) {
        return reject("conflict", "This AI engine is already installed on this computer", false);
      }
      if (!resolved.plan) {
        return reject(
          "conflict",
          resolved.descriptor.detail ?? "Install this AI engine from its website.",
          false,
          { secrets: this.#safeMessageOptions.secrets },
        );
      }
      const installing: HarnessInstallState = { ...resolved.descriptor, status: "installing" };
      this.#driverInstallOperations.set(driverKind, installing);
      try {
        await this.#publishDriverInstall(driverKind, installing, sink);
      } catch (error) {
        this.#driverInstallOperations.delete(driverKind);
        this.#pendingDriverInstallAdvertisements.set(driverKind, resolved.descriptor);
        throw error;
      }
      const task = this.#performHarnessInstall(
        driverKind,
        resolved.plan,
        resolved.descriptor,
        sink,
      );
      this.#installationTasks.add(task);
      void task.finally(() => this.#installationTasks.delete(task));
      admitted = true;
      return { status: "accepted" };
    } finally {
      if (!admitted) this.#driverMaintenance.delete(driverKind);
    }
  }

  async #performHarnessInstall(
    driverKind: HarnessId,
    plan: EngineInstallPlan,
    previous: HarnessInstallState,
    sink: RunnerMessageSink,
  ): Promise<void> {
    let outcome: HarnessInstallState;
    let notifyEnginesChanged = false;
    try {
      const operation = this.#installationQueues.run(plan.serializationKey, async () => {
        await runEngineMaintenance("install", plan, this.#installationLifetime.signal);
      });
      const failure = await operation.then(
        () => undefined,
        (error: unknown) => ({ error }),
      );
      const affected = await this.#harnesses.invalidateDriver(driverKind);
      for (const harnessInstanceId of affected) {
        this.#pendingHarnessCatalogInvalidations.add(harnessInstanceId);
      }
      if (failure) throw failure.error;
      // Official native installers (Claude Code, Cursor, fx, etc.) place binaries
      // in home-relative directories like ~/.local/bin or ~/.fx/bin that may not
      // have existed when a GUI Runner captured its login-shell PATH.
      const userHome =
        process.platform === "win32" ? plan.environment.USERPROFILE : plan.environment.HOME;
      if (!this.#harnesses.canRunDriver(driverKind) && userHome) {
        const entry = harnessCatalogEntry(driverKind);
        const installDirs = [
          ".local/bin",
          ...(entry && "installDirectories" in entry && entry.installDirectories
            ? entry.installDirectories
            : []),
        ];
        const currentPath = process.env.PATH ?? "";
        const entries = currentPath.split(delimiter).filter(Boolean);
        let added = false;
        for (const relativeDir of new Set(installDirs)) {
          const candidate = join(userHome, relativeDir);
          if (!entries.includes(candidate)) {
            entries.push(candidate);
            added = true;
          }
        }
        if (added) {
          process.env.PATH = entries.join(delimiter);
          await this.#harnesses.invalidateDriver(driverKind);
        }
      }
      // Never claim success if the CLI is still not locatable after the installer
      // exits — otherwise no engine change occurs and the UI stays stuck on "Getting ready…".
      if (!this.#harnesses.canRunDriver(driverKind)) {
        throw new OpensteerError({
          code: "harness_error",
          message:
            "The installer finished, but Opensteer could not find the CLI on PATH. Restart Opensteer or install it manually.",
        });
      }
      const refreshed = await this.#harnesses.driverInstallation(
        driverKind,
        this.#installationLifetime.signal,
        "verify",
      );
      if (!refreshed)
        throw new Error(
          "The installer finished, but Opensteer could not verify the installed CLI version.",
        );
      const { descriptor } = await this.#installationSnapshot(driverKind, refreshed);
      this.#advanceDriverInstallationGeneration(driverKind);
      this.#driverInstallationFacts.set(driverKind, descriptor);
      outcome = {
        ...(previous.manualCommand ? { manualCommand: previous.manualCommand } : {}),
        detail: "Install finished.",
        status: "succeeded",
      };
      this.#logger?.info("AI engine install finished", { driverKind });
      notifyEnginesChanged = true;
    } catch (error) {
      const detail = safeMessage(error, this.#safeMessageOptions).slice(0, 2_000);
      this.#logger?.error("AI engine install failed", { detail, driverKind });
      outcome = {
        ...previous,
        detail,
        status: "failed",
      };
    } finally {
      this.#driverInstallOperations.set(driverKind, outcome!);
      await Promise.allSettled([
        this.#publishDriverInstallOutcome(driverKind, outcome!, sink),
        this.#publishPendingHarnessCatalogInvalidations(sink),
      ]);
      this.#driverMaintenance.delete(driverKind);
      if (notifyEnginesChanged) this.#notifyEnginesChanged();
    }
  }

  /** A received Stop fences answers while its ordered command is still waiting. */
  fenceRequestAnswers(
    runId: RunId,
    interrupt?: Extract<RunnerCommand, { type: "run.interrupt" }>,
  ): void {
    const active = this.#runs.get(runId);
    if (!active) return;
    const context = active.command.context;
    if (
      interrupt &&
      (interrupt.environmentId !== context.environmentId ||
        interrupt.threadId !== context.threadId ||
        (interrupt.bindingGeneration !== undefined &&
          interrupt.bindingGeneration !== context.bindingGeneration))
    )
      return;
    active.requestAnswersRevoked = true;
  }

  /**
   * The Host ended these Runs without them. Each one stops at once and says
   * nothing more: its outcome is durable on the Host already.
   */
  revokeRuns(revocations: readonly { readonly reason: string; readonly runId: RunId }[]): void {
    for (const { reason, runId } of revocations) {
      const settled = this.#settledRuns.get(runId);
      if (settled) {
        this.#settledRuns.delete(runId);
        void this.#discardJournal(settled);
      }
      const active = this.#runs.get(runId);
      if (!active) continue;
      active.revoked = true;
      active.live.close();
      void this.#discardJournal(active);
      this.#endLocalAccess(active);
      active.abort.abort(new Error(reason));
    }
  }

  /**
   * Ends what the engine reaches the Host, the browser and other computers
   * through, and the streams and connections held open on them, now rather
   * than once the engine has stopped. The Host has already ended the authority
   * behind them; this stops the engine working against dead tools.
   */
  #endLocalAccess(active: ActiveRun): void {
    active.localAccessEnded = true;
    if (
      active.interrupted &&
      !active.revoked &&
      active.session?.engineProcess === "shared" &&
      active.session.releaseForReuse
    ) {
      active.credentialProxy?.suspend();
      active.browserCdpRelay?.suspend();
    } else {
      active.credentialProxy?.revoke();
      void active.browserCdpRelay?.close().catch(() => undefined);
    }
    void active.machineAccessRelay?.suspend();
  }

  /**
   * Resolves `executionStopGraceMs` after the Run is stopped, once the Runner
   * has ended the Run's processes itself. An engine that does not wind down in
   * time is not waited on.
   */
  #haltAfterGrace(active: ActiveRun): Promise<void> {
    return new Promise((resolve) => {
      const halt = () => {
        const timer = setTimeout(() => {
          if (active.parked || this.#runs.get(active.command.context.runId) !== active) return;
          active.forcedStop = this.#containment
            .terminate(active.containmentScope)
            .catch(() => "unknown" as const);
          void active.forcedStop.then(() => resolve());
        }, this.#stopGraceMs);
        timer.unref?.();
      };
      if (active.abort.signal.aborted) halt();
      else active.abort.signal.addEventListener("abort", halt, { once: true });
    });
  }

  /**
   * Keeps a Thread closed to new executions until everything its last Run or
   * retired warm engine left behind — Run-scoped processes and any shared
   * engine stop — has settled. Each Thread is held once under one retry loop
   * and one bounded last-resort recovery pass.
   */
  #holdUncontainedThread(
    threadId: ThreadId,
    runId: RunId | null,
    executionId: string,
    engineStopping?: Promise<void>,
    lastResort?: () => Promise<void>,
  ): void {
    this.#logger?.error(
      engineStopping
        ? "A stopped Run's engine stop has not settled yet"
        : "A stopped Run left processes the Runner could not end",
      {
        ...(runId ? { runId } : {}),
        threadId,
      },
    );
    const existing = this.#uncontainedThreads.get(threadId);
    const scopes = existing ? new Set(existing.scopes) : new Set<string>();
    scopes.add(executionId);
    const engineStops = existing
      ? new Set(existing.engineStops)
      : new Set<{
          done: boolean;
          readonly settled: Promise<void>;
          readonly lastResort?: () => Promise<void>;
          retiring?: Promise<boolean> | undefined;
        }>();
    if (engineStopping) {
      const stop: {
        done: boolean;
        settled: Promise<void>;
        readonly lastResort?: () => Promise<void>;
        retiring?: Promise<boolean> | undefined;
      } = {
        done: false,
        settled: Promise.resolve(),
        ...(lastResort ? { lastResort } : {}),
      };
      stop.settled = engineStopping.then(
        () => {
          stop.done = true;
        },
        () => {
          stop.done = true;
        },
      );
      engineStops.add(stop);
    }
    existing?.cancel();
    let checking = false;
    let rechecking: Promise<boolean> | undefined;
    let retry: ReturnType<typeof setInterval> | undefined;
    let lastResortTimer: ReturnType<typeof setTimeout> | undefined;
    const cancel = () => {
      if (retry) {
        clearInterval(retry);
        retry = undefined;
      }
      if (lastResortTimer) {
        clearTimeout(lastResortTimer);
        lastResortTimer = undefined;
      }
    };
    const allEngineStopsDone = () => {
      for (const stop of engineStops) {
        if (!stop.done) return false;
      }
      return true;
    };
    const liftIfProven = (): boolean => {
      if (this.#uncontainedThreads.get(threadId) !== hold)
        return !this.#uncontainedThreads.has(threadId);
      if (!allEngineStopsDone() || scopes.size > 0) return false;
      cancel();
      this.#uncontainedThreads.delete(threadId);
      this.#background.ended(threadId);
      this.#flushUnverifiedRunEnds(threadId);
      return true;
    };
    const ensurePolling = () => {
      if (retry || this.#uncontainedThreads.get(threadId) !== hold) return;
      retry = setInterval(check, this.#uncontainedRetryMs);
      retry.unref?.();
    };
    const recheckScopes = async (deleteProven: boolean): Promise<void> => {
      await Promise.all(
        [...scopes].map(async (scope) => {
          const termination = await this.#containment
            .terminate(scope)
            .catch(() => "unknown" as const);
          if (termination === "proven" && deleteProven && scopes.delete(scope)) {
            await this.#releaseScopedPluginPackages(scope);
          }
        }),
      );
    };
    const runLastResort = (): Promise<boolean> => {
      if (rechecking) return rechecking;
      rechecking = (async () => {
        if (this.#uncontainedThreads.get(threadId) !== hold) {
          return !this.#uncontainedThreads.has(threadId);
        }
        // Scoped last resort: retire ONLY the failing session's shared engine
        // (never adapter-wide) and terminate every recorded Run process scope.
        const pendingStops = [...engineStops].filter((stop) => !stop.done);
        await Promise.all(
          pendingStops.map(async (stop) => {
            if (!stop.lastResort) return;
            if (!stop.retiring) {
              const attempt = stop.lastResort().then(
                () => {
                  stop.done = true;
                  check();
                  return true;
                },
                () => {
                  if (stop.retiring === attempt) stop.retiring = undefined;
                  return false;
                },
              );
              stop.retiring = attempt;
            }
            await settleBy(stop.retiring, Date.now() + this.#sharedEngineSettleMs);
          }),
        );
        await recheckScopes(allEngineStopsDone());
        if (liftIfProven()) return true;
        if (allEngineStopsDone() && scopes.size > 0) ensurePolling();
        return false;
      })().finally(() => {
        rechecking = undefined;
      });
      return rechecking;
    };
    const hold = {
      scopes,
      engineStops,
      cancel,
      runLastResort,
    };
    this.#uncontainedThreads.set(threadId, hold);
    // A shared engine still stopping is the rest of what must be proven; its
    // stop settling is the late evidence, looked at as soon as it arrives.
    // Do not start the containment retry interval while an engine stop is
    // still pending, so an unproven hold that never settles leaks no timer.
    const check = () => {
      if (checking || this.#uncontainedThreads.get(threadId) !== hold) return;
      if (!allEngineStopsDone()) return;
      checking = true;
      void recheckScopes(true).finally(() => {
        checking = false;
        if (this.#uncontainedThreads.get(threadId) !== hold) return;
        if (!allEngineStopsDone()) return;
        if (!liftIfProven()) ensurePolling();
      });
    };
    if (allEngineStopsDone()) {
      ensurePolling();
    } else {
      for (const stop of hold.engineStops) {
        if (!stop.done) {
          void stop.settled.then(check);
          if (stop.retiring) {
            void stop.retiring.then((ok) => {
              if (ok) check();
            });
          }
        }
      }
    }
    if ([...hold.engineStops].some((stop) => !stop.done && stop.lastResort) || scopes.size > 0) {
      lastResortTimer = setTimeout(() => {
        lastResortTimer = undefined;
        void runLastResort();
      }, this.#unprovenLastResortMs);
      lastResortTimer.unref?.();
    }
  }

  /**
   * Re-runs the Runner's scoped last resort and containment check for a held
   * Thread on demand ("Check again"). Never unlocks without proof.
   */
  async recheckThreadStop(threadId: ThreadId): Promise<{ readonly proven: boolean }> {
    if (this.#threads.has(threadId)) return { proven: false };
    const hold = this.#uncontainedThreads.get(threadId);
    if (hold) {
      const proven = await hold.runLastResort();
      return { proven };
    }
    let matchedUnverified = false;
    let stillUnproven = false;
    for (const [key, pending] of this.#unverifiedRunEnds.entries()) {
      if (pending.report.event.threadId !== threadId) continue;
      matchedUnverified = true;
      if (pending.engineStopped?.done === false) {
        stillUnproven = true;
        continue;
      }
      const proof = await this.#containment.terminate(pending.scope).catch(() => "unknown");
      if (proof !== "proven") {
        stillUnproven = true;
        continue;
      }
      this.#confirmRunEnd(key, pending, this.#connection);
    }
    if (matchedUnverified) return { proven: !stillUnproven };
    // A Runner whose in-memory maps hold no record of the attempt has no evidence
    // about it unless this Runner's own startup reap verified earlier boots are gone.
    return { proven: this.#earlierBootsContained };
  }

  #stopReceipt(
    {
      runId,
      threadId,
      bindingGeneration,
    }: { runId: RunId; threadId: ThreadId; bindingGeneration: number },
    ordinal: number,
  ): UnverifiedRunEnd["report"] {
    return {
      type: "runner.event",
      event: PendingAgentEventV2Schema.parse({
        type: "run.interrupted",
        data: { status: "interrupted" },
        runId,
        threadId,
        bindingGeneration,
        environmentId: this.#environmentId,
        ordinal,
        emittedAt: new Date().toISOString(),
      }),
    };
  }

  #flushUnverifiedRunEnds(threadId: ThreadId): void {
    for (const [key, pending] of this.#unverifiedRunEnds.entries()) {
      if (pending.report.event.threadId !== threadId) continue;
      this.#confirmRunEnd(key, pending, this.#connection);
    }
  }

  #confirmRunEnd(key: string, pending: UnverifiedRunEnd, sink: RunnerMessageSink | null): void {
    this.#unverifiedRunEnds.delete(key);
    if (pending.journalUndeliverable) {
      // Recovery can request proof through the Stop command even when event ordinals are missing.
      this.#endedAttempts.set(key, "ended");
      return;
    }
    const report = {
      ...pending.report,
      event: { ...pending.report.event, emittedAt: new Date().toISOString() },
    };
    this.#rememberEndReceipt(report);
    this.#sendRunEndReceipt(report, sink);
  }

  acknowledgeBackgroundReport(id: string): void {
    this.#background.acknowledge(id);
  }

  readBackgroundWork(threadId: ThreadId) {
    return this.#background.read(threadId);
  }

  /** Ends one service `threadId` set up. The list the Home gets next says whether it did. */
  async stopKeptService(threadId: ThreadId, name: string): Promise<void> {
    await this.#keptUnits?.stop(threadId, name);
  }

  /** Ends the engine `threadId` keeps, when what it had running in list `through` still runs. */
  async stopBackgroundWork(threadId: ThreadId, through: number): Promise<void> {
    const end = () =>
      this.#background.stop(threadId, through) ? this.#warm.end(threadId) : Promise.resolve();
    // A Run on its way out is about to leave its engine here, or to end it. Otherwise the engine
    // is out of the pool before this returns, so a Run sent next cannot take it.
    const runId = this.#threads.get(threadId);
    const ending = runId && this.#runs.get(runId)?.task;
    await (ending ? ending.then(end) : end());
  }

  /**
   * Ends an engine session and every Run-scoped process under `scope`,
   * answering proven or not proven on evidence:
   * - for a shared engine: the session's stop settled and its Run-scoped processes are gone;
   * - for a dedicated engine: any open in flight settled, its session stopped, and its process scope is gone.
   * Used by every path: Stop, Run end, warm retire, pool eviction and warm-key change.
   */
  async #endEngineSession(input: {
    readonly scope: string;
    readonly session?: HarnessSession | undefined;
    readonly opening?: Promise<HarnessSession> | undefined;
    readonly sharedEngineProcess?: boolean | undefined;
    readonly abortLifetime?: (() => void) | undefined;
  }): Promise<EngineSessionEndResult> {
    let asked: Promise<void> | undefined;
    let askedSettledBeforeContainment = false;
    let termination = await this.#containment
      .terminate(input.scope, async () => {
        input.abortLifetime?.();
        asked = input.session ? stopEvidence(input.session) : undefined;
        if (asked) {
          askedSettledBeforeContainment =
            (await settleBy(asked, Date.now() + this.#stopGraceMs)) !== boundPassed;
        }
      })
      .catch(() => "unknown" as const);
    const settled = await this.#settleEngineStop(
      input.session,
      input.opening,
      asked,
      input.sharedEngineProcess === true,
      askedSettledBeforeContainment,
    );
    if (settled?.recheckContainment) {
      termination = await this.#containment.terminate(input.scope).catch(() => "unknown" as const);
    }
    const pending = settled?.stopping;
    if (termination === "proven" && !pending) {
      return { proven: true, termination: "proven" };
    }
    return {
      proven: false,
      termination: pending || termination === "proven" ? "unknown" : termination,
      ...(pending ? { engineStopping: pending } : {}),
      ...(settled?.lastResort ? { lastResort: settled.lastResort } : {}),
    };
  }

  /**
   * Waits, within the bound, for an open in flight (dedicated or shared) or a
   * shared-engine session stop to settle. Returns `stopping` when the bound
   * passes, or `recheckContainment` when an open settled after the initial
   * containment pass so `#endEngineSession` looks for leftover processes again.
   */
  async #settleEngineStop(
    session: HarnessSession | undefined,
    opening: Promise<HarnessSession> | undefined,
    asked: Promise<void> | undefined,
    sharedEngine = false,
    askedSettledBeforeContainment = false,
  ): Promise<
    | {
        readonly stopping: Promise<void>;
        readonly lastResort?: (() => Promise<void>) | undefined;
        readonly recheckContainment?: false;
      }
    | {
        readonly stopping?: undefined;
        readonly lastResort?: undefined;
        readonly recheckContainment: true;
      }
    | undefined
  > {
    const deadline = Date.now() + this.#sharedEngineSettleMs;
    const retireFor = (target: HarnessSession): (() => Promise<void>) | undefined =>
      target.engineProcess === "shared" && target.retireEngine
        ? () =>
            target.retireEngine!(
              "Stopping could not be confirmed in time, so this session's shared engine was ended",
            )
        : undefined;
    let current = session;
    if (!current && opening) {
      const opened = await settleBy(
        opening.then(
          (value) => ({ ok: true as const, session: value }),
          (error: unknown) => ({ ok: false as const, error }),
        ),
        deadline,
      );
      if (opened === boundPassed) {
        let lateLastResort: (() => Promise<void>) | undefined;
        return {
          stopping: opening.then(
            (late) => {
              if (late.engineProcess === "shared") {
                lateLastResort = retireFor(late);
                return stopEvidence(late);
              }
              // A dedicated engine's own Run-scoped process tree is the entire
              // engine: once its late open settles, give session.stop() the
              // Run's stop grace bound from this moment and then let the
              // existing scope poll terminate and verify the scope whether or
              // not stop() ever settles.
              const lateStop = stopEvidence(late);
              lateStop.catch(() => undefined);
              return settleBy(lateStop, Date.now() + this.#stopGraceMs).then(() => undefined);
            },
            (error: unknown) => {
              if (error instanceof HarnessStopUnprovenError && error.retireEngine) {
                const retire = error.retireEngine;
                lateLastResort = () =>
                  retire(
                    "A shared-engine session failed to open cleanly during stop, so its engine was ended",
                  );
              }
              return !sharedEngine && !(error instanceof HarnessStopUnprovenError)
                ? undefined
                : isOpenStopProven(error)
                  ? undefined
                  : retireOpenFailureOrNever(
                      error,
                      "A shared-engine session failed to open cleanly during stop, so its engine was ended",
                    );
            },
          ),
          lastResort: async () => {
            if (!lateLastResort) throw new Error("Engine open has not yielded a scoped engine");
            await lateLastResort();
          },
        };
      }
      if (!opened.ok) {
        if (!sharedEngine && !(opened.error instanceof HarnessStopUnprovenError)) {
          return { recheckContainment: true };
        }
        if (isOpenStopProven(opened.error)) return { recheckContainment: true };
        const retire =
          opened.error instanceof HarnessStopUnprovenError ? opened.error.retireEngine : undefined;
        const stopping = retireOpenFailureOrNever(
          opened.error,
          "A shared-engine session failed to open cleanly during stop, so its engine was ended",
        );
        return (await settleBy(stopping, deadline)) === boundPassed
          ? {
              stopping,
              ...(retire
                ? {
                    lastResort: () =>
                      retire(
                        "A shared-engine session failed to open cleanly during stop, so its engine was ended",
                      ),
                  }
                : {}),
            }
          : { recheckContainment: true };
      }
      current = opened.session;
      // A session that opened after its Run was stopped is stopped like any other,
      // and containment is checked again after it stops.
      const stopping = stopEvidence(current);
      if (current.engineProcess !== "shared") {
        stopping.catch(() => undefined);
        await settleBy(stopping, Math.min(deadline, Date.now() + this.#stopGraceMs));
        return { recheckContainment: true };
      }
      return (await settleBy(stopping, deadline)) === boundPassed
        ? { stopping, lastResort: retireFor(current) }
        : { recheckContainment: true };
    }
    if (!current || current.engineProcess !== "shared") return undefined;
    const stopping = asked ?? stopEvidence(current);
    return (await settleBy(stopping, deadline)) === boundPassed
      ? { stopping, lastResort: retireFor(current) }
      : askedSettledBeforeContainment
        ? undefined
        : { recheckContainment: true };
  }

  /**
   * Every Run this Runner holds, for the attach message that opens each new
   * connection: executing Runs and ended ones with unacknowledged events.
   */
  attachInventory(): Extract<
    RunnerOperationalReport,
    { readonly type: "runner.executions.attach" }
  >["executions"] {
    this.#attachRequestedAt = this.#executionNow();
    const executions = [...this.#runs.values(), ...this.#settledRuns.values()]
      .filter(({ journal }) => !journal.discarded)
      .map(({ command: { context }, journal }) => ({
        bindingGeneration: context.bindingGeneration,
        environmentId: context.environmentId,
        nextOrdinal: journal.events.nextOrdinal,
        runId: context.runId,
        terminal: journal.terminal !== null,
        threadId: context.threadId,
      }));
    return executions;
  }

  /**
   * Every firing this Runner holds (active or settled awaiting ack), announced
   * on attach so the Host can reattach running firings across disconnects/restarts (T12).
   */
  attachFiringInventory(): NonNullable<
    Extract<RunnerOperationalReport, { readonly type: "runner.executions.attach" }>["firings"]
  > {
    const firings: NonNullable<
      Extract<RunnerOperationalReport, { readonly type: "runner.executions.attach" }>["firings"]
    > = [];
    for (const active of this.#triggerPrograms.values()) {
      firings.push({
        environmentId: active.command.environmentId,
        executionGeneration: active.command.context.executionGeneration,
        occurrenceId: active.command.context.occurrenceId,
        terminal: false,
      });
    }
    for (const report of this.#endedAttempts.values()) {
      if (typeof report === "string" || report.type !== "runner.trigger-result") continue;
      if (this.#triggerPrograms.has(report.output.occurrenceId)) continue;
      firings.push({
        environmentId: report.environmentId,
        executionGeneration: report.executionGeneration,
        occurrenceId: report.output.occurrenceId,
        terminal: true,
      });
    }
    return firings;
  }

  /**
   * Applies the Host's answer to the attach message and resumes reporting on
   * this connection. An attached Run replays what the Host has not committed,
   * from `nextOrdinal`, then states its streams again; a revoked one stops.
   */
  async attach(
    answer: Extract<HostToRunnerMessage, { readonly type: "host.executions.attached" }>,
    sink: RunnerMessageSink,
  ): Promise<void> {
    if (this.#connection !== sink) this.#replayBudget = undefined;
    this.#connection = sink;
    this.#background.replay();
    if (this.#hostServicesOf) this.#keptUnits?.replay();
    if (!this.#engineCheckTimer) {
      this.#ensureInstallDirectoriesOnPath();
      this.#engineCheckTimer = setInterval(() => {
        if (!this.#connection || this.#draining) return;
        this.#ensureInstallDirectoriesOnPath();
        this.#credentialWatcher?.syncWatchers();
        this.#refreshModelMetadata();
        void this.#recheckExternalDriverAvailability();
        for (const { kind } of this.#harnesses.listDrivers())
          this.#refreshDriverInstallation(kind, undefined, true);
      }, 30 * 60_000);
      this.#engineCheckTimer.unref?.();
    }
    if (!this.#credentialWatcher && process.env.VITEST !== "true") {
      this.#credentialWatcher = new AmbientCredentialWatcher({
        onChanged: (driverKind, kind) => {
          void this.#invalidateAmbientDriver(driverKind, kind);
        },
      });
    }
    const answered = new Set<RunId>();
    const revoked: { readonly reason: string; readonly runId: RunId }[] = [];
    const resumed: { readonly active: ActiveRun; readonly nextOrdinal: number }[] = [];
    const deadline =
      (this.#attachRequestedAt ?? this.#executionNow()) + leaseLeadMs(answer.leaseMs);
    for (const result of answer.results) {
      answered.add(result.runId);
      const active = this.#runs.get(result.runId) ?? this.#settledRuns.get(result.runId);
      if (!active || active.journal.discarded) continue;
      if (result.status === "revoked") {
        revoked.push({ reason: result.reason, runId: result.runId });
        continue;
      }
      this.#grantLease(active, deadline);
      this.#stopJournalDelivery(active);
      resumed.push({ active, nextOrdinal: result.nextOrdinal });
    }
    // A Run the Host did not answer for is one it does not hold.
    for (const active of [...this.#runs.values(), ...this.#settledRuns.values()]) {
      const runId = active.command.context.runId;
      if (!active.journal.discarded && !answered.has(runId))
        revoked.push({ reason: "The Host does not hold this Run", runId });
    }
    if (revoked.length > 0) this.revokeRuns(revoked);
    if (answer.firingResults !== undefined) {
      const firingAnswers = new Map(
        answer.firingResults.map((result) => [result.occurrenceId, result]),
      );
      for (const active of this.#triggerPrograms.values()) {
        const result = firingAnswers.get(active.command.context.occurrenceId);
        if (!result || result.status === "revoked") {
          active.abort.abort(
            new Error(result?.reason ?? "The Host does not hold this automation firing"),
          );
        } else {
          active.sink = sink;
        }
      }
      for (const [key, report] of this.#endedAttempts) {
        if (typeof report === "string" || report.type !== "runner.trigger-result") continue;
        const result = firingAnswers.get(report.output.occurrenceId);
        if (result?.status === "revoked") this.#endedAttempts.delete(key);
      }
    }
    // Journal I/O stays in Run order without holding the connection's command queue.
    for (const { active, nextOrdinal } of resumed) {
      const { journal } = active;
      const current = () => this.#connection === sink && !journal.discarded;
      const supportsRetry = this.#hostSupportsRunRetry;
      const supportsMessagePhase = this.#hostSupportsMessagePhase;
      void journal.queue
        .run(async () => {
          if (!current()) return;
          await this.#acknowledgeJournal(active, nextOrdinal - 1);
          // Older Hosts need the unacknowledged suffix rebased before replay.
          while (current() && (!supportsRetry || !supportsMessagePhase)) {
            try {
              if (!supportsRetry) await journal.events.stripRetries();
              if (!supportsMessagePhase) await journal.events.stripMessagePhases();
              this.#alignRunEndReceipt(active);
              break;
            } catch (error) {
              if (!(error instanceof RunJournalError)) throw error;
              this.#recordJournalReadFailure(active, journal.events.firstOrdinal, error);
            }
          }
          if (!current()) return;
          const { runId, firstOrdinal = 0 } = active.command.context;
          if (nextOrdinal > firstOrdinal) journal.runWorking = null;
          this.#startJournalDelivery(active, sink);
          this.#releaseIfSettled(active);
          void this.#pumpJournal(active);
          if (this.#runs.get(runId) === active) active.live.resynchronize();
        })
        .catch((error: unknown) => this.#logJournalError(active, error));
    }
    void this.#replayConnectionReports(sink).catch((error: unknown) => {
      this.#logger?.error("Runner could not replay connection reports", {
        error: safeMessage(error, this.#safeMessageOptions),
      });
    });
  }

  async #replayConnectionReports(sink: RunnerMessageSink): Promise<void> {
    for (const [driverKind, pending] of this.#pendingDriverInstallationAdvertisements) {
      if (this.#connection !== sink) return;
      const { installation, generation } = pending;
      if (
        generation !== undefined &&
        (this.#driverInstallationGenerations.get(driverKind) ?? 0) !== generation
      ) {
        if (this.#pendingDriverInstallationAdvertisements.get(driverKind) === pending) {
          this.#pendingDriverInstallationAdvertisements.delete(driverKind);
        }
        continue;
      }
      const operation = this.#driverInstallationOperations.get(driverKind);
      if (operation === installation && installation.update !== "updating") {
        await this.#publishDriverInstallationOutcome(driverKind, installation, sink);
      } else {
        await this.#publishDriverInstallation(driverKind, installation, sink, generation);
      }
    }
    for (const [driverKind, install] of this.#pendingDriverInstallAdvertisements) {
      if (this.#connection !== sink) return;
      const operation = this.#driverInstallOperations.get(driverKind);
      if (
        operation === install &&
        (install.status === "failed" || install.status === "succeeded")
      ) {
        await this.#publishDriverInstallOutcome(driverKind, install, sink);
      } else {
        await this.#publishDriverInstall(driverKind, install, sink);
      }
    }
    if (this.#connection !== sink) return;
    await this.#publishPendingHarnessCatalogInvalidations(sink);
    if (this.#connection !== sink) return;
    for (const report of this.#endedAttempts.values()) {
      if (typeof report === "string") continue;
      if (report.type === "runner.event") this.#sendRunEndReceipt(report, sink);
      else void sink.send(report).catch(() => undefined);
    }
  }
  #rememberEndReceipt(report: ExecutionEndReport): void {
    let key: string;
    switch (report.type) {
      case "runner.event":
        key = `${report.event.runId}:${report.event.bindingGeneration}`;
        break;
      case "runner.trigger-result":
        key = `${report.output.occurrenceId}:${report.executionGeneration}`;
        break;
      case "runner.watch-status":
        key = `${report.activationId}:${report.executionGeneration}`;
        break;
    }
    this.#endedAttempts.set(key, report);
  }

  /** The later stop confirmation follows the unproven end at its current ordinal. */
  #alignRunEndReceipt(active: ActiveRun): void {
    const {
      journal,
      command: { context },
    } = active;
    if (!journal.terminal) return;
    const key = `${context.runId}:${context.bindingGeneration}`;
    const pending = this.#unverifiedRunEnds.get(key);
    const recorded = this.#endedAttempts.get(key);
    const report =
      pending?.report ??
      (typeof recorded === "object" && recorded.type === "runner.event" ? recorded : undefined);
    if (!report || report.event.ordinal === journal.events.nextOrdinal) return;
    const rebased = { ...report, event: { ...report.event, ordinal: journal.events.nextOrdinal } };
    if (pending) this.#unverifiedRunEnds.set(key, { ...pending, report: rebased });
    else this.#endedAttempts.set(key, rebased);
  }

  #sendRunEndReceipt(
    report: Extract<ExecutionEndReport, { type: "runner.event" }>,
    sink: RunnerMessageSink | null,
  ): void {
    if (!sink || this.#connection !== sink) return;
    const { runId, bindingGeneration } = report.event;
    const active = this.#runs.get(runId) ?? this.#settledRuns.get(runId);
    if (active?.command.context.bindingGeneration !== bindingGeneration) {
      void sink.send(report).catch(() => undefined);
      return;
    }
    // The journal pump sends this receipt after the unproven end it confirms.
    void this.#pumpJournal(active);
  }

  async #deliverRunEndReceipt(active: ActiveRun, delivery: RunDelivery): Promise<void> {
    const { runId, bindingGeneration } = active.command.context;
    const report = this.#endedAttempts.get(`${runId}:${bindingGeneration}`);
    if (typeof report !== "object" || report.type !== "runner.event") return;
    if (delivery.stopReceiptSent === report.event) return;
    delivery.stopReceiptSent = report.event;
    await delivery.connection.send(report, { waitForDelivery: true });
  }

  /** The Runs whose live text somebody reads; null while the Host has not said, for all of them. */
  setLiveReaders(runIds: ReadonlySet<RunId> | null): void {
    this.#liveReaders = runIds;
    for (const [runId, active] of this.#runs) {
      const read = this.#liveRead(runId);
      active.live.setRead(read);
      if (read) void this.#releaseHeld(active);
    }
  }

  /**
   * This computer is about to sleep or its Runner to stop: what is held of every Run goes to the
   * Home first. A Home that is slow to take it holds nobody up.
   */
  async reportHeld(): Promise<void> {
    await settlesWithin(
      [...this.#runs.values()].map((active) => this.#releaseHeld(active)),
      heldReportMs,
    );
  }

  /** Records what was kept back while nobody read the Run, or of it only what `take` names. */
  async #releaseHeld(
    active: ActiveRun,
    take: (held: HeldForReaders) => readonly RecordedEvent[] = (held) => held.release(),
  ): Promise<void> {
    const { journal } = active;
    try {
      await journal.queue.run(async () => {
        if (journal.discarded || journal.terminal) return;
        for (const { event, at } of take(journal.held)) await this.#recordEvent(active, event, at);
      });
    } catch (error) {
      this.#logJournalError(active, error);
    }
    await this.#pumpJournal(active);
  }

  #liveRead(runId: RunId): boolean {
    return this.#liveReaders?.has(runId) ?? true;
  }

  resynchronizeLive(runId: RunId): void {
    this.#runs.get(runId)?.live.resynchronize();
  }

  /** Forgets what the Host has committed; nothing acknowledged is replayed again. */
  acknowledge(
    acks: Extract<HostToRunnerMessage, { readonly type: "host.executions.acked" }>["acks"],
    firingAcks?: Extract<
      HostToRunnerMessage,
      { readonly type: "host.executions.acked" }
    >["firingAcks"],
  ): void {
    for (const ack of acks) {
      for (const [key, report] of this.#endedAttempts) {
        if (
          typeof report !== "string" &&
          report.type === "runner.event" &&
          report.event.runId === ack.runId &&
          report.event.ordinal <= ack.throughOrdinal
        ) {
          this.#endedAttempts.set(key, "ended");
        }
      }
      const active = this.#runs.get(ack.runId) ?? this.#settledRuns.get(ack.runId);
      if (!active) continue;
      const { journal } = active;
      void journal.queue
        .run(async () => {
          try {
            await this.#acknowledgeJournal(active, ack.throughOrdinal);
          } finally {
            const { delivery } = journal;
            if (delivery) {
              for (const [ordinal, bytes] of delivery.unacked) {
                if (ordinal >= journal.events.firstOrdinal) break;
                this.#releaseReplayCredit(delivery, ordinal, bytes);
              }
            }
            if (ack.sessionBound) journal.sessionBound = null;
            this.#releaseIfSettled(active);
            this.#checkJournalDrains();
          }
        })
        .catch((error: unknown) => this.#logJournalError(active, error))
        .then(() => void this.#pumpJournal(active));
    }
    for (const ack of firingAcks ?? []) {
      this.#endedAttempts.delete(`${ack.occurrenceId}:${ack.executionGeneration}`);
    }
  }

  async #acknowledgeJournal(active: ActiveRun, throughOrdinal: number): Promise<void> {
    const { journal } = active;
    while (!journal.discarded) {
      try {
        const compactionError = await journal.events.acknowledge(throughOrdinal);
        if (compactionError) this.#logJournalError(active, compactionError);
        if (journal.readFailure && journal.readFailure.ordinal < journal.events.firstOrdinal)
          delete journal.readFailure;
        return;
      } catch (error) {
        if (!(error instanceof RunJournalError)) throw error;
        this.#recordJournalReadFailure(active, journal.events.firstOrdinal, error);
      }
    }
  }

  /** Extends the named Runs' leases from the heartbeat the Host renewed them on. */
  renewLeases(
    renewal: Extract<HostToRunnerMessage, { readonly type: "host.executions.renewed" }>,
  ): void {
    const deadline = Date.parse(renewal.heartbeatSentAt) + leaseLeadMs(renewal.leaseMs);
    for (const runId of renewal.runIds) {
      const active = this.#runs.get(runId) ?? this.#settledRuns.get(runId);
      if (active) this.#grantLease(active, deadline);
    }
  }

  /**
   * Applies a lease the Host granted, measured from a moment this Runner chose
   * before the grant. It replaces the deadline taken at admission, which no
   * grant was measured from, and otherwise only ever extends the lease.
   */
  #grantLease(active: ActiveRun, deadline: number): void {
    if (active.journal.discarded) return;
    active.leaseDeadline = active.leaseCorrelated
      ? Math.max(active.leaseDeadline, deadline)
      : deadline;
    active.leaseCorrelated = true;
    active.leaseGrant.resolve();
  }

  #startJournalDelivery(active: ActiveRun, connection: RunnerMessageSink): void {
    active.journal.delivery = {
      connection,
      replayBudget: (this.#replayBudget ??= new RunReplayBudget(
        this.#maxConnectionInFlightEvents,
        this.#maxConnectionInFlightBytes,
      )),
      live: [],
      runWorkingSent: false,
      sentThrough: active.journal.events.firstOrdinal - 1,
      sessionBoundSent: false,
      unacked: new Map(),
      unackedBytes: 0,
    };
  }

  #stopJournalDelivery(active: ActiveRun): void {
    const { delivery } = active.journal;
    delete active.journal.delivery;
    if (delivery) {
      clearTimeout(delivery.readRetry);
      delivery.replayBudget.cancel(delivery);
      for (const [ordinal, bytes] of delivery.unacked) {
        // A frame already queued on the socket keeps its credit until the write settles.
        if (ordinal !== delivery.writingOrdinal)
          this.#releaseReplayCredit(delivery, ordinal, bytes);
      }
      for (const item of delivery.live.splice(0)) item.done();
    }
  }

  #releaseReplayCredit(delivery: RunDelivery, ordinal: number, bytes: number): void {
    if (!delivery.unacked.delete(ordinal)) return;
    delivery.unackedBytes -= bytes;
    delivery.replayBudget.release(bytes);
  }

  #queueLive(active: ActiveRun, batches: readonly (readonly LiveItem[])[]): Promise<void> {
    const { journal } = active;
    const delivery = journal.delivery;
    if (
      batches.length === 0 ||
      !delivery ||
      delivery.connection !== this.#connection ||
      delivery.failed
    ) {
      return Promise.resolve();
    }
    const { context } = active.command;
    const assistantMessageId = active.assistantMessageId;
    const done = Promise.withResolvers<void>();
    delivery.live.push({
      beforeOrdinal: journal.events.nextOrdinal,
      done: done.resolve,
      send: async () => {
        for (const batch of batches) {
          // A new connection may be to an older Home with a strict live schema.
          const items = this.#hostSupportsRunPlacement
            ? batch
            : batch.filter((item) => item.stream !== "placement");
          if (!items.length) continue;
          if (journal.delivery !== delivery || this.#connection !== delivery.connection) return;
          const report: RunnerOperationalReport = {
            bindingGeneration: context.bindingGeneration,
            environmentId: context.environmentId,
            progress: { items: [...items], runId: context.runId, threadId: context.threadId },
            ...(assistantMessageId ? { assistantMessageId } : {}),
            type: "runner.live",
          };
          const bytes = Buffer.byteLength(JSON.stringify(report), "utf8");
          const reserved = delivery.replayBudget.reserve(delivery, bytes);
          if (reserved !== true && !(await reserved)) return;
          try {
            if (journal.delivery !== delivery || this.#connection !== delivery.connection) return;
            await delivery.connection.send(report, { waitForDelivery: true });
          } finally {
            delivery.replayBudget.release(bytes);
          }
        }
      },
    });
    void this.#pumpJournal(active);
    return done.promise;
  }

  /** One pump per connection per Run. The journal queue is free during socket writes. */
  #pumpJournal(active: ActiveRun): Promise<void> {
    const { journal } = active;
    const delivery = journal.delivery;
    if (
      !delivery ||
      delivery.connection !== this.#connection ||
      delivery.failed ||
      delivery.readRetry
    ) {
      return Promise.resolve();
    }
    if (delivery.sending) return delivery.sending;
    const current = () => journal.delivery === delivery && this.#connection === delivery.connection;
    delivery.sending = Promise.resolve().then(async () => {
      try {
        while (current()) {
          if (journal.sessionBound && !delivery.sessionBoundSent) {
            await delivery.connection.send(journal.sessionBound, { waitForDelivery: true });
            delivery.sessionBoundSent = true;
            continue;
          }
          if (
            journal.runWorking &&
            !delivery.runWorkingSent &&
            this.#hostSupportsRunWorking &&
            !journal.terminal
          ) {
            await delivery.connection.send(journal.runWorking, { waitForDelivery: true });
            delivery.runWorkingSent = true;
            continue;
          }
          const ordinal = Math.max(delivery.sentThrough + 1, journal.events.firstOrdinal);
          const live = delivery.live[0];
          if (live && live.beforeOrdinal <= ordinal) {
            try {
              await live.send();
            } finally {
              delivery.live.shift();
              live.done();
            }
            continue;
          }
          if (ordinal >= journal.events.nextOrdinal) {
            if (journal.terminal) await this.#deliverRunEndReceipt(active, delivery);
            return;
          }
          if (
            delivery.unacked.size >= this.#maxInFlightUnackedEvents ||
            delivery.unackedBytes >= this.#maxInFlightUnackedBytes
          )
            return;
          let loaded: { readonly event: PendingAgentEvent; readonly bytes: number } | undefined;
          try {
            loaded = await journal.queue.run(() => journal.events.getWithBytes(ordinal));
          } catch (error) {
            if (!(error instanceof RunJournalError)) throw error;
            if (current() && this.#recordJournalReadFailure(active, ordinal, error)) {
              delivery.readRetry = setTimeout(() => {
                delete delivery.readRetry;
                if (current()) void this.#pumpJournal(active);
              }, journalReadRetryMs);
              delivery.readRetry.unref();
            }
            return;
          }
          if (!current()) return;
          delete journal.readFailure;
          if (
            !loaded ||
            ordinal < journal.events.firstOrdinal ||
            (delivery.live[0] && delivery.live[0].beforeOrdinal <= ordinal)
          )
            continue;
          const report = { event: loaded.event, type: "runner.event" } as const;
          const bytes = loaded.bytes + runnerEventEnvelopeOverheadBytes;
          // One event can exceed a configured byte window and still needs to make progress.
          if (
            delivery.unackedBytes > 0 &&
            delivery.unackedBytes + bytes > this.#maxInFlightUnackedBytes
          )
            return;
          const reserved = delivery.replayBudget.reserve(delivery, bytes);
          if (reserved !== true && !(await reserved)) return;
          if (
            !current() ||
            ordinal < journal.events.firstOrdinal ||
            (delivery.live[0] && delivery.live[0].beforeOrdinal <= ordinal)
          ) {
            delivery.replayBudget.release(bytes);
            continue;
          }
          delivery.unacked.set(ordinal, bytes);
          delivery.unackedBytes += bytes;
          delivery.writingOrdinal = ordinal;
          try {
            await delivery.connection.send(report, { waitForDelivery: true });
            delivery.sentThrough = ordinal;
          } catch (error) {
            this.#releaseReplayCredit(delivery, ordinal, bytes);
            throw error;
          } finally {
            delete delivery.writingOrdinal;
            if (!current()) this.#releaseReplayCredit(delivery, ordinal, bytes);
          }
        }
      } catch {
        // The next connection starts from what the Host says it committed.
        if (current()) {
          delivery.failed = true;
          for (const item of delivery.live.splice(0)) item.done();
          this.#checkJournalDrains();
        }
      } finally {
        delete delivery.sending;
      }
    });
    return delivery.sending;
  }

  /** Keeps retries on the current prefix, even across reconnects. */
  #recordJournalReadFailure(active: ActiveRun, ordinal: number, error: RunJournalError): boolean {
    const { journal } = active;
    if (journal.discarded) return false;
    this.#logJournalError(active, error);
    const previous = journal.readFailure;
    const attempts = previous?.ordinal === ordinal ? previous.attempts + 1 : 1;
    journal.readFailure = { ordinal, attempts };
    if (attempts < maxJournalReadFailures) return true;

    active.journalError = error;
    // Stop advertising this Run before aborting it. Containment may still be settling.
    void this.#discardJournal(active);
    this.#endLocalAccess(active);
    active.abort.abort(error);
    const { runId, bindingGeneration } = active.command.context;
    const key = `${runId}:${bindingGeneration}`;
    const unverified = this.#unverifiedRunEnds.get(key);
    if (unverified) this.#unverifiedRunEnds.set(key, { ...unverified, journalUndeliverable: true });
    if (typeof this.#endedAttempts.get(key) === "object") this.#endedAttempts.set(key, "ended");
    this.#settledRuns.delete(runId);
    return false;
  }

  #logJournalError(active: ActiveRun, error: unknown): void {
    this.#logger?.error("Run event journal I/O failed", {
      error: this.#safeRunError(active, error),
      runId: active.command.context.runId,
    });
  }

  #discardJournal(active: ActiveRun): Promise<void> {
    const { journal } = active;
    journal.discarded = true;
    this.#stopJournalDelivery(active);
    this.#checkJournalDrains();
    const cleanup = journal.queue
      .run(() => journal.events.dispose())
      .catch((error: unknown) => this.#logJournalError(active, error))
      .finally(() => this.#journalCleanups.delete(cleanup));
    this.#journalCleanups.add(cleanup);
    return cleanup;
  }

  #releaseIfSettled(active: ActiveRun): void {
    const runId = active.command.context.runId;
    if (this.#settledRuns.get(runId) === active && journalSettled(active.journal)) {
      this.#settledRuns.delete(runId);
      const delivery = active.journal.delivery;
      if (delivery && delivery.connection === this.#connection && !delivery.failed) {
        void this.#deliverRunEndReceipt(active, delivery).catch(() => undefined);
      }
      this.#stopJournalDelivery(active);
    }
  }

  #watchLeases(): void {
    if (this.#stopLeaseWatchdog) return;
    const clock = this.#executionClock;
    if (!clock) {
      const timer = setInterval(() => this.#enforceLeases(), 1_000);
      timer.unref?.();
      this.#stopLeaseWatchdog = () => clearInterval(timer);
      return;
    }
    let cancel: () => void = () => undefined;
    const tick = () => {
      this.#enforceLeases();
      if (this.#stopLeaseWatchdog) cancel = clock.schedule(tick, 1_000);
    };
    this.#stopLeaseWatchdog = () => cancel();
    cancel = clock.schedule(tick, 1_000);
  }

  /**
   * A Run whose lease ran out without a renewal stops here, whatever the Host
   * can or cannot tell it: the Host classifies the lost execution, and acting past that
   * point would be acting without its authority.
   */
  #enforceLeases(): void {
    const now = this.#executionNow();
    for (const active of this.#runs.values()) {
      if (active.leaseDeadline > now || active.abort.signal.aborted) continue;
      this.#endLocalAccess(active);
      active.interruptionCause = "lease-lost";
      active.abort.abort(new Error("The Run's execution lease ran out without the Host"));
    }
    let settledBytes = 0;
    for (const active of this.#settledRuns.values())
      settledBytes += active.journal.events.retainedBytes;
    for (const [runId, active] of this.#settledRuns) {
      // A completed Run must still be able to replay its outcome within its lease.
      if (
        active.leaseDeadline > now ||
        (active.settledAt + settledJournalRetentionMs > now &&
          settledBytes <= maxSettledJournalBytes)
      )
        continue;
      settledBytes -= active.journal.events.retainedBytes;
      this.#settledRuns.delete(runId);
      void this.#discardJournal(active);
    }
    if (this.#runs.size === 0 && this.#settledRuns.size === 0 && this.#stopLeaseWatchdog) {
      this.#stopLeaseWatchdog();
      this.#stopLeaseWatchdog = undefined;
    }
  }

  async connectionLost(sink: RunnerMessageSink): Promise<void> {
    // Runs and automation firings keep executing across transient disconnects
    // and Host restarts (T12): their results wait in the journal and reattach on the
    // next connection. Watches and app servers belong to the connection that started them.
    if (this.#connection === sink) {
      this.#connection = null;
      this.#replayBudget = undefined;
      this.#checkJournalDrains();
      for (const active of [...this.#runs.values(), ...this.#settledRuns.values()]) {
        this.#stopJournalDelivery(active);
      }
    }
    const tasks: Promise<void>[] = [];
    tasks.push(this.#watchSupervisor.connectionLost(sink));
    tasks.push(this.appServers.stopAll());
    await Promise.allSettled(tasks);
  }

  /** Keeps the Host connection open briefly for ACKs of completed Runs. */
  async drainTerminalJournals(): Promise<void> {
    this.#stopWorkForShutdown();
    const connection = this.#connection;
    if (!connection || this.#journalShutdownDrainMs <= 0) return;
    await this.#journalsDrained(
      () =>
        this.#connection !== connection ||
        !this.#hasUndeliveredOutcome(({ journal }) => !journal.delivery?.failed),
      this.#journalShutdownDrainMs,
    );
  }

  /** Whether a Run among these has ended without the Host having its outcome yet. */
  #hasUndeliveredOutcome(among: (active: ActiveRun) => boolean): boolean {
    return [...this.#runs.values(), ...this.#settledRuns.values()].some(
      (active) =>
        !active.journal.discarded &&
        (active.journal.terminalPending ||
          (active.journal.terminal && !active.journal.events.empty)) &&
        among(active),
    );
  }

  /** Waits for `drained`, within a bound. It is asked again whenever a journal moves on. */
  async #journalsDrained(drained: () => boolean, withinMs: number): Promise<void> {
    if (drained()) return;
    const done = Promise.withResolvers<void>();
    const check = () => {
      if (drained()) done.resolve();
    };
    this.#journalDrainChecks.add(check);
    try {
      await settlesWithin([done.promise], withinMs);
    } finally {
      this.#journalDrainChecks.delete(check);
    }
  }

  #checkJournalDrains(): void {
    for (const check of this.#journalDrainChecks) check();
  }

  #stopWorkForShutdown(): void {
    this.#draining = true;
    this.#renewalsEndBy ??= performance.now() + signInRenewalStopWaitMs;
    for (const active of this.#runs.values()) {
      if (active.shutdown) continue;
      active.shutdown = true;
      this.#endLocalAccess(active);
      active.abort.abort(new Error("Runner is shutting down"));
    }
    for (const active of this.#triggerPrograms.values()) {
      active.abort.abort(new Error("Runner is shutting down"));
    }
  }

  /**
   * An engine that is renewing a sign-in ends with this Runner, and what its
   * provider had just issued would be lost with it. It has been finishing
   * beside the rest of the shutdown, and its time counts from the start of that.
   */
  async #renewalsFinished(): Promise<void> {
    for (;;) {
      const underWay = signInRenewalsUnderWay();
      const leftMs = (this.#renewalsEndBy ?? 0) - performance.now();
      if (underWay.length === 0 || leftMs <= 0) return;
      await settlesWithin(underWay, leftMs);
    }
  }

  async close(proveTermination = false): Promise<RunnerShutdownProof | undefined> {
    this.#imagePublishLifetime.abort();
    this.#stopWorkForShutdown();
    await this.#cancelBackgroundText(() => true);
    const voiceClosed = this.#voice.close();
    const appsClosed = this.appServers.stopAll();
    this.#stopLeaseWatchdog?.();
    this.#stopLeaseWatchdog = undefined;
    this.#harnessAuthenticationLifetime.abort(new Error("Runner is shutting down"));
    clearInterval(this.#engineCheckTimer);
    this.#credentialWatcher?.close();
    this.#credentialWatcher = null;
    this.#installationLifetime.abort(new Error("Runner is shutting down"));
    const runs = [...this.#runs.values(), ...this.#settledRuns.values()];
    await Promise.allSettled([
      voiceClosed,
      appsClosed,
      ...[...this.#runs.values(), ...this.#triggerPrograms.values()].flatMap((active) =>
        active.task ? [active.task] : [],
      ),
    ]);
    await this.drainTerminalJournals();
    this.#connection = null;
    this.#replayBudget = undefined;
    this.#settledRuns.clear();
    for (const active of runs) void this.#discardJournal(active);
    await Promise.all(this.#journalCleanups);
    await this.#watchSupervisor.close();
    await Promise.all([
      settlesWithin([...this.#harnessAuthenticationStartups], 2_000),
      settlesWithin([...this.#openMcpServerReads], 2_000),
      settlesWithin([...this.#installationTasks], 2_000),
      settlesWithin(
        [...this.#driverInstallationInspections, ...this.#foregroundInstallationProbes],
        3_000,
      ),
      settlesWithin([this.#warm.close()], 2_000),
    ]);
    await this.#renewalsFinished();
    await this.#lostCommands?.close();
    this.#background.close();
    await this.#keptUnits?.close();
    await this.#sessions.stopAll();
    await this.#harnesses.close();
    for (const hold of this.#uncontainedThreads.values()) hold.cancel();
    this.#uncontainedThreads.clear();
    if (this.#messagingWorkRoot)
      await rm(await this.#messagingWorkRoot, { recursive: true, force: true });
    if (!proveTermination) return undefined;
    const proof = await this.#containment.shutdownProof();
    if (proof.termination === "proven")
      await Promise.all(
        [...this.#pluginPackageLeases.keys()].map((scope) =>
          this.#releaseScopedPluginPackages(scope),
        ),
      );
    return proof;
  }

  activeWatchActivationIds(): readonly TriggerWatchActivationId[] {
    return this.#watchSupervisor.activeActivationIds();
  }

  #admitExecution(
    command: Extract<RunnerCommand, { readonly type: "run.execute" }>,
    sink: RunnerMessageSink,
  ): CommandDecision {
    if (this.#endedAttempts.has(`${command.context.runId}:${command.context.bindingGeneration}`))
      return reject("conflict", "Run attempt already ended", false);
    if (this.#draining) return reject("conflict", "Runner is draining", true);
    if (this.#harnessMaintenance.has(command.context.harnessInstanceId)) {
      return reject("conflict", "AI engine profile maintenance is in progress", true);
    }
    if (this.#driverAuthenticationIsStopping(command.context.harness.driverKind)) {
      return reject("conflict", "AI engine sign-in is still stopping", true);
    }
    if (
      this.#driverMaintenance.has(command.context.harness.driverKind) &&
      this.#harnesses.installationAffects(
        command.context.harness.driverKind,
        command.context.harness.stateKind,
      )
    ) {
      return reject("conflict", "AI engine update is in progress", true);
    }
    const previous = this.#runs.get(command.context.runId);
    if (previous) {
      // A restarted Run's next attempt can arrive while the one it replaces is
      // still winding down here; it starts once that one has.
      return previous.command.context.bindingGeneration < command.context.bindingGeneration
        ? reject("conflict", "The Run's previous attempt is still stopping", true)
        : reject("conflict", "Run is already active", false);
    }
    if (this.#uncontainedThreads.has(command.context.threadId)) {
      return reject(
        "conflict",
        "Stopping could not be confirmed. Something from the previous Run may still be running on that device.",
        true,
        { reason: "previous-stop-unconfirmed" },
      );
    }
    if (this.#threads.has(command.context.threadId)) {
      return reject("conflict", "Thread already has an active run", true);
    }
    // Not a setting: the attach list carries the running Runs and the ended ones whose events the
    // Host has yet to acknowledge, and it and the heartbeat carry at most this many. An ended
    // attempt this one replaces is dropped below, so it does not count.
    const replaced = this.#settledRuns.get(command.context.runId);
    const held =
      this.#runs.size +
      this.#settledRuns.size -
      (replaced && replaced.command.context.bindingGeneration < command.context.bindingGeneration
        ? 1
        : 0);
    if (held >= maxRunningRuns) {
      return reject("conflict", "This computer holds as many Runs as it can report", true);
    }
    if (command.context.environmentId !== command.environmentId) {
      return reject("forbidden", "Run context targets a different execution environment", false);
    }
    if (!this.#harnesses.canRunDriver(command.context.harness.driverKind)) {
      return reject(
        "not_found",
        `Harness driver ${command.context.harness.driverKind} is unavailable on this Runner`,
        false,
      );
    }
    // Dispatch may use only a profile revision this Runner already reconciled.
    // A run never creates an unknown profile or advances a revision, so both
    // conditions are retryable: the Host reconciles and dispatches again.
    const reconciled = this.#harnesses.state(command.context.harnessInstanceId);
    if (!reconciled) {
      return reject(
        "not_found",
        `AI engine profile ${command.context.harnessInstanceId} is not reconciled on this Runner`,
        true,
      );
    }
    if (reconciled.definition.runtimeRevision !== command.context.harness.runtimeRevision) {
      return reject(
        "conflict",
        `AI engine profile ${command.context.harnessInstanceId} is reconciled at runtime revision ${reconciled.definition.runtimeRevision}, not ${command.context.harness.runtimeRevision}`,
        true,
      );
    }
    const { context } = command;
    // The connection that delivered the Run is the one it reports on.
    this.#connection ??= sink;
    // A restarted Run's next attempt continues the Run's ordinals.
    const firstOrdinal = context.firstOrdinal ?? 0;
    const active: ActiveRun = {
      // Wall time for the person; the lease clock may be a test clock.
      admittedAt: Date.now(),
      abort: new AbortController(),
      command,
      inBackground: false,
      lastDurableActivityAt: this.#executionNow(),
      journal: {
        events: new RunJournal({
          executionId: runExecutionId(context),
          firstOrdinal,
          maxMemoryBytes: this.#maxJournalMemoryBytes,
          stateDirectory: this.#privateStateDirectory,
        }),
        queue: new MutationQueue(),
        runWorking: null,
        sessionBound: null,
        start: new RunStart(),
        held: new HeldForReaders(),
        terminal: null,
      },
      leaseCorrelated: false,
      leaseGrant: Promise.withResolvers<void>(),
      leaseDeadline: this.#executionNow() + leaseLeadMs(context.executionLeaseMs),
      leaseMs: context.executionLeaseMs,
      live: new LiveProgressBuffer({
        flushIntervalMs: liveFlushIntervalMs,
        maxInFlightBytes: liveMaxInFlightBytes,
        maxPendingBytes: liveMaxPendingBytes,
        send: (batches) => this.#queueLive(active, batches),
      }),
      containmentScope: runExecutionId(context),
      credentialLifetime: new AbortController(),
      cancelledRequestIds: new Set(),
      driverMessageIds: new Map(),
      pendingRequestIds: new Set(),
      saturatedToolDeltaCallIds: new Set(),
      fileTasks: new Set(),
      fileAbort: new AbortController(),
      steerTasks: new Set(),
      toolDeltaBytes: new Map(),
      toolNodeIds: new Map(),
    };
    active.live.setRead(this.#liveRead(context.runId));
    this.#startJournalDelivery(active, this.#connection);
    this.#watchLeases();
    // The Host dispatches a Run's next attempt only once it has committed the
    // previous one's end, so nothing of that one is still owed.
    const settled = this.#settledRuns.get(command.context.runId);
    if (settled && settled.command.context.bindingGeneration < command.context.bindingGeneration) {
      this.#settledRuns.delete(command.context.runId);
      void this.#discardJournal(settled);
    }
    if (context.voiceCall) {
      active.voiceCall = this.#voice.admit({
        owner: context.requestedBy,
        runId: context.runId,
        sessionId: context.voiceCall.sessionId,
        admittedAt: Date.parse(context.voiceCall.admittedAt),
        signal: active.abort.signal,
        end: () => active.abort.abort(new Error("Voice call ended")),
      });
    }
    this.#runs.set(command.context.runId, active);
    this.#threads.set(command.context.threadId, command.context.runId);
    this.#activityChanged();
    active.task = new Promise<void>((resolvePromise) => {
      setImmediate(() => {
        void this.#execute(active).then(resolvePromise, () => resolvePromise());
      });
    });
    return { status: "accepted" };
  }

  #admitTriggerProgram(
    command: Extract<RunnerCommand, { readonly type: "trigger.execute" }>,
    sink: RunnerMessageSink,
  ): CommandDecision {
    const key = `${command.context.occurrenceId}:${command.context.executionGeneration}`;
    if (this.#endedAttempts.has(key) || this.#unverifiedTriggerEnds.has(key))
      return reject("conflict", "Trigger attempt already stopped", false);
    if (this.#draining) return reject("conflict", "Runner is draining", true);
    if (this.#uncontainedThreads.has(command.context.anchorThreadId)) {
      return reject(
        "conflict",
        "Stopping could not be confirmed. Something from the previous Run may still be running on that device.",
        true,
        { reason: "previous-stop-unconfirmed" },
      );
    }
    if (this.#triggerPrograms.has(command.context.occurrenceId)) {
      return reject("conflict", "Trigger occurrence is already active", false);
    }
    if (this.#triggerPrograms.size >= this.#maxConcurrentTriggerPrograms) {
      return reject("conflict", "Runner Trigger program concurrency limit is saturated", true);
    }
    const active: ActiveTriggerProgram = {
      abort: new AbortController(),
      command,
      sink,
    };
    this.#triggerPrograms.set(command.context.occurrenceId, active);
    this.#ranScripts = true;
    const began = Date.now();
    const gap = began - this.#lookedAt;
    if (gap > 0 && gap < closeLooksMs) {
      // Another automation may have begun a moment ago, and the one before it is still expected.
      const expected = this.expectsLook() ? this.#nextLookBy : 0;
      this.#nextLookBy = Math.max(expected, began + gap + 30_000);
    }
    this.#lookedAt = began;
    active.task = new Promise<void>((resolvePromise) => {
      setImmediate(() => {
        void this.#executeTriggerProgram(active).then(resolvePromise, () => resolvePromise());
      });
    });
    return { status: "accepted" };
  }

  async #executeTriggerProgram(active: ActiveTriggerProgram): Promise<void> {
    const { context } = active.command;
    const key = `${context.occurrenceId}:${context.executionGeneration}`;
    let workspace: AgentHomeWorkspace | undefined;
    let output: TriggerExecutionOutput | undefined;
    let endpoints: ProgramEndpointSet | undefined;
    // An interrupted occurrence loses its tools at once, not when its process exits.
    const endAccess = () => endpoints?.revoke();
    active.abort.signal.addEventListener("abort", endAccess, { once: true });
    try {
      workspace = await this.#agentHome.prepare({
        workspace: active.command.workspace,
        signal: active.abort.signal,
      });
      let currentMcpToken = context.mcp.token;
      let currentBrowserToken = context.browserCdp?.token ?? null;
      let tokenIssuedAt = Date.now();
      let pendingTokenRenewal: Promise<void> | undefined;
      const ensureFreshTokens = async (): Promise<void> => {
        if (Date.now() - tokenIssuedAt < 11 * 60 * 60_000 || !active.sink.renewProxyToken) {
          return;
        }
        pendingTokenRenewal ??= active.sink
          .renewProxyToken({
            executionGeneration: context.executionGeneration,
            kind: "firing",
            occurrenceId: context.occurrenceId,
          })
          .then((answer) => {
            if (answer?.mcp) {
              currentMcpToken = answer.mcp.token;
              currentBrowserToken = answer.browserCdp?.token ?? null;
              tokenIssuedAt = Date.now();
            }
          })
          .catch(() => undefined)
          .finally(() => {
            pendingTokenRenewal = undefined;
          });
        await pendingTokenRenewal;
      };
      endpoints = await startProgramEndpoints({
        browserCdp: context.browserCdp !== null,
        hostTransport: this.#hostTransport,
        mode: "trigger",
        resolveBrowserToken: async () => {
          await ensureFreshTokens();
          return currentBrowserToken ?? "";
        },
        resolveMcpToken: async () => {
          await ensureFreshTokens();
          return currentMcpToken;
        },
      });
      active.abort.signal.throwIfAborted();
      output = await this.#scriptExecutor.execute({
        automationId: context.triggerId,
        endpoints: endpoints.endpoints,
        event: scriptEventFromTriggerEvent(context),
        firingId: context.occurrenceId,
        planLaunch: () => this.#planProgramLaunch(key),
        script: context.script,
        ...(context.secrets ? { secrets: context.secrets } : {}),
        signal: active.abort.signal,
        ...(context.webhookBodyBase64 !== undefined
          ? { webhookBody: Buffer.from(context.webhookBodyBase64, "base64") }
          : {}),
        workspace,
      });
    } catch (error) {
      output = {
        completedAt: new Date().toISOString(),
        error: active.abort.signal.aborted
          ? "Trigger program was canceled"
          : safeMessage(error, this.#safeMessageOptions).slice(0, 20_000).toWellFormed(),
        exitCode: null,
        occurrenceId: context.occurrenceId,
        result: null,
        status: active.abort.signal.aborted ? "canceled" : "failed",
        stderr: "",
        stdout: "",
      };
    } finally {
      output ??= {
        completedAt: new Date().toISOString(),
        error: "Automation script ended without an execution result",
        exitCode: null,
        occurrenceId: context.occurrenceId,
        result: null,
        status: "unknown",
        stderr: "",
        stdout: "",
      };
      active.abort.signal.removeEventListener("abort", endAccess);
      await endpoints?.close();
      const report = {
        environmentId: active.command.environmentId,
        executionGeneration: context.executionGeneration,
        output,
        type: "runner.trigger-result" as const,
      };
      try {
        const proof = await this.#containment.terminate(key);
        if (proof === "proven") {
          this.#rememberEndReceipt(report);
          await (this.#connection ?? active.sink).send(report).catch(() => undefined);
        } else {
          this.#logger?.error("Trigger containment could not be verified", {
            occurrenceId: context.occurrenceId,
            proof,
          });
        }
      } catch (error) {
        this.#logger?.error("An automation left processes the Runner could not end", {
          occurrenceId: context.occurrenceId,
          error: safeMessage(error, this.#safeMessageOptions),
        });
      } finally {
        if (!this.#endedAttempts.has(key)) this.#unverifiedTriggerEnds.set(key, report);
        this.#triggerPrograms.delete(context.occurrenceId);
      }
    }
  }

  /**
   * A Trigger or Watch program's launch, marked with its execution's scope so
   * nothing it starts outlives it. It is small and may wake a whole team: with an agent's share it
   * would wait behind the agents it has just woken.
   */
  async #planProgramLaunch(executionId: string): Promise<HarnessProcessLaunchWrapper> {
    return this.#containment.wrap(executionId, (input) => input, true);
  }

  async #execute(active: ActiveRun): Promise<void> {
    const { command } = active;
    const { context } = command;
    /** A person wrote what this Run answers and waits for it; not an agent or a schedule. */
    const asked = command.inputs.some(({ author }) => author.kind === "human");
    let workspace: AgentHomeWorkspace | undefined;
    let browserCdpRelay: BrowserCdpRelay | undefined;
    let credentialProxy: CredentialProxy | undefined;
    let machineAccessSetup: MachineAccessSetup | undefined;
    let terminal: HarnessDurableEvent | undefined;
    // The kernel's count of kills for memory as this Run starts: only a kill counted after it can
    // be this Run's. One synchronous read of a small kernel file, where there is one; no statement.
    const memoryKillsSince = this.#memoryKills?.mark();
    /** The sign-in this Run's engine started with. The Run may have waited long before that. */
    let signInRevision = 0;
    let consumptionError: unknown;
    let internalBinding: ReturnType<LiveSessionDirectory["acquire"]> | undefined;
    // An engine this Run took from the warm pool, or one it may leave there.
    let warmEngine: WarmEngine | undefined;
    let releaseRunPlugins: (() => Promise<void>) | undefined;
    const prepAbort = new AbortController();
    const abortPreparation = () => prepAbort.abort(active.abort.signal.reason);
    let unlinkEngineLifetime: (() => void) | undefined;
    // A session still opening when the Run is stopped holds its conversation
    // until it settles; the end waits for it, within a bound.
    let opening: Promise<HarnessSession> | undefined;
    let sharedEngineProcess = false;
    // Settles once a stopped Run's grace has passed and its processes have
    // been ended for it, so no wait on the engine outlasts that.
    const halted = this.#haltAfterGrace(active);
    /** Ends the engine this Run started, and what the engine reached the Host through. */
    const endOwnEngine = async () => {
      const ended = await this.#endEngineSession({
        opening,
        scope: active.containmentScope,
        session: active.session,
        sharedEngineProcess,
      });
      this.#background.retire(active.containmentScope, ended.proven);
      await browserCdpRelay?.close().catch(() => undefined);
      await credentialProxy?.close().catch(() => undefined);
      await machineAccessSetup?.close().catch(() => undefined);
      return ended;
    };
    const step = async <T>(
      name: string,
      work: () => T | Promise<T>,
      signal: AbortSignal = active.abort.signal,
    ): Promise<T> => {
      try {
        return await work();
      } catch (error) {
        const message = this.#safeRunError(active, error);
        if (!signal.aborted) {
          this.#logger?.error("Run preparation failed", {
            runId: context.runId,
            threadId: context.threadId,
            step: name,
            detail: message,
            ...(error instanceof HostTransportError
              ? {
                  kind: error.kind,
                  method: error.method,
                  route: error.route,
                  status: error.status,
                  code: error.code,
                }
              : {}),
          });
        }
        throw new RunPreparationError(
          diskFull(error)
            ? "This computer's disk is full. Free some space on it."
            : `${name}: ${message}`,
          { cause: error },
        );
      }
    };
    try {
      // Delivery can outlast the durable lease. Only a grant measured from
      // this Runner's heartbeat or attach request permits execution to start.
      const { signal } = active.abort;
      signal.throwIfAborted();
      let abortAdmission: (() => void) | undefined;
      try {
        await Promise.race([
          active.leaseGrant.promise,
          new Promise<never>((_resolvePromise, rejectPromise) => {
            abortAdmission = () => rejectPromise(signal.reason);
            signal.addEventListener("abort", abortAdmission, { once: true });
          }),
        ]);
      } finally {
        if (abortAdmission) signal.removeEventListener("abort", abortAdmission);
      }
      if (active.leaseDeadline <= this.#executionNow()) {
        active.interruptionCause = "lease-lost";
        active.abort.abort(new Error("The Run's execution lease ran out without the Host"));
      }
      signal.throwIfAborted();
      // Before anything is prepared: a hundred Runs preparing at once keep this Runner from the one
      // a person waits for, which never stands in this line. A warm engine has nothing to start.
      if (!asked && !this.#warm.has(context.threadId))
        active.engineUp = await this.#engineStarts.turn(signal);
      const diskNotice =
        this.#extraComputers && process.env.PCC_PRIVATE_DIR
          ? await prepareWorkspaceDisk(process.env.PCC_PRIVATE_DIR, asked)
          : undefined;
      const baseEnvironment = await step("Preparing engine environment", () =>
        this.#harnessEnvironment(context.harness.driverKind),
      );
      active.environment = baseEnvironment;
      workspace = await step("Preparing workspace", () =>
        this.#agentHome.prepare({
          workspace: command.workspace,
          ...(command.folder ? { taskFolder: command.folder } : {}),
          personalContext: context.personalContext,
          signal,
        }),
      );
      const adapter = await step("Preparing AI engine", () =>
        this.#harnesses.adapter(context.harnessInstanceId),
      );
      sharedEngineProcess = adapter.capabilities.sharedEngineProcess === true && !context.voiceCall;
      const credentials = new RunCredentials(context.runToken);
      active.credentials = credentials;
      this.#scheduleCredentialRefresh(active, context.credentialRefreshAfterMs);
      // Both state kinds resolve through the same store record, so a Run and an
      // inspection of the same profile always project one continuation
      // namespace instead of two derived from different identities.
      const { providerState } = await step("Preparing provider state", async () =>
        prepareHarnessProviderState(
          { ...context.harness, id: context.harnessInstanceId },
          await this.#providerStateOptions(context.harness.driverKind),
        ),
      );
      if (!context.providerSessionId) {
        throw new OpensteerError({
          code: "harness_error",
          message: "Host did not provide the admitted provider session identity",
        });
      }
      if (
        context.providerSessionStateLayout !== "thread" &&
        context.providerSessionStateLayout !== "session"
      ) {
        throw new OpensteerError({
          code: "harness_error",
          message: "Host did not provide a valid provider session state layout",
        });
      }
      const mcpServers = await readMcpServerChoices(providerState);
      const threadStateDirectory = await step("Preparing session storage", async () => {
        if (context.voiceCall) await this.#voice.ready();
        const directory = context.voiceCall
          ? join(this.#voice.directory, `call-${context.runId}`)
          : context.providerSessionStateLayout === "thread"
            ? join(this.#privateStateDirectory, "threads", context.threadId)
            : join(this.#privateStateDirectory, "sessions", context.providerSessionId);
        await mkdir(directory, { mode: 0o700, recursive: true });
        await setPrivateDirectoryMode(directory);
        return directory;
      });
      const folders = await step("Preparing working directory", () =>
        this.#runFolders(context, command.workspace.kind, workspace!),
      );
      active.folders = folders;
      const { workingDirectory, writableRoots } = folders;
      await this.replyFolders?.beforeRun(workingDirectory);
      const machineAccess = this.#machineAccess;
      if (signal.aborted) abortPreparation();
      else signal.addEventListener("abort", abortPreparation, { once: true });
      const prepStep = <T>(name: string, work: (signal: AbortSignal) => Promise<T>) =>
        step(
          name,
          async () => {
            prepAbort.signal.throwIfAborted();
            const result = await work(prepAbort.signal);
            prepAbort.signal.throwIfAborted();
            return result;
          },
          prepAbort.signal,
        );
      const preparation = [
        prepStep("Preparing attachments", async (signal) => {
          const inputs = [...command.inputs, ...command.reports.messages];
          const attachments = await this.#prepareAttachments(
            active,
            context.attachments,
            context.threadId,
            inputs,
            signal,
          );
          const attachmentDirectory = this.#canDeliverMessageAttachments(context.harness.driverKind)
            ? await this.#attachmentCache?.directory(context.threadId)
            : undefined;
          return { attachments, attachmentDirectory };
        }),
        prepStep("Preparing plugins", async (signal) => {
          const plugins = await resolveCachedRunPlugins({
            plan: context.plugins,
            stateDirectory: this.#privateStateDirectory,
            onMissing: ({ digest }) => this.#pluginSync?.ensure(digest),
            signal,
          });
          if (plugins.directories.length) releaseRunPlugins = plugins.release;
          return plugins;
        }),
        folders.agentHome
          ? prepStep("Preparing Agent home skills", (signal) =>
              this.#scanAgentHomeSkills(folders.agentHome!, context.bindingGeneration, signal),
            )
          : // No Agent home for this Run here: without personal context, or away from the Home.
            Promise.resolve({
              skills: [],
              warnings: [],
              digest: "no-agent-home-on-this-run",
            }),
        machineAccess
          ? prepStep("Preparing machine access", () =>
              planMachineAccess({
                accessMode: context.accessMode,
                environment: baseEnvironment,
                helperBinary: machineAccess.helperBinary,
                machineAccess: context.machineAccess,
                requiresFullAccess: this.#harnesses.machineAccessRequiresFullAccess(
                  context.harness.driverKind,
                ),
              }),
            )
          : Promise.resolve(undefined),
      ] as const;
      const [{ attachments, attachmentDirectory }, runSkills, homeSkills, machineAccessPlan] =
        await Promise.all(preparation).catch(async (firstError: unknown) => {
          prepAbort.abort(firstError);
          await Promise.allSettled(preparation);
          throw firstError;
        });
      const attachmentContext = attachmentDirectory ? { attachmentDirectory } : {};
      // Once taken, the idle engine remains this Run’s to reuse or retire.
      warmEngine = await this.#warm.take(context.threadId);
      // Low on memory, the other Threads' idle engines give it back before this Run uses it.
      await this.#warm.relieveMemoryPressure(this.#runMemory?.required());
      // An engine that failed or was recycled while it waited serves no Run.
      if (
        warmEngine &&
        (warmEngine.session.usable === false ||
          command.inputs.some(
            (message) =>
              message.author.kind === "platform" && message.author.cause === "run-recovery",
          ))
      ) {
        await this.#retireWarmEngine(warmEngine);
        warmEngine = undefined;
      }
      const missingPlugins = [...new Set(runSkills.missing.map(({ name }) => name))];
      const pluginNotice = missingPlugins.length
        ? `Plugins still downloading to this computer and unavailable in this Run: ${missingPlugins.join(", ")}. Their skills and files will be available in a later Run.`
        : undefined;
      if (folders.agentHome) {
        this.#readAgentHomeSettingsInBackground(folders.agentHome);
      }
      for (const warning of new Set(homeSkills.warnings)) {
        this.#logger?.info(warning, {
          runId: context.runId,
        });
      }
      const skills = await step("Preparing skills", () =>
        resolveSkillPlan({
          bundled: planAgentSkills(
            this.#agentSkills,
            context.agentTools.skills.filter(
              (skill) => context.personalContext || !isOpensteerPersonalContextSkill(skill),
            ),
          ),
          integration: runSkills.skills,
          home: homeSkills.skills.filter(
            (skill) => !context.plugins.skillPolicy?.disabledFullNames.includes(skill.fullName),
          ),
        }),
      );
      // An engine that outlives its Run serves the Thread's next one only when
      // everything it was started with is the same, the launch directory it
      // reaches other computers through included.
      const machineAccessRoutes =
        machineAccessPlan && isMachineAccessRoutes(machineAccessPlan)
          ? machineAccessPlan
          : undefined;
      // A warm engine keeps the instructions files it read when it started, so
      // reuse is keyed on all of them, the ones it reads itself included.
      const everyInstruction = workspace.instructions ?? null;
      const instructions =
        (adapter.capabilities.readsWorkingFolderInstructions
          ? workspace.instructionsBeyondWorkingFolder
          : workspace.instructions) ?? null;
      const workspacePath = workingDirectory;
      signInRevision = this.#signInRevision(context.harnessInstanceId);
      const warmKeyFor = (providerSessionReference: string | null, machineAccessLaunch: string) =>
        warmEngineKey({
          warmSelection: adapter.capabilities.warmSelection,
          attachmentDirectory: attachmentDirectory ?? null,
          baseEnvironment,
          context,
          instructions: everyInstruction,
          machineAccessLaunch,
          mcpServersRevision: mcpServers.revision,
          signInRevision,
          providerSessionReference,
          skills,
          homeSkillsDigest: homeSkills.digest,
          pluginsDigest: runSkills.digest,
          workspacePath,
          writableRoots,
        });
      let warmKey =
        !context.voiceCall && adapter.capabilities.warmReuse === true
          ? warmKeyFor(
              context.providerSessionReference ?? null,
              machineAccessLaunchIdentity(machineAccessPlan),
            )
          : undefined;
      if (warmEngine && warmEngine.key !== warmKey) {
        const retired = warmEngine;
        warmEngine = undefined;
        await this.#retireWarmEngine(retired, {
          reason: "Stopped because the task’s engine settings changed.",
        });
      }
      const signedInAgain = () =>
        signInRevision !== this.#signInRevision(context.harnessInstanceId);
      let engineStart: "cold" | "warm";
      let environment: Readonly<Record<string, string>>;
      let executionStop: AbortController;
      let launch: MachineAccessSetup | undefined;
      for (;;) {
        // An engine that may live on keeps its Thread from running anything else.
        if (this.#uncontainedThreads.has(context.threadId)) {
          throw new OpensteerError({
            code: "conflict",
            message:
              "Stopping could not be confirmed. Something from the previous Run may still be running on that device.",
            reason: "previous-stop-unconfirmed",
            retryable: false,
          });
        }
        if (warmEngine) {
          warmEngine.authority.credentials = credentials;
          warmEngine.credentialProxy.resume();
          warmEngine.browserCdpRelay.resume();
          browserCdpRelay = warmEngine.browserCdpRelay;
          credentialProxy = warmEngine.credentialProxy;
        }
        // A warm engine's proxy and relay carry whichever Run holds it now.
        const authority = warmEngine?.authority ?? { credentials };
        const current = (): RunCredentials => {
          if (!authority.credentials) throw new Error("No Run holds this engine");
          return authority.credentials;
        };
        const browserStart = warmEngine
          ? Promise.resolve(warmEngine.browserCdpUrl)
          : step("Starting browser relay", () => {
              const relay = new BrowserCdpRelay({
                hostTransport: this.#hostTransport,
                mode: "run",
                token: () => current().run,
              });
              browserCdpRelay = relay;
              return relay.start();
            });
        // The proxy holds the Host token and gives the engine a loopback-only secret.
        const proxyStart = warmEngine
          ? Promise.resolve(warmEngine.proxied)
          : step("Starting local proxy", () => {
              const proxy = new CredentialProxy({
                hostTransport: this.#hostTransport,
                routes: { "agent-tools": { token: () => current().run } },
              });
              credentialProxy = proxy;
              return proxy.start();
            });
        // A Run stopped before it waits for these must not leave a failed start unhandled.
        void Promise.allSettled([browserStart, proxyStart]);
        this.#runMemory?.started(context.runId);
        signal.throwIfAborted();
        const warmLifetime = warmKey && !warmEngine ? new AbortController() : undefined;
        // The engine hears of a stop only from here, and only once its
        // processes are noted, so what it orphans as it exits is still found
        // and ended. Its lifetime is the Runner's to end, not the Run's: a warm
        // engine outlives its Run.
        const engineLifetime = warmEngine?.lifetime ?? warmLifetime ?? new AbortController();
        executionStop = new AbortController();
        {
          const { signal } = active.abort;
          const stopEngine = () => {
            void this.#containment
              .note(active.containmentScope)
              .catch(() => undefined)
              .finally(() => {
                executionStop.abort(signal.reason);
                if (!active.interrupted || !active.session || !warmKey)
                  engineLifetime.abort(signal.reason);
                void active.session?.interrupt().catch(() => undefined);
              });
          };
          signal.addEventListener("abort", stopEngine, { once: true });
          unlinkEngineLifetime = () => signal.removeEventListener("abort", stopEngine);
          if (signal.aborted) stopEngine();
        }
        const warmScope = warmEngine?.scope ?? (warmKey ? `warm-${randomUUID()}` : undefined);
        if (warmScope) active.containmentScope = warmScope;
        let machineAccessUnavailable: MachineAccessUnavailableReason | undefined =
          machineAccessPlan && !isMachineAccessRoutes(machineAccessPlan)
            ? machineAccessPlan.reason
            : undefined;
        const [browserCdpResult, proxiedResult, machineAccessResult, sharedEngineResult] =
          await Promise.allSettled([
            browserStart,
            proxyStart,
            // A warm engine keeps the launch directory it started with; its key
            // says this Run's routes are the same. A new engine gets its own.
            !warmEngine && machineAccess && machineAccessRoutes
              ? (async () => {
                  const wrapModelCommand = await step("Preparing machine access command", () =>
                    this.#harnesses.modelCommandLaunch(context.harness.driverKind, {
                      accessMode: context.accessMode,
                      ...attachmentContext,
                      environment: baseEnvironment,
                      providerState,
                      workspacePath: workingDirectory,
                      writableRoots,
                    }),
                  );
                  const outcome = await step("Starting machine access", () =>
                    setupMachineAccess({
                      environment: baseEnvironment,
                      ...(this.#logger ? { logger: this.#logger } : {}),
                      plan: machineAccessRoutes,
                      privateStateRoot: this.#dataDirectory,
                      ...(machineAccess.validationHook
                        ? { validationHook: machineAccess.validationHook }
                        : {}),
                      hostTransport: this.#hostTransport,
                      // The setup probe runs where the harness will run, so what it
                      // proves is what the harness finds.
                      workspacePath: workingDirectory,
                      wrapModelCommand,
                      wrapProcessLaunch: this.#containment.wrap(
                        active.containmentScope,
                        (launch) => launch,
                      ),
                    }),
                  );
                  if (isMachineAccessSetup(outcome)) machineAccessSetup = outcome;
                  return outcome;
                })()
              : Promise.resolve(undefined),
            step("Preparing shared engine", () =>
              this.#sharedEngineLaunch(context.harnessInstanceId, baseEnvironment),
            ),
          ]);
        if (browserCdpResult.status === "rejected") throw browserCdpResult.reason;
        if (proxiedResult.status === "rejected") throw proxiedResult.reason;
        if (machineAccessResult.status === "rejected") throw machineAccessResult.reason;
        if (sharedEngineResult.status === "rejected") throw sharedEngineResult.reason;
        const browserCdpUrl = browserCdpResult.value;
        const proxied = proxiedResult.value;
        const machineAccessOutcome = machineAccessResult.value;
        const sharedEngine = sharedEngineResult.value;
        if (machineAccessOutcome && !isMachineAccessSetup(machineAccessOutcome)) {
          machineAccessUnavailable = machineAccessOutcome.reason;
        }
        if (browserCdpRelay) active.browserCdpRelay = browserCdpRelay;
        if (credentialProxy) active.credentialProxy = credentialProxy;
        launch = warmEngine ? warmEngine.machineAccess : machineAccessSetup;
        if (launch) active.machineAccessRelay = launch.relay;
        // The harness starts through the exact seam the probe went through, and
        // every process it starts carries this Run's scope.
        const wrapProcessLaunch = this.#containment.wrap(
          active.containmentScope,
          launch?.wrapProcessLaunch ?? ((input) => input),
          asked,
        );
        this.#keptUnits?.began(context.threadId, context.runId);
        const shared =
          context.accessMode !== "approval-required" ? this.#extraComputers : undefined;
        const runVariables = {
          ...(shared ? keepEnvironment() : {}),
          OPENSTEER_AGENT_WORKSPACE: workingDirectory,
          OPENSTEER_BROWSER_CDP_WS: browserCdpUrl,
          OPENSTEER_BROWSER_HARNESS: this.#browserHarnessExecutable,
          [taskVariable]: context.threadId,
          ...(this.#lostCommands ? { [lossesVariable]: this.#lostCommands.directory } : {}),
        };
        environment = Object.freeze({
          ...(launch?.environment ?? baseEnvironment),
          ...runVariables,
        });
        // The containment wrapper adds the scope to `environment` at launch; an
        // engine that serves several Runs from one process sets it per command.
        const commandEnvironment = Object.freeze({
          ...(launch?.environment.PATH ? { PATH: launch.environment.PATH } : {}),
          ...runVariables,
          [executionScopeVariable]: this.#containment.scope(active.containmentScope),
        });
        const machineAccessContext = context.machineAccess;
        if (context.voiceCall && !adapter.capabilities.voiceCalls)
          throw new OpensteerError({
            code: "conflict",
            reason: "voice-engine-unsupported",
            message: "This engine does not support voice calls.",
          });
        active.environment = environment;
        active.proxiedSecret = proxied.secret;
        const redaction = warmScope ? this.#runRedactionContext(active) : undefined;
        const sessionContext = {
          ...(context.title ? { title: context.title } : {}),
          ...(this.#hostKeepsBackgroundWork
            ? {
                onModelChanged: ({ from, to }: { from: string; to: string }) =>
                  void this.#connection
                    ?.send({
                      type: "runner.model-changed",
                      threadId: context.threadId,
                      runId: context.runId,
                      from: ModelIdSchema.parse(from),
                      to: ModelIdSchema.parse(to),
                    })
                    .catch(() => undefined),
              }
            : {}),
          ...(warmScope && redaction && this.#hostKeepsBackgroundWork
            ? {
                onBackgroundWork: this.#background.bind(
                  warmScope,
                  context,
                  (text) =>
                    sanitizeRunDiagnosticText(
                      text.replaceAll("\u0000", "\uFFFD"),
                      redaction,
                      suppressedRunFailureMessage,
                    ),
                  () => this.#containment.listeningPort(warmScope),
                ),
              }
            : {}),
          ...(active.voiceCall ? { voiceCall: active.voiceCall } : {}),
          ...attachmentContext,
          accessMode: context.accessMode,
          agentTools: {
            ...context.agentTools,
            token: proxied.secret,
            url: proxied.urls["agent-tools"],
          },
          commandEnvironment,
          environment,
          environmentId: context.environmentId,
          history: context.history,
          historyWindow: context.historyWindow,
          ...(context.nativeFork ? { nativeFork: context.nativeFork } : {}),
          initialContext: context.initialContext,
          harnessInstanceId: context.harnessInstanceId,
          instructions: instructions ?? undefined,
          protocolLogDirectory: protocolLogDirectory(this.#dataDirectory),
          // Setup that was skipped or failed leaves nothing reachable, and the
          // model is told so, with the reason, rather than left with an earlier
          // Run's inventory.
          machineAccessNotice: [
            launch && machineAccessRoutes
              ? machineAccessRoutes.notice
              : renderMachineAccessNotice(
                  {
                    callerMachineName: machineAccessContext.callerMachineName,
                    // Still said with nothing reachable: which computer this is, and for a Run
                    // away from the Home, that the Agent home is not on it.
                    ...(machineAccessContext.callerIsHome !== undefined
                      ? { callerIsHome: machineAccessContext.callerIsHome }
                      : {}),
                    ...(machineAccessContext.live !== undefined
                      ? { live: machineAccessContext.live }
                      : {}),
                    machines: [],
                    omittedMachines:
                      machineAccessContext.machines.length + machineAccessContext.omittedMachines,
                  },
                  machineAccessUnavailable,
                ),
            diskNotice,
            // Codex reads only in this mode, and elsewhere each command waits for the person.
            shared &&
              sharedComputerNotice(
                shared.enabled(),
                pccRunReturnsNamedFiles(),
                liveFolderNotice(),
                plannedComputer(),
              ),
            pluginNotice,
          ]
            .filter(Boolean)
            .join("\n\n"),
          ...(mcpServers.off.length > 0 ? { mcpServersOff: mcpServers.off } : {}),
          modelSelection: context.modelSelection,
          personalContext: context.personalContext,
          personLineage: context.personLineage,
          imageStore: this.#imageStore,
          platformGuide: context.agentTools.instructions,
          providerState,
          runInstructionsDirectory: join(this.#dataDirectory, runInstructionsDirectoryName),
          sharedEngine,
          signal: engineLifetime.signal,
          skills,
          threadId: context.threadId,
          threadStateDirectory,
          workspacePath: workingDirectory,
          wrapProcessLaunch,
          writableRoots,
        };
        if (!context.providerSessionReference) assertFreshProviderSessionContext(sessionContext);
        engineStart = warmEngine ? "warm" : "cold";
        try {
          if (!warmEngine) {
            active.session = await step("Starting AI engine", () => {
              signInRevision = this.#signInRevision(context.harnessInstanceId);
              opening = context.providerSessionReference
                ? adapter.resumeSession(context.providerSessionReference, sessionContext)
                : adapter.startSession(sessionContext);
              return Promise.race([
                opening,
                halted.then(() => Promise.reject(active.abort.signal.reason)),
              ]);
            });
          } else if (!signedInAgain()) {
            const { session } = warmEngine;
            await step("Rebinding AI engine", () => session.rebind?.(sessionContext));
            active.session = session;
          }
        } catch (error) {
          if (active.abort.signal.aborted || !signedInAgain()) throw error;
        }
        // Nothing is awaited from here until the engine has the message, so no sign-in comes between.
        if (active.session && !signedInAgain()) {
          if (warmKey && warmScope && warmLifetime && browserCdpRelay && credentialProxy) {
            warmEngine = {
              authority,
              browserCdpRelay,
              browserCdpUrl,
              credentialProxy,
              harnessInstanceId: context.harnessInstanceId,
              // The next Run continues the conversation this session now holds.
              // A launch that failed its probe matches no Run's plan, so the
              // next Run with routes tries again on an engine of its own.
              key: warmKeyFor(
                active.session.providerSessionReference,
                machineAccessLaunchIdentity(
                  machineAccessRoutes && !machineAccessSetup
                    ? { reason: "probe-failed" }
                    : machineAccessPlan,
                ),
              ),
              lifetime: warmLifetime,
              machineAccess: machineAccessSetup,
              proxied,
              scope: warmScope,
              session: active.session,
              threadId: context.threadId,
            };
            if (releaseRunPlugins) {
              this.#pluginPackageLeases.set(warmScope, releaseRunPlugins);
              releaseRunPlugins = undefined;
            }
          }
          break;
        }
        // Signed in to again while this engine was prepared: another one takes the message.
        unlinkEngineLifetime();
        if (warmEngine) {
          const retired = warmEngine;
          warmEngine = undefined;
          await this.#retireWarmEngine(retired, {
            reason: "Stopped because its AI account was signed in to again.",
          });
        } else if (!(await endOwnEngine()).proven)
          throw new Error("The engine of the former sign-in could not be stopped");
        active.containmentScope = runExecutionId(context);
        opening = browserCdpRelay = credentialProxy = machineAccessSetup = undefined;
        delete active.session;
        delete active.browserCdpRelay;
        delete active.credentialProxy;
        delete active.machineAccessRelay;
      }
      if (
        context.providerSessionReference &&
        active.session.providerSessionReference !== context.providerSessionReference
      ) {
        throw new OpensteerError({
          code: "harness_error",
          message: "AI engine resumed a different provider session",
        });
      }
      // The relay is this Run's only once its engine carries this Run's
      // context, and never after its access was cut.
      if (
        launch &&
        machineAccessRoutes &&
        !active.localAccessEnded &&
        !active.abort.signal.aborted
      ) {
        launch.relay.bind({
          credentials: {
            get agentTools() {
              return credentials.run;
            },
          },
          runId: context.runId,
          targets: machineAccessTargets(machineAccessRoutes),
        });
      }
      internalBinding = this.#sessions.acquire({
        harnessInstanceId: context.harnessInstanceId,
        session: active.session,
        threadId: context.threadId,
      });
      active.journal.sessionBound = {
        bindingGeneration: context.bindingGeneration,
        engineStart,
        harnessInstanceId: context.harnessInstanceId,
        providerSessionId: context.providerSessionId,
        providerSessionReference: active.session.providerSessionReference,
        runId: context.runId,
        threadId: context.threadId,
        type: "runner.session-bound",
      };
      void this.#pumpJournal(active);

      if (credentialProxy)
        credentialProxy.observeMcpCall = active.session.observeMcpCall?.bind(active.session);
      const consume = this.#consumeHarnessEvents(active, active.session)
        .then((value) => {
          // A stream that ends while the Runner is already failing the Run
          // says nothing of how it ended, and must not erase why.
          terminal = value ?? terminal;
        })
        .catch((error: unknown) => {
          consumptionError = error;
          active.abort.abort(error);
        });
      try {
        if (
          context.maintenance &&
          (!context.providerSessionReference ||
            context.providerSessionId !== context.maintenance.providerSessionId ||
            active.session.providerSessionReference !== context.providerSessionReference)
        )
          throw new OpensteerError({
            code: "conflict",
            message: "Compaction requires its pinned native session",
          });
        if (
          context.maintenance?.reason === "idle" &&
          (context.maintenanceExpiresAt === undefined || Date.now() >= context.maintenanceExpiresAt)
        )
          throw new OpensteerError({
            code: "conflict",
            message: "Compaction cache window expired before execution",
          });
        const execution = active.session.execute({
          ...(context.maintenance ? { maintenance: context.maintenance } : {}),
          attachments,
          context: {
            assignment: context.assignment,
            startedAt: new Date().toISOString(),
            threadState: context.threadState,
          },
          environment,
          inputs: command.inputs,
          reports: command.reports,
          requestedBy: context.requestedBy,
          runId: context.runId,
          signal: executionStop.signal,
          onWorking: () => {
            active.engineUp?.();
            this.#markRunWorking(active);
          },
        });
        await Promise.race([execution, halted]);
      } catch (error) {
        if (!active.abort.signal.aborted) throw error;
      } finally {
        if (!terminal && active.abort.signal.aborted)
          await Promise.race([active.session.interrupt().catch(() => undefined), halted]);
      }
      // A warm engine has published its Run's end by now and must outlive it;
      // any other engine is stopped so its event stream ends.
      if (warmEngine && (!active.abort.signal.aborted || active.interrupted))
        await Promise.race([consume, halted]);
      if (!terminal) {
        await this.#containment.note(active.containmentScope).catch(() => undefined);
        await Promise.race([active.session.stop(), halted]);
      }
      await Promise.race([consume, halted]);
      if (active.journalError) throw active.journalError;
      if (consumptionError) throw consumptionError;
      terminal ??= active.abort.signal.aborted
        ? { data: { status: "interrupted" }, type: "run.interrupted" }
        : failureEvent(
            "Harness execution ended without a terminal event",
            "harness_protocol_error",
          );
    } catch (error) {
      const journalError =
        active.journalError ??
        (consumptionError instanceof RunJournalError ? consumptionError : undefined);
      const cause = error instanceof RunPreparationError ? error.cause : error;
      const disk =
        !journalError &&
        !consumptionError &&
        !active.abort.signal.aborted &&
        this.#extraComputers &&
        error instanceof RunPreparationError &&
        cause instanceof Error &&
        "code" in cause &&
        cause.code === "ENOSPC"
          ? await cloudDiskFailure(process.env.PCC_PRIVATE_DIR ?? this.#privateStateDirectory)
          : undefined;
      terminal = journalError
        ? failureEvent(this.#safeRunError(active, journalError), "runner_journal_error")
        : consumptionError
          ? failureEvent(this.#safeRunError(active, consumptionError), "harness_protocol_error")
          : active.abort.signal.aborted
            ? { data: { status: "interrupted" }, type: "run.interrupted" }
            : failureEvent(
                disk?.message ?? this.#safeRunError(active, error),
                cause instanceof OpensteerError && cause.reason === "previous-stop-unconfirmed"
                  ? runTerminationUnprovenCode
                  : // Refusals, broken native sessions, and usage limits reach the Home
                    // with their exact code so session recovery and UI classification fire.
                    cause instanceof OpensteerError &&
                      (cause.code === "forbidden" ||
                        cause.code === "unauthorized" ||
                        cause.code === harnessSessionBrokenFailureCode ||
                        cause.code === harnessUsageLimitFailureCode)
                    ? cause.code
                    : (disk?.code ?? "runner_execution_error"),
                disk?.message,
                cause instanceof OpensteerError ? cause.retryable : false,
              );
    } finally {
      active.engineUp?.();
      let termination: TerminationProof = "proven";
      let engineStopping: Promise<void> | undefined;
      let engineLastResort: (() => Promise<void>) | undefined;
      try {
        active.abort.signal.removeEventListener("abort", abortPreparation);
        prepAbort.abort();
        if (active.folders?.agentHome) {
          this.#readAgentHomeSettingsInBackground(active.folders.agentHome);
        }
        // Naming owns another process in this containment scope. It must exit
        // before stop, the single-tree warm check, or credential teardown.
        active.settling = true;
        unlinkEngineLifetime?.();
        // SSH ends with the Run, before anything below waits on the engine: no
        // Run's authority may stay lent while its engine's reuse is weighed.
        const machineAccessRelay = active.machineAccessRelay;
        delete active.machineAccessRelay;
        if (machineAccessRelay) {
          await settleBy(
            machineAccessRelay.suspend().catch(() => undefined),
            Date.now() + executionStopGraceMs,
          );
        }
        active.fileAbort.abort();
        await settleBy(Promise.allSettled(active.fileTasks), Date.now() + executionStopGraceMs);
        await settleBy(Promise.allSettled(active.steerTasks), Date.now() + executionStopGraceMs);
        // A refresh still on its way changes nothing once the execution is over.
        active.credentialLifetime.abort();
        const services = this.#keptUnits;
        if (services && this.#hostServicesOf)
          await settleBy(
            services.lookNow(context.threadId, context.runId),
            Date.now() + executionStopGraceMs,
          );
        else services?.look(context.threadId, context.runId);
        // A reusable session keeps its task work and loses this Run’s authority.
        const kept = warmEngine ? await this.#keepWarmEngine(active, warmEngine, terminal) : false;
        if (warmEngine && !kept) {
          // Everything the engine held ends with it; an unproven end holds the Thread once below.
          const ended = await this.#retireWarmEngine(warmEngine, { holdThread: false });
          termination = ended.termination;
          engineStopping = ended.proven ? undefined : ended.engineStopping;
          engineLastResort = ended.proven ? undefined : ended.lastResort;
        } else if (!kept) {
          // Without a reusable session, this execution owns the entire scope.
          const ended = await endOwnEngine();
          termination = ended.termination;
          engineStopping = ended.proven ? undefined : ended.engineStopping;
          engineLastResort = ended.proven ? undefined : ended.lastResort;
          if (!ended.proven && releaseRunPlugins) {
            this.#pluginPackageLeases.set(active.containmentScope, releaseRunPlugins);
            releaseRunPlugins = undefined;
          }
        }
      } catch (error) {
        termination = "unknown";
        terminal = failureEvent(this.#safeRunError(active, error), "runner_internal_error");
      }
      // A slow inventory scan must not spend the stop grace of a shared session
      // that already confirmed the interrupt. Decide reuse and containment first.
      if (workspace && this.#skillObserver && active.folders?.agentHome) {
        await this.#scanAgentHomeSkills(workspace.path, context.bindingGeneration).catch(
          () => undefined,
        );
      }
      if (releaseRunPlugins) await this.#releasePluginPackages(releaseRunPlugins);
      await this.#attachmentCache?.clear(context.threadId).catch(() => undefined);
      if (internalBinding) {
        this.#sessions.release({
          generation: internalBinding.generation,
          leaseToken: internalBinding.leaseToken,
          threadId: internalBinding.threadId,
        });
      }
      const finished = active.folders;
      delete active.folders;
      terminal ??= failureEvent("Runner execution ended unexpectedly", "runner_internal_error");
      if (!active.shutdown && !active.journal.discarded) active.journal.terminalPending = true;
      try {
        await this.#settleLiveStreams(active).catch(() => undefined);
        if (active.interrupted)
          terminal = { data: { status: "interrupted" }, type: "run.interrupted" };
        const engineScope = sharedEngineProcess
          ? "engine-" + context.harnessInstanceId
          : (warmEngine?.scope ?? active.containmentScope);
        const killedForMemory =
          terminal.type === "run.failed" &&
          terminal.data.code !== harnessUsageLimitFailureCode &&
          terminal.data.code !== harnessSessionBrokenFailureCode &&
          terminal.data.code !== "forbidden" &&
          terminal.data.code !== "unauthorized" &&
          this.#engineKilled(this.#containment.scope(engineScope)) &&
          this.#memoryKills?.claimKill(memoryKillsSince);
        this.#runMemory?.ended(context.runId);
        if (killedForMemory) {
          terminal = failureEvent(
            "The Run's engine was stopped by the kernel for lack of memory",
            runOutOfMemoryCode,
            "This Run ran out of memory and was stopped. What it did before then stays as it is.",
          );
        }
        // Signed in again since this engine started: the limit was the former login's, and ended with it.
        if (
          terminal.type === "run.failed" &&
          terminal.data.code === harnessUsageLimitFailureCode &&
          signInRevision !== this.#signInRevision(context.harnessInstanceId)
        )
          terminal = {
            ...terminal,
            data: { ...terminal.data, usageLimitResetAt: new Date().toISOString() },
          };
        if (
          terminal.type === "run.failed" &&
          !terminal.data.ownerMessage &&
          ["runner_execution_error", "runner_internal_error", "harness_protocol_error"].includes(
            terminal.data.code,
          )
        ) {
          terminal = {
            ...terminal,
            data: {
              ...terminal.data,
              ownerMessage:
                "The reply failed. " +
                terminal.data.message.replace(/([^.!?])$/u, "$1.") +
                " Check the last action before trying again.",
            },
          };
        }
        if (termination !== "proven") {
          terminal = failureEvent(
            "Stopping could not be confirmed. Something from this Run may still be running on that device. " +
              (terminal.type === "run.failed" ? terminal.data.message + " " : "") +
              "Check the task and try Stop again when the computer is connected.",
            runTerminationUnprovenCode,
          );
          const key = `${context.runId}:${context.bindingGeneration}`;
          this.#unverifiedRunEnds.set(key, {
            ...(engineStopping ? { engineStopped: settledFlag(engineStopping) } : {}),
            ...(active.journalError && active.journal.discarded
              ? { journalUndeliverable: true }
              : {}),
            scope: warmEngine?.scope ?? active.containmentScope,
            report: this.#stopReceipt(context, active.journal.events.nextOrdinal + 1),
          });
          // Hold the thread BEFORE emitting the unproven terminal event so no
          // follow-up Run, firing, or Watch can slip into the gap, and cover
          // both "unknown" and "unverifiable" containment proofs (W2).
          this.#holdUncontainedThread(
            context.threadId,
            context.runId,
            warmEngine?.scope ?? active.containmentScope,
            engineStopping,
            engineLastResort,
          );
        } else this.#endedAttempts.set(`${context.runId}:${context.bindingGeneration}`, "ended");
        if (terminal.type === "run.failed") {
          // The logger names the line `message`; the reason is `detail`.
          this.#logger?.error("run.failed", {
            code: terminal.data.code,
            detail: this.#scrubRunText(active, terminal.data.ownerMessage ?? terminal.data.message),
            driverKind: context.harness.driverKind,
            harnessInstanceId: context.harnessInstanceId,
            runId: context.runId,
            threadId: context.threadId,
          });
        }
        // Register before the terminal event can reach a person. No filesystem
        // work is awaited here, even if another reply is still being saved.
        if (
          command.saveReplyFolder &&
          command.folder &&
          asked &&
          finished?.agentHome &&
          context.taskPurpose === "task" &&
          context.personalContext &&
          context.personLineage &&
          !context.assignment &&
          !context.maintenance &&
          !context.voiceCall &&
          !active.shutdown &&
          !active.revoked &&
          !active.interruptionCause &&
          terminal.type === "run.completed"
        ) {
          const reply = { runId: context.runId, bindingGeneration: context.bindingGeneration };
          void this.replyFolders?.save(finished.agentHome, finished.workingDirectory, reply);
        }
        await this.#emit(active, terminal).catch((error: unknown) =>
          this.#logJournalError(active, error),
        );
      } finally {
        if (active.journal.terminalPending) {
          delete active.journal.terminalPending;
          this.#checkJournalDrains();
        }
      }
      active.voiceCall?.end();
      if (context.voiceCall)
        await rm(join(this.#voice.directory, `call-${context.runId}`), {
          recursive: true,
          force: true,
        });
      this.#runs.delete(context.runId);
      this.#askedAt = performance.now();
      this.#activityChanged();
      if (this.#threads.get(context.threadId) === context.runId) {
        this.#threads.delete(context.threadId);
      }
      // The Thread is free for its next turn; what the Host has not yet
      // acknowledged of this one is kept until it does.
      if (!active.journal.discarded && !journalSettled(active.journal)) {
        this.#settledRuns.set(
          context.runId,
          Object.assign(active, { settledAt: this.#executionNow() }),
        );
      } else {
        this.#stopJournalDelivery(active);
      }
    }
  }

  /** A parked engine has no Run authority. Its scope still belongs to this task. */
  async #keepWarmEngine(
    active: ActiveRun,
    engine: WarmEngine,
    terminal: HarnessDurableEvent | undefined,
  ): Promise<boolean> {
    const stopped = active.interrupted && terminal?.type === "run.interrupted";
    const unsafe = () =>
      active.revoked ||
      active.shutdown ||
      (active.abort.signal.aborted && !stopped) ||
      this.#draining ||
      !engine.credentialProxy.usable ||
      engine.session.usable === false;
    if (
      active.forcedStop !== undefined ||
      unsafe() ||
      active.pendingRequestIds.size > 0 ||
      (!stopped &&
        terminal?.type !== "run.completed" &&
        !(terminal?.type === "run.failed" && terminal.data.retryable))
    )
      return false;
    if ((await engine.session.releaseForReuse?.().catch(() => false)) !== true) return false;
    const expectedRoots = engine.session.engineProcess === "shared" ? 0 : 1;
    let roots = await this.#containment.liveRoots(engine.scope).catch(() => -1);
    // A command that ends while it is read leaves a look open. Work in the background starts and
    // ends many, and an open look here would end all of it, so another one may decide.
    for (let looks = 1; roots === "unverifiable" && !stopped && looks < 5; looks++) {
      await sleep(40);
      if (unsafe()) return false;
      roots = await this.#containment.liveRoots(engine.scope).catch(() => -1);
    }
    // Open in every look: something of the task cannot be read. A program under sudo never can be,
    // and a command that is just ending cannot either. Nothing says that it is gone, so its engine
    // is kept as with work that was counted, and its task lists it.
    const uncounted = roots === "unverifiable" && !stopped && this.#hostKeepsBackgroundWork;
    if (!uncounted && (typeof roots !== "number" || roots < expectedRoots)) return false;
    if (stopped && (expectedRoots !== 0 || roots !== 0)) return false;
    // The Run is over. What it left running keeps its authority for no further look.
    engine.credentialProxy.suspend();
    engine.browserCdpRelay.suspend();
    engine.authority.credentials = undefined;
    // Only what the Home has in its list can be stopped from there, so nothing else holds an engine.
    if (!stopped && this.#hostKeepsBackgroundWork) {
      const more = uncounted || Number(roots) > expectedRoots;
      await this.#background.follow(engine.scope, () => this.#detached(engine.scope), more);
    }
    if (!stopped && roots !== 0 && !this.#background.running(engine.scope)) {
      const listener = this.#hostKeepsBackgroundWork
        ? await this.#containment.listeningPort(engine.scope).catch(() => undefined)
        : undefined;
      if (listener)
        this.#background.listen(engine.scope, listener, () =>
          this.#containment.listeningPort(engine.scope),
        );
      else if (!uncounted && roots !== expectedRoots && !this.#background.keepsEngine(engine.scope))
        return false;
    }
    // A shared session can confirm Stop before the process check finishes.
    // If grace expired during that check, the next Run must also wait for
    // cleanup to prove it has finished with the scope it would reuse.
    if (active.forcedStop !== undefined && (!stopped || (await active.forcedStop) !== "proven"))
      return false;
    if (unsafe() || (stopped && this.#background.running(engine.scope))) return false;
    active.parked = true;
    // From here the engine is the pool's: nothing this Run does reaches it.
    delete active.credentialProxy;
    delete active.browserCdpRelay;
    await this.#warm.put(engine, {
      required: this.#runMemory?.required(),
      othersRunning: [...this.#runs.keys()].some((runId) => runId !== active.command.context.runId),
    });
    return true;
  }

  /**
   * What the agent detached. A process that ends while it is read leaves a look open, so a few are
   * taken. A computer that is slow to answer is not asked again: the Run's end waits for this.
   */
  async #detached(scope: string) {
    const began = Date.now();
    for (let looks = 1; ; looks++) {
      const found = await this.#containment.detached(scope).catch(() => undefined);
      if (found || looks === 5 || Date.now() - began > 1_000) return found;
      await sleep(40);
    }
  }

  /** Ends a warm engine and everything it held, proving its end on evidence. */
  async #retireWarmEngine(
    engine: WarmEngine,
    options?: { readonly holdThread?: boolean; readonly reason?: string },
  ): Promise<EngineSessionEndResult> {
    // What the agent detached ends with its engine. Seen once more now, its task hears of it.
    await this.#background.follow(engine.scope, () => this.#detached(engine.scope));
    this.#background.retiring(engine.scope);
    const ended = await this.#endEngineSession({
      abortLifetime: () => engine.lifetime.abort(new Error("Warm engine retired")),
      scope: engine.scope,
      session: engine.session,
    });
    this.#background.retire(engine.scope, ended.proven, options?.reason);
    await engine.browserCdpRelay.close().catch(() => undefined);
    await engine.credentialProxy.close().catch(() => undefined);
    await engine.machineAccess?.close().catch(() => undefined);
    if (ended.proven) await this.#releaseScopedPluginPackages(engine.scope);
    if (!ended.proven && options?.holdThread !== false) {
      this.#holdUncontainedThread(
        engine.threadId,
        null,
        engine.scope,
        ended.engineStopping,
        ended.lastResort,
      );
    }
    return ended;
  }

  async #releaseScopedPluginPackages(scope: string): Promise<void> {
    const release = this.#pluginPackageLeases.get(scope);
    if (!release) return;
    this.#pluginPackageLeases.delete(scope);
    await this.#releasePluginPackages(release);
  }

  async #releasePluginPackages(release: () => Promise<void>): Promise<void> {
    await release().catch(() => this.#logger?.error("Run plugin cache lease release failed"));
  }

  async #consumeHarnessEvents(
    active: ActiveRun,
    session: HarnessSession,
  ): Promise<HarnessDurableEvent | undefined> {
    for await (const event of withGeneratedImageReplies(
      withStoredImages(session.events, this.#imageStore),
    )) {
      if (isHarnessLiveEvent(event)) {
        if (
          active.inBackground &&
          !active.abort.signal.aborted &&
          event.data.text.length > 0 &&
          this.#executionNow() - active.lastDurableActivityAt >=
            this.#backgroundActivityCheckpointMs
        ) {
          await this.#emitDurable(active, { type: "run.phase", data: { phase: "background" } });
        }
        this.#appendLive(active, event);
        continue;
      }
      if (terminalEventTypes.has(event.type)) {
        if (active.pendingRequestIds.size > 0) {
          throw new Error("Harness emitted a terminal event with pending Requests");
        }
        return event;
      }
      if (event.type === "tool.completed") {
        for (const image of event.data.output.images ?? []) this.#publishStoredImage(image);
      }
      await this.#emitDurable(active, event);
    }
    return undefined;
  }

  #publishStoredImage(image: ToolOutputImage): void {
    if (
      dirname(image.path) !== this.#imageStore.directory ||
      this.#publishingImages.has(image.path) ||
      this.#publishingImages.size >= 8
    )
      return;
    const lifetime = this.#imagePublishLifetime.signal;
    this.#publishingImages.add(image.path);
    void (async () => {
      try {
        for (let attempt = 0; attempt < 2 && !lifetime.aborted; attempt++) {
          const connection = this.#connection;
          if (!connection?.publishOutputImage) return;
          const publishing = new AbortController();
          const signal = AbortSignal.any([lifetime, publishing.signal]);
          try {
            await withTimeout(connection.publishOutputImage(image, signal), 15_000, {
              signal,
              timeoutError: () => new Error("Output image publishing timed out"),
            });
            return;
          } catch {
            // The transcript can read the Runner's stored image.
          } finally {
            publishing.abort();
          }
        }
      } finally {
        this.#publishingImages.delete(image.path);
      }
    })();
  }

  #markRunWorking(active: ActiveRun): void {
    const firstOrdinal = active.command.context.firstOrdinal ?? 0;
    if (
      active.revoked ||
      active.journal.terminal ||
      active.journal.runWorking ||
      active.journal.events.nextOrdinal > firstOrdinal
    ) {
      return;
    }
    const { context } = active.command;
    active.journal.runWorking = {
      bindingGeneration: context.bindingGeneration,
      runId: context.runId,
      threadId: context.threadId,
      type: "runner.run-working",
    };
    void this.#pumpJournal(active);
  }

  /**
   * Streaming text goes to the Run's live buffer. A tool's live output keeps
   * its existing bound: the independent `tool.completed` carries the result.
   */
  #appendLive(active: ActiveRun, event: HarnessLiveEvent): void {
    switch (event.type) {
      case "assistant.delta":
        active.assistantMessageId ??= createId("message");
        active.live.append({ stream: "assistant" }, event.data.text);
        return;
      case "reasoning.delta":
        active.live.append({ blockId: event.data.blockId, stream: "reasoning" }, event.data.text);
        return;
      case "node.progress":
        active.live.replaceNode(event.data.nodeId, event.data.text);
        return;
      case "tool.delta": {
        const { callId, text } = event.data;
        const nodeId = active.toolNodeIds.get(callId);
        const key = {
          callId,
          stream: "tool" as const,
          ...(nodeId === undefined ? {} : { nodeId }),
        };
        if (active.saturatedToolDeltaCallIds.has(callId)) return;
        const emittedBytes = active.toolDeltaBytes.get(callId) ?? 0;
        const availableBytes = Math.max(0, toolDeltaContentMaxBytes - emittedBytes);
        const incomingBytes = utf8ByteLength(text);
        if (incomingBytes <= availableBytes) {
          active.toolDeltaBytes.set(callId, emittedBytes + incomingBytes);
          active.live.append(key, text);
          return;
        }
        active.saturatedToolDeltaCallIds.add(callId);
        active.toolDeltaBytes.set(callId, toolOutputTextMaxBytes);
        active.live.append(key, `${utf8Prefix(text, availableBytes)}${toolDeltaOmissionMarker}`);
        return;
      }
    }
  }

  /**
   * Every durable event of a Run follows the live text sent before it, so a
   * reader never sees a completion overtaken by the words it completes, and
   * the stream it completes starts again from nothing.
   */
  async #emitDurable(active: ActiveRun, event: HarnessDurableEvent): Promise<void> {
    if (event.type === "assistant.message.phase") {
      const durableId = active.driverMessageIds.get(event.data.messageId);
      if (!durableId) return;
      await this.#emit(active, { ...event, data: { ...event.data, messageId: durableId } });
      return;
    }
    void active.live.flush();
    const mapped: HarnessDurableEvent =
      event.type === "assistant.message"
        ? (() => {
            const durableId = active.assistantMessageId ?? event.data.messageId;
            active.driverMessageIds.set(event.data.messageId, durableId);
            return durableId === event.data.messageId
              ? event
              : { ...event, data: { ...event.data, messageId: durableId } };
          })()
        : event;
    await this.#emit(active, mapped);
    switch (event.type) {
      case "tool.started":
        if (event.data.nodeId) active.toolNodeIds.set(event.data.callId, event.data.nodeId);
        return;
      case "node.completed":
        active.live.complete({ nodeId: event.data.nodeId, stream: "node" });
        return;
      case "assistant.message":
        active.live.complete({ stream: "assistant" });
        delete active.assistantMessageId;
        return;
      case "reasoning.completed":
        if (event.data.nodeId) return;
        active.live.complete({ blockId: event.data.blockId, stream: "reasoning" });
        return;
      case "tool.completed":
        active.toolNodeIds.delete(event.data.callId);
        active.toolDeltaBytes.delete(event.data.callId);
        active.saturatedToolDeltaCallIds.delete(event.data.callId);
        active.live.complete({ callId: event.data.callId, stream: "tool" });
        return;
      default:
        return;
    }
  }

  /**
   * A Run that ends mid-stream keeps what its reader already saw. An answer
   * or reasoning block that never completed becomes durable here, before the
   * terminal event, from the same tail the reader holds; a tool's partial
   * output does not, because only the tool may say how it ended.
   */
  async #settleLiveStreams(active: ActiveRun): Promise<void> {
    void active.live.flush();
    for (const item of active.live.replacement()) {
      if (!item.text || item.op !== "replace") continue;
      const truncated = item.length > item.text.length;
      try {
        if (item.stream === "assistant") {
          // A message's durable limit is in serialized bytes, which a stream's
          // tail can exceed in many scripts; the newest text that fits is kept.
          const text = fittedTail(item.text, truncated, messageContentMaxSerializedBytes - 1_024);
          await this.#emit(active, {
            data: {
              content: [{ text, type: "text" }],
              messageId: active.assistantMessageId ?? createId("message"),
            },
            type: "assistant.message",
          });
        } else if (item.stream === "reasoning") {
          const text = fittedTail(
            item.text.slice(-reasoningCompletedMaxLength),
            truncated || item.text.length > reasoningCompletedMaxLength,
            pendingAgentEventMaxSerializedBytes - 4_096,
          );
          await this.#emit(active, {
            data: { blockId: item.blockId, text },
            type: "reasoning.completed",
          });
        }
      } catch (error) {
        // One stream that cannot be recorded must not cost the others, nor the
        // terminal event that follows; the reader keeps the live text it drew.
        this.#logger?.error("Runner could not record an unfinished stream", {
          error: safeMessage(error, this.#safeMessageOptions),
          runId: active.command.context.runId,
          stream: item.stream,
        });
      }
    }
    active.live.close();
  }

  async #emit(active: ActiveRun, original: HarnessDurableEvent): Promise<void> {
    const { journal } = active;
    const terminal = terminalEventTypes.has(original.type);
    if (terminal) {
      if ((active.shutdown && !journal.terminalPending) || journal.discarded) return;
      journal.terminalPending = true;
    }
    try {
      await journal.queue.run(() => this.#appendEvent(active, original));
    } finally {
      if (terminal) {
        delete journal.terminalPending;
        this.#checkJournalDrains();
      }
    }
    void this.#pumpJournal(active);
  }

  async #appendEvent(active: ActiveRun, original: HarnessDurableEvent): Promise<void> {
    // The terminal event is a Run's last: an engine still reporting after the
    // Runner ended it for its stop is not heard.
    if (active.journal.discarded || active.journal.terminal) return;
    if (original.type === "run.retry" && (!this.#hostSupportsRunRetry || active.interruptionCause))
      return;
    if (original.type === "assistant.message.phase" && !this.#hostSupportsMessagePhase) return;
    const gated: HarnessDurableEvent =
      original.type === "assistant.message" &&
      !this.#hostSupportsMessagePhase &&
      original.data.phase !== undefined
        ? (() => {
            const { phase: _phase, ...rest } = original.data;
            return { ...original, data: rest };
          })()
        : original;
    const outcome: HarnessDurableEvent =
      active.interruptionCause &&
      terminalEventTypes.has(gated.type) &&
      !(gated.type === "run.failed" && gated.data.code === runTerminationUnprovenCode)
        ? {
            type: "run.interrupted",
            data: { status: "interrupted", cause: active.interruptionCause },
          }
        : gated;
    const redaction =
      outcome.type === "run.failed" || outcome.type === "run.retry"
        ? this.#runRedactionContext(active)
        : undefined;
    const { held, start } = active.journal;
    const read = this.#liveRead(active.command.context.runId);
    for (const event of start.admit(fittedDurableEvent(outcome, redaction)))
      for (const recorded of held.admit(event, read))
        await this.#recordEvent(active, recorded.event, recorded.at);
    if (!held.thinks) {
      clearTimeout(active.thoughtTimer);
      delete active.thoughtTimer;
    } else if (!active.thoughtTimer) {
      active.thoughtTimer = setTimeout(() => {
        delete active.thoughtTimer;
        void this.#releaseHeld(active, (waiting) => waiting.releaseThoughts());
      }, thoughtHoldMs);
      active.thoughtTimer.unref();
    }
  }

  async #recordEvent(
    active: ActiveRun,
    event: HarnessDurableEvent,
    at = new Date(),
  ): Promise<void> {
    const { context } = active.command;
    const pending = PendingAgentEventV2Schema.parse({
      bindingGeneration: context.bindingGeneration,
      data: event.data,
      emittedAt: at.toISOString(),
      environmentId: context.environmentId,
      ordinal: active.journal.events.nextOrdinal,
      runId: context.runId,
      threadId: context.threadId,
      type: event.type,
    });
    const terminal = terminalEventTypes.has(event.type);
    try {
      await active.journal.events.append(pending);
    } catch (error) {
      if (!terminal || !(error instanceof RunJournalError)) throw error;
      this.#logJournalError(active, error);
      active.journal.events.keepTerminal(pending);
    }
    active.lastDurableActivityAt = this.#executionNow();
    if (event.type === "run.phase") active.inBackground = event.data.phase === "background";
    if (event.type === "run.started" || terminal) {
      active.engineUp?.();
      active.journal.runWorking = null;
    }
    if (terminal) {
      active.journal.terminal = pending;
      this.#alignRunEndReceipt(active);
    }
    if (event.type === "request.opened") active.pendingRequestIds.add(event.data.request.id);
    if (event.type === "request.cancelled") {
      active.cancelledRequestIds.add(event.data.requestId);
      active.pendingRequestIds.delete(event.data.requestId);
    }
  }

  async #stopNode(
    command: Extract<RunnerCommand, { type: "node.stop" }>,
  ): Promise<CommandDecision> {
    const active = this.#runs.get(command.runId);
    if (
      !active ||
      active.settling ||
      active.abort.signal.aborted ||
      active.command.context.threadId !== command.threadId ||
      active.command.context.bindingGeneration !== command.bindingGeneration
    )
      return reject("conflict", "Subagent stop targets an inactive attempt", false);
    if (
      !this.#harnesses.driverCapabilities(active.command.context.harness.driverKind)
        ?.subagentStop ||
      !active.session?.stopNode
    )
      return reject("conflict", "This engine cannot stop a subagent separately", false);
    await active.session.stopNode(command.nodeId);
    return { status: "accepted" };
  }

  async #interrupt(
    runId: RunId,
    threadId: ThreadId,
    sink: RunnerMessageSink,
    bindingGeneration?: number,
  ): Promise<CommandDecision> {
    if (bindingGeneration !== undefined) {
      const key = `${runId}:${bindingGeneration}`;
      const pending = this.#unverifiedRunEnds.get(key);
      if (pending) {
        if (pending.report.event.threadId !== threadId)
          return reject("forbidden", "Interrupt targets a different thread", false);
        const hold = this.#uncontainedThreads.get(threadId);
        // Never treat process containment evidence collected before the shared
        // engine finished stopping as proof that the Run stopped.
        if (
          pending.engineStopped?.done === false ||
          (hold !== undefined && [...hold.engineStops].some((stop) => !stop.done))
        ) {
          return reject("conflict", "Run containment could not be verified", true);
        }
        const proof = await this.#containment.terminate(pending.scope).catch(() => "unknown");
        if (proof !== "proven")
          return reject("conflict", "Run containment could not be verified", true);
        if (hold && this.#uncontainedThreads.get(threadId) === hold) {
          if (hold.scopes.delete(pending.scope)) {
            await this.#releaseScopedPluginPackages(pending.scope);
          }
          if (hold.scopes.size === 0 && [...hold.engineStops].every((stop) => stop.done)) {
            hold.cancel();
            this.#uncontainedThreads.delete(threadId);
            this.#background.ended(threadId);
          }
        }
        if (this.#unverifiedRunEnds.get(key) === pending) {
          this.#confirmRunEnd(key, pending, sink);
        }
        return { status: "accepted" };
      }
    }
    const active = this.#runs.get(runId);
    const existingThreadId = active?.command.context.threadId;
    if (existingThreadId && existingThreadId !== threadId) {
      return reject("forbidden", "Interrupt targets a different thread", false);
    }
    // A restart stops the attempt it replaces and never the one taking over.
    if (
      active &&
      bindingGeneration !== undefined &&
      active.command.context.bindingGeneration !== bindingGeneration
    ) {
      return { status: "accepted" };
    }
    // Host commands are delivered on one ordered connection. An execute which
    // preceded this interrupt is already active; an execute which follows it
    // is rejected by the Host registry's causal dispatch fence. Keeping a
    // second process-lifetime tombstone here would only duplicate authority
    // state and retain completed identifiers forever.
    if (!active) return { status: "accepted" };
    // The Host has already revoked the Run's grant.
    active.interrupted = true;
    this.#background.stop(active.command.context.threadId);
    this.#endLocalAccess(active);
    active.abort.abort(new Error("Run was interrupted"));
    return { status: "accepted" };
  }

  /**
   * Keeps a long Run's Host tokens fresh. The Host answers with new tokens
   * while the Run's grant stands, or null once it has ended, which ends the
   * Run's local access too. No answer leaves the current tokens, which still
   * have half their life, and asks again sooner.
   */
  #scheduleCredentialRefresh(active: ActiveRun, afterMs: number | undefined): void {
    if (afterMs === undefined) return;
    const retryMs = Math.max(1_000, Math.min(afterMs / 4, 30_000));
    const { signal } = active.credentialLifetime;
    const ended = () => signal.aborted || active.abort.signal.aborted;
    const schedule = (delayMs: number) => {
      if (ended()) return;
      const cancel = this.#credentialRefreshClock.schedule(() => {
        signal.removeEventListener("abort", cancel);
        void refresh();
      }, delayMs);
      signal.addEventListener("abort", cancel, { once: true });
    };
    const refresh = async (): Promise<void> => {
      if (ended()) return;
      const fresh = await this.#connection
        ?.refreshRunCredentials?.(active.command.context.runId)
        .catch(() => undefined);
      // The answer to a refresh asked during the execution may arrive after
      // it ended, when its engine may already serve another Run.
      if (ended()) return;
      if (fresh === null) {
        this.#endLocalAccess(active);
        return;
      }
      if (fresh) active.credentials?.replace(fresh);
      schedule(fresh ? afterMs : retryMs);
    };
    schedule(afterMs);
  }

  #interruptTrigger(
    occurrenceId: TriggerOccurrenceId,
    executionGeneration?: number,
  ): CommandDecision {
    const active = this.#triggerPrograms.get(occurrenceId);
    if (
      active &&
      (executionGeneration === undefined ||
        active.command.context.executionGeneration === executionGeneration)
    ) {
      active.abort.abort(new Error("Trigger execution authority was revoked"));
    }
    return { status: "accepted" };
  }

  async #resolveRequest(
    command: Extract<RunnerCommand, { type: "request.resolve" }>,
  ): Promise<CommandDecision> {
    const { runId, requestId, response, bindingGeneration } = command;
    const active = this.#runs.get(runId);
    const session = active?.session;
    if (!session) return reject("not_found", "Active run was not found", false);
    if (
      (bindingGeneration !== undefined &&
        active.command.context.bindingGeneration !== bindingGeneration) ||
      !active.pendingRequestIds.has(requestId)
    )
      return reject("not_found", "Request is no longer live in this execution", false);
    // Let ordered inbound controls run before handing off the answer.
    await new Promise<void>((resolve) => setImmediate(resolve));
    if (
      this.#runs.get(runId) !== active ||
      active.session !== session ||
      active.requestAnswersRevoked ||
      active.settling ||
      active.abort.signal.aborted ||
      !active.pendingRequestIds.delete(requestId)
    ) {
      return reject("not_found", "Request is no longer live in this execution", false);
    }
    // Once the Runner delivers the answer to the engine, a later Stop races an admitted effect.
    try {
      await session.resolveRequest(requestId, response);
      return { status: "accepted" };
    } catch (error) {
      // A `bad_request` rejection means the harness refused the answer before
      // consuming the pending prompt; restore the pending entry while the Run is
      // still live so the person can submit a corrected answer.
      if (
        error instanceof OpensteerError &&
        error.code === "bad_request" &&
        this.#runs.get(runId) === active &&
        active.session === session &&
        !active.requestAnswersRevoked &&
        !active.settling &&
        !active.abort.signal.aborted &&
        !active.cancelledRequestIds.has(requestId)
      ) {
        active.pendingRequestIds.add(requestId);
        return reject("bad_message", this.#safeRunError(active, error), false);
      }
      return reject("not_found", this.#safeRunError(active, error), false);
    }
  }

  #runRedactionContext(active: ActiveRun): RunDiagnosticRedaction {
    const rawEnvironment = active.environment;
    const proxiedSecret = active.proxiedSecret;
    const runToken = active.credentials?.run;
    if (
      active.redaction &&
      active.redaction.environment === rawEnvironment &&
      active.redaction.proxiedSecret === proxiedSecret &&
      active.redaction.runToken === runToken
    ) {
      return active.redaction.value;
    }
    const environment = rawEnvironment ?? process.env;
    const tokens = [proxiedSecret ?? "", runToken ?? "", active.command.context.runToken].filter(
      Boolean,
    );
    const shortSecrets = [
      ...new Set([
        ...shortNamedSecrets(environment, 4),
        ...shortNamedSecrets(process.env, 4),
        ...tokens.filter((token) => token.length > 0 && token.length < 4),
      ]),
    ].sort((left, right) => right.length - left.length);
    const secrets = [
      ...new Set([
        ...this.#safeMessageOptions.secrets,
        ...engineDiagnosticSecrets(process.env, 4),
        ...engineDiagnosticSecrets(environment, 4),
        ...tokens.filter((token) => token.length >= 4),
      ]),
    ].sort((left, right) => right.length - left.length);
    const value: RunDiagnosticRedaction = { secrets, shortSecrets };
    active.redaction = {
      runToken,
      environment: rawEnvironment,
      proxiedSecret,
      value,
    };
    return value;
  }

  #scrubRunText(
    active: ActiveRun,
    text: string,
    suppressedMessage = suppressedRunFailureMessage,
  ): string {
    return sanitizeRunDiagnosticText(text, this.#runRedactionContext(active), suppressedMessage);
  }

  #safeRunError(active: ActiveRun, error: unknown): string {
    const redaction = this.#runRedactionContext(active);
    const message = safeMessage(error, { ...this.#safeMessageOptions, secrets: redaction.secrets });
    return redaction.shortSecrets.some((secret) => message.includes(secret))
      ? suppressedRunFailureMessage
      : message;
  }

  async #steer(
    command: Extract<RunnerCommand, { readonly type: "run.steer" }>,
  ): Promise<CommandDecision> {
    const active = this.#runs.get(command.runId);
    if (!active) return reject("not_found", "Active run was not found", false);
    if (active.settling) return reject("conflict", "Run is finishing", false);
    if (active.command.context.threadId !== command.threadId) {
      return reject("forbidden", "Steer targets a different thread", false);
    }
    const steer = active.session?.steer;
    if (!active.session || !steer) {
      return reject("conflict", "Harness does not support steering", false);
    }
    const task = this.#deliverSteer(active, command, steer);
    active.steerTasks.add(task);
    try {
      return await task;
    } finally {
      active.steerTasks.delete(task);
    }
  }

  async #deliverSteer(
    active: ActiveRun,
    command: Extract<RunnerCommand, { readonly type: "run.steer" }>,
    steer: NonNullable<HarnessSession["steer"]>,
  ): Promise<CommandDecision> {
    try {
      const hasArtifacts = command.input.content.some((part) => part.type === "artifact");
      const attachments = hasArtifacts
        ? await this.#prepareAttachments(
            active,
            this.#canDeliverMessageAttachments(active.command.context.harness.driverKind)
              ? null
              : undefined,
            command.threadId,
            [command.input],
          )
        : new Map<string, ResolvedAttachment>();
      await steer.call(active.session, {
        attachments,
        input: command.input,
        signal: active.abort.signal,
      });
    } catch (error) {
      if (error instanceof HarnessSteerDeliveryUnknownError) {
        return { message: this.#safeRunError(active, error), status: "uncertain" };
      }
      return reject("conflict", this.#safeRunError(active, error), false);
    }
    try {
      await this.#emit(active, {
        data: { messageId: command.input.messageId },
        type: "message.injected",
      });
    } catch (error) {
      // The provider already accepted the message. Losing the durable receipt
      // cannot be presented as a refusal or cause the input to run again.
      return { message: this.#safeRunError(active, error), status: "uncertain" };
    }
    return { status: "accepted" };
  }

  async #prepareAttachments(
    active: ActiveRun,
    inventory: RunAttachmentPlan | null | undefined,
    threadId: ThreadId,
    inputs: readonly {
      readonly content: readonly { readonly type: string; readonly artifactId?: string }[];
    }[],
    signal: AbortSignal = active.abort.signal,
  ): Promise<ReadonlyMap<string, ResolvedAttachment>> {
    const required = new Set<string>();
    for (const input of inputs) {
      for (const part of input.content) {
        if (part.type !== "artifact") continue;
        if (!part.artifactId) throw new Error("Attachment unknown is not authorized for this Run");
        required.add(part.artifactId);
      }
    }
    const context = active.command.context;
    let attachments: ReadonlyMap<string, ResolvedAttachment> = new Map();
    if (inventory !== undefined) {
      if (!this.#attachmentCache || !this.#canDeliverMessageAttachments(context.harness.driverKind))
        throw new Error(
          "Runner attachment capability is not configured for this engine and boundary",
        );
      attachments = await this.#attachmentCache.prepare({
        inventory,
        required,
        signal,
        threadId,
        token: () => active.credentials?.run ?? context.runToken,
      });
    }
    for (const id of required) {
      if (!attachments.has(id)) throw new Error(`Attachment ${id} is not authorized for this Run`);
    }
    return attachments;
  }

  /**
   * Everything the Runner needs to resolve one profile's private storage. The
   * environment is part of it because a driver-shared store is the ambient
   * provider home, which the harness environment may relocate.
   */
  async #providerStateOptions(driverKind: HarnessId): Promise<HarnessProviderStateOptions> {
    return {
      environment: await this.#harnessEnvironment(driverKind),
      privateStateRoot: this.#dataDirectory,
      stateDirectory: this.#privateStateDirectory,
      storeScope: this.#harnesses.providerStoreScope(driverKind),
    };
  }

  /**
   * An engine process several of the account's Runs share: it carries no Run's
   * scope, so stopping one Run never sweeps it, and a dead Runner's is reaped
   * with its boot.
   */
  async #sharedEngineLaunch(
    harnessInstanceId: HarnessInstanceId,
    environment: Readonly<Record<string, string>>,
  ): Promise<HarnessSharedEngineLaunch> {
    const workingDirectory = join(this.#privateStateDirectory, "engines", harnessInstanceId);
    await mkdir(workingDirectory, { mode: 0o700, recursive: true });
    const scopeId = `engine-${harnessInstanceId}`;
    this.#sharedEngineScopes.add(scopeId);
    return {
      environment,
      workingDirectory,
      wrapProcessLaunch: this.#containment.wrap(scopeId, (launch) => launch),
    };
  }

  #ensureInstallDirectoriesOnPath(): void {
    const userHome = process.platform === "win32" ? process.env.USERPROFILE : process.env.HOME;
    const currentPath = process.env.PATH ?? "";
    if (!userHome || !currentPath.trim()) return;
    const entries = currentPath.split(delimiter).filter(Boolean);
    const installDirs = new Set<string>([".local/bin"]);
    for (const entry of harnessCatalog) {
      if ("installDirectories" in entry && entry.installDirectories) {
        for (const dir of entry.installDirectories) installDirs.add(dir);
      }
    }
    let added = false;
    for (const relativeDir of installDirs) {
      const candidate = join(userHome, relativeDir);
      if (!entries.includes(candidate) && existsSync(candidate)) {
        entries.push(candidate);
        added = true;
      }
    }
    if (added) {
      process.env.PATH = entries.join(delimiter);
    }
  }

  /**
   * Re-checks any currently unavailable drivers after ensuring home-relative
   * install directories (e.g. `~/.fx/bin`, `~/.local/bin`) are on `PATH`.
   * When an externally installed CLI becomes runnable, triggers the safe
   * engine-readiness refresh (`#notifyEnginesChanged`) so the Host can seed
   * its default ambient account without restarting Desktop.
   */
  async recheckExternalDriverAvailability(driverKind?: HarnessId): Promise<boolean> {
    return this.#recheckExternalDriverAvailability(driverKind);
  }

  async #recheckExternalDriverAvailability(driverKind?: HarnessId): Promise<boolean> {
    if (this.#draining || this.#installationLifetime.signal.aborted) return false;
    this.#ensureInstallDirectoriesOnPath();
    const candidates = driverKind
      ? this.#harnesses.listDrivers().filter((driver) => driver.kind === driverKind)
      : this.#harnesses.listDrivers();
    let changed = false;
    for (const driver of candidates) {
      const wasRunnable = this.#lastRunnableDrivers.has(driver.kind);
      if (!wasRunnable) {
        await this.#harnesses.invalidateDriver(driver.kind);
        if (this.#harnesses.canRunDriver(driver.kind)) {
          this.#lastRunnableDrivers.add(driver.kind);
          changed = true;
          this.#refreshDriverInstallation(driver.kind, undefined, true);
        }
      } else if (!this.#harnesses.canRunDriver(driver.kind)) {
        this.#lastRunnableDrivers.delete(driver.kind);
        changed = true;
      }
    }
    if (changed) {
      this.#notifyEnginesChanged();
    }
    return changed;
  }

  async #invalidateAmbientDriver(
    driverKind: string,
    kind: "credential" | "install" = "credential",
  ): Promise<void> {
    if (this.#draining || this.#installationLifetime.signal.aborted) return;
    const availabilityChanged = await this.#recheckExternalDriverAvailability(
      driverKind as HarnessId,
    );
    if (kind === "install" && !availabilityChanged) {
      await this.#harnesses.invalidateDriver(driverKind as HarnessId);
      this.#refreshDriverInstallation(driverKind as HarnessId, undefined, true);
      this.#notifyEnginesChanged();
    }
    const affected: HarnessInstanceId[] = [];
    const observedAt = Date.now();
    for (const { definition } of this.#harnesses.listInstances()) {
      if (definition.driverKind !== driverKind || definition.stateKind !== "ambient") continue;
      affected.push(definition.id);
      if (kind === "credential") {
        this.#ambientCredentialUpdatedAt.set(definition.id, {
          at: observedAt,
          driverKind: definition.driverKind,
        });
      }
      this.#harnesses.recycle(definition.id);
      this.#pendingHarnessCatalogInvalidations.add(definition.id);
    }
    if (affected.length === 0) return;
    await this.#publishPendingHarnessCatalogInvalidations();
  }

  async #harnessEnvironment(driverKind: HarnessId): Promise<Readonly<Record<string, string>>> {
    const catalogEntry = harnessCatalogEntry(driverKind);
    const engineVariables = new Set<string>([
      ...this.#harnesses.environmentVariables(driverKind),
      ...(catalogEntry?.userEnvironmentVariables ?? []),
      ...(catalogEntry?.secretEnvironmentVariables ?? []),
    ]);
    return {
      ...(this.#runMemory ? sharedComputerEnvironment(driverKind) : {}),
      ...harnessProcessEnvironment(process.env, engineVariables, process.platform),
    };
  }
}

/** What a harness process inherits from the Runner: process setup and its engine's own variables. */
export function harnessProcessEnvironment(
  source: NodeJS.ProcessEnv,
  engineVariables: Iterable<string>,
  platform: NodeJS.Platform,
): Readonly<Record<string, string>> {
  return Object.freeze(
    selectEnvironment(
      source,
      [
        "ANDROID_HOME",
        "ANDROID_SDK_ROOT",
        "APPDATA",
        "ASDF_DATA_DIR",
        "ASDF_DIR",
        "AZURE_CONFIG_DIR",
        "BUN_INSTALL",
        "CARGO_HOME",
        "DBUS_SESSION_BUS_ADDRESS",
        "DISPLAY",
        "FNM_DIR",
        "FNM_MULTISHELL_PATH",
        "GH_CONFIG_DIR",
        "GIT_CONFIG_GLOBAL",
        "GLAB_CONFIG_DIR",
        "GOPATH",
        "GOROOT",
        "HOME",
        "HOMEBREW_CELLAR",
        "HOMEBREW_PREFIX",
        "HOMEBREW_REPOSITORY",
        "JAVA_HOME",
        "LANG",
        "LC_ALL",
        "LC_CTYPE",
        "LOCALAPPDATA",
        "LOGNAME",
        "MISE_DATA_DIR",
        "__MISE_DIFF",
        "NVM_DIR",
        // How the engine reaches the network, for every task: it is transport,
        // not the person's configuration.
        ...networkEnvironmentNames,
        "PATH",
        "PNPM_HOME",
        "PYENV_ROOT",
        "RUSTUP_HOME",
        "SHELL",
        "SSH_AUTH_SOCK",
        "TEMP",
        "TERM",
        "TMP",
        "TMPDIR",
        "USER",
        "USERPROFILE",
        "VOLTA_HOME",
        "WAYLAND_DISPLAY",
        "XDG_CONFIG_HOME",
        "XDG_CURRENT_DESKTOP",
        "XDG_DATA_HOME",
        "XDG_RUNTIME_DIR",
        "XDG_SESSION_DESKTOP",
        "XDG_SESSION_TYPE",
        "XDG_STATE_HOME",
        ...engineVariables,
      ],
      platform,
    ),
  );
}

function catalogErrorDetail(error: unknown, messageOptions = safeMessageOptions): string {
  if (error instanceof z.ZodError) {
    const first = error.issues[0];
    const path = first?.path.length ? first.path.join(".") : "";
    const detail = first?.message
      ? `${path ? `${path}: ` : ""}${first.message}`
      : "Unexpected catalog format";
    return safeMessage(new Error(`Invalid AI engine catalog (${detail})`), {
      ...messageOptions,
      singleLine: true,
    })
      .slice(0, 500)
      .toWellFormed();
  }
  return safeMessage(error, messageOptions).slice(0, 500).toWellFormed();
}

/**
 * Represents one profile's inspection failure as data. Reporting it keeps the
 * Host's authoritative inspection alive for every other profile.
 */
export function errorCatalog(
  definition: Pick<HarnessInstanceDefinition, "driverKind" | "id">,
  error: unknown,
  messageOptions = safeMessageOptions,
): HarnessInstanceCatalog {
  return HarnessInstanceCatalogSchema.parse({
    connections: [],
    detail: catalogErrorDetail(error, messageOptions),
    driverKind: definition.driverKind,
    harnessInstanceId: definition.id,
    models: [],
    setupMethods: [],
    status: "error",
  });
}

/**
 * An installation the computer's one preference covers, reporting it as it is
 * now: a report can be built before the preference changes and sent after,
 * as an update's progress and outcome are.
 */
function withAutomaticUpdates(
  installation: HarnessInstallation,
  enabled: boolean | undefined,
): HarnessInstallation {
  return installation.automaticUpdates === undefined ||
    enabled === undefined ||
    installation.automaticUpdates === enabled
    ? installation
    : { ...installation, automaticUpdates: enabled };
}

function reject(
  code: ProtocolError["code"],
  message: string,
  retryable: boolean,
  options?: { readonly reason?: string; readonly secrets?: readonly string[] },
): CommandDecision {
  const secrets = options?.secrets ?? safeMessageOptions.secrets;
  return {
    error: {
      code,
      message: redactNetworkCredentials(message, secrets).slice(0, 2_000).toWellFormed(),
      ...(options?.reason ? { reason: options.reason } : {}),
      retryable,
    },
    status: "rejected",
  };
}

/**
 * A Runner that cannot run Trigger programs must not start at all: the Node
 * executable and native filesystem helper are resolved before the runtime
 * exists, so their absence here is a composition bug rather than a runtime condition.
 */
export function scriptEventFromTriggerEvent(
  context: Extract<RunnerCommand, { readonly type: "trigger.execute" }>["context"],
): AutomationScriptEvent {
  const { event } = context;
  const base = {
    automationId: context.triggerId,
    firedAt: event.receivedAt,
    firingId: context.occurrenceId,
    kind: event.source.kind,
    taskId: event.trigger.anchorThreadId,
    ...(event.payload !== undefined ? { payload: event.payload } : {}),
  } as const;
  if (event.source.kind === "schedule") {
    return { ...base, kind: "schedule", scheduledFor: event.source.scheduledFor };
  }
  if (event.source.kind === "webhook") {
    return {
      ...base,
      kind: "webhook",
      request: {
        headers: event.source.headers,
        method: event.source.method,
        path: event.source.path ?? "/hooks/v1",
        query: event.source.query ?? {},
      },
    };
  }
  return base;
}

function scriptExecutorFor(
  options: Pick<RunnerRuntimeOptions, "nativeFsHelperBinary" | "nodeExecutable">,
  privateStateDirectory: string,
  cli: OpensteerCli,
): AutomationScriptExecutor {
  if (!options.nodeExecutable || !options.nativeFsHelperBinary) {
    throw new TypeError(
      "RunnerRuntime requires a verified nodeExecutable and nativeFsHelperBinary for automation scripts",
    );
  }
  return new AutomationScriptExecutor({
    cli,
    nativeFsHelperBinary: options.nativeFsHelperBinary,
    nodeExecutable: options.nodeExecutable,
    privateDirectory: resolve(privateStateDirectory, "automation-scripts"),
  });
}

/**
 * How far ahead of now a lease reaches, less a margin for clock drift and the
 * time a renewal takes to arrive, so the Runner always stops first.
 */
function leaseLeadMs(leaseMs: number): number {
  return leaseMs - Math.min(5_000, Math.floor(leaseMs / 4));
}

/** Waits for `work`, but no longer than a stopped Run's grace. */
const boundPassed = Symbol("bound passed");

/**
 * Retires ONLY the shared engine process that a failing session or open
 * attached to. If no scoped retirement is available, or retirement itself
 * fails, the promise stays unsettled so the Run's end stays unknown.
 */
function retireSessionEngineOrNever(
  retireEngine: ((reason: string) => Promise<void>) | undefined,
  reason: string,
): Promise<void> {
  if (!retireEngine) return new Promise<void>(() => undefined);
  return retireEngine(reason).catch(() => new Promise<void>(() => undefined));
}

function retireOpenFailureOrNever(error: unknown, reason: string): Promise<void> {
  const retire = error instanceof HarnessStopUnprovenError ? error.retireEngine : undefined;
  return retireSessionEngineOrNever(retire, reason);
}

/**
 * A session's stop, settling once it has. On a shared engine the stop is the
 * only evidence the session's work ended; if it fails, the Runner retires ONLY
 * that session's shared engine and waits for its process to exit, or keeps the
 * end unknown if scoped retirement is unavailable or fails.
 */
function stopEvidence(session: HarnessSession): Promise<void> {
  const stopping = session.stop();
  return session.engineProcess === "shared"
    ? stopping.catch(() =>
        retireSessionEngineOrNever(
          session.retireEngine ? (reason) => session.retireEngine!(reason) : undefined,
          "A stopped session on the shared engine did not settle cleanly, so its engine was ended",
        ),
      )
    : stopping.catch(() => undefined);
}

/** The work's value if it settles by `deadline`, or `boundPassed`. */
async function settleBy<T>(work: Promise<T>, deadline: number): Promise<T | typeof boundPassed> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<typeof boundPassed>((resolve) => {
        timer = setTimeout(() => resolve(boundPassed), Math.max(0, deadline - Date.now()));
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Whether `work` has settled, read without waiting. */
function settledFlag(work: Promise<unknown>): {
  readonly done: boolean;
  readonly settled: Promise<void>;
} {
  const flag = {
    done: false,
    settled: Promise.resolve(),
  };
  flag.settled = work.then(
    () => {
      flag.done = true;
    },
    () => {
      flag.done = true;
    },
  );
  return flag;
}

/**
 * The containment scope of one execution. A restarted Run's attempts share its
 * ID, and the stop of one must never reach the next.
 */
function runExecutionId(context: {
  readonly bindingGeneration: number;
  readonly runId: RunId;
}): string {
  return `${context.runId}-${context.bindingGeneration}`;
}

function journalSettled(journal: RunReports): boolean {
  return journal.events.empty && journal.sessionBound === null;
}

/** The durable bound on one reasoning block's text, in UTF-16 units. */
const reasoningCompletedMaxLength = 300_000;

/**
 * The event as it can be recorded. What an engine reports — its reasoning, an
 * answer, a tool call's input, what it asks, why it failed — can be longer
 * than its durable record may be; failing the Run over that would discard the
 * work, so the text is cut to fit, saying it was cut. Every engine's events
 * pass through here.
 */
interface RunDiagnosticRedaction {
  readonly secrets: readonly string[];
  readonly shortSecrets: readonly string[];
}

function sanitizeRunDiagnosticText(
  text: string,
  redaction: RunDiagnosticRedaction,
  suppressedMessage: string,
): string {
  const redacted = redactNetworkCredentials(text, redaction.secrets);
  return redaction.shortSecrets.some((secret) => redacted.includes(secret))
    ? suppressedMessage
    : redacted;
}

function fittedDurableEvent(
  event: HarnessDurableEvent,
  redaction?: RunDiagnosticRedaction,
): HarnessDurableEvent {
  switch (event.type) {
    case "node.message": {
      const text = fittedHead(
        event.data.text,
        pendingAgentEventMaxSerializedBytes - 8_192,
        executionNodeMessageMaxLength,
      );
      return text === event.data.text ? event : { ...event, data: { ...event.data, text } };
    }
    case "reasoning.completed": {
      const text = fittedHead(
        event.data.text,
        pendingAgentEventMaxSerializedBytes - 8_192,
        reasoningCompletedMaxLength,
      );
      return text === event.data.text ? event : { ...event, data: { ...event.data, text } };
    }
    case "assistant.message": {
      const content = fittedContent(event.data.content);
      return content === event.data.content
        ? event
        : { ...event, data: { ...event.data, content } };
    }
    case "tool.started": {
      const redacted = redactToolArgumentsForStorage(event.data.arguments, event.data.tool);
      const args = createToolArguments(redacted);
      return args === event.data.arguments
        ? event
        : { ...event, data: { ...event.data, arguments: args } };
    }
    case "request.opened": {
      const { request } = event.data;
      return {
        ...event,
        data: { request: { ...request, presentation: fittedPresentation(request.presentation) } },
      };
    }
    case "run.retry": {
      const redacted = redaction
        ? sanitizeRunDiagnosticText(event.data.message, redaction, suppressedRunRetryMessage)
        : event.data.message;
      const message = utf8Prefix(redacted, runRetryMessageMaxLength);
      return message === event.data.message
        ? event
        : { ...event, data: { ...event.data, message } };
    }
    case "run.failed":
      return {
        ...event,
        data: {
          ...event.data,
          // An engine's error can quote a proxy address or Run-scoped secret.
          message: fittedText(
            redaction
              ? sanitizeRunDiagnosticText(
                  event.data.message,
                  redaction,
                  suppressedRunFailureMessage,
                )
              : event.data.message,
            runFailureMessageMaxLength,
          ),
          ...(event.data.ownerMessage !== undefined
            ? {
                ownerMessage: fittedText(
                  redaction
                    ? sanitizeRunDiagnosticText(
                        event.data.ownerMessage,
                        redaction,
                        suppressedRunFailureMessage,
                      )
                    : event.data.ownerMessage,
                  runFailureMessageMaxLength,
                ),
              }
            : {}),
        },
      };
    default:
      return event;
  }
}

/**
 * A Request as it can be shown. An engine words what it asks itself — the
 * command it wants to run, its question and the choices it offers — and the
 * person still answers what was asked, from the start and end of it. What
 * identifies an answer is never cut.
 */
function fittedPresentation(presentation: RequestPresentation): RequestPresentation {
  const line = (text: string, maxLength: number) =>
    fittedHead(text, Number.MAX_SAFE_INTEGER, maxLength);
  const description = (text: string | undefined) =>
    text === undefined ? {} : { description: fittedText(text, requestChoiceTextMaxLength) };
  const shown = {
    ...(presentation.detail === undefined
      ? {}
      : { detail: fittedText(presentation.detail, requestTextMaxLength) }),
    title: line(presentation.title, requestTitleMaxLength),
  };
  switch (presentation.kind) {
    case "choice":
      return {
        ...presentation,
        ...shown,
        options: presentation.options.map((option) => ({
          ...option,
          ...description(option.description),
          label: line(option.label, requestLabelMaxLength),
        })),
      };
    case "form":
      return {
        ...presentation,
        ...shown,
        fields: presentation.fields.map((field) => ({
          ...field,
          ...(field.choices === undefined
            ? {}
            : {
                choices: field.choices.map((choice) => ({
                  ...choice,
                  ...description(choice.description),
                  label: line(choice.label, requestChoiceTextMaxLength),
                })),
              }),
          ...(field.label === undefined ? {} : { label: line(field.label, requestLabelMaxLength) }),
          prompt: fittedText(field.prompt, requestTextMaxLength),
        })),
      };
    case "external":
      return { ...presentation, ...shown };
  }
}

/**
 * `text` within `maxLength` UTF-16 units, keeping its head and tail around a
 * marker saying how much was cut. No character takes fewer UTF-8 bytes than
 * UTF-16 units, so the cut, made in bytes, fits the length.
 */
function fittedText(text: string, maxLength: number): string {
  return text.length <= maxLength
    ? text
    : utf8HeadAndTail(new TextEncoder().encode(text), maxLength - 64).text;
}

/**
 * Message content within its schema: each text part within a part's length,
 * and the whole within its serialized size. When the whole is too large, the
 * text parts share what the structure around them leaves, the shorter ones
 * keeping all of theirs; each cut part says it was cut.
 */
function fittedContent(content: ContentPart[]): ContentPart[] {
  const serializedBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");
  const budget = messageContentMaxSerializedBytes - 1_024;
  const fitsPart = (part: ContentPart) =>
    part.type !== "text" ||
    (part.text.length <= messageTextPartMaxLength && part.text.isWellFormed());
  if (content.every(fitsPart) && serializedBytes(content) <= budget) return content;
  const parts = content.map((part) =>
    part.type === "text"
      ? { ...part, text: fittedHead(part.text, Number.MAX_SAFE_INTEGER, messageTextPartMaxLength) }
      : part,
  );
  if (serializedBytes(parts) <= budget) return parts;
  // Each text value is measured with its quotes, which the structure with
  // empty texts already counts once per part.
  const structure = serializedBytes(
    parts.map((part) => (part.type === "text" ? { ...part, text: "" } : part)),
  );
  const texts = parts
    .flatMap((part, index) =>
      part.type === "text" ? [{ bytes: serializedBytes(part.text) - 2, index }] : [],
    )
    .sort((left, right) => left.bytes - right.bytes);
  let available = Math.max(0, budget - structure);
  const allotted = new Map<number, number>();
  texts.forEach(({ bytes, index }, position) => {
    const share = Math.floor(available / (texts.length - position));
    const given = Math.min(bytes, share);
    allotted.set(index, given);
    available -= given;
  });
  return parts.map((part, index) =>
    part.type === "text"
      ? {
          ...part,
          text: fittedHead(part.text, (allotted.get(index) ?? 0) + 2, messageTextPartMaxLength),
        }
      : part,
  );
}

/**
 * The start of `text` whose JSON encoding fits `maxBytes` and whose length
 * fits `maxLength`, marked when cut.
 */
function fittedHead(text: string, maxBytes: number, maxLength = Number.MAX_SAFE_INTEGER): string {
  const encodedBytes = (value: string) => Buffer.byteLength(JSON.stringify(value), "utf8");
  const whole = text.toWellFormed();
  if (whole.length <= maxLength && encodedBytes(whole) <= maxBytes) return whole;
  let low = 0;
  let high = Math.min(whole.length, maxLength - 1);
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (encodedBytes(`${whole.slice(0, middle)}…`) <= maxBytes) low = middle;
    else high = middle - 1;
  }
  return `${whole.slice(0, surrogateSafeCut(whole, low))}…`;
}

/**
 * The newest part of `text` whose JSON encoding fits `maxBytes`, marked when
 * anything before it was cut. Cutting is from the front because the end of an
 * unfinished stream is what its reader saw last.
 */
function fittedTail(text: string, truncated: boolean, maxBytes: number): string {
  const encodedBytes = (value: string) => Buffer.byteLength(JSON.stringify(value), "utf8");
  const marked = (value: string) => (truncated ? `…${value}` : value);
  const whole = text.toWellFormed();
  if (encodedBytes(marked(whole)) <= maxBytes) return marked(whole);
  let low = 0;
  let high = text.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (encodedBytes(`…${text.slice(middle)}`) <= maxBytes) high = middle;
    else low = middle + 1;
  }
  // Never begin inside a surrogate pair.
  const unit = text.charCodeAt(low);
  const start = unit >= 0xdc00 && unit <= 0xdfff ? low + 1 : low;
  return `…${text.slice(start).toWellFormed()}`;
}

/** Whether a supervisor reported a SIGKILL it did not send of a process of this scope. */
function engineKilledBySignal(scope: string): boolean {
  return killedSupervisedProcesses().some(
    (killed) => killed.environment[executionScopeVariable] === scope,
  );
}

async function cloudDiskFailure(directory: string) {
  // ENOSPC can also mean no free file entries or too little room for one write.
  const disk = await fsPromises.statfs(directory).catch(() => undefined);
  if (disk?.bavail === 0)
    return { code: cloudComputerDiskFullCode, message: cloudComputerDiskWasFull };
  const message =
    disk && disk.files > 0 && disk.ffree === 0 && disk.bavail > 0
      ? "There was space on the disk, but no room for new file names."
      : "There wasn't enough space for this task.";
  return { code: "runner_execution_error", message };
}

function failureEvent(
  message: string,
  code: string,
  ownerMessage?: string,
  retryable = false,
): HarnessDurableEvent {
  const usageLimitResetAt =
    code === harnessUsageLimitFailureCode ? parseUsageLimitResetAt(message) : null;
  return {
    data: {
      code,
      message,
      ...(ownerMessage ? { ownerMessage } : {}),
      retryable,
      status: "failed",
      ...(usageLimitResetAt ? { usageLimitResetAt } : {}),
    },
    type: "run.failed",
  };
}

function scrubbingLogger(logger: RunnerLogger, secrets: readonly string[]): RunnerLogger {
  const scrubDetails = (
    details: Readonly<Record<string, unknown>> | undefined,
  ): Readonly<Record<string, unknown>> | undefined =>
    details
      ? Object.fromEntries(
          Object.entries(details).map(([key, value]) => [
            key,
            typeof value === "string" ? redactNetworkCredentials(value, secrets) : value,
          ]),
        )
      : undefined;
  return {
    error: (message, details) =>
      logger.error(redactNetworkCredentials(message, secrets), scrubDetails(details)),
    info: (message, details) =>
      logger.info(redactNetworkCredentials(message, secrets), scrubDetails(details)),
  };
}

const suppressedRunFailureMessage =
  "This Run failed; details were withheld because the error contained a credential.";
const suppressedRunRetryMessage =
  "Retrying after an error; details were withheld because the message contained a credential.";

const safeMessageOptions = {
  fallback: "Runner operation failed",
  maximumLength: Number.MAX_SAFE_INTEGER,
  secrets: engineDiagnosticSecrets(process.env, 4),
} as const;

function boundedPositiveInteger(
  value: number,
  minimum: number,
  maximum: number,
  name: string,
): number {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new TypeError(`${name} must be an integer from ${minimum} through ${maximum}`);
  }
  return value;
}

async function settlesWithin(tasks: readonly Promise<void>[], timeoutMs: number): Promise<boolean> {
  if (tasks.length === 0) return true;
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      Promise.allSettled(tasks).then(() => true),
      new Promise<false>((resolvePromise) => {
        timer = setTimeout(() => resolvePromise(false), timeoutMs);
        timer.unref();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
