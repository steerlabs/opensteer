import type { RequestResponseSendFence } from "@opensteer/database";
import type { HostAppsSync, RunnerAppsSyncResult, RunnerAppState } from "@opensteer/protocol";
import type { z } from "zod";
import { canonicalJson } from "@opensteer/shared/canonicalJson";
import { throwIfAborted } from "@opensteer/shared/throwIfAborted";
import { delay } from "@opensteer/shared/delay";
import { randomUUID } from "node:crypto";
import type {
  ContentPart,
  DeviceFacts,
  EnvironmentId,
  HarnessId,
  HarnessInstanceId,
  ModelSelection,
  RunId,
  RunnerId,
  ThreadAccessMode,
  ThreadId,
  TriggerOccurrenceId,
  TriggerWatchActivationId,
  UserId,
} from "@opensteer/core";
import { createId, findModel, OpensteerError, placeInputFailure } from "@opensteer/core";
import {
  agentHomeFilesCapability,
  interfaceUpdateCapability,
  interfaceUpdateTimeoutMs,
  keptServicesCapability,
  taskFilesCapability,
  filePiecesCapability,
  fileSearchCapability,
  replyFoldersCapability,
  hostPluginsSyncMaxVersionsPerChunk,
  pluginServersCapability,
  pluginServersUpdateReason,
  pluginSyncCapability,
  type HostPluginsSync,
  attemptStopStateCapability,
  releasedRunnerDeviceFactsCapability,
  runnerDeviceFactsCapability,
  runnerPlannedStopCapability,
  runnerUpdateStopCapability,
  runnerPowerStateCapability,
  runnerAgentStopCapability,
  runnerRestartingCloseCode,
  type HostAppRequest,
  type HostHomeFileRequest,
  type HostOutputImageUpload,
  type HostRunFileRequest,
  type RunnerAgentHomeReport,
  type RunnerAppResult,
  type RunnerHomeFileResult,
  type RunnerOutputImagePublish,
  type RunFileTransfer,
  type RunFileTransferBinding,
  type RunnerRunFileResult,
  type RunnerVoiceCommand,
  type RunnerVoiceResult,
  computerAppMaxTimeoutMs,
  CorrelationIdSchema,
  messagePhaseCapability,
  runRetryCapability,
  liveReadersCapability,
  runWorkingCapability,
  runPlacementCapability,
  workspaceDiskCapability,
  type WorkspaceDisk,
  RunnerCommandSchema,
  lendsOnlyItsBrowser,
  sameRunnerConnectionFence,
  type HostToRunnerMessage,
  type RunnerAuxiliaryFrameFence,
  type RunnerAuxiliaryModule,
  type RunnerAuxiliaryStreamId,
  type RunnerAuxiliaryTicketClaims,
  type RunnerConnectionFence,
  type RunnerConnectionLeaseId,
  advertisedRunnerModules,
  type RunnerModuleName,
  type RunnerModuleReadiness,
  type RunnerModuleReadinessReport,
  type HarnessAuthenticationState,
  type McpServer,
  type ModelServer,
  type HarnessInstanceCatalog,
  type LiveMachineFacts,
  type PendingAgentEvent,
  type RunnerCommand,
  type RunnerCommandAccepted,
  type RunnerConnectionId,
  type RunnerDescriptor,
  type RunnerMachineFacts,
  type RunnerOperationalMessage,
  type WatchReconcileActivation,
  type TaskRuntimeFenceSchema,
} from "@opensteer/protocol";
import { CommandDispatchError } from "./execution-coordinator.js";
export interface RunnerPeer {
  readonly id: string;
  /** Enqueues synchronously and resolves when the transport finishes writing. */
  send(message: HostToRunnerMessage): Promise<void>;
  prepareSend?(message: HostToRunnerMessage): () => Promise<void>;
  close(code: number, reason: string): void;
}

/**
 * The one close code that means "this identity is gone, do not come back".
 *
 * Every other refusal a Runner meets — a lease that ran out, a Deployment whose
 * remote access went away, an authentication that failed — is something it
 * should retry, and the computer that supervises it must not tear the slot down
 * over one. Only revocation is terminal, so only revocation gets its own code.
 */
export const runnerIdentityRevokedCloseCode = 4010;

/**
 * Maximum concurrent catalog requests (`host.reconcile-harnesses` + `host.inspect-harnesses`)
 * allowed on the wire per Runner connection across startup, convergence, invalidation,
 * admin refresh, and dispatch. Stays well below the Runner's 64-item catalog request queue.
 */
const maximumConcurrentCatalogRequests = 8;

interface CatalogSlotWaiter {
  highPriority: boolean;
  readonly grant: () => void;
  readonly reject: (error: unknown) => void;
}

/**
 * Whether a device that is only a browser may say this: that it is here, whether its browser works,
 * and its request for the browser's own stream. What a grant refuses by module is refused already;
 * this refuses the rest of what a computer says beside its modules, whatever is added to it later.
 */
function browserMaySay(message: RunnerOperationalMessage): boolean {
  switch (message.type) {
    case "runner.auxiliary.ticket-request":
      return message.module === "browser";
    case "runner.modules.report":
      return true;
    case "runner.heartbeat":
      return (
        message.activeRunIds.length === 0 &&
        message.activeTriggerOccurrenceIds.length === 0 &&
        message.activeWatchActivationIds.length === 0 &&
        // How its computer is doing is not its to say.
        message.machine === undefined &&
        message.workspaceDisk === undefined
      );
    case "runner.executions.attach":
      return message.executions.length === 0 && !message.firings?.length;
    default:
      return false;
  }
}

/** The close reason that travels with it, so a log says why without a lookup. */
export const runnerIdentityRevokedMessage = "Runner identity was revoked";

/**
 * A stream beside the primary connection, already proved to belong to this
 * Runner. The registry owns its identity, fence and lease; the module that
 * asked for it owns the frames that travel on it, which is why nothing here
 * can send.
 */
export interface RunnerAuxiliaryPeer {
  readonly id: string;
  close(code: number, reason: string): void;
}
export interface RunnerIdentity extends RunnerDescriptor {
  /** The enrollment's grant, which the advertised modules never exceed. */
  readonly allowedModules: readonly RunnerModuleName[];
  readonly connectionGeneration: number;
  /**
   * The Personal route generation this computer was admitted under, or null
   * where the Personal rules do not apply to it. Admission commits before
   * registration, so `authorize` compares this against the generation now.
   */
  readonly personalRemoteAccessGeneration: number | null;
  readonly connectionId: RunnerConnectionId;
  readonly connectionLeaseId: RunnerConnectionLeaseId;
  /** Empty without an agents module: a browser-only Runner executes nothing. */
  readonly environmentIds: readonly EnvironmentId[];
  readonly fence: RunnerConnectionFence;
}
export interface RunnerAuxiliaryStream {
  readonly auxiliaryStreamId: RunnerAuxiliaryStreamId;
  readonly fence: RunnerAuxiliaryFrameFence;
  readonly identity: RunnerIdentity;
  readonly streamLeaseExpiresAt: string;
}
export type RunnerStreamLossReason =
  | "host-shutdown"
  | "lease-expired"
  | "revoked"
  | "superseded"
  | "transport-disconnected"
  | "primary-lost"
  | "device-restarting";

/**
 * What the caller of `dispatch` learns. The connection fence is absent because
 * an interrupt for an offline machine is acknowledged without any socket having
 * been involved, and inventing a fence for it would be a lie.
 */
export type RunnerCommandReceipt = Omit<RunnerCommandAccepted, keyof RunnerConnectionFence>;

/**
 * Why a connection ended. Only a revoked identity or a replaced boot proves
 * the Runner's Runs are gone; a lost or superseded connection, or a stopping
 * Host, leaves them to their leases and to reattachment.
 */
/**
 * What an AI account's Runs wait for: its engine being prepared, or somebody signing in to it. The
 * same object for as long as the account's answers say the same, and another one after that.
 */
export interface HarnessWait {
  readonly status: Extract<
    HarnessInstanceCatalog["status"],
    "preparing" | "authentication-required"
  >;
}
export type RunnerDisconnectReason = "lost" | "replaced" | "revoked" | "shutdown" | "superseded";
export interface RunnerDisconnectScope {
  readonly reason: RunnerDisconnectReason;
  readonly runIds: readonly RunId[];
  readonly triggerOccurrenceIds: readonly TriggerOccurrenceId[];
}
export type RunnerLive = Extract<
  RunnerOperationalMessage,
  {
    readonly type: "runner.live";
  }
>;
/** What a refused Runner report is answered for: one Run, under one binding. */
export type RefusedRunnerReport = Pick<PendingAgentEvent, "bindingGeneration" | "runId">;
export type RunnerAttach = Extract<
  RunnerOperationalMessage,
  {
    readonly type: "runner.executions.attach";
  }
>;
export type RunnerAttachResult = Extract<
  HostToRunnerMessage,
  {
    readonly type: "host.executions.attached";
  }
>["results"][number];
export type RunnerAttachFiring = NonNullable<RunnerAttach["firings"]>[number];
export type RunnerAttachFiringResult = NonNullable<
  Extract<
    HostToRunnerMessage,
    {
      readonly type: "host.executions.attached";
    }
  >["firingResults"]
>[number];
export type RunnerProxyTokenRenew = Extract<
  RunnerOperationalMessage,
  {
    readonly type: "runner.proxy-token.renew";
  }
>;
export type RunnerProxyTokenRenewAnswer = Pick<
  Extract<
    HostToRunnerMessage,
    {
      readonly type: "host.proxy-token.renewed";
    }
  >,
  "browserCdp" | "mcp" | "reason"
>;
type RunnerSessionBound = Extract<
  RunnerOperationalMessage,
  {
    readonly type: "runner.session-bound";
  }
>;
type RunnerRunWorking = Extract<
  RunnerOperationalMessage,
  {
    readonly type: "runner.run-working";
  }
>;
type RunnerTriggerResult = Extract<
  RunnerOperationalMessage,
  {
    readonly type: "runner.trigger-result";
  }
>;
type RunnerWatchStatus = Extract<
  RunnerOperationalMessage,
  {
    readonly type: "runner.watch-status";
  }
>;
type RunnerHarnessCatalogInvalidated = Extract<
  RunnerOperationalMessage,
  {
    readonly type: "runner.harness-catalog-invalidated";
  }
>;
export interface RunnerRegistryHooks {
  bindRunFileTransfer?(
    transfer: RunFileTransfer,
    method: "GET" | "PUT",
    binding: RunFileTransferBinding,
    signal: AbortSignal,
  ): void;
  onAppState?(identity: RunnerIdentity, state: RunnerAppState): void;
  /**
   * The person stopped agents on this Runner's computer (`stoppedSince`), or
   * resumed them (null). Held work may be dispatched again on resume.
   */
  onAgentWork?(identity: RunnerIdentity, stoppedSince: Date | null): void;
  onSleepAnnounced?(identity: RunnerIdentity): void;
  authorize(identity: RunnerIdentity): Promise<void>;
  /** Persist the Runner receipt before any causally later event is admitted. */
  onCommandAccepted?(identity: RunnerIdentity, receipt: RunnerCommandAccepted): Promise<void>;
  onEvent(identity: RunnerIdentity, event: PendingAgentEvent): Promise<number>;
  /**
   * Reports of one Run that waited together (`reportsWithOthers`), recorded all or none. After a
   * failure each is handed to `onEvent` alone.
   */
  onEvents?(identity: RunnerIdentity, events: readonly PendingAgentEvent[]): Promise<number>;
  /**
   * The Host refused a durable event as invalid for its Run, not because the
   * store was unavailable. The hook settles the Run as its owner sees fit; the
   * registry then tells this Runner to stop the Run and ignores what it still
   * sends for it.
   */
  onEventRefused?(
    identity: RunnerIdentity,
    event: RefusedRunnerReport,
    refusal: Error,
  ): Promise<void>;
  /**
   * A Run's live progress from the connection that owns it. It is fast and
   * synchronous: progress is forwarded or dropped, never stored or awaited.
   */
  onLive?(identity: RunnerIdentity, live: RunnerLive): void;
  onSkillReport?(
    identity: RunnerIdentity,
    report: import("@opensteer/protocol").RunnerSkillMetadataReport,
  ): Promise<void>;
  onSettingsReport?(
    identity: RunnerIdentity,
    report: import("@opensteer/protocol").RunnerSettingsReport,
  ): Promise<void>;
  onAgentInstructionsReport?(
    identity: RunnerIdentity,
    report: import("@opensteer/protocol").RunnerAgentInstructionsReport,
  ): Promise<void>;
  onAgentHomeReady?(): void;
  onAgentHomeReport?(
    identity: RunnerIdentity,
    report: RunnerAgentHomeReport,
    signal: AbortSignal,
  ): Promise<boolean>;
  onOutputImagePublish?(
    identity: RunnerIdentity,
    request: RunnerOutputImagePublish,
    signal: AbortSignal,
  ): Promise<Omit<HostOutputImageUpload, keyof RunnerConnectionFence | "requestId" | "type">>;
  /** The Agent home this Runner hosts, which its welcome names so it reports settings.json at once. */
  agentHome?(identity: RunnerIdentity): Promise<{
    agentHome: import("@opensteer/core").ComputerFolder;
    agentHomeIsProvisional?: true;
    /** The Host's copy of Agent home after a move, to be placed before Agent home is reported. */
    agentHomeHandover?: import("@opensteer/protocol").AgentHomeHandoverOffer;
  } | null>;
  /**
   * Fires once the connection is live and reachable, which `authorize` cannot
   * do: authorization runs before the connection is inserted, so nothing it
   * does can talk to the Runner. This is where the Host takes whatever durable
   * record of a connected Runner it wants; it is not an admission check, so it
   * neither delays nor can refuse the connection.
   */
  onRegistered?(identity: RunnerIdentity): Promise<void>;
  onPluginsSyncRequest?(identity: RunnerIdentity): Promise<void> | void;
  /**
   * Renews the leases of the Runs a heartbeat names and returns the ones it
   * renewed; the Runner is told only after the renewal is durable.
   */
  onHeartbeat?(
    identity: RunnerIdentity,
    activeRunIds: readonly RunId[],
    activeTriggerOccurrenceIds: readonly TriggerOccurrenceId[],
    activeWatchActivationIds: readonly TriggerWatchActivationId[],
  ): Promise<readonly RunId[] | void>;
  /**
   * Settles which of the Runs a new connection announces continue on it. A
   * Host without this hook resumes nothing: every announced Run is revoked.
   */
  onAttach?(
    identity: RunnerIdentity,
    executions: RunnerAttach["executions"],
  ): Promise<readonly RunnerAttachResult[]>;
  onAttachFirings?(
    identity: RunnerIdentity,
    firings: readonly RunnerAttachFiring[],
  ): Promise<readonly RunnerAttachFiringResult[]>;
  onRenewProxyToken?(
    identity: RunnerIdentity,
    request: RunnerProxyTokenRenew,
  ): Promise<RunnerProxyTokenRenewAnswer>;
  /** The Runner's Runs are settled and new work may be dispatched to it. */
  onAttached?(identity: RunnerIdentity): Promise<void>;
  /** A held Run slot or an AI account that Runs waited for became available for dispatch. */
  onRunDispatchAvailable?(): void;
  onHarnessCatalogInvalidated?(
    identity: RunnerIdentity,
    invalidation: RunnerHarnessCatalogInvalidated,
  ): Promise<void>;
  onHarnessDriverChanged?(identity: RunnerIdentity): Promise<void>;
  onSessionBound?(identity: RunnerIdentity, binding: RunnerSessionBound): Promise<void>;
  onRunWorking?(identity: RunnerIdentity, working: RunnerRunWorking): Promise<void>;
  /** What a task has running after its replies changed. */
  onBackgroundWork?(
    identity: RunnerIdentity,
    list: MessageOf<"runner.background-work">,
  ): Promise<void>;
  /** The services tasks keep on this computer changed. */
  onServices?(identity: RunnerIdentity, list: MessageOf<"runner.services">): Promise<void>;
  /** An engine moved a task's conversation to another of its models. */
  onModelChanged?(
    identity: RunnerIdentity,
    change: MessageOf<"runner.model-changed">,
  ): Promise<void>;
  /** News of such work. False leaves it owed, and the Runner sends it again. */
  onBackgroundReport?(
    identity: RunnerIdentity,
    report: MessageOf<"runner.background-report">,
  ): Promise<boolean>;
  onTriggerResult?(
    identity: RunnerIdentity,
    result: RunnerTriggerResult,
  ): Promise<void | "retired">;
  onWatchStatus?(identity: RunnerIdentity, status: RunnerWatchStatus): Promise<void>;
  onDisconnect?(identity: RunnerIdentity, scope: RunnerDisconnectScope): Promise<void>;
  /** Signed device facts reported by a Runner on connect or whenever OS permissions/state change. */
  onDeviceFacts?(identity: RunnerIdentity, facts: DeviceFacts): Promise<void>;
  onBrowserExit?(identity: RunnerIdentity, report: import("@opensteer/protocol").ExitReport): void;
  /** Recorded when a Runner announces sleep or clears an unrealized sleep announcement. */
  onSleepRecorded?(identity: RunnerIdentity, asleepSince: Date | null): Promise<void>;
  /**
   * The Runner was asked to stop (an update, a quit, a restart). Runs this boot
   * loses are then a planned restart, not a crash. The Runner stays connected
   * until this is recorded, so it is awaited on the message lane.
   */
  onPlannedStop?(identity: RunnerIdentity, updating: boolean): Promise<void>;
  /**
   * A module said what it can actually do. Readiness never comes from a
   * heartbeat, so this is the only way a module becomes routable.
   */
  /** Called once per report message, with only the modules whose readiness changed. */
  onModuleReadiness?(
    identity: RunnerIdentity,
    reports: readonly RunnerModuleReadinessReport[],
  ): Promise<void>;
  /** An auxiliary stream went away. Whatever it was serving must stop. */
  onAuxiliaryLost?(stream: RunnerAuxiliaryStream, reason: RunnerStreamLossReason): void;
  /**
   * Mints the short-lived, one-use credential the Runner presents on a new
   * auxiliary socket. Only the Host holds the signing key, so the registry asks
   * rather than issues.
   */
  issueAuxiliaryTicket?(
    identity: RunnerIdentity,
    module: RunnerAuxiliaryModule,
  ): Promise<{
    readonly expiresAt: string;
    readonly ticket: string;
  }>;
  /**
   * Fresh capability tokens for a Run this Runner boot holds, or a refusal once
   * its grant has ended. A throw means the Host could not decide now. Only the
   * Host holds the signing key.
   */
  refreshRunCredentials?(
    identity: RunnerIdentity,
    runId: RunId,
  ): Promise<
    Exclude<
      Extract<
        HostToRunnerMessage,
        {
          type: "host.grants.credentials";
        }
      >["result"],
      {
        readonly status: "unavailable";
      }
    >
  >;
}
type MessageOf<Type extends RunnerOperationalMessage["type"]> = Extract<
  RunnerOperationalMessage,
  { readonly type: Type }
>;
type TaskAnswer = MessageOf<"runner.thread.stop.recheck.result" | "runner.background-work.output">;
interface PendingTaskAnswer {
  readonly resolve: (answer: TaskAnswer) => void;
  readonly reject: (error: unknown) => void;
}
interface PendingAck {
  rejectedBeforeAdmission?: true;
  /** The attempt this command was sent to, even if the Run is later rebound. */
  effectBinding?: OwnedRunBinding;
  readonly beforeAck?: () => Promise<void>;
  readonly commandType: RunnerCommand["type"];
  readonly runBinding?: { readonly runId: RunId; readonly bindingGeneration: number };
  readonly triggerOccurrenceId?: TriggerOccurrenceId;
  readonly reject: (error: unknown) => void;
  readonly resolve: (result: RunnerCommandAccepted) => void;
}
interface PendingTriggerProgram {
  readonly executionGeneration: number;
  readonly reject: (error: unknown) => void;
  readonly resolve: () => void;
}

/**
 * The desired-profile list both catalog messages carry. They are the same
 * shape on purpose: a reconciliation and a read differ in authority, not in
 * what they describe, so one answer can serve either question.
 */
export type HarnessCatalogRequestDefinitions = Extract<
  HostToRunnerMessage,
  {
    readonly type: "host.reconcile-harnesses";
  }
>["harnesses"];
interface PendingCatalog {
  readonly expected: ReadonlyMap<string, string>;
  readonly expectsReconciliation: boolean;
  readonly onWireSettled: () => void;
  readonly reject: (error: unknown) => void;
  readonly resolve: (result: {
    readonly catalogs: readonly HarnessInstanceCatalog[];
    readonly reconciled?: boolean;
  }) => void;
}
interface PendingHarnessAuthentication {
  readonly renewal: boolean;
  readonly driverKind: HarnessId;
  readonly harnessInstanceId: HarnessInstanceId;
  readonly reject: (error: unknown) => void;
  readonly resolve: (state: HarnessAuthenticationState) => void;
}

/**
 * What a caller asks the owning machine to do. The fence is absent because only
 * the registry knows which socket is current, and a request fenced to a stale
 * one must never be sent at all.
 */
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type BackgroundTextResult = Extract<
  RunnerOperationalMessage,
  {
    readonly type: "runner.background-text-result";
  }
