import { OpensteerError } from "@opensteer/core";
import type {
  ExecutionNodeId,
  AgentEventType,
  AssignmentRunContext,
  DelegationModelChoice,
  EnvironmentId,
  RunnerEventData,
  HarnessId,
  HarnessInstanceId,
  HarnessInstanceStateKind,
  HarnessRuntimeRevision,
  Message,
  ModelSelection,
  RunId,
  RunThreadState,
  RequestId,
  RequestResponse,
  ThreadId,
  ThreadAccessMode,
  UserId,
} from "@opensteer/core";
import type {
  HarnessInput,
  HarnessRunReports,
  RunAgentToolsPlan,
  RunHistoryWindow,
  RunInitialContext,
} from "@opensteer/protocol";
import type { McpServer as HarnessMcpServer } from "@opensteer/protocol";
import type { z } from "zod";
import type { InstalledEngineUpdateFacts, ResolvedEngineInstall } from "./engine-installation.js";
import type { WorkerEngine, WorkerEngineVerdicts } from "./worker-engine-check.js";

export interface HarnessCapabilities {
  /**
   * Implements HarnessVoiceCall and the app's realtime WebRTC contract. The peer
   * sends input/output_transcript.added and turn.done on oai-events. A driver
   * with another event format must translate it before advertising support.
   */
  readonly voiceCalls?: true;
  readonly approvals: boolean;
  readonly attachments: boolean;
  readonly messageAttachments?: {
    /**
     * The largest stored image the driver guarantees to deliver on every path it
     * offers, prompt and (with `steering`) a running turn. The driver fits what
     * it sends to its engine's own input limits with `prepareNativeImage`, so a
     * driver with native images advertises the Host's upload limits.
     */
    readonly nativeImages: {
      readonly maxBytes: number;
      readonly maxPixels: number;
      readonly mediaTypes: readonly string[];
      readonly steering: boolean;
    } | null;
  };
  readonly interruption: boolean;
  readonly subagentStop?: true;
  /**
   * The provider renders an MCP image content block to the model.
   *
   * A tool that answers with a picture — computer use's observation is the one
   * that does — sends the block only to an engine that shows it, and tells the
   * model in words that the picture is unavailable to every other one. An
   * engine that drops the block silently would leave a model reasoning about a
   * screenshot it was never shown.
   */
  readonly mcpImageContent: boolean;
  /**
   * The driver lets one MCP call run for `heldToolCallTimeoutMs` and reads a
   * streamed response, so the Host may hold a call for `requestHoldLimitMs`.
   * Without it the Host holds for `shortRequestHoldMs` over plain JSON.
   */
  readonly longRequestHold?: true;
  readonly resume: boolean;
  /**
   * The engine reads `AGENTS.md` from its working folder itself, so the Runner
   * hands it only the instructions it cannot find there.
   */
  readonly readsWorkingFolderInstructions?: true;
  /** The provider can accept new input into an already executing Opensteer Run. */
  readonly steering: boolean;
  readonly toolCalls: boolean;
  readonly userInput: boolean;
  /**
   * A session can serve the Thread's next Run once the Runner rebinds it: its
   * engine process outlives one Run and holds nothing of that Run once
   * released. The Runner keeps such a session warm only when everything the
   * engine was started with is the same for the next Run. Its `execute`
   * resolves only after the Run's terminal event is published or its event
   * stream closed, so the Runner waits for that event instead of stopping it.
   */
  readonly warmReuse?: boolean;
  /**
   * True when the adapter's sessions can run on a shared engine process that
   * outlives a Run and carries no Run's containment scope.
   */
  readonly sharedEngineProcess?: boolean;
  /** The model selection a reused engine applies itself on its next turn; the rest restarts it. */
  readonly warmSelection?: {
    readonly model?: boolean;
    readonly options: readonly string[];
  };
}

/**
 * The native session store one or more profiles share. It is the unit that can
 * resume a provider conversation, which is why the continuation identity is
 * derived from `id` and never from a profile or a credential.
 */
export interface HarnessProviderStore {
  readonly id: string;
  readonly directory: string;
}

/**
 * How wide one driver's native session store reaches. `driver-shared` lets
 * every profile of that driver on one execution environment resume the same
 * conversations, so an account switch is a credential change and not a new
 * store; `profile` keeps each profile's conversations to itself.
 *
 * A `driver-shared` driver must also say where its ambient home lives, because
 * an ambient profile's store is the Runner user's own CLI home.
 */
export type HarnessProviderStoreScope =
  | { readonly kind: "profile" }
  | {
      readonly kind: "driver-shared";
      readonly ambientHome: {
        readonly environmentVariable: string;
        /** Resolved against the operating-system home directory. */
        readonly relativeHomePath: string;
      };
    };

export const profileHarnessProviderStoreScope: HarnessProviderStoreScope = Object.freeze({
  kind: "profile",
});

/** Runner-owned storage identity and paths for one configured harness profile. */
export interface HarnessProviderState {
  /** Identifies the native session store, never the profile or its credential. */
  readonly continuationKey: string;
  readonly kind: HarnessInstanceStateKind;
  /** Private to this account, even when the CLI uses the person's ambient home. */
  readonly profileDirectory?: string;
  /** Present only for isolated profiles. Ambient profiles use provider defaults. */
  readonly providerHomeDirectory: string | undefined;
  /**
   * The Runner's whole data directory: its identity key, shell host key,
   * Workspace mount credentials, and every profile's provider state live under
   * it.
   */
  readonly privateStateRoot: string;
  readonly store: HarnessProviderStore;
}

/**
 * One harness process about to be started for a Run: the complete command the
 * driver would spawn, before the Runner decides where it runs.
 */
