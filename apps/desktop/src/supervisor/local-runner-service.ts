import { ExitControlSchema } from "@opensteer/protocol";
import type { BrowserExitService } from "../browser-exit/exit-service.js";
import { workerCleanupTimeoutMs } from "../computer-use/worker-drain.js";
import { ComputerUseWorkerCleanup, type ComputerUseSlotPort } from "./computer-use-worker.js";
import { runnerLaunch, runnerRuntime } from "./runner-launch.js";
import { DesktopBrowserProfileErasure } from "./browser-profile-erasure.js";
import { logShutdownError, type ShutdownLog } from "../app/desktop-shutdown.js";
import { RestartPolicy } from "@opensteer/shared/restartPolicy";
import { MutationQueue } from "@opensteer/shared/mutationQueue";
import { assertRegularFile } from "@opensteer/shared/privateFiles";
import { networkCredentialSecrets, redactNetworkCredentials } from "@opensteer/shared/safeMessage";
import { setPrivateDirectoryMode } from "@opensteer/shared/privateFiles";
import { copyStoppedDirectory } from "./copy-stopped-directory.js";
import { lstat, mkdir, readdir, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { desktopDeploymentPaths } from "../app/application-paths.js";
import type { UtilityProcess } from "electron";
import {
  DeploymentIdSchema,
  EnvironmentIdSchema,
  RunnerIdSchema,
  harnessCatalog,
  mainComputerDefaultName,
  shipsHarnessRuntimeBytes,
  type DeploymentId,
  type RunnerId,
  type PresenceProof,
} from "@opensteer/core";
import {
  DesktopStartLocalRunnerInputSchema,
  type DesktopDeviceSessionBinding,
  type DesktopLocalExecutionStatus,
  type DesktopStartLocalRunnerInput,
} from "@opensteer/protocol/desktop";
import { inspectRunnerIdentity, type RunnerIdentityDescriptor } from "@opensteer/runner";
import {
  hostKeyFingerprint,
  isSameHost,
  verifyHostDiscoveryEnvelope,
  verifyPersonalHostAccessRouteEnvelope,
  apiVersionHeaders,
} from "@opensteer/deployment-authority";
import { z } from "zod";
import { FileRunnerIdentityStore } from "@opensteer/runner-client";
import {
  createDeviceLeaveSignature,
  createDeviceSessionBindingSignature,
  createPresenceSignature,
} from "@opensteer/runner-auth";
import {
  RunnerLeaveResponseSchema,
  DevicePreparedIdentitySchema,
  type HostApiCommandInput,
  type HostApiCommandOutput,
  type HostApiClient,
  type DevicePreparedIdentity,
} from "@opensteer/protocol";
import { assertDeviceSessionAllowed } from "@opensteer/client/computers";
import {
  isNetworkedHome,
  type AccountDeploymentConnectionSource,
} from "@opensteer/client/connections";
import { readPrivateFileText } from "@opensteer/shared/atomicPrivateFile";
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  randomUUID,
  type KeyObject,
} from "node:crypto";
import { readBoundedJson } from "@opensteer/shared/boundedJson";
import { nodeErrorCode } from "@opensteer/shared/nodeError";
import { syncDirectory } from "@opensteer/shared/privateFiles";
import {
  DeviceMembershipsSchema,
  membershipIntent,
  readMemberships,
  writeMemberships,
  type DeviceMembership,
  type DeviceMemberships,
} from "./device-membership.js";
import type { DesktopConfiguration } from "../config.js";
import { DesktopHostApiError, hostApiData } from "../connections/desktop-host-api.js";
import { computerName } from "@opensteer/shared/computerName";
import type { PersonalLocalBrowserHandle } from "./personal-local-runtime.js";
import {
  RunnerWorkerActivityMessageSchema,
  runnerWorkerEnginesRecheckMessage,
  type RunnerWorkerPowerMessage,
  type RunnerWorkerRun,
  runnerWorkerSecretsMessage,
  runnerWorkerWakeMessage,
} from "./runner-worker-secrets.js";
import { BoundedPersonalLog, RotatingPersonalLog } from "./personal-process-port.js";
import {
  LocalRunnerDeploymentUnavailableError,
  type DesktopLocalRunnerTarget,
  type DesktopLocalRunnerTargetAuthority,
  type ComputerUseRunnerTargetResult,
} from "./local-runner-authority.js";
import { readPersonalRuntimeRelease } from "../releases/personal-runtime-release.js";
import {
  NativePersonalUserEnvironment,
  type PersonalUserEnvironmentPort,
} from "./personal-user-environment.js";
import { localExecutionStatus } from "./local-execution-status.js";
import {
  confirmRunnerShutdown,
  DesktopRunnerReadySchema,
  holdDesktopRunnerIdle,
  runnerFinishingSignInMs,
  runnerShutdownProofTimeoutMs,
  type DesktopRunnerReady,
  RunnerShutdownProofSchema,
  type RunnerShutdownProof,
} from "@opensteer/runner";

const startupTimeoutMs = 90_000;
const gracefulStopTimeoutMs = 5_000;
/**
 * A killed worker always exits, so this is a bound on a fault rather than a
 * schedule: past it the slot stops waiting, and anything that would delete the
 * slot's files refuses instead.
 */
const forcedStopTimeoutMs = 2_000;
/** How long removal waits for every worker this slot has forked to be gone. */
const removalExitTimeoutMs = 30_000;
const maxLogTailBytes = 64 * 1_024;
const maxLogTailDetailChars = 240;

/**
 * A crashed worker with the window closed has nobody to press a switch again,
 * so an enrolled computer would stay stopped until the person reopened
 * Opensteer. The attempts are bounded because a Runner that cannot start is a
 * fault to report, not one to hide behind an endless loop.
 */
const maxRestartAttempts = 5;

const notEnrolledDetail = "This Mac isn’t one of this Opensteer’s devices.";
const neverEnrolledDetail = "This Mac isn’t connected to this Opensteer yet.";
const revokedDetail = "This Mac was removed from this Opensteer’s devices.";
const notRecognizedDetail =
  "This Opensteer doesn’t know this Mac. Add it again; nothing here was deleted.";
const keptPasswordsDetail =
  "The passwords saved on it were kept. Delete them in Opensteer Passwords if you no longer want them.";
const stoppedDetail = "This device connection is stopped on this Mac.";
const removedBeforeConnectedMessage = "This Mac was removed before it finished connecting.";
const stillRunningMessage =
  "The Runner on this Mac is still running, so nothing was deleted. Try again in a moment.";

/**
 * A slot that needs a fresh enrollment hand-off to finish setup.
 */
export class LocalRunnerNeverEnrolledError extends Error {}

const WorkerMessageSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("runner.worker.exit-control"), control: ExitControlSchema }),
  z.strictObject({ type: z.literal("runner.worker.exit-ready"), connected: z.boolean() }),
  z.strictObject({
    environmentId: EnvironmentIdSchema.nullable(),
    runnerId: RunnerIdSchema,
    type: z.literal("runner.worker.connected"),
  }),
  z.strictObject({ type: z.literal("runner.worker.reconnecting") }),
  z.strictObject({ type: z.literal("runner.worker.ready"), control: DesktopRunnerReadySchema }),
  /**
   * The Host refused this Runner's identity as revoked (close code 4010). The
   * computer is gone from the Deployment whether or not the removal reached
   * this app, so the slot is forgotten rather than retried.
   */
  z.strictObject({ type: z.literal("runner.worker.revoked") }),
  /**
   * The Host keeps this device but refuses it until its owner signs in on it again (Opensteer was
   * restored from a backup). The Runner keeps trying; this app binds a session with its key.
   */
  z.strictObject({ type: z.literal("runner.worker.sign-in-required") }),
  /**
   * The Host keeps refusing this Runner's saved identity and never said it was removed: it was
   * restored from a copy older than this Mac's joining. Nothing here is erased for it.
   */
  z.strictObject({ type: z.literal("runner.worker.not-recognized") }),
  /** Told to stop during a renewal of a sign-in, the Runner lets that finish first. */
  z.strictObject({ type: z.literal("runner.worker.finishing-sign-in") }),
  z.strictObject({
    type: z.literal("runner.worker.stopped"),
    proof: RunnerShutdownProofSchema.optional(),
  }),
  z.strictObject({
    message: z.string().min(1).max(2_000),
    type: z.literal("runner.worker.failed"),
  }),
  RunnerWorkerActivityMessageSchema,
]);

/** A Run a Device Runner on this Mac is doing work for, and the Home it serves. */
export interface DeviceRunnerActivity extends RunnerWorkerRun {
  readonly deploymentId: DeploymentId;
}

type Preference = DeviceMemberships;

export interface UtilityProcessLike {
  readonly stderr: NodeJS.ReadableStream | null;
  readonly stdout: NodeJS.ReadableStream | null;
  kill(): boolean;
  on(event: "exit", listener: (code: number) => void): this;
  on(event: "message", listener: (message: unknown) => void): this;
  once(event: "spawn", listener: () => void): this;
  postMessage(message: unknown, transfer?: Electron.MessagePortMain[]): void;
}

export interface LocalRunnerServiceDependencies {
  readonly log?: ShutdownLog;
  readonly assertAccountSource?: (source: AccountDeploymentConnectionSource) => void;
  readonly leaveFetch?: typeof fetch;
  readonly now?: () => number;
  /** The Deployment's typed Host API, authenticated by that Deployment's own session partition. */
  readonly hostApi?: (deploymentId: DeploymentId, origin: string) => HostApiClient;
  /**
   * This Mac's own Opensteer, when it is the main computer: its Runner's key and the Home's
   * origin, so the app here proves presence as a device Mac does. Null for any other Deployment.
   */
  readonly mainComputer?: (
    deploymentId: DeploymentId,
  ) => Promise<{ runnerId: RunnerId; privateKey: KeyObject; origin: string } | null>;
  /** Fences authentication and client traffic synchronously, before disk or teardown awaits. */
  readonly fenceDeployment?: (deploymentId: DeploymentId) => void;
  readonly clearDeploymentSession?: (deploymentId: DeploymentId) => Promise<void>;
  readonly allowDeployment?: (deploymentId: DeploymentId) => Promise<void>;
  readonly profileErasure?: DesktopBrowserProfileErasure;
  readonly passwords?: {
    readonly currentVault: () => Promise<string>;
    readonly eraseVault: (vault: string) => Promise<void>;
  };
  /**
   * Starts this computer's browser for one enrolled Deployment. It
   * is optional because a headless desktop build runs agents without a
   * browser; when it is present the Runner carries the browser as one of its
   * modules rather than a second machine appearing beside it.
   */
  readonly browser?: (input: {
    readonly deploymentId: DeploymentId;
    readonly logPath: string;
    readonly profileRoot: string;
    readonly runtimeId: string;
  }) => Promise<PersonalLocalBrowserHandle>;
  /**
   * The computer-use bridge for one slot, or null where computer use does not
   * exist. It is started for every enrolled slot.
   */
  readonly computerUse?: ComputerUseSlotPort;
  /** The OS name of this machine, read once. */
  readonly computerName?: () => Promise<string>;
  readonly fork: (
    modulePath: string,
    args: readonly string[],
    options: {
      readonly cwd: string;
      readonly env: Record<string, string>;
      readonly serviceName: string;
      readonly stdio: "pipe";
    },
  ) => UtilityProcessLike;
  readonly homeDirectory?: string;
  readonly inspectIdentity?: (dataDirectory: string) => Promise<RunnerIdentityDescriptor | null>;
  /** How long to wait before the nth restart of a crashed worker. */
  readonly restartDelayMs?: (attempt: number) => number;
  /** Backoff delays (ms) for retrying transient automatic session binds. */
  readonly bindRetryDelaysMs?: readonly number[];
  readonly runtimeRelease?: () => Promise<ReturnType<typeof runnerRuntime>>;
  readonly appVersion?: string;
  /** Bounds on a worker's shutdown; each defaults to the shipped one. */
  readonly stopTimeouts?: {
    readonly workerCleanupMs?: number;
    readonly forcedMs?: number;
    readonly gracefulMs?: number;
    readonly finishingSignInMs?: number;
    readonly removalMs?: number;
  };
  /** A worker being stopped is given this much longer. */
  readonly onFinishingSignIn?: (ms: number) => void;
  readonly targets: DesktopLocalRunnerTargetAuthority;
  readonly userEnvironment?: PersonalUserEnvironmentPort;
  /** The menu bar's Stop: closed, no Runner launches here, whoever asks. */
  readonly agentsStoppedSince?: () => string | null;
  /** Throws, in one sentence, where IT keeps this computer off a Deployment (`CompanyAttachRule`). */
  readonly assertMayAttach?: (deploymentId: DeploymentId) => Promise<void>;
  readonly assertStartAllowed?: (deploymentId: DeploymentId) => void;
  readonly confirmShutdown?: typeof confirmRunnerShutdown;
  readonly onUncontainedBoot?: (mode: string) => void;
  readonly browserExit?: BrowserExitService;
}

interface SessionChecks {
  readonly holdsSession?: () => Promise<boolean>;
  readonly stillSignedIn?: () => Promise<boolean>;
  readonly runsElsewhere?: () => Promise<boolean>;
}

interface RunnerSlot {
  /** The worker is being stopped for the person's Stop; its browser and bridge stay. */
  keepingPersonal: boolean;
  stoppedSince: string | null | undefined;
  shutdownProof: RunnerShutdownProof | undefined;
  control: DesktopRunnerReady | undefined;
  shutdownConfirmed: boolean;
  /** The worker being stopped said that it is finishing a renewal of a sign-in. */
  finishingSignIn: boolean;
  /** The Runs the running worker's Runner last said it is doing work for. */
  activity: readonly RunnerWorkerRun[];
  confirmationOnly: boolean;
  activeTarget: DesktopLocalRunnerTarget | undefined;
  /** The browser this slot's Runner relays, stopped with it. */
  browser: PersonalLocalBrowserHandle | undefined;
  /** Every browser shutdown asked for so far, chained; never dropped. */
  browserShutdown: Promise<void> | undefined;
  /** A browser whose stop failed may still hold its profiles open. */
  browserHeld: boolean;
  child: UtilityProcessLike | undefined;
  /**
   * The Deployment whose computer-use bridge this slot holds, while it holds
   * one. It is kept on the slot rather than read from the active target so a
   * cancelled launch can still give the bridge back: computer use is started
   * for every enrolled slot, and a listener nobody stops is a listener.
   */
  computerUseSlotId: DeploymentId | undefined;
  /** Exact cleanup proof retained after a bridge leaves the service map. */
  computerUseDrain: ComputerUseWorkerCleanup | undefined;
  cleanupWait: AbortController | undefined;
  /** Ends the wait between two tries to sign in again (`#signInAgainNow`), while there is one. */
  endSignInWait: ((why: "bound" | "now") => void) | undefined;
  /** Every computer-use shutdown asked for so far, chained; never dropped. */
  computerUseShutdown: Promise<void> | undefined;
  /** The exit of {@link RunnerSlot.child}, resolved by its exit event alone. */
  childExit: Promise<void> | undefined;
  detail: string;
  /** A removal left the saved passwords on this Mac, which its line says whatever else it says. */
  passwordsKept: boolean;
  desiredEnabled: boolean;
  enrolled: boolean;
  environmentId: DesktopLocalExecutionStatus["runner"]["environmentId"];
  runnerId: DesktopLocalExecutionStatus["runner"]["runnerId"];
  intentGeneration: number;
  /**
   * Every worker this slot has forked that has not been seen to exit. A killed
   * child leaves `child` at once so its late messages are ignored, but stays
   * here until its exit event: nothing may delete this slot's identity, host
   * key or browser profiles while one of these is still pending.
   */
  pendingExits: Set<Promise<void>>;
  startPromise: Promise<DesktopLocalExecutionStatus> | undefined;
  state: DesktopLocalExecutionStatus["runner"]["state"];
  waiting: boolean;
  stopPromise: Promise<void> | undefined;
}

/** Without a session bound to this Mac that still runs, only its person's sign-in makes a new one. */
function sessionIsOver({ boundSession }: DeviceMembership, now: number): boolean {
  return (
    !boundSession ||
    Math.min(Date.parse(boundSession.expiresAt), Date.parse(boundSession.absoluteExpiresAt)) <= now
  );
}