>["result"];
interface PendingBackgroundText {
  readonly expiresAt: number;
  readonly reject: (error: unknown) => void;
  readonly resolve: (result: BackgroundTextResult) => void;
}
interface PendingMcpServers {
  readonly reject: (error: unknown) => void;
  readonly resolve: (servers: readonly McpServer[]) => void;
}
interface PendingModelServers {
  readonly reject: (error: unknown) => void;
  readonly resolve: (servers: readonly ModelServer[]) => void;
}
interface OwnedRunBinding {
  readonly environmentId: EnvironmentId;
  readonly bindingGeneration: number;
  readonly threadId: ThreadId;
  /** Only receipts already on the wire whose durable writes are still in progress. */
  accepting?: Set<Promise<void>>;
}
interface RunnerConnection {
  agentHomeReady: boolean;
  /** Opensteer moved to it: its Agent home was offered to this Runner and is not confirmed yet. */
  agentHomeArriving: boolean;
  /** The Runs this Runner was last told somebody reads. */
  liveReaders?: string;
  /**
   * Whether this connection's Runner has said which Runs it holds and the Host
   * has answered. Nothing is dispatched to it before: a Run sent earlier could
   * be confused with one it carried over from its previous connection.
   */
  attached: boolean;
  /** Committed progress not yet acknowledged to the Runner, per Run. */
  readonly eventAcks: Map<
    RunId,
    {
      sessionBound: boolean;
      throughOrdinal: number;
    }
  >;
  eventAckTimer: NodeJS.Timeout | undefined;
  /**
   * Runs the Host ended without this Runner. Their later events and progress
   * are discarded rather than refused again: the Runner has been told to stop.
   */
  readonly revokedRunIds: Set<RunId>;
  readonly disconnected: {
    readonly controller: AbortController;
    readonly promise: Promise<void>;
    readonly resolve: () => void;
  };
  identity: RunnerIdentity;
  readonly peer: RunnerPeer;
  pluginSyncTail: Promise<void>;
  readonly pendingAcks: Map<string, PendingAck>;
  readonly pendingCatalogs: Map<string, PendingCatalog>;
  readonly pendingHarnessAuthentications: Map<string, PendingHarnessAuthentication>;
  readonly pendingVoice: Map<
    string,
    {
      resolve: (result: RunnerVoiceResult) => void;
      reject: (error: unknown) => void;
    }
  >;
  readonly pendingBackgroundText: Map<string, PendingBackgroundText>;
  readonly pendingModelServers: Map<string, PendingModelServers>;
  readonly pendingMcpServers: Map<string, PendingMcpServers>;
  readonly pendingTriggerPrograms: Map<TriggerOccurrenceId, PendingTriggerProgram>;
  readonly pendingAppSyncs: Map<
    string,
    { resolve: (result: RunnerAppsSyncResult) => void; reject: (error: unknown) => void }
  >;
  readonly pendingApps: Map<
    string,
    {
      appId: string;
      resolve: (result: RunnerAppResult) => void;
      reject: (error: unknown) => void;
    }
  >;
  readonly pendingRunFiles: Map<
    string,
    {
      resolve: (result: RunnerRunFileResult) => void;
      reject: (error: unknown) => void;
    }
  >;
  readonly pendingHomeFiles: Map<
    string,
    {
      resolve: (result: RunnerHomeFileResult) => void;
      reject: (error: unknown) => void;
    }
  >;
  /** Questions about one task's processes, by the id their answers repeat. */
  readonly pendingTaskAnswers: Map<string, PendingTaskAnswer>;
  /**
   * Work that may have crossed the transport boundary on this exact socket.
   * An acknowledgement can be lost after the Runner accepted a command. The Host must retain ownership
   * until a terminal event, an explicit rejection, or disconnect recovery.
   */
  readonly ownedRunIds: Set<RunId>;
  /**
   * The binding and placement each Run was dispatched with on this socket.
   * Only these Runs may stream progress here: a heartbeat says what a Runner
   * claims to be running, never what the Host gave it to run.
   */
  readonly ownedRunBindings: Map<RunId, OwnedRunBinding>;
  readonly ownedTriggerOccurrenceIds: Set<TriggerOccurrenceId>;
  /** Latest bounded observation reported by the Runner. Heartbeats replace
   * this snapshot; only Host-dispatched ownership is monotonic. */
  observedRunIds: Set<RunId>;
  observedTriggerOccurrenceIds: Set<TriggerOccurrenceId>;
  /**
   * The computer's memory, CPU and power as its last heartbeat stated them.
   * Like `observedRunIds`, each heartbeat replaces it, and it lives only here:
   * it is never written to the database, so an idle heartbeat stays free.
   */
  machine: RunnerMachineFacts | undefined;
  workspaceDisk: WorkspaceDisk | undefined;
  /**
   * Orders authoritative reconciliations against one another, and nothing else.
   * Two reconciliations disagree about the complete desired set, so the later
   * one must win; a read-only inspection has no such relationship with anything
   * and used to queue behind every reconciliation for no reason at all — which
   * meant one slow Runner turned every dispatch check into head-of-line waiting.
   */
  reconciliationTail: Promise<void>;
  /** Exact `catalogFingerprint(desired)` last explicitly confirmed with `reconciled: true`. */
  confirmedReconciliationFingerprint: string | undefined;
  /**
   * What each module last reported about itself. A module absent from this map
   * has said nothing since this connection began and is not routable, which is
   * exactly the state a freshly reconnected Runner should be in.
   */
  readonly readiness: Map<RunnerModuleName, RunnerModuleReadinessReport>;
  readonly auxiliaryStreams: Map<RunnerAuxiliaryModule, AuxiliaryStream>;
  authenticatedAt: number;
  lastHeartbeatSentAt: number | undefined;
  leaseExpiresAt: number;
  leaseTimer: NodeJS.Timeout | undefined;
  /**
   * Catalog requests already on the wire, keyed by the exact set they asked
   * about. Dispatch inspects live on every run, so a burst of runs on one
   * environment collapses into a single Runner round trip instead of N.
   */
  readonly inFlightCatalogs: Map<string, InFlightCatalog>;
  /**
   * Single-profile lookup onto in-flight catalog requests (including selective
   * `host.reconcile-harnesses` inspecting a subset of profiles), keyed by each
   * inspected profile's single-profile fingerprint so a concurrent first-turn
   * `inspectHarnesses([selected])` coalesces onto the in-flight reconciliation.
   */
  readonly inFlightCatalogsByProfile: Map<string, InFlightCatalog>;
  /** Shared per-connection catalog concurrency gate (<= maximumConcurrentCatalogRequests). */
  catalogSlotsActive: number;
  readonly catalogSlotQueue: CatalogSlotWaiter[];
  /**
   * Requests already sent on the wire whose callers all gave up. Each entry holds
   * the request's wire-slot release callback until the Runner's late reply arrives
   * (or the connection disconnects), so abandoned requests stay counted against
   * `maximumConcurrentCatalogRequests` and late replies are dropped cleanly.
   */
  readonly abandonedCatalogs: Map<string, () => void>;
  readonly sleptInMemory: boolean;
  readonly catalogCache: Map<
    string,
    {
      readonly catalog: HarnessInstanceCatalog;
      readonly expiresAt: number;
      readonly ttlMs: number;
      readonly fingerprint: string;
      readonly revision: number;
    }
  >;
  /**
   * AI accounts that could take no Run at their last answer, and why. Their
   * Runs wait undispatched until an answer says something else; one still
   * preparing also until its Runner reports preparation settled.
   */
  readonly waitingHarnesses: Map<HarnessInstanceId, HarnessWait>;
  catalogRequestRevision: number;
  readonly catalogGenerations: Map<HarnessInstanceId, number>;
  lastSeenAt: number;
  /** Timestamp when this connection last reported `runner.power.sleeping`. */
  sleepAnnouncedAtMs: number | undefined;
  /** When the person stopped agents on this computer, as its last notice said. */
  agentsStoppedAtMs: number | undefined;
}
interface RunnerRegistryOptions {
  readonly commandAckTimeoutMs?: number;
  readonly connectionLeaseMs?: number;
  /** How long a Run's execution lease lasts without renewal; it paces heartbeats. */
  readonly executionLeaseMs?: number;
  readonly hooks: RunnerRegistryHooks;
  /** Whether a computer the Home wakes may come in now: one that may not takes no work either. */
  readonly mayWake?: () => boolean;
  readonly now?: () => number;
}

/**
 * How long a silent socket keeps its authority. A TCP connection can stay open
 * long after the process behind it stopped answering, so a live socket is not
 * evidence that the machine is there; the Runner has to keep saying so.
 */
const defaultConnectionLeaseMs = 2 * 60_000;
const defaultExecutionLeaseMs = 90_000;
/** How long committed events wait to be acknowledged together. */
const eventAckBatchMs = 200;
const maximumConnectionLeaseMs = 5 * 60_000;
const maximumHeartbeatClockSkewMs = 30_000;
/**
 * How long a ready catalog stays valid in memory before a non-fresh read asks the
 * Runner again. Background convergence refreshes ready catalogs every 30 minutes
 * (`harnessCatalogMaxAgeMs`); this 5-minute grace keeps steady-state dispatches
 * from blocking on refresh boundaries, while auth/profile changes and Runner
 * invalidations still evict the cache immediately.
 */
export const readyHarnessCatalogCacheTtlMs = 35 * 60 * 1_000;
/** The first retry for a failed inspection. Repeated failures back off to 30 minutes. */
export const unsettledHarnessCatalogCacheTtlMs = 30_000;
const maximumHarnessCatalogRetryMs = 30 * 60_000;
/**
 * How long a computer that reported going to sleep stays "asleep" while
 * disconnected before the Home treats it as offline again (7 days). Covers
 * multi-day standby/hibernation (e.g. a closed MacBook over a weekend or trip)
 * without leaving a powered-off or abandoned computer marked asleep forever.
 */
export const runnerMaxAsleepDurationMs = 7 * 24 * 60 * 60 * 1_000;
interface RunnerSleep {
  readonly since: number;
  readonly generation: number;
  /** The Home can wake it: it is asleep for as long as nothing does. */
  readonly wakeable: boolean;
  /** Its memory is gone or could not be woken, so it comes back without what was open. */
  readonly startsAnew?: true;
  /** What it said of its tasks and engines when it was last connected. */
  readonly agents: RunnerDescriptor["modules"]["agents"];
  /** What this Runner process had confirmed. It holds if the same one comes back. */
  readonly confirmed?: {
    readonly bootId: RunnerIdentity["bootId"];
    readonly catalogs: RunnerConnection["catalogCache"];
  };
}
/** Of the computers that report sleep, the Linux ones are Cloud Computers, which their Home wakes. */
function homeWakes(platform: string | null): boolean {
  return platform === "linux";
}
/**
 * The ready engines of a Runner that slept in its computer's memory. Nothing there changed or grew
 * older meanwhile, so its next task does not wait for them to be read again.
 */
function catalogsAfterSleep(
  catalogs: RunnerConnection["catalogCache"],
  sleptMs: number,
): RunnerConnection["catalogCache"] {
  return new Map(
    [...catalogs].flatMap(([id, cached]) =>
      cached.catalog.status === "ready"
        ? // Every answer on the new connection is newer than this one.
          [[id, { ...cached, expiresAt: cached.expiresAt + sleptMs, revision: 0 }]]
        : [],
    ),
  );
}
function sleepExpired(sleep: RunnerSleep, now: number): boolean {
  return !sleep.wakeable && now - sleep.since >= runnerMaxAsleepDurationMs;
}
/**
 * A fresh heartbeat arriving more than this long after `runner.power.sleeping`
 * proves the computer stayed awake (e.g. sleep cancelled or Dark Wake), so a
 * later crash does not look like sleep.
 */
const sleepAnnouncementHeartbeatClearMs = 5_000;

/**
 * A request a person is waiting on in the app. It ends before the client's own
 * 30 s transport deadline (`packages/client/src/connections/host-transport.ts`),
 * so the person reads that the computer was slow rather than that the
 * Deployment is unreachable.
 */