export interface HarnessProcessLaunch {
  /** A transport already connected and supervised before the Run committed to a worker. */
  readonly start?: (signal?: AbortSignal) => import("./process-supervisor.js").SupervisedProcess;
  readonly executable: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly environment: Readonly<Record<string, string>>;
}

/**
 * The Runner's one seam into how a Run's harness process tree is started: it
 * places the launch under the execution's containment, so the Runner can prove
 * every process of the Run gone. A driver applies it to the exact command it
 * spawns for the Run's harness process and its private title process, after
 * every provider flag is in place: sign-in, inspection, and sign-out run
 * Runner-side and are not model-driven.
 */
export type HarnessProcessLaunchWrapper = (launch: HarnessProcessLaunch) => HarnessProcessLaunch;

/** What a driver needs to launch one command the way the model's commands run in a Run. */
export interface HarnessModelCommandContext {
  readonly accessMode: ThreadAccessMode;
  readonly attachmentDirectory?: string;
  readonly environment: Readonly<Record<string, string>>;
  readonly providerState: HarnessProviderState;
  readonly workspacePath: string;
  readonly writableRoots: readonly string[];
}

/**
 * Durable events a provider adapter or the Runner may emit for one Run.
 * Host-owned facts (durable inputs, delegation settlement, queueing, and
 * Thread state) intentionally cannot cross this boundary from a harness.
 */
export type HarnessDurableEventType =
  | Extract<
      AgentEventType,
      | "assistant.message"
      | "voice.heard"
      | "message.injected"
      | "node.completed"
      | "node.message"
      | "node.started"
      | "node.updated"
      | "reasoning.completed"
      | "request.cancelled"
      | "request.opened"
      | "run.completed"
      | "run.failed"
      | "run.interrupted"
      | "run.phase"
      | "run.started"
      | "run.status"
      | "run.context-measured"
      | "run.compaction"
      | "run.retry"
      | "run.usage"
      | "tool.completed"
      | "tool.started"
    >
  | "assistant.message.phase";

export type HarnessDurableEvent = {
  [Type in HarnessDurableEventType]: {
    readonly type: Type;
    readonly data: RunnerEventData<Type> &
      (Type extends "tool.started" ? { readonly provisional?: true } : unknown);
  };
}[HarnessDurableEventType];

/**
 * What a stream says before it completes. The Runner forwards these as live
 * progress, never as durable events: the completing `assistant.message`,
 * `reasoning.completed` or `tool.completed` carries the whole text.
 */
export type HarnessLiveEvent =
  | { readonly data: { readonly text: string }; readonly type: "assistant.delta" }
  | {
      readonly data: { readonly blockId: string; readonly text: string };
      readonly type: "reasoning.delta";
    }
  | {
      readonly data: { readonly callId: string; readonly text: string };
      readonly type: "tool.delta";
    }
  /** The one line that says what a running subagent is doing now, whole. */
  | {
      readonly data: { readonly nodeId: ExecutionNodeId; readonly text: string };
      readonly type: "node.progress";
    };

export type HarnessEvent = HarnessDurableEvent | HarnessLiveEvent;
export type HarnessEventType = HarnessEvent["type"];

const harnessLiveEventTypes: ReadonlySet<HarnessEventType> = new Set([
  "assistant.delta",
  "reasoning.delta",
  "tool.delta",
  "node.progress",
]);

export function isHarnessLiveEvent(event: HarnessEvent): event is HarnessLiveEvent {
  return harnessLiveEventTypes.has(event.type);
}

/** Ephemeral rendezvous and the call's single ordered speech writer. */
export interface HarnessVoiceCall {
  readonly offer: Promise<string>;
  readonly signal: AbortSignal;
  answer(sdp: string): void;
  connect(writer: { speak(text: string): Promise<void>; note(text: string): Promise<void> }): void;
  speak(id: string, text: string): Promise<void>;
  end(): void;
}

/** Engine-facing tool metadata with the Runner's loopback proxy credentials. */
export type HarnessAgentTools = RunAgentToolsPlan & {
  readonly token: string;
  readonly url: string;
};

/** Session-scoped work. An id names one item until it ends, across rebinds. */
export type HarnessBackgroundEvent =
  | {
      readonly type: "running";
      readonly id: string;
      readonly kind: "command" | "scheduled" | "monitor";
      readonly label: string;
      /** Latest output tail, replacing any previous text. */
      readonly output?: string;
      readonly callId?: string;
    }
  | {
      readonly type: "ended";
      readonly id: string;
      readonly outcome: "completed" | "failed" | "cancelled";
      readonly output?: string;
      /** A new input for the Home to enqueue once. Omit when already handled or stopped. */
      readonly wake?: string;
      /** A UUID the engine can match to an already started native turn. */
      readonly wakeId?: string;
    };

