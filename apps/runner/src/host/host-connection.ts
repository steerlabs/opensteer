import { readMachineBootId, type ExecutionContainment } from "../runtime/execution-containment.js";
import { AppServerError } from "../apps/app-server-manager.js";
import { harnessMinimumVersion } from "@opensteer/core";
import { meetsMinimumVersion } from "@opensteer/harness";
import { constants } from "node:fs";
import net, { type Socket } from "node:net";
import { isDeepStrictEqual } from "node:util";
import { ChangedReports } from "./changed-reports.js";
import { open } from "node:fs/promises";
import { basename, join } from "node:path";
import { setTimeout as waitForAgentHome } from "node:timers/promises";
import { noFollowFlag } from "@opensteer/shared/privateFiles";
import { watchAgentHomeInstructions } from "../folders/agent-instructions-report.js";
import { RunFiles, RunFileError, type RunFilePort } from "../attachments/run-files.js";
import {
  HomeFilesError,
  HomeFilesHandler,
  createHttpHomeFilesTransferClient,
  type HomeFilesTransferClient,
} from "../folders/home-files.js";
import { applyAgentHomeHandover } from "../folders/agent-home-handover.js";
import type {
  AgentHomeHandoverOffer,
  HostHomeFileRequest,
  HostOutputImageUpload,
  HostRunFileRequest,
  RunnerAgentInstructionsReport,
} from "@opensteer/protocol";
import {
  CorrelationIdSchema,
  HomeFileOutputImageExtensionSchema,
  agentHomeFilesCapability,
  interfaceUpdateCapability,
  interfaceUpdateTimeoutMs,
  agentHomeHandoverPath,
  agentHomeCopyCapability,
  agentHomeTransferCapability,
  agentHomeTreeContentType,
  automaticEngineUpdatesCapability,
  keptServicesCapability,
  leftWorkCapability,
  taskFilesCapability,
  filePiecesCapability,
  replyFoldersCapability,
  fileSearchCapability,
  homeFilesOutputImageMaxBytes,
  hostInternalRoutePaths,
  pluginServersCapability,
  pluginSyncCapability,
  runFileTransferProofPayload,
  runnerDeviceFactsCapability,
  runnerPlannedStopCapability,
  keyRenewalCapability,
  runnerUpdateStopCapability,
  runnerPowerStateCapability,
  triggerStopGenerationCapability,
  attemptStopStateCapability,
  runnerAgentStopCapability,
  agentSessionGuardsCapability,
  appServerPreparedStartTimeoutMs,
  threadFoldersCapability,
  machineAccessAsleepCapability,
  runnerRestartingCloseCode,
  sameRunnerConnectionFence,
  computerAppMaxTimeoutMs,
  type HostPluginsSync,
} from "@opensteer/protocol";
import { PreviewOffline } from "../apps/task-preview.js";
import { openAppTunnel } from "../apps/app-tunnel.js";
import type { HostAppRequest, HostAppsSync } from "@opensteer/protocol";
import { agentHomeUnpreparedMessage } from "@opensteer/protocol/desktop";
import type { AppServerState } from "../apps/app-server-manager.js";
import type { RunnerConfig } from "@opensteer/config";
import type {
  ComputerFolder,
  DeviceFacts,
  DevicePermissionsMap,
  EnvironmentId,
  HarnessId,
  HarnessInstanceId,
  RunId,
  RunnerCapability,
  ToolOutputImage,
} from "@opensteer/core";
import {
  deviceFactsChanged,
  macPluginAppsCapability,
  mergeDeviceFacts,
  sameStringSet,
} from "@opensteer/core";
import {
  HostToRunnerMessageSchema,
  RunnerAuxiliaryRequestIdSchema,
  RunnerOperationalMessageSchema,
  RunnerToHostMessageSchema,
  RunnerWireProofSchema,
  parseJsonFrame,
  runnerEnvironmentIds,
  serializeJsonFrame,
  type HarnessInstanceCatalog,
  type HostToRunnerMessage,
  type RunnerAgentsModule,
  type RunnerAuxiliaryModule,
  runEventsCapability,
  runEventsUpdateReason,
  runEventsVersion,
  runRetryCapability,
  messagePhaseCapability,
  liveReadersCapability,
  runWorkingCapability,
  codeSkillCapability,
  managerSkillCapability,
  taskTitleCapability,
  runPlacementCapability,
  workspaceDiskCapability,
  type RunnerChallenge,
  type RunnerCommand,
  type RunnerConnectionFence,
  type RunnerDescriptor,
  type RunnerEnrollmentCredential,
  type RunnerHarnessDriver,
  type RunnerIntegrationsModule,
  type RunnerMachineFacts,
  type RunnerOperationalReport,
  type RunnerToHostMessage,
} from "@opensteer/protocol";
import {
  BrowserModuleRelay,
  FencedInboundDispatcher,
  LocalBrowserRuntimeBridge,
  MediaUplink,
  createHostTransport,
  keepRuntimeMediaPipe,
  RunnerConnectionFenceLedger,
  moduleReadiness,
  openRunnerAuxiliaryStream,
  runnerEnrollmentCredential,
  runnerIdentityProof,
  type FileRunnerIdentityStore,
  type HostTransport,
  type MediaMessagePort,
  type RunnerIdentity,
  type RunnerModuleStream,
} from "@opensteer/runner-client";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { randomUUID, sign } from "node:crypto";
import WebSocket, { type RawData } from "ws";
import { ComputerAppModuleHandler } from "../computer-apps/module-handler.js";
import { descriptorSignature, type PreparedIntegrationsModule } from "../computer-apps/prepare.js";
import type { PreparedMessagingModule } from "../messaging/prepare.js";
import { BoundedRunnerInbox } from "../runtime/bounded-inbox.js";
import {
  RunnerRuntime,
  errorCatalog,
  type HarnessDriverAvailability,
  type ProxyTokenRenewalResult,
  type ProxyTokenRenewalTarget,
  type RefreshedRunCredentials,
  type RunnerMessageSink,
} from "../runtime/runtime.js";
import { probeFullDiskAccess } from "../shell/full-disk-access.js";
import type { PreparedShellModule } from "../shell/shell-host-key.js";
import { ShellModuleHandler } from "../shell/shell-module-handler.js";
import type { PluginSyncPort } from "../skills/plugin-sync.js";
import { MachineFactsSampler, type MachineFactsSource } from "../machine-facts.js";

/** Maximum inbound Host->Runner control WebSocket frame size; accommodates worst-case JSON-escaped trigger.execute (AA14.6). */
export const runnerControlMaxFrameBytes = 4 * 1024 * 1024;
const maximumFrameBytes = runnerControlMaxFrameBytes;
const maximumOutboundFrameBytes = 1024 * 1024;
const maximumQueuedInboundBytes = 4 * maximumFrameBytes;
const maximumQueuedInboundItems = 64;
/** The largest message the Home sends the browser module: an agent's CDP command included. */
const maxBrowserModuleMessageBytes = 8 * 1024 * 1024 + 16 * 1024;
const maximumBufferedOutboundBytes = 8 * 1024 * 1024;
const handshakeTimeoutMs = 15_000;
/** How long after a wake a connection that does not come up is tried anew instead of waited for. */
const wokenMs = 10_000;
const wokenAttemptMs = 2_000;
const knockMs = 200;
/**
 * How long a stopping Runner stays connected for the Home to record that the
 * stop was planned. Work stops meanwhile; the Home answers in milliseconds, and
 * one that does not delays the disconnect by at most this long.
 */
const stoppingRecordTimeoutMs = 750;
const wakeProbeTimeoutMs = 2_500;
const connectionOperationStopWaitMs = 2_000;
const maximumReconnectDelayMs = 30_000;
/**
 * A Runner holding Runs has only their leases to get back to the Host in, so
 * it retries within a few seconds: a Host restart then costs them nothing, at
 * the price of more attempts against a Host that is down.
 */
const reconnectDelayHoldingRunsMs = 5_000;
// A Runner that cannot enroll is waiting on a human, not on the network.
const unenrollableReconnectDelayMs = 120_000;
/**
 * The Host's close code for an identity that no longer belongs to the
 * Deployment. It is deliberately not 4003: that code carries lease expiry and
 * every other authentication refusal — including the Personal "remote access is
 * off" one — each of which is a Runner that should keep trying.
 */
const revokedIdentityCloseCode = 4010;

/** How long a refusal waits for the close code that classifies it. */
const refusalCloseWaitMs = 3_000;

/** The one refusal that ends this Runner rather than delaying it. */
class RunnerIdentityRevokedError extends Error {
  constructor() {
    super("The Host revoked this Runner's identity");
    this.name = "RunnerIdentityRevokedError";
  }
}

/** The Host said no while connecting. Whether that is final is in the close. */
class HostRefusedError extends Error {
  readonly reason: string | undefined;
  /** Refused for its saved identity alone, with no credential in hand to join anew with. */
  readonly unrecognized: boolean;
  constructor(message: string, reason: string | undefined, unrecognized: boolean) {
    super(message);
    this.name = "HostRefusedError";
    this.reason = reason;
    this.unrecognized = unrecognized;
  }
}

/** The Host's one refusal for an identity it can't confirm: unknown to it, or wrongly signed. */
const authenticationFailedMessage = "Runner authentication failed";
/** One such refusal can be a proof that came too late. This many in a row are the Host's answer. */
const refusalsUntilNotRecognized = 3;

/** Opensteer was restored from a backup: its owner signs in on this computer again first. */
const signInRequiredReason = "runner-sign-in-required";

interface InboundFrame {
  readonly buffer: Buffer;
  readonly isBinary: boolean;
}

type RunnerReportSink = Omit<RunnerMessageSink, "send"> & {
  send(message: RunnerOperationalReport): Promise<void>;
  abort?: (reason: string) => void;
  close?: () => void;
};

type PostAuthenticationHostMessage = Exclude<
  HostToRunnerMessage,
  { readonly type: "host.challenge" | "host.error" }
>;

/**
 * What one auxiliary module does with its own stream.
 *
 * Everything else about opening a module stream — the ticket request, the key
 * proof, the readiness report, the heartbeat, the teardown — is identical for
 * every module and lives in `#openModule`.
 */
interface RunnerModuleHandler {
  readonly maxPayloadBytes: number;
  busy?(): boolean;
  endForUpdate?(): Promise<void>;
  /** Kept for 0.1.808: what this connection's Home advertised in its challenge. */
  hostChallenge?(challenge: { readonly mcpClosedConfirmed: boolean }): void;
  attach(stream: RunnerModuleStream): Promise<void> | void;
  detach(): Promise<void> | void;
  handleFrame(frame: Buffer, isBinary: boolean): Promise<void>;
}

function computerAppModuleHandler(
  integrations: PreparedIntegrationsModule,
  logger: RunnerLogger,
  config: Pick<RunnerConfig, "hostUrl" | "mode">,
  hostTransport: HostTransport,
  port?: RunFilePort,
  stopped = false,
): RunnerModuleHandler & { readonly mediaUplink: MediaUplink | undefined } {
  const transport = {
    hostOrigin: config.hostUrl,
    mode: config.mode,
  };
  // Mac window pictures ride the integrations module's own uplink, independent of the browser's.
  const mediaUplink = integrations.computerUse
    ? new MediaUplink({
        transport,
        requestTicket: async () => await handler.requestMediaUplinkTicket(),
        onLog: (event, fields) => logger.info(event, fields),
      })
    : undefined;
  const handler: ComputerAppModuleHandler = new ComputerAppModuleHandler({
    ...(mediaUplink ? { mediaUplink } : {}),
    stopped,
    ...(integrations.files
      ? {
          files: new RunFiles({
            ...integrations.files,
            ...(port ? { port } : {}),
            hostTransport,
          }),
        }
      : {}),
    ...(integrations.computerUse ? { computerUse: integrations.computerUse } : {}),
    ...(integrations.windowVideo ? { windowVideo: integrations.windowVideo } : {}),
    ...(integrations.phoneScreens ? { phoneScreens: integrations.phoneScreens } : {}),
    hostTransport,
    localMcp: integrations.localMcp,
    logger,
    providers: integrations.providers,
  });
  return {
    mediaUplink,
    attach: (stream) => handler.attach(stream),
    detach: () => handler.detach(),
    handleFrame: (frame, isBinary) => handler.handleFrame(frame, isBinary),
    hostChallenge: ({ mcpClosedConfirmed }) => handler.hostReadsMcpConfirmed(mcpClosedConfirmed),
    maxPayloadBytes: handler.maxPayloadBytes,
    busy: () => handler.busy,
  };
}

/** The largest messaging frame: a delivery's content, or a Mac's few connections. */
const messagingMaxPayloadBytes = 4 * 1_024 * 1_024;

function messagingModuleHandler(messaging: PreparedMessagingModule): RunnerModuleHandler {
  return {
    // Awaited, so what the Host says right after its welcome (which accounts this Mac holds, that
    // a reply waits) finds the module attached. A failure ends the stream, which is opened again.
    attach: async (stream) => await messaging.module.attach(stream),
    detach: async () => await messaging.module.detach(),
    handleFrame: async (frame, isBinary) => await messaging.module.handleFrame(frame, isBinary),
    maxPayloadBytes: messagingMaxPayloadBytes,
  };
}

interface OpenedRunnerModule {
  /** Resolves when this stream has ended, whatever ended it. */
  readonly closed: Promise<void>;
  readonly module: RunnerAuxiliaryModule;
  close(): Promise<void>;
  heartbeat(): Promise<void>;
}

export interface RunnerLogger {
  info(message: string, details?: Readonly<Record<string, unknown>>): void;
  error(message: string, details?: Readonly<Record<string, unknown>>): void;
}

/** Execution dependencies exist only when this Runner advertises agents. */
export interface RunnerAgentsConnection {
  readonly runFileOptions?: { readonly dataDirectory: string; readonly helperBinary: string };
  readonly earlierBootsContained?: boolean;
  readonly runtime: RunnerRuntime;
}

export interface ReconnectingHostConnectionOptions {
  readonly executionClock?: Pick<import("@opensteer/shared/clock").Clock, "now">;
  /** Present exactly when this Runner advertises the agents module. */
  readonly agents?: RunnerAgentsConnection;
  readonly browserBridge?: RunnerConfig["browserBridge"];
  readonly bootId: RunnerDescriptor["bootId"];
  /** Stable OS boot identity override for tests; defaults to the host's OS boot ID. */
  readonly machineBootId?: string | null;
  readonly config: RunnerConfig;
  readonly hostTransport?: HostTransport;
  readonly pluginSync?: PluginSyncPort;
  readonly onPluginsSync?: (message: HostPluginsSync) => void;
  /** The computer this Runner runs on, read once at start. */
  readonly device?: RunnerDescriptor["device"];
  /** How this Mac's Full Disk Access is read, replaced by tests. */
  readonly probeFullDiskAccess?: typeof probeFullDiskAccess;
  readonly identity: RunnerIdentity;
  readonly integrationsModule?: PreparedIntegrationsModule;
  readonly messagingModule?: PreparedMessagingModule;
  readonly identityStore: Pick<FileRunnerIdentityStore, "acceptHostConnection">;
  readonly logger: RunnerLogger;
  /** The live memory, CPU and power facts each heartbeat carries; this computer's by default. */
  readonly machineFacts?: MachineFactsSource;
  readonly onConnected?: (identity: {
    readonly environmentId: RunnerIdentity["environmentId"];
    readonly runnerId: RunnerIdentity["runnerId"];
  }) => Promise<void> | void;
  readonly onDisconnected?: () => Promise<void> | void;
  /** Called once, instead of reconnecting, when the Host revokes this identity. */
  readonly onRevoked?: () => Promise<void> | void;
  /**
   * Called on each refusal that waits for this computer's owner to sign in on it again (after a
   * restore). The Runner keeps trying; it is let in once a session is bound with its key.
   */
  readonly onSignInRequired?: () => Promise<void> | void;
  /**
   * Called while the Host keeps refusing this saved identity without a reason, as one restored from
   * a copy older than this computer does. That is no word of a removal (`onRevoked`): the Runner
   * keeps trying, and only an enrollment can join it again.
   */
  readonly onNotRecognized?: () => Promise<void> | void;
  readonly browserExit?: {
    control: (control: import("@opensteer/protocol").ExitControl) => void;
    listen: (
      send: ((report: import("@opensteer/protocol").ExitReport) => void) | undefined,
    ) => void;
  };
  /** Host OS platform override for tests; defaults to `process.platform`. */
  readonly platform?: NodeJS.Platform;
  readonly runtimeVersion: string;
  readonly shellModule?: PreparedShellModule;
  /**
   * The person's Stop for agent work on this computer. When given, this Runner
   * tells a Home that accepts it when agents are stopped and when they resume,
   * and its shell module refuses and ends agent shells while stopped.
   */
  readonly agentsStoppedSince?: string | null;
  readonly containment?: ExecutionContainment;
  readonly updateHeld?: () => boolean;
  /** This computer is held to put it to sleep once it is idle, and its Home can wake it again. */
  readonly sleepsWhenIdle?: boolean;
  /** How long a wake probe waits for any Host frame before replacing a silent socket. */
  readonly wakeProbeTimeoutMs?: number;
}