export const interactiveRunnerRequestTimeoutMs = 20_000;
/** The computer starts every one of the account's servers to answer, and says so itself by then. */
const mcpServersRequestTimeoutMs = 45_000;
const mcpServersNeedUpdate = "Update Opensteer on this computer to manage its MCP servers.";
interface AuxiliaryStream {
  readonly admittedAt: number;
  readonly auxiliaryStreamId: RunnerAuxiliaryStreamId;
  readonly fence: RunnerAuxiliaryFrameFence;
  readonly identity: RunnerIdentity;
  readonly module: RunnerAuxiliaryModule;
  readonly peer: RunnerAuxiliaryPeer;
  detached: boolean;
  lastHeartbeatSentAt: number | undefined;
  leaseExpiresAt: number;
  leaseTimer: NodeJS.Timeout | undefined;
}
export class RunnerRegistry {
  /** The Runs whose live text somebody reads now. */
  #liveReaders: ReadonlySet<RunId> = new Set();
  readonly #hooks: RunnerRegistryHooks;
  readonly #commandAckTimeoutMs: number;
  readonly #connectionLeaseMs: number;
  readonly #executionLeaseMs: number;
  readonly #now: () => number;
  readonly #byRunner = new Map<RunnerId, RunnerConnection>();
  readonly #auxiliaryByPeer = new Map<string, AuxiliaryStream>();
  readonly #byEnvironment = new Map<EnvironmentId, RunnerConnection>();
  readonly #byPeer = new Map<string, RunnerConnection>();
  // A cancellation fence exists only while its interrupt dispatch is in flight,
  // or while the exact execution remains owned by this live connection. Durable
  // Host state prevents a fresh execute after authority was revoked; this fence
  // only closes the concurrent dispatch interval and therefore needs no TTL.
  readonly #canceledRuns = new Map<
    RunId,
    {
      active: boolean;
      pendingInterrupts: number;
      threadId: string;
    }
  >();
  readonly #canceledTriggerOccurrences = new Map<
    TriggerOccurrenceId,
    {
      active: boolean;
      pendingInterrupts: number;
    }
  >();
  readonly #hookOperations = new Set<Promise<unknown>>();
  readonly #revokedRunnerIds = new Set<RunnerId>();
  /**
   * The newest connection generation each Runner has started registering with.
   * It outlives the connection, so an older generation that resumes after a
   * newer one came and went is still refused.
   */
  readonly #highestGeneration = new Map<RunnerId, number>();
  readonly #mayWake: () => boolean;
  /** Disconnected Runners that reported sleep. */
  readonly #asleep = new Map<RunnerId, RunnerSleep>();
  /**
   * Runners whose computer had agents stopped by the person when their last
   * connection ended. In memory only: a Home restart forgets it, and the
   * Runner says it again when it reconnects still stopped.
   */
  readonly #agentsStopped = new Map<
    RunnerId,
    { readonly since: number; readonly generation: number }
  >();
  readonly #lifetime = new AbortController();
  #closing = false;
  #closePromise: Promise<void> | undefined;
  constructor(options: RunnerRegistryOptions) {
    this.#hooks = options.hooks;
    this.#mayWake = options.mayWake ?? (() => true);
    this.#commandAckTimeoutMs = options.commandAckTimeoutMs ?? 15_000;
    this.#connectionLeaseMs = options.connectionLeaseMs ?? defaultConnectionLeaseMs;
    if (this.#connectionLeaseMs < 1 || this.#connectionLeaseMs > maximumConnectionLeaseMs) {
      throw new Error("Runner connection lease must be between 1ms and five minutes");
    }
    this.#now = options.now ?? (() => Date.now());
    this.#executionLeaseMs = options.executionLeaseMs ?? defaultExecutionLeaseMs;
  }
  async register(identity: RunnerIdentity, peer: RunnerPeer): Promise<RunnerIdentity> {
    this.#assertOpen();
    if (this.#revokedRunnerIds.has(identity.runnerId)) {
      throw new OpensteerError({
        code: "forbidden",
        message: "Runner identity is revoked",
      });
    }
    if (this.#byPeer.has(peer.id)) {
      throw new OpensteerError({
        code: "conflict",
        message: "Runner peer is already registered",
      });
    }
    this.#assertNewestGeneration(identity);
    this.#highestGeneration.set(identity.runnerId, identity.connectionGeneration);
    await this.#runHook(() => this.#hooks.authorize(identity));
    const agentHome = await this.#runHook(() => this.#hooks.agentHome?.(identity));
    this.#assertOpen();
    if (this.#revokedRunnerIds.has(identity.runnerId)) {
      throw new OpensteerError({
        code: "forbidden",
        message: "Runner identity is revoked",
      });
    }
    // Replacing a prior connection awaits its disconnect hook, and a newer
    // generation can install itself meanwhile. So the check repeats until no
    // mapping remains, with nothing awaited between the last check and install:
    // an older generation never replaces a newer one.
    for (;;) {
      for (const environmentId of identity.environmentIds) {
        const owner = this.#byEnvironment.get(environmentId);
        if (owner && owner.identity.runnerId !== identity.runnerId) {
          throw new OpensteerError({
            code: "conflict",
            message: `Execution environment ${environmentId} already belongs to another Runner`,
          });
        }
      }
      const prior = this.#byRunner.get(identity.runnerId);
      if (!prior) break;
      if (prior.identity.connectionGeneration >= identity.connectionGeneration) {
        throw new OpensteerError({
          code: "forbidden",
          message: "Runner connection generation is stale",
        });
      }
      const sameBoot = prior.identity.bootId === identity.bootId;
      await this.#disconnect(
        prior,
        new Error(sameBoot ? "Runner reconnected" : "Runner reconnected with a new boot"),
        4001,
        sameBoot ? "superseded" : "replaced",
      );
      this.#assertOpen();
      if (this.#revokedRunnerIds.has(identity.runnerId)) {
        throw new OpensteerError({
          code: "forbidden",
          message: "Runner identity is revoked",
        });
      }
    }
    this.#assertNewestGeneration(identity);
    const settled = deferred<void>();
    const now = this.#now();
    const previouslyStopped = this.#agentsStopped.has(identity.runnerId);
    const sleep = this.#asleep.get(identity.runnerId);
    const confirmed = sleep?.confirmed;
    const connection: RunnerConnection = {
      attached: false,
      auxiliaryStreams: new Map(),
      eventAckTimer: undefined,
      eventAcks: new Map(),
      authenticatedAt: now,
      disconnected: {
        controller: new AbortController(),
        promise: settled.promise,
        resolve: () => settled.resolve(),
      },
      identity,
      inFlightCatalogs: new Map(),
      inFlightCatalogsByProfile: new Map(),
      catalogSlotsActive: 0,
      catalogSlotQueue: [],
      abandonedCatalogs: new Map(),
      sleptInMemory: confirmed?.bootId === identity.bootId,
      catalogCache:
        sleep && confirmed?.bootId === identity.bootId
          ? catalogsAfterSleep(confirmed.catalogs, now - sleep.since)
          : new Map(),
      waitingHarnesses: new Map(),
      catalogGenerations: new Map(),
      catalogRequestRevision: 0,
      lastHeartbeatSentAt: undefined,
      lastSeenAt: now,
      leaseExpiresAt: now + this.#connectionLeaseMs,
      leaseTimer: undefined,
      readiness: new Map(),
      reconciliationTail: Promise.resolve(),
      confirmedReconciliationFingerprint: undefined,
      revokedRunIds: new Set(),
      peer,
      pluginSyncTail: Promise.resolve(),
      pendingAcks: new Map(),
      pendingCatalogs: new Map(),
      pendingHarnessAuthentications: new Map(),
      pendingModelServers: new Map(),
      pendingMcpServers: new Map(),
      pendingVoice: new Map(),
      pendingBackgroundText: new Map(),
      pendingTriggerPrograms: new Map(),
      pendingApps: new Map(),
      pendingAppSyncs: new Map(),
      pendingRunFiles: new Map(),
      pendingHomeFiles: new Map(),
      pendingTaskAnswers: new Map(),
      agentHomeReady: false,
      agentHomeArriving: agentHome?.agentHomeHandover !== undefined,
      ownedRunIds: new Set(),
      ownedRunBindings: new Map(),
      ownedTriggerOccurrenceIds: new Set(),
      observedRunIds: new Set(),
      observedTriggerOccurrenceIds: new Set(),
      machine: undefined,
      workspaceDisk: undefined,
      sleepAnnouncedAtMs: undefined,
      agentsStoppedAtMs:
        identity.agentsStoppedSince && identity.capabilities.includes(runnerAgentStopCapability)
          ? Math.min(Date.parse(identity.agentsStoppedSince), now)
          : undefined,
    };
    connection.leaseTimer = this.#leaseTimer(connection);
    this.#asleep.delete(identity.runnerId);
    this.#agentsStopped.delete(identity.runnerId);
    this.#byRunner.set(identity.runnerId, connection);
    this.#byPeer.set(peer.id, connection);
    for (const environmentId of identity.environmentIds)
      this.#byEnvironment.set(environmentId, connection);
    try {
      await peer.send({
        ...identity.fence,
        allowedModules:
          identity.device?.platform === "ios"
            ? identity.allowedModules.filter((module) =>
                advertisedRunnerModules(identity.modules).includes(module),
              )
            : [...identity.allowedModules],
        connectionLeaseExpiresAt: new Date(connection.leaseExpiresAt).toISOString(),
        environmentIds: [...identity.environmentIds],
        // Several renewals fit in one execution lease, so one lost heartbeat
        // never costs a Run its lease.
        heartbeatIntervalMs: Math.min(15_000, Math.floor(this.#executionLeaseMs / 4)),
        ...(identity.capabilities.includes(runnerPowerStateCapability)
          ? { acceptsPowerState: true as const }
          : {}),
        ...(identity.capabilities.includes(runnerPlannedStopCapability) && this.#hooks.onPlannedStop
          ? {
              acceptsPlannedStop: true as const,
              ...(identity.capabilities.includes(runnerUpdateStopCapability)
                ? { acceptsUpdateStop: true as const }
                : {}),
            }
          : {}),
        ...(this.#hooks.onBrowserExit && identity.capabilities.includes("browser-exit-v1")
          ? { acceptsBrowserExit: true as const }
          : {}),
        ...(reportsDeviceFacts(identity) ? { acceptsDeviceFacts: true as const } : {}),
        ...(identity.capabilities.includes(runnerAgentStopCapability)
          ? { acceptsAgentStop: true as const }
          : {}),
        ...(identity.capabilities.includes(attemptStopStateCapability)
          ? { acceptsAttemptStopState: true as const }
          : {}),
        ...(identity.capabilities.includes("automation-script-v1")
          ? { acceptsAutomationScripts: true as const }
          : {}),
        ...(this.#acceptsHomeFiles(identity) ? { acceptsHomeFiles: true as const } : {}),
        ...agentHome,
        ...(identity.capabilities.includes(runRetryCapability)
          ? { runRetryEvents: true as const }
          : {}),
        ...(identity.capabilities.includes(messagePhaseCapability)
          ? { messagePhaseEvents: true as const }
          : {}),
        ...(identity.capabilities.includes(workspaceDiskCapability)
          ? { acceptsWorkspaceDisk: true as const }
          : {}),
        ...(identity.capabilities.includes(runPlacementCapability)
          ? { acceptsRunPlacement: true as const }
          : {}),
        ...(identity.capabilities.includes(runWorkingCapability)
          ? { acceptsRunWorking: true as const }
          : {}),
        serverTime: new Date(now).toISOString(),
        type: "host.welcome",
      });
    } catch (error) {
      await this.#disconnect(
        connection,
        error instanceof Error
          ? error
          : new Error("Runner welcome failed", {
              cause: error,
            }),
        1011,
      );
      throw error;
    }
    if (this.#byPeer.get(peer.id) !== connection) {
      throw new OpensteerError({
        code: "conflict",
        message: "Runner disconnected before registration completed",
      });
    }
    if (this.#hooks.onRegistered) {
      void this.#runHook(() => this.#hooks.onRegistered?.(identity)).catch(() => undefined);
    }
    if (identity.agentsStoppedSince === null && previouslyStopped)
      this.#hooks.onAgentWork?.(identity, null);
    return identity;
  }
  #assertNewestGeneration(identity: Pick<RunnerIdentity, "connectionGeneration" | "runnerId">) {
    if ((this.#highestGeneration.get(identity.runnerId) ?? -1) > identity.connectionGeneration)
      throw new OpensteerError({
        code: "forbidden",
        message: "Runner connection generation is stale",
      });
  }
  /** The current connection generation serving an environment, for fencing catalog writes. */
  connectionGenerationFor(environmentId: EnvironmentId): number | undefined {
    return this.#byEnvironment.get(environmentId)?.identity.connectionGeneration;
  }
  /** The in-memory connection fence: superseded or revoked connections fail it. */
  isCurrentConnection(identity: Pick<RunnerIdentity, "connectionId" | "runnerId">): boolean {
    return (
      !this.#revokedRunnerIds.has(identity.runnerId) &&
      this.#byRunner.get(identity.runnerId)?.identity.connectionId === identity.connectionId
    );
  }
  identityForEnvironment(environmentId: EnvironmentId): RunnerIdentity | undefined {
    return this.#byEnvironment.get(environmentId)?.identity;
  }
  identityForRunner(runnerId: RunnerId): RunnerIdentity | undefined {
    return this.#byRunner.get(runnerId)?.identity;
  }
  /** Whether this computer still takes over Agent home after a move, so its work waits. */
  isAgentHomeArriving(runnerId: RunnerId): boolean {
    return this.#byRunner.get(runnerId)?.agentHomeArriving === true;
  }
  isAgentHomeReady(runnerId: RunnerId): boolean {
    const connection = this.#byRunner.get(runnerId);
    return connection?.agentHomeReady === true && connection.leaseExpiresAt > this.#now();
  }
  pluginSyncIdentity(runnerId: RunnerId): RunnerIdentity | undefined {
    const connection = this.#byRunner.get(runnerId);
    if (
      connection &&
      connection.leaseExpiresAt > this.#now() &&
      this.isCurrentConnection(connection.identity) &&
      connection.identity.modules.agents &&
      connection.identity.capabilities.includes(pluginSyncCapability)
    ) {
      return connection.identity;
    }
    return undefined;
  }

  pluginSyncRunners(): readonly RunnerIdentity[] {
    return [...this.#byRunner.keys()].flatMap((runnerId) => {
      const identity = this.pluginSyncIdentity(runnerId);
      return identity ? [identity] : [];
    });
  }

  async sendPluginsSync(
    runnerId: RunnerId,
    payload: Pick<HostPluginsSync, "manifestId" | "versions" | "token" | "tokenExpiresAt">,
  ): Promise<void> {
    const identity = this.pluginSyncIdentity(runnerId);
    const connection = this.#byRunner.get(runnerId);
    if (!identity || !connection) return;
    const { versions, ...manifest } = payload;
    const chunkSize = hostPluginsSyncMaxVersionsPerChunk;
    const chunkCount = Math.max(1, Math.ceil(versions.length / chunkSize));
    // Wait for each write and keep manifests in snapshot order on this connection.
    const writing = connection.pluginSyncTail.then(async () => {
      for (let chunkIndex = 0; chunkIndex < chunkCount; chunkIndex++) {
        if (this.pluginSyncIdentity(runnerId)?.connectionId !== identity.connectionId) return;
        const start = chunkIndex * chunkSize;
        await connection.peer.send({
          ...manifest,
          ...identity.fence,
          type: "host.plugins.sync",
          chunkIndex,
          chunkCount,
          versions: versions.slice(start, start + chunkSize),
        });
      }
    });
    connection.pluginSyncTail = writing.catch(() => undefined);
    await writing;
  }

  isAvailable(environmentId: EnvironmentId): boolean {
    return this.#byEnvironment.has(environmentId);
  }
  /** Work for the environment is taken now: its computer is connected, or asleep and woken for it. */
  takesWork(environmentId: EnvironmentId): boolean {
    return this.isAvailable(environmentId) || this.#sleepingAgents(environmentId) !== undefined;
  }
  #sleepingAgents(environmentId: EnvironmentId): RunnerSleep["agents"] {
    for (const [runnerId, { agents }] of this.#asleep)
      if (agents?.environmentIds.includes(environmentId) && this.wakesForWork(runnerId))
        return agents;
    return undefined;
  }
  /** What the environment's computer offers for tasks: now, or as it said before the Home let it sleep. */
  offeredAgents(environmentId: EnvironmentId): RunnerSleep["agents"] {
    const connection = this.#byEnvironment.get(environmentId);
    return connection ? connection.identity.modules.agents : this.#sleepingAgents(environmentId);
  }

  /**
   * Whether durable commands may be sent to the environment's Runner: it is
   * connected and the Host has settled which Runs it carried over.
   */
  isAttached(environmentId: EnvironmentId): boolean {
    return this.#byEnvironment.get(environmentId)?.attached === true;
  }

  /**
   * Whether the environment's Runner takes a new Run now: it is attached and its
   * person has not stopped agents on it. There is no count of Runs: how many a
   * computer runs at once is bounded only by the machine itself.
   */
  takesNewRuns(environmentId: EnvironmentId): boolean {
    const connection = this.#byEnvironment.get(environmentId);
    return connection?.attached === true && connection.agentsStoppedAtMs === undefined;
  }
  isRunnerConnected(runnerId: RunnerId): boolean {
    return this.#byRunner.has(runnerId);
  }
  /**
   * What a connected computer's last heartbeat said about its memory, CPU and
   * power, with the Runs the Host has dispatched to it and not yet seen end.
   * Read from memory alone: no database work, so projecting it costs nothing.
   * Undefined when the Runner is not connected, its lease has lapsed, or its
   * last heartbeat carried no facts.
   */
  liveMachineFacts(runnerId: RunnerId): LiveMachineFacts | undefined {
    const connection = this.#byRunner.get(runnerId);
    if (!connection?.machine || connection.leaseExpiresAt <= this.#now()) return undefined;
    return { ...connection.machine, runningTasks: connection.ownedRunIds.size };
  }
  workspaceDisk(environmentId: EnvironmentId): WorkspaceDisk | undefined {
    const connection = this.#byEnvironment.get(environmentId);
    if (!connection?.attached || connection.leaseExpiresAt <= this.#now()) return;
    return connection.workspaceDisk;
  }

  /**
   * When this disconnected Runner reported it was going to sleep, or null when
   * it is online, never reported sleep, was removed, or exceeded the sleep bound.
   * A computer the Home can wake has no bound.
   */
  asleepSince(runnerId: RunnerId, generation?: number): Date | null {
    if (this.#closing || this.#byRunner.has(runnerId)) return null;
    const sleep = this.#asleep.get(runnerId);
    if (!sleep) return null;
    if (sleepExpired(sleep, this.#now())) {
      this.#asleep.delete(runnerId);
      return null;
    }
    return generation === undefined || sleep.generation === generation
      ? new Date(sleep.since)
      : null;
  }
  isRunnerSleeping(runnerId: RunnerId): boolean {
    return (
      this.#byRunner.get(runnerId)?.sleepAnnouncedAtMs !== undefined ||
      this.isRunnerAsleep(runnerId)
    );
  }
  isRunnerAsleep(runnerId: RunnerId): boolean {
    return this.asleepSince(runnerId) !== null;
  }
  /** The computer sleeps and its Home can wake it: work for it is taken now, and starts it. */
  wakesForWork(runnerId: RunnerId): boolean {
    return (
      this.isRunnerAsleep(runnerId) &&
      this.#asleep.get(runnerId)?.wakeable === true &&
      this.#mayWake()
    );
  }

  /**
   * The person shut down the computer the Home wakes: it is off, not asleep, until it connects.
   * Returns whose recorded sleep that ends.
   */
  wakeRefused(): readonly { readonly runnerId: RunnerId; readonly generation: number }[] {
    const off = [...this.#asleep].flatMap(([runnerId, { generation, wakeable }]) =>
      wakeable ? [{ runnerId, generation }] : [],
    );
    for (const { runnerId } of off) this.#asleep.delete(runnerId);
    return off;
  }

  /** The sleeping connections to which Account's answer applies. */
  sleepingWorkspaces() {
    return [...this.#asleep].flatMap(([runnerId, { generation, wakeable }]) =>
      wakeable ? [{ runnerId, connectionGeneration: generation }] : [],
    );
  }

  /** The computer the Home wakes comes back without what was open. Whether that is news. */
  wakeStartsAnew(): boolean {
    const known = [...this.#asleep].filter(([, sleep]) => sleep.wakeable && !sleep.startsAnew);
    for (const [runnerId, sleep] of known)
      this.#asleep.set(runnerId, { ...sleep, startsAnew: true });
    return known.length > 0;
  }
  startsAnew(runnerId: RunnerId): boolean {
    return this.wakesForWork(runnerId) && this.#asleep.get(runnerId)?.startsAnew === true;
  }

  /**
   * Restores persisted sleep state after a Host restart so disconnected sleeping
   * devices keep reporting `asleep` and raising wake asks until they reconnect or
   * exceed `runnerMaxAsleepDurationMs`.
   */
  seedPersistedSleep(
    entries: readonly {
      readonly runnerId: RunnerId;
      readonly generation: number;
      readonly asleepSince: Date;
      readonly platform: string | null;
      readonly agents: RunnerSleep["agents"];
    }[],
  ): void {
    const now = this.#now();
    for (const entry of entries) {
      if (this.#byRunner.has(entry.runnerId)) continue;
      const sleep = {
        generation: entry.generation,
        since: entry.asleepSince.getTime(),
        wakeable: homeWakes(entry.platform),
        agents: entry.agents,
      };
      if (!Number.isFinite(sleep.since) || sleepExpired(sleep, now)) continue;
      this.#asleep.set(entry.runnerId, sleep);
    }
  }

  /**
   * When the person stopped agents on this Runner's computer, while that
   * holds: on its live connection, or as its last connection left it. Null
   * when they never did, resumed, or the Runner was removed. `generation`
   * names the connection the caller read the Runner at.
   */
  agentsStoppedSince(runnerId: RunnerId, generation?: number): Date | null {
    if (this.#closing) return null;
    const connection = this.#byRunner.get(runnerId);
    if (connection) {
      if (connection.agentsStoppedAtMs === undefined) return null;
      return generation === undefined || connection.identity.connectionGeneration === generation
        ? new Date(connection.agentsStoppedAtMs)
        : null;
    }
    const stopped = this.#agentsStopped.get(runnerId);
    if (!stopped) return null;
    return generation === undefined || stopped.generation === generation
      ? new Date(stopped.since)
      : null;
  }

  /** Whether the environment's Runner said the person stopped agents on its computer. */
  areAgentsStopped(environmentId: EnvironmentId): boolean {
    return this.#byEnvironment.get(environmentId)?.agentsStoppedAtMs !== undefined;
  }

  /**
   * What a module last said about itself on the connection that is current
   * right now. A Runner that has connected but reported nothing is `undefined`,
   * which routing must read as "not yet", never as "ready".
   */
  moduleReadiness(runnerId: RunnerId, module: RunnerModuleName): RunnerModuleReadiness | undefined {
    const connection = this.#byRunner.get(runnerId);
    if (!connection || connection.leaseExpiresAt <= this.#now()) return undefined;
    return connection.readiness.get(module)?.readiness;
  }

  /**
   * The Runners that can serve this module now. `unavailable` drops out at
   * once and without touching the connection generation: a module failing is
   * not the machine's identity changing, and forcing a reconnect for it would
   * take the machine's other modules down with it.
   */
  runnersForModule(module: RunnerModuleName): readonly RunnerIdentity[] {
    const now = this.#now();
    const identities: RunnerIdentity[] = [];
    for (const connection of this.#byRunner.values()) {
      if (connection.leaseExpiresAt <= now) continue;
      if (connection.identity.modules[module] === undefined) continue;
      const readiness = connection.readiness.get(module)?.readiness;
      if (readiness === undefined || readiness === "unavailable") continue;
      identities.push(connection.identity);
    }
    return identities.sort((left, right) => left.runnerId.localeCompare(right.runnerId));
  }

  /**
   * Admits a stream beside the primary connection.
   *
   * The ticket says which primary connection asked for it, and that has to be
   * the connection that is live now — not merely some connection of the same
   * Runner. Without this check a ticket minted before a reconnect would open a
   * stream alongside the replacement, and the Host would be relaying for a boot
   * that no longer holds the machine.
   */
  admitAuxiliary(input: {
    readonly claims: RunnerAuxiliaryTicketClaims;
    readonly module: RunnerAuxiliaryModule;
    readonly peer: RunnerAuxiliaryPeer;
  }): RunnerAuxiliaryStream {
    this.#assertOpen();
    if (input.claims.module !== input.module) {
      throw new OpensteerError({
        code: "forbidden",
        message: "The auxiliary ticket was issued for another module",
      });
    }
    const connection = this.#byRunner.get(input.claims.runnerId);
    if (!connection || connection.leaseExpiresAt <= this.#now()) {
      throw new OpensteerError({
        code: "conflict",
        message: "The Runner has no live primary connection",
        retryable: true,
      });
    }
    if (
      connection.identity.bootId !== input.claims.bootId ||
      connection.identity.connectionId !== input.claims.connectionId ||
      connection.identity.connectionGeneration !== input.claims.connectionGeneration
    ) {
      throw new OpensteerError({
        code: "forbidden",
        message: "The auxiliary ticket names a superseded primary connection",
      });
    }
    if (connection.identity.modules[input.module] === undefined) {
      throw new OpensteerError({
        code: "forbidden",
        message: `The Runner does not advertise the ${input.module} module`,
      });
    }
    if (this.#auxiliaryByPeer.has(input.peer.id)) {
      throw new OpensteerError({
        code: "conflict",
        message: "Auxiliary peer is already admitted",
      });
    }
    const now = this.#now();
    const auxiliaryStreamId = `rax_${randomUUID()}` as RunnerAuxiliaryStreamId;
    const stream: AuxiliaryStream = {
      admittedAt: now,
      auxiliaryStreamId,
      detached: false,
      fence: {
        ...connection.identity.fence,
        auxiliaryStreamId,
        module: input.module,
      },
      identity: connection.identity,
      lastHeartbeatSentAt: undefined,
      leaseExpiresAt: now + this.#connectionLeaseMs,
      leaseTimer: undefined,
      module: input.module,
      peer: input.peer,
    };
    stream.leaseTimer = this.#auxiliaryLeaseTimer(stream);
    const previous = connection.auxiliaryStreams.get(input.module);
    connection.auxiliaryStreams.set(input.module, stream);
    this.#auxiliaryByPeer.set(input.peer.id, stream);
    if (previous && previous.peer !== input.peer) {
      this.#removeAuxiliary(previous, "superseded");
      previous.peer.close(4001, "auxiliary stream superseded");
    }
    return auxiliarySnapshot(stream);
  }

  /** The admitted stream this frame belongs to, or a refusal. */
  assertAuxiliaryFence(
    peer: RunnerAuxiliaryPeer,
    fence: RunnerAuxiliaryFrameFence,
  ): RunnerAuxiliaryStream {
    const stream = this.#auxiliaryByPeer.get(peer.id);
    if (!stream || stream.peer !== peer) {
      throw new OpensteerError({
        code: "forbidden",
        message: "The auxiliary stream is not admitted",
      });
    }
    if (stream.leaseExpiresAt <= this.#now()) {
      throw new OpensteerError({
        code: "conflict",
        message: "The auxiliary stream lease expired",
      });
    }
    if (
      stream.fence.auxiliaryStreamId !== fence.auxiliaryStreamId ||
      stream.fence.module !== fence.module ||
      !sameRunnerConnectionFence(stream.fence, fence)
    ) {
      throw new OpensteerError({
        code: "conflict",
        message: "The auxiliary fence is stale",
      });
    }
    return auxiliarySnapshot(stream);
  }
  heartbeatAuxiliary(peer: RunnerAuxiliaryPeer, sentAt: string): RunnerAuxiliaryStream {
    const stream = this.#auxiliaryByPeer.get(peer.id);
    if (!stream || stream.peer !== peer) {
      throw new OpensteerError({
        code: "forbidden",
        message: "The auxiliary stream is not admitted",
      });
    }
    const now = this.#now();
    const sent = Date.parse(sentAt);
    if (
      !Number.isFinite(sent) ||
      sent < stream.admittedAt - maximumHeartbeatClockSkewMs ||
      sent > now + maximumHeartbeatClockSkewMs ||
      (stream.lastHeartbeatSentAt !== undefined && sent <= stream.lastHeartbeatSentAt)
    ) {
      throw new OpensteerError({
        code: "bad_request",
        message: "The auxiliary heartbeat timestamp is invalid",
      });
    }
    stream.lastHeartbeatSentAt = sent;
    stream.leaseExpiresAt = Math.max(now + this.#connectionLeaseMs, stream.leaseExpiresAt + 1);
    if (stream.leaseTimer) clearTimeout(stream.leaseTimer);
    stream.leaseTimer = this.#auxiliaryLeaseTimer(stream);
    return auxiliarySnapshot(stream);
  }
  detachAuxiliary(
    peer: RunnerAuxiliaryPeer,
    reason: RunnerStreamLossReason = "transport-disconnected",
  ): void {
    const stream = this.#auxiliaryByPeer.get(peer.id);
    if (!stream || stream.peer !== peer) return;
    this.#removeAuxiliary(stream, reason);
  }
  #removeAuxiliary(stream: AuxiliaryStream, reason: RunnerStreamLossReason): void {
    if (stream.detached) return;
    stream.detached = true;
    if (stream.leaseTimer) clearTimeout(stream.leaseTimer);
    if (this.#auxiliaryByPeer.get(stream.peer.id) === stream) {
      this.#auxiliaryByPeer.delete(stream.peer.id);
    }
    const connection = this.#byRunner.get(stream.identity.runnerId);
    if (connection?.auxiliaryStreams.get(stream.module) === stream) {
      connection.auxiliaryStreams.delete(stream.module);
    }
    try {
      this.#hooks.onAuxiliaryLost?.(auxiliarySnapshot(stream), reason);
    } catch {
      // A module observer cannot prevent identity cleanup.
    }
  }
  #auxiliaryLeaseTimer(stream: AuxiliaryStream): NodeJS.Timeout {
    const timer = setTimeout(
      () => {
        if (stream.detached || stream.leaseExpiresAt > this.#now()) return;
        this.#removeAuxiliary(stream, "lease-expired");
        stream.peer.close(4003, "auxiliary stream lease expired");
      },
      Math.max(1, stream.leaseExpiresAt - this.#now()),
    );
    timer.unref();
    return timer;
  }
  #leaseTimer(connection: RunnerConnection): NodeJS.Timeout {
    const timer = setTimeout(
      () => {
        if (
          this.#byPeer.get(connection.peer.id) !== connection ||
          connection.leaseExpiresAt > this.#now()
        ) {
          return;
        }
        void this.#disconnect(connection, new Error("Runner connection lease expired"), 4003).catch(
          () => undefined,
        );
      },
      Math.max(1, connection.leaseExpiresAt - this.#now()),
    );
    timer.unref();
    return timer;
  }

  /**
   * Every post-authentication frame repeats the fence. A socket that is open
   * but writing for a superseded connection is exactly the case a lease cannot
   * catch, because it is talking.
   */
  #assertFence(connection: RunnerConnection, fence: RunnerConnectionFence): void {
    if (connection.leaseExpiresAt <= this.#now()) {
      throw new OpensteerError({
        code: "conflict",
        message: "Runner connection lease expired",
      });
    }
    if (!sameRunnerConnectionFence(connection.identity.fence, fence)) {
      throw new OpensteerError({
        code: "conflict",
        message: "Runner connection fence is stale",
      });
    }
  }

  /**
   * Drops every connection that was admitted over the remote-access route, and
   * remembers nothing.
   *
   * The Personal answer to a remote-access change: the route those computers
   * arrived on is gone, so the connections standing on it are gone with it and
   * their shell sessions end as a disconnection. Unlike `revoke`, no identity
   * is retired and no id is remembered — each of them reconnects by itself the
   * moment a route exists again.
   *
   * The set is named by the admission fence rather than by Runner kind, because
   * that is exactly the set the store admitted under a route generation — the
   * same set `confirmRunnerRegistration` fences, so the two mechanisms cannot
   * disagree about who this change is about. A null fence means the connection
   * reached the Host without a route: the Main Runner, which is the machine the
   * change was made on, and the services the Deployment supervises beside its
   * Host on that same machine.
   */
  async disconnectRouteAdmittedRunners(reason: string): Promise<void> {
    await Promise.all(
      [...this.#byRunner.values()]
        .filter((connection) => connection.identity.personalRemoteAccessGeneration !== null)
        // Not the revoked code: every session riding this connection would then
        // end as `machine-revoked` rather than as the disconnection this is.
        .map((connection) => {
          connection.sleepAnnouncedAtMs = undefined;
          return this.#disconnect(connection, new Error(reason), 1001);
        }),
    );
  }

  /**
   * Drops the person's other computers, the main one and the cloud's workers excepted. Nothing is
   * remembered: admission decides whether each may come back.
   */
  async disconnectOtherComputers(reason: string): Promise<void> {
    await Promise.all(
      [...this.#byRunner.values()]
        .filter((connection) => connection.identity.runnerKind === "local")
        .map((connection) => {
          connection.sleepAnnouncedAtMs = undefined;
          return this.#disconnect(connection, new Error(reason), 1001);
        }),
    );
  }

  /**
   * Drops one named connection, if it is still the one that is connected.
   *
   * Named by `connectionId` rather than by Runner, because the caller is
   * usually reacting to something it learned about a connection and the Runner
   * may have reconnected since: dropping whatever is there now would take away
   * a connection nobody judged. Nothing is remembered — this is not a
   * revocation — so the Runner is free to come straight back.
   */
  async disconnectConnection(
    identity: Pick<RunnerIdentity, "connectionId" | "runnerId">,
    options: {
      readonly code: number;
      readonly reason: string;
    },
  ): Promise<boolean> {
    const connection = this.#byRunner.get(identity.runnerId);
    if (!connection || connection.identity.connectionId !== identity.connectionId) return false;
    connection.sleepAnnouncedAtMs = undefined;
    await this.#disconnect(connection, new Error(options.reason), options.code);
    return true;
  }
  async revoke(runnerId: RunnerId): Promise<void> {
    this.#revokedRunnerIds.add(runnerId);
    this.#asleep.delete(runnerId);
    this.#agentsStopped.delete(runnerId);
    const connection = this.#byRunner.get(runnerId);
    if (connection) {
      await this.#disconnect(
        connection,
        new Error(runnerIdentityRevokedMessage),
        runnerIdentityRevokedCloseCode,
      );
    }
  }
  /** Why Runs on this AI account wait, or undefined when nothing it last answered holds them. */
  harnessWait(
    environmentId: EnvironmentId,
    harnessInstanceId: HarnessInstanceId,
  ): HarnessWait | undefined {
    return this.#byEnvironment.get(environmentId)?.waitingHarnesses.get(harnessInstanceId);
  }
  canRunHarness(environmentId: EnvironmentId, driverKind: HarnessId): boolean {
    const connection = this.#byEnvironment.get(environmentId);
    if (connection?.readiness.get("agents")?.readiness === "unavailable") return false;
    const advertised = this.offeredAgents(environmentId)?.harnessDrivers.find(
      (driver) => driver.driverKind === driverKind,
    );
    return advertised !== undefined && advertised.readiness !== "unavailable";
  }
  attachmentInputFailure(input: {
    readonly content: readonly ContentPart[];
    readonly driverKind: HarnessId;
    readonly environmentId: EnvironmentId;
    readonly harnessInstanceId: HarnessInstanceId;
    readonly modelSelection: ModelSelection;
    /** The models last recorded for the account: what judges an image while its computer sleeps. */
    readonly recordedCatalog?: HarnessInstanceCatalog | null;
    readonly steering?: boolean;
  }): string | null {
    const capabilities = this.#byEnvironment.get(input.environmentId)?.identity.capabilities;
    const placeFailure = capabilities ? placeInputFailure(input.content, capabilities) : null;
    if (placeFailure) return placeFailure;
    const parts = input.content.filter((part) => part.type === "artifact");
    if (parts.length === 0) return null;
    const connection = this.#byEnvironment.get(input.environmentId);
    const advertised = this.offeredAgents(input.environmentId)?.harnessDrivers.find(
      (driver) => driver.driverKind === input.driverKind,
    );
    if (!advertised || advertised.readiness === "unavailable" || !advertised.messageAttachments) {
      return "The selected Runner has not confirmed attachment delivery support";
    }
    const images = parts.filter((part) => part.mediaType.startsWith("image/"));
    if (images.length === 0) return null;
    const native = advertised.messageAttachments.nativeImages;
    if (!native) return "The selected AI engine does not support native image input";
    if (input.steering && !native.steering) {
      return "The selected AI engine does not support steering with images";
    }
    for (const image of images) {
      if (!native.mediaTypes.includes(image.mediaType)) {
        return `The selected AI engine does not support ${image.mediaType} images`;
      }
      if (image.sizeBytes === undefined || image.sizeBytes > native.maxBytes) {
        return `Image ${image.name} exceeds the selected AI engine's verified input size`;
      }
    }
    const catalog = connection
      ? connection.catalogCache.get(input.harnessInstanceId)?.catalog
      : input.recordedCatalog;
    if (catalog?.status !== "ready") {
      return "The selected AI engine's image input capability is unverified";
    }
    const model = findModel(catalog.models, input.modelSelection);
    // Only a list that says no refuses. An id nobody lists, or one whose list does not say, such as
    // a new model or one on a person's own server: the engine takes the picture or says it cannot.
    return model?.acceptsImages === false ? "The selected model does not accept images" : null;
  }
  supportsLongRequestHold(environmentId: EnvironmentId, driverKind: HarnessId): boolean {
    const driver = this.#byEnvironment
      .get(environmentId)
      ?.identity.modules.agents?.harnessDrivers.find((entry) => entry.driverKind === driverKind);
    return driver?.readiness !== "unavailable" && driver?.longRequestHold === true;
  }
  supportsMessageAttachments(environmentId: EnvironmentId, driverKind: HarnessId): boolean {
    const advertised = this.#byEnvironment
      .get(environmentId)
      ?.identity.modules.agents?.harnessDrivers.find((driver) => driver.driverKind === driverKind);
    return advertised?.readiness !== "unavailable" && advertised?.messageAttachments !== undefined;
  }

  /**
   * Whether a tool result's image block would reach the model this work runs
   * on. Both halves have to say yes: the engine must render an MCP image
   * content block, and the selected model must read images.
   *
   * Every half is read from what the Runner advertised, and false when it said nothing, including when
   * it has reported no catalog for this account yet. A picture sent to an
   * engine that drops it, or to a model that cannot see it, is a picture
   * nobody saw and nobody can report; the caller says so in words instead.
   * This is the one place that decision is made.
   */
  rendersMcpImagesForModel(input: {
    readonly driverKind: HarnessId;
    readonly environmentId: EnvironmentId;
    readonly harnessInstanceId: HarnessInstanceId;
    readonly modelSelection: ModelSelection;
  }): boolean {
    const connection = this.#byEnvironment.get(input.environmentId);
    const advertised = connection?.identity.modules.agents?.harnessDrivers.find(
      (driver) => driver.driverKind === input.driverKind,
    );
    if (
      advertised === undefined ||
      advertised.readiness === "unavailable" ||
      advertised.mcpImageContent !== true
    ) {
      return false;
    }
    const catalog = connection?.catalogCache.get(input.harnessInstanceId)?.catalog;
    if (catalog?.status !== "ready") return false;
    // The canonical pair is what a selection and a descriptor are matched on
    // everywhere else, so it is what they are matched on here.
    const model = findModel(catalog.models, input.modelSelection);
    return model?.acceptsImages === true;
  }

  /**
   * The Thread access modes this engine advertises here, or undefined when it
   * has not said — the environment is away, or the driver cannot run. Undefined
   * is not "none": the Host refuses a mode an engine declares it cannot
   * enforce, and silence is not a declaration.
   */
  harnessAccessModes(
    environmentId: EnvironmentId,
    driverKind: HarnessId,
  ): readonly ThreadAccessMode[] | undefined {
    const advertised = this.offeredAgents(environmentId)?.harnessDrivers.find(
      (driver) => driver.driverKind === driverKind,
    );
    if (!advertised || advertised.readiness === "unavailable") return undefined;
    return advertised.accessModes;
  }

  /**
   * Hands the Runner the environment's complete desired profile set. This is
   * the destructive direction: the Runner closes every profile absent from the
   * list, so only a caller holding the whole set may use it.
   *
   * Reconciliations are serialized against one another because they disagree —
   * two overlapping full sets must land in a defined order — and against
   * nothing else. The result still fills the shared catalog cache, so a
   * read-only inspection of the same set right afterwards costs no round trip.
   */
  async reconcileHarnesses(
    environmentId: EnvironmentId,
    harnesses: HarnessCatalogRequestDefinitions,
    signal: AbortSignal,
    inspect?: readonly HarnessInstanceId[],
  ): Promise<readonly HarnessInstanceCatalog[]> {
    signal.throwIfAborted();
    const connection = this.#byEnvironment.get(environmentId);
    if (!connection) return [];
    const priorReconciliation = connection.reconciliationTail;
    // The gate exists before the wait so that abandoning the wait can still
    // release it. A caller that gives up must not leave the queue stalled.
    const gate = deferred<void>();
    connection.reconciliationTail = priorReconciliation.then(() => gate.promise);
    // The queue wait is the caller's wait. Ignoring the signal here meant a
    // request that had already given up still held its place in line and still
    // sent its reconciliation when it reached the front.
    try {
      await withAbort(priorReconciliation, signal);
    } catch (error) {
      gate.resolve();
      throw error;
    }
    try {
      // Deliberately never served from the cache: a reconciliation is an
      // instruction to the Runner, not a question, so it must reach the wire.
      return await this.#requestCatalogs(
        connection,
        harnesses,
        "host.reconcile-harnesses",
        signal,
        connection.identity.modules.agents?.reconcileHarnessInspection === 1 ? inspect : undefined,
        true,
      );
    } finally {
      gate.resolve();
    }
  }

  /**
   * Reads what a subset of profiles currently offers, changing nothing. Cached
   * answers are served before any queue is entered, and concurrent callers
   * asking the identical question share one round trip.
   */
  async inspectHarnesses(
    environmentId: EnvironmentId,
    harnesses: HarnessCatalogRequestDefinitions,
    signal: AbortSignal,
    options?: {
      readonly fresh?: boolean;
      readonly priority?: "interactive" | "background";
    },
  ): Promise<readonly HarnessInstanceCatalog[]> {
    signal.throwIfAborted();
    const connection = this.#byEnvironment.get(environmentId);
    if (!connection) return [];
    const highPriority = (options?.priority ?? "interactive") === "interactive";
    return await Promise.all(
      harnesses.map(async (harness) => {
        // A scheduled refresh bypasses the cache but continues the same retry sequence.
        if (options?.fresh && highPriority)
          this.resetHarnessCatalogBackoff(environmentId, harness.id);
        const cached = options?.fresh ? undefined : this.#cachedCatalog(connection, harness);
        if (cached) return cached;
        const catalogs = await this.#requestCatalogs(
          connection,
          [harness],
          "host.inspect-harnesses",
          signal,
          undefined,
          highPriority,
        );
        const catalog = catalogs[0];
        if (!catalog) throw new Error("Runner returned no catalog for the requested AI account");
        return catalog;
      }),
    );
  }
  /**
   * Returns true when this Runner explicitly acknowledged reconciling the exact
   * desired profile definitions on the current connection (`reconciled: true`).
   */
  isReconciliationConfirmed(
    environmentId: EnvironmentId,
    harnesses: HarnessCatalogRequestDefinitions,
  ): boolean {
    const connection = this.#byEnvironment.get(environmentId);
    if (!connection) return false;
    return connection.confirmedReconciliationFingerprint === catalogFingerprint(harnesses);
  }

  /**
   * Returns a valid, fingerprint-matched cached catalog for this profile without
   * triggering a Runner inspection, or undefined when inspection is needed.
   */
  cachedHarnessCatalog(
    environmentId: EnvironmentId,
    harness: HarnessCatalogRequestDefinitions[number],
  ): HarnessInstanceCatalog | undefined {
    const connection = this.#byEnvironment.get(environmentId);
    if (!connection) return undefined;
    return this.#cachedCatalog(connection, harness);
  }

  /** This Runner slept in its computer's memory and is the same process it was before. */
  sleptInMemory(runnerId: RunnerId): boolean {
    return this.#byRunner.get(runnerId)?.sleptInMemory === true;
  }

  /** Convergence and dispatch share the deadline of the last actual Runner answer. */
  harnessCatalogRetryAt(
    environmentId: EnvironmentId,
    catalog: HarnessInstanceCatalog,
  ): number | undefined {
    const cached = this.#byEnvironment
      .get(environmentId)
      ?.catalogCache.get(catalog.harnessInstanceId);
    return (catalog.status === "error" ||
      catalog.status === "unavailable" ||
      catalog.status === "authentication-required") &&
      cached?.catalog.status === catalog.status
      ? cached.expiresAt
      : undefined;
  }

  /** Its last answer was a failure, the first in a row. */
  harnessFailedOnce(environmentId: EnvironmentId, id: HarnessInstanceId): boolean {
    const last = this.#byEnvironment.get(environmentId)?.catalogCache.get(id);
    return (
      (last?.catalog.status === "error" || last?.catalog.status === "unavailable") &&
      last.ttlMs === unsettledHarnessCatalogCacheTtlMs
    );
  }

  resetHarnessCatalogBackoff(environmentId: EnvironmentId, id: HarnessInstanceId): void {
    const cache = this.#byEnvironment.get(environmentId)?.catalogCache;
    const status = cache?.get(id)?.catalog.status;
    if (status === "error" || status === "unavailable" || status === "authentication-required") {
      cache?.delete(id);
    }
  }

  #cachedCatalog(
    connection: RunnerConnection,
    harness: HarnessCatalogRequestDefinitions[number],
  ): HarnessInstanceCatalog | undefined {
    const cached = connection.catalogCache.get(harness.id);
    return cached &&
      cached.catalog.status !== "preparing" &&
      cached.expiresAt > this.#now() &&
      cached.fingerprint === catalogFingerprint([harness])
      ? cached.catalog
      : undefined;
  }

  /**
   * One catalog round trip, deduplicated by the exact set it asks about (and
   * per-profile for single-profile reads joining an in-flight selective
   * reconciliation). A caller that joins an in-flight request still races it
   * against its own signal, so joining never extends anybody's deadline.
   */
  async #requestCatalogs(
    connection: RunnerConnection,
    harnesses: HarnessCatalogRequestDefinitions,
    type: "host.inspect-harnesses" | "host.reconcile-harnesses",
    signal: AbortSignal,
    inspect?: readonly HarnessInstanceId[],
    highPriority = false,
  ): Promise<readonly HarnessInstanceCatalog[]> {
    signal.throwIfAborted();
    if (inspect?.some((id) => !harnesses.some((harness) => harness.id === id))) {
      throw new Error("Inspected harnesses must belong to the desired set");
    }
    const inspected =
      inspect === undefined
        ? harnesses
        : harnesses.filter((harness) => inspect.includes(harness.id));
    const desiredFingerprint = catalogFingerprint(harnesses);
    const fingerprint = JSON.stringify([desiredFingerprint, catalogFingerprint(inspected)]);
    const definitionFingerprints = new Map(
      harnesses.map((harness) => [harness.id, catalogFingerprint([harness])]),
    );
    const inspectedProfileKeys = inspected.map((harness) =>
      definitionFingerprints.get(harness.id)!,
    );
    const generations = inspected.map(
      (harness) => [harness.id, connection.catalogGenerations.get(harness.id) ?? 0] as const,
    );
    const singleProfileKey =
      type === "host.inspect-harnesses" && inspected.length === 1
        ? inspectedProfileKeys[0]
        : undefined;
    const exactJoined = connection.inFlightCatalogs.get(fingerprint);
    const profileJoined =
      !exactJoined && singleProfileKey
        ? connection.inFlightCatalogsByProfile.get(singleProfileKey)
        : undefined;
    const joined = exactJoined ?? profileJoined;
    // A reconciliation always issues its own request; only a read may join one.
    if (joined && type === "host.inspect-harnesses") {
      if (highPriority) joined.promote();
      const catalogs = await awaitCatalog(joined, signal);
      if (profileJoined && inspected[0]) {
        const targetId = inspected[0].id;
        return catalogs.filter((catalog) => catalog.harnessInstanceId === targetId);
      }
      return catalogs;
    }
    const revision = ++connection.catalogRequestRevision;
    const requestId = CorrelationIdSchema.parse(`catalog:${randomUUID()}`);
    const pending = deferred<{
      readonly catalogs: readonly HarnessInstanceCatalog[];
      readonly reconciled?: boolean;
    }>();
    // Abandonment can reject this while the send is still in flight, before the
    // capture below awaits it; it must never be an unobserved rejection.
    pending.promise.catch(() => undefined);
    const slotAbort = new AbortController();
    let settled = false;
    let slotHeld = false;
    let sentOrSending = false;
    let promoteQueuedWaiter: (() => void) | undefined;
    const releaseSlotOnce = () => {
      if (!slotHeld) return;
      slotHeld = false;
      this.#releaseCatalogSlot(connection);
    };
    const capture = (async (): Promise<{
      readonly catalogs: readonly HarnessInstanceCatalog[];
      readonly reconciled?: boolean;
    }> => {
      await this.#acquireCatalogSlot(connection, slotAbort.signal, highPriority, (promote) => {
        promoteQueuedWaiter = promote;
      });
      promoteQueuedWaiter = undefined;
      slotHeld = true;
      if (
        settled ||
        connection.disconnected.controller.signal.aborted ||
        this.#byPeer.get(connection.peer.id) !== connection
      ) {
        releaseSlotOnce();
        throw new OpensteerError({
          code: "conflict",
          message: settled ? "Harness catalog request abandoned" : "Runner disconnected",
          retryable: true,
        });
      }
      if (type === "host.reconcile-harnesses") {
        connection.confirmedReconciliationFingerprint = undefined;
      }
      sentOrSending = true;
      connection.pendingCatalogs.set(requestId, {
        expected: new Map(inspected.map((harness) => [harness.id, harness.driverKind])),
        expectsReconciliation: type === "host.reconcile-harnesses",
        onWireSettled: releaseSlotOnce,
        reject: pending.reject,
        resolve: pending.resolve,
      });
      try {
        await connection.peer.send({
          ...connection.identity.fence,
          harnesses: [...harnesses],
          ...(inspect === undefined
            ? {}
            : {
                inspect: [...inspect],
              }),
          requestId,
          type,
        });
      } catch (error) {
        settled = true;
        connection.pendingCatalogs.delete(requestId);
        connection.abandonedCatalogs.delete(requestId);
        releaseSlotOnce();
        throw error;
      }
      // Catalog startup can include provider-owned index recovery. It belongs
      // to the attached Runner lifecycle, while each caller still races this
      // shared attempt against its own signal below. Notice the semaphore slot
      // stays held until the Runner replies (even if all callers abandon) or the
      // connection closes, so cancelled callers can never overrun the Runner queue.
      try {
        return await withAbort(
          pending.promise,
          AbortSignal.any([this.#lifetime.signal, connection.disconnected.controller.signal]),
        );
      } finally {
        settled = true;
        if (connection.pendingCatalogs.delete(requestId)) {
          releaseSlotOnce();
        }
      }
    })();
    const attempt = capture.then((result) => {
      if (type === "host.reconcile-harnesses") {
        connection.confirmedReconciliationFingerprint =
          result.reconciled === true ? desiredFingerprint : undefined;
      }
      const catalogs = result.catalogs;
      if (
        generations.some(
          ([id, generation]) => (connection.catalogGenerations.get(id) ?? 0) !== generation,
        )
      ) {
        throw new OpensteerError({
          code: "conflict",
          message: "Harness catalog changed while it was being read",
          reason: "harness-catalog-stale-read",
          retryable: true,
        });
      }
      const now = this.#now();
      return catalogs.map((catalog) => {
        const cached = connection.catalogCache.get(catalog.harnessInstanceId);
        if (cached && cached.revision > revision) return cached.catalog;
        const waited = connection.waitingHarnesses.get(catalog.harnessInstanceId);
        if (waited?.status !== catalog.status) {
          const { status } = catalog;
          if (status === "preparing" || status === "authentication-required")
            connection.waitingHarnesses.set(catalog.harnessInstanceId, { status });
          else connection.waitingHarnesses.delete(catalog.harnessInstanceId);
          if (waited) this.#hooks.onRunDispatchAvailable?.();
        }
        const definitionFingerprint = definitionFingerprints.get(catalog.harnessInstanceId);
        if (!definitionFingerprint) {
          throw new Error("Runner returned a catalog for an unrequested AI account");
        }
        const repeatedFailure =
          (catalog.status === "error" || catalog.status === "unavailable") &&
          cached?.catalog.status === catalog.status &&
          cached.fingerprint === definitionFingerprint;
        const repeatedAuthRequired =
          catalog.status === "authentication-required" &&
          cached?.catalog.status === "authentication-required" &&
          cached.fingerprint === definitionFingerprint;
        const authRetryBaseMs = 2 * 60_000;
        const authRetryMaxMs = 10 * 60_000;
        const ttlMs =
          catalog.status === "ready"
            ? readyHarnessCatalogCacheTtlMs
            : catalog.status === "authentication-required"
              ? repeatedAuthRequired
                ? Math.min(authRetryMaxMs, cached.ttlMs * 2)
                : authRetryBaseMs
              : repeatedFailure
                ? Math.min(maximumHarnessCatalogRetryMs, cached.ttlMs * 2)
                : unsettledHarnessCatalogCacheTtlMs;
        connection.catalogCache.set(catalog.harnessInstanceId, {
          catalog,
          expiresAt: now + ttlMs,
          ttlMs,
          fingerprint: definitionFingerprint,
          revision,
        });
        return catalog;
      });
    });
    // Nothing must observe an unhandled rejection on the shared promise while
    // its only awaiters are racing it.
    attempt.catch(() => undefined);
    const singleProfileRegistrationKey =
      inspectedProfileKeys.length === 1 ? inspectedProfileKeys[0] : undefined;
    const clearInFlight = (target: InFlightCatalog) => {
      if (connection.inFlightCatalogs.get(fingerprint) === target) {
        connection.inFlightCatalogs.delete(fingerprint);
      }
      if (
        singleProfileRegistrationKey &&
        connection.inFlightCatalogsByProfile.get(singleProfileRegistrationKey) === target
      ) {
        connection.inFlightCatalogsByProfile.delete(singleProfileRegistrationKey);
      }
    };
    const entry: InFlightCatalog = {
      attempt,
      harnesses: new Set(inspected.map((harness) => harness.id)),
      waiters: 0,
      promote: () => {
        promoteQueuedWaiter?.();
      },
      // Every caller's own deadline passed with no reply: the request is
      // abandoned, so the next attempt sends a new one instead of joining it.
      abandon: () => {
        if (settled) return;
        settled = true;
        clearInFlight(entry);
        const pendingEntry = connection.pendingCatalogs.get(requestId);
        if (pendingEntry) {
          connection.pendingCatalogs.delete(requestId);
          connection.abandonedCatalogs.set(requestId, pendingEntry.onWireSettled);
        } else if (!sentOrSending && slotHeld) {
          releaseSlotOnce();
        }
        const abandoned = new Error("Harness catalog request abandoned");
        slotAbort.abort(abandoned);
        pending.reject(abandoned);
      },
    };
    if (!exactJoined) {
      connection.inFlightCatalogs.set(fingerprint, entry);
      // Only register single-profile requests in the per-profile join index so a
      // targeted single-profile read joins an in-flight selective reconciliation
      // for that same profile without getting stuck behind a slow multi-profile batch.
      if (
        singleProfileRegistrationKey &&
        (type === "host.reconcile-harnesses" ||
          !connection.inFlightCatalogsByProfile.has(singleProfileRegistrationKey))
      ) {
        connection.inFlightCatalogsByProfile.set(singleProfileRegistrationKey, entry);
      }
      const forget = () => clearInFlight(entry);
      void attempt.then(forget, forget);
    }
    return await awaitCatalog(entry, signal);
  }

  #enqueueCatalogSlotWaiter(connection: RunnerConnection, waiter: CatalogSlotWaiter): void {
    if (!waiter.highPriority) {
      connection.catalogSlotQueue.push(waiter);
      return;
    }
    const insertAt = connection.catalogSlotQueue.findIndex((queued) => !queued.highPriority);
    if (insertAt === -1) connection.catalogSlotQueue.push(waiter);
    else connection.catalogSlotQueue.splice(insertAt, 0, waiter);
  }

  async #acquireCatalogSlot(
    connection: RunnerConnection,
    signal: AbortSignal,
    highPriority: boolean,
    onQueued?: (promote: () => void) => void,
  ): Promise<void> {
    if (
      connection.disconnected.controller.signal.aborted ||
      this.#byPeer.get(connection.peer.id) !== connection
    ) {
      throw new OpensteerError({
        code: "conflict",
        message: "Runner disconnected",
        retryable: true,
      });
    }
    signal.throwIfAborted();
    this.#lifetime.signal.throwIfAborted();
    if (connection.catalogSlotsActive < maximumConcurrentCatalogRequests) {
      connection.catalogSlotsActive += 1;
      return;
    }
    const wait = deferred<void>();
    const waiter: CatalogSlotWaiter = {
      highPriority,
      grant: () => wait.resolve(),
      reject: (error: unknown) => wait.reject(error),
    };
    this.#enqueueCatalogSlotWaiter(connection, waiter);
    onQueued?.(() => {
      if (waiter.highPriority) return;
      waiter.highPriority = true;
      const index = connection.catalogSlotQueue.indexOf(waiter);
      if (index === -1) return;
      connection.catalogSlotQueue.splice(index, 1);
      this.#enqueueCatalogSlotWaiter(connection, waiter);
    });
    const cancel = (reason: unknown) => {
      const index = connection.catalogSlotQueue.indexOf(waiter);
      if (index !== -1) connection.catalogSlotQueue.splice(index, 1);
      wait.reject(reason);
    };
    const onSignalAbort = () => cancel(signal.reason);
    const onLifetimeAbort = () => cancel(this.#lifetime.signal.reason);
    const onDisconnect = () => cancel(connection.disconnected.controller.signal.reason);
    signal.addEventListener("abort", onSignalAbort, { once: true });
    this.#lifetime.signal.addEventListener("abort", onLifetimeAbort, { once: true });
    connection.disconnected.controller.signal.addEventListener("abort", onDisconnect, {
      once: true,
    });
    try {
      await wait.promise;
    } finally {
      signal.removeEventListener("abort", onSignalAbort);
      this.#lifetime.signal.removeEventListener("abort", onLifetimeAbort);
      connection.disconnected.controller.signal.removeEventListener("abort", onDisconnect);
    }
  }

  #releaseCatalogSlot(connection: RunnerConnection): void {
    if (
      connection.disconnected.controller.signal.aborted ||
      this.#byPeer.get(connection.peer.id) !== connection
    ) {
      connection.catalogSlotsActive = 0;
      return;
    }
    const next = connection.catalogSlotQueue.shift();
    if (next) {
      next.grant();
      return;
    }
    if (connection.catalogSlotsActive > 0) connection.catalogSlotsActive -= 1;
  }
  catalogForHarness(
    environmentId: EnvironmentId,
    harnessInstanceId: string,
  ): HarnessInstanceCatalog | undefined {
    return this.#byEnvironment.get(environmentId)?.catalogCache.get(harnessInstanceId)?.catalog;
  }
  async manageHarnessAuthentication(
    environmentId: EnvironmentId,
    request: Extract<
      HostToRunnerMessage,
      {
        readonly type: "host.harness-authentication";
      }
    >["request"],
    signal: AbortSignal,
    /** Another key for the same account: what was last read of it stays true. */
    renewal = false,
  ): Promise<HarnessAuthenticationState> {
    const connection = this.#byEnvironment.get(environmentId);
    if (!connection) {
      throw new OpensteerError({
        code: "conflict",
        message: "The selected Runner is not connected",
        retryable: true,
      });
    }
    if (
      request.action === "start-mcp-server" &&
      !connection.identity.capabilities.includes("mcp-servers-v1")
    ) {
      throw new OpensteerError({ code: "conflict", message: mcpServersNeedUpdate });
    }
    const target =
      "harness" in request
        ? {
            driverKind: request.harness.driverKind,
            harnessInstanceId: request.harness.id,
          }
        : request;
    const requestId = CorrelationIdSchema.parse(`harness-auth:${randomUUID()}`);
    const pending = deferred<HarnessAuthenticationState>();
    connection.pendingHarnessAuthentications.set(requestId, {
      driverKind: target.driverKind,
      harnessInstanceId: target.harnessInstanceId,
      renewal,
      reject: pending.reject,
      resolve: pending.resolve,
    });
    try {
      // The deadline covers sending too: a socket backed up behind other
      // frames is as slow, to the person waiting, as a Runner that is.
      const state = await withDeadline(
        connection.peer
          .send({
            ...connection.identity.fence,
            request,
            requestId,
            type: "host.harness-authentication",
          })
          .then(() => pending.promise),
        interactiveRunnerRequestTimeoutMs,
        signal,
        "This computer didn't answer in time. Try again.",
      );
      if (!renewal) connection.catalogCache.delete(target.harnessInstanceId);
      return state;
    } finally {
      connection.pendingHarnessAuthentications.delete(requestId);
    }
  }
  async voice(
    environmentId: EnvironmentId,
    userId: UserId,
    command: RunnerVoiceCommand,
    signal: AbortSignal,
  ): Promise<RunnerVoiceResult> {
    const connection = this.#byEnvironment.get(environmentId);
    if (!connection)
      throw new OpensteerError({
        code: "runner_offline",
        message: "This computer is not connected",
        retryable: true,
      });
    if (!connection.identity.capabilities.includes("voice-run-v1"))
      throw new OpensteerError({
        code: "conflict",
        reason: "voice-runner-unsupported",
        message: "Update Opensteer on this computer to use voice.",
      });
    // Older Runners parse their control frames strictly.
    if (
      command.action === "context" &&
      !connection.identity.capabilities.includes("voice-view-v1")
    ) {
      const { threadId, tabId } = command.view;
      command = { ...command, view: { threadId, tabId } };
    }
    const requestId = CorrelationIdSchema.parse(`voice:${randomUUID()}`);
    const pending = deferred<RunnerVoiceResult>();
    connection.pendingVoice.set(requestId, pending);
    try {
      const result = await withDeadline(
        Promise.all([
          connection.peer.send({
            ...connection.identity.fence,
            type: "host.voice",
            requestId,
            userId,
            command,
          }),
          pending.promise,
        ]).then(([, result]) => result),
        command.action === "start" ? 30_000 : 10_000,
        signal,
        "This computer didn't answer the voice request in time.",
      );
      return result;
    } finally {
      connection.pendingVoice.delete(requestId);
    }
  }

  /**
   * Asks the computer behind an environment which model servers it has, or
   * what the one at `address` is. The computer answers from its own settings
   * and loopback; nothing about a server's credential comes back.
   */
  async discoverModelServers(
    environmentId: EnvironmentId,
    address: string | undefined,
    signal: AbortSignal,
  ): Promise<readonly ModelServer[]> {
    const connection = this.#byEnvironment.get(environmentId);
    if (!connection) {
      throw new OpensteerError({
        code: "conflict",
        message: "This computer is not connected. Reconnect it, then look again.",
        retryable: true,
      });
    }
    if (!connection.identity.capabilities.includes("model-server-discovery-v1")) {
      throw new OpensteerError({
        code: "conflict",
        message: "Update Opensteer on this computer to find its model servers.",
      });
    }
    const requestId = CorrelationIdSchema.parse(`model-servers:${randomUUID()}`);
    const pending = deferred<readonly ModelServer[]>();
    connection.pendingModelServers.set(requestId, pending);
    try {
      return await withDeadline(
        connection.peer
          .send({
            ...connection.identity.fence,
            ...(address === undefined
              ? {}
              : {
                  address,
                }),
            requestId,
            type: "host.discover-model-servers",
          })
          .then(() => pending.promise),
        interactiveRunnerRequestTimeoutMs,
        signal,
        "This computer didn't answer in time. Try again.",
      );
    } finally {
      connection.pendingModelServers.delete(requestId);
    }
  }

  /**
   * One account's own MCP servers, as its engine finds them now; with `change`, one is turned on
   * or off first and nothing is listed.
   */
  async mcpServers(
    environmentId: EnvironmentId,
    request: Pick<
      Extract<HostToRunnerMessage, { readonly type: "host.mcp-servers" }>,
      "change" | "harness"
    >,
    signal: AbortSignal,
  ): Promise<readonly McpServer[]> {
    const connection = this.#byEnvironment.get(environmentId);
    if (!connection) {
      throw new OpensteerError({
        code: "conflict",
        message: "This computer is not connected. Reconnect it, then try again.",
        retryable: true,
      });
    }
    if (!connection.identity.capabilities.includes("mcp-servers-v1")) {
      throw new OpensteerError({ code: "conflict", message: mcpServersNeedUpdate });
    }
    const requestId = CorrelationIdSchema.parse(`mcp-servers:${randomUUID()}`);
    const pending = deferred<readonly McpServer[]>();
    connection.pendingMcpServers.set(requestId, pending);
    try {
      return await withDeadline(
        connection.peer
          .send({
            ...connection.identity.fence,
            ...request,
            requestId,
            type: "host.mcp-servers",
          })
          .then(() => pending.promise),
        mcpServersRequestTimeoutMs,
        signal,
        "This computer didn't answer in time. Try again.",
      );
    } finally {
      connection.pendingMcpServers.delete(requestId);
    }
  }

  /**
   * Asks the machine that holds a local directory to act on it. Everything the
   * The request is fenced to the folder's connected computer and app version;
   * the answer must echo that fence.
   */
  appConnection(computerId: RunnerId):
    | {
        connectionId: RunnerConnectionId;
        bootId: string;
        signal: AbortSignal;
        phone?: true;
        withoutApps?: true;
        withoutPluginServers?: string;
        taskPreview?: true;
      }
    | undefined {
    const connection = this.#byRunner.get(computerId);
    if (!connection) return undefined;
    const platform = connection.identity.modules.integrations?.platform;
    const phone = platform === "android" || platform === "ios";
    return {
      connectionId: connection.identity.connectionId,
      bootId: connection.identity.bootId,
      signal: connection.disconnected.controller.signal,
      ...(phone ? { phone: true as const } : {}),
      ...(connection.identity.environmentIds.length ? {} : { withoutApps: true as const }),
      ...(connection.identity.capabilities.includes("task-owned-preview-v1")
        ? { taskPreview: true as const }
        : {}),
      // Kept for 0.1.808: a Runner that cannot run the plugin servers this tree places.
      ...(!phone && !connection.identity.capabilities.includes(pluginServersCapability)
        ? { withoutPluginServers: pluginServersUpdateReason }
        : {}),
    };
  }
  async requestApp(
    computerId: RunnerId,
    connectionId: RunnerConnectionId,
    request: DistributiveOmit<HostAppRequest, "fence">,
    signal: AbortSignal,
  ): Promise<RunnerAppResult> {
    const connection = this.#appConnection(computerId, connectionId);
    const appId = "spec" in request ? request.spec.appId : request.appId;
    const generation =
      "spec" in request
        ? request.spec.generation
        : "generation" in request
          ? request.generation
          : 1;
    if (
      "spec" in request &&
      (request.spec.targetRunnerId ?? request.spec.folder.computerId) !== computerId
    )
      throw new OpensteerError({
        code: "bad_request",
        message: "App folder belongs to another computer.",
      });
    const fence = this.#appFence(connection, generation);
    const pending = deferred<RunnerAppResult>();
    connection.pendingApps.set(request.requestId, {
      appId,
      resolve: pending.resolve,
      reject: pending.reject,
    });
    const cancel = () => {
      void connection.peer
        .send({ type: "host.app.cancel", requestId: request.requestId, appId, fence })
        .catch(() => undefined);
    };
    signal.addEventListener("abort", cancel, { once: true });
    try {
      signal.throwIfAborted();
      await connection.peer.send({ ...request, fence });
      const result = await withDeadline(
        pending.promise,
        30_000,
        signal,
        "App server did not answer in time",
      );
      this.#appConnection(computerId, connectionId);
      if (
        !sameRunnerConnectionFence(result.fence, fence) ||
        result.fence.environmentId !== fence.environmentId ||
        result.fence.bindingGeneration !== generation ||
        result.appId !== appId ||
        result.generation !== generation
      )
        throw new OpensteerError({
          code: "conflict",
          message: "App response belongs to another connection or generation.",
        });
      return result;
    } catch (error) {
      cancel();
      throw error;
    } finally {
      signal.removeEventListener("abort", cancel);
      connection.pendingApps.delete(request.requestId);
    }
  }
  async syncApps(
    computerId: RunnerId,
    connectionId: RunnerConnectionId,
    request: Omit<HostAppsSync, "fence">,
    signal: AbortSignal,
  ): Promise<RunnerAppsSyncResult> {
    const connection = this.#appConnection(computerId, connectionId),
      fence = this.#appFence(connection, 1),
      pending = deferred<RunnerAppsSyncResult>();
    connection.pendingAppSyncs.set(request.requestId, pending);
    try {
      signal.throwIfAborted();
      await connection.peer.send({ ...request, fence });
      const result = await withDeadline(
        pending.promise,
        60_000,
        signal,
        "App reconciliation did not answer in time",
      );
      this.#appConnection(computerId, connectionId);
      if (
        !sameRunnerConnectionFence(result.fence, fence) ||
        result.fence.environmentId !== fence.environmentId ||
        result.fence.bindingGeneration !== 1
      )
        throw new OpensteerError({
          code: "conflict",
          message: "App reconciliation belongs to another connection.",
        });
      return result;
    } finally {
      connection.pendingAppSyncs.delete(request.requestId);
    }
  }
  #appConnection(computerId: RunnerId, connectionId: RunnerConnectionId): RunnerConnection {
    const connection = this.#byRunner.get(computerId);
    if (!connection || connection.identity.connectionId !== connectionId)
      throw new OpensteerError({
        code: "runner_offline",
        message: "The app's computer is offline.",
      });
    return connection;
  }
  #appFence(
    connection: RunnerConnection,
    bindingGeneration: number,
  ): z.infer<typeof TaskRuntimeFenceSchema> {
    const environmentId = connection.identity.environmentIds[0];
    if (!environmentId)
      throw new OpensteerError({ code: "conflict", message: "This computer cannot host apps." });
    return { ...connection.identity.fence, environmentId, bindingGeneration };
  }

  #acceptsHomeFiles(identity: RunnerIdentity): boolean {
    return (
      identity.capabilities.includes(agentHomeFilesCapability) &&
      this.#hooks.onAgentHomeReport !== undefined
    );
  }