export interface HarnessSessionContext {
  readonly nativeFork?: { readonly reference: string; readonly turnId: string };
  /**
   * Present when the Runner can retain the session between Runs. Report live
   * items before the terminal event, then changes and completions even while
   * idle. Never publish these through a completed Run's event stream.
   */
  readonly onBackgroundWork?: (event: HarnessBackgroundEvent) => void;
  /**
   * The engine moved this conversation to another model by itself, in its own
   * ids, and stays on it. The task's choice follows, as the person was told.
   */
  readonly onModelChanged?: (change: { readonly from: string; readonly to: string }) => void;
  /** The task's title, for the engine's own list of conversations. */
  readonly title?: string;
  /** Optional Runner timing of engine startup. Step names only, never request data. */
  readonly onStartupStep?: (step: string) => void;
  /** Optional Runner directory for per-session rotating redacted protocol event logs. */
  readonly protocolLogDirectory?: string;
  /** The Runner has prepared a private engine home and selected the worker credential. */
  readonly worker?: HarnessWorkerCommand;
  readonly imageStore?: import("./output-images.js").ToolImageStore;
  readonly voiceCall?: HarnessVoiceCall;
  /** Model-visible, verified per-Thread attachment directory, outside private state. */
  readonly attachmentDirectory?: string;
  /** Durable per-Thread access policy snapshotted onto this Run. */
  readonly accessMode: ThreadAccessMode;
  readonly agentTools: HarnessAgentTools;
  readonly environmentId: EnvironmentId;
  readonly history: readonly Message[];
  readonly historyWindow: RunHistoryWindow;
  /** Host-authorized, frozen history for the first delivered turn of a new native session. */
  readonly initialContext?: RunInitialContext | null;
  readonly harnessInstanceId: HarnessInstanceId;
  readonly instructions: string | undefined;
  /**
   * The Runner's statement of which other computers this Run can reach over
   * SSH, or that none can. It describes what setup actually established, never
   * a setting, and it changes from Run to Run; a driver must put the current
   * text in front of the model on this Run's turn whether the provider
   * conversation is new or resumed.
   */
  readonly machineAccessNotice: string;
  /** Host-independent Opensteer product facts and capability scope. */
  readonly platformGuide: string;
  /** Runner-owned Agent Skills the Host's Run plan selected. */
  readonly skills: HarnessSkillPlan | undefined;
  /** The person's own MCP servers this account leaves out in Opensteer, as the engine names them. */
  readonly mcpServersOff?: readonly string[];
  /** Exact provider/model/options snapshot chosen for this Run. */
  readonly modelSelection: ModelSelection;
  /**
   * The task carries the person's Opensteer personal context (Agent home,
   * memory, skills, personal plugins) rather than running for an `"anyone"`
   * chat. It decides what Opensteer hands the Run, never how the engine starts.
   */
  readonly personalContext: boolean;
  /**
   * The task and every task it descends from are the person's own: no
   * connected agent's lineage and no chat in it.
   */
  readonly personLineage: boolean;
  /** Runner-owned storage for this profile. */
  readonly providerState: HarnessProviderState;
  readonly threadId: ThreadId;
  /**
   * Runner-private, per-ProviderSession, deterministic across Runs: the one place a
   * driver keeps native-session helper files (a skill plugin wrapper, for
   * example). The path remains stable for a ProviderSession.
   */
  readonly threadStateDirectory: string;
  /**
   * Dedicated Runner-private directory for temporary per-session instructions files
   * (swept on Runner startup so crashed boots leave none behind).
   */
  readonly runInstructionsDirectory?: string;
  /** See {@link HarnessProcessLaunchWrapper}. */
  readonly wrapProcessLaunch: HarnessProcessLaunchWrapper;
  readonly workspacePath: string;
  readonly writableRoots: readonly string[];
  readonly signal: AbortSignal;
  /** The whole environment a Run's own harness process starts with. */
  readonly environment: Readonly<Record<string, string>>;
  /**
   * The variables this Run adds for every command its model starts, already
   * part of `environment`: the Run's browser endpoint, Agent home, a
   * machine-access `PATH` and its execution scope among them. An engine that
   * serves several Runs from one process sets them per conversation. The
   * browser endpoint is a capability: none of these may be logged.
   */
  readonly commandEnvironment: Readonly<Record<string, string>>;
  /**
   * How to start an engine process that outlives this Run and serves the
   * profile's other sessions too: nothing in it belongs to a Run. Absent when
   * every Run's harness process must start inside that Run's own sandbox.
   */
  readonly sharedEngine?: HarnessSharedEngineLaunch;
}

/** The Run-independent start of an engine process several sessions share. */
export interface HarnessSharedEngineLaunch {
  readonly environment: Readonly<Record<string, string>>;
  /** A directory the profile owns; each conversation names its own folder. */
  readonly workingDirectory: string;
  /** Marks the process for the Runner, which reaps it after a crash. */
  readonly wrapProcessLaunch: HarnessProcessLaunchWrapper;
}

export function assertFreshProviderSessionContext(context: HarnessSessionContext): void {
  if (context.initialContext) return;
  if (context.history.length === 0 && !context.historyWindow.hasEarlier) return;
  throw markOpenStopProven(
    new OpensteerError({
      code: "conflict",
      message:
        "A native provider session can start at the beginning of a Thread or with Host-authorized initial context. History cannot be replayed as a continuation fallback.",
    }),
  );
}

/**
 * Thrown when a shared-engine open or stop could not prove that its session's
 * work on the shared process ended.
 */
export class HarnessStopUnprovenError extends OpensteerError {
  /** Retires ONLY the shared engine process this open attached to, if any. */
  readonly retireEngine?: ((reason: string) => Promise<void>) | undefined;

  constructor(
    message: string,
    options?: {
      readonly cause?: unknown;
      readonly retireEngine?: ((reason: string) => Promise<void>) | undefined;
    },
  ) {
    super({ code: "harness_error", message, retryable: true });
    this.name = "HarnessStopUnprovenError";
    if (options?.cause !== undefined) this.cause = options.cause;
    if (options?.retireEngine !== undefined) this.retireEngine = options.retireEngine;
  }
}

const provenStoppedOnOpen = new WeakSet<object>();

/**
 * Marks an error thrown from `startSession` / `resumeSession` as having
 * already proven that nothing of that open remains live on a shared engine
 * (either nothing was started on the shared process, or its stop settled on
 * evidence). A rejected open without this mark is not evidence by itself.
 */