export class ReconnectingHostConnection {
  readonly #agents: RunnerAgentsConnection | undefined;
  readonly #browserBridge: RunnerConfig["browserBridge"];
  readonly #bootId: RunnerDescriptor["bootId"];
  readonly #machineBootId: string | undefined;
  readonly #config: Omit<RunnerConfig, "enrollmentToken">;
  readonly #hostTransport: HostTransport;
  readonly #pluginSync: PluginSyncPort | undefined;
  readonly #onPluginsSync: ((message: HostPluginsSync) => void) | undefined;
  readonly #device: RunnerDescriptor["device"];
  readonly #platform: NodeJS.Platform;
  readonly #probeFullDiskAccess: typeof probeFullDiskAccess;
  readonly #identityStore: ReconnectingHostConnectionOptions["identityStore"];
  readonly #computerUse: PreparedIntegrationsModule["computerUse"];
  readonly #computerUseOnMac: boolean;
  readonly #integrationsModule: PreparedIntegrationsModule | undefined;
  /**
   * Provider work belongs to the Runner process, not one Host connection.
   * Keeping this handler across reconnects preserves its concurrency accounting
   * until provider promises actually settle, including providers that ignore an
   * abort when their old stream is detached.
   */
  readonly #integrationsHandler: ReturnType<typeof computerAppModuleHandler> | undefined;
  readonly #messagingDescriptor: PreparedMessagingModule["descriptor"] | undefined;
  readonly #messagingHandler: RunnerModuleHandler | undefined;
  readonly #logger: RunnerLogger;
  readonly #machineFacts: MachineFactsSource;
  readonly #onConnected: ReconnectingHostConnectionOptions["onConnected"];
  readonly #onDisconnected: ReconnectingHostConnectionOptions["onDisconnected"];
  readonly #onRevoked: ReconnectingHostConnectionOptions["onRevoked"];
  readonly #onSignInRequired: ReconnectingHostConnectionOptions["onSignInRequired"];
  readonly #onNotRecognized: ReconnectingHostConnectionOptions["onNotRecognized"];
  readonly #browserExit: ReconnectingHostConnectionOptions["browserExit"];
  #lastReportedDeviceFacts: DeviceFacts | undefined;
  readonly #runtimeVersion: string;
  readonly #shellModule: ReconnectingHostConnectionOptions["shellModule"];
  readonly #wakeProbeTimeoutMs: number;
  /**
   * The fence the Host handed this connection. Every frame repeats it, so the
   * Runner keeps exactly one copy rather than reconstructing it per message.
   */
  readonly #fence: RunnerConnectionFenceLedger;
  /** Modules already reported as unheartbeatable, so the timer says it once. */
  readonly #silencedModules = new WeakSet<OpenedRunnerModule>();
  /** Module tickets this connection has asked for and not yet been handed. */
  readonly #ticketWaiters = new Map<
    string,
    {
      readonly module: RunnerAuxiliaryModule;
      readonly reject: (error: Error) => void;
      readonly resolve: (ticket: string) => void;
    }
  >();
  /** Credential refreshes this connection has asked for and not yet been answered. */
  readonly #credentialWaiters = new Map<
    string,
    (credentials: RefreshedRunCredentials | undefined) => void
  >();
  /** The planned stop this Runner announced and the Home has not yet recorded. */
  readonly #stoppingWaiters = new Map<string, () => void>();
  /** On-demand proxy token renewals this connection has asked for and not yet been answered. */
  readonly #proxyTokenWaiters = new Map<
    string,
    (result: ProxyTokenRenewalResult | undefined) => void
  >();
  #enrollmentCredential: RunnerEnrollmentCredential | undefined;
  #identity: RunnerIdentity;
  /** Set after the Host rejects this Runner's persisted key; see `#proof`. */
  #reenroll = false;
  #socket: WebSocket | undefined;
  #authenticatedSocket: WebSocket | undefined;
  /** Authenticated sink for the active primary socket, so power and stop notices send fenced frames once. */
  #activeSink:
    | {
        readonly acceptsPlannedStop: boolean;
        readonly acceptsUpdateStop: boolean;
        readonly acceptsPowerState: boolean;
        readonly sink: CausallyOrderedRunnerSink;
        readonly socket: WebSocket;
        sleepingSent: boolean;
        stoppingSent: boolean;
      }
    | undefined;
  readonly #agentsStoppedSince: string | null | undefined;
  readonly #containment: ExecutionContainment | undefined;
  readonly #updateHeld: () => boolean;
  readonly #sleepsWhenIdle: boolean;
  #moduleWork = 0;
  #updateModules: readonly RunnerModuleHandler[] = [];
  /** The socket the Home accepted agent-stop notices on, and how to stop telling it. */
  /** The last agent-stop notice sent, settled whether or not it reached the Home. */
  /** What the current socket advertised at handshake. */
  #advertisedCapabilities:
    | {
        drivers: readonly HarnessDriverAvailability[];
        readonly supportsHarnessDriverUpdates: boolean;
        readonly socket: WebSocket;
        readonly supportsHarnessCatalogReconciled: boolean;
      }
    | undefined;
  /** The integrations descriptor the current socket's hello advertised; see `recheckIntegrations`. */
  #advertisedIntegrations: { readonly signature: string; readonly socket: WebSocket } | undefined;
  #integrationsRecheckTimer: ReturnType<typeof setTimeout> | undefined;
  /** The work this socket is serving, so a recheck can see whether any is still queued. */
  #work: { readonly socket: WebSocket; readonly work: RunnerWorkSession } | undefined;
  /** This Runner hung up itself to say hello again, which is not a failure. */
  #reconnectForCapabilities = false;
  /** A wake calls for an immediate reconnect if this connection attempt ends. */
  #wakeReconnect = false;
  #reconnectSleep: AbortController | undefined;
  /** Until it ends the computer sleeps, or is about to, and nothing connects. */
  #asleep: AbortController | undefined;
  #wokenUntil = 0;
  #wakeRefusalDelayMs = knockMs;
  /** Ends the knocking for the Home when the computer sleeps again. */
  #knocking: AbortController | undefined;
  #wakeActiveConnection: (() => void) | undefined;
  #capabilityRecheckTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(options: ReconnectingHostConnectionOptions) {
    this.#fence = new RunnerConnectionFenceLedger(
      options.executionClock ? { now: options.executionClock.now } : {},
    );
    this.#agents = options.agents;
    this.#agents?.runtime.onEnginesChanged(() => this.recheckEngines());
    this.#agentsStoppedSince = options.agentsStoppedSince;
    this.#browserBridge = options.browserBridge;
    this.#bootId = options.bootId;
    this.#machineBootId =
      options.machineBootId === null
        ? undefined
        : (options.machineBootId ?? readMachineBootId(options.platform ?? process.platform));
    const { enrollmentToken, ...config } = options.config;
    this.#config = config;
    this.#hostTransport =
      options.hostTransport ??
      createHostTransport({ hostOrigin: config.hostUrl, mode: config.mode });
    this.#pluginSync = options.pluginSync;
    this.#onPluginsSync = options.onPluginsSync;
    this.#device = options.device;
    this.#platform = options.platform ?? process.platform;
    this.#enrollmentCredential = runnerEnrollmentCredential(enrollmentToken);
    this.#probeFullDiskAccess = options.probeFullDiskAccess ?? probeFullDiskAccess;
    this.#identity = options.identity;
    this.#identityStore = options.identityStore;
    this.#logger = options.logger;
    this.#machineFacts =
      options.machineFacts ?? new MachineFactsSampler({ platform: this.#platform });
    this.#integrationsModule = options.integrationsModule;
    options.integrationsModule?.onDescriptorChanged?.(() => this.recheckIntegrations());
    this.#computerUse = options.integrationsModule?.computerUse;
    this.#computerUseOnMac = options.integrationsModule?.descriptor.platform === "darwin";
    this.#integrationsHandler = options.integrationsModule
      ? computerAppModuleHandler(
          options.integrationsModule,
          this.#logger,
          this.#config,
          this.#hostTransport,
          options.agents?.runtime,
          this.#agentsStoppedSince != null,
        )
      : undefined;
    this.#messagingDescriptor = options.messagingModule?.descriptor;
    this.#messagingHandler = options.messagingModule
      ? messagingModuleHandler(options.messagingModule)
      : undefined;
    this.#onConnected = options.onConnected;
    this.#onDisconnected = options.onDisconnected;
    this.#onRevoked = options.onRevoked;
    this.#onSignInRequired = options.onSignInRequired;
    this.#onNotRecognized = options.onNotRecognized;
    this.#browserExit = options.browserExit;
    this.#runtimeVersion = options.runtimeVersion;
    this.#shellModule = options.shellModule;
    this.#wakeProbeTimeoutMs = options.wakeProbeTimeoutMs ?? wakeProbeTimeoutMs;
    this.#containment = options.containment;
    this.#updateHeld = options.updateHeld ?? (() => false);
    this.#sleepsWhenIdle = options.sleepsWhenIdle === true;
    if (
      !options.agents &&
      !options.browserBridge &&
      !options.shellModule &&
      !options.integrationsModule &&
      !options.messagingModule
    ) {
      throw new Error("A Runner must offer at least one module");
    }
    this.#mediaUplink = new MediaUplink({
      transport: {
        hostOrigin: this.#config.hostUrl,
        mode: this.#config.mode,
      },
      requestTicket: async () => {
        await this.#activeBrowserRelay?.requestMediaUplinkTicket();
      },
      onLog: (event, fields) => this.#logger.info(event, fields),
    });
  }

  canPlanStop(): boolean {
    const active = this.#activeSink;
    return (
      !!active?.acceptsPlannedStop &&
      active.socket === this.#socket &&
      active.socket.readyState === WebSocket.OPEN &&
      !active.stoppingSent
    );
  }

  idleForUpdate(allowBackground: "none" | "quiet" | "any" = "none"): boolean {
    const serving = this.#work;
    const localIdle = () =>
      this.#moduleWork === 0 &&
      !this.#updateModules.some((module) => module.busy?.()) &&
      (this.#agents?.runtime.idleForUpdate(allowBackground) ?? true);
    const socket = this.#socket;
    if (socket?.readyState !== WebSocket.OPEN && socket?.readyState !== WebSocket.CONNECTING) {
      // Disconnected, as when its Home refuses this version: the Home hands it no work, and the
      // update hold refuses any once it reconnects, so only work still running here matters.
      // This is how a computer installs the update that lets it back in.
      return (
        (!serving ||
          (serving.work.idle() &&
            Object.values(serving.work.activity()).every((ids) => ids.length === 0))) &&
        localIdle()
      );
    }
    if (!serving || serving.socket !== socket || socket.readyState !== WebSocket.OPEN) return false;
    const { work } = serving;
    return (
      work.idle() && Object.values(work.activity()).every((ids) => ids.length === 0) && localIdle()
    );
  }

  async run(signal: AbortSignal): Promise<void> {
    let failures = 0;
    let reportedUnenrollable = false;
    let unrecognized = 0;
    while (!signal.aborted) {
      if (this.#asleep) {
        // The timer only keeps the process alive.
        await waitForRunnerReconnect(2 ** 31 - 1, AbortSignal.any([signal, this.#asleep.signal]));
        continue;
      }
      const session: { servedMs?: number; retryLater?: boolean } = {};
      try {
        await this.#connectOnce(signal, session);
        failures = 0;
        unrecognized = 0;
        reportedUnenrollable = false;
      } catch (error) {
        if (signal.aborted) break;
        // Removal is the one refusal that retrying can never fix: this identity
        // is gone from the Deployment, and reconnecting would only ask a Host
        // that has already answered. Stop, and say so once.
        if (error instanceof RunnerIdentityRevokedError) {
          this.#logger.error(
            "This computer was removed from its Deployment; the Runner is stopping",
            {
              runnerId: this.#identity.runnerId,
            },
          );
          await this.#onRevoked?.();
          return;
        }
        if (this.#asleep) continue;
        if (performance.now() < this.#wokenUntil) {
          // A lost packet merits a quick retry. A Home at capacity needs fewer,
          // staggered attempts even when a whole group of computers just woke.
          if (session.retryLater && this.#knocking) {
            const delay = Math.floor(this.#wakeRefusalDelayMs * (0.75 + Math.random() / 2));
            this.#wakeRefusalDelayMs = Math.min(wokenAttemptMs, this.#wakeRefusalDelayMs * 2);
            await waitForRunnerReconnect(delay, AbortSignal.any([signal, this.#knocking.signal]));
          } else await waitForRunnerReconnect(100, signal);
          continue;
        }
        if (error instanceof HostRefusedError && error.reason === signInRequiredReason)
          await Promise.resolve(this.#onSignInRequired?.()).catch((cause: unknown) =>
            this.#logger.error("Asking for this computer's sign-in failed", {
              error: safeErrorMessage(cause),
            }),
          );
        unrecognized =
          error instanceof HostRefusedError && error.unrecognized ? unrecognized + 1 : 0;
        if (unrecognized >= refusalsUntilNotRecognized)
          await Promise.resolve(this.#onNotRecognized?.()).catch((cause: unknown) =>
            this.#logger.error("Saying that this computer isn't recognized failed", {
              error: safeErrorMessage(cause),
            }),
          );
        if (!this.#reconnectForCapabilities && !this.#wakeReconnect) {
          // A connection that authenticated and then served for a whole
          // reconnect ceiling ended the outage before it, so the disconnect
          // that ends it is the first failure of a new one. One the Host drops
          // sooner still counts on: a Host that keeps accepting and dropping,
          // or two Runners holding one identity and superseding each other,
          // must not turn into a tight loop.
          if (
            session.servedMs !== undefined &&
            session.servedMs >= this.#reconnectCeiling(failures)
          )
            failures = 0;
          failures += 1;
          // Without a credential no amount of retrying can succeed, so say once
          // what would fix it rather than repeating the same failure every few
          // seconds until someone reads the whole scrollback.
          if (this.#unenrollable()) {
            if (!reportedUnenrollable) {
              reportedUnenrollable = true;
              this.#logger.error(
                this.#identity.lastConnectionGeneration > 0
                  ? "This Host does not recognize this Runner's saved identity. Supply a new enrollment token, or remove the Runner data directory to enroll as a new Runner."
                  : "This Runner is not enrolled. Supply an enrollment token before it can connect.",
                { dataDirectory: this.#config.dataDirectory, runnerId: this.#identity.runnerId },
              );
            }
          } else {
            this.#logger.error("Runner connection closed", {
              attempt: failures,
              error: safeErrorMessage(error),
            });
          }
        }
      }
      if (signal.aborted) break;
      if (this.#reconnectForCapabilities || this.#wakeReconnect) {
        this.#reconnectForCapabilities = false;
        this.#wakeReconnect = false;
        failures = 0;
        continue;
      }
      const ceiling = this.#reconnectCeiling(failures);
      const sleep = new AbortController();
      this.#reconnectSleep = sleep;
      try {
        await waitForRunnerReconnect(
          Math.floor(Math.random() * ceiling),
          AbortSignal.any([signal, sleep.signal]),
        );
      } finally {
        if (this.#reconnectSleep === sleep) this.#reconnectSleep = undefined;
      }
      if (this.#wakeReconnect) {
        this.#wakeReconnect = false;
        failures = 0;
      }
    }
  }

  /** The longest a reconnect waits after this many failures in a row. */
  #reconnectCeiling(failures: number): number {
    if (this.#unenrollable()) return unenrollableReconnectDelayMs;
    const holdingRuns =
      (this.#agents?.runtime.attachInventory().length ?? 0) > 0 ||
      (this.#agents?.runtime.attachFiringInventory().length ?? 0) > 0;
    return Math.min(
      holdingRuns ? reconnectDelayHoldingRunsMs : maximumReconnectDelayMs,
      500 * 2 ** Math.min(failures, 6),
    );
  }

  /** True when no credential is held and the persisted identity cannot be used. */
  #unenrollable(): boolean {
    if (this.#enrollmentCredential) return false;
    return this.#identity.lastConnectionGeneration === 0 || this.#reenroll;
  }

  #activeBrowserRelay: BrowserModuleRelay | null = null;
  readonly #mediaUplink: MediaUplink;

  attachMediaStreamPort(stream: number, port: MediaMessagePort): void {
    this.#mediaUplink.attachStreamPort(stream, port);
  }

  close(): void {
    this.#mediaUplink.deactivate();
    this.#integrationsHandler?.mediaUplink?.deactivate();
    const socket = this.#socket;
    if (socket && socket.readyState < WebSocket.CLOSING) socket.close(1001, "Runner shutting down");
  }

  /**
   * Whether this computer reports sleep transitions to its Home. A Cloud Computer does;
   * other Linux servers and Android Agent Phones never advertise or send power-state frames.
   */
  #supportsPowerState(): boolean {
    if (this.#sleepsWhenIdle) return true;
    const devicePlatform = this.#device?.platform;
    if (devicePlatform === "linux" || devicePlatform === "android") return false;
    if (devicePlatform === "macos" || devicePlatform === "windows") return true;
    return this.#platform === "darwin" || this.#platform === "win32";
  }

  /**
   * Tells the Home on the current primary connection that this computer is
   * about to sleep. Best effort, sent at most once per connection, and only by
   * a computer that reports sleep.
   */
  notifySleeping(): Promise<void> {
    if (!this.#supportsPowerState()) return Promise.resolve();
    const active = this.#activeSink;
    if (!active?.acceptsPowerState || active.socket !== this.#socket) return Promise.resolve();
    if (active.socket.readyState !== WebSocket.OPEN || active.sleepingSent)
      return Promise.resolve();
    active.sleepingSent = true;
    return this.#reportHeld()
      .then(() => active.sink.send({ type: "runner.power.sleeping" }))
      .catch(() => undefined);
  }

  /**
   * Tells the Home this Runner was asked to stop and resolves once the Home has
   * recorded it, so Runs it loses resume as a restart rather than count as a
   * crash. Shutdown keeps the connection open until this resolves: the Home
   * counts a loss only once the Runner disconnects. Never rejects, and gives up
   * after `stoppingRecordTimeoutMs`.
   *
   * A Cloud Computer going to sleep holds its Runner and only then stops it. A Runner
   * exchanging versions also holds admission, but the computer itself stays awake.
   */
  async notifyStopping(updating = false): Promise<void> {
    if (!updating && this.#sleepsWhenIdle && this.#updateHeld()) void this.notifySleeping();
    const active = this.#activeSink;
    if (!active?.acceptsPlannedStop || active.socket !== this.#socket) return;
    if (active.socket.readyState !== WebSocket.OPEN || active.stoppingSent) return;
    active.stoppingSent = true;
    await this.#reportHeld();
    const requestId = CorrelationIdSchema.parse(randomUUID());
    const recorded = new Promise<void>((resolve) => {
      this.#stoppingWaiters.set(requestId, resolve);
    });
    try {
      // A send stalled behind queued data counts against the same deadline.
      await withTimeout(
        active.sink
          .send({
            requestId,
            type: "runner.stopping",
            ...(updating && active.acceptsUpdateStop ? { updating: true as const } : {}),
          })
          .then(() => recorded),
        stoppingRecordTimeoutMs,
        { timeoutError: () => new Error("The Home did not record the planned stop") },
      );
    } catch {
      // The stop goes ahead: a Run it loses still resumes, counted as a crash.
    } finally {
      this.#stoppingWaiters.delete(requestId);
    }
    if (updating)
      await Promise.allSettled(this.#updateModules.map((module) => module.endForUpdate?.()));
  }

  /** What the Runner keeps back of its Runs is told before it leaves the Home on purpose. */
  async #reportHeld(): Promise<void> {
    await this.#agents?.runtime.reportHeld();
  }

  notifyAwake(): void {
    if (this.#activeSink) this.#activeSink.sleepingSent = false;
  }

  /**
   * This whole computer is about to sleep, with this Runner in its memory. The Runner tells the Home
   * and leaves, so no frame and no lease crosses the sleep. It keeps its engines and connects
   * again at the wake.
   */
  async sleep(): Promise<void> {
    if (this.#asleep) return;
    this.#asleep = new AbortController();
    this.#knocking?.abort();
    const socket = this.#socket;
    if (!socket || socket.readyState === WebSocket.CLOSED) return;
    const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
    // A Home that does not answer cannot keep the computer up.
    const late = setTimeout(() => socket.terminate(), stoppingRecordTimeoutMs);
    try {
      await this.notifySleeping();
      if (socket.readyState === WebSocket.CONNECTING) socket.terminate();
      else socket.close(1001, "This computer is going to sleep");
      await closed;
    } finally {
      clearTimeout(late);
    }
  }

  wakeFromSleep(): void {
    const asleep = this.#asleep;
    this.#asleep = undefined;
    this.#wokenUntil = performance.now() + wokenMs;
    this.#wakeRefusalDelayMs = knockMs;
    asleep?.abort();
    this.wake();
  }

  /** Asks the Host for a fresh plugin sync manifest and cache token on the active primary connection. */
  requestPluginSync(): void {
    const socket = this.#authenticatedSocket;
    if (!socket || socket !== this.#socket || socket.readyState !== WebSocket.OPEN) return;
    void Promise.resolve()
      .then(() =>
        sendWireMessage(socket, {
          ...this.#fence.fence,
          type: "runner.plugins.sync-request",
        }),
      )
      .catch(() => undefined);
  }

  /**
   * Called after system wake or network recovery: cuts any reconnect backoff
   * short, or probes a seemingly-open socket and replaces it quickly if silent.
   */
  wake(): void {
    if (this.#wakeActiveConnection && this.#socket?.readyState !== WebSocket.CLOSED) {
      this.#wakeActiveConnection();
      return;
    }
    // Teardown can still be running when wake arrives, before backoff has a timer.
    this.#wakeReconnect = true;
    this.#reconnectSleep?.abort();
  }

  #clearCapabilityRecheckTimer(): void {
    if (this.#capabilityRecheckTimer === undefined) return;
    clearTimeout(this.#capabilityRecheckTimer);
    this.#capabilityRecheckTimer = undefined;
  }

  #scheduleCapabilityRecheck(): void {
    this.#clearCapabilityRecheckTimer();
    this.#capabilityRecheckTimer = setTimeout(() => this.recheckEngines(), 2_000);
    this.#capabilityRecheckTimer.unref?.();
  }

  // Engine readiness requires a handshake. A download or inspection must not
  // disconnect other work on this computer.
  recheckEngines(): void {
    this.#clearCapabilityRecheckTimer();
    const advertised = this.#advertisedCapabilities;
    const runtime = this.#agents?.runtime;
    if (!advertised || !runtime || advertised.socket !== this.#socket) return;
    if (advertised.socket.readyState !== WebSocket.OPEN) return;
    const drivers = driversForHost(
      runtime.harnessDriverAvailability(),
      advertised.supportsHarnessCatalogReconciled,
    );
    const updates = liveDriverUpdates(advertised.drivers, drivers);
    if (updates) {
      // Older Hosts learn these details at the next natural handshake.
      const active = this.#activeSink;
      if (!advertised.supportsHarnessDriverUpdates || active?.socket !== advertised.socket) return;
      advertised.drivers = drivers;
      for (const update of updates) {
        void active.sink.send(update).catch(() => {
          this.#logger.error("Could not report AI engine details", {
            driverKind: update.driverKind,
          });
        });
      }
      return;
    }
    const serving = this.#work;
    if (
      runtime.activeTriggerOccurrenceIds().length > 0 ||
      runtime.hasActiveAuthenticationAttempts() ||
      (serving?.socket === advertised.socket && !serving.work.settled())
    ) {
      this.#scheduleCapabilityRecheck();
      return;
    }
    this.#reconnectForCapabilities = true;
    this.#logger.info("Runner engines changed, reconnecting to tell the Host");
    advertised.socket.close(1000, "Runner engines changed");
  }

  #clearIntegrationsRecheckTimer(): void {
    if (this.#integrationsRecheckTimer === undefined) return;
    clearTimeout(this.#integrationsRecheckTimer);
    this.#integrationsRecheckTimer = undefined;
  }

  /** The integrations descriptor as this computer can state it now. */
  #integrationsDescriptorNow(module: PreparedIntegrationsModule): RunnerIntegrationsModule {
    return module.currentDescriptor?.() ?? module.descriptor;
  }

  /**
   * Says hello again when what this computer's integrations can do changed after the hello: a
   * Windows or Linux driver that answered only after the Runner's start probe gave up, and so
   * was advertised without the window video it streams, or a Mac whose desktop began or ceased to
   * serve its own plugins. Like `recheckEngines`, it waits for the
   * Host commands this socket is still serving.
   */
  recheckIntegrations(): void {
    this.#clearIntegrationsRecheckTimer();
    const advertised = this.#advertisedIntegrations;
    const module = this.#integrationsModule;
    if (!advertised || !module || advertised.socket !== this.#socket) return;
    if (advertised.socket.readyState !== WebSocket.OPEN) return;
    const signature = descriptorSignature(this.#integrationsDescriptorNow(module));
    if (signature === advertised.signature) return;
    const serving = this.#work;
    if (serving?.socket === advertised.socket && !serving.work.settled()) {
      this.#integrationsRecheckTimer = setTimeout(() => {
        this.#integrationsRecheckTimer = undefined;
        this.recheckIntegrations();
      }, 2_000);
      this.#integrationsRecheckTimer.unref?.();
      return;
    }
    this.#reconnectForCapabilities = true;
    this.#logger.info("This computer's integrations changed; reconnecting to tell the Host");
    advertised.socket.close(1000, "Runner integrations changed");
  }

  /** Connects and serves once; `session.servedMs` says how long it served after authenticating. */
  async #connectOnce(
    signal: AbortSignal,
    session: { servedMs?: number; retryLater?: boolean },
  ): Promise<void> {
    let over: Socket | undefined;
    const woken = this.#wokenUntil - performance.now();
    if (woken > 0) {
      const knocking = new AbortController();
      this.#knocking = knocking;
      const ends = [signal, knocking.signal, AbortSignal.timeout(Math.ceil(woken))];
      over = await wayOut(this.#hostTransport.origin, AbortSignal.any(ends));
      if (knocking.signal.aborted || signal.aborted) {
        over?.destroy();
        return;
      }
    }
    const socket = this.#hostTransport.webSocket(hostInternalRoutePaths.runners, {
      over,
      maxPayload: maximumFrameBytes,
    });
    const absorbSocketError = (): void => undefined;
    socket.on("error", absorbSocketError);
    this.#socket = socket;
    // A woken computer's network can drop what it was just given, and a lost packet is repeated
    // only seconds later.
    const attempt =
      performance.now() < this.#wokenUntil
        ? setTimeout(() => {
            if (this.#authenticatedSocket !== socket) socket.terminate();
          }, wokenAttemptMs)
        : undefined;
    const abort = () => {
      const restarting =
        signal.reason instanceof Error && signal.reason.message === "device-restarting";
      socket.close(
        restarting ? runnerRestartingCloseCode : 1001,
        restarting ? "The device is restarting." : "Runner stopping",
      );
    };
    signal.addEventListener("abort", abort, { once: true });

    const inbox = new BoundedRunnerInbox<InboundFrame>({
      maxBytes: maximumQueuedInboundBytes,
      maxItems: maximumQueuedInboundItems,
    });
    const onMessage = (data: RawData, isBinary: boolean): void => {
      try {
        const buffer = rawDataToBuffer(data);
        if (buffer.byteLength > maximumFrameBytes)
          throw new Error("Host frame exceeded size limit");
        inbox.push({ bytes: buffer.byteLength, value: { buffer, isBinary } });
      } catch (error) {
        inbox.close(error);
        socket.close(1009, "Runner input queue exceeded");
      }
    };
    const connectionLifetime = new AbortController();
    let closeCode: number | undefined;
    let socketClosed!: () => void;
    const closed = new Promise<void>((resolvePromise) => {
      socketClosed = resolvePromise;
    });
    const onClose = (code: number, reason: Buffer): void => {
      const detail = reason.toString("utf8").slice(0, 500);
      closeCode = code;
      session.retryLater = code === 1013;
      socketClosed();
      const error = new Error(`Host connection closed (${code})${detail ? `: ${detail}` : ""}`);
      connectionLifetime.abort(error);
      inbox.close(error);
    };
    const onError = (error: Error): void => {
      connectionLifetime.abort(error);
      inbox.close(error);
    };
    socket.on("message", onMessage);
    socket.once("close", onClose);
    socket.once("error", onError);

    let sink: CausallyOrderedRunnerSink | undefined;
    let authenticatedAt: number | undefined;
    try {
      await waitForOpen(socket, signal);
      const iterator = inbox[Symbol.asyncIterator]();
      const {
        mcpClosedConfirmed,
        supportsHarnessCatalogReconciled,
        supportsHarnessCatalogV2,
        supportsUsageWindowProviderIds,
        supportsCatalogSignInAge,
        supportsTaskWork,
        supportsKeptServices,
        welcome,
      } = await this.#authenticate(
        socket,
        iterator,
        AbortSignal.any([signal, connectionLifetime.signal]),
      );
      this.#authenticatedSocket = socket;
      authenticatedAt = performance.now();
      sink = new CausallyOrderedRunnerSink(
        new WebSocketMessageSink(socket, this.#fence, supportsHarnessCatalogV2, supportsTaskWork),
        (runId) => this.#refreshRunCredentials(socket, runId),
        welcome.acceptsAttemptStopState === true,
        welcome.acceptsAutomationScripts === true
          ? (target) => this.#renewProxyToken(socket, target)
          : undefined,
        () => this.requestPluginSync(),
      );
      const browserHandler = this.#browserModuleHandler();
      const integrationsHandler = this.#integrationsHandler;
      const messagingHandler = this.#messagingHandler;
      const shellHandler = this.#shellModuleHandler();
      // Kept for 0.1.808: before any module stream of this connection opens.
      integrationsHandler?.hostChallenge?.({ mcpClosedConfirmed });
      const handlers = [
        ...(browserHandler ? [{ handler: browserHandler, module: "browser" as const }] : []),
        ...(integrationsHandler
          ? [{ handler: integrationsHandler, module: "integrations" as const }]
          : []),
        ...(messagingHandler ? [{ handler: messagingHandler, module: "messaging" as const }] : []),
        ...(shellHandler ? [{ handler: shellHandler, module: "shell" as const }] : []),
      ];
      const disallowed = handlers.find(({ module }) => !welcome.allowedModules.includes(module));
      if (disallowed) {
        throw new Error(`This Runner's enrollment does not allow the ${disallowed.module} module`);
      }
      this.#activeSink = {
        acceptsPlannedStop: welcome.acceptsPlannedStop === true,
        acceptsUpdateStop: welcome.acceptsUpdateStop === true,
        acceptsPowerState: welcome.acceptsPowerState === true && this.#supportsPowerState(),
        sink,
        sleepingSent: false,
        socket,
        stoppingSent: false,
      };
      if (welcome.acceptsAgentStop && this.#agentsStoppedSince)
        await sink.send({ type: "runner.agents.stopped", stoppedAt: this.#agentsStoppedSince });
      await this.#onConnected?.({
        environmentId: this.#agents ? this.#identity.environmentId : null,
        runnerId: this.#identity.runnerId,
      });
      await this.#serve(
        socket,
        sink,
        iterator,
        welcome,
        {
          supportsHarnessCatalogReconciled,
          supportsUsageWindowProviderIds,
          supportsCatalogSignInAge,
          supportsTaskWork,
          supportsKeptServices,
        },
        handlers,
        AbortSignal.any([signal, connectionLifetime.signal]),
      );
    } catch (error) {
      // Only the close code says whether this identity was revoked, and the
      // Host may refuse either way round: a `host.error` frame and then the
      // close, or the close alone. A refusal therefore waits for that code
      // instead of deciding on whichever frame arrived first.
      if (error instanceof HostRefusedError && closeCode === undefined) {
        await withTimeout(closed, refusalCloseWaitMs, {
          timeoutError: () => new Error("Host refused without closing the connection"),
        }).catch(() => {
          if (socket.readyState < WebSocket.CLOSING) {
            socket.close(1002, "Host refused without closing the connection");
          }
        });
      }
      if (socket.readyState < WebSocket.CLOSING) socket.close(1008, "Runner connection failed");
      throw closeCode === revokedIdentityCloseCode ? new RunnerIdentityRevokedError() : error;
    } finally {
      if (authenticatedAt !== undefined) session.servedMs = performance.now() - authenticatedAt;
      clearTimeout(attempt);
      connectionLifetime.abort(new Error("Host connection stopped"));
      signal.removeEventListener("abort", abort);
      inbox.close();
      sink?.close();
      if (socket.readyState !== WebSocket.CLOSED) socket.terminate();
      // Cancelling an HTTP Upgrade emits its error and close on the next tick.
      // Keep the listeners until then, and finish owning the socket before returning.
      await closed;
      socket.off("message", onMessage);
      socket.off("close", onClose);
      socket.off("error", onError);
      socket.off("error", absorbSocketError);
      if (this.#activeSink?.socket === socket) this.#activeSink = undefined;
      if (this.#authenticatedSocket === socket) this.#authenticatedSocket = undefined;
      if (this.#socket === socket) this.#socket = undefined;
      if (this.#advertisedCapabilities?.socket === socket) {
        this.#advertisedCapabilities = undefined;
        this.#clearCapabilityRecheckTimer();
      }
      if (this.#advertisedIntegrations?.socket === socket) {
        this.#advertisedIntegrations = undefined;
        this.#clearIntegrationsRecheckTimer();
      }
      if (sink) {
        await this.#onDisconnected?.();
        await this.#agents?.runtime.connectionLost(sink);
      }
    }
    // A Host that revokes a connected Runner closes the socket under it, which
    // ends the serving loop without an error of its own.
    if (closeCode === revokedIdentityCloseCode) throw new RunnerIdentityRevokedError();
  }

  async #authenticate(
    socket: WebSocket,
    iterator: AsyncIterator<InboundFrame>,
    signal: AbortSignal,
  ): Promise<{
    readonly mcpClosedConfirmed: boolean;
    readonly supportsHarnessCatalogReconciled: boolean;
    readonly supportsHarnessCatalogV2: boolean;
    readonly supportsUsageWindowProviderIds: boolean;
    readonly supportsCatalogSignInAge: boolean;
    readonly supportsTaskWork: boolean;
    readonly supportsKeptServices: boolean;
    readonly welcome: Extract<HostToRunnerMessage, { readonly type: "host.welcome" }>;
  }> {
    const first = await nextHostMessage(iterator, signal, "Host did not issue a Runner challenge");
    if (first.type !== "host.challenge") {
      throw new Error("Host did not start the Runner authentication handshake");
    }
    const expiresAt = Date.parse(first.expiresAt);
    if (expiresAt <= Date.now()) {
      throw new Error("Host Runner challenge is expired");
    }
    if (this.#agents && first.runEventsVersion !== runEventsVersion)
      throw new Error(runEventsUpdateReason);
    const supportsUsageWindowProviderIds = first.usageWindowProviderIds === true;
    const supportsHarnessCatalogReconciled = first.harnessCatalogReconciled === true;
    const supportsHarnessCatalogV2 = first.harnessCatalogV2 === true;
    const descriptor = await this.#descriptor(expiresAt, signal, supportsHarnessCatalogReconciled);
    signal.throwIfAborted();
    if (Date.now() >= expiresAt) throw new Error("Host Runner challenge is expired");
    const proof = this.#proof(first, descriptor);
    await sendWireMessage(socket, proof);

    const response = await nextHostMessage(
      iterator,
      signal,
      "Host did not acknowledge the Runner identity proof",
    );
    if (response.type === "host.error") {
      // The Host deliberately does not say whether the identity is unknown or
      // the signature is wrong, because that would let an unauthenticated peer
      // enumerate enrolled Runners. It does not need to: this Runner knows
      // whether it is holding a credential that would let it start over.
      if (proof.type === "runner.authenticate" && this.#enrollmentCredential && !this.#reenroll) {
        this.#reenroll = true;
        this.#logger.info("Host rejected the persisted Runner identity; re-enrolling", {
          runnerId: this.#identity.runnerId,
        });
      }
      throw new HostRefusedError(
        `Host rejected Runner authentication: ${response.error.message}`,
        response.error.reason,
        proof.type === "runner.authenticate" &&
          this.#enrollmentCredential === undefined &&
          response.error.reason === undefined &&
          response.error.message === authenticationFailedMessage,
      );
    }
    if (response.type !== "host.welcome") {
      throw new Error("Host sent an invalid Runner authentication response");
    }
    if (
      response.bootId !== descriptor.bootId ||
      response.runnerId !== descriptor.runnerId ||
      !sameStringSet(response.environmentIds, runnerEnvironmentIds(descriptor))
    ) {
      throw new Error("Host Runner acknowledgement does not match the authenticated identity");
    }
    if (
      proof.type === "runner.authenticate" &&
      this.#enrollmentCredential &&
      !this.#reenroll &&
      response.connectionGeneration <= this.#identity.lastConnectionGeneration
    ) {
      this.#reenroll = true;
      this.#logger.info("Host accepted a reset Runner identity; completing re-enrollment", {
        runnerId: this.#identity.runnerId,
      });
      throw new Error("Host Runner connection generation restarted; re-enrollment is required");
    }
    this.#fence.adopt(
      {
        bootId: response.bootId,
        connectionGeneration: response.connectionGeneration,
        connectionId: response.connectionId,
        connectionLeaseId: response.connectionLeaseId,
        runnerId: response.runnerId,
      },
      response.connectionLeaseExpiresAt,
    );
    this.#identity = await this.#identityStore.acceptHostConnection({
      connectionGeneration: response.connectionGeneration,
      environmentIds: response.environmentIds,
      reenrolled: proof.type === "runner.enroll",
      runnerId: response.runnerId,
    });
    this.#enrollmentCredential = undefined;
    this.#reenroll = false;
    const advertisedDrivers = descriptor.modules.agents?.harnessDrivers;
    this.#advertisedCapabilities = advertisedDrivers
      ? {
          drivers: advertisedDrivers,
          supportsHarnessDriverUpdates: first.harnessDriverUpdates === true,
          socket,
          supportsHarnessCatalogReconciled,
        }
      : undefined;
    const advertisedIntegrations = descriptor.modules.integrations;
    this.#advertisedIntegrations = advertisedIntegrations
      ? {
          signature: descriptorSignature(advertisedIntegrations),
          socket,
        }
      : undefined;
    this.#logger.info("Runner connected to Host", {
      connectionGeneration: response.connectionGeneration,
      environmentId: this.#identity.environmentId,
      runnerId: this.#identity.runnerId,
    });
    // Only a module that is actually running is reported ready. A reach-only
    // computer says nothing here; its shell module reports itself once its own
    // stream is open.
    if (this.#agents) {
      await sendWireMessage(socket, {
        ...this.#fence.fence,
        modules: [moduleReadiness("agents", "ready")],
        type: "runner.modules.report",
      });
    }
    return {
      mcpClosedConfirmed: first.mcpClosedConfirmed === true,
      supportsHarnessCatalogReconciled,
      supportsHarnessCatalogV2,
      supportsUsageWindowProviderIds,
      supportsCatalogSignInAge: first.catalogSignInAge === true,
      supportsTaskWork: first.taskWork === true,
      supportsKeptServices: first.keptServices === true,
      welcome: response,
    };
  }

  /** Exactly the modules this process runs, and nothing it merely could run. */
  async #descriptor(
    expiresAt: number,
    signal: AbortSignal,
    supportsHarnessCatalogReconciled: boolean,
  ): Promise<RunnerDescriptor> {
    const agents = this.#agents;
    const bridge = this.#browserBridge;
    const [allDrivers, browserCapabilities, facts] = await withTimeout(
      Promise.all([
        agents ? agents.runtime.harnessDrivers() : [],
        bridge ? new LocalBrowserRuntimeBridge(bridge).capabilities() : {},
        this.#collectDeviceFacts({ startup: true }).catch(() => undefined),
      ]),
      Math.min(handshakeTimeoutMs, expiresAt - Date.now()),
      { signal, timeoutError: () => new Error("Runner capability probes timed out") },
    );
    const harnessDrivers = driversForHost(allDrivers, supportsHarnessCatalogReconciled);
    this.#lastReportedDeviceFacts = facts;
    return {
      ...(this.#agentsStoppedSince === undefined
        ? {}
        : { agentsStoppedSince: this.#agentsStoppedSince }),
      bootId: this.#bootId,
      ...(this.#machineBootId ? { machineBootId: this.#machineBootId } : {}),
      capabilities: [
        ...runnerCapabilities(harnessDrivers),
        ...(this.#machineFacts.workspaceDisk ? ([workspaceDiskCapability] as const) : []),
        ...(this.#browserExit ? ["browser-exit-v1" as const] : []),
        ...(agents?.runFileOptions || agents?.runtime.homeFileOptions?.()
          ? [
              agentHomeFilesCapability,
              interfaceUpdateCapability,
              agentHomeTransferCapability,
              agentHomeCopyCapability,
              taskFilesCapability,
              fileSearchCapability,
              filePiecesCapability,
              ...(agents.runtime.replyFolders ? [replyFoldersCapability] : []),
            ]
          : []),
        ...(this.#supportsPowerState() ? [runnerPowerStateCapability] : []),
        ...(this.#integrationsModule?.macApps ? [macPluginAppsCapability] : []),
        runnerPlannedStopCapability,
        ...(this.#sleepsWhenIdle ? [runnerUpdateStopCapability, keyRenewalCapability] : []),
        ...(this.#agentsStoppedSince === undefined ? [] : [runnerAgentStopCapability]),
        ...(agents
          ? ([
              runEventsCapability,
              triggerStopGenerationCapability,
              attemptStopStateCapability,
            ] as const)
          : []),
        ...(harnessDrivers.some((driver) => driver.readiness !== "unavailable" && driver.voiceCalls)
          ? ["voice-run-v1" as const, "voice-view-v1" as const]
          : []),
        ...(agents?.earlierBootsContained ? ["earlier-boots-contained-v1" as const] : []),
      ],
      ...(this.#device ? { device: this.#device } : {}),
      ...(facts ? { deviceFacts: facts } : {}),
      modules: {
        ...(agents ? { agents: await this.#agentsModule(agents, harnessDrivers) } : {}),
        ...(bridge
          ? {
              browser: {
                runtimeId: bridge.runtimeId,
                ...browserCapabilities,
                // The loopback browser runtime ships in the same release as
                // this Runner, so it parses every frame this Runner relays.
                stateImport: true,
                stateExport: true,
                siteStorage: true,
                fileStaging: true,
                passkeys: 1,
                cdpBoundary: 1,
                sharedControl: 1,
                navigationVersion: 1,
                navigationAttributionVersion: 1,
                tabRestoreVersion: 1,
                surfaceState: 1,
                popupFollowVersion: 1,
                actorClaim: 1,
                ownPages: 1,
                editing: 2,
                clipboard: false,
                ...(bridge.signIn ? { signIn: { version: 3 }, cardFill: 1 } : {}),
                ...(bridge.personFill ? { personFill: 2 } : {}),
              },
            }
          : {}),
        ...(this.#integrationsModule
          ? { integrations: this.#integrationsDescriptorNow(this.#integrationsModule) }
          : {}),
        ...(this.#messagingDescriptor ? { messaging: this.#messagingDescriptor } : {}),
        ...(this.#shellModule ? { shell: this.#shellModule.descriptor } : {}),
      },
      name: this.#config.name,
      runnerId: this.#identity.runnerId,
      runnerKind: this.#config.runnerKind,
      runtimeVersion: this.#runtimeVersion,
    };
  }

  async #agentsModule(
    agents: RunnerAgentsConnection,
    harnessDrivers: readonly RunnerHarnessDriver[],
  ): Promise<RunnerAgentsModule> {
    const environmentId = this.#identity.environmentId;
    if (!environmentId) {
      throw new Error("This Runner executes agents and needs a work location");
    }
    return {
      environmentIds: [environmentId],
      harnessDrivers: [...harnessDrivers],
      reconcileHarnessInspection: 1,
      loginFill: 1,
      computerTool: 1,
      ...(agents.runFileOptions ? { runFiles: 1 as const } : {}),
    };
  }

  async #collectDeviceFacts(
    options: { readonly fresh?: boolean; readonly startup?: boolean } = {},
  ): Promise<DeviceFacts> {
    const permissions: DevicePermissionsMap = {};
    const shell = this.#shellModule;
    // During startup handshake, never block runner.authenticate on launching or
    // codesign-verifying the macOS Computer Use helper (which can take 5–10s on
    // update/cold start). Leave Computer Use grants omitted/unknown until the
    // live async probe reports them via `runner.device.facts` right after
    // `host.welcome` — never copy stale cached grants that may have been revoked.
    const computerUse = this.#computerUseOnMac && !options.startup ? this.#computerUse : undefined;
    const fresh = options.fresh ? { fresh: true } : {};
    const [fullDiskAccess, computerUsePermissions, pluginApps] = await Promise.all([
      shell?.descriptor.platform === "darwin"
        ? this.#probeFullDiskAccess(shell.helperBinary).catch(() => undefined)
        : undefined,
      // macOS permissions, Opensteer's and its plugins' apps', are a Mac's facts. A Windows or Linux driver's
      // remedies travel as structured codes on the integrations status instead, never as
      // "Screen Recording" or "Accessibility" on a computer that has neither.
      computerUse?.permissions(fresh).catch(() => undefined),
      computerUse?.pluginApps(fresh).catch(() => undefined),
    ]);
    // What could not be read is left out, and the Home keeps what this device last said of it.
    if (fullDiskAccess !== undefined)
      permissions["full-disk-access"] = fullDiskAccess ? "granted" : "denied";
    if (computerUsePermissions) {
      permissions.accessibility = computerUsePermissions.accessibility;
      permissions["screen-recording"] = computerUsePermissions.screenRecording;
    }
    return {
      permissions,
      ...(pluginApps && Object.keys(pluginApps).length > 0
        ? {
            // Of Automation, for one, macOS says nothing while Messages is closed.
            plugins: Object.fromEntries(
              Object.entries(pluginApps).map(([bundleId, { permissions: said }]) => [
                bundleId,
                Object.fromEntries(Object.entries(said).filter(([, state]) => state !== "unknown")),
              ]),
            ),
          }
        : {}),
      power: "awake",
      asleepSince: null,
      runtimeVersion: this.#runtimeVersion,
      passwordsAvailable: Boolean(this.#browserBridge?.signIn),
      reportedAt: new Date().toISOString(),
    };
  }

  /** This computer's live facts for a heartbeat. They are optional: failing to read them never fails one. */
  #sampleMachine(): RunnerMachineFacts | undefined {
    try {
      return this.#machineFacts.sample();
    } catch {
      return undefined;
    }
  }

  /**
   * Reads this device's facts and reports what changed. It reads once at a time: asked while it is
   * reading, however often, it reads once more after, so the newest reading is the last reported.
   * The Home's own look is `fresh`: the person may have turned a permission on that nothing here
   * has heard of yet.
   */
  #deviceFactsReporter(
    socket: WebSocket,
  ): (options?: { readonly fresh?: boolean; readonly force?: boolean }) => void {
    const open = () => this.#socket === socket && socket.readyState === WebSocket.OPEN;
    const report = async (fresh: boolean, force: boolean): Promise<void> => {
      const read = await this.#collectDeviceFacts({ fresh });
      if (!open()) return;
      const facts = mergeDeviceFacts(this.#lastReportedDeviceFacts, read);
      const changed = deviceFactsChanged(this.#lastReportedDeviceFacts, facts);
      if (!changed && !(force && Object.keys(read.permissions).length > 0)) return;
      await sendWireMessage(socket, {
        ...this.#fence.fence,
        facts: read,
        type: "runner.device.facts",
      });
      if (this.#socket === socket) this.#lastReportedDeviceFacts = facts;
    };
    let asked = false;
    let askedFresh = false;
    let askedForce = false;
    let reading = false;
    const readWhileAsked = async (): Promise<void> => {
      reading = true;
      while (asked && open()) {
        const fresh = askedFresh;
        const force = askedForce;
        asked = false;
        askedFresh = false;
        askedForce = false;
        await report(fresh, force).catch((error: unknown) =>
          this.#logger.error("Device facts probe failed", { reason: safeErrorMessage(error) }),
        );
      }
      reading = false;
    };
    return ({ fresh = false, force = false } = {}) => {
      asked = true;
      askedFresh ||= fresh;
      askedForce ||= force;
      if (!reading) void readWhileAsked();
    };
  }

  #proof(challenge: RunnerChallenge, descriptor: RunnerDescriptor) {
    return runnerIdentityProof({
      challenge,
      credential: this.#enrollmentCredential,
      descriptor,
      enrolled: this.#identity.lastConnectionGeneration > 0 && !this.#reenroll,
      privateKey: this.#identity.privateKey,
      publicKeyPem: this.#identity.publicKeyPem,
    });
  }

  /**
   * Opens one auxiliary module's stream beside this connection.
   *
   * The ticket is asked for here, on the authenticated primary connection, and
   * the module proves the Runner key over the new socket's own challenge. A
   * module can therefore reach the Host without ever holding a credential of
   * its own, and its stream dies when this connection does. Everything that
   * differs between modules is in the handler the caller supplies.
   */
  async #openModule(
    module: RunnerAuxiliaryModule,
    handler: RunnerModuleHandler,
    socket: WebSocket,
    signal: AbortSignal,
  ): Promise<OpenedRunnerModule> {
    const ticket = await this.#requestModuleTicket(module, socket, signal);
    const opened = await openRunnerAuxiliaryStream({
      bootId: this.#bootId,
      hostOrigin: this.#config.hostUrl,
      maxPayloadBytes: handler.maxPayloadBytes,
      module,
      mode: this.#config.mode,
      // Attach before inbound frames drain so frames sent right after `welcome`
      // (such as `browser.media.uplink`) never hit an unattached handler.
      onAttach: (stream) => handler.attach(stream),
      onFrame: async (frame, isBinary) => {
        if (this.#updateHeld()) throw new Error("Opensteer is preparing to update");
        this.#moduleWork += 1;
        try {
          await handler.handleFrame(frame, isBinary);
        } finally {
          this.#moduleWork -= 1;
        }
      },
      onInvalidated: () => handler.detach(),
      privateKey: this.#identity.privateKey,
      runnerId: this.#identity.runnerId,
      signal,
      ticket,
    });
    try {
      await sendWireMessage(socket, {
        ...this.#fence.fence,
        modules: [moduleReadiness(module, "ready")],
        type: "runner.modules.report",
      });
    } catch (error) {
      // A stream the Host does not know this Runner is using is worse than no
      // stream: hand it back before the supervisor tries again.
      opened.close(1011, "module readiness failed");
      await handler.detach();
      throw error;
    }
    return {
      close: async () => {
        const restarting =
          signal.reason instanceof Error && signal.reason.message === "device-restarting";
        if (restarting) opened.close(runnerRestartingCloseCode, "The device is restarting.");
        else opened.close();
        await handler.detach();
      },
      closed: opened.closed,
      heartbeat: () => opened.heartbeat(),
      module,
    };
  }

  /**
   * Asks this primary connection for one module ticket.
   *
   * The answer arrives on the primary connection like everything else, so it is
   * routed by the serving dispatcher rather than read off the inbox here. That
   * is what lets a module stream be reopened while the connection keeps
   * serving: there is only ever one reader of the connection.
   */
  async #requestModuleTicket(
    module: RunnerAuxiliaryModule,
    socket: WebSocket,
    signal: AbortSignal,
  ): Promise<string> {
    const requestId = RunnerAuxiliaryRequestIdSchema.parse(`aux:${randomUUID()}`);
    const issued = new Promise<string>((resolve, reject) => {
      this.#ticketWaiters.set(requestId, { module, reject, resolve });
    });
    try {
      // The answer is awaited together with the request's own write, never
      // after it: a connection that closes while the request is still being
      // written rejects the answer, and that rejection must already have a
      // listener, or it surfaces as unhandled.
      const [, ticket] = await withTimeout(
        Promise.all([
          sendWireMessage(socket, {
            ...this.#fence.fence,
            module,
            requestId,
            type: "runner.auxiliary.ticket-request",
          }),
          issued,
        ]),
        handshakeTimeoutMs,
        {
          abortFallback: "Runner connection closed",
          signal,
          timeoutError: () => new Error(`Host did not issue a ${module} module ticket`),
        },
      );
      return ticket;
    } finally {
      this.#ticketWaiters.delete(requestId);
    }
  }

  /**
   * Asks the Host for a Run's fresh capability tokens. Undefined means no
   * answer came, so the Run keeps its current tokens and asks again later.
   */
  async #refreshRunCredentials(
    socket: WebSocket,
    runId: RunId,
  ): Promise<RefreshedRunCredentials | undefined> {
    const requestId = RunnerAuxiliaryRequestIdSchema.parse(`grant:${randomUUID()}`);
    const answered = new Promise<RefreshedRunCredentials | undefined>((resolve) => {
      this.#credentialWaiters.set(requestId, resolve);
    });
    try {
      await sendWireMessage(socket, {
        ...this.#fence.fence,
        requestId,
        runId,
        type: "runner.grants.refresh",
      });
      return await withTimeout(answered, handshakeTimeoutMs, {
        abortFallback: "Runner connection closed",
        signal: AbortSignal.timeout(handshakeTimeoutMs * 2),
        timeoutError: () => new Error("Host did not answer a credential refresh"),
      }).catch(() => undefined);
    } finally {
      this.#credentialWaiters.delete(requestId);
    }
  }

  /** Asks the Host for a fresh capability token for an active watch or firing on demand. */
  async #renewProxyToken(
    socket: WebSocket,
    target: ProxyTokenRenewalTarget,
  ): Promise<ProxyTokenRenewalResult | undefined> {
    const requestId = CorrelationIdSchema.parse(randomUUID());
    const answered = new Promise<ProxyTokenRenewalResult | undefined>((resolve) => {
      this.#proxyTokenWaiters.set(requestId, resolve);
    });
    try {
      await sendWireMessage(socket, {
        ...this.#fence.fence,
        requestId,
        target,
        type: "runner.proxy-token.renew",
      });
      return await withTimeout(answered, handshakeTimeoutMs, {
        abortFallback: "Runner connection closed",
        signal: AbortSignal.timeout(handshakeTimeoutMs * 2),
        timeoutError: () => new Error("Host did not answer a proxy token renewal"),
      }).catch(() => undefined);
    } finally {
      this.#proxyTokenWaiters.delete(requestId);
    }
  }

  /** Hands a ticket to the module waiting for it, or refuses an unasked one. */
  #acceptModuleTicket(
    message: Extract<HostToRunnerMessage, { readonly type: "host.auxiliary.ticket" }>,
  ): void {
    const waiter = this.#ticketWaiters.get(message.requestId);
    if (!waiter) throw new Error("Host sent an unsolicited auxiliary ticket");
    this.#ticketWaiters.delete(message.requestId);
    if (message.module !== waiter.module) {
      waiter.reject(new Error(`Host answered a different ${waiter.module} module ticket request`));
      return;
    }
    waiter.resolve(message.ticket);
  }

  /** Waits for this stream to end, or for the connection that owns it to. */
  async #awaitStreamEnd(opened: OpenedRunnerModule, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return;
    let onAbort: (() => void) | undefined;
    try {
      await Promise.race([
        opened.closed,
        new Promise<void>((resolve) => {
          onAbort = () => resolve();
          signal.addEventListener("abort", onAbort, { once: true });
        }),
      ]);
    } finally {
      if (onAbort) signal.removeEventListener("abort", onAbort);
    }
  }

  /**
   * Keeps one module's stream open for as long as this connection lasts.
   *
   * A module stream ends on its own terms — its lease runs out, the Host
   * supersedes it, the helper it reaches restarts — while the connection that
   * authorized it is still healthy, and reopening it is simply another ticket
   * on that same connection. So a module stream's lifetime inside a connection
   * is owned here and nowhere else: open, wait for the stream to end, open
   * again, until the connection itself ends. Every ended stream backs the next
   * attempt off, so a module that cannot stay up cannot spin either.
   */
  async #superviseModule(
    module: RunnerAuxiliaryModule,
    handler: RunnerModuleHandler,
    socket: WebSocket,
    open: Map<RunnerAuxiliaryModule, OpenedRunnerModule>,
    signal: AbortSignal,
  ): Promise<void> {
    for (let attempts = 0; !signal.aborted; attempts += 1) {
      try {
        const opened = await this.#openModule(module, handler, socket, signal);
        const started = performance.now();
        open.set(module, opened);
        try {
          await this.#awaitStreamEnd(opened, signal);
        } finally {
          if (performance.now() - started >= maximumReconnectDelayMs) attempts = 0;
          if (open.get(module) === opened) open.delete(module);
          // This loop opened the stream, so this loop closes it. Nothing else
          // holds it, and the connection's teardown only has to say stop.
          await opened.close();
        }
        if (!signal.aborted) {
          this.#logger.info("Runner module stream closed; reopening", { module });
        }
      } catch (error) {
        if (signal.aborted) return;
        this.#logger.error("Runner module stream could not be opened", {
          attempt: attempts + 1,
          module,
          reason: safeErrorMessage(error),
        });
      }
      if (signal.aborted) return;
      const ceiling = Math.min(maximumReconnectDelayMs, 500 * 2 ** Math.min(attempts, 6));
      await waitForRunnerReconnect(Math.floor(ceiling * (0.5 + Math.random() / 2)), signal);
    }
  }

  /** Present only on a computer that also relays a browser. */
  #browserModuleHandler(): RunnerModuleHandler | undefined {
    const bridge = this.#browserBridge;
    if (!bridge) return undefined;
    const runtimeBridge = new LocalBrowserRuntimeBridge({
      bridgeToken: bridge.bridgeToken,
      runtimeId: bridge.runtimeId,
      url: bridge.url,
    });
    const relay = new BrowserModuleRelay(runtimeBridge, this.#agentsStoppedSince != null, {
      onMediaUplinkTicket: (ticket) => {
        void this.#mediaUplink.connectWithTicket(ticket);
      },
    });
    let pipe: { close(): void } | null = null;
    const stopPipe = () => {
      pipe?.close();
      pipe = null;
    };
    return {
      busy: () => relay.busy,
      attach: async (stream) => {
        this.#activeBrowserRelay = relay;
        this.#mediaUplink.activate();
        await relay.attach(stream);
        if (this.#activeBrowserRelay !== relay) return;
        stopPipe();
        pipe = keepRuntimeMediaPipe({
          bridge: runtimeBridge,
          onPipe: (opened) => this.#mediaUplink.setRuntimeMediaPipe(opened),
          onRecord: (record) => this.#mediaUplink.sendRecord(record),
        });
      },
      detach: () => {
        stopPipe();
        if (this.#activeBrowserRelay === relay) {
          this.#activeBrowserRelay = null;
          this.#mediaUplink.deactivate();
        }
        relay.detach();
      },
      handleFrame: (frame, isBinary) => relay.handleFrame(frame, isBinary),
      maxPayloadBytes: maxBrowserModuleMessageBytes,
    };
  }

  #shellModuleHandler(): RunnerModuleHandler | undefined {
    const shell = this.#shellModule;
    if (!shell) return undefined;
    const handler = new ShellModuleHandler({
      stopped: this.#agentsStoppedSince != null,
      ...(this.#containment ? { containment: this.#containment } : {}),
      helperBinary: shell.helperBinary,
      hostKeyPath: shell.hostKeyPath,
      logger: this.#logger,
      hostTransport: this.#hostTransport,
    });
    return {
      attach: (stream) => handler.attach(stream),
      detach: () => handler.detach(),
      handleFrame: (frame, isBinary) => handler.handleFrame(frame, isBinary),
      maxPayloadBytes: handler.maxPayloadBytes,
      busy: () => handler.busy,
      endForUpdate: () => handler.endForUpdate(),
    };
  }

  /**
   * One module's heartbeat, held away from the timer that drives it.
   *
   * A module can fail before it ever returns a promise — a stream whose lease
   * has run out stamps no fence — and the heartbeat runs on a timer, where a
   * synchronous throw has no caller and ends the process. Calling it from here
   * makes every failure a rejection, and a helper module that lost its stream
   * stays a helper module that lost its stream rather than a dead Runner. It
   * is said once per module: the stream does not come back inside this
   * connection, and repeating it every interval would bury everything else.
   */
  async #moduleHeartbeat(module: OpenedRunnerModule): Promise<void> {
    try {
      await module.heartbeat();
    } catch (error) {
      if (this.#silencedModules.has(module)) return;
      this.#silencedModules.add(module);
      this.#logger.error("Runner module stream heartbeat failed", {
        module: module.module,
        reason: safeErrorMessage(error),
      });
    }
  }

  async #serve(
    socket: WebSocket,
    sink: CausallyOrderedRunnerSink,
    iterator: AsyncIterator<InboundFrame>,
    welcome: Extract<HostToRunnerMessage, { readonly type: "host.welcome" }>,
    hostCapabilities: {
      readonly supportsHarnessCatalogReconciled: boolean;
      readonly supportsUsageWindowProviderIds: boolean;
      readonly supportsCatalogSignInAge: boolean;
      readonly supportsTaskWork: boolean;
      readonly supportsKeptServices: boolean;
    },
    handlers: readonly {
      readonly handler: RunnerModuleHandler;
      readonly module: RunnerAuxiliaryModule;
    }[],
    signal: AbortSignal,
  ): Promise<void> {
    const agents = this.#agents;
    const serveLifetime = new AbortController();
    const serveSignal = AbortSignal.any([signal, serveLifetime.signal]);
    const work: RunnerWorkSession = agents
      ? new AgentsWorkSession({
          agents,
          agentHome: welcome.agentHome,
          agentHomeIsProvisional: welcome.agentHomeIsProvisional === true,
          ...(welcome.agentHomeHandover ? { agentHomeHandover: welcome.agentHomeHandover } : {}),
          ...(welcome.acceptsHomeFiles
            ? {
                signFileTransfer: (payload: string) =>
                  sign(null, Buffer.from(payload), this.#identity.privateKey).toString("base64url"),
              }
            : {}),
          runRetryEvents: welcome.runRetryEvents === true,
          messagePhaseEvents: welcome.messagePhaseEvents === true,
          acceptsRunWorking: welcome.acceptsRunWorking === true,
          acceptsRunPlacement: welcome.acceptsRunPlacement === true,
          hostTransport: this.#hostTransport,
          environmentId: () => requiredEnvironmentId(this.#identity),
          fail: (reason) => socket.close(1011, reason.toWellFormed()),
          fence: this.#fence,
          heartbeatNow: () => sendHeartbeat(),
          logger: this.#logger,
          signal: serveSignal,
          sink,
          supportsHarnessCatalogReconciled: hostCapabilities.supportsHarnessCatalogReconciled,
          supportsUsageWindowProviderIds: hostCapabilities.supportsUsageWindowProviderIds,
          supportsCatalogSignInAge: hostCapabilities.supportsCatalogSignInAge,
          supportsTaskWork: hostCapabilities.supportsTaskWork,
          supportsKeptServices: hostCapabilities.supportsKeptServices,
        })
      : reachOnlyWorkSession(sink, undefined, hostCapabilities.supportsHarnessCatalogReconciled);
    this.#work = { socket, work };
    this.#updateModules = handlers.map(({ handler }) => handler);
    // Module streams are opened from inside the serving loop, because the
    // ticket each one needs is answered on this connection: the loop below is
    // the only reader of it, so it is the only place that can hand a ticket
    // over. Their own lifetime ends with this connection, never before it.
    const stopped = this.#agentsStoppedSince != null;
    const stoppedReplies = stopped
      ? reachOnlyWorkSession(sink, "stopped", hostCapabilities.supportsHarnessCatalogReconciled)
      : undefined;
    const updateReplies = reachOnlyWorkSession(
      sink,
      "update",
      hostCapabilities.supportsHarnessCatalogReconciled,
    );
    const modules = new Map<RunnerAuxiliaryModule, OpenedRunnerModule>();
    const moduleLifetime = new AbortController();
    const moduleSignal = AbortSignal.any([signal, moduleLifetime.signal]);
    const supervision = handlers.map(({ handler, module }) =>
      this.#superviseModule(module, handler, socket, modules, moduleSignal),
    );
    const sendHeartbeat = (): void => {
      // The frame is built inside the promise: reading what this Runner is
      // busy with and stamping the fence are part of the send, so a failure in
      // either is a rejected send rather than a throw the timer cannot catch.
      void Promise.resolve()
        .then(() => {
          const machine = this.#sampleMachine();
          const disk = this.#machineFacts.workspaceDisk?.();
          return sink.send({
            ...work.activity(),
            ...(machine ? { machine } : {}),
            ...(welcome.acceptsWorkspaceDisk && disk ? { workspaceDisk: disk } : {}),
            sentAt: this.#fence.heartbeatTimestamp(),
            type: "runner.heartbeat",
          });
        })
        .catch(() => socket.close(1011, "Heartbeat failed"));
    };
    const heartbeat = setInterval(() => {
      if (socket.readyState !== WebSocket.OPEN) return;
      sendHeartbeat();
      for (const module of modules.values()) void this.#moduleHeartbeat(module);
    }, welcome.heartbeatIntervalMs);
    heartbeat.unref();
    let wakeProbeTimer: NodeJS.Timeout | undefined;
    const clearWakeProbe = (): void => {
      if (!wakeProbeTimer) return;
      clearTimeout(wakeProbeTimer);
      wakeProbeTimer = undefined;
    };
    const wakeActive = (): void => {
      if (wakeProbeTimer) return;
      if (socket.readyState === WebSocket.OPEN) {
        sendHeartbeat();
        for (const module of modules.values()) void this.#moduleHeartbeat(module);
      }
      // After a long sleep either heartbeat can find an expired lease and start a close.
      // The old network may never answer that handshake. Keep the wake deadline through it.
      wakeProbeTimer = setTimeout(() => {
        wakeProbeTimer = undefined;
        if (socket.readyState === WebSocket.CLOSED) return;
        this.#wakeReconnect = true;
        this.#logger.info("Host connection did not answer wake probe; reconnecting");
        socket.terminate();
      }, this.#wakeProbeTimeoutMs);
      wakeProbeTimer.unref();
    };
    this.#wakeActiveConnection = wakeActive;
    // A wake during setup could not probe this socket yet, so probe it now.
    if (this.#wakeReconnect && socket.readyState === WebSocket.OPEN && !signal.aborted) {
      this.#wakeReconnect = false;
      wakeActive();
    }
    const reportDeviceFacts = welcome.acceptsDeviceFacts
      ? this.#deviceFactsReporter(socket)
      : undefined;
    const exit = welcome.acceptsBrowserExit ? this.#browserExit : undefined;
    const exitFence = this.#fence.fence;
    exit?.listen((report) => {
      if (!this.#fence.accepts(exitFence)) return;
      void sendWireMessage(socket, { ...exitFence, type: "runner.browser-exit", report }).catch(
        () => undefined,
      );
    });
    const stopGrantsWatch =
      reportDeviceFacts && this.#computerUse?.onGrantsChanged(reportDeviceFacts);
    // Populate live macOS permissions asynchronously now
    // that registration has succeeded, so helper install/launch never stalls connect.
    if (this.#computerUseOnMac && this.#computerUse) reportDeviceFacts?.();
    let initialAttachError: unknown;
    // The Host hears the first settings.json read, then every Run this Runner
    // holds, and answers which continue here before it dispatches anything.
    // Run this concurrently with the inbound frame loop so `host.auxiliary.ticket`
    // (browser / integrations / shell streams) and control frames are never
    // head-of-line blocked waiting for Agent home initialization.
    const initialAttach = (async () => {
      await work.initialReports();
      if (serveSignal.aborted) return;
      const firings =
        welcome.acceptsAutomationScripts === true ? work.attachFiringInventory?.() : undefined;
      await sink.send({
        complete: true,
        executions: work.attachInventory(),
        ...(firings && firings.length > 0 ? { firings } : {}),
        type: "runner.executions.attach",
      });
    })();
    void initialAttach.catch((error: unknown) => {
      initialAttachError = error;
      if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
        socket.close(1011, "Initial runner reports failed");
      }
    });
    const dispatcher = new FencedInboundDispatcher({
      accepts: (fence: RunnerConnectionFence) => this.#fence.accepts(fence),
      fence: hostMessageFence,
      handle: async (message: PostAuthenticationHostMessage) => {
        switch (message.type) {
          case "host.browser-exit":
            exit?.control(message.control);
            break;
          case "host.device.look":
            reportDeviceFacts?.({ fresh: true, ...(message.force ? { force: true } : {}) });
            break;
          case "host.welcome":
            throw new Error("Host repeated the Runner authentication handshake");
          case "host.connection.lease-renewed":
            this.#fence.renew(message.connectionLeaseExpiresAt);
            break;
          case "host.auxiliary.ticket":
            this.#acceptModuleTicket(message);
            break;
          case "host.grants.credentials":
            // An answer that arrives after its request gave up changes nothing.
            this.#credentialWaiters.get(message.requestId)?.(
              message.result.status === "issued"
                ? message.result.credentials
                : message.result.status === "refused"
                  ? null
                  : undefined,
            );
            this.#credentialWaiters.delete(message.requestId);
            break;
          case "host.stopping.recorded":
            this.#stoppingWaiters.get(message.requestId)?.();
            break;
          case "host.proxy-token.renewed":
            this.#proxyTokenWaiters.get(message.requestId)?.({
              browserCdp: message.browserCdp,
              mcp: message.mcp,
              ...(message.reason !== undefined ? { reason: message.reason } : {}),
            });
            this.#proxyTokenWaiters.delete(message.requestId);
            break;
          case "host.plugins.sync":
            this.#pluginSync?.apply(message);
            this.#onPluginsSync?.(message);
            break;
          default:
            if (stoppedReplies && !stoppedWorkAllowed[message.type])
              await stoppedReplies.handle(message);
            else if (this.#updateHeld() && !finishingWork(message))
              await updateReplies.handle(message);
            else await work.handle(message);
        }
      },
    });
    try {
      for (;;) {
        const next = await iterator.next();
        if (next.done) {
          if (initialAttachError !== undefined) throw initialAttachError;
          return;
        }
        // A queued frame cannot rescue a socket already waiting for the closing handshake.
        if (socket.readyState === WebSocket.OPEN) clearWakeProbe();
        const message = parseHostFrame(next.value);
        if (message.type === "host.challenge") {
          throw new Error("Host repeated the Runner authentication handshake");
        }
        if (message.type === "host.error") {
          throw new Error(`Host protocol error: ${message.error.message}`);
        }
        await dispatcher.dispatch(message);
      }
    } finally {
      clearWakeProbe();
      if (this.#wakeActiveConnection === wakeActive) this.#wakeActiveConnection = undefined;
      exit?.listen(undefined);
      stopGrantsWatch?.();
      clearInterval(heartbeat);
      const closedError = new Error("Runner connection closed");
      serveLifetime.abort(closedError);
      moduleLifetime.abort(closedError);
      for (const waiter of this.#ticketWaiters.values()) {
        waiter.reject(closedError);
      }
      this.#ticketWaiters.clear();
      this.#credentialWaiters.clear();
      for (const recorded of this.#stoppingWaiters.values()) recorded();
      this.#stoppingWaiters.clear();
      this.#proxyTokenWaiters.clear();
      await dispatcher.abortAndDrain(closedError);
      await Promise.allSettled(supervision);
      await work.close();
      await withTimeout(
        initialAttach.catch(() => undefined),
        250,
        {
          timeoutError: () => new Error("Initial attach cleanup timed out"),
        },
      ).catch(() => undefined);
    }
  }
}

/** What the heartbeat says this Runner is busy with. */
type RunnerHeartbeatActivity = Pick<
  Extract<RunnerOperationalReport, { readonly type: "runner.heartbeat" }>,
  "activeRunIds" | "activeTriggerOccurrenceIds" | "activeWatchActivationIds"
>;

/** The Host messages that address work rather than the connection itself. */
type RunnerWorkMessage = Exclude<
  PostAuthenticationHostMessage,
  {
    readonly type:
      | "host.welcome"
      | "host.connection.lease-renewed"
      | "host.auxiliary.ticket"
      | "host.browser-exit"
      | "host.device.look"
      | "host.plugins.sync"
      | "host.stopping.recorded";
  }
>;

// A planned restart can have live Runs. Keep their receipts, lease decisions
// and Stop commands flowing while admission is closed to new work.
function finishingWork(message: RunnerWorkMessage): boolean {
  switch (message.type) {
    case "host.command":
      return (
        message.command.type === "run.interrupt" ||
        message.command.type === "trigger.interrupt" ||
        message.command.type === "node.stop"
      );
    case "host.executions.acked":
    case "host.executions.attached":
    case "host.executions.renewed":
    case "host.runs.revoked":
    case "host.thread.stop.recheck":
    case "host.background-report.ack":
      return true;
    default:
      return false;
  }
}

export const stoppedWorkAllowed = {
  "host.app.cancel": false,
  "host.app.connect": false,
  "host.app.preview": false,
  "host.app.start": false,
  "host.app.stop": false,
  "host.apps.sync": false,
  "host.background-report.ack": true,
  "host.background-text": false,
  "host.background-work.read": true,
  "host.background-work.stop": true,
  "host.service.stop": true,
  "host.command": false,
  "host.discover-model-servers": true,
  "host.mcp-servers": true,
  "host.executions.acked": true,
  "host.executions.attached": true,
  "host.executions.renewed": true,
  "host.harness-authentication": true,
  "host.home-files.cancel": true,
  "host.home-files.download": true,
  "host.home-files.instructions": true,
  "host.home-files.list": true,
  "host.home-files.interface": true,
  "host.home-files.pack": true,
  "host.home-files.put": false,
  "host.home-files.reply": false,
  "host.home-files.copy": true,
  "host.home-files.read": true,
  "host.home-files.resolve": true,
  "host.home-files.search": true,
  "host.home-files.write": false,
  "host.inspect-harnesses": true,
  "host.live.readers": true,
  "host.live.resync": false,
  "host.output-image.upload": false,
  "host.reconcile-harnesses": true,
  "host.run-file.cancel": false,
  "host.run-file.receive": false,
  "host.run-file.send": false,
  "host.runs.revoked": true,
  "host.thread.stop.recheck": true,
  "host.voice": false,
} satisfies Record<
  Exclude<
    RunnerWorkMessage["type"],
    "host.grants.credentials" | "host.proxy-token.renewed" | "host.device.look"
  >,
  boolean
>;

type HarnessCatalogRequest = Extract<
  RunnerWorkMessage,
  { readonly type: "host.reconcile-harnesses" | "host.inspect-harnesses" }
>;

/**
 * What a connection does with the Host messages that address work.
 *
 * A computer that runs agents routes them into its Runtime. A reach-only
 * computer has none, and answers each message as refused rather than throwing:
 * throwing would drop the connection and with it the shell sessions this Runner
 * exists to carry, and the Host would send the same message again on reconnect.
 */
interface RunnerWorkSession {
  activity(): RunnerHeartbeatActivity;
  /**
   * Whether no command or reconcile the Host sent is still waiting its turn.
   * One that is — a trigger queued behind a slow reconcile — would be admitted
   * and then cancelled by a reconnect.
   */
  settled(): boolean;
  idle(): boolean;
  /** Every Run this Runner holds, announced before any other work on a connection. */
  attachInventory(): Extract<
    RunnerOperationalReport,
    { readonly type: "runner.executions.attach" }
  >["executions"];
  attachFiringInventory?(): NonNullable<
    Extract<RunnerOperationalReport, { readonly type: "runner.executions.attach" }>["firings"]
  >;
  /** What the Host must hear before it dispatches anything: the first read of settings.json. */
  initialReports(): Promise<void>;
  handle(message: RunnerWorkMessage): Promise<void>;
  /** Stops accepting work and waits for whatever is already in flight. */
  close(): Promise<void>;
}

interface AgentsWorkSessionOptions {
  readonly hostTransport: HostTransport;
  readonly agents: RunnerAgentsConnection;
  /** The Agent home this computer hosts, as the Host's welcome named it. */
  readonly agentHome?: ComputerFolder | undefined;
  readonly agentHomeIsProvisional?: boolean;
  /** Opensteer moved here: the Host's copy of Agent home, placed once before it is reported. */
  readonly agentHomeHandover?: AgentHomeHandoverOffer;
  readonly signFileTransfer?: (payload: string) => string;
  /** Whether the connected Host confirmed support for `run.retry` events on welcome. */
  readonly runRetryEvents?: boolean | undefined;
  /** Whether the connected Host confirmed support for `message-phase-v1` on welcome. */
  readonly messagePhaseEvents?: boolean | undefined;
  /** Whether the connected Host confirmed support for `runner.run-working` on welcome. */
  readonly acceptsRunPlacement?: boolean | undefined;
  readonly acceptsRunWorking?: boolean | undefined;
  readonly environmentId: () => EnvironmentId;
  readonly fail: (reason: string) => void;
  readonly fence: RunnerConnectionFenceLedger;
  /** Where a failure the Host cannot see is told: the Host only ever hears its report. */
  readonly logger?: RunnerLogger;
  /** Sends a heartbeat now rather than at the next interval. */
  readonly heartbeatNow: () => void;
  readonly signal: AbortSignal;
  readonly sink: CausallyOrderedRunnerSink;
  /** False when connected to an older Host whose strict catalog schema predates `reconciled`. */
  readonly supportsHarnessCatalogReconciled?: boolean;
  /** False when connected to an older Host whose strict window schema predates `providerIds`. */
  readonly supportsUsageWindowProviderIds?: boolean;
  readonly supportsCatalogSignInAge?: boolean;
  /** Whether the connected Host keeps what a task leaves running (`runner.background-work`). */
  readonly supportsTaskWork?: boolean;
  /** Whether it keeps the services tasks set up here (`runner.services`). */
  readonly supportsKeptServices?: boolean;
}

/** One connection's worth of agent work: harness catalogs, commands, storage. */
export class AgentsWorkSession implements RunnerWorkSession {
  readonly #fileRequests = new Map<string, AbortController>();
  readonly #homeFileRequests = new Map<string, AbortController>();
  readonly #outputImagePublishes = new Map<
    string,
    {
      readonly resolve: (response: HostOutputImageUpload) => void;
    }
  >();
  readonly #homeFiles: HomeFilesHandler | undefined;
  readonly #outputImageTransfers: HomeFilesTransferClient;
  #pendingAppSync = 0;
  readonly #appRequests = new Map<string, { appId: string; controller: AbortController }>();
  readonly #options: AgentsWorkSessionOptions;
  readonly #lifetime = new AbortController();
  readonly #signal: AbortSignal;
  readonly #catalogAttempts = new Map<
    string,
    Promise<{ readonly catalogs: readonly HarnessInstanceCatalog[]; readonly reconciled?: boolean }>
  >();
  /**
   * Monotonic reconciliation epoch bumped whenever an authoritative
   * `host.reconcile-harnesses` changes the desired profile set. Adjacent
   * identical reconciliations can still coalesce, while an intervening change
   * (`[A] -> [A,B] -> [A]`) fences deduplication so the superseded `[A]` attempt
   * can never acknowledge the later `[A]` reconciliation.
   */
  #reconcileEpoch = 0;
  #lastReconcileDesiredFingerprint: string | undefined;
  readonly #catalogResponses = new Map<Promise<void>, ReadonlySet<HarnessInstanceId>>();
  readonly #authenticationResponses = new Set<Promise<void>>();
  /** Renewed keys on their way into place, which keep nobody waiting and no computer awake. */
  readonly #keyRenewals = new Set<Promise<void>>();
  readonly #modelServerResponses = new Set<Promise<void>>();
  readonly #mcpServerResponses = new Set<Promise<void>>();
  readonly #commandResponses = new Set<Promise<void>>();
  readonly #invalidatedHarnesses = new Set<HarnessInstanceId>();
  readonly #unsubscribePreparation: () => void;
  readonly #unsubscribeSignIn: () => void;
  readonly #unobserveApps: () => void;
  /**
   * Admit commands against the profile set they follow. Engine controls keep
   * their receipts in flight without holding up Stop or revocation.
   */
  readonly #voiceResponses = new Set<Promise<void>>();
  readonly #initialSkills: Promise<void>;
  readonly #initialSettings: Promise<void>;
  #ordered: Promise<void> = Promise.resolve();
  #orderedPending = 0;

  constructor(options: AgentsWorkSessionOptions) {
    this.#options = options;
    options.agents.runtime.setHostRunRetryEvents(options.runRetryEvents === true);
    options.agents.runtime.setHostMessagePhaseEvents(options.messagePhaseEvents === true);
    options.agents.runtime.setHostRunWorking(options.acceptsRunWorking === true);
    // An older Host never says who reads, and each one says it anew on its own connection.
    options.agents.runtime.setLiveReaders(null);
    options.agents.runtime.setHostBackgroundWork(options.supportsTaskWork === true);
    options.agents.runtime.setHostServices(
      options.supportsKeptServices === true ? options.environmentId() : undefined,
    );
    options.agents.runtime.setHostRunPlacement(options.acceptsRunPlacement === true);
    this.#signal = AbortSignal.any([options.signal, this.#lifetime.signal]);
    this.#outputImageTransfers = createHttpHomeFilesTransferClient(
      options.hostTransport,
      (binding, id, method) =>
        options.signFileTransfer?.(runFileTransferProofPayload(binding, id, method)),
    );
    const homeFileOptions =
      options.agents.runFileOptions ?? options.agents.runtime.homeFileOptions?.();
    if (homeFileOptions && options.signFileTransfer) {
      this.#homeFiles = new HomeFilesHandler({
        ...homeFileOptions,
        replyFolders: options.agents.runtime.replyFolders,
        transfers: this.#outputImageTransfers,
      });
      options.sink.setOutputImagePublisher((image, signal) =>
        this.#publishOutputImage(image, signal),
      );
    }
    options.agents.runtime.observeAgentHomeSkills(async (bindingGeneration, scan) => {
      await this.#reportSkills(
        bindingGeneration,
        scan
          ? { status: "complete", skills: [...scan.metadata], warnings: [...scan.warningCodes] }
          : { status: "failed", reason: "unreadable" },
      );
    });
    this.#initialSettings = this.#initializeAgentHome(options.agentHome).catch(() => undefined);
    this.#initialSkills = Promise.resolve();
    this.#unobserveApps = options.agents.runtime.appServers.observe((state) =>
      this.#reportAppState(state),
    );
    this.#unsubscribePreparation = options.agents.runtime.subscribeHarnessPreparation(
      (harnessInstanceId) => {
        this.#invalidatedHarnesses.add(harnessInstanceId);
        this.#flushPreparationNotifications();
      },
    );
    // Sign-in invalidates even an inspection in flight. Send it immediately
    // so the Home can reject the older result.
    this.#unsubscribeSignIn = options.agents.runtime.subscribeHarnessSignIn((id) =>
      this.#invalidateCatalog(id),
    );
  }

  activity(): RunnerHeartbeatActivity {
    const runtime = this.#options.agents.runtime;
    return {
      activeRunIds: [...runtime.executionLeaseRunIds()],
      activeTriggerOccurrenceIds: [...runtime.activeTriggerOccurrenceIds()],
      activeWatchActivationIds: [...runtime.activeWatchActivationIds()],
    };
  }

  initialReports(): Promise<void> {
    return this.#initialSettings;
  }

  attachInventory(): ReturnType<RunnerWorkSession["attachInventory"]> {
    return this.#options.agents.runtime.attachInventory();
  }

  attachFiringInventory(): ReturnType<NonNullable<RunnerWorkSession["attachFiringInventory"]>> {
    return this.#options.agents.runtime.attachFiringInventory();
  }

  async handle(message: RunnerWorkMessage): Promise<void> {
    switch (message.type) {
      case "host.background-text":
        void this.#options.agents.runtime
          .generateBackgroundText(message)
          .then((result) =>
            this.#options.sink.send({
              type: "runner.background-text-result",
              attemptId: message.attemptId,
              result,
            }),
          )
          .catch(() => undefined);
        return;
      case "host.reconcile-harnesses":
      case "host.inspect-harnesses":
        this.#answerCatalogRequest(message);
        return;
      case "host.harness-authentication":
        this.#answerAuthenticationRequest(message);
        return;
      case "host.voice":
        this.#answerVoiceRequest(message);
        return;
      case "host.discover-model-servers":
        this.#answerModelServerRequest(message);
        return;
      case "host.mcp-servers":
        this.#answerMcpServerRequest(message);
        return;
      case "host.command": {
        const command = message.command;
        if (command.type === "run.interrupt")
          this.#options.agents.runtime.fenceRequestAnswers(command.runId, command);
        void this.#inOrder(async () => {
          const response = this.#options.sink
            .applyCommand(command, () =>
              this.#options.agents.runtime.handleCommand(command, this.#options.sink),
            )
            .finally(() => this.#commandResponses.delete(response));
          this.#commandResponses.add(response);
          if (
            command.type === "run.steer" ||
            command.type === "request.resolve" ||
            command.type === "node.stop"
          ) {
            void response.catch((error: unknown) =>
              this.#options.fail(`Runner command failed: ${safeErrorMessage(error)}`.slice(0, 120)),
            );
            return;
          }
          await response;
          // Admission alone cannot start execution: this heartbeat requests
          // the first lease grant measured from a moment the Runner chose.
          if (command.type === "run.execute") this.#options.heartbeatNow();
        }).catch((error: unknown) =>
          this.#options.fail(`Runner command failed: ${safeErrorMessage(error)}`.slice(0, 120)),
        );
        return;
      }
      // Apply the Host's lease decisions before later commands. Disk reconciliation
      // and replay are queued per Run, so Stop and revocation can proceed.
      case "host.executions.attached": {
        void this.#inOrder(() =>
          this.#options.agents.runtime.attach(message, this.#options.sink),
        ).catch((error: unknown) =>
          this.#options.fail(`Runner reattach failed: ${safeErrorMessage(error)}`.slice(0, 120)),
        );
        return;
      }
      case "host.live.resync":
        this.#options.agents.runtime.resynchronizeLive(message.runId);
        return;
      case "host.live.readers":
        this.#options.agents.runtime.setLiveReaders(new Set(message.runIds));
        return;
      case "host.background-report.ack":
        this.#options.agents.runtime.acknowledgeBackgroundReport(message.reportId);
        return;
      case "host.service.stop":
        // Ending one can take as long as it is given to end. Nothing waits for it.
        void this.#options.agents.runtime.stopKeptService(message.threadId, message.name);
        return;
      case "host.background-work.stop":
        // Takes hold before any Run sent after it, which waits for the engine to end. Nothing
        // else waits.
        void this.#inOrder(async () => {
          void this.#options.agents.runtime.stopBackgroundWork(message.threadId, message.through);
        });
        return;
      case "host.background-work.read":
        void this.#options.sink
          .send({
            type: "runner.background-work.output",
            requestId: message.requestId,
            output: this.#options.agents.runtime.readBackgroundWork(message.threadId),
          })
          .catch(() => this.#options.fail("Background output response failed"));
        return;
      case "host.thread.stop.recheck": {
        void this.#options.agents.runtime
          .recheckThreadStop(message.threadId)
          .then(
            ({ proven }) =>
              this.#options.sink.send({
                type: "runner.thread.stop.recheck.result",
                requestId: message.requestId,
                proven,
              }),
            () =>
              this.#options.sink.send({
                type: "runner.thread.stop.recheck.result",
                requestId: message.requestId,
                proven: false,
              }),
          )
          .catch(() => undefined);
        return;
      }
      case "host.executions.acked":
        this.#options.agents.runtime.acknowledge(message.acks, message.firingAcks);
        return;
      case "host.executions.renewed":
        this.#options.agents.runtime.renewLeases(message);
        return;
      case "host.proxy-token.renewed":
        return;
      // In order with commands: a revocation names Runs the Host saw this
      // connection execute, so it must never overtake the execute it follows.
      case "host.runs.revoked": {
        const { revocations } = message;
        for (const { runId } of revocations)
          this.#options.agents.runtime.fenceRequestAnswers(runId);
        void this.#inOrder(async () => {
          this.#options.agents.runtime.revokeRuns(revocations);
        }).catch((error: unknown) =>
          this.#options.fail(`Runner revocation failed: ${safeErrorMessage(error)}`.slice(0, 120)),
        );
        return;
      }
      case "host.run-file.receive":
      case "host.run-file.send":
      case "host.run-file.cancel":
        void this.#answerRunFileRequest(message).catch(() =>
          this.#options.fail("File response failed"),
        );
        return;
      case "host.home-files.reply":
      case "host.home-files.list":
      case "host.home-files.read":
      case "host.home-files.resolve":
      case "host.home-files.search":
      case "host.home-files.download":
      case "host.home-files.write":
      case "host.home-files.put":
      case "host.home-files.instructions":
      case "host.home-files.interface":
      case "host.home-files.pack":
      case "host.home-files.copy":
      case "host.home-files.cancel":
        if (!this.#options.signFileTransfer) return;
        // An automatic interface update includes collecting the built files. Pending
        // requests still prevent sleep, but the update and cleanup need no idle grace.
        if (
          message.type !== "host.home-files.interface" &&
          message.type !== "host.home-files.cancel" &&
          !("root" in message && message.root === "interface-update")
        )
          this.#options.agents?.runtime.asked();
        void this.#answerHomeFileRequest(message).catch(() =>
          this.#options.fail("Home file response failed"),
        );
        return;
      case "host.output-image.upload": {
        const waiter = this.#outputImagePublishes.get(message.requestId);
        // The upload remains in flight until the transfer itself finishes.
        waiter?.resolve(message);
        return;
      }
      case "host.app.start":
      case "host.app.connect":
      case "host.app.preview":
      case "host.app.stop":
      case "host.app.cancel":
        void this.#answerAppRequest(message).catch(() => this.#options.fail("App response failed"));
        return;
      case "host.apps.sync":
        this.#pendingAppSync++;
        void this.#answerAppsSync(message)
          .finally(() => {
            this.#pendingAppSync--;
          })
          .catch(() => this.#options.fail("App response failed"));
        return;
    }
  }

  async close(): Promise<void> {
    this.#unsubscribePreparation();
    this.#unsubscribeSignIn();
    this.#unobserveApps();
    this.#options.sink.setOutputImagePublisher(undefined);
    this.#options.agents.runtime.observeAgentHomeSkills(undefined);
    void this.#options.agents.runtime.observeAgentHomeSettings(undefined);
    this.#lifetime.abort(new Error("Host connection stopped"));
    for (const controller of this.#homeFileRequests.values()) controller.abort();
    this.#homeFileRequests.clear();
    const filesClosed = this.#homeFiles?.close().catch(() => undefined);
    this.#outputImagePublishes.clear();
    await withTimeout(
      Promise.allSettled([
        this.#ordered.then(() => Promise.allSettled(this.#commandResponses)),
        this.#initialSkills,
        this.#initialSettings,
        ...this.#catalogResponses.keys(),
        ...this.#authenticationResponses,
        ...this.#keyRenewals,
        ...this.#modelServerResponses,
        ...this.#mcpServerResponses,
        ...this.#voiceResponses,
      ]),
      connectionOperationStopWaitMs,
      { timeoutError: () => new Error("Runner connection cleanup timed out") },
    ).catch(() => undefined);
    // The next connection can resume or remove the same copy folder as soon as we return.
    await filesClosed;
  }

  settled(): boolean {
    return this.#orderedPending === 0 && this.#commandResponses.size === 0;
  }

  idle(): boolean {
    return (
      this.settled() &&
      this.#fileRequests.size === 0 &&
      this.#homeFileRequests.size === 0 &&
      this.#appRequests.size === 0 &&
      this.#pendingAppSync === 0 &&
      this.#outputImagePublishes.size === 0 &&
      this.#catalogResponses.size === 0 &&
      this.#modelServerResponses.size === 0 &&
      this.#mcpServerResponses.size === 0 &&
      this.#authenticationResponses.size === 0 &&
      this.#voiceResponses.size === 0
    );
  }

  /** Orders admission without awaiting engine controls already in flight. */
  #inOrder<T>(work: () => Promise<T>): Promise<T> {
    if (this.#orderedPending + this.#commandResponses.size >= maximumQueuedInboundItems) {
      throw new Error("Runner has too many pending commands");
    }
    this.#orderedPending += 1;
    const result = this.#ordered.then(work);
    this.#ordered = result.then(
      () => undefined,
      () => undefined,
    );
    void this.#ordered.then(() => {
      this.#orderedPending -= 1;
    });
    return result;
  }

  #answerCatalogRequest(message: HarnessCatalogRequest): void {
    if (this.#catalogResponses.size >= maximumQueuedInboundItems) {
      throw new Error("Runner has too many pending harness catalog requests");
    }
    const runtime = this.#options.agents.runtime;
    const inspected =
      message.type === "host.reconcile-harnesses" && message.inspect !== undefined
        ? message.harnesses.filter((harness) => message.inspect?.includes(harness.id))
        : message.harnesses;
    const desiredFingerprint = JSON.stringify(message.harnesses);
    const fingerprint = JSON.stringify([message.harnesses, inspected]);
    const isReconcile = message.type === "host.reconcile-harnesses";
    if (isReconcile && this.#lastReconcileDesiredFingerprint !== desiredFingerprint) {
      this.#reconcileEpoch += 1;
      this.#lastReconcileDesiredFingerprint = desiredFingerprint;
    }
    const epoch = this.#reconcileEpoch;
    const key = `${epoch}:${message.type}:${fingerprint}`;
    let attempt =
      this.#catalogAttempts.get(key) ??
      (isReconcile
        ? undefined
        : this.#catalogAttempts.get(`${epoch}:host.reconcile-harnesses:${fingerprint}`));
    if (!attempt) {
      // The Host reconciles on every connect, so an escaping failure here
      // must become per-profile error catalogs instead of a reconnect loop.
      const failed = (error: unknown) => inspected.map((harness) => errorCatalog(harness, error));
      if (isReconcile) {
        const reconciled = this.#inOrder(() => runtime.reconcileHarnesses(message.harnesses));
        attempt = reconciled.then(
          async () => ({
            catalogs:
              inspected.length === 0
                ? []
                : await runtime.inspectHarnesses(inspected, this.#signal).catch(failed),
            reconciled: true,
          }),
          (error) => ({
            catalogs: failed(error),
            reconciled: false,
          }),
        );
      } else {
        attempt = runtime
          .inspectHarnesses(message.harnesses, this.#signal)
          .catch(failed)
          .then((catalogs) => ({ catalogs }));
      }
      this.#catalogAttempts.set(key, attempt);
      const forget = () => {
        if (this.#catalogAttempts.get(key) === attempt) this.#catalogAttempts.delete(key);
      };
      void attempt.then(forget, forget);
    }
    const inspectedIds = new Set(inspected.map((harness) => harness.id));
    const response = attempt
      .then(async (result) => {
        if (this.#signal.aborted) return;
        const wireCatalogs = result.catalogs.map((item) => {
          const catalog =
            this.#options.supportsUsageWindowProviderIds === false
              ? stripUsageWindowProviderIds(item)
              : item;
          if (!this.#options.supportsCatalogSignInAge || catalog.status !== "ready") return catalog;
          // Measure at send time, including time spent inspecting or sharing a capture.
          const signInAgeMs = runtime.signInAgeMs(catalog.harnessInstanceId, catalog.driverKind);
          return signInAgeMs === undefined ? catalog : { ...catalog, signInAgeMs };
        });
        await this.#options.sink.send({
          catalogs: wireCatalogs,
          ...(message.type === "host.reconcile-harnesses" &&
          this.#options.supportsHarnessCatalogReconciled &&
          result.reconciled !== undefined
            ? { reconciled: result.reconciled }
            : {}),
          requestId: message.requestId,
          type: "runner.harness-catalog",
        });
      })
      .finally(() => {
        this.#catalogResponses.delete(response);
        this.#flushPreparationNotifications();
      });
    this.#catalogResponses.set(response, inspectedIds);
    void response.catch(() => this.#options.fail("Harness catalog response failed"));
  }

  #answerVoiceRequest(message: Extract<RunnerWorkMessage, { readonly type: "host.voice" }>): void {
    if (this.#voiceResponses.size >= maximumQueuedInboundItems)
      throw new Error("Too many voice requests");
    const response = this.#options.agents.runtime
      .voice(message.userId, message.command)
      .then(async (result) => {
        if (!this.#signal.aborted)
          await this.#options.sink.send({
            type: "runner.voice",
            requestId: message.requestId,
            result,
          });
      })
      .finally(() => this.#voiceResponses.delete(response));
    this.#voiceResponses.add(response);
    void response.catch(() => this.#options.fail("Voice response failed"));
  }

  #answerModelServerRequest(
    message: Extract<RunnerWorkMessage, { readonly type: "host.discover-model-servers" }>,
  ): void {
    if (this.#modelServerResponses.size >= maximumQueuedInboundItems) {
      throw new Error("Runner has too many pending model server requests");
    }
    const response = this.#options.agents.runtime
      .discoverModelServers(message.address, this.#signal)
      .then(
        (servers) => ({ servers: [...servers] }),
        (error: unknown) => ({
          error: safeErrorMessage(error).slice(0, 500) || "Model servers could not be read",
          servers: [],
        }),
      )
      .then(async (result) => {
        if (this.#signal.aborted) return;
        await this.#options.sink.send({
          ...result,
          requestId: message.requestId,
          type: "runner.model-servers",
        });
      })
      .finally(() => this.#modelServerResponses.delete(response));
    this.#modelServerResponses.add(response);
    void response.catch(() => this.#options.fail("Model server response failed"));
  }

  #answerMcpServerRequest(
    message: Extract<RunnerWorkMessage, { readonly type: "host.mcp-servers" }>,
  ): void {
    if (this.#mcpServerResponses.size >= maximumQueuedInboundItems) {
      throw new Error("Runner has too many pending MCP server requests");
    }
    const { runtime } = this.#options.agents;
    const answer = message.change
      ? runtime.setMcpServer(message.harness, message.change).then(() => [])
      : runtime.listMcpServers(message.harness);
    const response = answer
      .then(
        (servers) => ({ servers: [...servers] }),
        (error: unknown) => ({
          error: safeErrorMessage(error).slice(0, 500) || "MCP servers could not be read",
          servers: [],
        }),
      )
      .then(async (result) => {
        if (this.#signal.aborted) return;
        await this.#options.sink.send({
          ...result,
          requestId: message.requestId,
          type: "runner.mcp-servers",
        });
      })
      .finally(() => this.#mcpServerResponses.delete(response));
    this.#mcpServerResponses.add(response);
    void response.catch(() => this.#options.fail("MCP server response failed"));
  }

  #answerAuthenticationRequest(
    message: Extract<RunnerWorkMessage, { readonly type: "host.harness-authentication" }>,
  ): void {
    if (this.#authenticationResponses.size >= maximumQueuedInboundItems) {
      throw new Error("Runner has too many pending harness authentication requests");
    }
    const target = harnessAuthenticationTarget(message.request);
    const responses = this.#options.agents.runtime.renewsKey(message.request)
      ? this.#keyRenewals
      : this.#authenticationResponses;
    const response = this.#options.agents.runtime
      .handleHarnessAuthentication(message.request, this.#signal)
      .catch((error: unknown) => ({
        ...target,
        state: {
          detail: safeErrorMessage(error).slice(0, 500),
          status: "failed" as const,
        },
      }))
      .then(async (result) => {
        if (this.#signal.aborted) return;
        await this.#options.sink.send({
          ...result,
          requestId: message.requestId,
          type: "runner.harness-authentication",
        });
      })
      .finally(() => responses.delete(response));
    responses.add(response);
    void response.catch(() => this.#options.fail("Harness authentication response failed"));
  }

  async #answerRunFileRequest(request: HostRunFileRequest): Promise<void> {
    const { bootId, connectionGeneration, connectionId, connectionLeaseId, runnerId } = request;
    const echo = {
      bootId,
      connectionGeneration,
      connectionId,
      connectionLeaseId,
      runnerId,
      type: "runner.run-file.result" as const,
      requestId: request.requestId,
    };
    let controller: AbortController | undefined;
    try {
      if (!sameRunnerConnectionFence(request, this.#options.fence.fence))
        throw new Error("This Runner connection has changed; retry from the current task.");
      if (request.type === "host.run-file.cancel") {
        const pending = this.#fileRequests.get(request.requestId);
        if (pending) {
          pending.abort();
          return;
        }
        await this.#options.sink.send({ ...echo, ok: true, paths: [] });
        return;
      }
      if (this.#fileRequests.size >= 20)
        throw new RunFileError("File transfers are busy; retry when one finishes.");
      if (this.#fileRequests.has(request.requestId))
        throw new Error("A file request with this identity is already running.");
      controller = new AbortController();
      this.#fileRequests.set(request.requestId, controller);
      const signal = AbortSignal.any([
        this.#signal,
        controller.signal,
        AbortSignal.timeout(computerAppMaxTimeoutMs),
      ]);
      const fileOptions = this.#options.agents.runFileOptions;
      if (!fileOptions) throw new Error("Update this Runner to move files.");
      const files = new RunFiles({
        ...fileOptions,
        proof: (id, method) =>
          this.#options.signFileTransfer?.(runFileTransferProofPayload(request, id, method)),
        hostTransport: this.#options.hostTransport,
      });
      const paths = await this.#options.agents.runtime.withRunFiles(
        request.execution,
        signal,
        async (access) => {
          const paths: string[] = [];
          if (request.type === "host.run-file.receive") {
            for (const transfer of request.transfers)
              paths.push(
                await files.install(
                  await files.download(transfer, access.signal),
                  join(access.directory, "exports"),
                  access.signal,
                ),
              );
          } else {
            for (const file of request.files)
              await files.upload(
                file.transfer,
                await files.source(file.path, access),
                access.signal,
              );
          }
          return paths;
        },
      );
      await this.#options.sink.send({ ...echo, ok: true, paths });
    } catch (error) {
      await this.#options.sink.send({
        ...echo,
        ok: false,
        message:
          error instanceof RunFileError
            ? error.message
            : "File movement failed. Use a regular file inside Agent home, smaller than 2 GiB, and retry from the current execution.",
      });
    } finally {
      if (controller && this.#fileRequests.get(request.requestId) === controller)
        this.#fileRequests.delete(request.requestId);
    }
  }

  async #initializeAgentHome(
    agentHome: ComputerFolder | undefined,
    retrying = false,
    attempt = 0,
  ): Promise<void> {
    let resolvedHome = agentHome;
    if (agentHome && typeof this.#options.agents.runtime.ensureAgentHome === "function") {
      try {
        const canonicalPath = await this.#options.agents.runtime.ensureAgentHome(
          agentHome,
          this.#signal,
          !this.#options.agentHomeIsProvisional,
        );
        resolvedHome = { ...agentHome, path: canonicalPath };
        const handover = this.#options.agentHomeHandover;
        if (handover) await this.#placeAgentHomeHandover(canonicalPath, handover);
        if (this.#homeFiles && !this.#signal.aborted) {
          const rootIdentity = await this.#homeFiles.initializeAgentHome(
            canonicalPath,
            this.#signal,
          );
          await this.#options.sink.send({
            environmentId: this.#options.environmentId(),
            path: canonicalPath,
            rootIdentity,
            ...(handover ? { seedId: handover.seedId } : {}),
            type: "runner.agent-home.report",
          });
        }
      } catch (error) {
        if (this.#signal.aborted) return;
        if (!retrying) {
          this.#options.logger?.error(agentHomeUnpreparedMessage, {
            code:
              error instanceof Error && "code" in error && typeof error.code === "string"
                ? error.code
                : error instanceof Error
                  ? error.name
                  : "unknown",
            retrying: Boolean(
              this.#options.agentHomeHandover || !this.#options.agentHomeIsProvisional,
            ),
          });
        }
        if (this.#options.agentHomeHandover) {
          // The Host keeps its copy until this computer reports it placed: ask again while
          // connected, more slowly each time, without overwriting anything meanwhile.
          void waitForAgentHome(Math.min(60_000, 2_000 * 2 ** attempt), undefined, {
            signal: this.#signal,
            ref: false,
          })
            .then(() => this.#initializeAgentHome(agentHome, true, attempt + 1))
            .catch(() => undefined);
          return;
        }
        if (!this.#options.agentHomeIsProvisional) {
          // An established Home may still have a previous instructions snapshot.
          if (!retrying)
            await this.#reportAgentInstructions({
              status: "unusable",
              message: "Agent home could not be prepared on this computer.",
            }).catch(() => undefined);
          void waitForAgentHome(1_000, undefined, { signal: this.#signal, ref: false })
            .then(() => this.#initializeAgentHome(agentHome, true))
            .catch(() => undefined);
        }
        return;
      }
    }
    this.#signal.throwIfAborted();
    await Promise.all([
      this.#options.agents.runtime.observeAgentHomeSettings(
        (read) => this.#reportSettings(read),
        resolvedHome ? { agentHome: resolvedHome, signal: this.#signal } : undefined,
      ),
      resolvedHome && this.#observeAgentInstructions(resolvedHome.path),
    ]);
  }

  /**
   * Fetches the Host's copy of Agent home and places it here once, before Agent home is reported:
   * nothing reads or writes Agent home for the Host until then. A failure leaves Agent home
   * unreported, so the Home waits for a later connection to try again.
   */
  async #placeAgentHomeHandover(agentHome: string, offer: AgentHomeHandoverOffer): Promise<void> {
    const files =
      this.#options.agents.runFileOptions ?? this.#options.agents.runtime.homeFileOptions?.();
    if (!files) throw new Error("This Runner cannot receive Agent home");
    const placed = await applyAgentHomeHandover({
      agentHome,
      dataDirectory: files.dataDirectory,
      seedId: offer.seedId,
      arrivedBy: offer.arrivedBy,
      signal: this.#signal,
      fetch: async (signal) => {
        const response = await this.#options.hostTransport.request(
          agentHomeHandoverPath(offer.seedId),
          { headers: { authorization: `Bearer ${offer.token}` }, signal },
        );
        if (
          response.statusCode !== 200 ||
          response.headers["content-type"]?.split(";")[0]?.trim() !== agentHomeTreeContentType
        ) {
          response.destroy();
          throw new Error(
            `The Home did not hand over Agent home (${response.statusCode ?? "no status"})`,
          );
        }
        return response;
      },
    });
    this.#options.logger?.info("Agent home handed over to this computer", { outcome: placed });
  }

  #instructionsSequence = 0;
  #observeAgentInstructions(path: string): Promise<void> {
    return watchAgentHomeInstructions(path, this.#signal, (result) =>
      this.#reportAgentInstructions(result),
    );
  }

  async #reportAgentInstructions(result: RunnerAgentInstructionsReport["result"]): Promise<void> {
    if (this.#signal.aborted) return;
    await this.#options.sink.send({
      environmentId: this.#options.environmentId(),
      type: "runner.agent-instructions.report",
      readSequence: ++this.#instructionsSequence,
      readAt: new Date().toISOString(),
      result,
    });
  }

  async #answerHomeFileRequest(request: HostHomeFileRequest): Promise<void> {
    const echo = {
      type: "runner.home-files.result" as const,
      requestId: request.requestId,
    };
    let controller: AbortController | undefined;
    try {
      if (!sameRunnerConnectionFence(request, this.#options.fence.fence))
        throw new HomeFilesError("conflict", "This Runner connection has changed.");
      if (request.type === "host.home-files.cancel") {
        const pending = this.#homeFileRequests.get(request.requestId);
        if (pending) {
          pending.abort();
          return;
        }
        await this.#options.sink.send({ ...echo, data: { kind: "cancel" }, ok: true });
        return;
      }
      if (this.#homeFileRequests.size >= 20)
        throw new HomeFilesError("unavailable", "Agent home file requests are busy; retry soon.");
      if (this.#homeFileRequests.has(request.requestId))
        throw new HomeFilesError(
          "conflict",
          "A file request with this identity is already running.",
        );
      if (!this.#homeFiles)
        throw new HomeFilesError("unavailable", "Update this Runner to serve Agent home files.");
      controller = new AbortController();
      this.#homeFileRequests.set(request.requestId, controller);
      const signal = AbortSignal.any([
        this.#signal,
        controller.signal,
        AbortSignal.timeout(
          request.type === "host.home-files.interface"
            ? interfaceUpdateTimeoutMs
            : computerAppMaxTimeoutMs,
        ),
      ]);
      const data = await this.#homeFiles.handle(request, signal);
      await this.#options.sink.send({ ...echo, data, ok: true });
    } catch (error) {
      const mapped =
        error instanceof HomeFilesError
          ? error
          : new HomeFilesError(
              "unavailable",
              error instanceof Error && error.message
                ? error.message.slice(0, 500)
                : "Agent home file operation failed",
            );
      await this.#options.sink.send({
        ...echo,
        errorCode: mapped.code,
        message: mapped.message.slice(0, 500),
        ok: false,
        ...(mapped.sizeBytes !== undefined ? { sizeBytes: mapped.sizeBytes } : {}),
      });
    } finally {
      if (controller && this.#homeFileRequests.get(request.requestId) === controller)
        this.#homeFileRequests.delete(request.requestId);
    }
  }

  async #publishOutputImage(image: ToolOutputImage, signal: AbortSignal): Promise<void> {
    const transfers = this.#outputImageTransfers;
    const fileName = basename(image.path);
    const match = /^([a-f0-9]{64})\.([a-z0-9]+)$/u.exec(fileName);
    if (!match) return;
    const sha256 = match[1]!;
    const extensionParsed = HomeFileOutputImageExtensionSchema.safeParse(match[2]);
    if (!extensionParsed.success) return;
    const linked = AbortSignal.any([this.#signal, signal]);
    linked.throwIfAborted();
    const handle = await open(
      image.path,
      constants.O_RDONLY | constants.O_NONBLOCK | noFollowFlag(),
    );
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size < 1 || info.size > homeFilesOutputImageMaxBytes) return;
      const requestId = randomUUID();
      const response = Promise.withResolvers<HostOutputImageUpload>();
      this.#outputImagePublishes.set(requestId, { resolve: response.resolve });
      try {
        linked.throwIfAborted();
        const [, upload] = await withTimeout(
          Promise.all([
            this.#options.sink.send({
              extension: extensionParsed.data,
              mediaType: image.mediaType,
              requestId,
              sha256,
              sizeBytes: info.size,
              type: "runner.output-image.publish",
            }),
            response.promise,
          ]),
          15_000,
          { signal: linked, timeoutError: () => new Error("Host did not answer image publish") },
        );
        if (upload.status === "rejected")
          throw new Error(upload.message ?? "Output image publish refused");
        if (upload.status !== "upload" || !upload.transfer) return;
        linked.throwIfAborted();
        const body = handle.createReadStream({ autoClose: false });
        try {
          await transfers.upload(
            upload.transfer,
            { body, name: fileName, size: info.size },
            linked,
            upload,
          );
        } finally {
          body.destroy();
        }
      } finally {
        this.#outputImagePublishes.delete(requestId);
      }
    } finally {
      await handle.close().catch(() => undefined);
    }
  }

  async #answerAppRequest(request: HostAppRequest): Promise<void> {
    const appId =
      request.type === "host.app.start" || request.type === "host.app.connect"
        ? request.spec.appId
        : request.appId;
    const generation =
      request.type === "host.app.start" || request.type === "host.app.connect"
        ? request.spec.generation
        : request.type === "host.app.stop" || request.type === "host.app.preview"
          ? request.generation
          : request.fence.bindingGeneration;
    const echo = {
      type: "runner.app.result" as const,
      requestId: request.requestId,
      appId,
      fence: request.fence,
      generation,
    };
    const manager = this.#options.agents.runtime.appServers;
    let controller: AbortController | undefined;
    let retained = false;
    try {
      this.#assertAppFence(request.fence);
      if (request.type === "host.app.cancel") {
        this.#appRequests.get(request.requestId)?.controller.abort();
        return;
      }
      if (
        (request.type === "host.app.start" || request.type === "host.app.connect") &&
        (request.spec.targetRunnerId ?? request.spec.folder.computerId) !== request.fence.runnerId
      )
        throw new Error("App folder belongs to another computer");
      if (this.#appRequests.has(request.requestId)) throw new Error("Duplicate app request");
      controller = new AbortController();
      this.#appRequests.set(request.requestId, { appId, controller });
      const signal = AbortSignal.any([
        this.#signal,
        controller.signal,
        AbortSignal.timeout(
          request.type === "host.app.start" && request.spec.prepare
            ? appServerPreparedStartTimeoutMs
            : 30_000,
        ),
      ]);
      if (request.type === "host.app.stop") {
        // Older starts and tunnels end with the generation they served.
        for (const [id, entry] of this.#appRequests)
          if (id !== request.requestId && entry.appId === appId) entry.controller.abort();
        await manager.stop(appId, request.generation, request.removePrepared, request.removeData);
        await this.#sendAppReport({ ...echo, ok: true });
        return;
      }
      if (request.type === "host.app.start") {
        const port = await manager.start(request.spec, signal);
        await this.#sendAppReport({ ...echo, ok: true, port });
        return;
      }
      if ([...this.#appRequests.values()].filter((entry) => entry.appId === appId).length > 64)
        throw new Error("Too many app tunnels");
      // A connect opens only the exact running generation's port; it never starts a server.
      if (request.type === "host.app.connect" && !manager.running(request.spec))
        throw new Error("This app's server is not running");
      const port = request.type === "host.app.preview" ? request.port : request.spec.port;
      const tunnel = await openAppTunnel(
        this.#options.hostTransport,
        request.ticket,
        port,
        AbortSignal.any([this.#signal, controller.signal]),
        signal,
        request.type === "host.app.preview"
          ? (pid) => this.#options.agents.runtime.ownsPreviewListener(request.threadId, pid)
          : undefined,
      );
      retained = true;
      void tunnel.done.finally(() => this.#appRequests.delete(request.requestId));
      await this.#sendAppReport({ ...echo, ok: true, port });
    } catch (error) {
      if (request.type === "host.app.cancel") return;
      const logTail =
        error &&
        typeof error === "object" &&
        "logTail" in error &&
        typeof error.logTail === "string"
          ? error.logTail
          : manager.logTail(appId);
      await this.#sendAppReport({
        ...echo,
        ok: false,
        ...(error instanceof PreviewOffline
          ? { reason: "preview_offline" as const }
          : error instanceof AppServerError && error.reason
            ? { reason: error.reason }
            : {}),
        error: (error instanceof Error ? error.message : "App server failed").slice(0, 2_000),
        ...(logTail ? { logTail: logTail.slice(-16_384) } : {}),
      });
    } finally {
      if (!retained && controller) this.#appRequests.delete(request.requestId);
    }
  }

  /** Complete-set reconciliation: answered after orphans stopped and each start settled. */
  async #answerAppsSync(request: HostAppsSync): Promise<void> {
    const echo = {
      type: "runner.apps.sync.result" as const,
      requestId: request.requestId,
      fence: request.fence,
    };
    try {
      this.#assertAppFence(request.fence);
      if (
        request.apps.some(
          (app) =>
            (app.spec.targetRunnerId ?? app.spec.folder.computerId) !== request.fence.runnerId,
        )
      )
        throw new Error("App folder belongs to another computer");
      await this.#options.agents.runtime.appServers.sync(request.apps, this.#signal);
      await this.#sendAppReport({ ...echo, ok: true });
    } catch (error) {
      await this.#sendAppReport({
        ...echo,
        ok: false,
        error: (error instanceof Error ? error.message : "App reconciliation failed").slice(
          0,
          2_000,
        ),
      });
    }
  }

  #reportAppState(state: AppServerState): void {
    if (this.#signal.aborted) return;
    void this.#sendAppReport({
      type: "runner.app.state",
      fence: {
        ...this.#options.fence.fence,
        environmentId: this.#options.environmentId(),
        bindingGeneration: state.generation,
      },
      appId: state.appId,
      version: state.version,
      generation: state.generation,
      state: state.state,
      ...(state.error ? { error: state.error.slice(0, 2_000) } : {}),
    }).catch(() => undefined);
  }

  #assertAppFence(fence: HostAppRequest["fence"]): void {
    if (
      !sameRunnerConnectionFence(fence, this.#options.fence.fence) ||
      fence.environmentId !== this.#options.environmentId()
    )
      throw new Error("App request belongs to another connection");
  }

  #sendAppReport(message: RunnerOperationalReport): Promise<void> {
    return this.#options.sink.send(message);
  }

  readonly #homeReports = new ChangedReports();

  #skillSequence = 0;
  #reportSkills(
    bindingGeneration: number,
    result: import("@opensteer/protocol").RunnerSkillMetadataReport["result"],
  ): Promise<void> {
    return this.#homeReports.send("skills", result, async () => {
      if (this.#signal.aborted) return;
      await this.#options.sink.send({
        ...this.#options.fence.fence,
        environmentId: this.#options.environmentId(),
        bindingGeneration,
        type: "runner.skills.report",
        scanSequence: ++this.#skillSequence,
        scannedAt: new Date().toISOString(),
        result,
      });
    });
  }

  #settingsSequence = 0;
  #reportSettings(
    result: import("../settings/agent-home-settings.js").AgentHomeSettingsRead,
  ): Promise<void> {
    return this.#homeReports.send("settings", result, async () => {
      if (this.#signal.aborted) return;
      await this.#options.sink.send({
        ...this.#options.fence.fence,
        environmentId: this.#options.environmentId(),
        type: "runner.settings.report",
        readSequence: ++this.#settingsSequence,
        readAt: new Date().toISOString(),
        result,
      });
    });
  }

  #flushPreparationNotifications(): void {
    if (this.#invalidatedHarnesses.size === 0) return;
    for (const harnessInstanceId of this.#invalidatedHarnesses) {
      if (this.#hasInFlightCatalogResponse(harnessInstanceId)) continue;
      this.#invalidateCatalog(harnessInstanceId);
    }
  }

  #invalidateCatalog(harnessInstanceId: HarnessInstanceId): void {
    this.#invalidatedHarnesses.delete(harnessInstanceId);
    void this.#options.sink
      .send({ type: "runner.harness-catalog-invalidated", harnessInstanceId })
      .catch(() => this.#options.fail("Harness catalog notification failed"));
  }

  #hasInFlightCatalogResponse(harnessInstanceId: HarnessInstanceId): boolean {
    for (const ids of this.#catalogResponses.values()) {
      if (ids.has(harnessInstanceId)) return true;
    }
    return false;
  }
}