  /**
   * Asks the Runner holding a Run to move files for it, inside one live tool
   * call. Fenced to that connection and never queued or replayed: a call that
   * loses the Runner fails, and the next execution starts clean.
   */
  async requestRunFile(
    runnerId: RunnerId,
    request:
      | Pick<
          Extract<
            HostRunFileRequest,
            {
              type: "host.run-file.receive";
            }
          >,
          "execution" | "transfers" | "type"
        >
      | Pick<
          Extract<
            HostRunFileRequest,
            {
              type: "host.run-file.send";
            }
          >,
          "execution" | "files" | "type"
        >,
    signal: AbortSignal,
  ): Promise<RunnerRunFileResult> {
    const connection = this.#byRunner.get(runnerId);
    if (!connection)
      throw new OpensteerError({
        code: "conflict",
        message: "The computer running this task is not connected",
      });
    const fence = connection.identity.fence;
    const requestId = randomUUID();
    const pending = deferred<RunnerRunFileResult>();
    connection.pendingRunFiles.set(requestId, pending);
    let canceled = false;
    const cancel = () => {
      if (canceled) return;
      canceled = true;
      void connection.peer
        .send({
          ...fence,
          requestId,
          type: "host.run-file.cancel",
        })
        .catch(() => undefined);
    };
    signal.addEventListener("abort", cancel, {
      once: true,
    });
    try {
      signal.throwIfAborted();
      if (this.#acceptsHomeFiles(connection.identity)) {
        const bind = this.#hooks.bindRunFileTransfer;
        if (!bind)
          throw new OpensteerError({
            code: "conflict",
            message: "Run file transfers are unavailable",
          });
        const binding = { ...fence, requestId };
        const connectionSignal = connection.disconnected.controller.signal;
        if (request.type === "host.run-file.receive")
          for (const transfer of request.transfers)
            bind(transfer, "GET", binding, connectionSignal);
        else
          for (const { transfer } of request.files)
            bind(transfer, "PUT", binding, connectionSignal);
      }
      await connection.peer.send({
        ...fence,
        ...request,
        requestId,
      });
      const result = await withDeadline(
        pending.promise,
        runFileRequestTimeoutMs,
        signal,
        "The computer running this task did not finish moving the file in time",
      );
      if (!sameRunnerConnectionFence(result, fence))
        throw new OpensteerError({
          code: "conflict",
          message: "File response belongs to another connection",
        });
      return result;
    } catch (error) {
      cancel();
      throw error;
    } finally {
      signal.removeEventListener("abort", cancel);
      connection.pendingRunFiles.delete(requestId);
    }
  }