export function markOpenStopProven<T>(error: T): T {
  if (typeof error === "object" && error !== null) provenStoppedOnOpen.add(error);
  return error;
}

export function isOpenStopProven(error: unknown): boolean {
  return typeof error === "object" && error !== null && provenStoppedOnOpen.has(error);
}

/**
 * The vendor-neutral Agent Skill selection for one session. Names are unique
 * and already resolved across layers; a driver that needs a vendor package
 * layout synthesizes it privately from these directories.
 */
export interface HarnessSkillPlan {
  readonly skills: readonly HarnessSkill[];
}

export interface HarnessSkill {
  readonly plugin: string | null;
  readonly localName: string;
  readonly fullName: string;
  readonly path: string;
}

export function durableHistoryWindowNotice(context: HarnessSessionContext): string | undefined {
  if (!context.historyWindow.hasEarlier) return undefined;
  return "Opensteer supplied a recent window of durable messages to this session. Earlier messages remain canonical on the Host and can be retrieved with opensteer_task_read.";
}

/**
 * What the Host stated about a Run's Thread when it dispatched the Run: the
 * task the Run belongs to and what the engine's own history cannot show.
 */
export interface HarnessRunContext {
  readonly assignment: AssignmentRunContext | null;
  readonly threadState: RunThreadState;
  /** When this computer started the Run; every rendering of its context reads this, never the clock. */
  readonly startedAt: string;
}

export interface HarnessRunInput {
  readonly maintenance?: import("@opensteer/core").RunMaintenance;
  readonly attachments?: ReadonlyMap<string, ResolvedAttachment>;
  readonly context: HarnessRunContext;
  readonly environment: Readonly<Record<string, string>>;
  readonly inputs: readonly HarnessInput[];
  readonly reports: HarnessRunReports;
  readonly runId: RunId;
  readonly requestedBy: UserId;
  readonly signal: AbortSignal;
  /**
   * Called once engine startup finishes and this turn's prompt has been handed to
   * the engine/model, before `run.started` turn activity arrives.
   */
  readonly onWorking?: () => void;
}

/**
 * One canonical Thread input delivered into a Run that is already executing.
 * Provider-specific authorship projection belongs to the adapter.
 */
export interface HarnessSteerInput {
  readonly attachments?: ReadonlyMap<string, ResolvedAttachment>;
  readonly input: HarnessInput;
  readonly signal?: AbortSignal;
}

export interface ResolvedAttachment {
  readonly attachment: {
    readonly id: string;
    readonly kind: "file" | "image";
    readonly mediaType: string;
    readonly name: string;
    readonly sha256: string;
    readonly sizeBytes: number;
  };
  readonly path: string;
}

export type { HarnessInput, HarnessRunReports } from "@opensteer/protocol";

export interface HarnessSession {
  readonly providerSessionReference: string;
  /**
   * Events produced by Runs executed through this session. Opening or resuming
   * a provider session must not replay its historical transcript here.
   */
  readonly events: AsyncIterable<HarnessEvent>;
  execute(run: HarnessRunInput): Promise<void>;
  interrupt(): Promise<void>;
  stopNode?(nodeId: ExecutionNodeId): Promise<void>;
  /**
   * Present only when the adapter advertises `steering`. It resolves once the
   * provider accepted the injection and rejects with a conflict-style error
   * when no steerable Run is active.
   */
  steer?(input: HarnessSteerInput): Promise<void>;
  resolveRequest(requestId: RequestId, response: RequestResponse): Promise<void>;
  /**
   * Ends the session and any Run still in it, and frees its conversation for
   * the adapter's next session: its own provider process ends, and on a
   * shared one its conversation is unloaded or the process retired. It never
   * waits on a provider whose process has ended: nothing it owed will arrive.
   */
  stop(): Promise<void>;
  /**
   * Present when the adapter advertises `warmReuse`. Hands the session the next
   * Run's context; everything the engine was started with is already the same.
   */
  rebind?(context: HarnessSessionContext): void;
  /**
   * Present when the adapter advertises `warmReuse`. Ends whatever of the last
   * Run is still held except reported task work, and says whether the
   * session can serve another Run. False keeps nothing: the Runner stops it.
   */
  releaseForReuse?(): Promise<boolean>;
  /**
   * False once the session can serve no further Run — its engine failed or was
   * recycled while it waited. The Runner then stops it instead of rebinding.
   */
  readonly usable?: boolean;
  /**
   * `shared` when the session runs on an engine process other sessions use:
   * then only the task's own processes belong to its execution scope.
   * Absent means the session owns its process.
   */
  readonly engineProcess?: "own" | "shared";
  /**
   * Ends ONLY the shared engine process this session ran on when its stop
   * could not prove its work gone. Resolves only once that process has exited.
   */
  retireEngine?(reason: string): Promise<void>;
}

/**
 * One harness session serves one Run at a time, and the context it opens or is
 * rebound with describes that Run. A context field that changes from Run to Run — today the machine
 * access notice — must be visible to the model on this Run's turn whether the
 * provider conversation is new or resumed, because a provider's startup
 * instructions are typically rendered once per conversation and would leave a
 * resumed conversation holding an earlier Run's facts.
 */
/** Runner-owned account state only; never a Workspace or a Run tool proxy. */
export interface HarnessGenerateTextContext {
  readonly environment: Readonly<Record<string, string>>;
  readonly providerState: HarnessProviderState;
  readonly wrapProcessLaunch: HarnessProcessLaunchWrapper;
  readonly scratchDirectory: string;
}
export interface HarnessGenerateTextInput {
  readonly context: HarnessGenerateTextContext;
  readonly modelSelection: ModelSelection;
  readonly prompt: string;
  readonly signal: AbortSignal;
}
export type HarnessGenerateTextResult =
  | { readonly ok: true; readonly text: string }
  | {
      readonly ok: false;
      readonly failure:
        "refused" | "signed-out" | "usage-limit" | "timeout" | "unavailable" | "failed";
    };