export class LocalRunnerService {
  readonly #log: ShutdownLog;
  readonly #assertAccountSource: NonNullable<LocalRunnerServiceDependencies["assertAccountSource"]>;
  #accountGeneration = 0;
  readonly #leaveFetch: typeof fetch;
  readonly #now: () => number;
  readonly #pendingEnrollments = new Map<
    string,
    { deploymentId: DeploymentId; id: string; expiresAt: string }
  >();
  /** One in-flight bind per Deployment, valid only for the setup generation it started in. */
  readonly #bindings = new Map<
    DeploymentId,
    { generation: number; attempt: Promise<DesktopDeviceSessionBinding> }
  >();
  /** Main-owned automatic bind failure detail projected onto `membership.sessionState`. */
  readonly #bindFailures = new Map<DeploymentId, string>();
  readonly #bindRetryTimers = new Map<DeploymentId, ReturnType<typeof setTimeout>>();
  readonly #bindAttempts = new Map<DeploymentId, number>();
  readonly #lastAutoBindAt = new Map<DeploymentId, number>();
  readonly #bindRetryDelaysMs: readonly number[];
  readonly #hostApiFor: LocalRunnerServiceDependencies["hostApi"];
  readonly #mainComputer: LocalRunnerServiceDependencies["mainComputer"];
  readonly #fenceDeployment: NonNullable<LocalRunnerServiceDependencies["fenceDeployment"]>;
  readonly #clearDeploymentSession: NonNullable<
    LocalRunnerServiceDependencies["clearDeploymentSession"]
  >;
  readonly #allowDeployment: NonNullable<LocalRunnerServiceDependencies["allowDeployment"]>;
  readonly #starts = new Map<
    DeploymentId,
    { input: DesktopStartLocalRunnerInput; promise: Promise<DesktopLocalExecutionStatus> }
  >();
  readonly #sessionCleanups = new Map<DeploymentId, Promise<void>>();
  readonly #obligations = new Map<DeploymentId, Promise<void>>();
  readonly #leaveTimers = new Map<DeploymentId, ReturnType<typeof setTimeout>>();
  readonly #fenced = new Set<DeploymentId>();
  /**
   * Deployments whose membership the Runner confirmed after a session loss,
   * and that have not proved a working Host session since. Another session
   * loss here is about the session alone: the device is still a member, so it
   * asks for sign-in instead of confirming the membership again. Without this,
   * a reopened Deployment that still has no session is refused, confirmed and
   * reopened forever.
   */
  readonly #awaitingSession = new Set<DeploymentId>();
  /**
   * Whose Opensteer runs on another computer now, until that one has confirmed this Mac: under the
   * intent it was seen with, so that a removal or a new setup forgets it.
   */
  readonly #switched = new Map<DeploymentId, number>();
  /** The person pressed Sign in there, and no session has been made since. */
  readonly #signingIn = new Set<DeploymentId>();
  /**
   * Signing in again after a restore: the Host refusing the old session is expected meanwhile. One
   * begun under an earlier intent no longer counts, wherever it has got to.
   */
  readonly #signingInAgain = new Map<
    DeploymentId,
    { readonly generation: number; readonly attempt: Promise<void> }
  >();
  /**
   * Whose Host doesn't know this Mac's identity (`runner.worker.not-recognized`). It counts as not
   * added there, its Runner waits, and its key, browser profiles and passwords stay: the person
   * adds it again with that same key. Forgotten when it is started again, and when this app quits,
   * so a Host that knows it after all has it back.
   */
  readonly #notRecognized = new Set<DeploymentId>();
  /** One session-loss transition per Deployment at a time; overlapping reports join it. */
  readonly #sessionLosses = new Map<DeploymentId, Promise<void>>();
  readonly #profileErasure: DesktopBrowserProfileErasure;
  readonly #passwords: LocalRunnerServiceDependencies["passwords"];
  readonly #config: DesktopConfiguration;
  readonly #browser: LocalRunnerServiceDependencies["browser"];
  readonly #computerUse: LocalRunnerServiceDependencies["computerUse"];
  readonly #computerName: NonNullable<LocalRunnerServiceDependencies["computerName"]>;
  readonly #fork: LocalRunnerServiceDependencies["fork"];
  readonly #homeDirectory: string;
  readonly #appVersion: string | undefined;
  readonly #inspectIdentity: NonNullable<LocalRunnerServiceDependencies["inspectIdentity"]>;
  readonly #listeners = new Set<() => void>();
  readonly #preferenceMutations = new MutationQueue();
  readonly #setupIssuances = new MutationQueue();
  readonly #preferencePath: string;
  /** Failed starts since this Deployment's Runner last connected healthily. */
  readonly #restartPolicies = new Map<DeploymentId, RestartPolicy>();
  readonly #restartDelayMs: LocalRunnerServiceDependencies["restartDelayMs"];
  readonly #restartTimers = new Map<DeploymentId, ReturnType<typeof setTimeout>>();
  readonly #runners = new Map<DeploymentId, RunnerSlot>();
  readonly #runtimeRelease: NonNullable<LocalRunnerServiceDependencies["runtimeRelease"]>;
  readonly #stopTimeouts: Required<NonNullable<LocalRunnerServiceDependencies["stopTimeouts"]>> & {
    readonly agentModeMs: number;
  };
  readonly #targets: DesktopLocalRunnerTargetAuthority;
  readonly #unsubscribeTargets: () => void;
  readonly #userEnvironment: PersonalUserEnvironmentPort;
  #reconcileTail: Promise<void> = Promise.resolve();
  #shuttingDown = false;
  readonly #agentsStoppedSince: (() => string | null) | undefined;
  readonly #assertMayAttach: (deploymentId: DeploymentId) => Promise<void>;
  /** Enabled here, and waiting for their Opensteer to say which company it belongs to. */
  readonly #attachWaits = new Set<DeploymentId>();
  readonly #confirmShutdown: typeof confirmRunnerShutdown;
  readonly #assertStartAllowed: LocalRunnerServiceDependencies["assertStartAllowed"];
  readonly #onUncontainedBoot: LocalRunnerServiceDependencies["onUncontainedBoot"];
  readonly #onFinishingSignIn: LocalRunnerServiceDependencies["onFinishingSignIn"];
  readonly #browserExit: BrowserExitService | undefined;

  constructor(config: DesktopConfiguration, dependencies: LocalRunnerServiceDependencies) {
    this.#log =
      dependencies.log ?? ((event, fields) => console.info(JSON.stringify({ event, ...fields })));
    this.#config = config;
    this.#assertAccountSource = dependencies.assertAccountSource ?? (() => undefined);
    this.#leaveFetch = dependencies.leaveFetch ?? fetch;
    this.#now = dependencies.now ?? (() => Date.now());
    this.#hostApiFor = dependencies.hostApi;
    this.#mainComputer = dependencies.mainComputer;
    this.#fenceDeployment = dependencies.fenceDeployment ?? (() => undefined);
    this.#clearDeploymentSession = dependencies.clearDeploymentSession ?? (async () => undefined);
    this.#allowDeployment = dependencies.allowDeployment ?? (async () => undefined);
    this.#browser = dependencies.browser;
    this.#profileErasure =
      dependencies.profileErasure ?? new DesktopBrowserProfileErasure(config.dataDirectory);
    this.#passwords = dependencies.passwords;
    this.#computerUse = dependencies.computerUse;
    this.#computerName = dependencies.computerName ?? computerName;
    this.#fork = dependencies.fork;
    this.#appVersion = dependencies.appVersion;
    this.#homeDirectory = path.resolve(dependencies.homeDirectory ?? homedir());
    this.#inspectIdentity = dependencies.inspectIdentity ?? inspectRunnerIdentity;
    this.#runtimeRelease =
      dependencies.runtimeRelease ??
      (async () => {
        try {
          return runnerRuntime(await readPersonalRuntimeRelease(config.personal.releaseDirectory));
        } catch (error) {
          throw new Error(
            "The bundled Personal agent runtime is unavailable. Repair or reinstall Opensteer to connect this Mac.",
            { cause: error },
          );
        }
      });
    this.#preferencePath = path.join(config.localExecution.dataDirectory, "desktop-runner.json");
    this.#restartDelayMs = dependencies.restartDelayMs;
    this.#bindRetryDelaysMs = dependencies.bindRetryDelaysMs ?? defaultBindRetryDelaysMs;
    this.#stopTimeouts = {
      agentModeMs: dependencies.stopTimeouts?.gracefulMs ?? runnerShutdownProofTimeoutMs,
      workerCleanupMs: dependencies.stopTimeouts?.workerCleanupMs ?? workerCleanupTimeoutMs,
      forcedMs: dependencies.stopTimeouts?.forcedMs ?? forcedStopTimeoutMs,
      gracefulMs: dependencies.stopTimeouts?.gracefulMs ?? gracefulStopTimeoutMs,
      finishingSignInMs: dependencies.stopTimeouts?.finishingSignInMs ?? runnerFinishingSignInMs,
      removalMs: dependencies.stopTimeouts?.removalMs ?? removalExitTimeoutMs,
    };
    this.#targets = dependencies.targets;
    this.#userEnvironment = dependencies.userEnvironment ?? new NativePersonalUserEnvironment();
    this.#agentsStoppedSince = dependencies.agentsStoppedSince;
    this.#assertMayAttach = dependencies.assertMayAttach ?? (async () => undefined);
    this.#confirmShutdown = dependencies.confirmShutdown ?? confirmRunnerShutdown;
    this.#assertStartAllowed = dependencies.assertStartAllowed;
    this.#onUncontainedBoot = dependencies.onUncontainedBoot;
    this.#onFinishingSignIn = dependencies.onFinishingSignIn;
    this.#browserExit = dependencies.browserExit;
    this.#unsubscribeTargets = this.#targets.subscribe(() => void this.reconcile());
  }

  async checkComputerUseRunnerTarget(
    deploymentId: string,
    runnerId: string,
  ): Promise<ComputerUseRunnerTargetResult> {
    const parsedDeploymentId = DeploymentIdSchema.parse(deploymentId);
    const membership = (await readMemberships(this.#preferencePath)).runners[parsedDeploymentId];
    if (this.#fenced.has(parsedDeploymentId) || membership?.state !== "active")
      return { local: false, reason: "not-local" };
    let target: DesktopLocalRunnerTarget;
    try {
      target = await this.#targets.resolve(parsedDeploymentId);
    } catch (error) {
      if (error instanceof LocalRunnerDeploymentUnavailableError)
        return { local: false, reason: "deployment-changed" };
      throw error;
    }
    const identity = await this.#inspectIdentity(this.#deploymentDataDirectory(parsedDeploymentId));
    if (!identity?.enrolled || identity.runnerId !== runnerId) {
      return { local: false, reason: "not-local" };
    }
    if (!(await this.#targets.isCurrent(target))) {
      return { local: false, reason: "deployment-changed" };
    }
    return { local: true };
  }

  async status(deploymentIdInput: DeploymentId | string): Promise<DesktopLocalExecutionStatus> {
    const deploymentId = DeploymentIdSchema.parse(deploymentIdInput);
    const slot = this.#slot(deploymentId);
    const stored = (await readMemberships(this.#preferencePath)).runners[deploymentId];
    if (!slot.child && !slot.stopPromise && slot.state !== "failed") {
      let target: DesktopLocalRunnerTarget | null = null;
      try {
        target = await this.#targets.resolve(deploymentId);
        slot.waiting = false;
      } catch (error) {
        target = null;
        slot.waiting = error instanceof LocalRunnerDeploymentUnavailableError;
      }
      const identity =
        stored?.state === "active"
          ? await this.#inspectIdentity(this.#deploymentDataDirectory(deploymentId))
          : null;
      if (identity && (!target || (await this.#targets.isCurrent(target)))) {
        slot.enrolled = identity.enrolled;
        slot.environmentId = identity.environmentId;
        slot.runnerId = identity.runnerId;
      } else {
        this.#resetIdentity(slot);
      }
      if (target && !(await this.#targets.isCurrent(target))) {
        throw new Error("The deployment route changed while this computer's status was read.");
      }
    }
    if (stored?.state === "active" && !slot.child) {
      const identity = await this.#inspectIdentity(this.#deploymentDataDirectory(deploymentId));
      if (identity) {
        slot.enrolled = identity.enrolled;
        slot.runnerId = identity.runnerId;
        slot.environmentId = identity.environmentId;
      }
    }
    if (this.#notRecognized.has(deploymentId)) slot.enrolled = false;
    const computer = await this.#computerName();
    const status = localExecutionStatus(deploymentId, this.#runnerSnapshot(slot), {
      computerName: computer,
    });
    const bindFailure =
      stored?.state === "active" ? this.#bindFailures.get(deploymentId) : undefined;
    const sessionState = stored?.confirmingSession
      ? "confirming"
      : stored?.needsSignIn
        ? "sign-in-again"
        : bindFailure !== undefined
          ? "bind-failed"
          : "ready";
    return {
      ...status,
      membership: {
        state: stored?.state === "active" && slot.waiting ? "waiting" : (stored?.state ?? "none"),
        // That Opensteer has no such device, so this Mac is none there until it is added again.
        runnerId: this.#notRecognized.has(deploymentId)
          ? null
          : (stored?.runnerId ?? slot.runnerId),
        generation: stored?.generation ?? 0,
        leaveUnconfirmed: stored?.state === "leaving" || (stored?.legacyLeaves.length ?? 0) > 0,
        ...(slot.passwordsKept ? { passwordsKept: true } : {}),
        enrolled: slot.enrolled,
        sessionState,
        ...(sessionState === "bind-failed" && bindFailure && bindFailure.length > 0
          ? { sessionDetail: bindFailure }
          : {}),
      },
    };
  }

  /** Enrols and starts this Mac's device Runner for a Deployment. */
  start(input: DesktopStartLocalRunnerInput): Promise<DesktopLocalExecutionStatus> {
    const parsed = DesktopStartLocalRunnerInputSchema.parse(input);
    const current = this.#starts.get(parsed.deploymentId);
    if (current) {
      if (JSON.stringify(current.input) === JSON.stringify(parsed)) return current.promise;
      return Promise.reject(
        new Error("This Mac's setup is already connecting. Wait for it to finish."),
      );
    }
    const promise = this.#startNow(parsed);
    this.#starts.set(parsed.deploymentId, { input: parsed, promise });
    const done = () => {
      if (this.#starts.get(parsed.deploymentId)?.promise === promise)
        this.#starts.delete(parsed.deploymentId);
    };
    void promise.then(done, done);
    return promise;
  }

  async prepareDeviceSetup(input: DesktopStartLocalRunnerInput): Promise<DevicePreparedIdentity> {
    const parsed = DesktopStartLocalRunnerInputSchema.parse(input);
    if (parsed.enrollmentToken)
      throw new Error("Prepare this Mac before requesting its enrollment.");
    const accountGeneration = this.#accountGeneration;
    const slot = this.#slot(parsed.deploymentId);
    const generation = slot.intentGeneration;
    const target = await this.#targets.resolve(parsed.deploymentId);
    await this.#assertMayAttach(parsed.deploymentId);
    const assertCurrent = () => {
      if (
        this.#shuttingDown ||
        accountGeneration !== this.#accountGeneration ||
        generation !== slot.intentGeneration ||
        this.#fenced.has(parsed.deploymentId)
      )
        throw new Error("Device setup was cancelled by sign-out or removal.");
      if (target.source.kind === "account") this.#assertAccountSource(target.source);
    };
    assertCurrent();
    let prepared: DevicePreparedIdentity | undefined;
    await this.#mutatePreference(async (preference) => {
      assertCurrent();
      const current = preference.runners[parsed.deploymentId];
      if (
        current &&
        (current.state !== "active" || current.confirmingSession || current.needsSignIn)
      )
        throw new Error("Resume this Mac's sign-in before setting it up.");
      if (!hostFollows(current, target))
        throw new Error("This Opensteer changed. Add this Mac again.");
      const identity = await new FileRunnerIdentityStore({
        dataDirectory: this.#deploymentDataDirectory(parsed.deploymentId),
      }).loadOrCreate();
      assertCurrent();
      prepared = { runnerId: identity.runnerId, publicKeyPem: identity.publicKeyPem };
      return {
        ...preference,
        runners: {
          ...preference.runners,
          [parsed.deploymentId]: {
            ...(current ?? membershipIntent(parsed.runnerName)),
            runnerId: identity.runnerId,
            deploymentName: target.name ?? current?.deploymentName ?? null,
            runnerName: parsed.runnerName,
            prepared: true,
            provenance: current?.provenance ?? target.source,
            hostAuthority: target.authority,
            lastVerifiedRoute: { origin: target.hostUrl, accessRoute: target.accessRoute },
          },
        },
      };
    });
    assertCurrent();
    if (!prepared) throw new Error("Device setup was not prepared.");
    return prepared;
  }

  withPreparedEnrollment<T>(
    deploymentId: DeploymentId,
    command: HostApiCommandInput,
    operation: () => Promise<T>,
  ): Promise<T> {
    if (command.type !== "runner.enrollment.createLocal" || !command.preparedIdentity)
      return operation();
    const prepared = DevicePreparedIdentitySchema.parse(command.preparedIdentity);
    const accountGeneration = this.#accountGeneration;
    return this.#setupIssuances.run(async () => {
      const row = (await readMemberships(this.#preferencePath)).runners[deploymentId];
      if (
        accountGeneration !== this.#accountGeneration ||
        row?.state !== "active" ||
        !row.prepared ||
        row.runnerId !== prepared.runnerId ||
        this.#fenced.has(deploymentId)
      )
        throw new Error("Device setup was cancelled before enrollment issuance.");
      if (row.provenance?.kind === "account") this.#assertAccountSource(row.provenance);
      const identity = await this.#signingIdentity(
        deploymentId,
        RunnerIdSchema.parse(prepared.runnerId),
      );
      if (
        createPublicKey(identity.privateKey).export({ format: "pem", type: "spki" }).toString() !==
        prepared.publicKeyPem
      )
        throw new Error("Enrollment does not match this Mac's prepared key.");
      await this.#mutatePreference((preference) => {
        const current = preference.runners[deploymentId];
        if (current?.state !== "active" || this.#fenced.has(deploymentId))
          throw new Error("Device setup was cancelled before enrollment issuance.");
        return {
          ...preference,
          runners: { ...preference.runners, [deploymentId]: { ...current, issuanceStarted: true } },
        };
      });
      return operation();
    });
  }

  async #accountMembershipInventory(): Promise<DeviceMemberships> {
    await this.#discoverMemberships();
    const preference = await readMemberships(this.#preferencePath);
    for (const [idValue, row] of Object.entries(preference.runners)) {
      const id = DeploymentIdSchema.parse(idValue);
      if (row.state !== "active" || row.provenance) continue;
      let target: DesktopLocalRunnerTarget;
      try {
        target = await this.#targets.resolve(id);
      } catch (error) {
        if (error instanceof LocalRunnerDeploymentUnavailableError) continue;
        throw error;
      }
      await this.#mutatePreference((current) => {
        const stored = current.runners[id];
        if (stored?.state !== "active" || stored.provenance) return current;
        return {
          ...current,
          runners: {
            ...current.runners,
            [id]: {
              ...stored,
              provenance: target.source,
              deploymentName: target.name ?? stored.deploymentName,
              hostAuthority: target.authority,
              lastVerifiedRoute: { origin: target.hostUrl, accessRoute: target.accessRoute },
            },
          },
        };
      });
    }
    return readMemberships(this.#preferencePath);
  }

  async accountSignOutPreview(): Promise<readonly { deploymentId: string; name: string }[]> {
    const preference = await this.#accountMembershipInventory();
    if (Object.values(preference.runners).some((row) => row.state === "active" && !row.provenance))
      throw new Error("Reconnect the waiting Opensteers to identify this Mac's memberships.");
    return Object.entries(preference.runners)
      .filter(([, row]) => row.state === "active" && row.provenance?.kind === "account")
      .map(([deploymentId, row]) => ({ deploymentId, name: row.deploymentName ?? "an Opensteer" }));
  }

  /** The Opensteers this Mac has joined and not left, as read from its membership file. */
  async joinedDeploymentIds(): Promise<ReadonlySet<string>> {
    const preference = await readMemberships(this.#preferencePath);
    return new Set(
      Object.entries(preference.runners)
        .filter(([, row]) => row.state === "active" && row.runnerId !== null)
        .map(([deploymentId]) => deploymentId),
    );
  }

  async #startNow(parsed: DesktopStartLocalRunnerInput): Promise<DesktopLocalExecutionStatus> {
    await this.#finishLegacyLeaves(parsed.deploymentId);
    const membership = (await readMemberships(this.#preferencePath)).runners[parsed.deploymentId];
    if (this.#fenced.has(parsed.deploymentId) || (membership && membership.state !== "active"))
      throw new Error("This Mac was removed. Add it again to use it with this Opensteer.");
    this.#cancelRestart(parsed.deploymentId);
    this.#notRecognized.delete(parsed.deploymentId);
    const slot = this.#slot(parsed.deploymentId);
    const intentGeneration = this.#enableIntent(slot);
    try {
      await this.#reconcileTail;
      this.#assertCurrentIntent(slot, intentGeneration);
      const target = await this.#targets.resolve(parsed.deploymentId);
      if (target.source.kind === "account") this.#assertAccountSource(target.source);
      await this.#assertMayAttach(parsed.deploymentId);
      slot.waiting = false;
      this.#assertCurrentIntent(slot, intentGeneration);
      // Membership is durable before the worker exists. A crash between the
      // Runner saving its enrolled identity and this app hearing about it
      // would otherwise leave a computer the Deployment lists and this Mac
      // never starts again — and, on Personal, with no switch to press.
      await this.#mutatePreference(async (preference) => {
        this.#assertCurrentIntent(slot, intentGeneration);
        const current = preference.runners[parsed.deploymentId];
        if (current && current.state !== "active")
          throw new Error("Device setup was cancelled by removal.");
        if (
          current?.prepared &&
          parsed.enrollmentToken &&
          current.pendingEnrollment?.tokenHash !==
            createHash("sha256").update(parsed.enrollmentToken).digest("hex")
        )
          throw new Error("This enrollment does not belong to the prepared setup attempt.");
        if (!hostFollows(current, target))
          throw new Error("This Opensteer changed. Add this Mac again.");
        if (target.source.kind === "account") this.#assertAccountSource(target.source);
        // A former main computer may still be installing this very identity.
        const identity = await new FileRunnerIdentityStore({
          dataDirectory: this.#deploymentDataDirectory(parsed.deploymentId),
        }).loadOrCreate();
        this.#assertCurrentIntent(slot, intentGeneration);
        if (target.source.kind === "account") this.#assertAccountSource(target.source);
        return {
          ...preference,
          runners: {
            ...preference.runners,
            [parsed.deploymentId]: {
              ...(current ?? membershipIntent(parsed.runnerName)),
              runnerId: identity.runnerId,
              pendingEnrollment: current?.prepared
                ? current.pendingEnrollment
                : parsed.enrollmentToken
                  ? this.#enrollmentForToken(parsed.deploymentId, parsed.enrollmentToken)
                  : (current?.pendingEnrollment ?? null),
              runnerName: parsed.runnerName,
              deploymentName: target.name ?? current?.deploymentName ?? null,
              provenance: current?.provenance ?? target.source,
              hostAuthority: target.authority,
              lastVerifiedRoute: { origin: target.hostUrl, accessRoute: target.accessRoute },
            },
          },
        };
      });
      this.#assertCurrentIntent(slot, intentGeneration);
      return await this.#start(target, parsed.runnerName, parsed.enrollmentToken, intentGeneration);
    } catch (error) {
      if (this.#intentIsCurrent(slot, intentGeneration)) this.#disableIntent(slot);
      throw error;
    }
  }

  /**
   * Asks every running worker to look for engines now; each Runner tells its
   * Host only when what it can run changed.
   */
  recheckEngines(): void {
    for (const slot of this.#runners.values()) {
      if (slot.child) slot.child.postMessage(runnerWorkerEnginesRecheckMessage);
    }
  }

  notifySleeping(): void {
    this.#notifyPower({ type: "runner.worker.power.sleeping" });
  }

  notifyAwake(): void {
    this.#notifyPower({ type: "runner.worker.power.awake" });
  }

  /**
   * Called after system wake: notifies live workers awake, probes every live
   * worker's Host socket (cutting any backoff short), and resets restart
   * backoff for failed enrolled slots before reconciling them back online.
   */
  async resume(): Promise<void> {
    if (this.#shuttingDown) return;
    this.notifyAwake();
    for (const [deploymentId, slot] of this.#runners) {
      if (slot.child) {
        this.#postWake(slot.child);
      } else if (slot.state === "failed" && slot.desiredEnabled) {
        this.#cancelRestart(deploymentId);
      }
    }
    await this.reconcile();
  }

  /**
   * Called when the desktop client connects to a Deployment: wakes that
   * Deployment's local Runner if it is reconnecting, stale, waiting for a
   * route, or previously backed off / stopped after transient startup failures.
   */
  async wakeDeployment(
    deploymentIdInput: string,
    options: { readonly probeIfRunning?: boolean } = {},
  ): Promise<void> {
    if (this.#shuttingDown) return;
    const deploymentId = DeploymentIdSchema.parse(deploymentIdInput);
    const slot = this.#runners.get(deploymentId);
    if (!slot) {
      const row = (await readMemberships(this.#preferencePath)).runners[deploymentId];
      if (row?.state === "active") await this.reconcile();
      return;
    }
    if (slot.child) {
      if (slot.state !== "running" || options.probeIfRunning) {
        this.#postWake(slot.child);
      }
      return;
    }
    if ((slot.state === "failed" || slot.waiting) && slot.desiredEnabled) {
      this.#cancelRestart(deploymentId);
      await this.reconcile();
    }
  }

  #postWake(child: UtilityProcessLike): void {
    try {
      child.postMessage(runnerWorkerWakeMessage);
    } catch {
      // A worker can exit before the supervisor sees its exit event.
    }
  }

  #notifyPower(message: RunnerWorkerPowerMessage): void {
    for (const { child } of this.#runners.values()) {
      try {
        child?.postMessage(message);
      } catch {
        // A worker can exit before the supervisor sees its exit event.
      }
    }
  }

  /**
   * Hands one direct `MessagePortMain` (from an Electron Encoder Web Worker)
   * straight to the running Runner `utilityProcess` serving `runtimeId`.
   *
   * Strictly enforces exact Deployment matching (`desktop-browser:${deploymentId}`)
   * so one Deployment's browser pixels can NEVER be routed to another Deployment's Runner.
   */
  attachMediaStreamPort(
    runtimeId: string,
    stream: number,
    port: Electron.MessagePortMain,
  ): boolean {
    if (this.#shuttingDown) return false;
    for (const [deploymentId, slot] of this.#runners) {
      if (!slot.child || slot.state === "stopping" || slot.stopPromise !== undefined) continue;
      if (runtimeId === `desktop-browser:${deploymentId}`) {
        try {
          slot.child.postMessage({ type: "runner.worker.media-port", stream }, [port]);
          return true;
        } catch {
          return false;
        }
      }
    }
    return false;
  }

  async startIfEnabled(): Promise<void> {
    await this.#preferenceMutations.run(async () => {
      await writeMemberships(this.#preferencePath, await readMemberships(this.#preferencePath));
    });
    await this.reconcile();
    // A binding the Host committed whose receipt was lost is recorded here, so
    // session-loss fencing never depends on a window loading this Deployment.
    const rows = await readMemberships(this.#preferencePath);
    await Promise.all(
      Object.entries(rows.runners)
        .filter(([, row]) => row.state === "active" && row.runnerId)
        .map(([id]) =>
          this.#bindDeviceSession(DeploymentIdSchema.parse(id), { submit: false }).catch(
            (error: unknown) =>
              this.#log("desktop.device.bound-session-unconfirmed", {
                deploymentId: id,
                message: safeDetail(error),
              }),
          ),
        ),
    );
    await this.#profileErasure.finishPending();
  }

  async setUpDevice(input: DesktopStartLocalRunnerInput): Promise<DesktopLocalExecutionStatus> {
    const parsed = DesktopStartLocalRunnerInputSchema.parse(input);
    const existing = (await readMemberships(this.#preferencePath)).runners[parsed.deploymentId];
    const slot = this.#slot(parsed.deploymentId);
    const generation = slot.intentGeneration;
    const assertSetupCurrent = () => {
      if (slot.intentGeneration !== generation)
        throw new Error("Device setup was cancelled before authorization resumed.");
    };
    if (parsed.enrollmentToken && existing && existing.state !== "active")
      throw new Error("Resume device setup before handing off an enrollment.");
    if (existing?.state === "active" && existing.confirmingSession)
      throw new Error("Waiting for the Runner to confirm this Mac is still a device.");
    if (existing?.state === "leaving") throw new Error("This Mac's leave is still unconfirmed.");
    if (existing?.state === "removed") {
      this.#awaitingSession.delete(parsed.deploymentId);
      await this.#finishObligation(parsed.deploymentId);
      await this.#profileErasure.prepare(parsed.deploymentId);
      await this.#mutatePreference((preference) => {
        assertSetupCurrent();
        const current = preference.runners[parsed.deploymentId];
        if (current?.state !== "removed" || current.generation !== existing.generation)
          throw new Error("Device membership changed during setup.");
        return {
          ...preference,
          runners: {
            ...preference.runners,
            [parsed.deploymentId]: {
              ...membershipIntent(parsed.runnerName),
              generation: existing.generation + 1,
              legacyLeaves: current.legacyLeaves,
            },
          },
        };
      });
    }
    assertSetupCurrent();
    await this.#sessionCleanups.get(parsed.deploymentId);
    assertSetupCurrent();
    await this.#allowDeployment(parsed.deploymentId);
    assertSetupCurrent();
    await this.#mutatePreference((preference) => {
      assertSetupCurrent();
      const row = preference.runners[parsed.deploymentId];
      if (!row?.needsSignIn) return preference;
      this.#signingIn.add(parsed.deploymentId);
      return {
        ...preference,
        runners: { ...preference.runners, [parsed.deploymentId]: { ...row, needsSignIn: false } },
      };
    });
    assertSetupCurrent();
    this.#fenced.delete(parsed.deploymentId);
    this.#clearBindState(parsed.deploymentId);
    if (existing?.needsSignIn && slot.confirmationOnly) void this.reconcile();
    if (parsed.enrollmentToken) {
      await this.start(parsed);
      await this.sessionEstablished(parsed.deploymentId, { bypassCooldown: true });
    }
    return this.status(parsed.deploymentId);
  }

  /**
   * Called by Electron main whenever a non-owner Host session becomes ready or
   * recovers. Main owns device session binding: no renderer or Home UI needs
   * to trigger it. Transient failures retry with bounded backoff; terminal or
   * exhausted failures surface via `membership.sessionState === "bind-failed"`.
   */
  async sessionEstablished(
    deploymentIdInput: string,
    options: { readonly bypassCooldown?: boolean } = {},
  ): Promise<void> {
    if (this.#shuttingDown || !this.#hostApiFor) return;
    const deploymentId = DeploymentIdSchema.parse(deploymentIdInput);
    if (this.#fenced.has(deploymentId)) return;
    if (this.#attachWaits.delete(deploymentId)) await this.reconcile();
    // Never re-enter while an attempt is already in flight (e.g. if a 401
    // recovery fired during our own sessions.list / bind call).
    if (this.#bindings.has(deploymentId)) return;
    const now = this.#now();
    const lastAt = this.#lastAutoBindAt.get(deploymentId);
    if (!options.bypassCooldown && lastAt !== undefined && now - lastAt < autoBindCooldownMs)
      return;
    const row = (await readMemberships(this.#preferencePath)).runners[deploymentId];
    if (row?.state !== "active" || !row.runnerId || row.confirmingSession || row.needsSignIn)
      return;
    const enrolled = await this.#isEnrolled(deploymentId);
    if (!enrolled) {
      if (this.#clearBindState(deploymentId)) this.#emit();
      return;
    }
    if (this.#shuttingDown || this.#fenced.has(deploymentId) || this.#bindings.has(deploymentId))
      return;
    this.#lastAutoBindAt.set(deploymentId, this.#now());
    const attemptEpoch = this.#nextBindAttempt(deploymentId);
    await this.#runAutomaticBind(deploymentId, attemptEpoch, 0);
  }

  async #isEnrolled(deploymentId: DeploymentId): Promise<boolean> {
    if (this.#notRecognized.has(deploymentId)) return false;
    if (this.#runners.get(deploymentId)?.enrolled) return true;
    const descriptor = await this.#inspectIdentity(this.#deploymentDataDirectory(deploymentId));
    return descriptor?.enrolled === true;
  }

  async #runAutomaticBind(
    deploymentId: DeploymentId,
    attemptEpoch: number,
    retryIndex: number,
  ): Promise<void> {
    if (
      this.#shuttingDown ||
      this.#fenced.has(deploymentId) ||
      this.#bindAttempts.get(deploymentId) !== attemptEpoch
    )
      return;
    try {
      await this.bindDeviceSession(deploymentId);
    } catch (error: unknown) {
      if (
        this.#shuttingDown ||
        this.#fenced.has(deploymentId) ||
        this.#bindAttempts.get(deploymentId) !== attemptEpoch
      )
        return;
      const delayMs = this.#bindRetryDelaysMs[retryIndex];
      if (delayMs !== undefined && isRetryableBindError(error)) {
        const timer = setTimeout(() => {
          if (this.#bindRetryTimers.get(deploymentId) === timer)
            this.#bindRetryTimers.delete(deploymentId);
          void this.#runAutomaticBind(deploymentId, attemptEpoch, retryIndex + 1);
        }, delayMs);
        timer.unref();
        this.#bindRetryTimers.set(deploymentId, timer);
        return;
      }
      this.#bindFailures.set(deploymentId, safeDetail(error));
      this.#emit();
    }
  }

  #nextBindAttempt(deploymentId: DeploymentId): number {
    this.#cancelBindRetry(deploymentId);
    const next = (this.#bindAttempts.get(deploymentId) ?? 0) + 1;
    this.#bindAttempts.set(deploymentId, next);
    return next;
  }

  #cancelBindRetry(deploymentId: DeploymentId): void {
    const timer = this.#bindRetryTimers.get(deploymentId);
    if (!timer) return;
    clearTimeout(timer);
    this.#bindRetryTimers.delete(deploymentId);
  }

  #clearBindState(deploymentId: DeploymentId): boolean {
    this.#nextBindAttempt(deploymentId);
    this.#lastAutoBindAt.delete(deploymentId);
    return this.#bindFailures.delete(deploymentId);
  }

  /**
   * Binds this Mac's own signed-in session to its device identity. Main holds
   * both the session cookie and the device key, so it reads which session is
   * current, signs that one and submits it itself: no other process can ask it
   * to sign a session it does not hold. Concurrent calls share one attempt.
   */
  bindDeviceSession(deploymentIdInput: string): Promise<DesktopDeviceSessionBinding> {
    const deploymentId = DeploymentIdSchema.parse(deploymentIdInput);
    const generation = this.#slot(deploymentId).intentGeneration;
    const inFlight = this.#bindings.get(deploymentId);
    if (inFlight?.generation === generation) return inFlight.attempt;
    const attempt = this.#bindDeviceSession(deploymentId, { submit: true })
      .then((outcome) => {
        if (outcome === "unbound") throw new Error("This Mac's sign-in was not bound.");
        this.#cancelBindRetry(deploymentId);
        this.#slot(deploymentId).endSignInWait?.("bound");
        if (this.#bindFailures.delete(deploymentId)) this.#emit();
        return outcome;
      })
      .catch((error: unknown) => {
        this.#log("desktop.device.bind-failed", {
          deploymentId,
          message: safeDetail(error),
          ...(error instanceof DesktopHostApiError
            ? { code: error.code, ...(error.reason ? { reason: error.reason } : {}) }
            : {}),
        });
        throw error;
      })
      .finally(() => {
        if (this.#bindings.get(deploymentId)?.attempt === attempt)
          this.#bindings.delete(deploymentId);
      });
    this.#bindings.set(deploymentId, { generation, attempt });
    return attempt;
  }

  /**
   * Signs presence proofs for this Mac's own session in that Opensteer, binding it first when the
   * Home has not; null when this Mac cannot: it is not an active device there, or the session
   * asked about is not the one this Mac holds. Only main holds the key; it signs only after the
   * caller's Touch ID succeeded.
   */
  async presenceSigner(
    deploymentIdInput: string,
    sessionId: string,
  ): Promise<
    ((input: { readonly command: string; readonly inputDigest: string }) => PresenceProof) | null
  > {
    const deploymentId = DeploymentIdSchema.parse(deploymentIdInput);
    const membership = (await readMemberships(this.#preferencePath)).runners[deploymentId];
    let identity: { readonly privateKey: KeyObject };
    if (this.#fenced.has(deploymentId) || membership?.state !== "active" || !membership.runnerId) {
      // The main Mac's own Opensteer: the window's session is bound to the main computer.
      const main = await this.#mainComputer?.(deploymentId);
      if (!main || !(await this.#bindMainComputerSession(deploymentId, sessionId, main)))
        return null;
      identity = main;
    } else {
      await this.bindDeviceSession(deploymentId);
      const bound = (await readMemberships(this.#preferencePath)).runners[deploymentId];
      if (bound?.state !== "active" || bound.boundSession?.id !== sessionId) return null;
      identity = await this.#signingIdentity(deploymentId, membership.runnerId);
    }
    return ({ command, inputDigest }) => {
      const issuedAt = new Date().toISOString();
      return {
        issuedAt,
        signature: createPresenceSignature(identity.privateKey, {
          deploymentId,
          sessionId,
          command,
          inputDigest,
          issuedAt,
        }),
      };
    };
  }

  /**
   * Binds the window's session to the main computer, with its Runner's key, when the Home has not:
   * false when the window holds another session or it already belongs to another device.
   */
  async #bindMainComputerSession(
    deploymentId: DeploymentId,
    sessionId: string,
    main: { readonly runnerId: RunnerId; readonly privateKey: KeyObject; readonly origin: string },
  ): Promise<boolean> {
    const host = this.#hostApi(deploymentId, main.origin);
    const session = hostApiData(await host["sessions.list"]({})).sessions.find(
      (candidate) => candidate.current,
    );
    if (!session || session.id !== sessionId) return false;
    if (session.deviceId === main.runnerId) return true;
    if (session.deviceId) return false;
    const issuedAt = new Date().toISOString();
    const result = hostApiData(
      await host["commands.dispatch"]({
        type: "machine.session.bind",
        machineId: main.runnerId,
        idempotencyKey: randomUUID(),
        proof: {
          issuedAt,
          signature: createDeviceSessionBindingSignature(main.privateKey, {
            deploymentId,
            runnerId: main.runnerId,
            sessionId,
            issuedAt,
          }),
        },
      }),
    );
    return result.type === "machine.session.bind";
  }

  /**
   * Reads this Mac's current session; with `submit`, signs and binds it when
   * the Host has not. Either way a binding the Host holds is recorded, and a
   * result that outlived this membership is an error, never a success.
   */
  async #bindDeviceSession(
    deploymentId: DeploymentId,
    options: { readonly submit: boolean; readonly again?: true },
  ): Promise<DesktopDeviceSessionBinding | "unbound"> {
    const slot = this.#slot(deploymentId);
    const generation = slot.intentGeneration;
    const assertCurrent = () => {
      if (
        this.#shuttingDown ||
        this.#fenced.has(deploymentId) ||
        slot.intentGeneration !== generation
      )
        throw new Error("This Mac left before session binding completed.");
    };
    const membership = (await readMemberships(this.#preferencePath)).runners[deploymentId];
    if (this.#fenced.has(deploymentId) || membership?.state !== "active" || !membership.runnerId)
      throw new Error("This Mac isn’t one of this Opensteer’s devices right now.");
    const runnerId = membership.runnerId;
    await this.assertSessionAllowed(deploymentId);
    const target = await this.#targets.resolve(deploymentId);
    if (!hostFollows(membership, target))
      throw new DeviceSignInNeededError("This Opensteer changed. Add this Mac again.");
    assertCurrent();
    const host = this.#hostApi(deploymentId, target.hostUrl);
    const currentSession = async () =>
      hostApiData(await host["sessions.list"]({})).sessions.find((candidate) => candidate.current);
    const session = await currentSession();
    if (!session) throw new DeviceSignInNeededError("This Mac is not signed in to this Opensteer.");
    if (session.deviceId && session.deviceId !== runnerId)
      throw new DeviceSignInNeededError("This sign-in already belongs to another device.");
    assertCurrent();
    if (session.deviceId !== runnerId && !options.submit) return "unbound";
    const outcome = session.deviceId === runnerId ? "already-bound" : "bound";
    if (outcome === "bound") {
      const identity = await this.#signingIdentity(deploymentId, runnerId);
      const issuedAt = new Date().toISOString();
      assertCurrent();
      const reply = await host["commands.dispatch"]({
        type: "machine.session.bind",
        machineId: runnerId,
        // Binding is idempotent on the Host; the key only names this attempt.
        idempotencyKey: randomUUID(),
        proof: {
          issuedAt,
          signature: createDeviceSessionBindingSignature(identity.privateKey, {
            deploymentId,
            runnerId,
            sessionId: session.id,
            issuedAt,
          }),
        },
      });
      if (!reply.ok && reply.error.code === "forbidden" && !options.again) {
        assertCurrent();
        // The proof names the sign-in read above. Another may have taken its place since: once more.
        const now = await currentSession().catch(() => undefined);
        if (now && now.id !== session.id)
          return this.#bindDeviceSession(deploymentId, { ...options, again: true });
      }
      const result = hostApiData(reply);
      if (result.type !== "machine.session.bind")
        throw new Error("The Host answered session binding with another command.");
      assertCurrent();
    }
    let recorded = false;
    await this.#mutatePreference((preference) => {
      const current = preference.runners[deploymentId];
      if (
        current?.state !== "active" ||
        current.runnerId !== runnerId ||
        current.generation !== membership.generation ||
        this.#shuttingDown ||
        this.#fenced.has(deploymentId) ||
        slot.intentGeneration !== generation
      )
        return preference;
      recorded = true;
      return {
        ...preference,
        runners: {
          ...preference.runners,
          [deploymentId]: {
            ...current,
            boundSession: {
              id: session.id,
              expiresAt: session.expiresAt,
              absoluteExpiresAt: session.absoluteExpiresAt,
            },
          },
        },
      };
    });
    if (!recorded) throw new Error("This Mac left before session binding completed.");
    this.#awaitingSession.delete(deploymentId);
    // Also for a session bound before: it may be from before the move, and a rename may have failed.
    void this.#takeOwnName(host, runnerId).catch((error: unknown) =>
      this.#log("desktop.device.name-failed", { deploymentId, message: safeDetail(error) }),
    );
    this.#signingIn.delete(deploymentId);
    return outcome;
  }

  /**
   * The computer Opensteer runs on is called "Main computer" from its first start. Once Opensteer
   * moved away it is one of several, and goes by its own name unless its owner gave it another.
   */
  async #takeOwnName(host: HostApiClient, runnerId: string): Promise<void> {
    const { machines } = hostApiData(await host["machines.list"]({}));
    const here = machines.find(({ id }) => id === runnerId);
    if (here?.name !== mainComputerDefaultName) return;
    const name = (await this.#computerName()).trim().slice(0, 120);
    if (name)
      hostApiData(
        await host["commands.dispatch"]({
          type: "machine.rename",
          machineId: here.id,
          name,
          idempotencyKey: randomUUID(),
        }),
      );
  }

  async #retireEnrollment(
    deploymentId: DeploymentId,
    origin: string,
    enrollmentId: string,
  ): Promise<"consumed" | "expired" | "retired"> {
    const result = hostApiData(
      await this.#hostApi(deploymentId, origin)["commands.dispatch"]({
        type: "runner.enrollment.retire",
        enrollmentId,
        idempotencyKey: `desktop-retire:${enrollmentId}`,
      }),
    );
    if (result.type !== "runner.enrollment.retire")
      throw new Error("The Host answered enrollment retirement with another command.");
    return result.state;
  }

  async #revokeLegacyRunner(
    deploymentId: DeploymentId,
    origin: string,
    runnerId: string,
  ): Promise<void> {
    const result = hostApiData(
      await this.#hostApi(deploymentId, origin)["commands.dispatch"]({
        type: "machine.revoke",
        machineId: runnerId,
        idempotencyKey: `desktop-leave:${runnerId}`,
      }),
    );
    if (result.type !== "machine.revoke")
      throw new Error("The Host answered removal with another command.");
  }

  #hostApi(deploymentId: DeploymentId, origin: string): HostApiClient {
    if (!this.#hostApiFor) throw new Error("This Mac cannot reach its Opensteer from here.");
    return this.#hostApiFor(deploymentId, origin);
  }

  async observeHostCommand(
    deploymentId: DeploymentId,
    command: HostApiCommandInput,
    result: HostApiCommandOutput,
  ): Promise<void> {
    if (command.type === "runner.enrollment.createLocal" && result.type === command.type) {
      if (command.preparedIdentity) {
        const prepared = command.preparedIdentity;
        let accepted = false;
        await this.#mutatePreference((preference) => {
          const row = preference.runners[deploymentId];
          if (!row?.prepared || row.runnerId !== prepared.runnerId) return preference;
          accepted = row.state === "active" && !this.#fenced.has(deploymentId);
          return {
            ...preference,
            runners: {
              ...preference.runners,
              [deploymentId]: {
                ...row,
                issuanceStarted: true,
                pendingEnrollment: {
                  id: result.enrollmentId,
                  expiresAt: result.expiresAt,
                  tokenHash: createHash("sha256").update(result.token).digest("hex"),
                },
              },
            },
          };
        });
        if (!accepted) {
          await this.#finishObligation(deploymentId);
          throw new Error("Device setup was cancelled before token hand-off.");
        }
        return;
      }
      for (const [key, pending] of this.#pendingEnrollments)
        if (Date.parse(pending.expiresAt) <= Date.now()) this.#pendingEnrollments.delete(key);
      if (this.#pendingEnrollments.size >= 100)
        this.#pendingEnrollments.delete(this.#pendingEnrollments.keys().next().value ?? "");
      this.#pendingEnrollments.set(createHash("sha256").update(result.token).digest("hex"), {
        deploymentId,
        id: result.enrollmentId,
        expiresAt: result.expiresAt,
      });
    }
  }

  #enrollmentForToken(
    deploymentId: DeploymentId,
    token: string,
  ): DeviceMembership["pendingEnrollment"] {
    const key = createHash("sha256").update(token).digest("hex");
    const pending = this.#pendingEnrollments.get(key);
    if (!pending || pending.deploymentId !== deploymentId) return null;
    this.#pendingEnrollments.delete(key);
    return { id: pending.id, expiresAt: pending.expiresAt };
  }

  async leaveDeployment(input: { deploymentId: string }): Promise<void> {
    const deploymentId = DeploymentIdSchema.parse(input.deploymentId);
    const slot = this.#slot(deploymentId);
    if (this.#fenced.has(deploymentId)) this.#disableIntent(slot);
    this.#fence(deploymentId);
    await this.#browserExit?.removeForHome(deploymentId).catch(() => undefined);
    await this.#setupIssuances.run(() => this.#prepareLeave(deploymentId));
    await this.#refreshLeaveRoute(deploymentId);
    await this.#finishObligation(deploymentId);
    const row = (await readMemberships(this.#preferencePath)).runners[deploymentId];
    if (row?.state === "removed")
      slot.detail = row.legacyLeaves.length
        ? "Signed out here. This older Host still needs removal confirmed after you sign in again."
        : "This Mac is no longer one of this Opensteer’s devices.";
  }

  async #prepareLeave(deploymentId: DeploymentId): Promise<void> {
    const passwords = await this.#passwordsToErase();
    await this.#mutatePreference(async (preference) => {
      const stored = preference.runners[deploymentId];
      if (stored && stored.state !== "active") return preference;
      let target: DesktopLocalRunnerTarget | null = null;
      try {
        target = await this.#targets.resolve(deploymentId);
      } catch {
        /* The saved authority still owns offline leave. */
      }
      if (target && !hostFollows(stored, target))
        throw new Error("This Opensteer changed. Add this Mac again.");
      const current = target
        ? {
            ...(stored ?? membershipIntent(await this.#computerName())),
            hostAuthority: target.authority,
            lastVerifiedRoute: { origin: target.hostUrl, accessRoute: target.accessRoute },
            provenance: stored?.provenance ?? target.source,
          }
        : stored;
      const descriptor = await this.#inspectIdentity(this.#deploymentDataDirectory(deploymentId));
      const runnerId = current?.runnerId ?? descriptor?.runnerId ?? null;
      let leaveProof = null;
      const localOnly =
        !descriptor?.enrolled &&
        !current?.pendingEnrollment &&
        (current?.prepared ? !current.issuanceStarted : !stored);
      if (runnerId && !localOnly) {
        const identity = await this.#signingIdentity(deploymentId, runnerId);
        const context = { deploymentId, runnerId, issuedAt: new Date().toISOString() };
        leaveProof = {
          ...context,
          signature: createDeviceLeaveSignature(identity.privateKey, context),
          ...(current?.prepared
            ? {
                preparedIdentity: {
                  runnerId,
                  publicKeyPem: createPublicKey(identity.privateKey)
                    .export({ format: "pem", type: "spki" })
                    .toString(),
                },
              }
            : {}),
        };
      }
      return {
        ...preference,
        runners: {
          ...preference.runners,
          [deploymentId]: {
            ...(current ?? membershipIntent(await this.#computerName())),
            state: leaveProof ? "leaving" : "removed",
            generation: (current?.generation ?? 0) + 1,
            runnerId,
            leaveProof,
            erasePending: true,
            ...passwords,
          },
        },
      };
    });
  }

  async leaveAccountMemberships(next?: AccountDeploymentConnectionSource): Promise<void> {
    ++this.#accountGeneration;
    await this.#setupIssuances.run(async () => undefined);
    const preference = await this.#accountMembershipInventory();
    if (
      !next &&
      Object.values(preference.runners).some(
        (row) => row.state === "active" && row.provenance === null,
      )
    )
      throw new Error(
        "Reconnect the waiting Deployments before signing out so this Mac can identify their Account memberships.",
      );
    await Promise.all(
      Object.entries(preference.runners)
        .filter(
          ([, row]) =>
            row.state === "active" &&
            row.provenance?.kind === "account" &&
            (!next ||
              row.provenance.issuer !== next.issuer ||
              row.provenance.subject !== next.subject),
        )
        .map(([deploymentId]) => this.leaveDeployment({ deploymentId })),
    );
  }

  /**
   * That Opensteer refused this Mac for want of a session. `holdsSession` says whether this Mac has
   * one there. Where it has none, and none was ever bound or the person is signing in now, none was
   * lost: the request only went out before the new one was made. `runsElsewhere` asks whether
   * another computer refused it: the address stays when Opensteer switches, and one that never gave
   * a session ends none. This Mac then follows the account there (`#switched`).
   */
  sessionLost(deploymentIdInput: string, checks: SessionChecks = {}): Promise<void> {
    const deploymentId = DeploymentIdSchema.parse(deploymentIdInput);
    // Main hears one loss from every HostSession and from both the ended and
    // the unauthorized report. They are one event: the second must not see the
    // first half-applied and start a confirmation of its own.
    const pending = this.#sessionLosses.get(deploymentId);
    if (pending) return pending;
    const loss = this.#sessionLostNow(deploymentId, checks).finally(() => {
      if (this.#sessionLosses.get(deploymentId) === loss) this.#sessionLosses.delete(deploymentId);
    });
    this.#sessionLosses.set(deploymentId, loss);
    return loss;
  }

  async #sessionLostNow(
    deploymentId: DeploymentId,
    { holdsSession, stillSignedIn, runsElsewhere }: SessionChecks,
  ): Promise<void> {
    // The Host already said it keeps this device and wants a new sign-in, which is under way.
    if (this.#signingInAgainNow(deploymentId)) return;
    const row = (await readMemberships(this.#preferencePath)).runners[deploymentId];
    if (row?.state !== "active" || !row.runnerId || row.confirmingSession) return;
    // Already fenced and waiting for sign-in: there is nothing to confirm.
    if (row.needsSignIn) return;
    if (!row.boundSession || this.#signingIn.has(deploymentId)) {
      if (holdsSession && !(await holdsSession())) return;
      // A request sent before sign-in can be refused just as the new cookie arrives.
      // Only the Home accepting it now settles that question. A failed check proves nothing.
      if (await stillSignedIn?.().catch(() => false)) return;
    }
    if (await runsElsewhere?.()) return;
    if (this.#notRecognized.has(deploymentId)) {
      // No Runner could confirm this Mac there. As on one never added, the session is made anew by
      // the account signed in here; one that ran out is its person's to make, as everywhere.
      if (sessionIsOver(row, this.#now())) await this.#requireSignIn(deploymentId, row.generation);
      return;
    }
    this.#clearBindState(deploymentId);
    if (this.#awaitingSession.has(deploymentId)) {
      await this.#requireSignIn(deploymentId, row.generation);
      return;
    }
    this.#fenceDeployment(deploymentId);
    await this.#mutatePreference((preference) => {
      const current = preference.runners[deploymentId];
      if (current?.state !== "active" || current.generation !== row.generation) return preference;
      return {
        ...preference,
        runners: {
          ...preference.runners,
          [deploymentId]: {
            ...current,
            needsSignIn: sessionIsOver(current, this.#now()),
            confirmingSession: true,
          },
        },
      };
    });
    await this.#clearSession(deploymentId);
    this.#slot(deploymentId).detail = "Confirming this Mac’s membership with the Runner…";
    await this.#stop(this.#slot(deploymentId));
    void this.reconcile();
    this.#emit();
  }

  /**
   * The membership was confirmed and the session still failed: keep the
   * Runner and its identity, stop this Deployment's requests, and ask for
   * sign-in once rather than confirming the membership again.
   */
  async #requireSignIn(deploymentId: DeploymentId, generation: number): Promise<void> {
    this.#fenceDeployment(deploymentId);
    await this.#mutatePreference((preference) => {
      const current = preference.runners[deploymentId];
      if (current?.state !== "active" || current.generation !== generation || current.needsSignIn)
        return preference;
      return {
        ...preference,
        runners: { ...preference.runners, [deploymentId]: { ...current, needsSignIn: true } },
      };
    });
    this.#awaitingSession.delete(deploymentId);
    await this.#clearSession(deploymentId);
    this.#log("desktop.device.session-unrecovered", { deploymentId });
    this.#emit();
  }

  /**
   * The Host keeps this device but wants its owner signed in on it again: Opensteer was restored
   * from a backup, which can't know what was removed after it, or it switched to another computer,
   * which can't read the session the one before gave. That answer is the Host's own word
   * that this device was not removed, so a confirmation under way is settled by it. With the
   * account still signed in here, a new session at that Opensteer is bound with this device's key
   * and the Runner carries on; the person sees nothing. Without one, this Mac asks them to sign in
   * again. A device whose removal reached this Mac has no membership or key left to do this with.
   */
  #signInAgain(deploymentId: DeploymentId): Promise<void> {
    const pending = this.#signingInAgainNow(deploymentId);
    if (pending) return pending;
    const generation = this.#slot(deploymentId).intentGeneration;
    const attempt = this.#signInAgainNow(deploymentId)
      .catch((error: unknown) =>
        this.#log("desktop.device.sign-in-again-failed", {
          deploymentId,
          message: safeDetail(error),
        }),
      )
      .finally(() => {
        if (this.#signingInAgain.get(deploymentId)?.attempt === attempt)
          this.#signingInAgain.delete(deploymentId);
      });
    this.#signingInAgain.set(deploymentId, { generation, attempt });
    return attempt;
  }

  #signingInAgainNow(deploymentId: DeploymentId): Promise<void> | undefined {
    const pending = this.#signingInAgain.get(deploymentId);
    if (!pending) return undefined;
    return pending.generation === this.#slot(deploymentId).intentGeneration
      ? pending.attempt
      : undefined;
  }

  async #signInAgainNow(deploymentId: DeploymentId): Promise<void> {
    const slot = this.#slot(deploymentId);
    const generation = slot.intentGeneration;
    // Quitting or removing this Runner can interrupt any of these steps. A stale
    // reply is not evidence that the next session needs a fresh sign-in.
    const currentIntent = () =>
      !this.#shuttingDown &&
      !this.#fenced.has(deploymentId) &&
      this.#intentIsCurrent(slot, generation);
    const row = (await readMemberships(this.#preferencePath)).runners[deploymentId];
    if (row?.state !== "active" || !row.runnerId || !currentIntent()) return;
    // Already waiting for the person: their sign-in (`setUpDevice`) clears it, and the next
    // refusal binds the session it made.
    if (row.needsSignIn && !row.confirmingSession) return;
    if (row.confirmingSession) {
      // Confirmed by the Host itself; whether a session can be had is found out below.
      await this.#mutatePreference((preference) => {
        const current = preference.runners[deploymentId];
        if (
          current?.state !== "active" ||
          current.generation !== row.generation ||
          !currentIntent()
        )
          return preference;
        return {
          ...preference,
          runners: {
            ...preference.runners,
            [deploymentId]: { ...current, confirmingSession: false, needsSignIn: false },
          },
        };
      });
    }
    if (!currentIntent()) return;
    await this.#clearSession(deploymentId);
    if (!currentIntent()) return;
    await this.#allowDeployment(deploymentId);
    if (!currentIntent()) return;
    for (let retry = 0; ; retry += 1) {
      try {
        await this.bindDeviceSession(deploymentId);
        break;
      } catch (error: unknown) {
        if (!currentIntent()) return;
        if (needsPersonToSignIn(error)) {
          await this.#requireSignIn(deploymentId, row.generation);
          return;
        }
        // The Host may only just be starting. Nobody else would begin these tries again where its
        // Runner is connected already, as after a switch, so they go on, ever more slowly.
        const given = this.#bindRetryDelaysMs;
        const delayMs =
          given[retry] ??
          Math.min(
            longestBindRetryDelayMs,
            (given.at(-1) ?? 1_000) * 2 ** (retry - given.length + 1),
          );
        const wait = Promise.withResolvers<"bound" | "now">();
        const timer = setTimeout(() => wait.resolve("now"), delayMs);
        timer.unref();
        slot.endSignInWait = wait.resolve;
        const why = await wait.promise;
        clearTimeout(timer);
        if (slot.endSignInWait === wait.resolve) slot.endSignInWait = undefined;
        if (!currentIntent()) return;
        // Meanwhile it was signed in there another way, as by "Try again".
        if (why === "bound") break;
      }
    }
    if (!currentIntent()) return;
    if (slot.child) this.#postWake(slot.child);
    // A Runner started only to confirm comes back with everything once the session is bound.
    void this.reconcile();
    this.#emit();
  }

  async retryDeviceConnection(input: { deploymentId: string }): Promise<void> {
    const id = DeploymentIdSchema.parse(input.deploymentId);
    const row = (await readMemberships(this.#preferencePath)).runners[id];
    if (row?.state !== "active") throw new Error("This Mac isn’t connected to this Opensteer.");
    const slot = this.#slot(id);
    const shouldRebind =
      this.#hostApiFor !== undefined &&
      row.runnerId !== null &&
      !row.confirmingSession &&
      !row.needsSignIn &&
      !this.#fenced.has(id) &&
      (this.#bindFailures.has(id) || !row.boundSession || slot.endSignInWait !== undefined) &&
      (await this.#isEnrolled(id));
    if (shouldRebind && !this.#shuttingDown && !this.#fenced.has(id)) {
      this.#lastAutoBindAt.delete(id);
      const attemptEpoch = this.#nextBindAttempt(id);
      try {
        await this.bindDeviceSession(id);
      } catch (error: unknown) {
        if (
          !this.#shuttingDown &&
          !this.#fenced.has(id) &&
          this.#bindAttempts.get(id) === attemptEpoch
        ) {
          this.#bindFailures.set(id, safeDetail(error));
          this.#emit();
        }
      }
    }
    if (!row.confirmingSession && slot.child && slot.state !== "failed") {
      this.#postWake(slot.child);
      return;
    }
    this.#cancelRestart(id);
    this.#notRecognized.delete(id);
    await this.#stop(slot);
    void this.reconcile();
  }

  /**
   * The Host has no such device, which it says of one added after the copy it was restored from.
   * The membership stays active with everything this Mac holds there, and a confirmation under way
   * is settled. A sign-in that was due stays due. Without one, or after it, the page opens and
   * offers to add this Mac, which joins with the same key (`prepareDeviceSetup`).
   */
  async #waitToBeAddedAgain(deploymentId: DeploymentId, slot: RunnerSlot): Promise<void> {
    this.#notRecognized.add(deploymentId);
    const generation = slot.intentGeneration;
    // A removal, or a new start, meanwhile says what holds here instead.
    const superseded = () =>
      this.#shuttingDown ||
      this.#fenced.has(deploymentId) ||
      slot.intentGeneration !== generation ||
      !this.#notRecognized.has(deploymentId);
    this.#awaitingSession.delete(deploymentId);
    this.#switched.delete(deploymentId);
    this.#clearBindState(deploymentId);
    // A session loss under way began a confirmation without knowing this: it is settled below.
    await this.#sessionLosses.get(deploymentId)?.catch(() => undefined);
    if (superseded()) return;
    await this.#mutatePreference((preference) => {
      const row = preference.runners[deploymentId];
      if (row?.state !== "active" || !row.confirmingSession) return preference;
      return {
        ...preference,
        runners: {
          ...preference.runners,
          [deploymentId]: { ...row, confirmingSession: false },
        },
      };
    });
    await this.#stop(slot);
    if (superseded()) return;
    slot.enrolled = false;
    slot.detail = notRecognizedDetail;
    this.#log("desktop.device.not-recognized", { deploymentId });
    await this.#sessionCleanups.get(deploymentId);
    const row = (await readMemberships(this.#preferencePath)).runners[deploymentId];
    if (superseded()) return;
    if (row?.state === "active" && !row.needsSignIn) await this.#allowDeployment(deploymentId);
    this.#emit();
  }

  async markRemoved(deploymentIdInput: string): Promise<void> {
    const deploymentId = DeploymentIdSchema.parse(deploymentIdInput);
    this.#awaitingSession.delete(deploymentId);
    if (this.#fenced.has(deploymentId)) this.#disableIntent(this.#slot(deploymentId));
    this.#fence(deploymentId);
    const passwords = await this.#passwordsToErase();
    await this.#mutatePreference((preference) => {
      const current = preference.runners[deploymentId];
      if (current?.state === "removed") return preference;
      return {
        ...preference,
        runners: {
          ...preference.runners,
          [deploymentId]: {
            ...(current ?? membershipIntent("This Mac")),
            state: "removed",
            generation: (current?.generation ?? 0) + 1,
            // A removal already under way goes on with what it had to take, and nothing newer.
            ...(current?.state === "leaving" ? {} : { erasePending: true, ...passwords }),
          },
        },
      };
    });
    await this.#finishObligation(deploymentId);
  }

  async assertSessionAllowed(deploymentIdInput: string): Promise<void> {
    const deploymentId = DeploymentIdSchema.parse(deploymentIdInput);
    const row = (await readMemberships(this.#preferencePath)).runners[deploymentId];
    if (this.#fenced.has(deploymentId) || (row && row.state !== "active"))
      throw new Error("This Mac was removed. Add it again to use it with this Opensteer.");
    assertDeviceSessionAllowed(
      row
        ? {
            state: row.state,
            runnerId: row.runnerId,
            generation: row.generation,
            sessionState: row.confirmingSession
              ? "confirming"
              : row.needsSignIn
                ? "sign-in-again"
                : "ready",
          }
        : null,
    );
  }

  quiesce(): void {
    this.#shuttingDown = true;
    for (const slot of this.#runners.values()) slot.cleanupWait?.abort();
    for (const timer of this.#bindRetryTimers.values()) clearTimeout(timer);
    this.#bindRetryTimers.clear();
  }

  async shutdown(signal?: AbortSignal): Promise<void> {
    this.quiesce();
    this.#bindFailures.clear();
    this.#lastAutoBindAt.clear();
    for (const timer of this.#leaveTimers.values()) clearTimeout(timer);
    this.#leaveTimers.clear();
    for (const deploymentId of this.#restartPolicies.keys()) this.#cancelRestart(deploymentId);
    for (const slot of this.#runners.values()) this.#disableIntent(slot);
    const force = () => {
      for (const slot of this.#runners.values()) slot.child?.kill();
    };
    signal?.addEventListener("abort", force, { once: true });
    if (signal?.aborted) force();
    try {
      await this.#reconcileTail;
      const slots = [...this.#runners.values()];
      await Promise.all(slots.map((slot) => this.#stop(slot)));
      const unconfirmed = slots.filter((slot) => !slot.shutdownConfirmed).length;
      if (unconfirmed) throw new Error(connectionStopProblem(unconfirmed));
      await exitedWithin(
        Promise.allSettled([
          ...this.#obligations.values(),
          ...this.#sessionCleanups.values(),
          // Finish a local membership write already in progress. A remote
          // bind still awaiting its answer cannot hold up shutdown.
          this.#preferenceMutations.run(async () => undefined),
        ]),
        this.#stopTimeouts.removalMs,
      );
    } finally {
      signal?.removeEventListener("abort", force);
    }
  }

  /** With "refused", only the Runner of `refusedBy` need not tell its Home what ended any more. */
  async holdIdleForUpdate(
    allowBackground?: Parameters<typeof holdDesktopRunnerIdle>[1],
    refusedBy: DeploymentId | null = null,
  ) {
    const membershipRevision = this.#membershipRevision;
    const ids = await this.joinedDeploymentIds();
    const inventory = () =>
      [...this.#runners.values()].filter(
        (slot) =>
          slot.desiredEnabled ||
          slot.child ||
          slot.pendingExits.size ||
          (slot.computerUseDrain && slot.computerUseDrain.confirmed !== true),
      );
    const slots = inventory();
    if (
      this.#starts.size ||
      [...ids].some((id) => {
        const slot = this.#runners.get(DeploymentIdSchema.parse(id));
        return !slot || !slots.includes(slot);
      })
    )
      return null;
    const running = slots.map((slot) => ({ slot, child: slot.child, control: slot.control }));
    if (
      running.some(
        ({ slot, child, control }) =>
          !child ||
          !control ||
          !slot.shutdownConfirmed ||
          slot.stopPromise !== undefined ||
          slot.pendingExits.size !== 1,
      )
    )
      return null;
    const holds = await Promise.all(
      running.map(({ slot, control }) =>
        holdDesktopRunnerIdle(
          control!,
          allowBackground === "refused" &&
            (refusedBy === null || slot !== this.#runners.get(refusedBy))
            ? "any"
            : allowBackground,
        ),
      ),
    );
    const release = async () => {
      await Promise.all(holds.map((hold) => hold?.release()));
    };
    if (holds.includes(null)) {
      await release();
      return null;
    }
    return {
      release,
      current: () => {
        const current = inventory();
        return (
          this.#starts.size === 0 &&
          this.#membershipRevision === membershipRevision &&
          current.length === running.length &&
          running.every(
            ({ slot, child, control }) =>
              current.includes(slot) &&
              slot.child === child &&
              slot.control === control &&
              slot.shutdownConfirmed &&
              !slot.stopPromise &&
              slot.pendingExits.size === 1,
          ) &&
          holds.every((hold) => hold?.current())
        );
      },
    };
  }

  async restartForAgentMode(): Promise<void> {
    const mode = this.#agentsStoppedSince?.();
    const affected = [...this.#runners.values()].filter(
      (slot) =>
        (slot.desiredEnabled && !slot.shutdownConfirmed) ||
        (slot.stoppedSince !== mode && (slot.child || slot.pendingExits.size > 0)),
    );
    const unconfirmed = new Set<RunnerSlot>();
    await Promise.all(
      affected.map(async (slot) => {
        if (!slot.child) {
          unconfirmed.add(slot);
          await exitedWithin(Promise.all(slot.pendingExits), this.#stopTimeouts.forcedMs);
          return;
        }
        if (slot.stoppedSince !== mode) await this.#stop(slot, { keepPersonal: true });
        if (!slot.shutdownConfirmed) unconfirmed.add(slot);
      }),
    );
    const booted = (slot: RunnerSlot) =>
      !!slot.child && slot.stoppedSince === mode && !!slot.control;
    const ready = Promise.withResolvers<void>();
    const detach = this.subscribe(() => {
      if (affected.every(booted)) ready.resolve();
    });
    const timeout = setTimeout(() => ready.resolve(), 10_000);
    timeout.unref();
    try {
      const reconciling = this.reconcile();
      if (affected.length) await Promise.race([ready.promise, reconciling]);
    } finally {
      clearTimeout(timeout);
      detach();
    }
    for (const slot of affected) {
      if (!booted(slot) || slot.control?.earlierBootsContained !== true) unconfirmed.add(slot);
      else if (slot.shutdownConfirmed) unconfirmed.delete(slot);
    }
    if (unconfirmed.size) throw new Error(connectionStopProblem(unconfirmed.size));
  }

  async reconcile(): Promise<void> {
    if (this.#shuttingDown) return;
    const operation = this.#reconcileTail.then(() => this.#reconcileEnabled());
    this.#reconcileTail = operation.catch(async (error: unknown) => {
      this.#log("desktop.device.reconcile-failed", { message: safeDetail(error) });
      for (const [id, slot] of this.#runners) {
        if (!slot.child && !slot.startPromise) continue;
        this.#fence(id);
        await this.#stop(slot);
        slot.state = "failed";
        slot.detail = safeDetail(error);
      }
      this.#emit();
    });
    return this.#reconcileTail;
  }

  async hasEnrolledRunners(): Promise<boolean> {
    const preference = await readMemberships(this.#preferencePath);
    return Object.values(preference.runners).some(
      ({ state }) => state === "active" || state === "leaving",
    );
  }

  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /**
   * The Runs every Device Runner on this Mac is doing work for, whether or not
   * its Home is reachable right now: a Runner keeps working through an outage.
   */
  localActivity(): readonly DeviceRunnerActivity[] {
    return [...this.#runners].flatMap(([deploymentId, slot]) =>
      slot.child ? slot.activity.map((run) => ({ ...run, deploymentId })) : [],
    );
  }

  dispose(): void {
    this.quiesce();
    for (const timer of this.#leaveTimers.values()) clearTimeout(timer);
    this.#leaveTimers.clear();
    this.#unsubscribeTargets();
    for (const deploymentId of this.#restartPolicies.keys()) this.#cancelRestart(deploymentId);
    this.#listeners.clear();
  }

  async #reconcileEnabled(): Promise<void> {
    await this.#discoverMemberships();
    const preference = await readMemberships(this.#preferencePath);
    await Promise.all(
      Object.entries(preference.runners).map(async ([deploymentIdValue, runner]) => {
        if (this.#shuttingDown) return;
        const deploymentId = DeploymentIdSchema.parse(deploymentIdValue);
        if (runner.state === "active" && runner.legacyLeaves.length)
          await this.#finishLegacyLeaves(deploymentId);
        if (runner.state !== "active") {
          let current = false;
          await this.#mutatePreference((preference) => {
            const row = preference.runners[deploymentId];
            if (row?.generation !== runner.generation || row.state !== runner.state)
              return preference;
            this.#fence(deploymentId);
            current = true;
            return preference;
          });
          if (current) await this.#finishObligation(deploymentId);
          return;
        }
        if (this.#fenced.has(deploymentId) || this.#notRecognized.has(deploymentId)) return;
        const slot = this.#slot(deploymentId);
        const intentGeneration = this.#enableIntent(slot);
        let target: DesktopLocalRunnerTarget;
        try {
          // A restart of the worker cannot clear a hold that lasts until this app quits.
          this.#assertStartAllowed?.(deploymentId);
          target = await this.#targets.resolve(deploymentId);
        } catch (error) {
          await this.#stop(slot);
          if (error instanceof LocalRunnerDeploymentUnavailableError) {
            this.#cancelRestart(deploymentId);
            slot.waiting = true;
            slot.detail = "Waiting for this Opensteer to be reachable.";
            slot.state = "disabled";
          } else {
            slot.detail = safeDetail(error);
            slot.state = "failed";
          }
          this.#emit();
          return;
        }
        slot.waiting = false;
        if (!hostFollows(runner, target)) {
          this.#disableIntent(slot);
          await this.#stop(slot);
          slot.state = "failed";
          slot.detail = "This Opensteer changed. Add this Mac again.";
          this.#emit();
          return;
        }
        // Added before IT tied this computer to a company, or the Opensteer left that company:
        // its agents stop here, and it is asked again once this app has a session there.
        this.#attachWaits.delete(deploymentId);
        try {
          await this.#assertMayAttach(deploymentId);
        } catch (error) {
          this.#attachWaits.add(deploymentId);
          await this.#stop(slot);
          slot.state = "failed";
          slot.detail = safeDetail(error);
          this.#emit();
          return;
        }
        await this.#mutatePreference((current) => {
          const row = current.runners[deploymentId];
          if (row?.state !== "active" || !this.#intentIsCurrent(slot, intentGeneration))
            return current;
          if (
            row.hostAuthority &&
            !isSameHost(row.hostAuthority, target.authority) &&
            // The computer before had ended the session itself: that stands.
            !this.#awaitingSession.has(deploymentId)
          )
            this.#switched.set(deploymentId, intentGeneration);
          return {
            ...current,
            runners: {
              ...current.runners,
              [deploymentId]: {
                ...row,
                provenance: row.provenance ?? target.source,
                deploymentName: target.name ?? row.deploymentName,
                hostAuthority: target.authority,
                lastVerifiedRoute: { origin: target.hostUrl, accessRoute: target.accessRoute },
              },
            },
          };
        });
        if (!this.#intentIsCurrent(slot, intentGeneration)) return;
        if (
          slot.activeTarget?.key === target.key &&
          slot.stoppedSince === this.#agentsStoppedSince?.() &&
          (!slot.confirmationOnly ||
            runner.confirmingSession ||
            runner.needsSignIn ||
            (!this.#browser && !this.#computerUse)) &&
          (slot.child || slot.startPromise) &&
          slot.state !== "failed"
        ) {
          return;
        }
        if (slot.child || slot.startPromise) {
          const starting = slot.startPromise;
          await this.#stop(slot);
          await starting?.catch(() => undefined);
        }
        try {
          await this.#start(target, runner.runnerName, undefined, intentGeneration);
        } catch (error) {
          if (this.#shuttingDown || !this.#intentIsCurrent(slot, intentGeneration)) return;
          slot.detail = safeDetail(error);
          slot.state = "failed";
          this.#emit();
          // Unredeemed identities need an explicit fresh enrollment, not a worker restart.
          if (error instanceof LocalRunnerNeverEnrolledError) {
            this.#disableIntent(slot);
            this.#cancelRestart(deploymentId);
          } else {
            this.#scheduleRestart(deploymentId);
          }
        }
      }),
    );
  }

  async #start(
    target: DesktopLocalRunnerTarget,
    runnerName: string,
    enrollmentToken: string | undefined,
    intentGeneration: number,
  ): Promise<DesktopLocalExecutionStatus> {
    this.#assertStartAllowed?.(target.deploymentId);
    const slot = this.#slot(target.deploymentId);
    this.#assertCurrentIntent(slot, intentGeneration);
    if (slot.startPromise) {
      if (slot.activeTarget?.key !== target.key) {
        throw new Error("The deployment route changed while this computer connected.");
      }
      return slot.startPromise;
    }
    if (slot.stopPromise) await slot.stopPromise;
    if (slot.child) {
      if (
        (slot.state === "running" || slot.state === "starting") &&
        slot.activeTarget?.key === target.key &&
        slot.stoppedSince === this.#agentsStoppedSince?.()
      ) {
        return this.status(target.deploymentId);
      }
      await this.#stop(slot);
      if (slot.child) throw new Error(connectionStopProblem(1));
    }
    const operation = this.#launch(slot, target, runnerName, enrollmentToken, intentGeneration);
    slot.startPromise = operation;
    void operation.then(
      () => {
        if (slot.startPromise === operation) slot.startPromise = undefined;
      },
      () => {
        if (slot.startPromise === operation) slot.startPromise = undefined;
      },
    );
    return operation;
  }

  async #launch(
    slot: RunnerSlot,
    target: DesktopLocalRunnerTarget,
    runnerName: string,
    enrollmentToken: string | undefined,
    intentGeneration: number,
  ): Promise<DesktopLocalExecutionStatus> {
    this.#assertCurrentIntent(slot, intentGeneration);
    if (!(await this.#targets.isCurrent(target))) {
      slot.state = "failed";
      slot.detail = "Opensteer’s address changed before this computer could connect.";
      throw new Error(slot.detail);
    }
    this.#assertCurrentIntent(slot, intentGeneration);
    const [runtimeRelease, userEnvironment] = await Promise.all([
      this.#runtimeRelease(),
      this.#userEnvironment.resolve(),
    ]);
    this.#assertCurrentIntent(slot, intentGeneration);
    await Promise.all([
      assertRegularExecutable(
        this.#config.localExecution.nativeFsHelperBinary,
        "Native filesystem helper",
      ),
      assertRegularExecutable(runtimeRelease.nodeExecutable, "Bundled Node interpreter"),
      assertBundledRegularFile(this.#config.localExecution.runnerWorkerPath, "Agent worker"),
      assertRegularDirectory(runtimeRelease.agentSkillsDirectory, "Bundled agent skills"),
      assertRegularExecutable(runtimeRelease.browserHarnessExecutable, "Browser Harness"),
      // An engine the person installs themselves has no bytes in this
      // release to check; its driver reports what it finds on the machine.
      ...harnessCatalog
        .filter(shipsHarnessRuntimeBytes)
        .map((entry) =>
          entry.runtime.shape === "script"
            ? assertBundledRegularFile(
                runtimeRelease.harnessExecutables[entry.kind],
                `${entry.label} harness`,
              )
            : assertRegularExecutable(
                runtimeRelease.harnessExecutables[entry.kind],
                `${entry.label} harness`,
              ),
        ),
    ]);
    const runnerDataDirectory = this.#deploymentDataDirectory(target.deploymentId);
    // The enrollment token is handed over once and never written down, so a
    // slot with no enrolled identity and no token in hand cannot become a
    // computer by being started again.
    const descriptor = await this.#inspectIdentity(runnerDataDirectory);
    const membership = (await readMemberships(this.#preferencePath)).runners[target.deploymentId];
    if (membership?.runnerId && descriptor && membership.runnerId !== descriptor.runnerId)
      throw new Error("This Mac's stored device identity changed.");
    if (!enrollmentToken && !descriptor?.enrolled) {
      slot.state = "failed";
      slot.detail = neverEnrolledDetail;
      this.#emit();
      throw new LocalRunnerNeverEnrolledError(neverEnrolledDetail);
    }
    await mkdir(runnerDataDirectory, { mode: 0o700, recursive: true });
    await setPrivateDirectoryMode(runnerDataDirectory);
    const runnerIdentity =
      descriptor && descriptor.environmentId !== null
        ? descriptor
        : await new FileRunnerIdentityStore({
            dataDirectory: runnerDataDirectory,
          }).loadOrCreate();
    slot.state = "starting";
    slot.detail = "Connecting this Mac to Opensteer…";
    slot.passwordsKept = false;
    slot.enrolled = descriptor?.enrolled === true;
    slot.environmentId = descriptor?.enrolled ? descriptor.environmentId : null;
    slot.runnerId = descriptor?.enrolled ? descriptor.runnerId : null;
    this.#emit();
    // Wait on the previous receipt before acquiring anything. Timing out a
    // launch itself could leave an unowned browser or listener behind.
    if (slot.computerUseDrain) {
      this.#assertCurrentIntent(slot, intentGeneration);
      const wait = new AbortController();
      slot.cleanupWait = wait;
      try {
        await slot.computerUseDrain.waitForConfirmation(
          wait.signal,
          this.#stopTimeouts.workerCleanupMs,
        );
      } finally {
        slot.cleanupWait = undefined;
      }
      this.#assertCurrentIntent(slot, intentGeneration);
    }
    // The browser starts before the Runner that relays it, and belongs to the
    // same machine identity: one computer, two modules.
    await this.#profileErasure.prepare(target.deploymentId);
    this.#assertCurrentIntent(slot, intentGeneration);
    slot.keepingPersonal = false;
    // A browser kept through the person's Stop is this slot's still.
    const browser =
      slot.browser ??
      (this.#browser && !membership?.confirmingSession
        ? await this.#browser({
            deploymentId: target.deploymentId,
            logPath: path.join(runnerDataDirectory, "browser.log"),
            profileRoot: desktopDeploymentPaths(this.#config.dataDirectory, target.deploymentId)
              .browserProfilesDirectory,
            runtimeId: `desktop-browser:${target.deploymentId}`,
          })
        : undefined);
    slot.browser = browser;
    if (!this.#intentIsCurrent(slot, intentGeneration)) {
      await stopSlotBrowser(slot, this.#log);
      this.#assertCurrentIntent(slot, intentGeneration);
    }
    const computerUse = membership?.confirmingSession
      ? undefined
      : ((await this.#computerUse?.startForSlot(target.deploymentId, {
          deploymentId: target.deploymentId,
          hostInstanceId: target.authority.document.hostInstanceId,
          runnerId: runnerIdentity.runnerId,
        })) ?? undefined);
    slot.computerUseDrain = undefined;
    slot.computerUseSlotId = computerUse ? target.deploymentId : undefined;
    if (!this.#intentIsCurrent(slot, intentGeneration)) {
      await stopSlotBrowser(slot, this.#log);
      await this.#stopSlotComputerUse(slot);
      this.#assertCurrentIntent(slot, intentGeneration);
    }
    const launch = runnerLaunch({
      kind: "local",
      appVersion: this.#appVersion,
      baseEnvironment: userEnvironment,
      browser,
      computerUse,
      config: this.#config,
      dataDirectory: runnerDataDirectory,
      enrollmentToken,
      homeDirectory: this.#homeDirectory,
      name: runnerName,
      runtime: runtimeRelease,
      target,
    });
    const networkSecrets = networkCredentialSecrets(launch.environment);
    const workerSecrets = launch.secretInput;
    this.#assertCurrentIntent(slot, intentGeneration);
    const stoppedSince = this.#agentsStoppedSince?.();
    this.#assertStartAllowed?.(target.deploymentId);
    const child = this.#fork(launch.executable, launch.arguments, {
      cwd: launch.cwd,
      env: launch.environment,
      serviceName: `Opensteer (${runnerName})`,
      stdio: "pipe",
    });
    // Record the exit before sending credentials or checking the route: every
    // failure after fork must still be able to reap this worker.
    const exit = Promise.withResolvers<void>();
    const exited = exit.promise;
    slot.pendingExits.add(exited);
    void exited.then(() => slot.pendingExits.delete(exited));
    slot.child = child;
    slot.childExit = exited;
    slot.stoppedSince = stoppedSince;
    slot.shutdownProof = undefined;
    slot.control = undefined;
    slot.confirmationOnly = membership?.confirmingSession === true;
    slot.activeTarget = target;

    /**
     * Two lifetimes run through this worker and only one of them ends. The
     * start call is answered once — connected, cancelled, or failed — while the
     * child keeps reporting for as long as it lives. Settling the startup
     * promise therefore must not stop the slot from following the child: a
     * reconnect after a disconnect has to read as running again, and a failure
     * reported long after startup still has to mark the slot failed.
     */
    return new Promise<DesktopLocalExecutionStatus>((resolvePromise, rejectPromise) => {
      let statusGeneration = 0;
      let startupSettled = false;
      let routeChecked = false;
      const timer = setTimeout(() => {
        // It runs, and is a device there already: its Home is asleep or out of reach. The Runner
        // goes on trying, and only this start stops waiting for it.
        if (
          !enrollmentToken &&
          routeChecked &&
          slot.control &&
          slot.child === child &&
          slot.state !== "stopping" &&
          this.#intentIsCurrent(slot, intentGeneration)
        ) {
          void this.status(target.deploymentId).then((status) => {
            if (settleStartup()) resolvePromise(status);
          }, fail);
          return;
        }
        fail(new Error("This Mac could not connect to the Host in time."));
      }, startupTimeoutMs);
      timer.unref();
      /** True the one time it closes the startup window. */
      const settleStartup = (): boolean => {
        if (startupSettled) return false;
        startupSettled = true;
        clearTimeout(timer);
        return true;
      };
      let logTail = (): string => "";
      let tearingDown = false;
      const verified = Promise.withResolvers<void>();
      void verified.promise.catch(() => undefined);
      const teardown = (error: unknown, cancelled: boolean): void => {
        if (slot.child !== child || tearingDown) return;
        tearingDown = true;
        this.#beginSlotComputerUseDrain(slot);
        const startupPending = settleStartup();
        ++statusGeneration;
        verified.reject(error);
        if (this.#agentsStoppedSince) slot.shutdownConfirmed = false;
        child.kill();
        this.#dropChild(slot, child);
        // Startup owns these resources until all three have ended. Its caller
        // must not receive the error, or start a replacement, before then.
        const cleanup = Promise.all([
          exited,
          stopSlotBrowser(slot, this.#log),
          this.#stopSlotComputerUse(slot),
        ]).then(() => {
          if (slot.activeTarget?.key === target.key) {
            slot.activeTarget = undefined;
          }
          slot.state = cancelled ? "disabled" : "failed";
          slot.detail = cancelled
            ? notEnrolledDetail
            : withLogTail(safeDetail(error, networkSecrets), logTail(), networkSecrets);
          this.#emit();
          if (startupPending) rejectPromise(error);
          else if (!cancelled) this.#scheduleRestart(target.deploymentId);
        });
        slot.stopPromise = cleanup;
        void cleanup.then(() => {
          if (slot.stopPromise === cleanup) slot.stopPromise = undefined;
        });
      };
      const fail = (error: unknown): void => teardown(error, false);
      const cancel = (): void => teardown(new Error(removedBeforeConnectedMessage), true);

      void (async () => {
        try {
          child.on("exit", () => exit.resolve());
          logTail = boundedLogTail([child.stdout, child.stderr]);
          keepRunnerLog(child, path.join(runnerDataDirectory, "runner.log"), [
            ...networkSecrets,
            ...Object.values(workerSecrets),
          ]);
          child.on("message", (value) => {
            void (async () => {
              const parsed = WorkerMessageSchema.safeParse(value);
              if (!parsed.success || slot.child !== child) return;
              if (parsed.data.type === "runner.worker.ready") {
                slot.control = parsed.data.control;
                if (stoppedSince && !parsed.data.control.earlierBootsContained)
                  this.#onUncontainedBoot?.(stoppedSince);
                this.#emit();
                return;
              }
              if (parsed.data.type === "runner.worker.finishing-sign-in") {
                if (slot.state !== "stopping") return;
                slot.finishingSignIn = true;
                this.#onFinishingSignIn?.(this.#stopTimeouts.finishingSignInMs);
                return;
              }
              if (parsed.data.type === "runner.worker.stopped" && slot.state === "stopping") {
                slot.shutdownProof = parsed.data.proof;
                child.kill();
                return;
              }
              await verified.promise;
              if (slot.child !== child) return;
              // What the Runner is working on says nothing about its connection.
              if (parsed.data.type === "runner.worker.activity") {
                slot.activity = parsed.data.runs;
                this.#emit();
                return;
              }
              if (parsed.data.type === "runner.worker.exit-ready") {
                if (parsed.data.connected)
                  this.#browserExit?.connect(
                    target.deploymentId,
                    (report) => {
                      if (slot.child === child && slot.state !== "stopping")
                        child.postMessage({ type: "runner.worker.exit-report", report });
                    },
                    {
                      owned: target.source.kind === "account",
                      ...(target.name ? { name: target.name } : {}),
                    },
                  );
                else void this.#browserExit?.disconnect(target.deploymentId).catch(() => undefined);
                return;
              }
              if (parsed.data.type === "runner.worker.exit-control") {
                await this.#browserExit
                  ?.control(target.deploymentId, parsed.data.control)
                  .catch(() => undefined);
                return;
              }
              const messageGeneration = ++statusGeneration;
              switch (parsed.data.type) {
                case "runner.worker.connected": {
                  if (slot.state === "stopping" && startupSettled) return;
                  if (!this.#intentIsCurrent(slot, intentGeneration)) {
                    cancel();
                    return;
                  }
                  const currentTarget = await this.#targets.isCurrent(target);
                  if (messageGeneration !== statusGeneration || slot.child !== child) return;
                  if (!currentTarget) {
                    fail(new Error("The deployment route changed while this computer connected."));
                    return;
                  }
                  if (!this.#intentIsCurrent(slot, intentGeneration)) {
                    cancel();
                    return;
                  }
                  if (slot.child !== child) return;
                  await this.#mutatePreference((preference) => {
                    const row = preference.runners[target.deploymentId];
                    if (row?.state !== "active" || !this.#intentIsCurrent(slot, intentGeneration))
                      return preference;
                    return {
                      ...preference,
                      runners: {
                        ...preference.runners,
                        [target.deploymentId]: {
                          ...row,
                          pendingEnrollment: null,
                          runnerId:
                            parsed.data.type === "runner.worker.connected"
                              ? parsed.data.runnerId
                              : row.runnerId,
                        },
                      },
                    };
                  });
                  if (!this.#intentIsCurrent(slot, intentGeneration)) {
                    cancel();
                    return;
                  }
                  await this.#sessionCleanups.get(target.deploymentId);
                  let confirmedNow = false;
                  await this.#mutatePreference((preference) => {
                    const row = preference.runners[target.deploymentId];
                    if (row?.state !== "active" || !this.#intentIsCurrent(slot, intentGeneration))
                      return preference;
                    confirmedNow = row.confirmingSession;
                    return {
                      ...preference,
                      runners: {
                        ...preference.runners,
                        [target.deploymentId]: {
                          ...row,
                          confirmingSession: false,
                        },
                      },
                    };
                  });
                  const switched = this.#switched.get(target.deploymentId) === intentGeneration;
                  this.#switched.delete(target.deploymentId);
                  if (
                    !(await readMemberships(this.#preferencePath)).runners[target.deploymentId]
                      ?.needsSignIn
                  ) {
                    if (switched) void this.#signInAgain(target.deploymentId);
                    else {
                      // Reopened on the membership alone: until a session works
                      // again, the next session loss asks for sign-in.
                      if (confirmedNow) this.#awaitingSession.add(target.deploymentId);
                      await this.#allowDeployment(target.deploymentId);
                    }
                  }
                  if (!this.#intentIsCurrent(slot, intentGeneration)) {
                    cancel();
                    return;
                  }
                  slot.enrolled = true;
                  slot.state = "running";
                  slot.detail = slot.stoppedSince
                    ? "Agents are stopped on this Mac."
                    : "This Mac is connected.";
                  slot.environmentId = parsed.data.environmentId;
                  slot.runnerId = parsed.data.runnerId;
                  this.#restartPolicy(target.deploymentId).markStarted();
                  this.#emit();
                  if (
                    startupSettled &&
                    (switched || !confirmedNow || (!this.#browser && !this.#computerUse))
                  )
                    return;
                  if (!this.#intentIsCurrent(slot, intentGeneration)) {
                    cancel();
                    return;
                  }
                  if (!(await this.#targets.isCurrent(target))) {
                    throw new Error("The deployment route changed while this computer connected.");
                  }
                  const status = await this.status(target.deploymentId);
                  if (messageGeneration !== statusGeneration || slot.child !== child) return;
                  if (settleStartup()) resolvePromise(status);
                  // After a switch it comes back with everything once the session is there.
                  if (
                    !switched &&
                    confirmedNow &&
                    status.membership?.sessionState === "ready" &&
                    (this.#browser || this.#computerUse)
                  )
                    void this.reconcile();
                  break;
                }
                case "runner.worker.reconnecting":
                  if (slot.state === "stopping" && startupSettled) return;
                  if (!this.#intentIsCurrent(slot, intentGeneration)) {
                    cancel();
                    return;
                  }
                  if (slot.child !== child) return;
                  this.#restartPolicies.get(target.deploymentId)?.dispose();
                  slot.state = "starting";
                  slot.detail = "Reconnecting this Mac to the Host…";
                  this.#emit();
                  break;
                case "runner.worker.revoked": {
                  void this.#browserExit
                    ?.disconnect(target.deploymentId, true)
                    .catch(() => undefined);
                  if (slot.child !== child) return;
                  // The web revokes at the Host first and calls this app second.
                  // Either order ends here, so a removal that never reached this
                  // Mac — the app was closed, the call failed — still finishes.
                  this.#disableIntent(slot);
                  this.#cancelRestart(target.deploymentId);
                  // The waiting caller is answered before the slot is torn down,
                  // so the teardown's wait for this launch cannot wait on itself.
                  if (settleStartup()) rejectPromise(new Error(revokedDetail));
                  await this.markRemoved(target.deploymentId);
                  break;
                }
                case "runner.worker.sign-in-required":
                  if (slot.child !== child || !this.#intentIsCurrent(slot, intentGeneration))
                    return;
                  void this.#signInAgain(target.deploymentId);
                  break;
                case "runner.worker.not-recognized":
                  if (slot.child !== child || !this.#intentIsCurrent(slot, intentGeneration))
                    return;
                  // In this order for the reason a removal has (above).
                  this.#disableIntent(slot);
                  this.#cancelRestart(target.deploymentId);
                  if (settleStartup()) rejectPromise(new Error(notRecognizedDetail));
                  await this.#waitToBeAddedAgain(target.deploymentId, slot);
                  break;
                case "runner.worker.failed":
                  fail(new Error(parsed.data.message));
                  break;
                case "runner.worker.stopped":
                  // A worker that stops on its own, rather than answering the stop
                  // this service sent, has failed whether or not it ever connected.
                  if (slot.state !== "stopping" && slot.state !== "disabled") {
                    fail(new Error("The Runner stopped unexpectedly."));
                  }
                  break;
              }
            })().catch(fail);
          });
          child.on("exit", (code) => {
            if (slot.child === child)
              void this.#browserExit?.disconnect(target.deploymentId).catch(() => undefined);
            if (slot.child !== child || tearingDown) return;
            if (!startupSettled) {
              fail(new Error(`The Runner stopped before it was ready (exit ${code}).`));
              return;
            }
            if (this.#agentsStoppedSince && slot.state !== "stopping")
              slot.shutdownConfirmed = false;
            if (!slot.keepingPersonal) this.#beginSlotComputerUseDrain(slot);
            this.#dropChild(slot, child);
            if (!slot.keepingPersonal) {
              void stopSlotBrowser(slot, this.#log);
              void this.#stopSlotComputerUse(slot);
            }
            if (slot.activeTarget?.key === target.key) slot.activeTarget = undefined;
            if (slot.state !== "stopping" && slot.state !== "disabled" && slot.state !== "failed") {
              slot.state = "failed";
              slot.detail = withLogTail(
                `The Runner stopped unexpectedly (exit ${code}).`,
                logTail(),
                networkSecrets,
              );
              this.#emit();
              this.#scheduleRestart(target.deploymentId);
            }
          });
          // Credentials and typed startup config are the first message the worker
          // receives, after its entire lifecycle (including failure cleanup) has an owner.
          child.postMessage({
            ...runnerWorkerSecretsMessage(
              workerSecrets,
              stoppedSince !== undefined ? { agentsStoppedSince: stoppedSince } : undefined,
            ),
            ...(this.#browserExit && !slot.confirmationOnly && target.source.kind === "account"
              ? { browserExit: true }
              : {}),
          });
          if (!this.#intentIsCurrent(slot, intentGeneration)) {
            cancel();
            return;
          }
          const currentTarget = await this.#targets.isCurrent(target);
          if (!this.#intentIsCurrent(slot, intentGeneration)) {
            cancel();
            return;
          }
          if (!currentTarget) {
            fail(new Error("The deployment route changed while this computer connected."));
            return;
          }
          routeChecked = true;
          verified.resolve();
        } catch (error) {
          fail(error);
        }
      })();
    });
  }

  /**
   * Asks the worker to stop and waits for its exit: graceful first, then a
   * kill, and the exit event either way — a killed process always exits, so
   * the bound past it is a fault report, not a schedule. The exit stays on the
   * slot's pending set until it actually happens, so a stop that gave up
   * cannot let anything delete the files that process still holds.
   */
  /**
   * Stops a slot's worker. `keepPersonal` leaves its browser and computer-use
   * bridge running for the person's own tabs, Watch and owner views; a later
   * launch of the same slot uses them again.
   */
  async #stop(slot: RunnerSlot, options: { readonly keepPersonal?: boolean } = {}): Promise<void> {
    if (slot.stopPromise) return slot.stopPromise;
    const child = slot.child;
    const exited = slot.childExit;
    const keep = options.keepPersonal === true;
    slot.keepingPersonal = keep;
    const computerUseDrain = this.#beginSlotComputerUseDrain(slot);
    if (!child || !exited) {
      const nonBridgeConfirmed = computerUseDrain?.nonBridgeConfirmed ?? slot.shutdownConfirmed;
      slot.shutdownConfirmed = computerUseDrain
        ? computerUseDrain.recordStop(nonBridgeConfirmed, await computerUseDrain.withinGrace)
        : nonBridgeConfirmed;
      if (!keep) {
        await stopSlotBrowser(slot, this.#log);
        await this.#stopSlotComputerUse(slot);
      }
      return;
    }
    const target = slot.activeTarget;
    slot.state = "stopping";
    slot.detail = "Stopping this device connection…";
    this.#emit();
    slot.stopPromise = (async () => {
      if (keep) slot.browser?.prepareRunnerRestart?.();
      // The two stops share the quit deadline. Start both now and join the
      // browser shutdown chain below, including any stop requested on exit.
      else void stopSlotBrowser(slot, this.#log);
      let gone = false;
      slot.finishingSignIn = false;
      try {
        child.postMessage({ type: "runner.worker.stop", restart: keep });
        // Stop and Resume wait for the worker to finish its containment sweep
        // and return proof. Other shutdowns keep their usual grace period.
        gone = await exitedWithin(
          exited,
          keep ? this.#stopTimeouts.agentModeMs : this.#stopTimeouts.gracefulMs,
        );
        // Killed during a renewal, the engine could leave the person signed out.
        if (!gone && slot.finishingSignIn)
          gone = await exitedWithin(exited, this.#stopTimeouts.finishingSignInMs);
      } catch {
        // The port closed while the worker was leaving. Its exit still has to be observed.
      }
      const graceful = gone;
      if (!gone) {
        child.kill();
        gone = await exitedWithin(exited, this.#stopTimeouts.forcedMs);
      }
      // A worker that has not been seen to exit is still this slot's worker:
      // dropping the handle here would hide a live process from everything
      // that reads the slot afterwards.
      let nonBridgeConfirmed =
        gone &&
        (!this.#agentsStoppedSince ||
          (!!target &&
            (await this.#confirmShutdown(
              this.#deploymentDataDirectory(target.deploymentId),
              slot.shutdownProof,
            ).catch(() => false))));
      if (!graceful && this.#agentsStoppedSince) nonBridgeConfirmed = false;
      if (
        keep &&
        gone &&
        slot.browser?.drainRunnerAttachments &&
        !(await slot.browser.drainRunnerAttachments())
      )
        nonBridgeConfirmed = false;
      slot.shutdownConfirmed = computerUseDrain
        ? computerUseDrain.recordStop(nonBridgeConfirmed, await computerUseDrain.withinGrace)
        : nonBridgeConfirmed;
      if (gone) this.#dropChild(slot, child);
      if (!keep) {
        await stopSlotBrowser(slot, this.#log);
        await this.#stopSlotComputerUse(slot);
      }
      if (gone && target && slot.activeTarget?.key === target.key) {
        slot.activeTarget = undefined;
      }
      slot.stopPromise = undefined;
      if (slot.state === "stopping") {
        slot.state = gone ? "disabled" : "failed";
        slot.detail = gone ? stoppedDetail : connectionStopProblem(1);
      }
      this.#emit();
    })();
    return slot.stopPromise;
  }

  /**
   * Gives this slot's computer-use bridge back, chained onto the slot so a
   * caller that cannot wait — a cancelled launch, a crash — still leaves
   * something for removal to wait on.
   */
  #stopSlotComputerUse(slot: RunnerSlot): Promise<void> {
    this.#beginSlotComputerUseDrain(slot);
    const deploymentId = slot.computerUseSlotId;
    slot.computerUseSlotId = undefined;
    const previous = slot.computerUseShutdown ?? Promise.resolve();
    const service = this.#computerUse;
    if (!deploymentId || !service) return previous;
    const shutdown = previous.then(() =>
      service
        .stopForSlot(deploymentId)
        .catch((error: unknown) =>
          logShutdownError(this.#log, "computer-use", `stop-slot:${deploymentId}`, error),
        ),
    );
    slot.computerUseShutdown = shutdown;
    return shutdown;
  }

  #beginSlotComputerUseDrain(slot: RunnerSlot): RunnerSlot["computerUseDrain"] {
    const deploymentId = slot.computerUseSlotId;
    const service = this.#computerUse;
    if (!deploymentId || !service?.workerDisconnected) return slot.computerUseDrain;
    const existing = slot.computerUseDrain;
    if (existing?.deploymentId === deploymentId) return existing;
    const drain = service.workerDisconnected(deploymentId);
    const record = new ComputerUseWorkerCleanup(deploymentId, drain, (cleanup) => {
      if (
        slot.computerUseDrain !== cleanup ||
        !cleanup.stopped ||
        slot.child ||
        slot.shutdownConfirmed
      )
        return;
      slot.shutdownConfirmed = true;
      this.#emit();
    });
    slot.computerUseDrain = record;
    return record;
  }

  /**
   * Stops following a worker without forgetting that it is still alive: the
   * handle goes, its entry in {@link RunnerSlot.pendingExits} stays until the
   * exit event removes it.
   */
  #dropChild(slot: RunnerSlot, child: UtilityProcessLike): void {
    if (slot.child !== child) return;
    slot.child = undefined;
    slot.childExit = undefined;
    slot.control = undefined;
    if (slot.activity.length === 0) return;
    slot.activity = [];
    this.#emit();
  }

  /**
   * Ends this Mac's membership: the pending launch is cancelled and awaited,
   * the worker's exit and its browser's shutdown are awaited, and only then is
   * the slot's identity and SSH host key deleted. Nothing is removed from disk
   * while a process that owns it is still alive.
   */
  async #forgetSlot(
    deploymentId: DeploymentId,
    slot: RunnerSlot,
    detail: string,
    vault: string | undefined,
  ): Promise<void> {
    // Stopping first is what ends a launch in flight: the worker's exit
    // settles the startup promise. The second stop covers the launch that won
    // the race and left a connected worker behind.
    await this.#stop(slot);
    const starting = slot.startPromise;
    // Bounded like every other wait here: a launch whose worker will not die
    // must not hold the removal open until the startup timeout.
    if (starting) {
      await exitedWithin(
        starting.catch(() => undefined),
        this.#stopTimeouts.removalMs,
      );
    }
    await this.#stop(slot);
    const pending = [...slot.pendingExits];
    if (
      pending.length > 0 &&
      !(await exitedWithin(Promise.all(pending), this.#stopTimeouts.removalMs))
    ) {
      // Refusing is the honest answer: deleting an identity and an SSH host
      // key under a process that still holds them is how a computer comes back
      // with half a slot.
      throw new Error(stillRunningMessage);
    }
    await slot.browserShutdown;
    await slot.computerUseShutdown;
    await this.#browserExit?.removeForHome(deploymentId).catch(() => undefined);
    await this.#profileErasure.erase(deploymentId, slot.browserHeld ? "held" : "stopped");
    if (vault !== undefined) await this.#passwords?.eraseVault(vault);
    await rm(this.#deploymentDataDirectory(deploymentId), { force: true, recursive: true });
    await syncDirectory(path.dirname(this.#deploymentDataDirectory(deploymentId)));
    this.#resetIdentity(slot);
    slot.detail = detail;
    slot.passwordsKept = vault === undefined && this.#passwords !== undefined;
    slot.state = "disabled";
    this.#emit();
  }

  /**
   * What a removal says of the saved passwords, with its first record: which vault it takes with
   * it, so that taking it up again can never mean one set up since. Where that can't be told, it
   * says nothing and takes none; the person hears of it.
   */
  async #passwordsToErase(): Promise<Pick<DeviceMembership, "passwordVault">> {
    try {
      return this.#passwords ? { passwordVault: await this.#passwords.currentVault() } : {};
    } catch (error) {
      this.#log("desktop.device.passwords-kept", { message: safeDetail(error) });
      return {};
    }
  }

  /**
   * Opensteer moved away from this Mac (a Change, or a Restore elsewhere while it was off). Its
   * own Runner is already an ordinary device of that Opensteer in the moved database: same id,
   * key, switches and allowed list. This Mac carries on as that device, from the identity in the
   * copy set aside (`identityDirectory`), copied, never moved or deleted. A Mac that already is a
   * device of it, is leaving it, or holds another identity for it is left as it is.
   */
  async continueAsDevice(input: {
    readonly deploymentId: string;
    readonly identityDirectory: string;
    readonly runnerName: string;
    readonly onSessionCleared?: () => void;
  }): Promise<void> {
    const deploymentId = DeploymentIdSchema.parse(input.deploymentId);
    const directory = this.#deploymentDataDirectory(deploymentId);
    let carried = false;
    await this.#mutatePreference(async (preference) => {
      const source = await this.#inspectIdentity(input.identityDirectory);
      if (!source?.enrolled) return preference;
      const row = preference.runners[deploymentId];
      if (row?.state === "active") {
        carried = row.runnerId === source.runnerId;
        return preference;
      }
      if (row && (row.state !== "removed" || row.erasePending)) return preference;
      const present = await this.#inspectIdentity(directory);
      if (present && present.runnerId !== source.runnerId) return preference;
      // Drop the former session before the slow copy. The new Home can already
      // be open by the time the identity is published, even if only to read notifications.
      await this.#clearSession(deploymentId);
      input.onSessionCleared?.();
      if (!present) {
        // A previous version could quit while writing directly into the live folder.
        // Preserve any such files apart instead of merging them into a new identity.
        try {
          await rename(directory, `${directory}.unclaimed-${randomUUID()}`);
        } catch (error) {
          if (nodeErrorCode(error) !== "ENOENT") throw error;
        }
        const omit = new Set(
          ["protocol-logs", "agent-home-copy", "agent-home-pack"].map((name) =>
            path.join(input.identityDirectory, name),
          ),
        );
        await copyStoppedDirectory(
          input.identityDirectory,
          directory,
          `${directory}.copying`,
          omit,
        );
        await syncDirectory(path.dirname(directory));
      }
      carried = true;
      return {
        ...preference,
        runners: {
          ...preference.runners,
          [deploymentId]: {
            ...membershipIntent(input.runnerName),
            runnerId: source.runnerId,
            generation: (row?.generation ?? 0) + 1,
            issuanceStarted: true,
            legacyLeaves: row?.legacyLeaves ?? [],
          },
        },
      };
    });
    if (!carried) {
      this.#log("desktop.device.former-main-kept-apart", { deploymentId });
      return;
    }
    this.#fenced.delete(deploymentId);
    await this.#allowDeployment(deploymentId);
    this.#emit();
    void this.reconcile();
  }

  /**
   * A Change made this Mac the main computer of an Opensteer it was a device of: its device Runner
   * is the main one now, under the Home here, with the same identity. The device membership ends
   * without leaving or erasing anything, and its identity folder is set aside, not deleted.
   */
  async becameMain(deploymentIdInput: string, runnerId: string): Promise<void> {
    const deploymentId = DeploymentIdSchema.parse(deploymentIdInput);
    const row = (await readMemberships(this.#preferencePath)).runners[deploymentId];
    if (row?.state !== "active" || row.runnerId !== runnerId) return;
    const slot = this.#slot(deploymentId);
    this.#disableIntent(slot);
    this.#cancelRestart(deploymentId);
    await this.#stop(slot);
    await this.#mutatePreference(async (preference) => {
      const current = preference.runners[deploymentId];
      if (current?.state !== "active" || current.runnerId !== runnerId) return preference;
      const directory = this.#deploymentDataDirectory(deploymentId);
      const aside = `${directory}.main-${runnerId}`;
      if ((await this.#inspectIdentity(directory))?.runnerId === runnerId) {
        // The one from the time before is the same identity, only older. Left here, this folder
        // would make this Mac a device of its own Opensteer again.
        await rm(aside, { force: true, recursive: true });
        await rename(directory, aside);
        await syncDirectory(path.dirname(directory));
      }
      const { [deploymentId]: _ended, ...runners } = preference.runners;
      return { ...preference, runners };
    });
    this.#resetIdentity(slot);
    slot.detail = "";
    slot.state = "disabled";
    this.#emit();
  }

  runnerIdFor(deploymentId: DeploymentId): string | null {
    return this.#runners.get(deploymentId)?.runnerId ?? null;
  }

  #slot(deploymentId: DeploymentId): RunnerSlot {
    const existing = this.#runners.get(deploymentId);
    if (existing) return existing;
    const created: RunnerSlot = {
      keepingPersonal: false,
      stoppedSince: undefined,
      shutdownProof: undefined,
      control: undefined,
      shutdownConfirmed: true,
      finishingSignIn: false,
      activity: [],
      confirmationOnly: false,
      activeTarget: undefined,
      browser: undefined,
      browserShutdown: undefined,
      browserHeld: false,
      child: undefined,
      childExit: undefined,
      computerUseShutdown: undefined,
      computerUseSlotId: undefined,
      computerUseDrain: undefined,
      cleanupWait: undefined,
      endSignInWait: undefined,
      detail: notEnrolledDetail,
      passwordsKept: false,
      desiredEnabled: false,
      enrolled: false,
      environmentId: null,
      runnerId: null,
      intentGeneration: 0,
      pendingExits: new Set(),
      startPromise: undefined,
      state: "disabled",
      waiting: false,
      stopPromise: undefined,
    };
    this.#runners.set(deploymentId, created);
    return created;
  }

  #runnerSnapshot(slot: RunnerSlot): DesktopLocalExecutionStatus["runner"] {
    return {
      detail: slot.passwordsKept ? `${slot.detail} ${keptPasswordsDetail}` : slot.detail,
      enrolled: slot.enrolled,
      environmentId: slot.environmentId,
      runnerId: slot.runnerId,
      state: slot.state,
    };
  }

  #deploymentDataDirectory(deploymentId: DeploymentId): string {
    return path.join(this.#config.localExecution.dataDirectory, "deployments", deploymentId);
  }

  /**
   * Brings a crashed worker back while this Mac is still enrolled. `reconcile`
   * is the one path that starts a Runner, so this only decides when to ask it
   * again; a removed computer, a closing app, or a Deployment that left the
   * catalog cancels the attempt there.
   */
  #scheduleRestart(deploymentId: DeploymentId): void {
    if (this.#shuttingDown || this.#restartTimers.has(deploymentId)) return;
    const slot = this.#slot(deploymentId);
    if (!slot.desiredEnabled) return;
    const policy = this.#restartPolicy(deploymentId);
    const delayMs = policy.nextDelayMs();
    if (delayMs === null) {
      slot.detail = `${slot.detail} It has been restarted ${maxRestartAttempts} times without staying connected, so it is left stopped until Opensteer is restarted.`;
      this.#emit();
      return;
    }
    const timer = setTimeout(
      () => {
        this.#restartTimers.delete(deploymentId);
        void this.reconcile();
      },
      this.#restartDelayMs?.(policy.attempt) ?? delayMs,
    );
    timer.unref();
    this.#restartTimers.set(deploymentId, timer);
  }

  #restartPolicy(deploymentId: DeploymentId): RestartPolicy {
    const existing = this.#restartPolicies.get(deploymentId);
    if (existing) return existing;
    const policy = new RestartPolicy({
      baseMs: 1_000,
      maximumAttempts: maxRestartAttempts,
      maximumMs: 30_000,
      resetAfterMs: 60_000,
    });
    this.#restartPolicies.set(deploymentId, policy);
    return policy;
  }

  #cancelRestart(deploymentId: DeploymentId): void {
    const timer = this.#restartTimers.get(deploymentId);
    if (timer) clearTimeout(timer);
    this.#restartTimers.delete(deploymentId);
    this.#restartPolicies.get(deploymentId)?.dispose();
    this.#restartPolicies.delete(deploymentId);
  }

  #resetIdentity(slot: RunnerSlot): void {
    slot.enrolled = false;
    slot.environmentId = null;
    slot.runnerId = null;
  }

  #enableIntent(slot: RunnerSlot): number {
    if (!slot.desiredEnabled) {
      slot.desiredEnabled = true;
      slot.intentGeneration += 1;
    }
    return slot.intentGeneration;
  }

  #disableIntent(slot: RunnerSlot): void {
    slot.cleanupWait?.abort();
    slot.desiredEnabled = false;
    slot.intentGeneration += 1;
    slot.endSignInWait?.("now");
  }

  #intentIsCurrent(slot: RunnerSlot, generation: number): boolean {
    return slot.desiredEnabled && slot.intentGeneration === generation;
  }

  #assertCurrentIntent(slot: RunnerSlot, generation: number): void {
    if (this.#shuttingDown || !this.#intentIsCurrent(slot, generation)) {
      throw new Error(removedBeforeConnectedMessage);
    }
  }

  #fence(deploymentId: DeploymentId): void {
    this.#notRecognized.delete(deploymentId);
    if (this.#fenced.has(deploymentId)) return;
    this.#fenced.add(deploymentId);
    this.#bindings.delete(deploymentId);
    this.#clearBindState(deploymentId);
    this.#disableIntent(this.#slot(deploymentId));
    this.#cancelRestart(deploymentId);
    this.#fenceDeployment(deploymentId);
  }

  async #signingIdentity(deploymentId: DeploymentId, runnerId: string) {
    const directory = this.#deploymentDataDirectory(deploymentId);
    const descriptor = await this.#inspectIdentity(directory);
    if (!descriptor || descriptor.runnerId !== runnerId)
      throw new Error("This Mac's device key is missing.");
    const identity = await readDeviceSigningIdentity(directory);
    if (identity.runnerId !== runnerId) throw new Error("This Mac's device identity changed.");
    return identity;
  }

  async #discoverMemberships(): Promise<void> {
    // Read first: a corrupt intent file must never turn into permission to heal identities.
    await readMemberships(this.#preferencePath);
    const directory = path.join(this.#config.localExecution.dataDirectory, "deployments");
    const entries = await readdir(directory, { withFileTypes: true }).catch((error: unknown) => {
      if (nodeErrorCode(error) === "ENOENT") return [];
      throw error;
    });
    for (const entry of entries) {
      const id = DeploymentIdSchema.safeParse(entry.name);
      if (!id.success || !entry.isDirectory() || entry.isSymbolicLink()) continue;
      await this.#mutatePreference(async (preference) => {
        const stored = preference.runners[id.data];
        if (stored && stored.state !== "active") return preference;
        const removing = await this.#profileErasure.hasPending(id.data);
        if (stored?.runnerId && !removing) return preference;
        const identity = await this.#inspectIdentity(this.#deploymentDataDirectory(id.data));
        if (!identity?.enrolled && !removing) return preference;
        let target: DesktopLocalRunnerTarget | null = null;
        try {
          target = await this.#targets.resolve(id.data);
        } catch (error) {
          if (!(error instanceof LocalRunnerDeploymentUnavailableError)) throw error;
        }
        return {
          ...preference,
          runners: {
            ...preference.runners,
            [id.data]: {
              ...(stored ?? membershipIntent(await this.#computerName())),
              runnerId: identity?.runnerId ?? stored?.runnerId ?? null,
              state: removing ? "removed" : "active",
              erasePending: removing,
              provenance: stored?.provenance ?? target?.source ?? null,
              deploymentName: stored?.deploymentName ?? target?.name ?? null,
              hostAuthority: stored?.hostAuthority ?? target?.authority ?? null,
              lastVerifiedRoute:
                stored?.lastVerifiedRoute ??
                (target ? { origin: target.hostUrl, accessRoute: target.accessRoute } : null),
            },
          },
        };
      });
    }
  }

  #clearSession(deploymentId: DeploymentId): Promise<void> {
    const existing = this.#sessionCleanups.get(deploymentId);
    if (existing) return existing;
    const operation = this.#clearDeploymentSession(deploymentId);
    this.#sessionCleanups.set(deploymentId, operation);
    const done = () => {
      if (this.#sessionCleanups.get(deploymentId) === operation)
        this.#sessionCleanups.delete(deploymentId);
    };
    void operation.then(done, done);
    return operation;
  }

  #finishObligation(deploymentId: DeploymentId): Promise<void> {
    const existing = this.#obligations.get(deploymentId);
    if (existing) return existing;
    const operation = this.#finishObligationNow(deploymentId);
    this.#obligations.set(deploymentId, operation);
    const done = () => {
      if (this.#obligations.get(deploymentId) === operation) this.#obligations.delete(deploymentId);
    };
    void operation.then(done, done);
    return operation;
  }

  async #refreshLeaveRoute(deploymentId: DeploymentId): Promise<void> {
    const row = (await readMemberships(this.#preferencePath)).runners[deploymentId];
    if (row?.state !== "leaving") return;
    let target: DesktopLocalRunnerTarget;
    try {
      target = await this.#targets.resolve(deploymentId);
    } catch {
      return;
    }
    if (!hostFollows(row, target)) return;
    await this.#mutatePreference((preference) => {
      const current = preference.runners[deploymentId];
      if (current?.state !== "leaving" || current.generation !== row.generation) return preference;
      return {
        ...preference,
        runners: {
          ...preference.runners,
          [deploymentId]: {
            ...current,
            hostAuthority: target.authority,
            provenance: current.provenance ?? target.source,
            lastVerifiedRoute: { origin: target.hostUrl, accessRoute: target.accessRoute },
          },
        },
      };
    });
  }

  async #retirePendingEnrollment(deploymentId: DeploymentId): Promise<void> {
    const row = (await readMemberships(this.#preferencePath)).runners[deploymentId];
    if (!row?.pendingEnrollment || row.prepared) return;
    let retired = Date.parse(row.pendingEnrollment.expiresAt) <= Date.now();
    if (!retired && row.lastVerifiedRoute) {
      try {
        await this.#retireEnrollment(
          deploymentId,
          row.lastVerifiedRoute.origin,
          row.pendingEnrollment.id,
        );
        retired = true;
      } catch {
        /* The expiry and signed leave remain durable when the session cannot retire issuance. */
      }
    }
    if (!retired) return;
    await this.#mutatePreference((preference) => {
      const current = preference.runners[deploymentId];
      if (current?.generation !== row.generation) return preference;
      return {
        ...preference,
        runners: { ...preference.runners, [deploymentId]: { ...current, pendingEnrollment: null } },
      };
    });
  }

  /** The removals an earlier version left waiting for the person's session (`legacyLeaves`). */
  async #finishLegacyLeaves(deploymentId: DeploymentId): Promise<void> {
    const row = (await readMemberships(this.#preferencePath)).runners[deploymentId];
    for (const leave of row?.legacyLeaves ?? []) {
      try {
        const target = await this.#targets.resolve(deploymentId);
        if (!isSameHost(leave.authority, target.authority))
          throw new Error("The legacy removal belongs to another Host.");
        let consumed = leave.enrollmentId === null;
        if (leave.enrollmentId) {
          const state = await this.#retireEnrollment(
            deploymentId,
            target.hostUrl,
            leave.enrollmentId,
          );
          consumed = state === "consumed";
        }
        if (leave.runnerId && consumed) {
          await this.#revokeLegacyRunner(deploymentId, target.hostUrl, leave.runnerId);
        }
        await this.#mutatePreference((preference) => {
          const current = preference.runners[deploymentId];
          if (!current) return preference;
          return {
            ...preference,
            runners: {
              ...preference.runners,
              [deploymentId]: {
                ...current,
                pendingEnrollment:
                  current.pendingEnrollment?.id === leave.enrollmentId
                    ? null
                    : current.pendingEnrollment,
                legacyLeaves: current.legacyLeaves.filter(
                  (item) => JSON.stringify(item) !== JSON.stringify(leave),
                ),
              },
            },
          };
        });
      } catch {
        this.#slot(deploymentId).detail =
          "Signed out here. This older Host still needs removal confirmed after you sign in again.";
        this.#scheduleLeave(deploymentId);
      }
    }
  }

  async #finishObligationNow(deploymentId: DeploymentId): Promise<void> {
    await this.#finishLegacyLeaves(deploymentId);
    await this.#refreshLeaveRoute(deploymentId);
    await this.#retirePendingEnrollment(deploymentId);
    const row = (await readMemberships(this.#preferencePath)).runners[deploymentId];
    if (!row || row.state === "active") return;
    let sessionError: unknown;
    const clearing = this.#clearSession(deploymentId).catch((error: unknown) => {
      sessionError = error;
    });
    let erasureError: unknown;
    try {
      if (row.erasePending) {
        await this.#forgetSlot(
          deploymentId,
          this.#slot(deploymentId),
          revokedDetail,
          row.passwordVault,
        );
        await this.#mutatePreference((preference) => {
          const current = preference.runners[deploymentId];
          if (!current || current.generation !== row.generation) return preference;
          return {
            ...preference,
            runners: {
              ...preference.runners,
              [deploymentId]: { ...current, erasePending: false, passwordVault: undefined },
            },
          };
        });
      }
    } catch (error) {
      erasureError = error;
    }
    if (row.state === "leaving") {
      try {
        await this.#deliverLeave(deploymentId, row);
        await this.#mutatePreference((preference) => {
          const current = preference.runners[deploymentId];
          if (current?.generation !== row.generation || current.state !== "leaving")
            return preference;
          return {
            ...preference,
            runners: {
              ...preference.runners,
              [deploymentId]: {
                ...current,
                state: "removed",
                leaveProof: null,
                pendingEnrollment: null,
              },
            },
          };
        });
      } catch {
        this.#scheduleLeave(deploymentId);
        this.#slot(deploymentId).detail =
          "Signed out on this Mac. Removal from the Host is unconfirmed.";
        this.#emit();
      }
    }
    await clearing;
    if (erasureError) throw erasureError;
    if (sessionError) throw sessionError;
  }

  async #deliverLeave(deploymentId: DeploymentId, row: DeviceMembership): Promise<void> {
    if (row.pendingEnrollment && !row.prepared)
      throw new Error("Waiting for this Mac's pending setup enrollment to retire or expire.");
    if (!row.leaveProof || !row.hostAuthority || !row.lastVerifiedRoute)
      throw new Error("Opensteer needs to verify this device's Home before removing it.");
    if (row.leaveProof.deploymentId !== deploymentId || row.leaveProof.runnerId !== row.runnerId)
      throw new Error("This Mac's leave obligation has inconsistent identity.");
    const authority = verifyHostDiscoveryEnvelope(row.hostAuthority);
    if (authority.deploymentId !== deploymentId)
      throw new Error("Opensteer needs to verify this device's Home before removing it.");
    const route = row.lastVerifiedRoute;
    // A Home on its own server is reached at its signed canonical origin, with no route to verify.
    if (!route.accessRoute) {
      if (!isNetworkedHome(authority) || authority.canonicalOrigin !== route.origin)
        throw new Error("Opensteer needs to verify this device's Home before removing it.");
    } else {
      verifyPersonalHostAccessRouteEnvelope(route.accessRoute);
      if (
        !isSameHost(row.hostAuthority, {
          deploymentId: route.accessRoute.document.authority.deploymentId,
          hostInstanceId: route.accessRoute.document.authority.hostInstanceId,
          hostKeyFingerprint: hostKeyFingerprint(route.accessRoute.publicKey.spki),
        })
      )
        throw new Error("That address belongs to a different Home.");
      if (route.accessRoute.document.route.origin !== route.origin)
        throw new Error("The leave route changed.");
    }
    const endpoint = new URL("/v1/runner/leave", route.origin).toString();
    const response = await this.#leaveFetch(endpoint, {
      method: "POST",
      body: JSON.stringify(row.leaveProof),
      credentials: "omit",
      redirect: "error",
      headers: { "content-type": "application/json", ...apiVersionHeaders() },
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok || response.redirected || (response.url !== "" && response.url !== endpoint)) {
      await response.body?.cancel();
      throw new Error("This Mac's leave has not been confirmed.");
    }
    RunnerLeaveResponseSchema.parse(
      await readBoundedJson(response, {
        maximumBytes: 4096,
        sizeError: () => new Error("Invalid leave confirmation."),
      }),
    );
  }

  #scheduleLeave(deploymentId: DeploymentId): void {
    if (this.#shuttingDown || this.#leaveTimers.has(deploymentId)) return;
    const timer = setTimeout(() => {
      this.#leaveTimers.delete(deploymentId);
      void this.reconcile();
    }, 30_000);
    timer.unref();
    this.#leaveTimers.set(deploymentId, timer);
  }

  #membershipRevision = 0;

  async #mutatePreference(
    mutate: (preference: Preference) => Preference | Promise<Preference>,
  ): Promise<void> {
    await this.#preferenceMutations.run(async () => {
      const current = await readMemberships(this.#preferencePath);
      const next = DeviceMembershipsSchema.parse(await mutate(current));
      if (JSON.stringify(next) === JSON.stringify(current)) return;
      this.#membershipRevision++;
      await writeMemberships(this.#preferencePath, next);
      this.#emit();
    });
  }

  #emit(): void {
    for (const listener of this.#listeners) listener();
  }
}

export function electronUtilityProcessFork(
  fork: (typeof import("electron"))["utilityProcess"]["fork"],
): LocalRunnerServiceDependencies["fork"] {
  return (modulePath, args, options) => {
    for (const [key, value] of Object.entries(options.env)) {
      if (key.startsWith("OPENSTEER_") && value === "")
        throw new Error(
          `Utility process environment variable "${key}" must not be empty (Chromium strips empty values).`,
        );
    }
    return fork(modulePath, [...args], {
      cwd: options.cwd,
      env: options.env,
      serviceName: options.serviceName,
      stdio: options.stdio,
    }) as UtilityProcess;
  };
}

/**
 * A browser outlives nothing: it stops with the Runner that relayed it. The
 * shutdown is chained onto the slot so a caller that cannot wait — a cancelled
 * launch, a crash — still leaves something for removal to wait on before it
 * deletes the profiles underneath it.
 */
function stopSlotBrowser(slot: RunnerSlot, log: ShutdownLog): Promise<void> {
  const browser = slot.browser;
  slot.browser = undefined;
  const previous = slot.browserShutdown ?? Promise.resolve();
  if (!browser) return previous;
  const shutdown = previous.then(() =>
    browser.stop().catch((error: unknown) => {
      slot.browserHeld = true;
      logShutdownError(log, "local-browser", browser.runtimeId, error);
    }),
  );
  slot.browserShutdown = shutdown;
  return shutdown;
}

/** True when `settled` resolved inside the bound, false when the bound won. */
async function exitedWithin(settled: Promise<unknown>, timeoutMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expiry = new Promise<false>((resolvePromise) => {
    timer = setTimeout(() => resolvePromise(false), timeoutMs);
    timer.unref();
  });
  try {
    return await Promise.race([settled.then(() => true), expiry]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function isEnoent(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

function missingBundledAssetError(label: string, cause: unknown): Error {
  return new Error(`${label} is missing. Repair or reinstall Opensteer to connect this Mac.`, {
    cause,
  });
}

async function assertBundledRegularFile(filePath: string, label: string): Promise<void> {
  try {
    await assertRegularFile(filePath, label);
  } catch (error) {
    if (isEnoent(error)) throw missingBundledAssetError(label, error);
    throw error;
  }
}

async function assertRegularDirectory(directoryPath: string, label: string): Promise<void> {
  let metadata;
  try {
    metadata = await lstat(directoryPath);
  } catch (error) {
    if (isEnoent(error)) throw missingBundledAssetError(label, error);
    throw error;
  }
  if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
    throw new Error(`${label} must be a real directory.`);
  }
}

async function assertRegularExecutable(filePath: string, label: string): Promise<void> {
  await assertBundledRegularFile(filePath, label);
  let metadata;
  try {
    metadata = await lstat(filePath);
  } catch (error) {
    if (isEnoent(error)) throw missingBundledAssetError(label, error);
    throw error;
  }
  if (process.platform !== "win32" && (metadata.mode & 0o111) === 0) {
    throw new Error(`${label} is not executable.`);
  }
}

/**
 * Drains a worker's output and keeps the last {@link maxLogTailBytes} of it, so
 * a crash can say what the worker printed last instead of only its exit code.
 * The output is never stored on disk and never grows without bound.
 */
/**
 * The worker's own output on disk: `runner.log` in its data folder, beside
 * `browser.log`, rotated at 2 MB into `runner.log.1` as desktop.log is. A
 * released app has no terminal, so without it a device's Runner says nothing
 * anyone can read. Every line is redacted of the credentials this app hands the
 * worker (its enrollment and bridge tokens, its network credentials) and of
 * bearer tokens, URL passwords and `token=` values before it is written. The
 * Runner's own lines carry no person's content: its children's output never
 * reaches its stdout or stderr.
 */
function keepRunnerLog(
  child: Pick<UtilityProcessLike, "stdout" | "stderr">,
  logPath: string,
  secrets: readonly string[],
): void {
  const log = new RotatingPersonalLog(logPath, false);
  let open = 0;
  for (const [name, stream] of [
    ["stdout", child.stdout],
    ["stderr", child.stderr],
  ] as const) {
    if (!stream) continue;
    open += 1;
    new BoundedPersonalLog(16 * 1_024, secrets, (line) => log.append(name, line)).attach(stream);
    stream.once("close", () => {
      open -= 1;
      if (open === 0) log.close();
    });
  }
  if (open === 0) log.close();
}

function boundedLogTail(streams: readonly (NodeJS.ReadableStream | null)[]): () => string {
  let retained = "";
  for (const stream of streams) {
    if (!stream) continue;
    stream.on("data", (value: Buffer | string) => {
      retained = (retained + value.toString()).slice(-maxLogTailBytes);
    });
    stream.resume();
  }
  return () => retained;
}

/** The worker's last line of output, as much of it as a status line can carry. */
function withLogTail(detail: string, tail: string, secrets: readonly string[]): string {
  const lastLine = tail
    .split("\n")
    .map((line) => line.trim())
    .findLast((line) => line.length > 0);
  if (!lastLine) return detail;
  return `${detail} Last output: ${redactSecrets(lastLine, secrets).slice(0, maxLogTailDetailChars)}`;
}

/** Worker output and error messages both carry Host credentials in the clear. */
function redactSecrets(message: string, secrets: readonly string[]): string {
  return redactNetworkCredentials(message, secrets).replace(/Bearer\s+\S+/giu, "Bearer [redacted]");
}

function safeDetail(error: unknown, secrets = networkCredentialSecrets(process.env)): string {
  const message = error instanceof Error ? error.message : "The Runner failed on this Mac.";
  return redactSecrets(message, secrets).slice(0, 2_000);
}

/**
 * Whether this Mac's membership may follow the route to `target`: the Host it was made with, or,
 * for an Opensteer the person's account lists, whichever Host that account now names for it. When
 * Opensteer moves or is restored the account names the new Host (as the catalog already trusts
 * it to), and the device carries on there with its own key. One added by address stays pinned.
 */
export function hostFollows(
  membership: Pick<DeviceMembership, "hostAuthority" | "provenance"> | null | undefined,
  target: Pick<DesktopLocalRunnerTarget, "authority" | "deploymentId" | "source">,
): boolean {
  const pinned = membership?.hostAuthority;
  if (!pinned || isSameHost(pinned, target.authority)) return true;
  const listed = membership.provenance;
  return (
    pinned.document.deploymentId === target.deploymentId &&
    listed?.kind === "account" &&
    target.source.kind === "account" &&
    listed.issuer === target.source.issuer &&
    listed.subject === target.source.subject
  );
}

export async function readDeviceSigningIdentity(directory: string) {
  const invalid = () => new Error("This Mac's device signing identity is unavailable.");
  const contents = await readPrivateFileText(path.join(directory, "identity.json"), 48 * 1024, {
    invalid,
    exposed: invalid,
  });
  if (!contents) throw invalid();
  const file = z
    .object({
      runnerId: RunnerIdSchema,
      privateKeyPem: z.string().max(16384),
      publicKeyPem: z.string().max(16384),
    })
    .parse(JSON.parse(contents));
  const privateKey = createPrivateKey(file.privateKeyPem);
  if (
    privateKey.asymmetricKeyType !== "ed25519" ||
    createPublicKey(privateKey).export({ type: "spki", format: "pem" }) !== file.publicKeyPem
  )
    throw invalid();
  return { runnerId: file.runnerId, privateKey };
}

function connectionStopProblem(count: number): string {
  return count === 1
    ? "Couldn't confirm that one device connection on this Mac stopped."
    : `Couldn't confirm that ${count} device connections on this Mac stopped.`;
}

const defaultBindRetryDelaysMs: readonly number[] = [1_000, 3_000, 10_000];
const longestBindRetryDelayMs = 60_000;
const autoBindCooldownMs = 2_000;

/** What only the person can mend, by signing in or adding this Mac again. */
class DeviceSignInNeededError extends Error {}

/**
 * Whether the person has to sign in again: this Mac knows it, or the Host or the account said no.
 * Any other failure, like a Host that is still starting or a route that just changed, says nothing.
 */
function needsPersonToSignIn(error: unknown): boolean {
  return (
    error instanceof DeviceSignInNeededError ||
    (error instanceof DesktopHostApiError &&
      (error.code === "unauthorized" || error.code === "forbidden"))
  );
}

function isRetryableBindError(error: unknown): boolean {
  if (error instanceof DesktopHostApiError) return error.retryable;
  if (error instanceof LocalRunnerDeploymentUnavailableError) return true;
  return false;
}