  /**
   * Asks the hosting Runner to perform a rooted Agent-home file operation over
   * its authenticated connection. Fenced and never replayed.
   */
  async requestHomeFile(
    runnerId: RunnerId,
    request: DistributiveOmit<
      Exclude<HostHomeFileRequest, { readonly type: "host.home-files.cancel" }>,
      keyof RunnerConnectionFence | "requestId"
    >,
    signal: AbortSignal,
    bindTransfer?: (binding: RunFileTransferBinding, signal: AbortSignal) => void,
  ): Promise<RunnerHomeFileResult> {
    const connection = this.#byRunner.get(runnerId);
    if (!connection) {
      const asleep = this.isRunnerAsleep(runnerId);
      throw new OpensteerError({
        code: "runner_offline",
        ...(asleep ? { reason: "device-asleep" } : {}),
        message: asleep ? "The Home computer is asleep" : "The Home computer is offline",
      });
    }
    if (!connection.identity.capabilities.includes(agentHomeFilesCapability))
      throw new OpensteerError({
        code: "conflict",
        reason: "unsupported-runner",
        message: "Update the Home computer to access Agent home files",
      });
    if (
      request.type === "host.home-files.interface" &&
      !connection.identity.capabilities.includes(interfaceUpdateCapability)
    )
      throw new OpensteerError({
        code: "conflict",
        message: "Update the main computer to build interfaces.",
      });
    const task = "root" in request && typeof request.root === "object" ? request.root : undefined;
    if (
      (task && !connection.identity.capabilities.includes(taskFilesCapability)) ||
      (request.type === "host.home-files.reply" &&
        !connection.identity.capabilities.includes(replyFoldersCapability)) ||
      (request.type === "host.home-files.search" &&
        !connection.identity.capabilities.includes(fileSearchCapability)) ||
      ((request.type === "host.home-files.put" || ("range" in request && request.range)) &&
        !connection.identity.capabilities.includes(filePiecesCapability))
    )
      throw new OpensteerError({
        code: "conflict",
        reason: "unsupported-runner",
        message: "Update Opensteer on the computer holding the task files.",
      });
    const needsHome = task
      ? task.workspace === "home"
      : !("root" in request && request.root === "output-images");
    if (needsHome && connection.identity.runnerKind !== "main")
      throw new OpensteerError({ code: "forbidden", message: "This is not the Home computer" });
    if (needsHome && !connection.agentHomeReady)
      throw new OpensteerError({
        code: "folder_unavailable",
        message: "Agent home is not ready on the Home computer",
      });
    signal.throwIfAborted();
    const fence = connection.identity.fence;
    const requestId = randomUUID();
    const pending = deferred<RunnerHomeFileResult>();
    connection.pendingHomeFiles.set(requestId, pending);
    try {
      bindTransfer?.({ ...fence, requestId }, connection.disconnected.controller.signal);
      const result = await withDeadline(
        Promise.all([
          pending.promise,
          connection.peer.send({ ...fence, ...request, requestId }),
        ]).then(([result]) => result),
        request.type === "host.home-files.interface"
          ? interfaceUpdateTimeoutMs + 5000
          : runFileRequestTimeoutMs,
        signal,
        "The Home computer did not finish the Agent home file operation in time",
      );
      if (!sameRunnerConnectionFence(result, fence))
        throw new OpensteerError({
          code: "conflict",
          message: "Agent home file response belongs to another connection",
        });
      return result;
    } catch (error) {
      if (!connection.disconnected.controller.signal.aborted)
        void connection.peer
          .send({ ...fence, requestId, type: "host.home-files.cancel" })
          .catch(() => undefined);
      throw error;
    } finally {
      connection.pendingHomeFiles.delete(requestId);
    }
  }
  /** One ephemeral request, bound to this exact authenticated connection until its deadline. */
  async backgroundText(
    request: Omit<
      Extract<
        HostToRunnerMessage,
        {
          type: "host.background-text";
        }
      >,
      keyof RunnerConnectionFence
    >,
    signal: AbortSignal,
  ) {
    const connection = this.#byEnvironment.get(request.environmentId);
    if (!connection?.attached || !connection.identity.capabilities.includes("background-text-v1")) {
      throw new OpensteerError({
        code: "runner_offline",
        message: "Background Runner is offline",
      });
    }
    const expiresAt = Date.parse(request.deadline);
    const pending = deferred<BackgroundTextResult>();
    connection.pendingBackgroundText.set(request.attemptId, {
      ...pending,
      expiresAt,
    });
    try {
      await connection.peer.send({
        ...request,
        ...connection.identity.fence,
      });
      const result = await withDeadline(
        pending.promise,
        Math.max(1, expiresAt - Date.now()),
        signal,
        "Background text timed out",
      );
      if (
        this.#byEnvironment.get(request.environmentId) !== connection ||
        Date.now() >= expiresAt
      ) {
        throw new OpensteerError({
          code: "conflict",
          message: "Background attempt expired",
        });
      }
      return result;
    } finally {
      connection.pendingBackgroundText.delete(request.attemptId);
    }
  }