/** The driver reuses the exact command and generated paths checked over SSH. */
export interface HarnessWorkerCommand {
  readonly executable: string;
  /**
   * The computer's sign-in could not serve this Run just now, in Opensteer's
   * own words; read in-process when the Run fails, never sent to the worker.
   */
  readonly signInFailure?: () => HarnessWorkerSignInFailure | undefined;
  /**
   * Told when the provider refused this Run's subscription though the computer
   * could supply it: the engine, used this way, is what it refused. With
   * `pauseMs`, only that long keeps the account's Runs on the computer.
   */
  readonly signInRefused?: (pauseMs?: number) => void;
  readonly script?: string;
  readonly mcpConfig?: string;
  readonly skillPlugin?: {
    readonly paths: readonly string[];
    readonly looseRoot?: string;
  };
}

/** Why the computer's sign-in could not serve a Run on a worker. Never holds a credential. */
export interface HarnessWorkerSignInFailure {
  readonly message: string;
  /** The computer is signed out, as opposed to a renewal that could not be done just now. */
  readonly signedOut: boolean;
  /** Nothing this computer can supply just now serves a worker: the next Run stays here. */
  readonly refused?: true;
  /** For how long, when that may pass by itself. */
  readonly pauseMs?: number;
}

/**
 * A loopback relay on the computer for one Run on a worker. The Runner
 * forwards its port to the worker; the engine Opensteer starts there is given
 * only the per-Run placeholder in `environment`, never the computer's sign-in,
 * and the relay substitutes the computer's current sign-in for each request.
 * The sign-in files themselves stay in the shared home, which the worker
 * mounts like every other part of it.
 */
export interface HarnessWorkerRelay {
  readonly url: string;
  readonly environment: Readonly<Record<string, string>>;
  /** The latest request's sign-in failure, until a request succeeds again. */
  failure(): HarnessWorkerSignInFailure | undefined;
  close(): Promise<void>;
}

/** Only the named transcript directories link back to the account's store. */
export interface HarnessWorkerLaunch extends HarnessWorkerCommand {
  /** Shared paths the adapter needs to be readable before launch. */
  readonly requiredFiles?: readonly string[];
  readonly requiredDirectories?: readonly string[];
  readonly credentials: Readonly<Record<string, string>>;
  /** Started once a worker is reserved, and closed when the Run ends. */
  readonly relay?: () => Promise<HarnessWorkerRelay>;
  readonly homeVariable: string;
  readonly directories?: Readonly<Record<string, string>>;
  readonly store: string;
  readonly links: readonly string[];
  readonly files?: Readonly<Record<string, string>>;
}

export type HarnessWorkerContext = Pick<
  HarnessSessionContext,
  "environment" | "providerState" | "personalContext"
> &
  Partial<Pick<HarnessSessionContext, "threadStateDirectory" | "skills">> & {
    readonly engineVerdicts?: WorkerEngineVerdicts | undefined;
  };

export interface HarnessAdapter {
  /** Missing or undefined keeps this Run on its computer. */
  workerLaunch?(context: HarnessWorkerContext): Promise<HarnessWorkerLaunch | undefined>;
  /**
   * The engine this account's subscription Runs would start on a worker, for
   * the Runner to examine ahead of the first one. Undefined when nothing of
   * this account needs it: no subscription, or an engine never placed.
   */
  workerEngine?(
    context: Pick<HarnessWorkerContext, "environment" | "providerState">,
  ): Promise<WorkerEngine | undefined>;
  generateText?(input: HarnessGenerateTextInput): Promise<HarnessGenerateTextResult>;
  readonly capabilities: HarnessCapabilities;
  readonly instanceId: HarnessInstanceId;
  startSession(context: HarnessSessionContext): Promise<HarnessSession>;
  /**
   * Attaches the exact provider-native session identified by the reference.
   * Resume uses the provider's own durable state; it must not replay Host
   * history or replace a missing provider session with a fresh one. A
   * reference that is already open in this adapter is a conflict: that session
   * carries another Run's context and must not serve this one.
   */
  resumeSession(
    providerSessionReference: string,
    context: HarnessSessionContext,
  ): Promise<HarnessSession>;
  /**
   * The account's sign-in or engine changed: no process started before now
   * serves a new session. Each such process ends once its sessions have.
   */
  recycle?(): void;
  close(): Promise<void>;
}

/** The Runner's diagnostic log. Fields never carry secrets, prompts or output. */
export type HarnessLog = (
  level: "info" | "warn",
  message: string,
  fields?: Readonly<Record<string, string | number | boolean | null>>,
) => void;

export interface HarnessDriverCreateContext {
  readonly instanceId: HarnessInstanceId;
  readonly config: unknown;
  readonly sourceId: string;
  readonly log?: HarnessLog;
}

/**
 * One way an engine can be pointed at a provider. Declared statically by the
 * driver so the Host can validate an account against it and settings can
 * render "Add account" for it without knowing the engine.
 */
export interface HarnessSourceField {
  readonly defaultValue?: string;
  readonly detail?: string;
  readonly id: string;
  readonly kind: "url" | "text" | "select";
  readonly label: string;
  readonly options?: readonly { readonly label: string; readonly value: string }[];
  readonly placeholder?: string;
  readonly required?: boolean;
}