/**
 * A reach-only computer's answer to work it never offered to do.
 *
 * The Host routes work by advertised module, so none of this should arrive.
 * Answering plainly is still what keeps a person unblocked: the Run fails now,
 * with a sentence, instead of waiting on a Runner that will never reply.
 */
function reachOnlyWorkSession(
  sink: CausallyOrderedRunnerSink,
  mode?: "stopped" | "update",
  supportsHarnessCatalogReconciled = false,
): RunnerWorkSession {
  const notRunningAgents =
    mode === "stopped"
      ? "Agents are stopped on this computer. Resume them on this computer to continue."
      : mode === "update"
        ? "Opensteer is preparing to update on this computer."
        : "This computer does not run agents.";
  return {
    activity: () => ({
      activeRunIds: [],
      activeTriggerOccurrenceIds: [],
      activeWatchActivationIds: [],
    }),
    attachInventory: () => [],
    initialReports: () => Promise.resolve(),
    close: () => Promise.resolve(),
    settled: () => true,
    idle: () => true,
    handle: async (message) => {
      switch (message.type) {
        case "host.background-text":
          await sink.send({
            type: "runner.background-text-result",
            attemptId: message.attemptId,
            result: { ok: false, failure: "unavailable" },
          });
          return;
        case "host.reconcile-harnesses":
        case "host.inspect-harnesses":
          await sink.send({
            catalogs: message.harnesses
              .filter(
                (harness) =>
                  message.type !== "host.reconcile-harnesses" ||
                  message.inspect === undefined ||
                  message.inspect.includes(harness.id),
              )
              .map((harness) => errorCatalog(harness, new Error(notRunningAgents))),
            ...(message.type === "host.reconcile-harnesses" && supportsHarnessCatalogReconciled
              ? { reconciled: false }
              : {}),
            requestId: message.requestId,
            type: "runner.harness-catalog",
          });
          return;
        case "host.harness-authentication":
          await sink.send({
            ...harnessAuthenticationTarget(message.request),
            requestId: message.requestId,
            state: { detail: notRunningAgents, status: "failed" },
            type: "runner.harness-authentication",
          });
          return;
        case "host.voice":
          await sink.send({
            type: "runner.voice",
            requestId: message.requestId,
            result: { ok: false, reason: "voice-runner-unsupported", message: notRunningAgents },
          });
          return;
        case "host.discover-model-servers":
          await sink.send({
            error: notRunningAgents,
            requestId: message.requestId,
            servers: [],
            type: "runner.model-servers",
          });
          return;
        case "host.mcp-servers":
          await sink.send({
            error: notRunningAgents,
            requestId: message.requestId,
            servers: [],
            type: "runner.mcp-servers",
          });
          return;
        case "host.command":
          await sink.send({
            commandId: message.command.commandId,
            correlationId: message.command.correlationId,
            error: mode
              ? {
                  code: "conflict",
                  message: notRunningAgents,
                  ...(mode === "stopped" ? { reason: "computer_stopped" } : {}),
                  retryable: true,
                }
              : { code: "forbidden", message: notRunningAgents, retryable: false },
            type: "runner.command-rejected",
          });
          return;
        case "host.run-file.receive":
        case "host.run-file.send":
        case "host.run-file.cancel":
          await sink.send({
            type: "runner.run-file.result",
            requestId: message.requestId,
            ok: false,
            message: notRunningAgents,
          });
          return;
        case "host.home-files.reply":
          await sink.send({
            type: "runner.home-files.result",
            requestId: message.requestId,
            ok: true,
            data: { kind: "reply", result: { reason: "unavailable" } },
          });
          return;
        case "host.home-files.list":
        case "host.home-files.read":
        case "host.home-files.resolve":
        case "host.home-files.search":
        case "host.home-files.download":
        case "host.home-files.write":
        case "host.home-files.put":
        case "host.home-files.instructions":
        case "host.home-files.interface":
        case "host.home-files.pack":
        case "host.home-files.copy":
        case "host.home-files.cancel":
          await sink.send({
            type: "runner.home-files.result",
            requestId: message.requestId,
            ok: false,
            errorCode: "unavailable",
            message: notRunningAgents,
          });
          return;
        case "host.output-image.upload":
          return;
        case "host.app.cancel":
          return;
        case "host.app.start":
        case "host.app.connect":
          await sink.send({
            type: "runner.app.result",
            requestId: message.requestId,
            appId: message.spec.appId,
            generation: message.spec.generation,
            fence: message.fence,
            ok: false,
            error: notRunningAgents,
          });
          return;
        case "host.app.preview":
        case "host.app.stop":
          await sink.send({
            type: "runner.app.result",
            requestId: message.requestId,
            appId: message.appId,
            generation: message.generation,
            fence: message.fence,
            ok: false,
            error: notRunningAgents,
          });
          return;
        case "host.apps.sync":
          await sink.send({
            type: "runner.apps.sync.result",
            requestId: message.requestId,
            fence: message.fence,
            ok: false,
            error: notRunningAgents,
          });
          return;
        case "host.background-report.ack":
        case "host.service.stop":
        case "host.background-work.stop":
          return;
        case "host.background-work.read":
          await sink.send({
            type: "runner.background-work.output",
            requestId: message.requestId,
            output: [],
          });
          return;
        case "host.thread.stop.recheck":
          await sink.send({
            type: "runner.thread.stop.recheck.result",
            requestId: message.requestId,
            proven: true,
          });
          return;
        // A computer that runs no agents holds no Runs to stop, resume or renew.
        case "host.runs.revoked":
        case "host.executions.attached":
        case "host.executions.acked":
        case "host.executions.renewed":
        case "host.proxy-token.renewed":
          return;
      }
    },
  };
}