  /**
   * Says which Runs' live text somebody reads, to each Runner that can keep the rest back, and
   * returns the Runs that are kept back.
   */
  setLiveReaders(read: ReadonlySet<RunId>): ReadonlySet<RunId> {
    this.#liveReaders = read;
    const unread = new Set<RunId>();
    for (const connection of this.#byPeer.values())
      if (this.#sayLiveReaders(connection))
        for (const runId of connection.ownedRunBindings.keys())
          if (!read.has(runId)) unread.add(runId);
    return unread;
  }

  /** False for a Runner that knows no readers: it sends the live text of every Run. */
  #sayLiveReaders(connection: RunnerConnection): boolean {
    const { attached, identity, ownedRunBindings, peer } = connection;
    if (!attached || !identity.capabilities.includes(liveReadersCapability)) return false;
    const runIds = [...this.#liveReaders].filter((runId) => ownedRunBindings.has(runId)).sort();
    const said = runIds.join(" ");
    if (connection.liveReaders !== said) {
      connection.liveReaders = said;
      void peer
        .send({ ...identity.fence, runIds: runIds.slice(0, 1_000), type: "host.live.readers" })
        .catch(() => undefined);
    }
    return true;
  }

  requestLiveProgress(runId: RunId): void {
    for (const connection of this.#byPeer.values()) {
      if (!connection.ownedRunBindings.has(runId) || connection.revokedRunIds.has(runId)) continue;
      void connection.peer
        .send({ ...connection.identity.fence, runId, type: "host.live.resync" })
        .catch(() => undefined);
      return;
    }
  }

  /** Has Runners read their device's facts again, as a person can change them at any moment. */
  lookAtDevices(runnerId?: RunnerId, options?: { readonly force?: boolean }): void {
    for (const { attached, identity, peer } of this.#byPeer.values()) {
      if (
        !attached ||
        (runnerId && runnerId !== identity.runnerId) ||
        !identity.capabilities.includes(runnerDeviceFactsCapability)
      )
        continue;
      void peer
        .send({
          ...identity.fence,
          ...(options?.force ? { force: true as const } : {}),
          type: "host.device.look",
        })
        .catch(() => undefined);
    }
  }

  async sendBrowserExit(
    identity: RunnerIdentity,
    control: import("@opensteer/protocol").ExitControl,
  ) {
    const connection = this.#byRunner.get(identity.runnerId);
    if (
      !connection?.attached ||
      !this.isCurrentConnection(identity) ||
      !identity.capabilities.includes("browser-exit-v1")
    )
      return false;
    await connection.peer.send({ ...identity.fence, type: "host.browser-exit", control });
    return true;
  }

  /**
   * Asks the Runner serving `environmentId` to run its scoped last resort and
   * containment check for `threadId` again ("Check again").
   */
  async recheckThreadStop(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    signal: AbortSignal,
  ): Promise<{ readonly proven: boolean }> {
    const answer = await this.#askAboutTask(
      environmentId,
      { type: "host.thread.stop.recheck", threadId },
      signal,
    );
    if (answer.type !== "runner.thread.stop.recheck.result") throw wrongTaskAnswer();
    return { proven: answer.proven };
  }

  /** The latest output of what a task left running there. */
  async readBackgroundWork(environmentId: EnvironmentId, threadId: ThreadId, signal: AbortSignal) {
    const answer = await this.#askAboutTask(
      environmentId,
      { type: "host.background-work.read", threadId },
      signal,
    );
    if (answer.type !== "runner.background-work.output") throw wrongTaskAnswer();
    return answer.output;
  }

  /** Orders an end to what a task had running in list `through`. A Runner away hears it later. */
  async stopBackgroundWork(
    environmentId: EnvironmentId,
    threadId: ThreadId,
    through: number,
  ): Promise<void> {
    const connection = this.#byEnvironment.get(environmentId);
    await connection?.peer.send({
      ...connection.identity.fence,
      type: "host.background-work.stop",
      threadId,
      through,
    });
  }