export interface HarnessSourceDescriptor {
  readonly detail?: string;
  readonly fields: readonly HarnessSourceField[];
  readonly kind: "first-party" | "compatible-endpoint" | "cloud-identity" | "gateway";
  readonly label: string;
  readonly modelSettings?: boolean;
  readonly quota: "windows" | "none";
  readonly sourceId: string;
  readonly stateKinds: readonly HarnessInstanceStateKind[];
  /**
   * An isolated account can be signed in with a key alone, by this secret-input method, with
   * nobody there. `needsNoFields`: the source's fields serve only its other methods.
   */
  readonly unattended?: { readonly methodId: string; readonly needsNoFields?: boolean };
}

type HarnessModelOptionDescriptor =
  | {
      readonly defaultValue?: string;
      readonly id: string;
      readonly label: string;
      readonly type: "select";
      readonly values: readonly {
        readonly description?: string;
        readonly label: string;
        readonly value: string;
      }[];
    }
  | {
      readonly defaultValue: boolean;
      readonly id: string;
      readonly label: string;
      readonly type: "toggle";
    };

/**
 * One model a harness instance can run. The (providerId, modelId) pair is the
 * model's canonical identity across harnesses: two drivers reporting the same
 * underlying model MUST report the same pair, because clients group catalogs
 * by it to offer one model with several harnesses able to run it. Drivers are
 * responsible for normalizing their native slugs to the canonical pair.
 */
export interface HarnessSubProvider {
  readonly id: string;
  readonly label: string;
  readonly setupMethodId?: string;
  readonly unavailableReason?: string;
}

export interface HarnessUpdateRequiredModel {
  readonly displayName: string;
  readonly minVersion: string;
  readonly modelId: ModelSelection["modelId"];
  readonly providerId: ModelSelection["providerId"];
  readonly reason: string;
}

export interface HarnessDefaultModelAlias {
  readonly label: string;
  readonly modelId: ModelSelection["modelId"];
  readonly providerId: ModelSelection["providerId"];
}

export type HarnessCatalogCompleteness = "complete" | "partial";

export interface HarnessModelDescriptor {
  /**
   * Whether this model reads images. Omitted when the driver's own catalog
   * source does not say; the Host treats unknown as false, so a tool with a
   * picture describes it in words instead of sending a block nothing renders.
   */
  readonly acceptsImages?: boolean;
  readonly aliases?: readonly string[];
  readonly contextWindow?: number;
  readonly description?: string;
  readonly displayName: string;
  readonly isDefault: boolean;
  readonly isLegacy?: boolean;
  readonly maxOutputTokens?: number;
  readonly modelId: ModelSelection["modelId"];
  /**
   * The id this account's endpoint answers to, when it differs from modelId.
   * A Run sends it verbatim; the canonical pair stays the grouping key.
   */
  readonly nativeModelId?: string;
  readonly options: readonly HarnessModelOptionDescriptor[];
  readonly providerId: ModelSelection["providerId"];
  readonly releasedAt?: string;
  readonly shortName?: string;
  readonly subProviderId?: string;
  readonly unavailableReason?: string;
  /** The model's only blocker is an unknown context window a person can supply. */
  readonly needsContextWindow?: true;
}

export interface HarnessInspectionContext {
  readonly config: unknown;
  readonly environment: Readonly<Record<string, string>>;
  /** The source this account was added for; always one the driver declares. */
  readonly sourceId: string;
  readonly providerState: HarnessProviderState;
  readonly signal: AbortSignal;
  readonly workingDirectory: string;
}

/**
 * Provider-owned preparation whose lifetime belongs to the Runner registry,
 * rather than to the inspection request that happened to discover it.
 */
export interface HarnessPreparationContext extends HarnessInspectionContext {
  /** Inspection found a broken installation despite a previously successful preparation. */
  readonly repair?: true;
}

export type HarnessSetupMethod =
  | {
      readonly connectionSlot?: string;
      readonly detail?: string;
      readonly kind: "device-code" | "browser-code" | "local-import";
      readonly label: string;
      readonly methodId: string;
    }
  | {
      readonly connectionSlot?: string;
      readonly detail?: string;
      readonly inputLabel: string;
      readonly inputPlaceholder?: string;
      readonly kind: "secret-input";
      readonly label: string;
      readonly methodId: string;
    };

/**
 * Whose capacity a window is about. Absent is the account as a whole; a model
 * scope is a limit the provider states for one model only, which a reader
 * working on another model must not plan around.
 */
export type HarnessObservedUsageScope =
  | { readonly kind: "account" }
  | {
      readonly kind: "model";
      readonly modelId: ModelSelection["modelId"];
      readonly providerId: ModelSelection["providerId"];
    };

/** One provider-reported consumption window against an account's plan. */
export interface HarnessObservedUsageWindow {
  /** How the provider frames the window — "5h", "weekly", "30d", "Gemini 5h". */
  readonly label: string;
  /**
   * Providers whose models draw from this window when it represents a shared
   * pool rather than the whole account or one model. An empty array marks an
   * informational bucket whose model membership is unknown.
   */
  readonly providerIds?: readonly ModelSelection["providerId"][];
  readonly resetsAt: string | null;
  /** Absent means the account as a whole unless `providerIds` narrows it. */
  readonly scope?: HarnessObservedUsageScope;
  readonly usedPercent: number;
}

/**
 * Provider-neutral usage against one connection's account.
 *
 * `observedAt` travels with the reading rather than with the catalog because a
 * usage number is only meaningful next to the moment it was taken; a reader
 * that cannot tell stale from fresh must show nothing rather than a stale
 * percentage.
 */