/** Which profile an authentication answer is about, whichever action asked. */
function harnessAuthenticationTarget(
  request: Extract<RunnerWorkMessage, { readonly type: "host.harness-authentication" }>["request"],
): { readonly driverKind: HarnessId; readonly harnessInstanceId: HarnessInstanceId } {
  return "harness" in request
    ? { driverKind: request.harness.driverKind, harnessInstanceId: request.harness.id }
    : { driverKind: request.driverKind, harnessInstanceId: request.harnessInstanceId };
}

function requiredEnvironmentId(identity: RunnerIdentity) {
  const environmentId = identity.environmentId;
  if (!environmentId) throw new Error("This Runner has no work location of its own");
  return environmentId;
}

interface BufferedEffectScope {
  bytes: number;
  readonly messages: {
    readonly message: RunnerOperationalReport;
    readonly bytes: number;
    readonly delivery?: PromiseWithResolvers<void>;
  }[];
  pendingCommands: number;
  releasing: boolean;
}

/**
 * The command receipt is the durable fact that authorizes the Host to commit a
 * control effect. Provider callbacks can emit a terminal event synchronously
 * while that control is still applying, so the transport holds messages from
 * the same Run (or Trigger occurrence) until its receipt is on the wire.
 */
export class CausallyOrderedRunnerSink implements RunnerMessageSink {
  readonly #delegate: RunnerReportSink;
  readonly #scopes = new Map<string, BufferedEffectScope>();
  #bufferedBytes = 0;
  #closed = false;