  /** Orders an end to one service there. A Runner away, or one too old, is sent nothing. */
  async stopService(stop: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly name: string;
  }): Promise<void> {
    const connection = this.#byEnvironment.get(stop.environmentId);
    if (!connection?.identity.capabilities.includes(keptServicesCapability)) return;
    const { environmentId, threadId, name } = stop;
    await connection.peer.send({
      ...connection.identity.fence,
      type: "host.service.stop",
      environmentId,
      threadId,
      name,
    });
  }

  async #askAboutTask(
    environmentId: EnvironmentId,
    question: {
      readonly type: "host.thread.stop.recheck" | "host.background-work.read";
      readonly threadId: ThreadId;
    },
    signal: AbortSignal,
  ): Promise<TaskAnswer> {
    const connection = this.#byEnvironment.get(environmentId);
    if (!connection?.attached) {
      const asleep = connection ? this.isRunnerAsleep(connection.identity.runnerId) : false;
      throw new OpensteerError({
        code: "runner_offline",
        ...(asleep ? { reason: "device-asleep" } : {}),
        message: asleep ? "That device is asleep" : "That device is offline",
      });
    }
    signal.throwIfAborted();
    const fence = connection.identity.fence;
    const requestId = CorrelationIdSchema.parse(`task:${randomUUID()}`);
    const pending = deferred<TaskAnswer>();
    connection.pendingTaskAnswers.set(requestId, pending);
    try {
      const result = await withDeadline(
        Promise.all([
          pending.promise,
          connection.peer.send({ ...fence, ...question, requestId }),
        ]).then(([answer]) => answer),
        30_000,
        signal,
        "That device did not answer in time",
      );
      if (!sameRunnerConnectionFence(result, fence)) throw wrongTaskAnswer();
      return result;
    } finally {
      connection.pendingTaskAnswers.delete(requestId);
    }
  }

  /**
   * Sends a durable command and resolves when the Runner accepts it. A caller
   * that prepared the command for one connection names its generation: a
   * command meant for a connection that has since been replaced is never sent
   * on the replacement, whose attach may already have settled the same Run.
   */
  async dispatch(
    command: RunnerCommand,
    signal: AbortSignal,
    options: {
      /** Runs when the Runner accepts, before the receipt is released. */
      readonly beforeAck?: () => Promise<void>;
      /**
       * The caller's last authority check. It runs once this connection holds
       * the Run, so an interrupt dispatched meanwhile keeps its fence, and the
       * command is written straight after it with nothing in between.
       */
      readonly beforeSend?: () => Promise<void>;
      /**
       * Runs at the point of no return inside `dispatch`, after every refusing
       * check (offline, connection replaced, agents stopped, aborted) and
       * immediately before `peer.send(frame)` (Z4).
       */
      readonly beforeWireSend?: () => Promise<void>;
      readonly onNotAdmitted?: () => Promise<void>;
      readonly fenceRequestSend?: RequestResponseSendFence;
      readonly connectionGeneration?: number;
    } = {},
  ): Promise<RunnerCommandReceipt> {
    const {
      beforeAck,
      beforeSend,
      beforeWireSend,
      connectionGeneration,
      fenceRequestSend,
      onNotAdmitted,
    } = options;
    RunnerCommandSchema.parse(command);
    const startsWork =
      command.type === "run.execute" ||
      command.type === "trigger.execute" ||
      command.type === "watch.reconcile";
    const refuseStopped = () =>
      new CommandDispatchError("Agents are stopped on this computer.", "retry", {
        cause: {
          code: "conflict",
          reason: "computer_stopped",
          retryable: true,
          message: "Agents are stopped on this computer.",
        },
        provenNotStarted: true,
      });
    if (
      command.type === "request.resolve" &&
      (!fenceRequestSend || connectionGeneration === undefined)
    )
      throw new CommandDispatchError("Request response has no dispatch authority", "failed");
    const current = this.#byEnvironment.get(command.environmentId);
    const connection =
      current?.attached &&
      (connectionGeneration === undefined ||
        current.identity.connectionGeneration === connectionGeneration)
        ? current
        : undefined;
    if (startsWork && connection?.agentsStoppedAtMs !== undefined) {
      await onNotAdmitted?.();
      throw refuseStopped();
    }
    if (connection?.pendingAcks.has(command.commandId))
      throw new CommandDispatchError("Runner command is already in flight", "retry");
    let runCancellation:
      | {
          active: boolean;
          pendingInterrupts: number;
          threadId: string;
        }
      | undefined;
    let triggerCancellation:
      | {
          active: boolean;
          pendingInterrupts: number;
        }
      | undefined;
    if (command.type === "run.interrupt" && !command.stop) {
      const existing = this.#canceledRuns.get(command.runId);
      if (existing && existing.threadId !== command.threadId) {
        throw new CommandDispatchError("Run cancellation targets a different Thread", "failed");
      }
      runCancellation = existing ?? {
        active: false,
        pendingInterrupts: 0,
        threadId: command.threadId,
      };
      runCancellation.pendingInterrupts += 1;
      runCancellation.active ||= Boolean(
        connection &&
        (connection.ownedRunIds.has(command.runId) || connection.observedRunIds.has(command.runId)),
      );
      this.#canceledRuns.set(command.runId, runCancellation);
    } else if (
      command.type === "trigger.interrupt" &&
      command.executionGeneration === undefined &&
      !command.stop
    ) {
      triggerCancellation = this.#canceledTriggerOccurrences.get(command.occurrenceId) ?? {
        active: false,
        pendingInterrupts: 0,
      };
      triggerCancellation.pendingInterrupts += 1;
      triggerCancellation.active ||= Boolean(
        connection &&
        (connection.ownedTriggerOccurrenceIds.has(command.occurrenceId) ||
          connection.observedTriggerOccurrenceIds.has(command.occurrenceId) ||
          connection.pendingTriggerPrograms.has(command.occurrenceId)),
      );
      this.#canceledTriggerOccurrences.set(command.occurrenceId, triggerCancellation);
    } else if (command.type === "run.execute") {
      if (this.#canceledRuns.delete(command.context.runId)) {
        throw new CommandDispatchError("Run execution authority was revoked", "retry");
      }
    } else if (
      command.type === "trigger.execute" &&
      this.#canceledTriggerOccurrences.delete(command.context.occurrenceId)
    ) {
      await onNotAdmitted?.();
      throw new CommandDispatchError("Trigger execution authority was revoked", "failed");
    }
    if (!connection) {
      // An offline Runner has no running turn to steer. Failing here rather
      // than retrying lets the Host requeue the message as an ordered turn.
      if (command.type === "run.steer") {
        throw new CommandDispatchError("Runner is offline", "failed", { provenNotStarted: true });
      }
      // Both Runs and automation firings survive a lost connection (T12), so
      // `trigger.interrupt` retries while offline just like `run.interrupt`.
      this.#releaseCancellation(command, runCancellation, triggerCancellation);
      await onNotAdmitted?.();
      throw new CommandDispatchError("Runner is offline", "retry", { provenNotStarted: true });
    }
    if (
      command.type === "run.execute" &&
      !this.canRunHarness(command.environmentId, command.context.harness.driverKind)
    ) {
      throw new CommandDispatchError(
        `Runner cannot execute harness driver ${command.context.harness.driverKind}`,
        "failed",
      );
    }
    const runBinding =
      command.type === "run.execute"
        ? { runId: command.context.runId, bindingGeneration: command.context.bindingGeneration }
        : undefined;
    const runId = runBinding?.runId;
    const ownsBinding = () =>
      !runBinding ||
      connection.ownedRunBindings.get(runBinding.runId)?.bindingGeneration ===
        runBinding.bindingGeneration;
    const occurrenceId =
      command.type === "trigger.execute" ? command.context.occurrenceId : undefined;
    const ack = deferred<RunnerCommandAccepted>();
    // A disconnect can reject it before anything awaits it, during the
    // caller's authority check or a failed send; the await below still sees it.
    void ack.promise.catch(() => undefined);
    const pending: PendingAck = {
      ...ack,
      commandType: command.type,
      ...(beforeAck
        ? {
            beforeAck,
          }
        : {}),
      ...(runBinding ? { runBinding } : {}),
      ...(occurrenceId
        ? {
            triggerOccurrenceId: occurrenceId,
          }
        : {}),
    };
    connection.pendingAcks.set(command.commandId, pending);
    // A Trigger program's dispatch lasts until its result. A Run's ends when the
    // Runner accepts it: its outcome arrives as events, and a Run that waits on
    // a person must not hold a Host dispatch slot while it does.
    const completion =
      command.type === "trigger.execute"
        ? { ...deferred<void>(), executionGeneration: command.context.executionGeneration }
        : undefined;
    // A disconnect can reject both lifecycle stages while dispatch is still
    // awaiting acknowledgement. Observe the later completion rejection now;
    // awaiting the original Promise below still receives the same error.
    if (completion) void completion.promise.catch(() => undefined);
    if (runId && command.type === "run.execute") {
      // A revocation named the execution this one replaces; reports from that
      // one are told apart by their binding from now on.
      connection.revokedRunIds.delete(runId);
      connection.ownedRunIds.add(runId);
      connection.ownedRunBindings.set(runId, {
        bindingGeneration: command.context.bindingGeneration,
        environmentId: command.context.environmentId,
        threadId: command.context.threadId,
      });
      // Before the Run's own frame: a task that is open already is read from the first word.
      this.#sayLiveReaders(connection);
    }
    if (completion && occurrenceId) {
      connection.pendingTriggerPrograms.set(occurrenceId, completion);
      connection.ownedTriggerOccurrenceIds.add(occurrenceId);
    }
    let sent = false;
    let checked = !beforeSend;
    try {
      if (beforeSend) await beforeSend();
      checked = true;
      // Never sent, so its Run is settled as one no Runner holds: requeued,
      // or ended if it was stopped.
      if (runId && (!ownsBinding() || this.#canceledRuns.delete(runId))) {
        throw new CommandDispatchError("Run execution authority was revoked", "retry");
      }
      if (occurrenceId && this.#canceledTriggerOccurrences.delete(occurrenceId)) {
        throw new CommandDispatchError("Trigger execution authority was revoked", "failed");
      }
      const frame = { ...connection.identity.fence, command, type: "host.command" as const };
      const prepared = fenceRequestSend && connection.peer.prepareSend?.(frame);
      const checkStillSendable = () => {
        if (
          this.#byPeer.get(connection.peer.id) !== connection ||
          this.#byEnvironment.get(command.environmentId) !== connection
        ) {
          throw new CommandDispatchError("Runner is offline", "retry", { provenNotStarted: true });
        }
        if (startsWork && connection.agentsStoppedAtMs !== undefined) throw refuseStopped();
        throwIfAborted(signal, "Aborted");
      };
      const enqueue = () => {
        checkStillSendable();
        const effectRunId = "runId" in command ? command.runId : runId;
        const binding = effectRunId && connection.ownedRunBindings.get(effectRunId);
        const generation =
          "bindingGeneration" in command
            ? command.bindingGeneration
            : runBinding?.bindingGeneration;
        if (binding && (generation === undefined || generation === binding.bindingGeneration))
          pending.effectBinding = binding;
        sent = true;
        const sending = prepared ? prepared() : connection.peer.send(frame);
        void sending.catch(() => undefined);
        return sending;
      };
      let sending: Promise<void> | undefined;
      if (command.type === "request.resolve" && fenceRequestSend) {
        await fenceRequestSend((binding) => {
          const owned = connection.ownedRunBindings.get(command.runId);
          if (
            binding.runId !== command.runId ||
            binding.environmentId !== command.environmentId ||
            command.bindingGeneration !== binding.bindingGeneration ||
            !owned ||
            owned.bindingGeneration !== binding.bindingGeneration ||
            owned.threadId !== binding.threadId ||
            owned.environmentId !== binding.environmentId ||
            connection.revokedRunIds.has(command.runId)
          ) {
            throw new CommandDispatchError("Run execution authority was revoked", "retry", {
              provenNotStarted: true,
            });
          }
          sending = enqueue();
        });
      } else {
        checkStillSendable();
        if (beforeWireSend) {
          await beforeWireSend();
        }
        sending = enqueue();
      }
      await sending;
      const accepted = await withDeadline(
        ack.promise,
        this.#commandAckTimeoutMs,
        signal,
        "Runner command acknowledgement timed out",
      );
      if (completion) await withAbort(completion.promise, signal);
      return accepted;
    } catch (error) {
      if (
        completion &&
        occurrenceId &&
        connection.pendingTriggerPrograms.get(occurrenceId) === completion
      )
        connection.pendingTriggerPrograms.delete(occurrenceId);
      // A Run never sent was never this Runner's; a Run that may have arrived
      // stays held until the next attach says whether the Runner has it.
      if (runBinding && !sent) this.#forgetUnadmittedRun(connection, runBinding);
      if (!sent || connection.pendingAcks.get(command.commandId)?.rejectedBeforeAdmission)
        await onNotAdmitted?.();
      if (!sent) {
        if (error instanceof CommandDispatchError) {
          if (error.disposition === "retry" && !error.provenNotStarted) {
            throw new CommandDispatchError(error.message, "retry", {
              cause: error.cause ?? error,
              provenNotStarted: true,
            });
          }
          throw error;
        }
        throw new CommandDispatchError(
          error instanceof Error ? error.message : "Runner dispatch was refused",
          "retry",
          {
            cause: error,
            provenNotStarted: true,
          },
        );
      }
      if (error instanceof CommandDispatchError) throw error;
      // The caller's own refusal: nothing was sent, so the command is retried,
      // and settles as unsent work under whatever authority stands by then.
      if (!checked) {
        throw new CommandDispatchError(
          error instanceof Error ? error.message : "Runner dispatch was refused",
          "retry",
          {
            cause: error,
            provenNotStarted: true,
          },
        );
      }
      // Once bytes may have crossed the socket, a missing acknowledgement is
      // not a retryable command failure; it means this connection can no
      // longer establish execution ownership. Eject it so the exact owned set
      // enters disconnect recovery instead of leaving a starting Run stranded
      // behind an otherwise healthy heartbeat stream.
      if (
        sent &&
        ownsBinding() &&
        !signal.aborted &&
        this.#byPeer.get(connection.peer.id) === connection
      ) {
        void this.#disconnect(
          connection,
          error instanceof Error
            ? error
            : new Error("Runner command acknowledgement failed", {
                cause: error,
              }),
          1011,
        );
      }
      throw new CommandDispatchError(
        error instanceof Error ? error.message : "Runner dispatch failed",
        sent ? "uncertain" : "retry",
        {
          cause: error,
        },
      );
    } finally {
      connection.pendingAcks.delete(command.commandId);
      this.#releaseCancellation(command, runCancellation, triggerCancellation);
    }
  }
  async reconcileWatches(
    environmentId: EnvironmentId,
    reconcileGeneration: number,
    desired: readonly WatchReconcileActivation[],
    signal: AbortSignal,
    options?: {
      readonly filterDesired: () => Promise<readonly WatchReconcileActivation[]>;
      readonly connectionGeneration: number;
    },
  ): Promise<void> {
    const activations = [...desired];
    await this.dispatch(
      {
        commandId: createId("command"),
        correlationId: CorrelationIdSchema.parse(`watch:${randomUUID()}`),
        desired: activations,
        environmentId,
        reconcileGeneration,
        type: "watch.reconcile",
      },
      signal,
      {
        beforeAck: async () => undefined,
        ...(options
          ? {
              connectionGeneration: options.connectionGeneration,
              beforeSend: async () => {
                activations.splice(0, activations.length, ...(await options.filterDesired()));
              },
            }
          : {}),
      },
    );
  }
  async handle(peer: RunnerPeer, message: RunnerOperationalMessage): Promise<void> {
    this.#assertOpen();
    const connection = this.#byPeer.get(peer.id);
    if (!connection)
      throw new OpensteerError({
        code: "forbidden",
        message: "Runner is not registered",
      });
    this.#assertFence(connection, connectionFenceOf(message));
    this.#assertMaySay(connection, message);
    connection.lastSeenAt = this.#now();
    switch (message.type) {
      case "runner.skills.report":
        await this.#runHook(() => this.#hooks.onSkillReport?.(connection.identity, message));
        break;
      case "runner.settings.report":
        await this.#runHook(() => this.#hooks.onSettingsReport?.(connection.identity, message));
        break;
      case "runner.agent-instructions.report":
        if (connection.identity.environmentIds.includes(message.environmentId)) {
          await this.#runHook(() =>
            this.#hooks.onAgentInstructionsReport?.(connection.identity, message),
          );
        }
        break;
      case "runner.agent-home.report":
        if (
          !connection.agentHomeReady &&
          connection.identity.runnerKind === "main" &&
          connection.identity.capabilities.includes(agentHomeFilesCapability) &&
          connection.identity.environmentIds.includes(message.environmentId)
        ) {
          const signal = connection.disconnected.controller.signal;
          connection.agentHomeReady =
            (await this.#runHook(() =>
              this.#hooks.onAgentHomeReport?.(connection.identity, message, signal),
            )) === true;
          if (connection.agentHomeReady) {
            connection.agentHomeArriving = false;
            this.#hooks.onAgentHomeReady?.();
          }
        }
        break;
      case "runner.output-image.publish":
        await this.#runHook(async () => {
          const signal = connection.disconnected.controller.signal;
          const answer = await Promise.resolve()
            .then(() =>
              connection.identity.capabilities.includes(agentHomeFilesCapability)
                ? this.#hooks.onOutputImagePublish?.(connection.identity, message, signal)
                : undefined,
            )
            .then(
              (result) =>
                result ?? {
                  message: "Output image publishing is unavailable on this Host",
                  status: "rejected" as const,
                },
            )
            .catch(() => ({
              message: "Output image publishing failed on this Host",
              status: "rejected" as const,
            }));
          if (signal.aborted) return;
          await connection.peer.send({
            ...connection.identity.fence,
            ...answer,
            requestId: message.requestId,
            type: "host.output-image.upload",
          });
        });
        break;
      case "runner.auxiliary.ticket-request":
        await this.#runHook(async () => {
          const ticket = await this.#hooks.issueAuxiliaryTicket?.(
            connection.identity,
            message.module,
          );
          if (!ticket) {
            throw new OpensteerError({
              code: "conflict",
              message: "This Host cannot issue auxiliary tickets",
            });
          }
          await connection.peer.send({
            ...connection.identity.fence,
            expiresAt: ticket.expiresAt,
            module: message.module,
            requestId: message.requestId,
            ticket: ticket.ticket,
            type: "host.auxiliary.ticket",
          });
        });
        break;
      case "runner.plugins.sync-request":
        if (this.pluginSyncIdentity(connection.identity.runnerId)) {
          await this.#runHook(() => this.#hooks.onPluginsSyncRequest?.(connection.identity));
        }
        break;
      case "runner.grants.refresh":
        await this.#runHook(async () => {
          // A store that cannot answer now ends neither the Run's tools nor
          // this connection; the Runner asks again.
          const result = await Promise.resolve()
            .then(() => this.#hooks.refreshRunCredentials?.(connection.identity, message.runId))
            .then(
              (answer) =>
                answer ??
                ({
                  status: "refused",
                } as const),
              () =>
                ({
                  status: "unavailable",
                }) as const,
            );
          await connection.peer.send({
            ...connection.identity.fence,
            requestId: message.requestId,
            result,
            runId: message.runId,
            type: "host.grants.credentials",
          });
        });
        break;
      case "runner.browser-exit":
        if (connection.identity.capabilities.includes("browser-exit-v1"))
          this.#hooks.onBrowserExit?.(connection.identity, message.report);
        break;
      case "runner.device.facts": {
        if (!reportsDeviceFacts(connection.identity)) break;
        const facts = connection.identity.capabilities.includes(runnerDeviceFactsCapability)
          ? message.facts
          : stripAmbiguousFullDiskAccess(message.facts);
        if (this.#hooks.onDeviceFacts) {
          await this.#runHook(() => this.#hooks.onDeviceFacts?.(connection.identity, facts));
        }
        break;
      }
      case "runner.modules.report": {
        const changed: RunnerModuleReadinessReport[] = [];
        for (const report of message.modules) {
          if (connection.identity.modules[report.module] === undefined) {
            throw new OpensteerError({
              code: "forbidden",
              message: `Runner reported readiness for the unadvertised ${report.module} module`,
            });
          }
          const previous = connection.readiness.get(report.module);
          connection.readiness.set(report.module, report);
          if (previous?.readiness !== report.readiness || previous.detail !== report.detail)
            changed.push(report);
        }
        // One announcement per report, and none for a repeat of what was known.
        if (changed.length && this.#hooks.onModuleReadiness)
          await this.#runHook(() => this.#hooks.onModuleReadiness?.(connection.identity, changed));
        break;
      }
      case "runner.shell.full-disk-access":
        break;
      case "runner.power.sleeping":
        if (connection.identity.capabilities.includes(runnerPowerStateCapability)) {
          const firstAnnouncement = connection.sleepAnnouncedAtMs === undefined;
          connection.sleepAnnouncedAtMs = this.#now();
          if (firstAnnouncement) {
            this.#hooks.onSleepAnnounced?.(connection.identity);
            await this.#recordSleep(connection, new Date(connection.sleepAnnouncedAtMs));
          }
        }
        break;
      case "runner.stopping":
        if (!connection.identity.capabilities.includes(runnerPlannedStopCapability)) break;
        // Without the record a lost Run still resumes; it only counts toward the
        // crash limit. Either way the Runner hears back and goes on stopping.
        await this.#runHook(() =>
          this.#hooks.onPlannedStop?.(
            connection.identity,
            message.updating === true &&
              connection.identity.capabilities.includes(runnerUpdateStopCapability),
          ),
        ).catch(() => undefined);
        await connection.peer.send({
          ...connection.identity.fence,
          requestId: message.requestId,
          type: "host.stopping.recorded",
        });
        break;
      case "runner.agents.stopped":
      case "runner.agents.resumed": {
        // A Runner that never advertised this is not believed.
        if (!connection.identity.capabilities.includes(runnerAgentStopCapability)) break;
        const stoppedAtMs =
          message.type === "runner.agents.stopped"
            ? Math.min(Date.parse(message.stoppedAt), this.#now())
            : undefined;
        if (stoppedAtMs === connection.agentsStoppedAtMs) break;
        connection.agentsStoppedAtMs = stoppedAtMs;
        this.#hooks.onAgentWork?.(
          connection.identity,
          stoppedAtMs === undefined ? null : new Date(stoppedAtMs),
        );
        // Work held for this computer may start now.
        if (stoppedAtMs === undefined) this.#hooks.onRunDispatchAvailable?.();
        break;
      }
      case "runner.heartbeat":
        this.#renewLease(connection, message.sentAt);
        if (
          connection.sleepAnnouncedAtMs !== undefined &&
          this.#now() - connection.sleepAnnouncedAtMs > sleepAnnouncementHeartbeatClearMs
        ) {
          connection.sleepAnnouncedAtMs = undefined;
          // Before the renewal answers this heartbeat: once the Runner has it, the awake it
          // proved is what is recorded, and a connection lost after it reads as offline.
          await this.#recordSleep(connection, null);
        }
        // A heartbeat is a bounded point-in-time observation, not execution
        // authority. Retaining every identifier a faulty Runner ever reported
        // would permit unbounded Host memory growth. Host-dispatched ownership
        // remains monotonic independently, so a racing omission cannot erase it.
        connection.observedRunIds = new Set(message.activeRunIds);
        connection.observedTriggerOccurrenceIds = new Set(message.activeTriggerOccurrenceIds);
        // A heartbeat without facts clears the last ones rather than letting them go stale.
        connection.machine = message.machine;
        connection.workspaceDisk = message.workspaceDisk;
        await connection.peer.send({
          ...connection.identity.fence,
          connectionLeaseExpiresAt: new Date(connection.leaseExpiresAt).toISOString(),
          type: "host.connection.lease-renewed",
        });
        if (this.#hooks.onHeartbeat) {
          const renewed = await this.#runHook(() =>
            this.#hooks.onHeartbeat?.(
              connection.identity,
              message.activeRunIds,
              message.activeTriggerOccurrenceIds,
              message.activeWatchActivationIds,
            ),
          );
          if (renewed && renewed.length > 0) {
            await connection.peer.send({
              ...connection.identity.fence,
              heartbeatSentAt: message.sentAt,
              leaseMs: this.#executionLeaseMs,
              runIds: [...renewed],
              type: "host.executions.renewed",
            });
          }
        }
        break;
      case "runner.command-accepted":
        {
          const pending = connection.pendingAcks.get(message.commandId);
          const binding = pending?.effectBinding;
          const commit = this.#runHook(
            pending?.beforeAck ??
              (() => this.#hooks.onCommandAccepted?.(connection.identity, message)),
          );
          if (binding) (binding.accepting ??= new Set()).add(commit);
          try {
            await commit;
          } catch (error) {
            pending?.reject(error);
            throw error;
          } finally {
            binding?.accepting?.delete(commit);
          }
          pending?.resolve(message);
        }
        break;
      case "runner.command-rejected":
        {
          const pending = connection.pendingAcks.get(message.commandId);
          if (pending) pending.rejectedBeforeAdmission = true;
          if (pending?.runBinding) this.#forgetUnadmittedRun(connection, pending.runBinding);
          if (pending?.triggerOccurrenceId) {
            connection.ownedTriggerOccurrenceIds.delete(pending.triggerOccurrenceId);
            this.#deactivateTriggerCancellation(pending.triggerOccurrenceId);
          }
          pending?.reject(
            new CommandDispatchError(
              message.error.retryable || pending?.commandType === "run.steer"
                ? message.error.message
                : "The AI engine could not be started.",
              message.error.retryable ? "retry" : "failed",
              {
                cause: message.error,
                provenNotStarted: true,
              },
            ),
          );
        }
        break;
      case "runner.command-uncertain":
        {
          const pending = connection.pendingAcks.get(message.commandId);
          if (
            pending &&
            pending.commandType !== "run.steer" &&
            pending.commandType !== "trigger.execute"
          ) {
            const error = new CommandDispatchError(
              `Runner reported uncertain delivery for ${pending.commandType}`,
              "failed",
            );
            pending.reject(error);
            throw new OpensteerError({
              code: "conflict",
              message: `Runner reported uncertain delivery for ${pending.commandType}`,
            });
          }
          pending?.reject(new CommandDispatchError(message.message, "uncertain"));
          if (pending?.commandType === "trigger.execute") {
            void this.#disconnect(connection, new Error(message.message), 1011);
          }
        }
        break;
      case "runner.event":
        await this.#handleEvents(connection, [message.event]);
        break;
      case "runner.live": {
        const { progress } = message;
        // Progress is forwarded only for a Run the Host dispatched on this
        // socket, under the binding and placement it was dispatched with. A
        // frame for anything else is dropped, never answered: it costs a reader
        // streaming text at most, and nothing about it is worth a disconnect.
        const owned = connection.ownedRunBindings.get(progress.runId);
        if (
          !owned ||
          connection.revokedRunIds.has(progress.runId) ||
          !connection.identity.environmentIds.includes(message.environmentId) ||
          owned.bindingGeneration !== message.bindingGeneration ||
          owned.environmentId !== message.environmentId ||
          owned.threadId !== progress.threadId
        ) {
          break;
        }
        this.#hooks.onLive?.(connection.identity, message);
        break;
      }
      case "runner.background-text-result": {
        const pending = connection.pendingBackgroundText.get(message.attemptId);
        if (pending && Date.now() < pending.expiresAt) {
          connection.pendingBackgroundText.delete(message.attemptId);
          pending.resolve(message.result);
        }
        break;
      }
      case "runner.trigger-result": {
        if (!connection.identity.environmentIds.includes(message.environmentId)) {
          throw new OpensteerError({
            code: "forbidden",
            message: "Runner emitted a Trigger result for another environment",
          });
        }
        if (this.#hooks.onTriggerResult) {
          try {
            const settled = await this.#runHook(() =>
              this.#hooks.onTriggerResult?.(connection.identity, message),
            );
            if (settled === "retired") {
              if (connection.identity.capabilities.includes("automation-script-v1")) {
                await connection.peer
                  .send({
                    ...connection.identity.fence,
                    acks: [],
                    firingAcks: [
                      {
                        executionGeneration: message.executionGeneration,
                        occurrenceId: message.output.occurrenceId,
                      },
                    ],
                    type: "host.executions.acked",
                  })
                  .catch(() => undefined);
              }
              break;
            }
          } catch (error) {
            if (
              !(error instanceof OpensteerError) ||
              (error.code !== "forbidden" && error.code !== "not_found")
            )
              throw error;
            break;
          }
        }
        if (connection.identity.capabilities.includes("automation-script-v1")) {
          await connection.peer
            .send({
              ...connection.identity.fence,
              acks: [],
              firingAcks: [
                {
                  executionGeneration: message.executionGeneration,
                  occurrenceId: message.output.occurrenceId,
                },
              ],
              type: "host.executions.acked",
            })
            .catch(() => undefined);
        }
        const pending = connection.pendingTriggerPrograms.get(message.output.occurrenceId);
        if (pending && pending.executionGeneration !== message.executionGeneration) break;
        pending?.resolve();
        connection.pendingTriggerPrograms.delete(message.output.occurrenceId);
        connection.ownedTriggerOccurrenceIds.delete(message.output.occurrenceId);
        connection.observedTriggerOccurrenceIds.delete(message.output.occurrenceId);
        this.#canceledTriggerOccurrences.delete(message.output.occurrenceId);
        break;
      }
      case "runner.watch-status":
        if (this.#hooks.onWatchStatus) {
          try {
            await this.#runHook(() => this.#hooks.onWatchStatus?.(connection.identity, message));
          } catch (error) {
            if (
              (message.observed !== "stopped" && message.observed !== "expired") ||
              !(error instanceof OpensteerError) ||
              (error.code !== "forbidden" && error.code !== "not_found")
            )
              throw error;
          }
        }
        break;
      case "runner.session-bound":
        if (this.#hooks.onSessionBound) {
          try {
            await this.#runHook(() => this.#hooks.onSessionBound?.(connection.identity, message));
          } catch (error) {
            // A binding the Host refuses belongs to a Run this Runner no longer
            // holds, typically one that ended while the binding was replayed.
            if (!isRunnerEventRefusal(error)) throw error;
            await this.#refuseEvent(connection, message, error);
            break;
          }
        }
        this.#acknowledge(
          connection,
          message.runId,
          {
            sessionBound: true,
          },
          false,
        );
        break;
      case "runner.run-working":
        if (this.#hooks.onRunWorking) {
          try {
            await this.#runHook(() => this.#hooks.onRunWorking?.(connection.identity, message));
          } catch (error) {
            // A late pre-start signal for a Run that already started or ended is benign.
            if (!isRunnerEventRefusal(error)) throw error;
          }
        }
        break;
      case "runner.executions.attach":
        await this.#attach(connection, message);
        break;
      case "runner.proxy-token.renew": {
        if (!connection.identity.capabilities.includes("automation-script-v1")) break;
        const answer: RunnerProxyTokenRenewAnswer = this.#hooks.onRenewProxyToken
          ? await this.#runHook(() => this.#hooks.onRenewProxyToken!(connection.identity, message))
          : { browserCdp: null, mcp: null, reason: "Token renewal is unavailable on this Host." };
        await connection.peer
          .send({
            ...connection.identity.fence,
            ...answer,
            requestId: message.requestId,
            type: "host.proxy-token.renewed",
          })
          .catch(() => undefined);
        break;
      }
      case "runner.harness-catalog": {
        const pending = connection.pendingCatalogs.get(message.requestId);
        const releaseAbandoned = !pending
          ? connection.abandonedCatalogs.get(message.requestId)
          : undefined;
        if (!pending && releaseAbandoned) {
          connection.abandonedCatalogs.delete(message.requestId);
          releaseAbandoned();
          break;
        }
        if (!pending) {
          throw new OpensteerError({
            code: "conflict",
            message: "Harness catalog request is stale",
          });
        }
        connection.pendingCatalogs.delete(message.requestId);
        pending.onWireSettled();
        const received = new Set<string>();
        for (const catalog of message.catalogs) {
          if (
            received.has(catalog.harnessInstanceId) ||
            pending.expected.get(catalog.harnessInstanceId) !== catalog.driverKind
          ) {
            throw new OpensteerError({
              code: "conflict",
              message: "Runner returned a mismatched harness catalog",
            });
          }
          received.add(catalog.harnessInstanceId);
        }
        if (received.size !== pending.expected.size) {
          throw new OpensteerError({
            code: "conflict",
            message: "Runner returned an incomplete harness catalog",
          });
        }
        if (pending.expectsReconciliation && message.reconciled === false) {
          connection.confirmedReconciliationFingerprint = undefined;
          pending.reject(
            new OpensteerError({
              code: "harness_error",
              message: "Runner failed to reconcile AI engine profiles",
              retryable: true,
            }),
          );
          break;
        }
        pending.resolve({
          catalogs: message.catalogs,
          ...(message.reconciled !== undefined ? { reconciled: message.reconciled } : {}),
        });
        break;
      }
      case "runner.harness-authentication": {
        // The sign-in changed the account whether or not anyone still waits.
        const pending = connection.pendingHarnessAuthentications.get(message.requestId);
        if (!pending?.renewal) connection.catalogCache.delete(message.harnessInstanceId);
        // Past its deadline the Host stops waiting while the Runner finishes:
        // a late answer is expected, and ending the connection over it would
        // abort every Run on the computer.
        if (!pending) break;
        if (
          pending.driverKind !== message.driverKind ||
          pending.harnessInstanceId !== message.harnessInstanceId
        ) {
          throw new OpensteerError({
            code: "conflict",
            message: "Runner returned a mismatched AI engine sign-in response",
          });
        }
        pending.resolve(message.state);
        break;
      }
      case "runner.voice": {
        connection.pendingVoice.get(message.requestId)?.resolve(message.result);
        break;
      }
      case "runner.mcp-servers": {
        const pending = connection.pendingMcpServers.get(message.requestId);
        // A late answer to a request the Host gave up on, as for sign-in above.
        if (!pending) break;
        if (message.error === undefined) pending.resolve(message.servers);
        else pending.reject(new OpensteerError({ code: "conflict", message: message.error }));
        break;
      }
      case "runner.model-servers": {
        const pending = connection.pendingModelServers.get(message.requestId);
        // A late answer to a request the Host gave up on, as for sign-in above.
        if (!pending) break;
        if (message.error === undefined) pending.resolve(message.servers);
        else
          pending.reject(
            new OpensteerError({
              code: "conflict",
              message: message.error,
            }),
          );
        break;
      }
      case "runner.app.state":
        this.#hooks.onAppState?.(connection.identity, message);
        break;
      case "runner.apps.sync.result":
        connection.pendingAppSyncs.get(message.requestId)?.resolve(message);
        break;
      case "runner.app.result": {
        const pending = connection.pendingApps.get(message.requestId);
        if (pending && pending.appId !== message.appId)
          throw new OpensteerError({
            code: "conflict",
            message: "App response correlation mismatch",
          });
        pending?.resolve(message);
        break;
      }
      case "runner.run-file.result":
        connection.pendingRunFiles.get(message.requestId)?.resolve(message);
        break;
      case "runner.home-files.result":
        connection.pendingHomeFiles.get(message.requestId)?.resolve(message);
        break;
      case "runner.thread.stop.recheck.result":
      case "runner.background-work.output":
        connection.pendingTaskAnswers.get(message.requestId)?.resolve(message);
        break;
      case "runner.model-changed":
        await this.#runHook(() => this.#hooks.onModelChanged?.(connection.identity, message));
        break;
      case "runner.background-work":
        await this.#runHook(() => this.#hooks.onBackgroundWork?.(connection.identity, message));
        break;
      case "runner.services":
        await this.#runHook(() => this.#hooks.onServices?.(connection.identity, message));
        break;
      case "runner.background-report":
        if (
          await this.#runHook(() => this.#hooks.onBackgroundReport?.(connection.identity, message))
        )
          await connection.peer
            .send({
              ...connection.identity.fence,
              type: "host.background-report.ack",
              reportId: message.reportId,
            })
            .catch(() => undefined);
        break;
      case "runner.harness-catalog-invalidated":
        connection.catalogGenerations.set(
          message.harnessInstanceId,
          (connection.catalogGenerations.get(message.harnessInstanceId) ?? 0) + 1,
        );
        connection.catalogCache.delete(message.harnessInstanceId);
        // Preparation settled, so work waiting on it may be dispatched; the
        // inspection that follows says what the account is now. Whether somebody
        // signed in only that inspection knows.
        if (connection.waitingHarnesses.get(message.harnessInstanceId)?.status === "preparing") {
          connection.waitingHarnesses.delete(message.harnessInstanceId);
          this.#hooks.onRunDispatchAvailable?.();
        }
        // Existing callers still own their request, but a recapture prompted by
        // this signal must observe the state after preparation completed.
        for (const [fingerprint, entry] of connection.inFlightCatalogs) {
          if (entry.harnesses.has(message.harnessInstanceId)) {
            connection.inFlightCatalogs.delete(fingerprint);
          }
        }
        for (const [profileKey, entry] of connection.inFlightCatalogsByProfile) {
          if (entry.harnesses.has(message.harnessInstanceId)) {
            connection.inFlightCatalogsByProfile.delete(profileKey);
          }
        }
        if (this.#hooks.onHarnessCatalogInvalidated) {
          void this.#runHook(() =>
            this.#hooks.onHarnessCatalogInvalidated?.(connection.identity, message),
          ).catch(() => undefined);
        }
        break;
      case "runner.harness-driver":
      case "runner.harness-installation":
      case "runner.harness-install": {
        const agents = connection.identity.modules.agents;
        if (!agents) break;
        const harnessDrivers = agents.harnessDrivers.map((driver) => {
          if (driver.driverKind !== message.driverKind) return driver;
          if (message.type === "runner.harness-installation")
            return { ...driver, installation: message.installation };
          if (message.type === "runner.harness-install")
            return { ...driver, install: message.install };
          // Only a handshake can advertise a newly runnable driver and its access modes.
          if (driver.readiness === "unavailable") return driver;
          const { managedRuntime, sources, steering } = message;
          return { ...driver, managedRuntime, sources, steering };
        });
        connection.identity = {
          ...connection.identity,
          modules: {
            ...connection.identity.modules,
            agents: { ...agents, harnessDrivers },
          },
        };
        if (this.#hooks.onHarnessDriverChanged) {
          void this.#runHook(() => this.#hooks.onHarnessDriverChanged?.(connection.identity)).catch(
            () => undefined,
          );
        }
        break;
      }
    }
  }

  retireRunBinding(runId: RunId, bindingGeneration: number): void {
    for (const connection of this.#byRunner.values())
      this.#releaseRunBinding(connection, runId, bindingGeneration);
  }

  /** Tells this connection to stop Runs the Host has already ended. */
  async revokeRuns(
    runnerId: RunnerId,
    revocations: readonly {
      readonly reason: string;
      readonly runId: RunId;
    }[],
  ): Promise<void> {
    const connection = this.#byRunner.get(runnerId);
    if (!connection || revocations.length === 0) return;
    for (const { runId } of revocations) {
      connection.revokedRunIds.add(runId);
      this.#releaseRun(connection, runId);
    }
    await connection.peer.send({
      ...connection.identity.fence,
      revocations: revocations.map(({ reason, runId }) => ({
        reason: reason.slice(0, 500) || "The Host ended this Run",
        runId,
      })),
      type: "host.runs.revoked",
    });
  }
  /** Reports of one Run that waited together (`reportsWithOthers`), handled as one. */
  async handleReports(
    peer: RunnerPeer,
    messages: readonly Extract<RunnerOperationalMessage, { readonly type: "runner.event" }>[],
  ): Promise<void> {
    this.#assertOpen();
    const connection = this.#byPeer.get(peer.id);
    if (!connection)
      throw new OpensteerError({ code: "forbidden", message: "Runner is not registered" });
    for (const message of messages) {
      this.#assertFence(connection, connectionFenceOf(message));
      this.#assertMaySay(connection, message);
    }
    connection.lastSeenAt = this.#now();
    await this.#handleEvents(
      connection,
      messages.map(({ event }) => event),
    );
  }

  #assertMaySay(connection: RunnerConnection, message: RunnerOperationalMessage): void {
    if (lendsOnlyItsBrowser(connection.identity.allowedModules) && !browserMaySay(message))
      throw new OpensteerError({
        code: "forbidden",
        message: "This device only lends its browser",
      });
  }

  async #handleEvents(
    connection: RunnerConnection,
    events: readonly PendingAgentEvent[],
  ): Promise<void> {
    for (const event of events) {
      if (!connection.identity.environmentIds.includes(event.environmentId)) {
        throw new OpensteerError({
          code: "forbidden",
          message: "Runner emitted an event for another environment",
        });
      }
      // The Runner sends acceptance before its effects, but receipts and events use
      // independent lanes. A completion must not cancel the answer that enabled it.
      // Never wait for a future receipt or for a different Run's transaction.
      const binding = connection.ownedRunBindings.get(event.runId);
      if (binding?.bindingGeneration === event.bindingGeneration && binding.accepting?.size) {
        await Promise.all(binding.accepting);
        // A lost connection replays its unacknowledged events on attach.
        if (connection.ownedRunBindings.get(event.runId) !== binding) return;
      }
    }
    const event = events.at(-1);
    if (!event) return;
    if (events.length > 1 && !this.#hooks.onEvents) {
      for (const one of events) await this.#handleEvents(connection, [one]);
      return;
    }
    const terminal =
      event.type === "run.completed" ||
      event.type === "run.failed" ||
      event.type === "run.interrupted";
    if (!terminal && connection.revokedRunIds.has(event.runId)) return;
    let throughOrdinal: number;
    try {
      throughOrdinal = await this.#runHook(() =>
        events.length > 1 && this.#hooks.onEvents
          ? this.#hooks.onEvents(connection.identity, events)
          : this.#hooks.onEvent(connection.identity, event),
      );
    } catch (error) {
      // Nothing of a group was recorded, or all of it was and only the answer is lost: alone, each
      // is recorded, found already recorded, or refused for what it says itself.
      if (events.length > 1) {
        for (const one of events) await this.#handleEvents(connection, [one]);
        return;
      }
      // Only a refusal of this event isolates to its Run. Anything else —
      // the store unreachable, a commit whose outcome is unknown — says
      // nothing about the event, and is answered by the connection.
      if (!isRunnerEventRefusal(error)) throw error;
      await this.#refuseEvent(connection, event, error);
      return;
    }
    this.#acknowledge(connection, event.runId, { ordinal: throughOrdinal }, terminal);
    if (terminal) this.#releaseRunBinding(connection, event.runId, event.bindingGeneration);
  }

  async #refuseEvent(
    connection: RunnerConnection,
    event: RefusedRunnerReport,
    refusal: Error,
  ): Promise<void> {
    if (this.#hooks.onEventRefused) {
      await this.#runHook(() => this.#hooks.onEventRefused?.(connection.identity, event, refusal));
    }
    // A report from a binding this connection no longer runs the Run under —
    // one a recovery retired — names an execution already replaced here.
    // Revocation is by Run, so it would stop the replacement instead.
    if (this.#byRunner.get(connection.identity.runnerId) !== connection) return;
    const owned = connection.ownedRunBindings.get(event.runId);
    if (owned && owned.bindingGeneration !== event.bindingGeneration) return;
    await this.revokeRuns(connection.identity.runnerId, [
      {
        reason: refusal.message,
        runId: event.runId,
      },
    ]);
  }

  /**
   * Settles the Runs a new connection says it holds, before anything else is
   * dispatched to it. The Host answers for every announced Run; a Run the
   * Host resumes is held by this connection exactly as if dispatched on it.
   */
  async #attach(connection: RunnerConnection, message: RunnerAttach): Promise<void> {
    if (connection.attached) {
      throw new OpensteerError({
        code: "conflict",
        message: "Runner announced its Runs twice on one connection",
      });
    }
    for (const execution of message.executions) {
      if (!connection.identity.environmentIds.includes(execution.environmentId)) {
        throw new OpensteerError({
          code: "forbidden",
          message: "Runner announced a Run in another environment",
        });
      }
    }
    const results =
      (this.#hooks.onAttach
        ? await this.#runHook(() => this.#hooks.onAttach?.(connection.identity, message.executions))
        : undefined) ??
      message.executions.map((execution): RunnerAttachResult => ({
        reason: "This Host does not resume Runs",
        runId: execution.runId,
        status: "revoked",
      }));
    const executions = new Map(message.executions.map((entry) => [entry.runId, entry]));
    for (const result of results) {
      const execution = executions.get(result.runId);
      if (result.status !== "attached" || !execution) continue;
      connection.ownedRunIds.add(result.runId);
      connection.ownedRunBindings.set(result.runId, {
        bindingGeneration: execution.bindingGeneration,
        environmentId: execution.environmentId,
        threadId: execution.threadId,
      });
    }
    const supportsAutomationScripts =
      connection.identity.capabilities.includes("automation-script-v1");
    const firings = supportsAutomationScripts ? (message.firings ?? []) : [];
    for (const firing of firings) {
      if (!connection.identity.environmentIds.includes(firing.environmentId)) {
        throw new OpensteerError({
          code: "forbidden",
          message: "Runner announced a firing in another environment",
        });
      }
    }
    const firingResults =
      supportsAutomationScripts && this.#hooks.onAttachFirings
        ? await this.#runHook(() => this.#hooks.onAttachFirings?.(connection.identity, firings))
        : undefined;
    if (firingResults) {
      for (const result of firingResults) {
        if (result.status === "attached") {
          connection.ownedTriggerOccurrenceIds.add(result.occurrenceId);
        }
      }
    }
    await connection.peer.send({
      ...connection.identity.fence,
      ...(supportsAutomationScripts && firingResults ? { firingResults: [...firingResults] } : {}),
      leaseMs: this.#executionLeaseMs,
      results: [...results],
      type: "host.executions.attached",
    });
    connection.attached = true;
    if (this.#hooks.onAttached) {
      void this.#runHook(() => this.#hooks.onAttached?.(connection.identity)).catch(
        () => undefined,
      );
    }
  }

  /** Notes committed progress for the next acknowledgement to this Runner. */
  #acknowledge(
    connection: RunnerConnection,
    runId: RunId,
    progress: {
      readonly ordinal?: number;
      readonly sessionBound?: true;
    },
    immediately: boolean,
  ): void {
    const pending = connection.eventAcks.get(runId) ?? {
      sessionBound: false,
      throughOrdinal: -1,
    };
    if (progress.ordinal !== undefined) {
      pending.throughOrdinal = Math.max(pending.throughOrdinal, progress.ordinal);
    }
    if (progress.sessionBound) pending.sessionBound = true;
    connection.eventAcks.set(runId, pending);
    if (immediately) {
      if (connection.eventAckTimer) clearTimeout(connection.eventAckTimer);
      connection.eventAckTimer = undefined;
      void this.#flushAcknowledgements(connection);
      return;
    }
    // The Runner needs to learn only soon enough to stop holding events for
    // replay, so acknowledgements travel together. A terminal event is the
    // exception: once it is acknowledged, the Runner can forget the Run.
    if (connection.eventAckTimer) return;
    connection.eventAckTimer = setTimeout(() => {
      connection.eventAckTimer = undefined;
      void this.#flushAcknowledgements(connection);
    }, eventAckBatchMs);
    connection.eventAckTimer.unref?.();
  }
  async #flushAcknowledgements(connection: RunnerConnection): Promise<void> {
    if (connection.eventAcks.size === 0 || this.#byPeer.get(connection.peer.id) !== connection) {
      return;
    }
    const acks = [...connection.eventAcks].slice(0, 1_000);
    for (const [runId] of acks) connection.eventAcks.delete(runId);
    if (connection.eventAcks.size > 0) void this.#flushAcknowledgements(connection);
    // A lost acknowledgement costs a replay the Host deduplicates, nothing more.
    await connection.peer
      .send({
        ...connection.identity.fence,
        acks: acks.map(([runId, ack]) => ({
          runId,
          sessionBound: ack.sessionBound,
          throughOrdinal: ack.throughOrdinal,
        })),
        type: "host.executions.acked",
      })
      .catch(() => undefined);
  }

  /** Ends this connection's hold on a Run that is terminal or revoked. */
  #releaseRunBinding(connection: RunnerConnection, runId: RunId, bindingGeneration: number): void {
    if (connection.ownedRunBindings.get(runId)?.bindingGeneration === bindingGeneration)
      this.#releaseRun(connection, runId);
  }

  #forgetUnadmittedRun(
    connection: RunnerConnection,
    { runId, bindingGeneration }: NonNullable<PendingAck["runBinding"]>,
  ): void {
    if (connection.ownedRunBindings.get(runId)?.bindingGeneration !== bindingGeneration) return;
    connection.ownedRunIds.delete(runId);
    connection.ownedRunBindings.delete(runId);
    this.#deactivateRunCancellation(runId);
  }

  #releaseRun(connection: RunnerConnection, runId: RunId): void {
    const released = connection.ownedRunIds.delete(runId);
    connection.ownedRunBindings.delete(runId);
    connection.observedRunIds.delete(runId);
    this.#canceledRuns.delete(runId);
    if (released) this.#hooks.onRunDispatchAvailable?.();
  }
  disconnect(peer: RunnerPeer, restarting = false): void {
    const connection = this.#byPeer.get(peer.id);
    if (connection)
      void this.#disconnect(
        connection,
        new Error(restarting ? "The device is restarting." : "Runner disconnected"),
        restarting ? runnerRestartingCloseCode : 1001,
      );
  }
  close(): Promise<void> {
    if (this.#closePromise) return this.#closePromise;
    this.#closing = true;
    this.#asleep.clear();
    this.#agentsStopped.clear();
    this.#lifetime.abort(new Error("Runner registry is closing"));
    this.#closePromise = this.#close();
    return this.#closePromise;
  }
  async #close(): Promise<void> {
    await Promise.all(
      [...this.#byRunner.values()].map((connection) =>
        this.#disconnect(connection, new Error("Host is shutting down"), 1001),
      ),
    );
    while (this.#hookOperations.size > 0) {
      await Promise.allSettled(this.#hookOperations);
    }
    this.#canceledRuns.clear();
    this.#canceledTriggerOccurrences.clear();
  }
  async #disconnect(
    connection: RunnerConnection,
    error: Error,
    code = 1001,
    reason: RunnerDisconnectReason = code === runnerIdentityRevokedCloseCode ? "revoked" : "lost",
  ): Promise<void> {
    if (this.#byPeer.get(connection.peer.id) !== connection) return;
    if (connection.eventAckTimer) clearTimeout(connection.eventAckTimer);
    connection.eventAckTimer = undefined;
    connection.attached = false;
    // Recovery must follow execution ownership, not merely Runner process
    // identity. The same Runner boot may reconnect before this asynchronous
    // disconnect hook finishes and begin different work on its new socket.
    const scope: RunnerDisconnectScope = {
      reason: this.#closing ? "shutdown" : reason,
      runIds: [...new Set([...connection.ownedRunIds, ...connection.observedRunIds])],
      triggerOccurrenceIds: [
        ...new Set([
          ...connection.ownedTriggerOccurrenceIds,
          ...connection.observedTriggerOccurrenceIds,
        ]),
      ],
    };
    for (const runId of scope.runIds) this.#canceledRuns.delete(runId);
    for (const occurrenceId of scope.triggerOccurrenceIds) {
      this.#canceledTriggerOccurrences.delete(occurrenceId);
    }
    this.#byPeer.delete(connection.peer.id);
    if (connection.leaseTimer) clearTimeout(connection.leaseTimer);
    if (this.#byRunner.get(connection.identity.runnerId) === connection) {
      this.#byRunner.delete(connection.identity.runnerId);
      const now = this.#now();
      const graceMs = Math.max(this.#connectionLeaseMs + 30_000, 5 * 60_000);
      if (
        scope.reason === "lost" &&
        connection.sleepAnnouncedAtMs !== undefined &&
        now - connection.sleepAnnouncedAtMs <= graceMs
      ) {
        for (const [id, sleep] of this.#asleep)
          if (sleepExpired(sleep, now)) this.#asleep.delete(id);
        this.#asleep.set(connection.identity.runnerId, {
          generation: connection.identity.connectionGeneration,
          since: connection.sleepAnnouncedAtMs,
          wakeable: homeWakes(connection.identity.device?.platform ?? null),
          agents: connection.identity.modules.agents,
          confirmed: {
            bootId: connection.identity.bootId,
            catalogs: connection.catalogCache,
          },
        });
        if (this.#hooks.onSleepRecorded) {
          const asleepDate = new Date(connection.sleepAnnouncedAtMs);
          void this.#runHook(() => this.#hooks.onSleepRecorded?.(connection.identity, asleepDate));
        }
      }
      // The person's Stop outlives the connection: a Device Runner says it
      // just before it is stopped, and nothing but the person ends it.
      if (connection.agentsStoppedAtMs !== undefined && code !== runnerIdentityRevokedCloseCode)
        this.#agentsStopped.set(connection.identity.runnerId, {
          generation: connection.identity.connectionGeneration,
          since: connection.agentsStoppedAtMs,
        });
    }
    // An auxiliary stream exists only beside a live primary connection: its
    // whole authority is the fence the primary handed it.
    for (const stream of Array.from(connection.auxiliaryStreams.values())) {
      // Only a revocation is a revocation. A lease that expired closes 4003 and
      // is a disconnection like any other, so the sessions riding this stream
      // end saying the machine went away rather than that it was removed.
      this.#removeAuxiliary(
        stream,
        code === runnerIdentityRevokedCloseCode
          ? "revoked"
          : code === runnerRestartingCloseCode
            ? "device-restarting"
            : "primary-lost",
      );
      stream.peer.close(code, error.message);
    }
    connection.auxiliaryStreams.clear();
    connection.readiness.clear();
    for (const environmentId of connection.identity.environmentIds) {
      if (this.#byEnvironment.get(environmentId) === connection)
        this.#byEnvironment.delete(environmentId);
    }
    for (const waiter of connection.catalogSlotQueue.splice(0)) waiter.reject(error);
    connection.catalogSlotsActive = 0;
    connection.abandonedCatalogs.clear();
    connection.confirmedReconciliationFingerprint = undefined;
    connection.inFlightCatalogs.clear();
    connection.inFlightCatalogsByProfile.clear();
    for (const pending of connection.pendingAcks.values()) pending.reject(error);
    for (const pending of connection.pendingCatalogs.values()) pending.reject(error);
    for (const pending of connection.pendingHarnessAuthentications.values()) pending.reject(error);
    for (const pending of connection.pendingModelServers.values()) pending.reject(error);
    for (const pending of connection.pendingMcpServers.values()) pending.reject(error);
    for (const pending of connection.pendingVoice.values()) pending.reject(error);
    for (const pending of connection.pendingBackgroundText.values()) pending.reject(error);
    for (const pending of connection.pendingTriggerPrograms.values()) pending.reject(error);
    for (const pending of connection.pendingApps.values()) pending.reject(error);
    for (const pending of connection.pendingRunFiles.values()) pending.reject(error);
    for (const pending of connection.pendingHomeFiles.values()) pending.reject(error);
    for (const pending of connection.pendingTaskAnswers.values()) pending.reject(error);
    connection.pendingAcks.clear();
    connection.pendingCatalogs.clear();
    connection.pendingHarnessAuthentications.clear();
    connection.pendingModelServers.clear();
    connection.pendingMcpServers.clear();
    connection.pendingVoice.clear();
    connection.pendingBackgroundText.clear();
    connection.pendingTriggerPrograms.clear();
    connection.pendingApps.clear();
    for (const pending of connection.pendingAppSyncs.values()) pending.reject(error);
    connection.pendingAppSyncs.clear();
    connection.pendingRunFiles.clear();
    connection.pendingHomeFiles.clear();
    connection.pendingTaskAnswers.clear();
    connection.ownedRunIds.clear();
    connection.ownedRunBindings.clear();
    connection.ownedTriggerOccurrenceIds.clear();
    connection.observedRunIds.clear();
    connection.observedTriggerOccurrenceIds.clear();
    connection.machine = undefined;
    connection.workspaceDisk = undefined;
    connection.peer.close(code, error.message);
    connection.disconnected.controller.abort(new Error("App connection was lost"));
    connection.disconnected.resolve();
    if (this.#hooks.onDisconnect) {
      await this.#runHook(() => this.#recoverDisconnect(connection.identity, scope));
    }
  }
  async #recoverDisconnect(identity: RunnerIdentity, scope: RunnerDisconnectScope): Promise<void> {
    let retryMs = 250;
    for (;;) {
      try {
        // Once recovery has crossed into its owner, shutdown must drain it.
        // Aborting only this wait would leave the hook running after the
        // database and the rest of the Host lifetime have been destroyed.
        await this.#hooks.onDisconnect?.(identity, scope);
        return;
      } catch {
        // The durable Run rows are the restart recovery ledger. While this Host
        // remains alive, retain the exact connection scope and retry instead of
        // turning a transient database outage into permanently active work.
        if (this.#closing) return;
        await withAbort(delay(retryMs), this.#lifetime.signal).catch(() => undefined);
        if (this.#closing) return;
        retryMs = Math.min(retryMs * 2, 1_000);
      }
    }
  }
  /**
   * Records a sleep announcement, or its clearing, on the connection's message lane: the next
   * message is handled only after it, so two records of one connection land in the order they
   * were decided. Best effort, as the in-memory state stays the live answer.
   */
  async #recordSleep(connection: RunnerConnection, asleepSince: Date | null): Promise<void> {
    if (!this.#hooks.onSleepRecorded) return;
    await this.#runHook(() =>
      this.#hooks.onSleepRecorded?.(connection.identity, asleepSince),
    ).catch(() => undefined);
  }
  #runHook<T>(invoke: () => Promise<T> | T): Promise<T> {
    const operation = Promise.resolve().then(invoke);
    this.#hookOperations.add(operation);
    void operation.finally(() => this.#hookOperations.delete(operation)).catch(() => undefined);
    return operation;
  }

  /**
   * Heartbeat timestamps must advance. A replayed heartbeat would otherwise
   * extend a lease on behalf of a Runner that has stopped answering.
   */
  #renewLease(connection: RunnerConnection, sentAt: string): void {
    const now = this.#now();
    const sent = Date.parse(sentAt);
    if (
      !Number.isFinite(sent) ||
      sent < connection.authenticatedAt - maximumHeartbeatClockSkewMs ||
      sent > now + maximumHeartbeatClockSkewMs ||
      (connection.lastHeartbeatSentAt !== undefined && sent <= connection.lastHeartbeatSentAt)
    ) {
      throw new OpensteerError({
        code: "bad_request",
        message: "Runner heartbeat timestamp is invalid",
      });
    }
    connection.lastHeartbeatSentAt = sent;
    connection.leaseExpiresAt = Math.max(
      now + this.#connectionLeaseMs,
      connection.leaseExpiresAt + 1,
    );
    if (connection.leaseTimer) clearTimeout(connection.leaseTimer);
    connection.leaseTimer = this.#leaseTimer(connection);
  }
  #assertOpen(): void {
    if (this.#closing) {
      throw new OpensteerError({
        code: "conflict",
        message: "Runner registry is closed",
      });
    }
  }
  #releaseCancellation(
    command: RunnerCommand,
    runCancellation:
      | {
          active: boolean;
          pendingInterrupts: number;
          threadId: string;
        }
      | undefined,
    triggerCancellation:
      | {
          active: boolean;
          pendingInterrupts: number;
        }
      | undefined,
  ): void {
    if (command.type === "run.interrupt" && runCancellation) {
      if (this.#canceledRuns.get(command.runId) !== runCancellation) return;
      runCancellation.pendingInterrupts -= 1;
      if (runCancellation.pendingInterrupts === 0 && !runCancellation.active) {
        this.#canceledRuns.delete(command.runId);
      }
    } else if (command.type === "trigger.interrupt" && triggerCancellation) {
      if (this.#canceledTriggerOccurrences.get(command.occurrenceId) !== triggerCancellation)
        return;
      triggerCancellation.pendingInterrupts -= 1;
      if (triggerCancellation.pendingInterrupts === 0 && !triggerCancellation.active) {
        this.#canceledTriggerOccurrences.delete(command.occurrenceId);
      }
    }
  }
  #deactivateRunCancellation(runId: RunId): void {
    const cancellation = this.#canceledRuns.get(runId);
    if (!cancellation) return;
    cancellation.active = false;
    if (cancellation.pendingInterrupts === 0) this.#canceledRuns.delete(runId);
  }
  #deactivateTriggerCancellation(occurrenceId: TriggerOccurrenceId): void {
    const cancellation = this.#canceledTriggerOccurrences.get(occurrenceId);
    if (!cancellation) return;
    cancellation.active = false;
    if (cancellation.pendingInterrupts === 0) {
      this.#canceledTriggerOccurrences.delete(occurrenceId);
    }
  }
}