export interface HarnessObservedUsage {
  readonly limitReached: boolean;
  readonly observedAt: string;
  readonly windows: readonly HarnessObservedUsageWindow[];
}

export type HarnessWorkerEligibility =
  { readonly allowed: true } | { readonly allowed: false; readonly reason: string };

/** Display-safe connection state. Credentials and provider identifiers never cross the Runner. */
export interface HarnessObservedConnection {
  readonly accountLabel?: string;
  /** How this connection is authorised — a fact clients branch on, never a label. */
  readonly authKind?: "subscription" | "api-key" | "cloud-identity" | "none";
  readonly billingLabel?: string;
  readonly connectionSlot: string;
  readonly label: string;
  readonly logoutSupported?: boolean;
  readonly status: "connected" | "authentication-required" | "unavailable";
  readonly usage?: HarnessObservedUsage;
}

/**
 * The complete provider-owned answer to one harness inspection.
 *
 * Expected provider conditions are data, not exceptions. This keeps the
 * provider-specific distinction between authentication, configuration, and
 * availability intact across the generic Runner boundary. Drivers throw only
 * when inspection itself failed unexpectedly.
 */
export type HarnessInspectionResult =
  | {
      readonly connections?: readonly [];
      readonly detail: string;
      readonly setupMethods?: readonly [];
      readonly status: "preparing";
    }
  | {
      readonly commands?: readonly import("@opensteer/protocol").HarnessCommand[];
      readonly completeness?: HarnessCatalogCompleteness;
      readonly defaultAlias?: HarnessDefaultModelAlias;
      readonly detail?: string;
      readonly connections?: readonly HarnessObservedConnection[];
      readonly workerEligibility?: HarnessWorkerEligibility;
      readonly models: readonly HarnessModelDescriptor[];
      /** The account uses its maker's own service, so everything that maker offers can run on it. */
      readonly firstParty?: boolean;
      readonly lightModel?: DelegationModelChoice | undefined;
      readonly setupMethods?: readonly HarnessSetupMethod[];
      readonly status: "ready";
      readonly subProviders?: readonly HarnessSubProvider[];
      readonly updateRequiredModels?: readonly HarnessUpdateRequiredModel[];
    }
  | {
      readonly detail: string;
      readonly connections?: readonly HarnessObservedConnection[];
      readonly setupMethods?: readonly HarnessSetupMethod[];
      readonly status: "authentication-required";
      readonly subProviders?: readonly HarnessSubProvider[];
    }
  | {
      readonly detail: string;
      readonly connections?: readonly HarnessObservedConnection[];
      readonly setupMethods?: readonly HarnessSetupMethod[];
      readonly status: "unavailable";
      readonly subProviders?: readonly HarnessSubProvider[];
      /** Inspection found a previously prepared installation missing or damaged. */
      readonly retryPreparation?: true;
    };

/** A provider-owned sign-in flow that can be completed outside the Runner. */
interface HarnessDeviceAuthenticationChallenge {
  readonly kind: "device-code";
  readonly userCode: string;
  readonly verificationUrl: string;
}

interface HarnessBrowserAuthenticationChallenge {
  readonly authorizationUrl: string;
  readonly inputPrompt: string;
  readonly kind: "browser-code";
}

interface HarnessSecretAuthenticationChallenge {
  readonly inputLabel: string;
  readonly inputPlaceholder?: string;
  readonly kind: "secret-input";
}

type HarnessAuthenticationChallenge =
  | HarnessDeviceAuthenticationChallenge
  | HarnessBrowserAuthenticationChallenge
  | HarnessSecretAuthenticationChallenge;

export type HarnessAuthenticationResult =
  { readonly status: "ready" } | { readonly detail: string; readonly status: "failed" };

export type HarnessAuthenticationStart =
  | { readonly status: "ready" }
  | {
      readonly cancel: () => Promise<void>;
      readonly challenge: HarnessAuthenticationChallenge;
      readonly result: Promise<HarnessAuthenticationResult>;
      readonly submit?: (value: string) => Promise<void>;
      readonly status: "pending";
    };

export type HarnessAuthenticationContext = HarnessInspectionContext;

export interface HarnessAuthenticationSelection {
  readonly connectionSlot?: string;
  readonly methodId: string;
}

/** Which of an account's connections a sign-out is aimed at. */
export interface HarnessLogoutSelection {
  readonly connectionSlot?: string;
}

/** One of the person's own MCP servers, as the engine reports it; the Runner bounds its words. */
export type { HarnessMcpServer };

/** What an engine can do about the MCP servers in the person's own configuration of it. */
export interface HarnessMcpServers {
  /** The accounts that run where the person's servers are; a home of its own has none. */
  readonly stateKinds: readonly HarnessInstanceStateKind[];
  /**
   * Starts the servers a Run on this account would, reports each and stops them; one in `off` is
   * reported as off. A server the engine's own configuration turns off isn't the person's to turn
   * on here, so it is left out.
   */
  list(
    context: HarnessInspectionContext,
    off: readonly string[],
  ): Promise<readonly HarnessMcpServer[]>;
  /** The engine keeps the sign-in where its own CLI does. */
  signIn(context: HarnessAuthenticationContext, name: string): Promise<HarnessAuthenticationStart>;
}