  readonly #refresh: ((runId: RunId) => Promise<RefreshedRunCredentials | undefined>) | undefined;
  readonly #acceptsAttemptStopState: boolean;
  readonly #renewProxyToken:
    ((target: ProxyTokenRenewalTarget) => Promise<ProxyTokenRenewalResult | undefined>) | undefined;
  readonly #requestPluginSync: (() => void) | undefined;
  #publishOutputImage: RunnerMessageSink["publishOutputImage"] | undefined;

  constructor(
    delegate: RunnerReportSink,
    refresh?: (runId: RunId) => Promise<RefreshedRunCredentials | undefined>,
    acceptsAttemptStopState = false,
    renewProxyToken?: (
      target: ProxyTokenRenewalTarget,
    ) => Promise<ProxyTokenRenewalResult | undefined>,
    requestPluginSync?: () => void,
  ) {
    this.#delegate = delegate;
    this.#refresh = refresh;
    this.#acceptsAttemptStopState = acceptsAttemptStopState;
    this.#renewProxyToken = renewProxyToken;
    this.#requestPluginSync = requestPluginSync;
  }

  requestPluginSync(): void {
    if (this.#closed) return;
    this.#requestPluginSync?.();
  }

  setOutputImagePublisher(publisher: RunnerMessageSink["publishOutputImage"] | undefined): void {
    this.#publishOutputImage = publisher;
  }

  publishOutputImage(image: ToolOutputImage, signal: AbortSignal): Promise<void> {
    if (this.#closed || !this.#publishOutputImage) return Promise.resolve();
    return this.#publishOutputImage(image, signal);
  }

  refreshRunCredentials(runId: RunId): Promise<RefreshedRunCredentials | undefined> {
    if (this.#closed || !this.#refresh) return Promise.resolve(undefined);
    return this.#refresh(runId);
  }

  renewProxyToken(target: ProxyTokenRenewalTarget): Promise<ProxyTokenRenewalResult | undefined> {
    if (this.#closed || !this.#renewProxyToken) return Promise.resolve(undefined);
    return this.#renewProxyToken(target);
  }

  send(
    message: RunnerOperationalReport,
    options?: { readonly waitForDelivery: true },
  ): Promise<void> {
    if (this.#closed) return Promise.reject(new Error("Host connection is closed"));
    const scope = operationalMessageEffectScope(message);
    const barrier = scope ? this.#scopes.get(scope) : undefined;
    if (!barrier) return this.#delegate.send(message);
    const bytes = Buffer.byteLength(JSON.stringify(message), "utf8");
    if (this.#bufferedBytes + bytes > maximumBufferedOutboundBytes) {
      this.#delegate.abort?.("Runner causal event buffer exceeded its byte limit");
      return Promise.reject(new Error("Runner causal event buffer exceeded its byte limit"));
    }
    const delivery = options?.waitForDelivery ? Promise.withResolvers<void>() : undefined;
    barrier.messages.push({ message, bytes, ...(delivery ? { delivery } : {}) });
    barrier.bytes += bytes;
    this.#bufferedBytes += bytes;
    // Journal pumps run independently of commands and keep their backlog on
    // disk while the command receipt or the socket is still pending.
    return delivery?.promise ?? Promise.resolve();
  }

  async applyCommand(
    command: RunnerCommand,
    apply: () => ReturnType<RunnerRuntime["handleCommand"]>,
  ): Promise<void> {
    if (this.#closed) throw new Error("Host connection is closed");
    const scope = runnerCommandEffectScope(command);
    if (scope) {
      const barrier = this.#scopes.get(scope) ?? {
        bytes: 0,
        messages: [],
        pendingCommands: 0,
        releasing: false,
      };
      barrier.pendingCommands += 1;
      this.#scopes.set(scope, barrier);
    }
    try {
      const decision = await apply();
      await this.#delegate.send(
        decision.status === "accepted"
          ? {
              commandId: command.commandId,
              correlationId: command.correlationId,
              type: "runner.command-accepted",
              ...(this.#acceptsAttemptStopState && decision.stopState
                ? { stopState: decision.stopState }
                : {}),
              ...(decision.workspacePath ? { workspacePath: decision.workspacePath } : {}),
            }
          : decision.status === "rejected"
            ? {
                commandId: command.commandId,
                correlationId: command.correlationId,
                error: decision.error,
                type: "runner.command-rejected",
              }
            : {
                commandId: command.commandId,
                correlationId: command.correlationId,
                message: decision.message,
                type: "runner.command-uncertain",
              },
      );
      if (scope) {
        const barrier = this.#scopes.get(scope);
        if (barrier && --barrier.pendingCommands === 0) await this.#release(scope);
      }
    } catch (error) {
      if (scope) this.#discard(scope);
      throw error;
    }
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const scope of this.#scopes.keys()) this.#discard(scope);
    this.#delegate.close?.();
  }

  async #release(scope: string): Promise<void> {
    const barrier = this.#scopes.get(scope);
    if (!barrier || barrier.releasing) return;
    barrier.releasing = true;
    try {
      while (barrier.pendingCommands === 0) {
        const entry = barrier.messages.shift();
        if (!entry) break;
        barrier.bytes -= entry.bytes;
        this.#bufferedBytes -= entry.bytes;
        try {
          await this.#delegate.send(entry.message);
          entry.delivery?.resolve();
        } catch (error) {
          entry.delivery?.reject(error);
          throw error;
        }
      }
    } finally {
      barrier.releasing = false;
      if (barrier.pendingCommands === 0) this.#discard(scope);
    }
  }

  #discard(scope: string): void {
    const barrier = this.#scopes.get(scope);
    if (!barrier) return;
    this.#scopes.delete(scope);
    this.#bufferedBytes -= barrier.bytes;
    for (const entry of barrier.messages.splice(0)) {
      entry.delivery?.reject(new Error("Runner command delivery ended"));
    }
  }
}

export class WebSocketMessageSink implements RunnerMessageSink {
  readonly #fence: RunnerConnectionFenceLedger;
  readonly #socket: WebSocket;
  readonly #supportsHarnessCatalogV2: boolean;
  readonly #supportsTaskWork: boolean;
  #closed = false;
  #queuedBytes = 0;
  #tail = Promise.resolve();

  constructor(
    socket: WebSocket,
    fence: RunnerConnectionFenceLedger,
    supportsHarnessCatalogV2 = true,
    supportsTaskWork = true,
  ) {
    this.#fence = fence;
    this.#socket = socket;
    this.#supportsHarnessCatalogV2 = supportsHarnessCatalogV2;
    this.#supportsTaskWork = supportsTaskWork;
  }

  send(message: RunnerOperationalReport): Promise<void> {
    if (this.#closed) return Promise.reject(new Error("Host connection is closed"));
    let frame: string;
    try {
      // The fence is stamped here, at the only place that knows which socket
      // this is, so nothing upstream can address a superseded connection.
      // Storage replies echo the complete storage fence from their request.
      // A second top-level fence would violate their strict wire schema.
      const told = this.#supportsTaskWork ? message : withoutTaskWork(message);
      let parsed = RunnerOperationalMessageSchema.parse(
        "fence" in told ? told : { ...this.#fence.fence, ...told },
      );
      const wireMessage = (
        value: ReturnType<typeof RunnerOperationalMessageSchema.parse>,
      ): unknown =>
        value.type === "runner.harness-catalog" && !this.#supportsHarnessCatalogV2
          ? stripHarnessCatalogV2Message(value)
          : value;
      frame = serializeJsonFrame(wireMessage(parsed));
      if (
        parsed.type === "runner.harness-catalog" &&
        Buffer.byteLength(frame, "utf8") > maximumOutboundFrameBytes
      ) {
        parsed = fitHarnessCatalogFrame(parsed);
        frame = serializeJsonFrame(wireMessage(parsed));
      }
    } catch (error) {
      this.#socket.close(1011, "Runner generated an invalid protocol message");
      return Promise.reject(error);
    }
    const bytes = Buffer.byteLength(frame, "utf8");
    if (bytes > maximumOutboundFrameBytes) {
      this.#socket.close(1009, "Runner frame exceeded size limit");
      return Promise.reject(new Error("Runner frame exceeded size limit"));
    }
    if (this.#queuedBytes + bytes + this.#socket.bufferedAmount > maximumBufferedOutboundBytes) {
      this.#socket.close(1013, "Runner outbound queue is full");
      return Promise.reject(new Error("Runner outbound queue exceeded its byte limit"));
    }
    this.#queuedBytes += bytes;
    const send = this.#tail.then(
      () =>
        new Promise<void>((resolvePromise, reject) => {
          if (this.#closed || this.#socket.readyState !== WebSocket.OPEN) {
            reject(new Error("Host connection is not open"));
            return;
          }
          this.#socket.send(frame, (error) => (error ? reject(error) : resolvePromise()));
        }),
    );
    this.#tail = send.catch(() => undefined);
    return send.finally(() => {
      this.#queuedBytes -= bytes;
    });
  }

  abort(reason: string): void {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#socket.readyState < WebSocket.CLOSING) this.#socket.close(1013, reason);
  }

  close(): void {
    this.#closed = true;
  }
}

/**
 * A catalog answer must name every requested profile in one correlated frame.
 * When complete model data cannot fit, preserve that complete profile set and
 * replace only the largest catalog payloads with explicit errors. The Host can
 * then refresh one profile at a time without losing the Runner connection.
 */
function fitHarnessCatalogFrame(
  message: Extract<
    ReturnType<typeof RunnerOperationalMessageSchema.parse>,
    { readonly type: "runner.harness-catalog" }
  >,
): Extract<
  ReturnType<typeof RunnerOperationalMessageSchema.parse>,
  { readonly type: "runner.harness-catalog" }
> {
  const catalogs = [...message.catalogs];
  let frameBytes = Buffer.byteLength(serializeJsonFrame(message), "utf8");
  const replacements = catalogs
    .map((catalog, index) => {
      const replacement: HarnessInstanceCatalog = {
        connections: [],
        detail:
          "This account's complete model catalog could not fit in the Runner's 1 MiB response.",
        driverKind: catalog.driverKind,
        harnessInstanceId: catalog.harnessInstanceId,
        models: [],
        setupMethods: [],
        status: "error",
        subProviders: [],
      };
      return {
        index,
        replacement,
        savedBytes:
          Buffer.byteLength(serializeJsonFrame(catalog), "utf8") -
          Buffer.byteLength(serializeJsonFrame(replacement), "utf8"),
      };
    })
    .filter(({ savedBytes }) => savedBytes > 0)
    .toSorted((left, right) => right.savedBytes - left.savedBytes);

  for (const candidate of replacements) {
    if (frameBytes <= maximumOutboundFrameBytes) break;
    catalogs[candidate.index] = candidate.replacement;
    frameBytes -= candidate.savedBytes;
  }
  return { ...message, catalogs };
}

function runnerCommandEffectScope(command: RunnerCommand): string | undefined {
  switch (command.type) {
    case "run.execute":
      return `run:${command.context.runId}`;
    case "request.resolve":
    case "node.stop":
    case "run.interrupt":
    case "run.steer":
      return `run:${command.runId}`;
    case "trigger.execute":
      return `trigger:${command.context.occurrenceId}`;
    case "trigger.interrupt":
      return `trigger:${command.occurrenceId}`;
    case "watch.reconcile":
      return `watch-environment:${command.environmentId}`;
    case "harness.update":
      return command.automaticUpdates === undefined
        ? `harness-update:${command.environmentId}:${command.driverKind}`
        : `harness-automatic-updates:${command.environmentId}`;
    case "harness.automatic-updates.set":
      return `harness-automatic-updates:${command.environmentId}`;
    case "harness.install":
      return `harness-install:${command.environmentId}:${command.driverKind}`;
  }
}

function operationalMessageEffectScope(message: RunnerOperationalReport): string | undefined {
  switch (message.type) {
    case "runner.event":
      return `run:${message.event.runId}`;
    // Live progress waits behind the same barrier as the Run's durable events:
    // overtaking an event that completes a stream would draw the next stream's
    // first words on the one the event is about to replace.
    case "runner.live":
      return `run:${message.progress.runId}`;
    case "runner.session-bound":
      return `run:${message.runId}`;
    case "runner.run-working":
      return `run:${message.runId}`;
    case "runner.trigger-result":
      return `trigger:${message.output.occurrenceId}`;
    case "runner.watch-status":
      return `watch:${message.activationId}`;
    default:
      return undefined;
  }
}

function hostMessageFence(message: PostAuthenticationHostMessage): RunnerConnectionFence {
  switch (message.type) {
    case "host.app.start":
    case "host.app.connect":
    case "host.app.preview":
    case "host.app.stop":
    case "host.app.cancel":
    case "host.apps.sync":
      return message.fence;
    default:
      return message;
  }
}

export function runnerCapabilities(
  harnessDrivers: readonly RunnerHarnessDriver[] = [],
): RunnerCapability[] {
  return [
    ...(harnessDrivers.some(
      (driver) =>
        driver.driverKind === "claude" &&
        driver.readiness !== "unavailable" &&
        driver.installation &&
        meetsMinimumVersion(driver.installation.version, harnessMinimumVersion("claude")),
    )
      ? ["claude-compaction-v1" as const]
      : []),

    "agent-home-settings-v1",
    runRetryCapability,
    messagePhaseCapability,
    liveReadersCapability,
    runWorkingCapability,
    runPlacementCapability,
    taskTitleCapability,
    codeSkillCapability,
    managerSkillCapability,
    "settings-plugin-policy-v1",
    "assignments-v1",
    "attempts-v1",
    "browser-page-input-v1",
    "browser-profile-create-v1",
    "environment-list-v1",
    "automation-script-v1",
    "native-place-input-v1",
    "execution-plane-v2",
    "filesystem",
    "model-server-discovery-v1",
    "mcp-servers-v1",
    pluginSyncCapability,
    // Kept for 0.1.808: tells a Home this Runner runs the plugin servers it places. Removal order:
    // advertised until no supported Home gates on it (`pluginServersCapability`).
    pluginServersCapability,
    ...(process.platform === "darwin" || process.platform === "linux"
      ? ["task-owned-preview-v1" as const]
      : []),
    "native-session-continuation-v1",
    "requester-time-zone-v1",
    "message-origin-v1",
    "agent-tools-plan-v1",
    "steer-answer-v1",
    "thread-state-v1",
    "background-text-v1",
    "task-done-v1",
    "person-show-v1",
    agentSessionGuardsCapability,
    runnerDeviceFactsCapability,
    threadFoldersCapability,
    machineAccessAsleepCapability,
    automaticEngineUpdatesCapability,
    // Windows shows a Runner no program that left its engine.
    ...(process.platform === "win32" ? [] : [leftWorkCapability]),
    // Only there does the computer say which of its services a task set up.
    ...(process.platform === "linux" ? [keptServicesCapability] : []),
  ];
}

function parseHostFrame(frame: InboundFrame): HostToRunnerMessage {
  if (frame.isBinary) throw new Error("Runner protocol does not accept binary frames");
  return parseJsonFrame(HostToRunnerMessageSchema, frame.buffer) as HostToRunnerMessage;
}

async function nextHostMessage(
  iterator: AsyncIterator<InboundFrame>,
  signal: AbortSignal,
  timeoutMessage: string,
): Promise<HostToRunnerMessage> {
  const next = await withTimeout(iterator.next(), handshakeTimeoutMs, {
    abortFallback: "Runner stopping",
    signal,
    timeoutError: () => new Error(timeoutMessage),
  });
  if (next.done) throw new Error("Host connection closed during Runner authentication");
  return parseHostFrame(next.value);
}

async function sendWireMessage(socket: WebSocket, message: RunnerToHostMessage): Promise<void> {
  // A domain parser may trim/default the descriptor, invalidating its wire signature.
  const parsed =
    message.type === "runner.authenticate" || message.type === "runner.enroll"
      ? RunnerWireProofSchema.parse(message)
      : RunnerToHostMessageSchema.parse(message);
  const frame = serializeJsonFrame(parsed);
  if (Buffer.byteLength(frame, "utf8") > maximumOutboundFrameBytes) {
    throw new Error("Runner authentication frame exceeded size limit");
  }
  await new Promise<void>((resolvePromise, reject) => {
    if (socket.readyState !== WebSocket.OPEN) {
      reject(new Error("Host connection is not open"));
      return;
    }
    socket.send(frame, (error) => (error ? reject(error) : resolvePromise()));
  });
}

function rawDataToBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

async function waitForOpen(socket: WebSocket, signal: AbortSignal): Promise<void> {
  if (socket.readyState === WebSocket.OPEN) return;
  await new Promise<void>((resolvePromise, reject) => {
    const opened = () => finish(resolvePromise);
    const failed = (error: Error) => finish(() => reject(error));
    const closed = (code: number) =>
      finish(() => reject(new Error(`Host connection closed (${code})`)));
    const aborted = () => {
      socket.close(1001, "Runner stopping");
      finish(() => reject(signal.reason ?? new Error("Runner stopping")));
    };
    const finish = (callback: () => void): void => {
      socket.off("open", opened);
      socket.off("error", failed);
      socket.off("close", closed);
      signal.removeEventListener("abort", aborted);
      callback();
    };
    socket.once("open", opened);
    socket.once("error", failed);
    socket.once("close", closed);
    signal.addEventListener("abort", aborted, { once: true });
    if (signal.aborted) aborted();
  });
}

/**
 * The first connection to come through to the Home after a wake; none once `until` ends. A cloud
 * lets nothing out for the first seconds after a computer wakes, and may shut once more after it
 * opened. What was sent then is lost and repeated only a second or more later, so this knocks anew
 * every fifth of a second. The one that came through stays good, a new one might not.
 */
async function wayOut(origin: URL, until: AbortSignal): Promise<Socket | undefined> {
  if (until.aborted) return undefined;
  const knocks: Socket[] = [];
  let timer: NodeJS.Timeout | undefined;
  const through = await new Promise<Socket | undefined>((resolve) => {
    const knock = () => {
      const socket = net.connect({
        host: origin.hostname.replace(/^\[|\]$/gu, ""),
        port: Number(origin.port) || (origin.protocol === "https:" ? 443 : 80),
      });
      socket.once("connect", () => resolve(socket)).on("error", () => undefined);
      knocks.push(socket);
    };
    until.addEventListener("abort", () => resolve(undefined), { once: true });
    timer = setInterval(knock, knockMs);
    knock();
  });
  clearInterval(timer);
  for (const socket of knocks) if (socket !== through) socket.destroy();
  return through;
}

export async function waitForRunnerReconnect(
  milliseconds: number,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) return;
  await new Promise<void>((resolvePromise) => {
    const timeout = setTimeout(() => finish(), milliseconds);
    // Reconnection is the Runner daemon's primary work while the Host is unavailable.
    // This timer must keep the process alive; otherwise a startup race can let Node exit
    // after the first refused connection and leave no Runner to reconnect when Host starts.
    const aborted = () => finish();
    const finish = (): void => {
      clearTimeout(timeout);
      signal.removeEventListener("abort", aborted);
      resolvePromise();
    };
    signal.addEventListener("abort", aborted, { once: true });
  });
}

/** What the Host would see change in a driver advertisement when a CLI appears or goes. */
// Older Homes seed an empty account for every advertised driver, even when
// its sources require an agent ID. Use the same view on hello and recheck.
function driversForHost<T extends HarnessDriverAvailability>(
  drivers: readonly T[],
  supportsHarnessCatalogReconciled: boolean,
): readonly T[] {
  return supportsHarnessCatalogReconciled
    ? drivers
    : drivers.filter(({ driverKind }) => driverKind !== "acp");
}

/**
 * A newly installed or removed CLI changes which profiles a Host can seed
 * and the driver's access modes. Only a new handshake can convey that.
 */
function liveDriverUpdates(
  previous: readonly HarnessDriverAvailability[],
  current: readonly HarnessDriverAvailability[],
): Extract<RunnerOperationalReport, { type: "runner.harness-driver" }>[] | undefined {
  if (previous.length !== current.length) return undefined;
  const updates: Extract<RunnerOperationalReport, { type: "runner.harness-driver" }>[] = [];
  for (const [index, driver] of current.entries()) {
    const before = previous[index]!;
    if (before.driverKind !== driver.driverKind || before.readiness !== driver.readiness)
      return undefined;
    if (driver.readiness === "unavailable" || before.readiness === "unavailable") continue;
    const sourcesChanged = !isDeepStrictEqual(before.sources, driver.sources);
    if (sourcesChanged && driver.managedRuntime?.kind !== "downloaded") return undefined;
    if (
      !sourcesChanged &&
      (before.steering ?? false) === (driver.steering ?? false) &&
      isDeepStrictEqual(before.managedRuntime, driver.managedRuntime)
    )
      continue;
    const { driverKind, managedRuntime, sources, steering } = driver;
    updates.push({
      type: "runner.harness-driver",
      driverKind,
      managedRuntime,
      sources,
      steering: steering ?? false,
    });
  }
  return updates;
}

/**
 * Drops provider-pool windows when talking to an older Host whose strict
 * catalog schema predates `providerIds`. Stripping only the `providerIds`
 * property would turn a scoped or informational pool into an account-wide limit.
 */
function stripUsageWindowProviderIds(catalog: HarnessInstanceCatalog): HarnessInstanceCatalog {
  if (
    !catalog.connections.some((connection) =>
      connection.usage?.windows.some((window) => window.providerIds !== undefined),
    )
  ) {
    return catalog;
  }
  return {
    ...catalog,
    connections: catalog.connections.map((connection) => {
      const usage = connection.usage;
      if (!usage?.windows.some((window) => window.providerIds !== undefined)) {
        return connection;
      }
      const compatibleWindows = usage.windows.filter((window) => window.providerIds === undefined);
      if (compatibleWindows.length === 0 && !usage.limitReached) {
        const { usage: _, ...rest } = connection;
        return rest;
      }
      return {
        ...connection,
        usage: {
          ...usage,
          windows: compatibleWindows,
        },
      };
    }),
  };
}

/** Leaves out what a Host that did not say `taskWork` would refuse the connection for. */
function withoutTaskWork(message: RunnerOperationalReport): RunnerOperationalReport {
  if (message.type === "runner.harness-catalog")
    return {
      ...message,
      catalogs: message.catalogs.map((catalog) => {
        if (catalog.status !== "ready") return catalog;
        const { commands: _commands, ...rest } = catalog;
        return rest;
      }),
    };
  if (message.type !== "runner.event") return message;
  const { event } = message;
  if (event.type === "tool.completed" && event.data.output) {
    const { exitCode: _exitCode, ...output } = event.data.output;
    return { ...message, event: { ...event, data: { ...event.data, output } } };
  }
  if (event.type === "run.compaction") {
    const { beforeTokens: _before, afterTokens: _after, ...data } = event.data;
    return { ...message, event: { ...event, data } };
  }
  return message;
}

/**
 * Strips catalog v2 fields when talking to an older Host whose strict
 * `HarnessInstanceCatalogSchema` and `HarnessModelDescriptorSchema` predate
 * `harnessCatalogV2`. Applied AFTER local schema validation so Zod defaults
 * (`subProviders`, `updateRequiredModels`, `completeness`) are not re-inserted
 * onto the wire.
 */
function stripHarnessCatalogV2Message(
  message: Extract<
    ReturnType<typeof RunnerOperationalMessageSchema.parse>,
    { readonly type: "runner.harness-catalog" }
  >,
): Record<string, unknown> {
  return {
    ...message,
    catalogs: message.catalogs.map(stripHarnessCatalogV2),
  };
}

function stripHarnessCatalogV2(catalog: HarnessInstanceCatalog): Record<string, unknown> {
  if (catalog.status === "ready") {
    const {
      completeness: _completeness,
      defaultAlias: _defaultAlias,
      subProviders: _subProviders,
      updateRequiredModels: _updateRequiredModels,
      models,
      ...rest
    } = catalog;
    return {
      ...rest,
      models: models.map((model) => {
        const {
          aliases: _aliases,
          isLegacy: _isLegacy,
          releasedAt: _releasedAt,
          shortName: _shortName,
          subProviderId: _subProviderId,
          ...legacyModel
        } = model;
        return legacyModel;
      }),
    };
  }
  if (catalog.status === "preparing") return catalog;
  const { subProviders: _subProviders, ...rest } = catalog;
  return rest;
}

function safeErrorMessage(error: unknown): string {
  return (error instanceof Error ? error.message : "Runner connection failed")
    .replace(/runner[_-]enrollment[_-]token[^\s]*/gi, "Runner enrollment token [redacted]")
    .slice(0, 2_000)
    .toWellFormed();
}