function reportsDeviceFacts({ capabilities }: RunnerIdentity): boolean {
  return (
    capabilities.includes(runnerDeviceFactsCapability) ||
    capabilities.includes(releasedRunnerDeviceFactsCapability)
  );
}

/**
 * A released `runner-device-facts-v1` Runner combined Opensteer's and Apple Data's Full Disk
 * Access into `full-disk-access`, so its reports must not satisfy Opensteer's own permission.
 */
function stripAmbiguousFullDiskAccess(facts: DeviceFacts): DeviceFacts {
  if (facts.permissions["full-disk-access"] === undefined) return facts;
  const { "full-disk-access": _ambiguous, ...permissions } = facts.permissions;
  return { ...facts, permissions };
}
function wrongTaskAnswer() {
  return new OpensteerError({
    code: "conflict",
    message: "That device answered another question",
  });
}

function connectionFenceOf(message: RunnerOperationalMessage): RunnerConnectionFence {
  return "fence" in message ? message.fence : message;
}
function auxiliarySnapshot(stream: AuxiliaryStream): RunnerAuxiliaryStream {
  return {
    auxiliaryStreamId: stream.auxiliaryStreamId,
    fence: stream.fence,
    identity: stream.identity,
    streamLeaseExpiresAt: new Date(stream.leaseExpiresAt).toISOString(),
  };
}

/** A file call's own deadline, plus time for its answer to arrive. */
const runFileRequestTimeoutMs = computerAppMaxTimeoutMs + 5_000;
function deferred<T>(): {
  readonly promise: Promise<T>;
  readonly resolve: (value: T | PromiseLike<T>) => void;
  readonly reject: (error: unknown) => void;
} {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  // It can fail before anybody waits for it, such as when the computer goes away during the send.
  promise.catch(() => undefined);
  return {
    promise,
    reject,
    resolve,
  };
}
async function withDeadline<T>(
  promise: Promise<T>,
  timeoutMs: number,
  signal: AbortSignal,
  message: string,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      withAbort(promise, signal),
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new OpensteerError({
                code: "timeout",
                message,
                retryable: true,
              }),
            ),
          timeoutMs,
        );
        timer.unref();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
interface InFlightCatalog {
  readonly attempt: Promise<readonly HarnessInstanceCatalog[]>;
  readonly harnesses: ReadonlySet<HarnessInstanceId>;
  waiters: number;
  abandon(): void;
  promote(): void;
}

/**
 * Waits for a shared catalog request; the last live waiter to give up abandons
 * it synchronously on abort so a cancelled waiter never lets a newly granted
 * wire slot dispatch to the Runner while other live waiters stay unaffected.
 */
async function awaitCatalog(
  entry: InFlightCatalog,
  signal: AbortSignal,
): Promise<readonly HarnessInstanceCatalog[]> {
  signal.throwIfAborted();
  entry.waiters += 1;
  let counted = true;
  const releaseWaiter = () => {
    if (!counted) return;
    counted = false;
    if (--entry.waiters === 0) entry.abandon();
  };
  signal.addEventListener("abort", releaseWaiter, { once: true });
  try {
    return await withAbort(entry.attempt, signal);
  } finally {
    signal.removeEventListener("abort", releaseWaiter);
    releaseWaiter();
  }
}

function withAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error("Aborted"));
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason ?? new Error("Aborted"));
    signal.addEventListener("abort", abort, {
      once: true,
    });
    void promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

/**
 * Identifies one catalog question by the set it asks about — never by who is
 * asking or with what authority, so a reconciliation's answer is reusable by
 * the read-only inspections that follow it.
 */
function catalogFingerprint(harnesses: HarnessCatalogRequestDefinitions): string {
  return canonicalJson(harnesses);
}
const runnerEventRefusalCodes: ReadonlySet<OpensteerError["code"]> = new Set([
  "bad_request",
  "conflict",
  "forbidden",
  "not_found",
  "unauthorized",
  "folder_unavailable",
]);

/**
 * Whether the Host rejected an event for what it says, as opposed to failing
 * to decide. A malformed payload is a refusal; a retryable error, an outage or
 * an unknown commit outcome never is.
 */
export function isRunnerEventRefusal(error: unknown): error is OpensteerError | Error {
  // Frames are parsed before they reach the store, so a validation failure
  // here is the store refusing a value derived from this event.
  if (error instanceof Error && error.name === "ZodError") return true;
  return (
    error instanceof OpensteerError && !error.retryable && runnerEventRefusalCodes.has(error.code)
  );
}