export interface HarnessDriver {
  readonly kind: HarnessId;
  /** Present for an engine that reports on its own MCP servers and honours `mcpServersOff`. */
  readonly mcpServers?: HarnessMcpServers;
  /**
   * The sources this engine can drive, first-party first. The first entry is
   * what a seeded account gets; every account names exactly one of them.
   */
  readonly sources: readonly HarnessSourceDescriptor[];
  /** Restore locally recorded sign-in methods before advertising this driver. Never download here. */
  restoreSources?(): Promise<void>;
  /** Active release of an engine downloaded by this driver, when prepared. */
  readonly downloadedVersion?: string | undefined;
  /**
   * The `ThreadAccessMode` values this engine can enforce for a Run — approval
   * prompts, edit auto-accept, and the rest. The Host refuses a Thread a mode
   * its engine does not declare, because a mode nothing enforces is a promise
   * the product cannot keep.
   */
  readonly accessModes: readonly ThreadAccessMode[];
  /** Installed engines may advertise additional modes confirmed by a local CLI probe. */
  probeAccessModes?(
    environment: Readonly<Record<string, string>>,
    signal: AbortSignal,
  ): Promise<readonly ThreadAccessMode[]>;
  /**
   * True only when this engine's own command sandbox deterministically blocks
   * Unix domain sockets outside `full-access` (so probing or provisioning SSH
   * machine access outside `full-access` can only fail). Leave unset for
   * engines whose sandbox permits the relay socket or is verified by the
   * Runner's launch probe.
   */
  readonly machineAccessRequiresFullAccess?: boolean;
  /**
   * What every adapter this driver creates can do. It is a static property of
   * the driver, so the Runner can advertise it during inspection without
   * materializing an adapter for a profile it has never executed.
   */
  readonly capabilities: HarnessCapabilities;
  readonly configSchema: z.ZodType;
  /** Additional process-environment variables this provider may inherit. */
  readonly environmentVariables?: readonly string[];
  /**
   * How wide this driver's native session store reaches. Defaulting to
   * `profile` keeps a driver that has never thought about account switching on
   * the conservative side: its profiles stay mutually unresumable.
   */
  readonly providerStoreScope?: HarnessProviderStoreScope;
  /** Required when inspect advertises setup methods; external sign-ins need none. */
  authenticate?(
    context: HarnessAuthenticationContext,
    selection: HarnessAuthenticationSelection,
  ): Promise<HarnessAuthenticationStart>;
  logout?(context: HarnessAuthenticationContext, selection: HarnessLogoutSelection): Promise<void>;
  /** Provider-owned cleanup performed before Runner-owned isolated state is deleted. */
  removeProfile?(context: HarnessAuthenticationContext): Promise<void>;
  /**
   * How a command the model runs is launched under this driver's own command
   * sandbox for a Run, so the Runner can prove a resource (the machine-access
   * relay) is reachable from where the model's commands actually run, not just
   * from the Runner. A driver whose sandbox cannot be replayed outside its own
   * process leaves the launch unchanged.
   */
  modelCommandLaunch?(context: HarnessModelCommandContext): Promise<HarnessProcessLaunchWrapper>;
  /** One-time, potentially slow preparation required before inspection or use. */
  preparationKey?(context: HarnessPreparationContext): string;
  /**
   * Return true for a ready install, false when preparation must finish first,
   * or "refresh" to keep the working install available during a tracked update.
   */
  tryPrepareFast?(context: HarnessPreparationContext): Promise<boolean | "refresh">;
  prepare?(context: HarnessPreparationContext): Promise<void>;
  inspect?(context: HarnessInspectionContext): Promise<HarnessInspectionResult>;
  create(context: HarnessDriverCreateContext): Promise<HarnessAdapter>;
}

/**
 * The person's own install of an engine, which accounts using the person's own
 * sign-in run instead of the engine a distribution ships. The sign-in and the
 * program that reads it then come from the same installation, and a new model
 * reaches the person the day their CLI knows it.
 */
export interface HarnessInstalledEngine {
  /** The person's executable on this computer, looked up on every use. */
  readonly locate: () => string | undefined;
  /** The driver that runs that executable. */
  readonly create: (executable: string) => HarnessDriver;
  /** Why an account using the person's own sign-in cannot run on this computer. */
  readonly missing: string;
  /** Which profiles use this executable: shipped alternatives are ambient-only. */
  readonly scope?: "ambient" | "all";
  readonly update?: InstalledEngineUpdateFacts;
  /** How this Runner can install the missing CLI in place, when supported. */
  readonly install?: () => ResolvedEngineInstall | undefined;
  /**
   * Every copy of the person's CLI here, in PATH order, and how to read one's
   * version. With both and `update`, the newest copy at or above the minimum
   * runs. When every copy whose version was read is older, an ambient-scoped
   * engine runs the copy Opensteer ships (`shippedVersion`).
   */
  readonly copies?: () => readonly string[];
  readonly version?: (executable: string, signal?: AbortSignal) => Promise<string | undefined>;
  readonly shippedVersion?: string;
}

/**
 * Runner-local readiness for a driver. `runtime-check` means the adapter is
 * installed, but instance-specific executables or provider handshakes are
 * deliberately verified when a session starts.
 */
export type HarnessDriverReadiness =
  | {
      readonly note?: string;
      readonly status: "configured" | "runtime-check";
    }
  | {
      readonly reason: string;
      readonly status: "unavailable";
    };

export interface HarnessDriverState {
  readonly kind: HarnessId;
  readonly readiness: HarnessDriverReadiness;
}

export interface HarnessInstanceDefinition {
  readonly id: HarnessInstanceId;
  readonly driverKind: HarnessId;
  readonly name: string;
  readonly config: unknown;
  readonly runtimeRevision: HarnessRuntimeRevision;
  readonly sourceId: string;
  readonly stateKind: HarnessInstanceStateKind;
}

export type HarnessInstanceState =
  | {
      readonly definition: HarnessInstanceDefinition;
      readonly status: "available";
    }
  | {
      readonly definition: HarnessInstanceDefinition;
      readonly status: "unavailable";
      readonly reason: string;
    };
