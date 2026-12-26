import { ComputerUseCleanupError, workerCleanupProblem } from "../computer-use/worker-drain.js";
import { ComputerUseWorkerCleanup, type ComputerUseSlotPort } from "./computer-use-worker.js";
import { nodeTrustEnvironment } from "../../../../deploy/container/opensteer-node-trust.mjs";
import { replacePrivateFileAtomically } from "@opensteer/shared/atomicPrivateFile";
import { networkCredentialSecrets, redactNetworkCredentials } from "@opensteer/shared/safeMessage";
import { windowsSystem32Path } from "@opensteer/shared/windowsSystem";
import {
  confirmRunnerShutdown,
  runnerAgentsRunningSentinel,
  runnerFinishingSignInMs,
  runnerFinishingSignInReceipt,
  RunnerShutdownProofSchema,
  DesktopRunnerReadySchema,
  holdDesktopRunnerIdle,
  type RunnerShutdownProof,
} from "@opensteer/runner";
import { cp, readFile, readdir, rm } from "node:fs/promises";
import type { PersonalHomeShelf } from "./personal-home-shelf.js";
import type { ResolvedConnection, VerifiedHostEndpoint } from "@opensteer/client/connections";
import { computerName } from "./computer-name.js";
import { personFullName } from "./person-name.js";
import {
  deploymentConnectionFromVerifiedEndpoints,
  type DeploymentCatalogStore,
} from "@opensteer/client/connections";
import {
  createId,
  DeploymentIdSchema,
  EnvironmentIdSchema,
  HostInstanceIdSchema,
  RunnerIdSchema,
  harnessCatalog,
  harnessExecutableEnvironmentVariable,
  HostKeyFingerprintSchema,
  shipsHarnessRuntimeBytes,
  type DeploymentId,
  type EnvironmentId,
  type RunnerId,
} from "@opensteer/core";
import {
  agentHomeUnpreparedMessage,
  DesktopPersonalDeploymentStatusSchema,
  personalMovedAwayLine,
  personalUpgradeHeartbeatLine,
  personalUpgradeProgressLine,
  type DesktopPersonalComponentState,
  type DesktopPersonalDeploymentIssue,
  type DesktopPersonalDeploymentStatus,
  type DesktopPersonalDeploymentStep,
} from "@opensteer/protocol/desktop";
import { inspectRunnerIdentity } from "@opensteer/runner-client";
import { delay } from "@opensteer/shared/delay";
import { MutationQueue } from "@opensteer/shared/mutationQueue";
import { nodeErrorCode } from "@opensteer/shared/nodeError";
import { processStopTimeoutMs } from "@opensteer/shared/processControl";
import {
  personalCredentialKeySecret,
  personalCredentialKeySource,
} from "@opensteer/shared/processSecrets";
import { RestartPolicy } from "@opensteer/shared/restartPolicy";
import { throwIfAborted } from "@opensteer/shared/throwIfAborted";
import type { TransferCopyOffer } from "@opensteer/control-plane-protocol/main-computer-completion";
import { removeArrival } from "@opensteer/deployment-archive";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { z } from "zod";
import { randomBytes, randomUUID, timingSafeEqual, type KeyObject } from "node:crypto";
import { readDeviceSigningIdentity, runnerModules } from "./local-runner-service.js";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { createServer } from "node:net";
import path from "node:path";
import { syncBrowserExtensionDirectory } from "./browser-extension-directory.js";
import { logShutdownError, runShutdownStep, type ShutdownLog } from "../app/desktop-shutdown.js";
import {
  personalRuntimePostgresBinDirectory,
  readPersonalRuntimeRelease,
  type VerifiedPersonalRuntimeRelease,
} from "../releases/personal-runtime-release.js";
import { PersonalRuntimeReleaseError } from "../releases/release-artifact.js";
import type {
  PersonalDeploymentCredentialPort,
  PersonalDeploymentSecrets,
} from "../secrets/personal-deployment-credentials.js";
import {
  assertCompatibleRuntimeTransition,
  isSupportedPostgresMajorUpgrade,
  PersonalDeploymentManifestSchema,
  PersonalFilesystemError,
  PersonalRuntimeTransitionError,
  type PersonalDeploymentFilesystemPort,
  type PersonalDeploymentManifest,
  type PersonalDeploymentManifestRead,
  type PersonalDeploymentPreparedPaths,
  type PersonalRuntimeIdentity,
} from "../secrets/personal-deployment-store.js";
import {
  ProtectedStateUnreadableError,
  ProtectedStorageUnavailableError,
} from "../secrets/protected-json-file.js";
import { PersonalSnapshotRestorePendingError } from "./personal-database-snapshot.js";
import { postgresTakesConnections, waitForPostgresReady } from "./personal-postgres-readiness.js";
import {
  finalizeInterruptedPostgresUpgrade,
  PersonalDatabaseUpgradeError,
  readPostgresUpgradeJournal,
  removePostgresUpgradeJournal,
  upgradePersonalPostgres,
} from "./personal-postgres-upgrade.js";
import type { ComputerUseRunnerTargetResult } from "./local-runner-authority.js";
import {
  PersonalHostAuthorityMismatchError,
  PersonalHostBootstrapRefusedError,
  PersonalOwnerClaimRequiredError,
  type PersonalHostBootstrapResult,
  type PersonalHostControlPort,
} from "./personal-host-control.js";
import {
  PersonalHostRuntimeRecordSchema,
  type PersonalHostRuntimeRecord,
  type PersonalHostRuntimeSource,
} from "./personal-host-runtime.js";
import type {
  PersonalLocalBrowserHandle,
  PersonalLocalRuntimePort,
} from "./personal-local-runtime.js";
import {
  BoundedPersonalLog,
  PersonalProcessTimeoutError,
  processSensitiveValues,
  type PersonalChildProcess,
  type PersonalProcessPort,
  type PersonalProcessSpec,
  type PersonalRuntimeComponent,
} from "./personal-process-port.js";
import {
  filterUserEnvironment,
  FixedPersonalUserEnvironment,
  NativePersonalUserEnvironment,
  PersonalUserEnvironmentError,
  type PersonalUserEnvironmentPort,
} from "./personal-user-environment.js";

import {
  PersonalOldDatabaseError,
  isNewerDatabaseDiagnostic,
  isOldDatabaseDiagnostic,
  type PersonalDataReset,
  type PersonalOldDataState,
} from "./personal-data-reset.js";

/**
 * The start's one limit: how long any wait of it goes on with nothing heard, neither an answer nor
 * the end of a process. It only ends what is silent, so it is far above what a busy computer
 * takes (`#waitFor`).
 */
const defaultStartupTimeoutMs = 5 * 60_000;
/** Outside a start: how long the Home's window waits for its owner session. */
const ownerSessionTimeoutMs = 60_000;
const maximumHostStartupMs = 30 * 60_000;
const defaultShutdownTimeoutMs = processStopTimeoutMs;
const defaultRestartBackoffMs = 1_000;
const defaultMaximumRestartBackoffMs = 30_000;
const defaultRestartResetAfterMs = 5 * 60_000;
/** Checks in a row PostgreSQL may fail: a busy or just-woken computer can cost it one. */
const databaseCheckFailureLimit = 3;

interface PersonalDeploymentSupervisorOptions {
  /** This app's version, which this computer's own Runner reports to its Home. */
  readonly appVersion?: string;
  readonly releaseTrack?: "beta" | "stable";
  /**
   * Whether this app runs with administrative rights, which PostgreSQL refuses to run with.
   * Production asks the operating system (`postgresPrivilege`); tests decide.
   */
  readonly postgresPrivilege?: () => Promise<PostgresPrivilege>;
  /**
   * Where this app saves the person's Stop for this Mac. The hosting Runner
   * receives the saved mode at spawn, so no agent work starts here while it
   * says stopped, and the Home keeps that work queued until Resume.
   */
  readonly agentsStoppedSince?: () => string | null;
  readonly onContainedBoot?: (mode: string) => void;
  readonly onUncontainedBoot?: (mode: string) => void;
  /** Receipt I/O seam for deterministic lifetime tests; production uses `readFile`. */
  readonly readRunnerBootReceipt?: (file: string) => Promise<string>;
  readonly stopProofPollMs?: number;
  readonly stopProofMaxPollMs?: number;
  readonly userDataDirectory?: string;
  readonly syncExtensionDirectory?: typeof syncBrowserExtensionDirectory;
  readonly dataReset?: PersonalDataReset;
  readonly accountIssuer?: URL | string | null;
  /** `NODE_EXTRA_CA_CERTS` from the app's own environment: the Host gets it, and nothing else does. */
  readonly extraCertificateAuthorities?: string | null;
  /**
   * A trial's own Agent home (`config.ts`). Null otherwise: the Home then keeps the one a
   * released app has always used, `~/Opensteer`.
   */
  readonly agentHome?: string | null;
  readonly allocatePort?: () => Promise<number>;
  readonly baseEnvironment?: Readonly<Record<string, string>>;
  readonly catalog: Pick<DeploymentCatalogStore, "load" | "remove" | "upsertAndSelect">;
  /** The name the person gave this Mac, which a new Personal Deployment is called by default. */
  readonly computerName?: () => Promise<string>;
  /** This computer account's full name, the owner's name until they choose one. */
  readonly personFullName?: () => Promise<string | null>;
  /**
   * The computer-use bridge for this Deployment's hosting Runner, or null where
   * computer use does not exist. The hosting Runner is this Mac's own Runner, so
   * it reaches the helper the same way a lent slot's Runner does.
   */
  readonly computerUse?: ComputerUseSlotPort;
  readonly credentials: PersonalDeploymentCredentialPort;
  readonly files: PersonalDeploymentFilesystemPort;
  readonly host: PersonalHostControlPort;
  readonly localRuntimes: PersonalLocalRuntimePort;
  readonly inspectRunnerIdentity?: typeof inspectRunnerIdentity;
  readonly loopbackPorts?: PersonalLoopbackPortPort;
  readonly now?: () => Date;
  readonly log?: ShutdownLog;
  readonly onStatus?: (status: DesktopPersonalDeploymentStatus) => void;
  readonly processes: PersonalProcessPort;
  readonly passkeys?: boolean;
  readonly portalOrigin?: URL | string | null;
  readonly release?: () => Promise<VerifiedPersonalRuntimeRelease>;
  readonly releaseDirectory: string;
  readonly restartBackoffMs?: number;
  readonly restartResetAfterMs?: number;
  readonly shutdownTimeoutMs?: number;
  /** The Runner being stopped is given this much longer. */
  readonly onFinishingSignIn?: (ms: number) => void;
  readonly startupTimeoutMs?: number;
  readonly upgradePostgres?: typeof upgradePersonalPostgres;
  readonly userEnvironment?: PersonalUserEnvironmentPort;
  /**
   * Where this Mac's own Opensteer is set aside when it moves to another computer or another is
   * adopted here. Absent where Opensteer can't move (tests, trials): those operations refuse.
   */
  readonly shelf?: PersonalHomeShelf;
  /**
   * Whether a move onto this Mac holds its Home now (`moveHoldsHome`, read from the move's own
   * record on disk): while it does, only adoption opens a Home here, and an ordinary start leaves
   * everything as it is. A half-adopted Home is never opened as if it were whole, and no fresh
   * one is made in its place.
   */
  readonly moveHoldsHome?: () => Promise<boolean>;
  /**
   * The running Host said Opensteer moved to another computer (for good). Asked every
   * `supersededPollMs` while the Home is ready; once said, it is not asked again until a start.
   */
  readonly onSuperseded?: (home: {
    readonly deploymentId: string;
    readonly hostInstanceId: string;
  }) => void;
  readonly supersededPollMs?: number;
  readonly databaseCheckMs?: number;
}

export interface PersonalLoopbackPortPort {
  assertAvailable(port: number, component: "host" | "postgresql"): Promise<void>;
}

interface RunningChild {
  readonly child: PersonalChildProcess;
  readonly component: PersonalRuntimeComponent;
  readonly exit: Promise<ChildExit>;
  readonly logs: BoundedPersonalLog;
  readonly stderr: BoundedPersonalLog;
  readonly runnerReceipt?: { readonly file: string; readonly directory: string };
  /** Exact saved-Stop mode used to construct this Runner's environment. */
  readonly runnerStoppedMode?: string | null;
  expectedExit: boolean;
  /** A saved Stop requires this boot to prove every earlier execution was contained. */
  runnerBootContained: boolean;
  runnerReady: boolean;
}

interface ChildExit {
  readonly code: number | null;
  readonly error?: Error;
  readonly signal: NodeJS.Signals | null;
}

type StatusListener = (status: DesktopPersonalDeploymentStatus) => void;
type PersonalStatusComponent = PersonalRuntimeComponent | "browser";

/** The services whose absence ends the Deployment. Messaging is not one of them. */
const requiredComponents = ["postgresql", "host", "runner"] as const;

/**
 * Everything one messaging launch needs, kept so a restart replaces that
 * process alone. It is cleared with the stack, so a relaunch that raced a
 * shutdown finds nothing to start.
 */
interface PersonalMessagingLaunch {
  readonly deploymentId: string;
  readonly origin: string;
  readonly paths: PersonalDeploymentPreparedPaths;
  readonly release: VerifiedPersonalRuntimeRelease;
  readonly secrets: PersonalDeploymentSecrets;
}

/**
 * What the running stack's Host was launched from, kept so a Host crash
 * replaces that process alone: the Runner already holds this origin and its
 * enrolled identity, so the next Host must answer at the same port with the
 * same keys and secrets. It is cleared with the stack.
 */
interface PersonalHostLaunch {
  readonly manifest: PersonalDeploymentManifest;
  readonly paths: PersonalDeploymentPreparedPaths;
  readonly release: VerifiedPersonalRuntimeRelease;
  readonly secrets: PersonalDeploymentSecrets;
}

interface PersonalMessagingProcess {
  readonly port: number;
  readonly running: RunningChild;
}

interface PersonalOwnerClaimCapability {
  readonly hostInstanceId: string;
  readonly manifest: PersonalDeploymentManifest;
  readonly origin: string;
  readonly token: string;
}

/**
 * Owns the native Personal service graph. It never resolves another storage
 * driver or executable when a selected component is unavailable.
 */
export class PersonalDeploymentSupervisor implements PersonalHostRuntimeSource {
  readonly #extensionOptions: Pick<
    PersonalDeploymentSupervisorOptions,
    "userDataDirectory" | "syncExtensionDirectory"
  >;
  readonly #accountIssuer: string | null;
  readonly #appVersion: string | null;
  readonly #releaseTrack: "beta" | "stable";
  readonly #extraCertificateAuthorities: string | null;
  readonly #agentHome: string | null;
  readonly #allocatePort: () => Promise<number>;
  readonly #passkeys: boolean;
  readonly #baseEnvironment: Readonly<Record<string, string>>;
  readonly #agentsStoppedSince: (() => string | null) | undefined;
  readonly #onContainedBoot: PersonalDeploymentSupervisorOptions["onContainedBoot"];
  readonly #onUncontainedBoot: PersonalDeploymentSupervisorOptions["onUncontainedBoot"];
  #agentModeRestartPromise: Promise<void> | undefined;
  #runnerSpec: PersonalProcessSpec | null = null;
  #runnerShutdownUnconfirmed = false;
  #unconfirmedMove: string | null = null;
  readonly #catalog: Pick<DeploymentCatalogStore, "load" | "remove" | "upsertAndSelect">;
  readonly #computerName: () => Promise<string>;
  readonly #personFullName: () => Promise<string | null>;
  readonly #computerUse: PersonalDeploymentSupervisorOptions["computerUse"];
  readonly #credentials: PersonalDeploymentCredentialPort;
  readonly #files: PersonalDeploymentFilesystemPort;
  readonly #host: PersonalHostControlPort;
  readonly #localRuntimes: PersonalLocalRuntimePort;
  readonly #inspectRunnerIdentity: typeof inspectRunnerIdentity;
  readonly #listeners = new Set<StatusListener>();
  readonly #loopbackPorts: PersonalLoopbackPortPort;
  readonly #now: () => Date;
  readonly #log: ShutdownLog;
  readonly #onStatus: (status: DesktopPersonalDeploymentStatus) => void;
  readonly #processes: PersonalProcessPort;
  readonly #readRunnerBootReceipt: PersonalDeploymentSupervisorOptions["readRunnerBootReceipt"];
  readonly #portalOrigin: string | null;
  readonly #release: () => Promise<VerifiedPersonalRuntimeRelease>;
  readonly #restartPolicy: RestartPolicy;
  readonly #messagingRestartPolicy: RestartPolicy;
  readonly #shutdownTimeoutMs: number;
  readonly #onFinishingSignIn: PersonalDeploymentSupervisorOptions["onFinishingSignIn"];
  readonly #startupTimeoutMs: number;
  readonly #stopProofPollMs: number;
  readonly #stopProofMaxPollMs: number;
  readonly #upgradePostgres: typeof upgradePersonalPostgres;
  readonly #userEnvironment: PersonalUserEnvironmentPort;
  #abort: AbortController | undefined;
  #browser: PersonalLocalBrowserHandle | null = null;
  /** The Deployment whose computer-use bridge this stack holds, while it does. */
  #computerUseSlotId: string | null = null;
  /** Exact cleanup proof for the current Runner lifetime, retained after its slot is removed. */
  #computerUseDrain: ComputerUseWorkerCleanup | undefined;
  /** Prevents a late cleanup result from changing the state of a replacement Runner. */
  #computerUseWorkerEpoch = 0;
  #children = new Map<PersonalRuntimeComponent, RunningChild>();
  /** The startup intent that last completed every required readiness gate. */
  #completedStartupIntentEpoch: number | undefined;
  #desiredRunning = false;
  /**
   * Identifies the newest explicit start-or-stop intent. Crash recovery may
   * update `#desiredRunning`, but it must never cancel a newer manual start.
   */
  #startupIntentEpoch = 0;
  #restartWait: AbortController | undefined;
  readonly #dataReset: PersonalDataReset | undefined;
  /** The conversion stage the Host last reported, to name if it stops. */
  #upgradeStage: string | null = null;
  #oldData: PersonalOldDataState | null = null;
  /** The old data awaiting a fresh start before Erase was planned; undefined while none is. */
  #oldDataBeforeErase: PersonalOldDataState | null | undefined = undefined;
  #configuredManifestLookup: Promise<PersonalDeploymentManifest | null> | undefined;
  #hostLaunch: PersonalHostLaunch | null = null;
  /**
   * Survives the transition to `ready`, so a messaging service that failed on
   * the way up is still reported once the rest of the stack is up.
   */
  #messagingIssue: DesktopPersonalDeploymentIssue | null = null;
  #messagingLaunch: PersonalMessagingLaunch | null = null;
  #messagingProcess: PersonalMessagingProcess | null = null;
  #messagingReadinessAbort: AbortController | undefined;
  #messagingDemandEndpoint: {
    readonly server: HttpServer;
    readonly token: string;
    readonly url: string;
  } | null = null;
  readonly #mutations = new MutationQueue();
  #shutdownRequested = false;
  #startPromise: Promise<DesktopPersonalDeploymentStatus> | undefined;
  #startPromiseIntentEpoch: number | undefined;
  #status = initialStatus();
  #stopPromise: Promise<void> | undefined;
  #runtime: PersonalHostRuntimeRecord | null = null;
  #ownerClaim: PersonalOwnerClaimCapability | null = null;
  readonly #shelf: PersonalHomeShelf | undefined;
  readonly #postgresPrivilege: () => Promise<PostgresPrivilege>;
  readonly #moveHoldsHome: (() => Promise<boolean>) | undefined;
  readonly #onSuperseded: PersonalDeploymentSupervisorOptions["onSuperseded"];
  readonly #supersededPollMs: number;
  readonly #databaseCheckMs: number;
  #supersededWatch: (() => void) | null = null;
  #askSuperseded: (() => void) | null = null;

  constructor(options: PersonalDeploymentSupervisorOptions) {
    this.#extensionOptions = options;
    this.#dataReset = options.dataReset;
    this.#appVersion = options.appVersion ?? null;
    this.#releaseTrack = options.releaseTrack ?? "stable";
    this.#accountIssuer = options.accountIssuer
      ? new URL(String(options.accountIssuer)).origin
      : null;
    this.#extraCertificateAuthorities = options.extraCertificateAuthorities ?? null;
    this.#agentHome = options.agentHome ?? null;
    this.#allocatePort = options.allocatePort ?? allocateLoopbackPort;
    this.#passkeys = options.passkeys === true;
    this.#baseEnvironment = options.baseEnvironment ?? filterUserEnvironment(process.env);
    this.#agentsStoppedSince = options.agentsStoppedSince;
    this.#onContainedBoot = options.onContainedBoot;
    this.#onUncontainedBoot = options.onUncontainedBoot;
    this.#userEnvironment =
      options.userEnvironment ??
      (options.baseEnvironment
        ? new FixedPersonalUserEnvironment(options.baseEnvironment)
        : new NativePersonalUserEnvironment());
    this.#catalog = options.catalog;
    this.#computerName = options.computerName ?? computerName;
    this.#personFullName = options.personFullName ?? personFullName;
    this.#computerUse = options.computerUse;
    this.#credentials = options.credentials;
    this.#files = options.files;
    this.#host = options.host;
    this.#localRuntimes = options.localRuntimes;
    this.#inspectRunnerIdentity = options.inspectRunnerIdentity ?? inspectRunnerIdentity;
    this.#processes = options.processes;
    this.#readRunnerBootReceipt = options.readRunnerBootReceipt;
    this.#postgresPrivilege = options.postgresPrivilege ?? postgresPrivilege;
    this.#portalOrigin = options.portalOrigin ? new URL(String(options.portalOrigin)).origin : null;
    this.#release = options.release ?? (() => readPersonalRuntimeRelease(options.releaseDirectory));
    this.#now = options.now ?? (() => new Date());
    this.#log =
      options.log ?? ((event, fields) => console.info(JSON.stringify({ event, ...fields })));
    this.#onStatus = options.onStatus ?? (() => undefined);
    this.#startupTimeoutMs = boundedDuration(
      options.startupTimeoutMs ?? defaultStartupTimeoutMs,
      "Personal startup timeout",
    );
    this.#shutdownTimeoutMs = boundedDuration(
      options.shutdownTimeoutMs ?? defaultShutdownTimeoutMs,
      "Personal shutdown timeout",
    );
    this.#onFinishingSignIn = options.onFinishingSignIn;
    this.#stopProofPollMs = boundedDuration(
      options.stopProofPollMs ?? 250,
      "Stop proof poll interval",
    );
    this.#stopProofMaxPollMs = Math.max(
      this.#stopProofPollMs,
      boundedDuration(options.stopProofMaxPollMs ?? 5_000, "Stop proof max poll interval"),
    );
    const restartBackoffMs = boundedDuration(
      options.restartBackoffMs ?? defaultRestartBackoffMs,
      "Personal restart backoff",
    );
    const restartPolicyOptions = {
      baseMs: restartBackoffMs,
      maximumAttempts: null,
      maximumMs: Math.max(restartBackoffMs, defaultMaximumRestartBackoffMs),
      resetAfterMs: boundedDuration(
        options.restartResetAfterMs ?? defaultRestartResetAfterMs,
        "Personal restart reset interval",
      ),
    } as const;
    this.#restartPolicy = new RestartPolicy(restartPolicyOptions);
    this.#messagingRestartPolicy = new RestartPolicy(restartPolicyOptions);
    this.#loopbackPorts = options.loopbackPorts ?? new NativePersonalLoopbackPorts();
    this.#upgradePostgres = options.upgradePostgres ?? upgradePersonalPostgres;
    this.#shelf = options.shelf;
    this.#moveHoldsHome = options.moveHoldsHome;
    this.#onSuperseded = options.onSuperseded;
    this.#supersededPollMs = boundedDuration(
      options.supersededPollMs ?? 60_000,
      "Moved-away check interval",
    );
    this.#databaseCheckMs = boundedDuration(
      options.databaseCheckMs ?? 10_000,
      "Database check interval",
    );
  }

  get oldData(): PersonalOldDataState | null {
    return this.#oldData;
  }

  /**
   * Stops this computer's Opensteer and sets it aside. It never starts another: the app relaunches
   * afterwards, with no Opensteer of its own here, and only the person's choice makes one.
   */
  async startFresh(): Promise<DesktopPersonalDeploymentStatus> {
    if (!this.#oldData || !this.#dataReset)
      throw new Error("No old Personal database is awaiting reset.");
    const plan = this.#oldData;
    await this.stop();
    await this.#dataReset.execute(plan);
    this.#oldData = null;
    this.#oldDataBeforeErase = undefined;
    this.#configuredManifestLookup = undefined;
    return this.#status;
  }

  get status(): DesktopPersonalDeploymentStatus {
    return this.#status;
  }

  async checkComputerUseRunnerTarget(
    deploymentId: string,
    runnerId: string,
  ): Promise<ComputerUseRunnerTargetResult> {
    const manifest = await this.#files.load();
    if (!manifest || manifest.deploymentId !== deploymentId || manifest.runnerId !== runnerId) {
      return { local: false, reason: "not-local" };
    }
    const identity = await this.#inspectRunnerIdentity(
      (await this.#files.prepare(manifest)).runnerDataDirectory,
    );
    if (!identity?.enrolled || identity.runnerId !== runnerId) {
      return { local: false, reason: "not-local" };
    }
    return { local: true };
  }

  /**
   * This Mac's main-computer Runner key, for the app here to prove presence with: only for the
   * Opensteer this Mac runs, while it is ready and its Runner is the one enrolled there.
   */
  async mainComputerKey(deploymentId: DeploymentId): Promise<{
    readonly runnerId: RunnerId;
    readonly privateKey: KeyObject;
    readonly origin: string;
  } | null> {
    const runtime = this.#runtime;
    const manifest = await this.#files.load();
    if (!runtime || !manifest || manifest.deploymentId !== deploymentId) return null;
    const directory = (await this.#files.prepare(manifest)).runnerDataDirectory;
    const enrolled = await this.#inspectRunnerIdentity(directory);
    if (!enrolled?.enrolled || enrolled.runnerId !== manifest.runnerId) return null;
    const identity = await readDeviceSigningIdentity(directory).catch(() => null);
    if (!identity || identity.runnerId !== manifest.runnerId) return null;
    return {
      runnerId: identity.runnerId,
      privateKey: identity.privateKey,
      origin: runtime.localOrigin,
    };
  }

  current(): Promise<PersonalHostRuntimeRecord | null> {
    return Promise.resolve(this.#runtime ? structuredClone(this.#runtime) : null);
  }

  /**
   * The identity half of ownership belongs to the resolver — `access: "owner"`
   * already means this Deployment is the live Host this app supervises. What
   * is left here is liveness: a ready stack whose owner claim still matches the
   * running Host.
   */
  ownsHostSession(resolved: Pick<ResolvedConnection, "access">): boolean {
    const runtime = this.#runtime;
    const capability = this.#ownerClaim;
    return Boolean(
      resolved.access === "owner" &&
      this.#status.state === "ready" &&
      runtime &&
      capability &&
      capability.hostInstanceId === runtime.discovery.hostInstanceId &&
      capability.origin === runtime.localOrigin,
    );
  }

  executorAuthorization(runtime: PersonalHostRuntimeRecord): string {
    const capability = this.#ownerClaim;
    if (
      !capability ||
      !this.ownsHostSession({ access: "owner" }) ||
      runtime.discovery.hostInstanceId !== capability.hostInstanceId ||
      runtime.discovery.deploymentId !== capability.manifest.deploymentId ||
      runtime.localOrigin !== capability.origin
    )
      throw new Error("A running supervisor-owned Personal Host is required.");
    return `Bearer ${capability.token}`;
  }

  async recoverOwnerSession(resolved: Pick<ResolvedConnection, "access">): Promise<boolean> {
    const capability = this.#ownerClaim;
    if (!capability || !this.ownsHostSession(resolved)) return false;
    await this.#host.claimOwner(
      capability.origin,
      capability.manifest,
      capability.token,
      AbortSignal.timeout(ownerSessionTimeoutMs),
    );
    return this.#ownerClaim === capability && this.ownsHostSession(resolved);
  }

  /**
   * After the person signed in to their Opensteer account again on this Mac: the Home this app
   * runs reads the window's owner session as signed in moments ago. True only when the session
   * the Home kept is `sessionId` (the window's own); false when this app runs no ready Home for
   * `deploymentId` or the Home answered with another session.
   */
  async markOwnerSessionPresent(deploymentId: string, sessionId: string): Promise<boolean> {
    const capability = this.#ownerClaim;
    if (
      !capability ||
      this.#status.state !== "ready" ||
      capability.manifest.deploymentId !== deploymentId
    )
      return false;
    const kept = await this.#host.claimOwner(
      capability.origin,
      capability.manifest,
      capability.token,
      AbortSignal.timeout(ownerSessionTimeoutMs),
      { present: true },
    );
    return kept === sessionId;
  }

  subscribe(listener: StatusListener): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** `name` is used only when this start creates the Deployment. */
  start(
    input: { readonly name?: string | undefined } = {},
  ): Promise<DesktopPersonalDeploymentStatus> {
    if (this.#startPromise && this.#startPromiseIntentEpoch === this.#startupIntentEpoch)
      return this.#startPromise;
    if (
      this.#status.state === "ready" &&
      this.#desiredRunning &&
      this.#completedStartupIntentEpoch === this.#startupIntentEpoch
    )
      return Promise.resolve(this.#status);
    if (this.#shutdownRequested || this.#stopPromise) {
      return Promise.reject(new Error("Personal deployment is stopping."));
    }
    const startupIntentEpoch = ++this.#startupIntentEpoch;
    this.#completedStartupIntentEpoch = undefined;
    this.#desiredRunning = true;
    this.#abort?.abort(new Error("A newer Personal deployment start replaced this attempt."));
    this.#restartWait?.abort();
    this.#restartPolicy.reset();
    const operation = (async () => {
      try {
        await this.#lookupConfiguredManifest();
      } catch (error) {
        await this.#publishManifestLookupFailure(error, startupIntentEpoch);
        throw error;
      }
      return this.#mutations.run(async () => {
        if (this.#shutdownRequested || this.#startupIntentEpoch !== startupIntentEpoch)
          throw new Error("Personal deployment is stopping.");
        // An older automatic recovery may have given up while this newer
        // manual start waited for the queue. Reassert only this exact intent.
        this.#desiredRunning = true;
        // A manual Retry may have queued behind automatic crash recovery. If
        // recovery completed, it must not tear down the newly healthy stack
        // and launch a duplicate graph; if recovery gave up, this Retry is the
        // newer wish to keep the stack running.
        if (
          this.#status.state === "ready" &&
          this.#completedStartupIntentEpoch === startupIntentEpoch
        )
          return this.#status;
        // A move onto this Mac is adopting (or setting aside a Home it made): only it opens one.
        // Read inside the queue adoption runs in, so no start opens what adoption begins after.
        const moveHoldsHome = await this.#moveHoldsHome?.();
        if (this.#shutdownRequested || this.#startupIntentEpoch !== startupIntentEpoch)
          throw new Error("Personal deployment is stopping.");
        if (moveHoldsHome) {
          this.#desiredRunning = false;
          return this.#status;
        }
        return this.#startOperation(
          false,
          startupIntentEpoch,
          input.name,
          this.#agentsStoppedSince?.() != null,
        );
      });
    })();
    this.#startPromise = operation;
    this.#startPromiseIntentEpoch = startupIntentEpoch;
    void operation.then(
      () => {
        if (this.#startPromise === operation) {
          this.#startPromise = undefined;
          this.#startPromiseIntentEpoch = undefined;
        }
      },
      () => {
        if (this.#startPromise === operation) {
          this.#startPromise = undefined;
          this.#startPromiseIntentEpoch = undefined;
        }
      },
    );
    return operation;
  }

  /** Restart only a deployment the user already chose on an earlier launch. */
  async resumeIfConfigured(): Promise<DesktopPersonalDeploymentStatus> {
    const observedStartupIntentEpoch = this.#startupIntentEpoch;
    let existing: PersonalDeploymentManifest | null;
    try {
      existing = await this.#lookupConfiguredManifest();
    } catch (error) {
      await this.#publishManifestLookupFailure(error, observedStartupIntentEpoch);
      throw error;
    }
    if (
      this.#startupIntentEpoch !== observedStartupIntentEpoch ||
      existing === null ||
      this.#shutdownRequested
    )
      return this.#status;
    return this.start();
  }

  quiesce(): void {
    this.#supersededWatch?.();
    this.#supersededWatch = null;
    this.#shutdownRequested = true;
    this.#startupIntentEpoch += 1;
    this.#desiredRunning = false;
    this.#restartWait?.abort();
    this.#abort?.abort(new Error("Personal deployment is stopping."));
    // A messaging readiness poll can be the only thing the mutation queue is
    // waiting on, and it belongs to no start attempt once messaging restarts on
    // its own. Ending it here is what keeps shutdown prompt.
    this.#messagingReadinessAbort?.abort(new Error("Personal deployment is stopping."));
  }

  stop(signal?: AbortSignal): Promise<void> {
    if (this.#stopPromise) return this.#stopPromise;
    this.quiesce();
    const force = () => {
      const browser = this.#browser;
      if (browser)
        void browser
          .stop(signal)
          .catch((error: unknown) =>
            logShutdownError(this.#log, "browser", "deadline-close", error),
          );
      for (const [component, running] of this.#children) {
        running.expectedExit = true;
        void running.child
          .terminate("force")
          .catch((error: unknown) => logShutdownError(this.#log, component, "force", error));
      }
    };
    signal?.addEventListener("abort", force, { once: true });
    if (signal?.aborted) force();
    const operation = this.#mutations.run(() => this.#stopDeployment(signal));
    void operation
      .finally(() => signal?.removeEventListener("abort", force))
      .catch(() => undefined);
    this.#stopPromise = operation;
    void operation.then(
      () => {
        if (this.#stopPromise === operation) this.#stopPromise = undefined;
      },
      () => {
        if (this.#stopPromise === operation) this.#stopPromise = undefined;
      },
    );
    return operation;
  }

  /**
   * Stops this Mac's Opensteer the way quitting does — Runner, browser, Host and database in
   * the same order, so running work settles exactly as on a quit — but leaves the supervisor
   * able to `start` it again. What Sign out on the main computer does: nothing is deleted.
   */
  park(signal?: AbortSignal): Promise<void> {
    if (this.#shutdownRequested) return this.stop(signal);
    this.#startupIntentEpoch += 1;
    this.#desiredRunning = false;
    this.#restartWait?.abort();
    this.#abort?.abort(new Error("Personal deployment is stopping."));
    this.#messagingReadinessAbort?.abort(new Error("Personal deployment is stopping."));
    return this.#mutations.run(async () => {
      if (this.#children.size === 0 && !this.#browser && this.#status.state === "stopped") return;
      await this.#stopDeployment(signal);
    });
  }

  async #stopDeployment(signal?: AbortSignal): Promise<void> {
    this.#setStatus({ issue: null, state: "stopping", step: null });
    try {
      await this.#stopChildren(signal);
      this.#setStatus({
        components: stoppedComponents(this.#status.components),
        issue: null,
        state: "stopped",
        step: null,
      });
    } catch (error) {
      this.#setFailure(
        issue("shutdown-incomplete", "desktop", safeErrorDetail(error), "open-diagnostics"),
      );
      throw error;
    } finally {
      if (this.#computerUseDrain) this.#reconcileComputerUseDrain(this.#computerUseDrain);
    }
  }

  /**
   * Plans erasing this Mac's own Opensteer so `startFresh` carries it out, whether or not it
   * needs repair: what a different account signing in on this Mac is offered.
   */
  async planErase(): Promise<PersonalOldDataState> {
    if (!this.#dataReset) throw new Error("Erasing this Mac's Opensteer isn't available.");
    const manifest = await this.#lookupConfiguredManifest().catch(() => null);
    const deploymentId = manifest?.deploymentId ?? this.#status.deploymentId;
    if (!deploymentId) throw new Error("This Mac has no Opensteer to erase.");
    const plan = await this.#dataReset.plan(deploymentId);
    if (this.#oldDataBeforeErase === undefined) this.#oldDataBeforeErase = this.#oldData;
    this.#oldData = plan;
    return plan;
  }

  /** Erase was not carried out: what needed a fresh start before it was planned stands again. */
  dropErasePlan(): void {
    if (this.#oldDataBeforeErase === undefined) return;
    this.#oldData = this.#oldDataBeforeErase;
    this.#oldDataBeforeErase = undefined;
  }

  /**
   * Brings over what travels ahead of a move onto this Mac, with `deployment-transfer receive`: the
   * Home's own files into `arrivedPath`, and Agent home beside its place, where the main Runner takes
   * it from after `adopt`. Touches no Home on this Mac. It runs for as long as one command may and
   * goes on where it stopped the next time.
   */
  async receiveArriving(
    offer: TransferCopyOffer,
    arrivedPath: string,
    signal: AbortSignal,
  ): Promise<"done" | "again" | "ended" | "full" | "away"> {
    if (!this.#shelf) throw new Error("Moving Opensteer to this Mac isn't available.");
    const release = await this.#release();
    try {
      const result = await this.#processes.run(
        {
          arguments: [
            path.join(release.directory, "services", "deployment-transfer.mjs"),
            "receive",
            "--into",
            arrivedPath,
            "--agent-home",
            this.#shelf.agentHome,
          ],
          component: "host",
          cwd: release.directory,
          environment: desktopNodeTrust({}),
          executable: release.entrypoints.node,
          stdin: JSON.stringify(offer),
        },
        { signal, timeoutMs: oneCommandMs },
      );
      if (result.code === 0) return "done";
      if (result.code === copiesEndedExitCode) return "ended";
      if (result.code === diskFullExitCode) return "full";
      if (result.code === agentHomeAwayExitCode) return "away";
      throw new Error(
        `Opensteer's files couldn't be brought to this Mac: ${safeErrorDetail(
          result.stderr || `exit ${result.code ?? result.signal}`,
        )}`,
      );
    } catch (error) {
      if (error instanceof PersonalProcessTimeoutError) return "again";
      throw error;
    }
  }

  /** Removes the Agent home that this archive's files brought beside the one here, and only that. */
  async forgetArriving(archiveId: string): Promise<void> {
    if (this.#shelf) await removeArrival(this.#shelf.agentHome, archiveId);
  }

  /**
   * Makes this Mac's own Opensteer from an archive the account handed over, with
   * `deployment-transfer adopt`, and leaves its Host unstarted: `start` starts it, and that Host
   * completes the move at the account by itself. Whatever Home this Mac kept is set aside first,
   * never deleted (`PersonalHomeShelf`). Repeating it for the same attempt starts the adoption
   * over on an empty Home. The new Home is made with `input.hostInstanceId`, and with this Mac's
   * device Runner (its id, environment and identity) when that Runner becomes the main one.
   * With `input.kept` there is no archive: it is made from a copy of that Home, kept here since it
   * moved away, and waits for the person's Resume like any restored one.
   */
  adopt(input: PersonalAdoption): Promise<void> {
    const shelf = this.#shelf;
    if (!shelf) return Promise.reject(new Error("Moving Opensteer to this Mac isn't available."));
    this.#startupIntentEpoch += 1;
    this.#desiredRunning = false;
    this.#restartWait?.abort();
    this.#abort?.abort(new Error("Personal deployment is stopping."));
    this.#messagingReadinessAbort?.abort(new Error("Personal deployment is stopping."));
    return this.#mutations.run(async () => {
      if (this.#shutdownRequested) throw new Error("Personal deployment is stopping.");
      const abort = new AbortController();
      this.#abort = abort;
      try {
        this.assertLocalStartAllowed();
        if (this.#children.size || this.#browser) await this.#stopChildren();
        const release = await this.#release();
        const { kept } = input;
        if (kept)
          await shelf.copyKept(
            { deploymentId: input.deploymentId, hostInstanceId: kept },
            input.hostInstanceId,
          );
        else await shelf.clearForAdoption(input.deploymentId, input.hostInstanceId);
        this.#configuredManifestLookup = undefined;
        let manifest = kept
          ? await this.#loadOrCreateManifest(release)
          : await this.#createAdoptedManifest(release, input);
        if (manifest.release.postgresMajor !== release.identity.postgresMajor)
          throw new Error("The Opensteer kept on this Mac needs an older version of the app.");
        this.#setStatus({
          components: componentsWithVersions(release),
          deploymentId: manifest.deploymentId,
          environmentId: manifest.environmentId,
          issue: null,
          name: manifest.name,
          state: "starting",
          step: "preparing-database",
        });
        const paths = await this.#files.prepare(manifest);
        if (input.runner) await copyRunnerIdentity(input.runner.identityDirectory, paths);
        const secrets = await this.#credentials.ensure(manifest, paths);
        manifest = await this.#advanceManifest(manifest, {
          hostKeyFingerprint: secrets.hostKeyFingerprint,
        });
        manifest = await this.#ensureDatabaseInitialized(
          release,
          manifest,
          paths,
          secrets,
          abort.signal,
        );
        try {
          await this.#startPostgres(release, manifest, paths, abort.signal);
          const keyOut = path.join(paths.temporaryDirectory, "adopted-credential-key");
          await rm(keyOut, { force: true });
          try {
            const result = await this.#processes.run(
              (kept ? reclaimSpec : adoptSpec)(
                hostSpec(
                  release,
                  manifest,
                  paths,
                  secrets,
                  randomBytes(32).toString("base64url"),
                  this.#accountIssuer,
                  this.#portalOrigin,
                  this.#passkeys,
                  null,
                  null,
                  this.#extraCertificateAuthorities,
                  this.#agentHome,
                ),
                release,
                input,
                keyOut,
              ),
              { signal: abort.signal, timeoutMs: oneCommandMs },
            );
            if (result.code === adoptNeedsUpdateExitCode)
              throw new PersonalAdoptionNeedsUpdateError(safeErrorDetail(result.stderr));
            if (result.code === adoptArchiveRefusedExitCode)
              throw new PersonalAdoptionArchiveRefusedError(safeErrorDetail(result.stderr));
            if (result.code !== 0)
              throw new Error(
                `Opensteer couldn't be adopted on this Mac: ${safeErrorDetail(
                  result.stderr || `exit ${result.code ?? result.signal}`,
                )}`,
              );
            if (!kept) {
              const key = (await readFile(keyOut, "utf8")).trim();
              if (!key) throw new Error("The adopted archive did not provide a credential key.");
              if (!this.#credentials.adoptCredentialKey)
                throw new Error("This Mac can't keep the moved Host credential key.");
              await this.#credentials.adoptCredentialKey(manifest, paths, key);
            }
          } finally {
            await rm(keyOut, { force: true }).catch(() => undefined);
          }
          manifest = await this.#advanceManifest(manifest, { ownerInitialized: true });
        } finally {
          await this.#stopChildren().catch(() => undefined);
        }
        this.#setStatus({
          components: stoppedComponents(this.#status.components),
          issue: null,
          state: "stopped",
          step: null,
        });
      } catch (error) {
        await this.#stopChildren().catch(() => undefined);
        this.#setStatus({ issue: null, state: "stopped", step: null });
        throw error;
      } finally {
        if (this.#abort === abort) this.#abort = undefined;
      }
    });
  }

  /** Reading the cloud Home is safe after a move. Running anything here still needs a clean stop. */
  assertLocalStartAllowed(deploymentId?: string): void {
    if (this.#unconfirmedMove && (!deploymentId || this.#unconfirmedMove === deploymentId))
      throw new PersonalRunnerContainmentError(
        `${hostedStopProblem} Restart Opensteer to run tasks here.`,
      );
  }

  /**
   * Opensteer moved to another computer: this Mac's own Home stops the way quitting stops it and
   * is set aside, never started again. Repeating it is harmless.
   */
  retireMoved(home: { readonly deploymentId: string; readonly hostInstanceId: string }) {
    const shelf = this.#shelf;
    if (!shelf) return Promise.reject(new Error("Moving Opensteer isn't available."));
    this.#supersededWatch?.();
    this.#supersededWatch = null;
    this.#startupIntentEpoch += 1;
    this.#desiredRunning = false;
    this.#restartWait?.abort();
    this.#abort?.abort(new Error("Personal deployment is stopping."));
    return this.#mutations.run(async () => {
      const current = await shelf.current();
      if (current && current.hostInstanceId !== home.hostInstanceId) return;
      try {
        await this.#stopChildren();
      } catch (error) {
        // The old Home must be down. Only uncertainty about work left by its exited Runner
        // can wait for the next launch. Keep its identity, but block local starts.
        if (
          !this.#runnerShutdownUnconfirmed ||
          this.#children.size ||
          this.#browser ||
          !(error instanceof AggregateError) ||
          !error.errors.every((cause) => cause instanceof PersonalRunnerContainmentError)
        )
          throw error;
        this.#unconfirmedMove = home.deploymentId;
      }
      // Its entry here names this computer's loopback address, and the account's list never replaces
      // an entry this computer made. Gone first: this Mac goes on as a device of the entry it finds.
      // The list may change in between, and the removal then does nothing: look again.
      for (;;) {
        const { deployments, revision } = await this.#catalog.load();
        const kept = deployments.some(
          ({ authority: { document } }) =>
            document.deploymentId === home.deploymentId &&
            document.hostInstanceId === home.hostInstanceId,
        );
        if (!kept) break;
        await this.#catalog.remove(home.deploymentId, revision);
      }
      await shelf.setAsideMoved(home);
      this.#configuredManifestLookup = undefined;
      this.#setStatus({
        components: stoppedComponents(this.#status.components),
        deploymentId: null,
        environmentId: null,
        issue: null,
        state: "stopped",
        step: null,
      });
    });
  }

  /**
   * Stops the Home adopted as `hostInstanceId` and keeps it aside, never deleted, when the move
   * ended without it, and puts back whatever adopting set aside. Any other Home is left as it is.
   */
  parkAdopted(hostInstanceId: string, kept = false): Promise<void> {
    const shelf = this.#shelf;
    if (!shelf) return Promise.reject(new Error("Moving Opensteer isn't available."));
    const observedStartupIntentEpoch = this.#startupIntentEpoch;
    return this.#mutations.run(async () => {
      const current = await shelf.current();
      const adopted = current?.hostInstanceId === hostInstanceId;
      if (adopted) {
        this.#supersededWatch?.();
        this.#supersededWatch = null;
        // Cancel a start that predates this request without invalidating a
        // newer start which was explicitly requested while this waited.
        if (this.#startupIntentEpoch === observedStartupIntentEpoch) this.#startupIntentEpoch += 1;
        this.#desiredRunning = false;
        await this.#stopChildren();
      }
      await shelf.parkAdopted(hostInstanceId, { agentHomeStays: kept });
      this.#configuredManifestLookup = undefined;
      // Any other Home that runs here (one put back earlier, before a crash) runs on.
      if (adopted || this.#children.size === 0)
        this.#setStatus({
          components: stoppedComponents(this.#status.components),
          deploymentId: null,
          environmentId: null,
          issue: null,
          state: "stopped",
          step: null,
        });
    });
  }

  /** What the running Host made as `hostInstanceId` says; `down` when it isn't the one running. */
  async hostState(hostInstanceId: string): Promise<"running" | "superseded" | "down"> {
    const runtime = this.#runtime;
    if (!runtime || runtime.discovery.hostInstanceId !== hostInstanceId) return "down";
    const answer = await this.#host.superseded?.(
      runtime.localOrigin,
      runtime.discovery.deploymentId,
      AbortSignal.timeout(10_000),
    );
    return answer === true ? "superseded" : answer === false ? "running" : "down";
  }

  async #createAdoptedManifest(
    release: VerifiedPersonalRuntimeRelease,
    input: PersonalAdoption,
  ): Promise<PersonalDeploymentManifest> {
    const firstPort = await this.#allocatePort();
    let secondPort = await this.#allocatePort();
    for (let attempt = 0; secondPort === firstPort && attempt < 5; attempt += 1)
      secondPort = await this.#allocatePort();
    if (secondPort === firstPort) throw new Error("Could not allocate distinct private ports.");
    const now = this.#now().toISOString();
    const manifest = await this.#files.create({
      createdAt: now,
      databaseInitialized: false,
      deploymentId: DeploymentIdSchema.parse(input.deploymentId),
      environmentId: input.runner
        ? EnvironmentIdSchema.parse(input.runner.environmentId)
        : createId("environment"),
      hostInstanceId: HostInstanceIdSchema.parse(input.hostInstanceId),
      hostKeyFingerprint: null,
      hostPort: firstPort,
      name: input.name.trim() || (await this.#computerName()),
      ownerInitialized: false,
      postgresPort: secondPort,
      release: release.identity,
      runnerId: input.runner ? RunnerIdSchema.parse(input.runner.runnerId) : createId("runner"),
      schemaVersion: 3,
      setupIntentId: globalThis.crypto.randomUUID(),
      updatedAt: now,
    });
    if (manifest.hostInstanceId !== input.hostInstanceId)
      throw new Error("This Mac already keeps another Opensteer.");
    return manifest;
  }

  /** Asks the ready Host whether Opensteer moved to another computer: now and then, and when it says so. */
  #watchSuperseded(manifest: PersonalDeploymentManifest): void {
    this.#supersededWatch?.();
    this.#supersededWatch = null;
    const onSuperseded = this.#onSuperseded;
    const ask = this.#host.superseded?.bind(this.#host);
    if (!onSuperseded || !ask || !this.#shelf) return;
    const home = { deploymentId: manifest.deploymentId, hostInstanceId: manifest.hostInstanceId };
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      const runtime = this.#runtime;
      if (stopped) return;
      clearTimeout(timer);
      if (runtime && runtime.discovery.hostInstanceId === home.hostInstanceId) {
        const superseded = await ask(
          runtime.localOrigin,
          home.deploymentId,
          AbortSignal.timeout(10_000),
        ).catch(() => null);
        if (stopped) return;
        if (superseded === true) {
          stopped = true;
          this.#supersededWatch = null;
          onSuperseded(home);
          return;
        }
      }
      clearTimeout(timer);
      timer = setTimeout(() => void tick(), this.#supersededPollMs);
      timer.unref?.();
    };
    this.#askSuperseded = () => void tick();
    this.#supersededWatch = () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
    void tick();
  }

  async #startOperation(
    recovery: boolean,
    startupIntentEpoch: number,
    name?: string | undefined,
    requireContainedRunnerBoot = false,
  ): Promise<DesktopPersonalDeploymentStatus> {
    const intentIsCurrent = () =>
      !this.#shutdownRequested &&
      this.#desiredRunning &&
      this.#startupIntentEpoch === startupIntentEpoch;
    if (!intentIsCurrent()) return this.#status;
    this.#completedStartupIntentEpoch = undefined;
    this.#abort?.abort(new Error("A newer Personal deployment start replaced this attempt."));
    const abort = new AbortController();
    this.#abort = abort;
    const previous = this.#computerUseDrain;
    try {
      this.assertLocalStartAllowed();
      // Never dismantle a running Home while its Runner is changing mode.
      // A cleanly parked Home can prepare its independent services immediately.
      if (
        previous &&
        (previous.nonBridgeConfirmed !== true || this.#children.size || this.#browser)
      ) {
        await previous.waitForConfirmation(abort.signal, this.#startupTimeoutMs);
        if (!intentIsCurrent()) throw new Error("Personal deployment is stopping.");
      }
      this.#setStatus({
        issue: recovery ? this.#status.issue : null,
        state: recovery ? "degraded" : "starting",
        step: "checking-computer",
      });
      if (this.#children.size || this.#browser) await this.#stopChildren(undefined, "restart");
      const release = await this.#release();
      // Read every start: an earlier attempt may have advanced the manifest.
      let manifest = await this.#loadOrCreateManifest(release, name);
      const releaseChanged = JSON.stringify(manifest.release) !== JSON.stringify(release.identity);
      const majorUpgrade =
        releaseChanged &&
        manifest.release.postgresMajor !== release.identity.postgresMajor &&
        isSupportedPostgresMajorUpgrade(
          manifest.release.postgresMajor,
          release.identity.postgresMajor,
        );
      if (releaseChanged) {
        this.#assertCompatibleTransition(manifest, release);
      }
      if (releaseChanged && !majorUpgrade) {
        manifest = await this.#reconcileCompatibleRelease(manifest, release);
      }
      this.#setStatus({
        components: componentsWithVersions(release),
        deploymentId: manifest.deploymentId,
        environmentId: manifest.environmentId,
        name: manifest.name,
      });
      await this.#loopbackPorts.assertAvailable(manifest.postgresPort, "postgresql");
      await this.#loopbackPorts.assertAvailable(manifest.hostPort, "host");
      const paths = await this.#files.prepare(manifest);
      const secrets = await this.#credentials.ensure(manifest, paths);
      if (majorUpgrade) {
        manifest = await this.#upgradePostgresMajorRelease(
          manifest,
          release,
          paths,
          secrets,
          abort.signal,
        );
      } else {
        await finalizeInterruptedPostgresUpgrade(paths.rootDirectory);
      }
      if (manifest.hostKeyFingerprint === null) {
        manifest = await this.#advanceManifest(manifest, {
          hostKeyFingerprint: secrets.hostKeyFingerprint,
        });
      }
      if (manifest.hostKeyFingerprint !== secrets.hostKeyFingerprint) {
        throw new PersonalHostAuthorityMismatchError(
          "Personal Host signing key changed after its authority was recorded.",
        );
      }
      await this.#startStack(
        release,
        manifest,
        paths,
        secrets,
        abort.signal,
        intentIsCurrent,
        requireContainedRunnerBoot,
      );
      throwIfAborted(abort.signal, "Personal setup was cancelled.");
      this.#assertCompleteStack();
      if (recovery) this.#restartPolicy.markStarted();
      else this.#restartPolicy.reset();
      await this.#markPersonalStateConverted(manifest);
      throwIfAborted(abort.signal, "Personal setup was cancelled.");
      if (!intentIsCurrent()) return this.#status;
      this.#assertCompleteStack();
      this.#completedStartupIntentEpoch = startupIntentEpoch;
      this.#setStatus({ issue: this.#messagingIssue, state: "ready", step: "ready" });
      this.#watchSuperseded(manifest);
      return this.#status;
    } catch (error) {
      if (!intentIsCurrent()) {
        if (previous && !recovery)
          throw new Error("Personal deployment is stopping.", { cause: error });
        return this.#status;
      }
      if (error instanceof ComputerUseCleanupError) {
        // Keep the independent Host and database alive. An unsuccessful wait
        // never counts as a receipt or enters the normal crash/restart loop.
        this.#reportWorkerWait(safeErrorDetail(error));
        throw error;
      }
      if (error instanceof PersonalRunnerContainmentError) {
        this.#completedStartupIntentEpoch = undefined;
        await this.#stopChildren().catch(() => undefined);
        if (!intentIsCurrent()) return this.#status;
        this.#setStatus({
          components: componentState(this.#status.components, "runner", "failed"),
          issue: issue("runner-unavailable", "runner", safeErrorDetail(error), "restart-opensteer"),
          state: "degraded",
          step: null,
        });
        throw error;
      }
      if (this.#status.state === "ready" && !permanentStartFailure(error)) {
        // An unfinished startup tail needs a full restart, including agent home and placement.
        this.#completedStartupIntentEpoch = undefined;
        this.#hostLaunch = null;
        if (recovery) throw error;
        const failure = classifyFailure(error, this.#status.step);
        const component =
          failure.issue.component === "desktop" ? "runner" : failure.issue.component;
        this.#setStatus({
          components: componentState(this.#status.components, component, "degraded"),
          issue: failure.issue,
          state: "degraded",
          step: null,
        });
        void this.#mutations
          .run(() => this.#recoverAfterCrash(component, safeErrorDetail(error), startupIntentEpoch))
          .catch(() => undefined);
        throw error;
      }
      await this.#stopChildren().catch(() => undefined);
      if (!intentIsCurrent()) return this.#status;
      await this.#planOldData(error, intentIsCurrent);
      if (!intentIsCurrent()) return this.#status;
      const permanent = permanentStartFailure(error);
      if (permanent) this.#desiredRunning = false;
      // Crash recovery reports a failure that can pass with its next restart.
      if (recovery && !permanent) throw error;
      const failure = classifyFailure(error, this.#status.step);
      this.#setFailure(failure.issue, failure.state);
      throw error;
    } finally {
      if (this.#abort === abort) this.#abort = undefined;
    }
  }

  /**
   * The first lookup is shared by automatic resume and explicit first-run
   * setup. Until it resolves the renderer sees `checking`, so a stale catalog
   * selection can never open a Personal Host that is not running yet. A failed
   * lookup is forgotten, so the next start reads again.
   */
  #lookupConfiguredManifest(): Promise<PersonalDeploymentManifest | null> {
    if (this.#configuredManifestLookup) return this.#configuredManifestLookup;
    const observedStartupIntentEpoch = this.#startupIntentEpoch;
    const lookup = (async () => {
      // A reset a quit interrupted is finished first; it leaves nothing to start.
      const pending = await this.#dataReset?.pending();
      if (pending) await this.#dataReset!.execute(pending);
      return this.#files.load();
    })().then(
      async (manifest) => {
        // Read before the status settles, so the offer to set up names this Mac.
        const name = manifest?.name ?? (await this.#computerName());
        if (this.#shutdownRequested || this.#startupIntentEpoch !== observedStartupIntentEpoch)
          return manifest;
        if (manifest) {
          this.#setStatus({
            deploymentId: manifest.deploymentId,
            environmentId: manifest.environmentId,
            issue: null,
            name,
            state: "checking",
            step: "checking-computer",
          });
        } else if (!this.#desiredRunning) {
          this.#setStatus({
            deploymentId: null,
            environmentId: null,
            issue: null,
            name,
            state: "stopped",
            step: null,
          });
        }
        return manifest;
      },
      (error: unknown) => {
        if (this.#configuredManifestLookup === lookup) this.#configuredManifestLookup = undefined;
        throw error;
      },
    );
    this.#configuredManifestLookup = lookup;
    return lookup;
  }

  async #publishManifestLookupFailure(error: unknown, startupIntentEpoch: number): Promise<void> {
    const intentIsCurrent = () =>
      !this.#shutdownRequested && this.#startupIntentEpoch === startupIntentEpoch;
    if (!intentIsCurrent()) return;
    if (error instanceof PersonalOldDatabaseError) {
      this.#desiredRunning = false;
      await this.#planOldData(error, intentIsCurrent);
      if (!intentIsCurrent()) return;
      const failure = classifyFailure(error, this.#status.step);
      this.#setFailure(failure.issue, failure.state);
      return;
    }
    this.#setFailure(
      issue("directory-invalid", "desktop", safeErrorDetail(error), "restore-permissions"),
    );
  }

  async #planOldData(error: unknown, publish = () => true): Promise<void> {
    if (
      !(error instanceof PersonalOldDatabaseError || error instanceof PersonalConversionError) ||
      !this.#dataReset
    )
      return;
    const deploymentId =
      (error instanceof PersonalOldDatabaseError ? error.deploymentId : undefined) ??
      this.#status.deploymentId;
    if (!deploymentId) return;
    const oldData = await this.#dataReset.plan(deploymentId);
    if (!publish()) return;
    this.#oldData = oldData;
    this.#setStatus({ deploymentId });
  }

  async #startStack(
    release: VerifiedPersonalRuntimeRelease,
    manifestInput: PersonalDeploymentManifest,
    paths: PersonalDeploymentPreparedPaths,
    secrets: PersonalDeploymentSecrets,
    signal: AbortSignal,
    intentIsCurrent: () => boolean,
    requireContainedRunnerBoot: boolean,
  ): Promise<void> {
    const assertStartupCurrent = () => {
      throwIfAborted(signal, "Personal setup was cancelled.");
      if (!intentIsCurrent()) throw new Error("Personal startup was superseded.");
    };
    const started = performance.now();
    const browserStart = this.#startupStep("browser-runtime", async () => {
      try {
        const browser = await this.#localRuntimes.startBrowser({
          deploymentId: manifestInput.deploymentId,
          paths,
          runtimeId: "desktop-browser",
        });
        this.#browser = browser;
        return browser;
      } catch (error) {
        throw new PersonalBrowserUnavailableError(safeErrorDetail(error), { cause: error });
      }
    });
    const environmentStart = this.#startupStep("user-environment", () =>
      this.#userEnvironment.refresh
        ? this.#userEnvironment.refresh()
        : this.#userEnvironment.resolve(),
    );
    const startComputerUse = () =>
      this.#startupStep("computer-use", async () => {
        this.#computerUseSlotId = manifestInput.deploymentId;
        return (
          (await this.#computerUse
            ?.startForSlot(manifestInput.deploymentId, {
              deploymentId: manifestInput.deploymentId,
              hostInstanceId: manifestInput.hostInstanceId,
              runnerId: manifestInput.runnerId,
            })
            .catch((error: unknown) => {
              if (error instanceof ComputerUseCleanupError) throw error;
              return null;
            })) ?? null
        );
      });
    // Keep ordinary startup parallel. Only a replacement bridge depends on
    // the previous worker. Do not put that wait in the allSettled teardown.
    const cleanup = this.#computerUseDrain;
    const computerUseStart = cleanup ? undefined : startComputerUse();
    // Observe failures immediately, and retain ownership until every acquired handle can be stopped.
    const independentStarts = Promise.allSettled([
      browserStart,
      environmentStart,
      computerUseStart,
    ]);
    try {
      this.#ownerClaim = null;
      this.#messagingIssue = null;
      let manifest = manifestInput;
      this.#setStatus({
        components: componentState(
          componentState(this.#status.components, "postgresql", "starting"),
          "browser",
          "starting",
        ),
        step: "preparing-database",
      });
      manifest = await this.#startupStep("database", () =>
        this.#ensureDatabaseInitialized(release, manifest, paths, secrets, signal),
      );
      // Database inspection and initialization suspend. A Park or newer Start
      // must be able to cancel this lifetime before it creates any process.
      assertStartupCurrent();
      await this.#startupStep("postgresql", () =>
        this.#startPostgres(release, manifest, paths, signal),
      );
      this.#setStatus({
        components: componentState(this.#status.components, "postgresql", "ready"),
        step: "starting-host",
      });

      const launchedHost = await this.#startupStep("host", () =>
        this.#launchHost(release, manifest, paths, secrets, signal),
      );
      const { bootstrap, origin, verifiedHost } = launchedHost;
      manifest = launchedHost.manifest;
      this.#hostLaunch = { manifest, paths, release, secrets };

      await this.#catalog.upsertAndSelect(
        deploymentConnectionFromVerifiedEndpoints({
          endpoints: [verifiedHost],
          kind: "personal",
          name: manifest.name,
          source: { kind: "manual" },
        }),
      );
      throwIfAborted(signal, "Personal setup was cancelled.");
      const publishReady = (step: DesktopPersonalDeploymentStep) => {
        throwIfAborted(signal, "Personal setup was cancelled.");
        if (!intentIsCurrent()) throw new Error("Personal startup was superseded.");
        this.#setStatus({ issue: null, state: "ready", step });
        this.#log("desktop.startup.step.finished", {
          step: "ready",
          elapsedMs: performance.now() - started,
        });
      };
      // The Host knows this Mac as its main computer only once the Runner has
      // enrolled; before that, setup stays on screen until the Runner connects.
      const enrolled =
        (await this.#inspectRunnerIdentity(paths.runnerDataDirectory))?.enrolled === true;
      this.#assertExpectedStack("host");
      // Ordinary startup keeps its long-standing early-ready behavior. A
      // containment-gated recovery cannot publish ready until its replacement
      // Runner has supplied a positive boot proof below.
      if (
        !cleanup &&
        enrolled &&
        !requireContainedRunnerBoot &&
        this.#agentsStoppedSince?.() == null
      )
        publishReady("connecting-computer");

      const browser = await browserStart;
      this.#setStatus({
        components: componentState(this.#status.components, "runner", "starting"),
        step: "starting-local-agents",
      });
      const userEnvironment = await environmentStart;
      if (cleanup) {
        assertStartupCurrent();
        if (cleanup.confirmed === undefined)
          this.#reportWorkerWait(
            "Waiting for the previous computer-use session to close before starting local agents.",
          );
        await cleanup.waitForConfirmation(signal, this.#startupTimeoutMs);
        assertStartupCurrent();
        this.#assertExpectedStack("host");
        if (this.#computerUseDrain === cleanup) this.#computerUseDrain = undefined;
        this.#setStatus({
          components: componentState(this.#status.components, "runner", "starting"),
          issue: null,
          state: "starting",
          step: "starting-local-agents",
        });
      }
      const computerUse = await (computerUseStart ?? startComputerUse());
      assertStartupCurrent();
      this.#runnerSpec = runnerSpec(
        release,
        manifest,
        paths,
        bootstrap.runnerEnrollmentToken,
        this.#appVersion
          ? { ...userEnvironment, OPENSTEER_APP_VERSION: this.#appVersion }
          : userEnvironment,
        {
          bridgeToken: browser.bridgeToken,
          runtimeId: browser.runtimeId,
          signIn: browser.signIn,
          personFill: browser.personFill,
          url: browser.url,
        },
        computerUse,
      );
      // A new Home needs an Agent home before it is ready, and a Runner that cannot prepare one
      // leaves it at that: once the Host waits for it and the Runner has said so, no time helps.
      const agentHome = Promise.withResolvers<never>();
      agentHome.promise.catch(() => undefined);
      let agentHomePending = false;
      let agentHomeGivenUp = false;
      const assertAgentHomePossible = () => {
        if (agentHomePending && agentHomeGivenUp) agentHome.reject(new Error(agentHomeImpossible));
      };
      const runner = this.#spawn(this.#runnerSpec, (line) => {
        if (!givesUpAgentHome(line)) return;
        agentHomeGivenUp = true;
        assertAgentHomePossible();
      });
      const stoppedMode = runner.runnerStoppedMode;
      const runnerRequiresContainment = requireContainedRunnerBoot || stoppedMode != null;
      const runnerBoot = runner.runnerReceipt
        ? waitForRunnerBootForChild(
            runner,
            AbortSignal.any([signal, AbortSignal.timeout(this.#startupTimeoutMs)]),
            this.#readRunnerBootReceipt,
          )
        : undefined;
      if (runnerBoot) {
        void runnerBoot.then(
          (contained) => {
            runner.runnerBootContained = contained;
            if (contained) {
              if (this.#children.get("runner") !== runner) return;
            }
            if (
              stoppedMode !== null &&
              stoppedMode !== undefined &&
              (contained || !runner.expectedExit)
            ) {
              if (contained) this.#onContainedBoot?.(stoppedMode);
              else this.#onUncontainedBoot?.(stoppedMode);
            }
          },
          () => {
            if (stoppedMode !== null && stoppedMode !== undefined && !runner.expectedExit)
              this.#onUncontainedBoot?.(stoppedMode);
          },
        );
      }
      // Whether this Runner proved its earlier boots contained. Its end and its silence are no
      // proof; the end of another service is that service's failure, and ends the start.
      const bootProof = (proof: Promise<boolean>) =>
        this.#waitFor({
          ask: () => proof,
          component: "runner",
          late: () => tookTooLong("runner"),
          signal,
        }).catch((error: unknown) => {
          if (signal.aborted || !this.#children.has("host") || !this.#children.has("postgresql"))
            throw error;
          return false;
        });
      if (runnerRequiresContainment && runnerBoot) {
        const contained = await bootProof(runnerBoot);
        runner.runnerBootContained = contained;
        if (!contained) throw new PersonalRunnerContainmentError();
      }
      await this.#startupStep("runner", () =>
        this.#waitFor({
          ask: (waiting) =>
            Promise.race([
              this.#host.waitForRunner(
                origin,
                manifest.deploymentId,
                manifest.environmentId as EnvironmentId,
                manifest.runnerId,
                waiting,
                (pending) => {
                  agentHomePending = pending === "agent-home";
                  assertAgentHomePossible();
                },
              ),
              agentHome.promise,
            ]),
          component: "runner",
          late: () => (agentHomePending ? agentHomeUnfinished : tookTooLong("runner")),
          signal,
        }),
      );
      // Ordinary mode may publish UI readiness before this receipt, but the
      // lifecycle operation itself must not finish until Host-only recovery
      // knows whether this Runner actually contained earlier boots.
      if (runnerBoot && !runnerRequiresContainment)
        runner.runnerBootContained = await bootProof(runnerBoot);
      runner.runnerReady = true;
      if (!cleanup && enrolled && !runnerRequiresContainment)
        this.#setStatus({ step: "preparing-agent-home" });
      else publishReady("preparing-agent-home");
      // Run agent-home and browser-placement readiness concurrently (with optional
      // messaging afterward) so browser placement does not wait behind agent-home,
      // while a shared abort controller cancels siblings on failure.
      const postRunnerAbort = new AbortController();
      const relayPostRunnerAbort = () => postRunnerAbort.abort(signal.reason);
      if (signal.aborted) relayPostRunnerAbort();
      else signal.addEventListener("abort", relayPostRunnerAbort, { once: true });
      const postRunnerSignal = postRunnerAbort.signal;
      try {
        const agentHomeStep = this.#startupStep("agent-home", () =>
          this.#waitFor({
            ask: (waiting) => this.#host.ensureAgentHome(origin, manifest.deploymentId, waiting),
            component: "runner",
            late: () => agentHomeUnfinished,
            signal: postRunnerSignal,
          }),
        ).then(() => {
          this.#assertCompleteStack();
          this.#setStatus({
            components: componentState(this.#status.components, "runner", "ready"),
          });
        });

        const browserPlacementStep = (async () => {
          try {
            await this.#startupStep("browser-placement", () =>
              this.#waitFor({
                ask: (waiting) =>
                  this.#host.waitForBrowserPlacement(
                    origin,
                    manifest.deploymentId,
                    manifest.environmentId as EnvironmentId,
                    browser.runtimeId,
                    waiting,
                  ),
                component: "runner",
                late: () => tookTooLong("browser"),
                signal: postRunnerSignal,
              }),
            );
          } catch (error) {
            // A service that stopped is that service's failure, not the browser's.
            if (postRunnerSignal.aborted || error instanceof PersonalChildExitedError) throw error;
            throw new PersonalBrowserUnavailableError(safeErrorDetail(error), { cause: error });
          }
          this.#assertCompleteStack();
          this.#setStatus({
            components: componentState(this.#status.components, "browser", "ready"),
          });
        })();

        try {
          await Promise.all([agentHomeStep, browserPlacementStep]);
        } catch (error) {
          postRunnerAbort.abort(error);
          await Promise.allSettled([agentHomeStep, browserPlacementStep]);
          throw error;
        }
      } finally {
        signal.removeEventListener("abort", relayPostRunnerAbort);
      }

      // Last, and never gating: messaging carries Slack, and a Deployment with no
      // messaging account connected is complete without it. Leave `channel-runtime`
      // stopped at boot when no external messaging accounts exist yet, and start it
      // on demand if a client connects Slack later.
      await this.#startupStep("messaging", () =>
        this.#startMessaging(release, manifest, paths, secrets, origin, signal),
      );
      throwIfAborted(signal, "Personal setup was cancelled.");
      this.#assertCompleteStack();
    } finally {
      await independentStarts;
    }
  }

  async #startupStep<T>(step: string, start: () => Promise<T>): Promise<T> {
    const started = performance.now();
    try {
      const result = await start();
      this.#log("desktop.startup.step.finished", { step, elapsedMs: performance.now() - started });
      return result;
    } catch (error) {
      this.#log("desktop.startup.step.failed", {
        step,
        elapsedMs: performance.now() - started,
        error: technicalDetail(error),
      });
      throw error;
    }
  }

  /**
   * One Host process, from spawn to a claimed owner session. The owner claim
   * token is a capability of this one process, so every launch mints its own;
   * everything else comes from the manifest and protected storage, which is
   * what lets a Runner already pointed at this origin reconnect to it.
   */
  async #launchHost(
    release: VerifiedPersonalRuntimeRelease,
    manifestInput: PersonalDeploymentManifest,
    paths: PersonalDeploymentPreparedPaths,
    secrets: PersonalDeploymentSecrets,
    signal: AbortSignal,
  ): Promise<{
    readonly bootstrap: PersonalHostBootstrapResult;
    readonly manifest: PersonalDeploymentManifest;
    readonly origin: string;
    readonly verifiedHost: VerifiedHostEndpoint;
  }> {
    let manifest = manifestInput;
    const ownerClaimToken = randomBytes(32).toString("base64url");
    let extensionDirectory: string | null = null;
    if (this.#extensionOptions.userDataDirectory) {
      try {
        extensionDirectory = await (
          this.#extensionOptions.syncExtensionDirectory ?? syncBrowserExtensionDirectory
        )({
          userDataDirectory: this.#extensionOptions.userDataDirectory,
          zipPath: path.join(release.assets.webDistribution.directory, "browser-extension.zip"),
          log: (message) => this.#log("browser-extension-sync", { message }),
        });
      } catch (error) {
        this.#log("browser-extension-sync-failed", { error: safeErrorDetail(error) });
      }
    }
    let renewDeadline: (() => void) | undefined;
    this.#upgradeStage = null;
    const messagingDemand = await this.#ensureMessagingDemandEndpoint();
    const personFullName = await this.#personFullName();
    // Extension synchronization, messaging endpoint setup, and person lookup
    // all suspend. Never let a superseded startup cross those awaits and spawn
    // a Host belonging to an old intent.
    throwIfAborted(signal, "Personal setup was cancelled.");
    this.#spawn(
      hostSpec(
        release,
        manifest,
        paths,
        secrets,
        ownerClaimToken,
        this.#accountIssuer,
        this.#portalOrigin,
        this.#passkeys,
        extensionDirectory,
        personFullName,
        this.#extraCertificateAuthorities,
        this.#agentHome,
        messagingDemand,
        this.#releaseTrack,
      ),
      (line) => {
        if (line === personalMovedAwayLine) return this.#askSuperseded?.();
        const stage = line.startsWith(`${personalUpgradeProgressLine}: `)
          ? line.slice(personalUpgradeProgressLine.length + 2)
          : null;
        if (
          (stage === null &&
            line !== personalUpgradeProgressLine &&
            line !== personalUpgradeHeartbeatLine) ||
          !renewDeadline ||
          signal.aborted
        )
          return;
        if (stage && /^[a-z-]{1,40}$/u.test(stage)) this.#upgradeStage = stage;
        renewDeadline();
        if (this.#status.step === "starting-host") this.#setStatus({ step: "upgrading-database" });
      },
    );
    const origin = `http://127.0.0.1:${manifest.hostPort}`;
    const verifiedHost = await this.#waitFor({
      ask: (waiting) =>
        withTimeout(
          this.#host.waitForHost(origin, manifest, waiting),
          Math.max(this.#startupTimeoutMs, maximumHostStartupMs),
          {
            signal: waiting,
            timeoutError: () => new Error("The Personal database upgrade timed out."),
          },
        ),
      component: "host",
      late: () =>
        this.#status.step === "upgrading-database"
          ? "The Personal database upgrade stopped making progress."
          : tookTooLong("host"),
      refreshOn: (refresh) => {
        renewDeadline = refresh;
        return () => {
          renewDeadline = undefined;
        };
      },
      signal,
    });
    // Whatever goes wrong from here on is not the conversion: the Host answers only after it.
    this.#upgradeStage = null;
    if (!verifiedHost.discoveryEnvelope) {
      throw new Error("Personal Host canonical discovery did not include its signed envelope.");
    }
    this.#runtime = PersonalHostRuntimeRecordSchema.parse({
      discovery: verifiedHost.discovery,
      discoveryEnvelope: verifiedHost.discoveryEnvelope,
      localOrigin: origin,
      observedAt: this.#now().toISOString(),
      ownership: "desktop-personal-host-supervisor",
      schemaVersion: 2,
      state: "ready",
      verification: "signed-loopback-discovery",
    });
    this.#setStatus({
      components: componentState(this.#status.components, "host", "ready"),
      step: "connecting-computer",
    });
    const bootstrap = await this.#waitFor({
      ask: (waiting) => this.#host.bootstrap(origin, manifest, ownerClaimToken, waiting),
      component: "host",
      late: () => tookTooLong("host"),
      signal,
    });
    if (!manifest.ownerInitialized) {
      manifest = await this.#advanceManifest(manifest, { ownerInitialized: true });
    }
    this.#ownerClaim = {
      hostInstanceId: verifiedHost.discovery.hostInstanceId,
      manifest,
      origin,
      token: ownerClaimToken,
    };
    return { bootstrap, manifest, origin, verifiedHost };
  }

  /**
   * Replaces a crashed Host, with the PostgreSQL under it when that is gone, and
   * nothing else. The Runner keeps executing while its Host connection is down
   * and re-attaches its Runs to the next Host at the same origin, so restarting
   * it too would turn a Host or database crash into lost Runs. A missing Runner,
   * or a PostgreSQL that does not come back, needs a whole-stack restart.
   */
  async #restartBackend(): Promise<boolean> {
    const launch = this.#hostLaunch;
    const runner = this.#children.get("runner");
    if (
      !launch ||
      !runner ||
      !runner.runnerReady ||
      !runner.runnerBootContained ||
      (this.#children.has("postgresql") && this.#children.has("host"))
    ) {
      return false;
    }
    const abort = new AbortController();
    this.#abort = abort;
    try {
      // Messaging's attachment ended with the Host it was attached to.
      const components = this.#runningMessaging()
        ? componentState(this.#status.components, "messaging", "starting")
        : this.#status.components;
      this.#setStatus({
        components: componentState(components, "host", "starting"),
        step: "starting-host",
      });
      // Re-read so a rename made while running reaches the new Host; anything
      // the running Runner and database were started from must be unchanged.
      const manifest = await this.#files.load();
      if (!manifest || !sameRunningIdentity(manifest, launch.manifest)) {
        throw new PersonalHostAuthorityMismatchError();
      }
      if (!this.#children.has("postgresql")) {
        // Should PostgreSQL not come back, the next try is a whole-stack restart.
        this.#hostLaunch = null;
        // The Host cannot outlive the sessions it had.
        const errors: unknown[] = [];
        await this.#stopProcesses(["host"], errors);
        if (errors.length) throw new AggregateError(errors, "The Host could not stop.");
        await this.#loopbackPorts.assertAvailable(manifest.postgresPort, "postgresql");
        await this.#startPostgres(launch.release, manifest, launch.paths, abort.signal);
        this.#hostLaunch = launch;
        this.#setStatus({
          components: componentState(
            componentState(this.#status.components, "postgresql", "ready"),
            "host",
            "starting",
          ),
        });
      }
      await this.#loopbackPorts.assertAvailable(manifest.hostPort, "host");
      const { origin } = await this.#launchHost(
        launch.release,
        manifest,
        launch.paths,
        launch.secrets,
        abort.signal,
      );
      await this.#waitFor({
        ask: (waiting) =>
          this.#host.waitForRunner(
            origin,
            manifest.deploymentId,
            manifest.environmentId as EnvironmentId,
            manifest.runnerId,
            waiting,
          ),
        component: "runner",
        late: () => tookTooLong("runner"),
        signal: abort.signal,
      });
    } catch (error) {
      const errors: unknown[] = [];
      await this.#stopProcesses(["host"], errors);
      if (errors.length) throw new AggregateError(errors, "The crashed Host could not stop.");
      throw error;
    } finally {
      if (this.#abort === abort) this.#abort = undefined;
    }
    throwIfAborted(abort.signal, "Personal Host recovery was cancelled.");
    return true;
  }

  /**
   * Starts `channel-runtime` on demand when a client needs a non-computer
   * messaging provider (such as Slack) and the service was left stopped at boot.
   */
  async ensureMessaging(): Promise<boolean> {
    if (!this.#desiredRunning || !this.#messagingLaunch) return false;
    if (this.#runningMessaging() && this.#status.components.messaging.state === "ready") {
      return true;
    }
    await this.#mutations.run(() => this.#launchMessaging(false));
    return this.#status.components.messaging.state === "ready";
  }

  async #ensureMessagingDemandEndpoint(): Promise<{
    readonly token: string;
    readonly url: string;
  }> {
    if (this.#messagingDemandEndpoint) {
      return {
        token: this.#messagingDemandEndpoint.token,
        url: this.#messagingDemandEndpoint.url,
      };
    }
    const token = randomBytes(32).toString("hex");
    const expectedHeader = Buffer.from(`Bearer ${token}`);
    const server = createHttpServer((request, response) => {
      if (request.method !== "POST" || request.url !== "/ensure-messaging") {
        response.writeHead(404).end();
        return;
      }
      const provided = Buffer.from(request.headers.authorization ?? "");
      if (provided.length !== expectedHeader.length || !timingSafeEqual(provided, expectedHeader)) {
        response.writeHead(401).end();
        return;
      }
      void this.ensureMessaging()
        .then((ready) => {
          response
            .writeHead(ready ? 200 : 503, { "content-type": "application/json" })
            .end(JSON.stringify({ ok: ready }));
        })
        .catch(() => {
          if (!response.headersSent) {
            response
              .writeHead(503, { "content-type": "application/json" })
              .end(JSON.stringify({ ok: false }));
          }
        });
    });
    const port = await new Promise<number>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        const address = server.address();
        if (!address || typeof address === "string") {
          reject(new Error("Messaging demand listener did not bind a loopback port."));
          return;
        }
        resolve(address.port);
      });
    });
    server.unref();
    const endpoint = {
      server,
      token,
      url: `http://127.0.0.1:${port}/ensure-messaging`,
    };
    this.#messagingDemandEndpoint = endpoint;
    return { token: endpoint.token, url: endpoint.url };
  }

  async #closeMessagingDemandEndpoint(): Promise<void> {
    const endpoint = this.#messagingDemandEndpoint;
    this.#messagingDemandEndpoint = null;
    if (!endpoint) return;
    await new Promise<void>((resolve) => {
      endpoint.server.close(() => resolve());
      endpoint.server.closeAllConnections?.();
    });
  }

  async #startMessaging(
    release: VerifiedPersonalRuntimeRelease,
    manifest: PersonalDeploymentManifest,
    paths: PersonalDeploymentPreparedPaths,
    secrets: PersonalDeploymentSecrets,
    origin: string,
    signal: AbortSignal,
  ): Promise<void> {
    this.#messagingLaunch = {
      deploymentId: manifest.deploymentId,
      origin,
      paths,
      release,
      secrets,
    };
    this.#messagingRestartPolicy.reset();
    const connections = this.#host.hasExternalMessagingConnections?.bind(this.#host);
    const needsMessaging = connections
      ? await this.#waitFor({
          ask: (waiting) => connections(origin, manifest.deploymentId, waiting),
          component: "host",
          late: () => tookTooLong("messaging"),
          signal,
        })
      : true;
    if (!needsMessaging) {
      this.#messagingIssue = null;
      this.#setStatus({
        components: componentState(this.#status.components, "messaging", "stopped"),
      });
      return;
    }
    await this.#launchMessaging(false);
  }

  /**
   * One messaging process, from spawn to attached. Nothing here throws: the
   * stack this service rides on is already up, and losing messaging is a
   * component issue rather than a failed Deployment.
   */
  async #launchMessaging(recovery: boolean): Promise<void> {
    const launch = this.#messagingLaunch;
    if (!launch || !this.#desiredRunning || this.#children.has("messaging")) return;
    this.#setStatus({
      components: componentState(this.#status.components, "messaging", "starting"),
    });
    let running: RunningChild;
    let port: number;
    try {
      // The messaging service binds a loopback port only for its own health
      // route, so it is allocated per start rather than pinned in the manifest.
      port = await this.#allocatePort();
      running = this.#spawn(
        messagingSpec(launch.release, launch.paths, launch.secrets, launch.origin, port),
      );
    } catch (error) {
      this.#reportMessagingUnavailable(safeErrorDetail(error));
      return;
    }
    this.#messagingProcess = { port, running };
    if (!(await this.#waitForMessagingAttached(running, launch.deploymentId, port))) return;
    if (recovery) this.#messagingRestartPolicy.markStarted();
    this.#markMessagingReady();
  }

  /**
   * Messaging reconnects to a restarted Host by itself, so its running process
   * is re-proved rather than replaced. One that is not running belongs to its
   * own crash path.
   */
  async #reconfirmMessaging(): Promise<void> {
    const launch = this.#messagingLaunch;
    const messaging = this.#runningMessaging();
    if (!launch || !messaging) return;
    if (
      await this.#waitForMessagingAttached(messaging.running, launch.deploymentId, messaging.port)
    ) {
      this.#markMessagingReady();
    }
  }

  #runningMessaging(): PersonalMessagingProcess | null {
    const messaging = this.#messagingProcess;
    return messaging && this.#children.get("messaging") === messaging.running ? messaging : null;
  }

  #markMessagingReady(): void {
    this.#messagingIssue = null;
    this.#setStatus({
      components: componentState(this.#status.components, "messaging", "ready"),
      ...(this.#status.issue?.component === "messaging" ? { issue: null } : {}),
    });
  }

  /**
   * A spawned messaging service is not a serving one — it is ready when its own
   * readiness route reports the Host connection authenticated. A process that
   * exited instead ends the wait immediately, because the crash path owns that
   * outcome and its bounded restart.
   */
  async #waitForMessagingAttached(
    running: RunningChild,
    deploymentId: string,
    port: number,
  ): Promise<boolean> {
    this.#messagingReadinessAbort?.abort(new Error("A newer messaging readiness check started."));
    const abort = new AbortController();
    this.#messagingReadinessAbort = abort;
    try {
      const outcome = await Promise.race([
        withTimeout(
          this.#host.waitForMessaging(`http://127.0.0.1:${port}`, deploymentId, abort.signal),
          this.#startupTimeoutMs,
          {
            abortFallback: "Personal setup was cancelled.",
            signal: abort.signal,
            timeoutError: () => new Error(tookTooLong("messaging")),
          },
        ).then(
          () => ({ kind: "attached" }) as const,
          (error: unknown) => ({ error, kind: "unavailable" }) as const,
        ),
        running.exit.then(() => ({ kind: "exited" }) as const),
      ]);
      if (outcome.kind === "attached")
        return (
          !abort.signal.aborted &&
          this.#desiredRunning &&
          this.#children.get("messaging") === running
        );
      // The process is deliberately left running: it may yet attach, and
      // killing it would spend a restart on a service that is still trying.
      if (outcome.kind === "unavailable" && !abort.signal.aborted && this.#desiredRunning) {
        this.#logWaitFailure("messaging", outcome.error);
        this.#reportMessagingUnavailable(safeErrorDetail(outcome.error), "degraded");
      }
      return false;
    } finally {
      if (this.#messagingReadinessAbort === abort) this.#messagingReadinessAbort = undefined;
      abort.abort(new Error("Personal messaging readiness wait ended."));
    }
  }

  /**
   * Messaging has its own restart backoff and process: the Host, Runner and browser this
   * Deployment is are never torn down for the one service it survives without.
   * The backoff is awaited outside the mutation queue so a messaging crash
   * cannot hold up a stop or a stack recovery.
   */
  async #recoverMessagingAfterCrash(result: ChildExit, startupIntentEpoch: number): Promise<void> {
    const intentIsCurrent = () =>
      !this.#shutdownRequested &&
      this.#desiredRunning &&
      this.#startupIntentEpoch === startupIntentEpoch;
    if (!intentIsCurrent() || !this.#messagingLaunch) return;
    const delayMs = this.#messagingRestartPolicy.nextDelayMs()!;
    this.#reportMessagingUnavailable(
      `${childExitDetail("messaging", result)} ${tryingAgain(delayMs)}`,
      "degraded",
    );
    await delay(delayMs);
    if (!intentIsCurrent()) return;
    await this.#mutations.run(async () => {
      if (!intentIsCurrent()) return;
      await this.#launchMessaging(true);
    });
  }

  #reportMessagingUnavailable(
    detail: string,
    state: DesktopPersonalComponentState = "failed",
  ): void {
    this.#messagingIssue = issue("messaging-unavailable", "messaging", detail, "restart-opensteer");
    this.#setStatus({
      components: componentState(this.#status.components, "messaging", state),
      issue: this.#messagingIssue,
    });
  }

  async #ensureDatabaseInitialized(
    release: VerifiedPersonalRuntimeRelease,
    manifestInput: PersonalDeploymentManifest,
    paths: PersonalDeploymentPreparedPaths,
    secrets: PersonalDeploymentSecrets,
    signal: AbortSignal,
  ): Promise<PersonalDeploymentManifest> {
    let manifest = manifestInput;
    // Every start runs PostgreSQL, so say what to change before initdb or postgres refuses.
    const privilege = await withTimeout(this.#postgresPrivilege(), this.#startupTimeoutMs, {
      abortFallback: "Personal setup was cancelled.",
      signal,
      timeoutError: () => new Error(tookTooLong("postgresql")),
    });
    if (privilege === "elevated") {
      throw new PersonalDatabaseInitializationError(elevatedPostgresMessage(process.platform));
    }
    const observed = await this.#files.inspectDatabase(manifest);
    if (manifest.databaseInitialized) {
      if (observed !== "initialized") {
        throw new PersonalDatabaseInitializationError(
          "The Personal database manifest is initialized but its PostgreSQL data directory is missing or incompatible.",
        );
      }
      return manifest;
    }
    if (observed === "inconsistent") {
      throw new PersonalDatabaseInitializationError(
        "The Personal PostgreSQL directory contains an incomplete or incompatible initialization.",
      );
    }
    if (observed === "empty") {
      // initdb has no stdin password mode; the secret is staged as an
      // owner-only file for exactly this call and removed afterwards.
      const passwordFile = await this.#files.stageDatabaseInitPassword(
        manifest,
        secrets.databasePassword,
      );
      let result;
      try {
        result = await this.#processes.run(
          {
            arguments: [
              "--pgdata",
              paths.postgresDataDirectory,
              "--username",
              "opensteer",
              "--auth-local=scram-sha-256",
              "--auth-host=scram-sha-256",
              "--encoding=UTF8",
              "--no-locale",
              `--pwfile=${passwordFile}`,
            ],
            component: "postgresql",
            cwd: paths.rootDirectory,
            environment: postgresEnvironment(this.#baseEnvironment),
            executable: release.entrypoints.initdb,
          },
          { signal, timeoutMs: this.#startupTimeoutMs },
        );
      } catch (error) {
        if (!(error instanceof PersonalProcessTimeoutError)) throw error;
        throw new Error(tookTooLong("postgresql"), { cause: error });
      } finally {
        // Removal must not mask an initdb failure; the staged file is
        // owner-only inside the deployment's private directory and the next
        // initialization attempt re-stages over it.
        await this.#files.discardDatabaseInitPassword(manifest).catch(() => undefined);
      }
      if (result.code !== 0) {
        this.#log("desktop.personal.database-creation-failed", {
          error: `initdb ended with ${result.signal ?? `exit ${result.code}`}`,
          output: logTail(result.stderr),
        });
        throw new PersonalDatabaseInitializationError(
          "This computer couldn't create your private database. Check that it has free disk space, then try again.",
        );
      }
      if ((await this.#files.inspectDatabase(manifest)) !== "initialized") {
        throw new PersonalDatabaseInitializationError(
          "PostgreSQL initialization did not produce the pinned data format.",
        );
      }
    }
    manifest = await this.#advanceManifest(manifest, { databaseInitialized: true });
    return manifest;
  }

  /** Starts PostgreSQL and, once it takes connections, watches that it goes on doing so. */
  async #startPostgres(
    release: VerifiedPersonalRuntimeRelease,
    manifest: PersonalDeploymentManifest,
    paths: PersonalDeploymentPreparedPaths,
    signal: AbortSignal,
  ): Promise<void> {
    const postgres = this.#spawn(postgresSpec(release, manifest, paths));
    const check = {
      cwd: paths.rootDirectory,
      environment: postgresEnvironment(this.#baseEnvironment),
      pgIsReady: release.entrypoints.pgIsReady,
      port: manifest.postgresPort,
      processes: this.#processes,
    };
    await this.#waitFor({
      ask: (waiting) => waitForPostgresReady({ ...check, signal: waiting }),
      component: "postgresql",
      late: () => tookTooLong("postgresql"),
      signal,
    });
    const ended = new AbortController();
    void postgres.exit.then(() => ended.abort());
    void this.#endUnusablePostgres(postgres, () =>
      postgresTakesConnections({ ...check, signal: ended.signal }),
    ).catch(() => undefined);
  }

  /**
   * PostgreSQL can run and serve nobody. Told to stop by a stray SIGTERM it refuses every new
   * connection and waits, without end, for the Host to leave; hung, it answers nothing. It does not
   * exit then, and the Host does not either, so nothing would restart them. Whether it takes
   * connections is therefore what counts: one that does not is ended, and recovered like any other
   * that exited. A check that came to no answer says something of the computer, not of PostgreSQL,
   * and counts for neither.
   */
  async #endUnusablePostgres(
    postgres: RunningChild,
    accepts: () => Promise<boolean | undefined>,
  ): Promise<void> {
    const isCurrent = () => this.#children.get("postgresql") === postgres && !postgres.expectedExit;
    for (let failures = 0; failures < databaseCheckFailureLimit;) {
      await delay(this.#databaseCheckMs);
      if (!isCurrent()) return;
      const answer = await accepts().catch(() => undefined);
      if (answer !== undefined) failures = answer ? 0 : failures + 1;
    }
    if (!isCurrent()) return;
    this.#log("personal-postgres-unusable", {});
    await postgres.child.terminate("graceful");
    await waitForExit(postgres, this.#shutdownTimeoutMs).catch(() =>
      postgres.child.terminate("force"),
    );
  }

  async holdIdleForUpdate() {
    if (this.#runnerShutdownUnconfirmed || this.#computerUseDrain) return null;
    const vacant = () =>
      !this.#desiredRunning && this.#children.size === 0 && !this.#computerUseDrain;
    if (vacant()) return { current: vacant, release: async () => {} };
    const runner = this.#children.get("runner");
    const receipt = runner?.runnerReceipt;
    if (!runner || !receipt) return null;
    const control = await readFile(receipt.file, "utf8")
      .then((raw) => DesktopRunnerReadySchema.parse(JSON.parse(raw)))
      .catch(() => null);
    const hold = control && (await holdDesktopRunnerIdle(control));
    return (
      hold && {
        release: hold.release,
        current: () =>
          this.#children.get("runner") === runner &&
          !runner.expectedExit &&
          !this.#runnerShutdownUnconfirmed &&
          !this.#computerUseDrain &&
          hold.current(),
      }
    );
  }

  restartForAgentMode(): Promise<void> {
    if (this.#agentModeRestartPromise) return this.#agentModeRestartPromise;
    const operation = this.#restartForAgentMode();
    this.#agentModeRestartPromise = operation;
    void operation.then(
      () => {
        if (this.#agentModeRestartPromise === operation) this.#agentModeRestartPromise = undefined;
      },
      () => {
        if (this.#agentModeRestartPromise === operation) this.#agentModeRestartPromise = undefined;
      },
    );
    return operation;
  }

  async #restartForAgentMode(): Promise<void> {
    const plan = await this.#mutations.run(async () => {
      const spec = this.#runnerSpec;
      if (!spec || this.#shutdownRequested) return null;
      const startupIntentEpoch = this.#startupIntentEpoch;
      this.#completedStartupIntentEpoch = undefined;
      this.#setStatus({
        components: componentState(this.#status.components, "runner", "starting"),
        issue: null,
        state: "degraded",
        step: "starting-local-agents",
      });
      const errors: unknown[] = [];
      const deploymentId = this.#computerUseSlotId;
      const workerEpoch = this.#computerUseWorkerEpoch;
      const bridgeDrain = this.#beginComputerUseDrain();
      const hostLaunch = this.#hostLaunch;
      const receipt = this.#children.get("runner")?.runnerReceipt;
      if (receipt)
        await replacePrivateFileAtomically(receipt.file, "restarting").catch((error: unknown) =>
          errors.push(error),
        );
      this.#browser?.prepareRunnerRestart?.();
      await this.#stopProcesses(["runner"], errors);
      if (this.#children.has("runner")) throw new AggregateError(errors, hostedStopProblem);
      return {
        bridgeDrain,
        deploymentId,
        errors,
        hostLaunch,
        spec,
        startupIntentEpoch,
        workerEpoch,
      };
    });
    if (!plan) return;

    const intentIsCurrent = () =>
      !this.#shutdownRequested &&
      this.#desiredRunning &&
      this.#startupIntentEpoch === plan.startupIntentEpoch;
    const ownsWorker = () =>
      this.#runnerSpec === plan.spec &&
      this.#computerUseSlotId === plan.deploymentId &&
      this.#computerUseWorkerEpoch === plan.workerEpoch &&
      this.#hostLaunch === plan.hostLaunch &&
      !this.#children.has("runner");

    // Release the mutation queue while the bridge closes. A newer intent can
    // cancel this wait without cancelling the cleanup itself.
    let bridgeFailure: unknown;
    if (plan.bridgeDrain && intentIsCurrent()) {
      const wait = new AbortController();
      this.#restartWait = wait;
      try {
        await plan.bridgeDrain.waitForConfirmation(wait.signal, this.#startupTimeoutMs);
      } catch (error) {
        bridgeFailure = error;
      } finally {
        if (this.#restartWait === wait) this.#restartWait = undefined;
      }
    }

    await this.#mutations.run(async () => {
      const continueCurrentIntent = (): boolean => {
        if (intentIsCurrent()) return true;
        if (
          !this.#shutdownRequested &&
          this.#desiredRunning &&
          this.#startupIntentEpoch !== plan.startupIntentEpoch
        )
          throw new PersonalAgentModeRestartSupersededError();
        return false;
      };
      const recoverMissingRequiredChild = async (includeRunner = false): Promise<boolean> => {
        const component = requiredComponents.find(
          (candidate) =>
            (includeRunner || candidate !== "runner") && !this.#children.has(candidate),
        );
        if (!component) return false;
        await this.#recoverAfterCrash(
          component,
          childExitDetail(component),
          plan.startupIntentEpoch,
          true,
        );
        continueCurrentIntent();
        return true;
      };
      if (!continueCurrentIntent()) return;
      if (!ownsWorker()) return;
      // Host and PostgreSQL normally stay alive while Runner changes mode. If
      // either one exited while the secure-cleanup proof was pending, this
      // continuation owns the recovery: do not launch a partial Runner and do
      // not depend on the ordinary ready-state crash hook, which is
      // intentionally suspended while this restart is degraded.
      if (await recoverMissingRequiredChild()) return;
      if (bridgeFailure) {
        this.#reportWorkerWait(safeErrorDetail(bridgeFailure));
        plan.errors.push(bridgeFailure);
        throw new AggregateError(plan.errors, hostedStopProblem);
      }
      if (this.#browser?.drainRunnerAttachments && !(await this.#browser.drainRunnerAttachments()))
        plan.errors.push(new Error(hostedStopProblem));
      if (!continueCurrentIntent()) return;
      if (await recoverMissingRequiredChild()) return;
      const manifest = plan.hostLaunch?.manifest;
      let { spec } = plan;
      if (plan.deploymentId && manifest) {
        const bridge = await this.#computerUse?.startForSlot(plan.deploymentId, {
          deploymentId: manifest.deploymentId,
          hostInstanceId: manifest.hostInstanceId,
          runnerId: manifest.runnerId,
        });
        // The bridge takes each worker by a token of its own.
        if (bridge && spec.secretInput?.OPENSTEER_COMPUTER_USE_BRIDGE_TOKEN)
          spec = {
            ...spec,
            secretInput: {
              ...spec.secretInput,
              OPENSTEER_COMPUTER_USE_BRIDGE_TOKEN: bridge.token,
            },
          };
      }
      if (!continueCurrentIntent()) return;
      if (await recoverMissingRequiredChild()) return;
      if (!ownsWorker()) return;
      if (plan.bridgeDrain && this.#computerUseDrain === plan.bridgeDrain)
        this.#computerUseDrain = undefined;
      this.#runnerSpec = spec;
      const child = this.#spawn(spec);
      if (child.runnerReceipt) {
        const stoppedMode = child.runnerStoppedMode;
        let earlierBootsContained: boolean;
        const wait = new AbortController();
        this.#restartWait = wait;
        try {
          earlierBootsContained = await this.#waitFor({
            ask: (waiting) =>
              waitForRunnerBootForChild(child, waiting, this.#readRunnerBootReceipt),
            component: "runner",
            late: () => tookTooLong("runner"),
            signal: wait.signal,
          });
        } catch (error) {
          // Whoever ended this wait goes on from here: a quit, or a newer start whose own Runner
          // has to prove itself.
          if (wait.signal.aborted && !continueCurrentIntent()) return;
          const gone = this.#children.get("runner") !== child;
          if (stoppedMode != null && !child.expectedExit && gone)
            this.#onUncontainedBoot?.(stoppedMode);
          if (intentIsCurrent() && (await recoverMissingRequiredChild(true))) return;
          // Alive and silent to the end: its earlier boots are as unproven as if it had said so.
          if (stoppedMode != null && !child.expectedExit && !gone)
            this.#onUncontainedBoot?.(stoppedMode);
          throw error;
        } finally {
          if (this.#restartWait === wait) this.#restartWait = undefined;
        }
        child.runnerBootContained = earlierBootsContained;
        if (!earlierBootsContained) {
          const stoppedMode = this.#agentsStoppedSince?.();
          if (stoppedMode !== null && stoppedMode !== undefined)
            this.#onUncontainedBoot?.(stoppedMode);
          throw new PersonalRunnerContainmentError();
        }
      }
      if (!continueCurrentIntent()) return;
      if (await recoverMissingRequiredChild(true)) return;
      child.runnerReady = child.runnerBootContained;
      if (plan.errors.length) throw new AggregateError(plan.errors, hostedStopProblem);
      this.#assertCompleteStack();
      this.#completedStartupIntentEpoch = plan.startupIntentEpoch;
      this.#setStatus({
        components: componentState(this.#status.components, "runner", "ready"),
        issue: this.#messagingIssue,
        state: "ready",
        step: "ready",
      });
    });
  }

  /**
   * Polls whatever Home this Mac currently hosts until it proves plugin agent
   * work is stopped for `stoppedSince`, keeping up across transient faults and
   * Home restarts, doubling poll intervals up to `#stopProofMaxPollMs`.
   * Resolves `true` when proved or when this Mac hosts no Home (nothing more to
   * prove), `false` when cancelled or shutting down, and throws on permanent
   * Home refusal.
   */
  async waitForStopProof(stoppedSince: string, signal: AbortSignal): Promise<boolean> {
    if (signal.aborted || this.#shutdownRequested) return false;
    const check = this.#host.checkPluginAgentWorkStopped;
    let waitMs = this.#stopProofPollMs;
    const waitBeforeRetry = async (): Promise<void> => {
      await delay(waitMs, signal).catch(() => undefined);
      waitMs = Math.min(this.#stopProofMaxPollMs, waitMs * 2);
    };
    for (;;) {
      if (signal.aborted || this.#shutdownRequested) return false;
      let observed: PersonalDeploymentManifestRead;
      try {
        observed = await this.#files.inspectManifest();
      } catch {
        if (signal.aborted || this.#shutdownRequested) return false;
        await waitBeforeRetry();
        continue;
      }
      if (signal.aborted || this.#shutdownRequested) return false;
      if (observed.kind === "absent") return true;
      if (observed.kind === "invalid") {
        await waitBeforeRetry();
        continue;
      }
      const manifest = observed.manifest;
      if (!check) throw new Error(hostedStopProblem);
      const runtime = this.#runtime;
      if (runtime && runtimeMatchesStopProofTarget(runtime, manifest)) {
        try {
          const confirmed = await check.call(
            this.#host,
            runtime.localOrigin,
            manifest.deploymentId,
            manifest.environmentId as EnvironmentId,
            manifest.runnerId,
            stoppedSince,
            signal,
          );
          if (confirmed) {
            if (signal.aborted || this.#shutdownRequested) return false;
            if (this.#runtime !== runtime) {
              await waitBeforeRetry();
              continue;
            }
            let current: PersonalDeploymentManifestRead;
            try {
              current = await this.#files.inspectManifest();
            } catch {
              if (signal.aborted || this.#shutdownRequested) return false;
              await waitBeforeRetry();
              continue;
            }
            if (signal.aborted || this.#shutdownRequested) return false;
            if (current.kind === "absent") return true;
            if (
              current.kind === "invalid" ||
              this.#runtime !== runtime ||
              !runtimeMatchesStopProofTarget(runtime, current.manifest) ||
              !sameStopProofTarget(manifest, current.manifest)
            ) {
              await waitBeforeRetry();
              continue;
            }
            return true;
          }
        } catch (error: unknown) {
          if (signal.aborted || this.#shutdownRequested) return false;
          if (error instanceof PersonalHostBootstrapRefusedError) throw error;
        }
      }
      await waitBeforeRetry();
    }
  }

  #spawn(spec: PersonalProcessSpec, onLine?: (line: string) => void): RunningChild {
    if (this.#shutdownRequested) throw new Error("Personal deployment is stopping.");
    if (this.#children.has(spec.component)) {
      throw new Error(`Personal ${spec.component} process is already running.`);
    }
    const mode = spec.component === "runner" ? this.#agentsStoppedSince?.() : undefined;
    const runnerReceipt =
      mode === undefined
        ? undefined
        : {
            file: path.join(spec.cwd, "private", `desktop-${randomUUID()}.json`),
            directory: spec.cwd,
          };
    const child = this.#processes.spawn(
      runnerReceipt
        ? {
            ...spec,
            environment: {
              ...spec.environment,
              OPENSTEER_RUNNER_AGENTS_STOPPED_SINCE: mode ?? runnerAgentsRunningSentinel,
              OPENSTEER_RUNNER_SHUTDOWN_RECEIPT: runnerReceipt.file,
            },
          }
        : spec,
    );
    if (spec.component === "runner") this.#computerUseWorkerEpoch += 1;
    const logs = new BoundedPersonalLog(undefined, processSensitiveValues(spec), onLine);
    const stderr = new BoundedPersonalLog(16 * 1_024, processSensitiveValues(spec));
    logs.attach(child.stdout);
    logs.attach(child.stderr);
    stderr.attach(child.stderr);
    let running: RunningChild;
    const exit = new Promise<ChildExit>((resolvePromise) => {
      let settled = false;
      child.once("error", (error) => finish({ code: null, error, signal: null }));
      child.once("exit", (code, signal) => finish({ code, signal }));
      const finish = (value: ChildExit) => {
        if (settled) return;
        settled = true;
        resolvePromise(value);
      };
    });
    running = {
      child,
      component: spec.component,
      exit,
      expectedExit: false,
      logs,
      runnerBootContained: runnerReceipt === undefined,
      runnerReady: false,
      stderr,
      ...(runnerReceipt ? { runnerReceipt } : {}),
      ...(mode !== undefined ? { runnerStoppedMode: mode } : {}),
    };
    this.#children.set(spec.component, running);
    void exit.then((result) => {
      logs.flush();
      stderr.flush();
      if (this.#children.get(spec.component) === running) {
        this.#children.delete(spec.component);
      }
      if (!running.expectedExit && runnerReceipt)
        void rm(runnerReceipt.file, { force: true }).catch(() => undefined);
      if (!running.expectedExit)
        this.#log("desktop.personal.service-stopped", {
          component: spec.component,
          error: result.error
            ? technicalDetail(result.error)
            : (result.signal ?? `exit ${result.code}`),
          output: logTail(stderr.text || logs.text),
        });
      if (running.expectedExit || !this.#desiredRunning) return;
      const recoveryIntentEpoch = this.#startupIntentEpoch;
      if (spec.component === "messaging") {
        // Restarting the stack for messaging would trade a Deployment that
        // works for one that does not, so only this process comes back.
        void this.#recoverMessagingAfterCrash(result, recoveryIntentEpoch).catch(() => undefined);
        return;
      }
      this.#completedStartupIntentEpoch = undefined;
      // A late cleanup receipt changes the retry advice, but the Runner stays
      // degraded and the Host and PostgreSQL still need crash recovery.
      const backendWhileRunnerPaused =
        spec.component !== "runner" &&
        this.#computerUseDrain !== undefined &&
        this.#status.state === "degraded" &&
        this.#status.components.runner.state === "degraded";
      if ((this.#status.state === "ready" && !this.#abort) || backendWhileRunnerPaused) {
        this.#messagingReadinessAbort?.abort(new Error("The Personal Host connection ended."));
        void this.#mutations
          .run(async () => {
            // Another queued exit may already have replaced both services.
            if (this.#children.has(spec.component)) return;
            await this.#recoverAfterCrash(
              spec.component,
              childExitDetail(spec.component, result),
              recoveryIntentEpoch,
              backendWhileRunnerPaused,
            );
          })
          .catch(() => undefined);
      }
    });
    return running;
  }

  /**
   * One wait of the start, and the one rule every wait follows: a slow computer is no fault. It
   * ends with what it waits for, with an answer that says what is wrong, with the end of a
   * process the stack needs, or once nothing was heard for the start's one limit. That a question
   * took long never ends it, so nothing asked here has a shorter limit that does. What it still
   * asks ends with it.
   */
  async #waitFor<T>(input: {
    readonly ask: (waiting: AbortSignal) => Promise<T>;
    readonly component: PersonalRuntimeComponent;
    /** Says what was missing when the limit passed. */
    readonly late: () => string;
    /** Hears of progress, which starts the limit again. */
    readonly refreshOn?: (refresh: () => void) => () => void;
    readonly signal: AbortSignal;
  }): Promise<T> {
    const { component, signal } = input;
    this.#assertExpectedStack(component);
    const ended = new AbortController();
    let result: T;
    try {
      result = await Promise.race([
        withTimeout(input.ask(AbortSignal.any([signal, ended.signal])), this.#startupTimeoutMs, {
          abortFallback: "Personal setup was cancelled.",
          signal,
          ...(input.refreshOn ? { refreshOn: input.refreshOn } : {}),
          timeoutError: () => new Error(input.late()),
        }),
        // Messaging is still running during a Host-only restart, but nothing
        // waits on it and its own crash path owns its exit.
        ...[...this.#children.values()]
          .filter((running) => running.component !== "messaging")
          .map((running) =>
            running.exit.then(async (exit) => {
              running.logs.flush();
              running.stderr.flush();
              if (running.component === "host") {
                const refusal = databaseRefusal(running.stderr.text || running.logs.text);
                if (refusal) throw refusal;
                const conversion = await this.#conversionFailure(
                  `${running.stderr.text}\n${running.logs.text}`,
                );
                if (conversion) throw conversion;
              }
              throw new PersonalChildExitedError(running.component, exit);
            }),
          ),
      ]);
    } catch (error) {
      // Once the conversion has started, every way it can end without success (an
      // exit with or without its own diagnostic, no progress, the overall ceiling)
      // is the same failure, with the same step, rollback version and choices.
      // Evidence is a reported conversion stage; the migration heartbeat alone
      // also runs when nothing is converted, so it is not.
      if (
        !signal.aborted &&
        component === "host" &&
        this.#upgradeStage !== null &&
        !(error instanceof PersonalConversionError || error instanceof PersonalOldDatabaseError)
      )
        throw await this.#conversionStopped(this.#upgradeStage, error);
      if (
        signal.aborted ||
        error instanceof PersonalChildExitedError ||
        permanentStartFailure(error)
      )
        throw error;
      const hostDiagnostic = this.#children.get("host");
      hostDiagnostic?.stderr.flush();
      const refusal = hostDiagnostic && databaseRefusal(hostDiagnostic.stderr.text);
      if (refusal) throw refusal;
      this.#logWaitFailure(component, error);
      throw error;
    } finally {
      ended.abort(new Error("This wait of the start ended."));
    }
    this.#assertExpectedStack(component);
    return result;
  }

  /** The technical part of a wait that failed, for the log; the person reads the error's words. */
  #logWaitFailure(component: PersonalRuntimeComponent, error: unknown): void {
    const output = [...this.#children.values()]
      .map((running) => {
        running.logs.flush();
        return running.logs.text
          ? `${displayComponent(running.component)}: ${running.logs.text}`
          : "";
      })
      .filter(Boolean)
      .join("\n");
    this.#log("desktop.personal.wait-failed", {
      component,
      error: technicalDetail(error),
      output: logTail(output),
    });
  }

  #assertExpectedStack(target: PersonalRuntimeComponent): void {
    const expected =
      target === "postgresql"
        ? (["postgresql"] as const)
        : target === "host"
          ? (["postgresql", "host"] as const)
          : (["postgresql", "host", "runner"] as const);
    for (const component of expected) {
      if (!this.#children.has(component)) {
        throw new PersonalChildExitedError(component);
      }
    }
  }

  #assertCompleteStack(): void {
    for (const component of requiredComponents) {
      if (!this.#children.has(component)) {
        throw new PersonalChildExitedError(component);
      }
    }
  }

  async #recoverAfterCrash(
    component: PersonalStatusComponent,
    /** What happened, in words for the person. */
    reason: string,
    startupIntentEpoch: number,
    requireContainedRunnerBoot = false,
  ): Promise<void> {
    const intentIsCurrent = () =>
      !this.#shutdownRequested &&
      this.#desiredRunning &&
      this.#startupIntentEpoch === startupIntentEpoch;
    if (intentIsCurrent()) this.#completedStartupIntentEpoch = undefined;
    let detail = reason;
    while (intentIsCurrent()) {
      const delayMs = this.#restartPolicy.nextDelayMs()!;
      this.#ownerClaim = null;
      this.#runtime = null;
      this.#setStatus({
        components: componentState(this.#status.components, component, "degraded"),
        issue: issue(
          unavailableIssueCode(component),
          component,
          `${detail} ${tryingAgain(delayMs)}`,
          "restart-opensteer",
        ),
        state: "degraded",
        step: null,
      });
      const wait = new AbortController();
      this.#restartWait = wait;
      await delay(delayMs, wait.signal).catch((error: unknown) => {
        if (!wait.signal.aborted) throw error;
      });
      if (this.#restartWait === wait) this.#restartWait = undefined;
      if (!intentIsCurrent()) return;
      try {
        if ((component === "host" || component === "postgresql") && this.#hostLaunch) {
          const restarted = await this.#restartBackend();
          if (!intentIsCurrent()) return;
          if (restarted) {
            this.#assertCompleteStack();
            this.#restartPolicy.markStarted();
            this.#completedStartupIntentEpoch = startupIntentEpoch;
            this.#setStatus({ issue: this.#messagingIssue, state: "ready", step: "ready" });
            void this.#reconfirmMessaging().catch(() => undefined);
            return;
          }
        }
        // Once all of it has stopped there is nothing left to stop, only a proof that one Runner
        // did, which no retry can bring back: the next Runner looks for what that one left.
        if (this.#children.size || this.#browser) await this.#stopChildren(undefined, "restart");
        if (!intentIsCurrent()) return;
        await this.#startOperation(
          true,
          startupIntentEpoch,
          undefined,
          requireContainedRunnerBoot || this.#agentsStoppedSince?.() != null,
        );
        return;
      } catch (error) {
        if (
          error instanceof PersonalRunnerContainmentError ||
          error instanceof ComputerUseCleanupError
        )
          throw error;
        if (permanentStartFailure(error)) {
          if (this.#shutdownRequested || this.#startupIntentEpoch !== startupIntentEpoch) return;
          if (this.#desiredRunning) {
            const failure = classifyFailure(error, this.#status.step);
            await this.#stopChildren().catch(() => undefined);
            if (this.#shutdownRequested || this.#startupIntentEpoch !== startupIntentEpoch) return;
            this.#desiredRunning = false;
            this.#setFailure(failure.issue, failure.state);
          }
          // Automatic recovery callers intentionally swallow this after the
          // durable failure status is published. Agent-mode restart awaits it
          // and must reject so Local Stop cannot mistake a permanent startup
          // failure for confirmed containment.
          throw error;
        }
        if (!intentIsCurrent()) return;
        this.#log("desktop.personal.restart-failed", { component, error: technicalDetail(error) });
        detail = safeErrorDetail(error);
      }
    }
  }

  async #stopChildren(signal?: AbortSignal, purpose: "stop" | "restart" = "stop"): Promise<void> {
    this.#runnerSpec = null;
    this.#ownerClaim = null;
    this.#hostLaunch = null;
    this.#messagingIssue = null;
    this.#messagingLaunch = null;
    this.#messagingProcess = null;
    this.#messagingReadinessAbort?.abort(new Error("Personal messaging readiness wait ended."));
    await this.#closeMessagingDemandEndpoint();
    this.#runtime = null;
    // Keep the backoff across failed starts; only healthy uptime resets it.
    this.#restartPolicy.dispose();
    this.#messagingRestartPolicy.dispose();
    const errors: unknown[] = this.#runnerShutdownUnconfirmed
      ? [new PersonalRunnerContainmentError()]
      : [];
    // Reverse start order, so messaging leaves before the Host it attaches to.
    await this.#stopProcesses(["messaging"], errors);
    const browser = this.#browser;
    if (browser) {
      this.#setStatus({
        components: componentState(this.#status.components, "browser", "stopping"),
      });
      try {
        await runShutdownStep(this.#log, "browser", "save-and-close", 18_000, (deadline) =>
          browser.stop(signal ? AbortSignal.any([signal, deadline]) : deadline),
        );
        this.#browser = null;
      } catch (error) {
        errors.push(new Error("Browser save and close failed.", { cause: error }));
      } finally {
        this.#setStatus({
          components: componentState(
            this.#status.components,
            "browser",
            this.#browser ? "failed" : "stopped",
          ),
        });
      }
    } else if (this.#status.components.browser.state !== "stopped") {
      this.#setStatus({
        components: componentState(this.#status.components, "browser", "stopped"),
      });
    }
    // Keep the relay and Host alive until the browser's final profile commit.
    const computerUseSlotId = this.#computerUseSlotId;
    const computerUseDrain = this.#beginComputerUseDrain();
    await this.#stopProcesses(["runner"], errors);
    // A real Stop gives the bridge its normal grace period. Recovery can
    // prepare the Host and check exact settlement at the Runner boundary.
    const withinGrace =
      purpose === "stop" && computerUseDrain ? await computerUseDrain.withinGrace : false;
    this.#computerUseSlotId = null;
    if (computerUseSlotId) {
      try {
        await runShutdownStep(this.#log, "computer-use", "stop-slot", 2_000, () =>
          this.#computerUse?.stopForSlot(computerUseSlotId),
        );
      } catch (error) {
        errors.push(error);
      }
    }
    await this.#stopProcesses(["host", "postgresql"], errors);
    if (computerUseDrain) {
      const stopped = computerUseDrain.recordStop(errors.length === 0, withinGrace);
      this.#reconcileComputerUseDrain(computerUseDrain);
      if (!stopped && (purpose === "stop" || computerUseDrain.nonBridgeConfirmed !== true))
        errors.push(new PersonalRunnerContainmentError());
    }
    if (errors.length > 0) {
      throw new AggregateError(errors, "Opensteer did not stop cleanly on this computer.");
    }
  }

  #reportWorkerWait(detail: string): void {
    this.#setStatus({
      components: componentState(this.#status.components, "runner", "degraded"),
      issue: issue("shutdown-incomplete", "runner", detail, "open-diagnostics"),
      state: "degraded",
      step: null,
    });
  }

  #beginComputerUseDrain(): ComputerUseWorkerCleanup | undefined {
    if (this.#computerUseDrain) return this.#computerUseDrain;
    const id = this.#computerUseSlotId;
    const drain = id ? this.#computerUse?.workerDisconnected?.(id) : undefined;
    if (!id || !drain) return undefined;
    const record = new ComputerUseWorkerCleanup(id, drain, (cleanup) =>
      this.#reconcileComputerUseDrain(cleanup),
    );
    this.#computerUseDrain = record;
    return record;
  }

  #reconcileComputerUseDrain(record: ComputerUseWorkerCleanup): void {
    if (this.#computerUseDrain !== record) return;
    // After the startup deadline, the original caller has already received a
    // failure. Update the retry advice without reviving an abandoned start.
    if (
      this.#desiredRunning &&
      !this.#abort &&
      this.#status.issue?.code === "shutdown-incomplete" &&
      this.#status.issue.component === "runner" &&
      record.confirmed !== undefined
    ) {
      this.#setStatus({
        issue: record.confirmed
          ? issue(
              "runner-unavailable",
              "runner",
              "Computer use has closed. Retry to start local agents.",
              "restart-opensteer",
            )
          : issue("shutdown-incomplete", "runner", workerCleanupProblem, "open-diagnostics"),
      });
    }
    if (
      !record.stopped ||
      this.#computerUseSlotId !== null ||
      this.#children.size > 0 ||
      this.#browser !== null ||
      this.#status.state === "stopping"
    )
      return;
    this.#computerUseDrain = undefined;
    if (this.#status.issue?.code === "shutdown-incomplete") {
      this.#setStatus({
        components: stoppedComponents(this.#status.components),
        issue: null,
        state: "stopped",
        step: null,
      });
    }
  }

  async #stopProcesses(
    components: readonly PersonalRuntimeComponent[],
    errors: unknown[],
  ): Promise<void> {
    for (const component of components) {
      const running = this.#children.get(component);
      if (!running) continue;
      running.expectedExit = true;
      let stopped = false;
      let forced = false;
      this.#setStatus({
        components: componentState(this.#status.components, component, "stopping"),
      });
      let finishingSignIn = false;
      try {
        try {
          await runShutdownStep(
            this.#log,
            component,
            "graceful",
            this.#shutdownTimeoutMs,
            async () => {
              const asked = running.child.terminate("graceful");
              void saidFinishingSignIn(running, this.#shutdownTimeoutMs).then((said) => {
                finishingSignIn = said;
                if (said) this.#onFinishingSignIn?.(runnerFinishingSignInMs);
              });
              await asked;
              await waitForExit(running, this.#shutdownTimeoutMs);
            },
          );
        } catch (error) {
          // Killed during a renewal, the engine could leave the person signed out.
          if (!finishingSignIn) throw error;
          await runShutdownStep(
            this.#log,
            component,
            "finish-sign-in",
            runnerFinishingSignInMs,
            async () => waitForExit(running, runnerFinishingSignInMs),
          );
        }
        stopped = true;
      } catch (error) {
        forced = true;
        try {
          await runShutdownStep(
            this.#log,
            component,
            "force",
            Math.min(this.#shutdownTimeoutMs, 2_000),
            async () => {
              await running.child.terminate("force");
              await waitForExit(running, Math.min(this.#shutdownTimeoutMs, 2_000));
            },
          );
          stopped = true;
        } catch (killError) {
          errors.push(new AggregateError([error, killError], `${component} could not stop.`));
        }
      } finally {
        if (stopped && running.runnerReceipt) {
          const { file, directory } = running.runnerReceipt;
          let receiptText: string | undefined;
          let receiptMissing = false;
          try {
            receiptText = await readFile(file, "utf8");
          } catch (error) {
            receiptMissing =
              typeof error === "object" &&
              error !== null &&
              "code" in error &&
              error.code === "ENOENT";
          }
          let proof: RunnerShutdownProof | undefined;
          if (receiptText !== undefined) {
            try {
              proof = RunnerShutdownProofSchema.parse(JSON.parse(receiptText));
            } catch {
              proof = undefined;
            }
          }
          const neverStarted = !forced && !running.runnerReady && receiptMissing;
          const confirmed = await confirmRunnerShutdown(directory, proof, {
            neverStarted,
          }).catch(() => false);
          await rm(file, { force: true }).catch(() => undefined);
          if (!confirmed || forced) {
            this.#runnerShutdownUnconfirmed = true;
            errors.push(new PersonalRunnerContainmentError());
          }
        }
        if (stopped && this.#children.get(component) === running) this.#children.delete(component);
        this.#setStatus({
          components: componentState(
            this.#status.components,
            component,
            stopped ? "stopped" : "failed",
          ),
        });
      }
    }
  }

  async #loadOrCreateManifest(
    release: VerifiedPersonalRuntimeRelease,
    name?: string | undefined,
  ): Promise<PersonalDeploymentManifest> {
    const existing = await this.#files.load();
    if (existing) return existing;
    const firstPort = await this.#allocatePort();
    let secondPort = await this.#allocatePort();
    let attempts = 0;
    while (secondPort === firstPort && attempts < 5) {
      secondPort = await this.#allocatePort();
      attempts += 1;
    }
    if (secondPort === firstPort) throw new Error("Could not allocate distinct private ports.");
    const now = this.#now().toISOString();
    return this.#files.create({
      createdAt: now,
      databaseInitialized: false,
      deploymentId: createId("deployment"),
      environmentId: createId("environment"),
      hostInstanceId: createId("hostInstance"),
      hostKeyFingerprint: null,
      hostPort: firstPort,
      name: name?.trim() || (await this.#computerName()),
      ownerInitialized: false,
      postgresPort: secondPort,
      release: release.identity,
      runnerId: createId("runner"),
      schemaVersion: 3,
      setupIntentId: globalThis.crypto.randomUUID(),
      updatedAt: now,
    });
  }

  async #advanceManifest(
    manifest: PersonalDeploymentManifest,
    updates: Partial<
      Pick<
        PersonalDeploymentManifest,
        "databaseInitialized" | "hostKeyFingerprint" | "ownerInitialized"
      >
    >,
  ): Promise<PersonalDeploymentManifest> {
    return this.#files.save(
      manifest,
      PersonalDeploymentManifestSchema.parse({
        ...manifest,
        ...updates,
        revision: manifest.revision + 1,
        updatedAt: this.#now().toISOString(),
      }),
    );
  }

  #assertCompatibleTransition(
    manifest: PersonalDeploymentManifest,
    release: VerifiedPersonalRuntimeRelease,
  ): void {
    const previous = manifest.release;
    const next = release.identity;
    if (
      previous.operatingSystem !== next.operatingSystem ||
      previous.architecture !== next.architecture ||
      (previous.postgresMajor !== next.postgresMajor &&
        !isSupportedPostgresMajorUpgrade(previous.postgresMajor, next.postgresMajor))
    ) {
      throw new PersonalUpdateRequiredError(
        "The bundled Personal runtime requires a platform or PostgreSQL-major migration before this deployment can start.",
      );
    }
    try {
      assertCompatibleRuntimeTransition(previous, next);
    } catch (error) {
      if (error instanceof PersonalRuntimeTransitionError) {
        throw new PersonalUpdateRequiredError(error.message);
      }
      throw error;
    }
    if (
      previous.postgresMajor !== next.postgresMajor &&
      manifest.databaseInitialized &&
      release.legacyPostgres?.major !== previous.postgresMajor
    ) {
      throw new PersonalUpdateRequiredError(
        `The bundled Personal runtime cannot upgrade PostgreSQL ${previous.postgresMajor} to ${next.postgresMajor} because it does not include a PostgreSQL ${previous.postgresMajor} binary.`,
      );
    }
  }

  async #reconcileCompatibleRelease(
    manifest: PersonalDeploymentManifest,
    release: VerifiedPersonalRuntimeRelease,
  ): Promise<PersonalDeploymentManifest> {
    if (JSON.stringify(manifest.release) === JSON.stringify(release.identity)) return manifest;
    await this.#snapshotDatabase(manifest, release.identity);
    // `#release()` has already verified every byte and the manifest's protocol
    // range. The old release is not edited: committing this one manifest
    // revision is the cutover boundary. A crash before it retries the update;
    // a crash after it starts the exact newly committed release.
    try {
      return await this.#files.commitCompatibleRelease(
        manifest,
        release.identity,
        this.#now().toISOString(),
      );
    } catch (error) {
      if (error instanceof PersonalRuntimeTransitionError) {
        throw new PersonalUpdateRequiredError(error.message);
      }
      throw error;
    }
  }

  async #upgradePostgresMajorRelease(
    manifestInput: PersonalDeploymentManifest,
    release: VerifiedPersonalRuntimeRelease,
    paths: PersonalDeploymentPreparedPaths,
    secrets: PersonalDeploymentSecrets,
    signal: AbortSignal,
  ): Promise<PersonalDeploymentManifest> {
    let manifest = manifestInput;
    const pendingJournal = await readPostgresUpgradeJournal(paths.rootDirectory);
    const observed = pendingJournal ? "initialized" : await this.#files.inspectDatabase(manifest);
    const needsDataUpgrade =
      pendingJournal !== null || manifest.databaseInitialized || observed === "initialized";

    if (needsDataUpgrade) {
      const canFinishWithoutLegacy =
        pendingJournal?.step === "restored" ||
        pendingJournal?.step === "swapping" ||
        pendingJournal?.step === "swapped";
      if (
        !canFinishWithoutLegacy &&
        release.legacyPostgres?.major !== manifest.release.postgresMajor
      ) {
        throw new PersonalUpdateRequiredError(
          `The bundled Personal runtime cannot upgrade PostgreSQL ${manifest.release.postgresMajor} to ${release.identity.postgresMajor} because it does not include a PostgreSQL ${manifest.release.postgresMajor} binary.`,
        );
      }
      this.#setStatus({
        components: componentState(this.#status.components, "postgresql", "starting"),
        step: "preparing-database",
      });
      const gate = !(await this.#files.personalStateConverted(manifest));
      const keptFrom = gate ? await this.#files.pinnedSnapshotSourceVersion(manifest) : null;
      const started = performance.now();
      const upgraded = await this.#upgradePostgres({
        allocatePort: this.#allocatePort,
        databasePassword: secrets.databasePassword,
        deploymentRoot: paths.rootDirectory,
        discardInitPassword: () => this.#files.discardDatabaseInitPassword(manifest),
        fromRelease: manifest.release,
        now: this.#now,
        pinned: gate && keptFrom === null,
        postgresDataDirectory: paths.postgresDataDirectory,
        processes: this.#processes,
        release,
        shutdownTimeoutMs: this.#shutdownTimeoutMs,
        signal,
        stageInitPassword: (password) => this.#files.stageDatabaseInitPassword(manifest, password),
        startupTimeoutMs: this.#startupTimeoutMs,
      });
      this.#log("personal-postgres-major-upgrade", {
        databases: upgraded.databases.length,
        durationMs: Math.round(performance.now() - started),
        fromMajor: manifest.release.postgresMajor,
        snapshot: upgraded.snapshotName,
        toMajor: release.identity.postgresMajor,
      });
    }

    try {
      manifest = await this.#files.commitCompatibleRelease(
        manifest,
        release.identity,
        this.#now().toISOString(),
      );
    } catch (error) {
      if (error instanceof PersonalRuntimeTransitionError) {
        throw new PersonalUpdateRequiredError(error.message);
      }
      throw error;
    }
    if (needsDataUpgrade && !manifest.databaseInitialized) {
      manifest = await this.#advanceManifest(manifest, { databaseInitialized: true });
    }
    await removePostgresUpgradeJournal(paths.rootDirectory);
    return manifest;
  }

  /**
   * The children are stopped and the new release has not run yet, so this is
   * the last copy of the data the old release left. Until this Deployment has
   * started healthy after the Personal state conversion, the copy is a gate
   * and is pinned: the conversion cannot be undone in place, so no copy means
   * no update. Afterwards it is a safety net that never holds an update back.
   */
  async #snapshotDatabase(
    manifest: PersonalDeploymentManifest,
    toRelease: PersonalRuntimeIdentity,
  ): Promise<void> {
    if (!manifest.databaseInitialized) return;
    const gate = !(await this.#files.personalStateConverted(manifest));
    // The first gated update pinned the pre-conversion copy. Until a healthy
    // start, a later update's cluster may be partly converted, so it is never
    // pinned in its place: the pristine copy stays the one kept and named.
    const keptFrom = gate ? await this.#files.pinnedSnapshotSourceVersion(manifest) : null;
    if (keptFrom !== null) {
      this.#log("personal-database-snapshot-kept", { from: keptFrom });
      return;
    }
    const started = performance.now();
    try {
      const snapshot = await this.#files.snapshotDatabase(manifest, toRelease, this.#now(), gate);
      this.#log("personal-database-snapshot", {
        durationMs: Math.round(performance.now() - started),
        pinned: gate,
        snapshot,
      });
    } catch (error) {
      this.#log("personal-database-snapshot-skipped", {
        error: safeErrorDetail(error),
        gate,
      });
      if (gate)
        throw new PersonalConversionBackupError(
          `Opensteer didn't update this computer's data because it couldn't keep a copy of it first (${safeErrorDetail(error)}). Free some disk space and try again.`,
        );
    }
  }

  /** The first healthy start after conversion lets the pinned copy age out normally. */
  async #markPersonalStateConverted(manifest: PersonalDeploymentManifest): Promise<void> {
    try {
      await this.#files.markPersonalStateConverted(manifest);
    } catch (error) {
      this.#log("personal-state-converted-mark-failed", { error: safeErrorDetail(error) });
    }
  }

  /** A Host that exited with a failed conversion names its step; this turns it into the error the app shows. */
  async #conversionFailure(diagnostic: string): Promise<PersonalConversionError | null> {
    const step = conversionFailureStep(diagnostic);
    return step === null ? null : this.#conversionStopped(step);
  }

  /** The one failure every unsuccessful end of the conversion becomes. */
  async #conversionStopped(step: string, cause?: unknown): Promise<PersonalConversionError> {
    const manifest = await this.#files.load().catch(() => null);
    const keptFrom = manifest
      ? await this.#files.pinnedSnapshotSourceVersion(manifest).catch(() => null)
      : null;
    return new PersonalConversionError(
      step,
      keptFrom,
      cause === undefined ? undefined : safeErrorDetail(cause),
    );
  }

  #setFailure(
    failure: DesktopPersonalDeploymentIssue,
    state: "repair-required" | "update-required" = "repair-required",
  ): void {
    this.#setStatus({ issue: failure, state, step: null });
  }

  #setStatus(update: Partial<DesktopPersonalDeploymentStatus>): void {
    const nextState = update.state ?? this.#status.state;
    const next = DesktopPersonalDeploymentStatusSchema.parse({
      ...this.#status,
      ...update,
      canStart:
        nextState === "stopped" || nextState === "degraded" || nextState === "repair-required",
    });
    this.#status = next;
    try {
      this.#onStatus(next);
    } catch {
      // Status reporting must never alter service ownership.
    }
    for (const listener of this.#listeners) {
      try {
        listener(next);
      } catch {
        // One renderer listener cannot interrupt the supervisor.
      }
    }
  }
}

/** The Host's Personal state conversion failed; `step` is the stage it names. */
class PersonalConversionError extends Error {
  readonly step: string;
  constructor(step: string, keptFrom: string | null, reason?: string) {
    super(
      `Opensteer couldn't finish converting this computer's data (step "${step}")${
        reason ? `: ${reason}` : ""
      }. ${
        keptFrom
          ? `A copy from before this update is kept, and Opensteer ${keptFrom} can open it.`
          : "No copy from before this update was found on this computer."
      } Try again, or Start fresh to continue with new data.`,
    );
    this.name = "PersonalConversionError";
    this.step = step;
  }
}

class PersonalConversionBackupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PersonalConversionBackupError";
  }
}

/** The step a Host's `PersonalStateConversionError` names, read from its output. */
export function conversionFailureStep(diagnostic: string): string | null {
  return /Personal state conversion failed at step "([a-z-]{1,40})"/u.exec(diagnostic)?.[1] ?? null;
}

class PersonalUpdateRequiredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PersonalUpdateRequiredError";
  }
}

/** Why the Host refused its database before it wrote anything, by its own last words. */
function databaseRefusal(
  diagnostic: string,
): PersonalOldDatabaseError | PersonalUpdateRequiredError | null {
  if (isOldDatabaseDiagnostic(diagnostic)) return new PersonalOldDatabaseError();
  if (isNewerDatabaseDiagnostic(diagnostic))
    return new PersonalUpdateRequiredError(
      "A newer Opensteer updated this computer’s data. Nothing is lost: update Opensteer to open it.",
    );
  return null;
}

export type PostgresPrivilege = "elevated" | "unprivileged";

/**
 * PostgreSQL will not run as root on Linux, nor with an elevated administrator token on
 * Windows ("Run as administrator", or the built-in Administrator account). A Mac app never
 * runs as root, so the Mac starts PostgreSQL as it always has.
 */
export async function postgresPrivilege(
  platform: NodeJS.Platform = process.platform,
  effectiveUserId: number | undefined = process.geteuid?.(),
  windowsGroups: () => Promise<string> = readWindowsGroups,
): Promise<PostgresPrivilege> {
  if (platform === "linux") return effectiveUserId === 0 ? "elevated" : "unprivileged";
  if (platform !== "win32") return "unprivileged";
  // The token's integrity label: High (S-1-16-12288) when elevated, System (S-1-16-16384) for
  // a service. SIDs, unlike whoami's group names and attributes, are not translated.
  return /"S-1-16-(?:12288|16384)"/u.test(await windowsGroups()) ? "elevated" : "unprivileged";
}

async function readWindowsGroups(): Promise<string> {
  const { execFile } = await import("node:child_process");
  return new Promise((resolvePromise, rejectPromise) => {
    execFile(
      windowsSystem32Path(process.env, "whoami.exe"),
      ["/groups", "/fo", "csv", "/nh"],
      { windowsHide: true },
      (error, stdout) => (error ? rejectPromise(error) : resolvePromise(stdout)),
    );
  });
}

export function elevatedPostgresMessage(platform: NodeJS.Platform): string {
  return platform === "win32"
    ? "Opensteer can't start its database with administrator rights. Quit Opensteer and open it again normally, not with Run as administrator."
    : "Opensteer can't start its database as root. Quit Opensteer and open it again as your own user, without sudo.";
}

class PersonalDatabaseInitializationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PersonalDatabaseInitializationError";
  }
}

class PersonalBrowserUnavailableError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "PersonalBrowserUnavailableError";
  }
}

export class PersonalPrivatePortUnavailableError extends Error {
  readonly component: "host" | "postgresql";

  constructor(component: "host" | "postgresql", options?: ErrorOptions) {
    super(
      `The saved Personal ${component === "host" ? "Host" : "PostgreSQL"} loopback port is already in use by another process.`,
      options,
    );
    this.name = "PersonalPrivatePortUnavailableError";
    this.component = component;
  }
}

export class NativePersonalLoopbackPorts implements PersonalLoopbackPortPort {
  async assertAvailable(port: number, component: "host" | "postgresql"): Promise<void> {
    try {
      await bindAndReleaseLoopbackPort(port);
    } catch (error) {
      throw new PersonalPrivatePortUnavailableError(component, { cause: error });
    }
  }
}

class PersonalChildExitedError extends Error {
  readonly component: PersonalRuntimeComponent;

  constructor(component: PersonalRuntimeComponent, result?: ChildExit) {
    super(childExitDetail(component, result));
    this.name = "PersonalChildExitedError";
    this.component = component;
  }
}

/** The Runner or its supervisor could not confirm that all local work stopped. */
class PersonalRunnerContainmentError extends Error {
  constructor(message: string = hostedStopProblem) {
    super(message);
    this.name = "PersonalRunnerContainmentError";
  }
}

/** A newer running intent owns the next Runner and must prove its own containment. */
class PersonalAgentModeRestartSupersededError extends Error {
  constructor() {
    super("The agent-mode restart was superseded by a newer Personal start.");
    this.name = "PersonalAgentModeRestartSupersededError";
  }
}

/**
 * A Home service or Runner this app starts trusts Node's certificate
 * authorities and this computer's, and nothing the app's own environment names:
 * any program running as the person could have set that, and none of it needs
 * the password a keychain trust setting does. A development app is started
 * the same way, as it already took nothing from its environment.
 */
function desktopNodeTrust(environment: Readonly<Record<string, string>>): Record<string, string> {
  return nodeTrustEnvironment(environment, { environmentInputs: "drop" });
}

function postgresSpec(
  release: VerifiedPersonalRuntimeRelease,
  manifest: PersonalDeploymentManifest,
  paths: PersonalDeploymentPreparedPaths,
): PersonalProcessSpec {
  return {
    arguments: [
      "-D",
      paths.postgresDataDirectory,
      "-h",
      "127.0.0.1",
      "-p",
      String(manifest.postgresPort),
      "-c",
      "listen_addresses=127.0.0.1",
      // Preserve existing macOS socket behavior; disable Unix sockets on Linux (avoid /tmp
      // collisions) and Windows (no Unix domain socket needed; clients connect over loopback TCP).
      ...(process.platform === "darwin" ? [] : ["-c", "unix_socket_directories="]),
      "-c",
      "password_encryption=scram-sha-256",
      "-c",
      "logging_collector=off",
      // One person's database on a laptop: no bursty parallel scans on two
      // cores, no idle logical replication launcher, and a WAL ceiling sized
      // for its write rate rather than 1 GB (synchronous_commit remains on).
      "-c",
      "max_parallel_workers_per_gather=0",
      "-c",
      "max_wal_size=256MB",
      "-c",
      "wal_level=minimal",
      "-c",
      "max_wal_senders=0",
      "-c",
      "max_replication_slots=0",
      "-c",
      "max_logical_replication_workers=0",
    ],
    component: "postgresql",
    cwd: paths.rootDirectory,
    environment: postgresEnvironment({}),
    executable: release.entrypoints.postgres,
    // Its fast shutdown: on SIGTERM it would wait, without end, for every client to leave.
    gracefulInterrupt: true,
  };
}

/** The Host receives the wrapping key once, on its inherited startup pipe. */
export function hostSpec(
  release: VerifiedPersonalRuntimeRelease,
  manifest: PersonalDeploymentManifest,
  paths: PersonalDeploymentPreparedPaths,
  secrets: PersonalDeploymentSecrets,
  ownerClaimToken: string,
  accountIssuer: string | null,
  portalOrigin: string | null,
  passkeys: boolean,
  extensionDirectory: string | null,
  ownerNameSeed: string | null,
  /** `NODE_EXTRA_CA_CERTS`, when the app's own environment carried it; otherwise none. */
  extraCertificateAuthorities: string | null = null,
  /** A trial's own Agent home; otherwise none, and the Home uses its default. */
  agentHome: string | null = null,
  /** Loopback wake endpoint so Host can start `channel-runtime` on demand. */
  messagingDemand: { readonly token: string; readonly url: string } | null = null,
  releaseTrack: "beta" | "stable" = "stable",
): PersonalProcessSpec {
  const fingerprint = HostKeyFingerprintSchema.parse(manifest.hostKeyFingerprint);
  const origin = `http://127.0.0.1:${manifest.hostPort}`;
  return {
    arguments: [],
    component: "host",
    cwd: paths.hostDataDirectory,
    environment: {
      ...desktopNodeTrust({
        LANG: "en_US.UTF-8",
        ...(agentHome ? { OPENSTEER_AGENT_HOME: agentHome } : {}),
        OPENSTEER_BIND_ADDRESS: "127.0.0.1",
        OPENSTEER_CANONICAL_ORIGIN: origin,
        OPENSTEER_CREDENTIAL_KEY_PATH: personalCredentialKeySource,
        OPENSTEER_DEPLOYMENT_ID: manifest.deploymentId,
        OPENSTEER_DEPLOYMENT_NAME: manifest.name,
        OPENSTEER_DEPLOYMENT_KIND: "personal",
        OPENSTEER_HOST_DATA_DIR: paths.hostDataDirectory,
        OPENSTEER_HOST_INSTANCE_ID: manifest.hostInstanceId,
        OPENSTEER_HOST_KEY_FINGERPRINT: fingerprint,
        OPENSTEER_HOST_PRIVATE_KEY_PATH: paths.hostPrivateKeyPath,
        OPENSTEER_HOST_PUBLIC_KEY_PATH: paths.hostPublicKeyPath,
        OPENSTEER_HOST_RELEASE_VERSION: release.assets.webDistribution.hostVersion,
        OPENSTEER_RELEASE_TRACK: releaseTrack,
        OPENSTEER_LOCAL_PASSWORD_ENABLED: "false",
        // This Mac's own Opensteer is always a managed main computer: once signed in it works
        // only under the account's lease, and it writes its archives with the bundled tools.
        OPENSTEER_MAIN_COMPUTER: "mac",
        OPENSTEER_POSTGRES_BIN_DIR: personalRuntimePostgresBinDirectory(release),
        OPENSTEER_PASSKEYS: passkeys ? "1" : "0",
        OPENSTEER_HOSTING_ENVIRONMENT_ID: manifest.environmentId,
        OPENSTEER_MODE: "production",
        OPENSTEER_NATIVE_OAUTH_ENABLED: "false",
        OPENSTEER_PORT: String(manifest.hostPort),
        ...(extensionDirectory
          ? { OPENSTEER_BROWSER_EXTENSION_DIRECTORY: extensionDirectory }
          : {}),
        // Not a secret: secret values are redacted wherever they appear in logs, and a short name
        // would be redacted out of unrelated words.
        ...(ownerNameSeed ? { OPENSTEER_OWNER_NAME_SEED: ownerNameSeed } : {}),
        ...(accountIssuer ? { OPENSTEER_PERSONAL_ACCOUNT_ISSUER: accountIssuer } : {}),
        ...(portalOrigin ? { OPENSTEER_PORTAL_ORIGIN: portalOrigin } : {}),
        ...(messagingDemand ? { OPENSTEER_MESSAGING_DEMAND_URL: messagingDemand.url } : {}),
        OPENSTEER_SIGNUP_POLICY: "closed",
        OPENSTEER_WEB_DISTRIBUTION_DIRECTORY: release.assets.webDistribution.directory,
        OPENSTEER_WEB_DISTRIBUTION_MANIFEST: release.assets.webDistribution.manifestPath,
      }),
      // Node's own way to add an authority: only when someone set it for the app on purpose.
      ...(extraCertificateAuthorities ? { NODE_EXTRA_CA_CERTS: extraCertificateAuthorities } : {}),
    },
    executable: release.entrypoints.host,
    secretInput: { [personalCredentialKeySecret]: secrets.credentialKey },
    secretEnvironment: {
      OPENSTEER_AUTH_SECRET: secrets.hostAuthSecret,
      OPENSTEER_DATABASE_URL: databaseUrl(manifest, secrets),
      // Pre-registers the enrollment this computer's messaging service redeems,
      // exactly as a managed Deployment configures its own.
      OPENSTEER_INITIAL_MESSAGING_RUNNER_ENROLLMENT_TOKEN: secrets.messagingEnrollmentToken,
      ...(messagingDemand ? { OPENSTEER_MESSAGING_DEMAND_TOKEN: messagingDemand.token } : {}),
      OPENSTEER_LOCAL_OWNER_CLAIM_TOKEN: ownerClaimToken,
    },
  };
}

/**
 * The messaging computer this Deployment supervises, wired the way
 * `deploy/self-host/compose.yaml` wires `channel-runtime`: the Host over
 * loopback, its own data directory holding its Runner identity, and the one-use
 * enrollment token the Host was configured with.
 */
function messagingSpec(
  release: VerifiedPersonalRuntimeRelease,
  paths: PersonalDeploymentPreparedPaths,
  secrets: PersonalDeploymentSecrets,
  hostOrigin: string,
  port: number,
): PersonalProcessSpec {
  return {
    arguments: [],
    component: "messaging",
    cwd: paths.messagingDataDirectory,
    environment: desktopNodeTrust({
      LANG: "en_US.UTF-8",
      OPENSTEER_MESSAGING_BIND_ADDRESS: "127.0.0.1",
      OPENSTEER_MESSAGING_DATA_DIR: paths.messagingDataDirectory,
      OPENSTEER_MESSAGING_HOST_URL: hostOrigin,
      OPENSTEER_MESSAGING_NAME: "This computer's messaging",
      OPENSTEER_MESSAGING_PORT: String(port),
      OPENSTEER_MODE: "production",
    }),
    executable: release.entrypoints.channelRuntime,
    secretInput: {
      OPENSTEER_RUNNER_ENROLLMENT_TOKEN: secrets.messagingEnrollmentToken,
    },
  };
}

function runnerSpec(
  release: VerifiedPersonalRuntimeRelease,
  manifest: PersonalDeploymentManifest,
  paths: PersonalDeploymentPreparedPaths,
  enrollmentToken: string | null,
  baseEnvironment: Readonly<Record<string, string>>,
  browser: {
    readonly bridgeToken: string;
    readonly runtimeId: string;
    readonly signIn: boolean;
    readonly personFill: boolean;
    readonly url: URL;
  },
  computerUse: { readonly token: string; readonly url: URL } | null,
): PersonalProcessSpec {
  return {
    arguments: [],
    component: "runner",
    cwd: paths.runnerDataDirectory,
    environment: desktopNodeTrust({
      ...baseEnvironment,
      OPENSTEER_AGENT_SKILLS_DIRECTORY: release.assets.agentSkills,
      OPENSTEER_BROWSER_BRIDGE_URL: browser.url.toString(),
      OPENSTEER_BROWSER_HARNESS: release.entrypoints.browserHarness,
      OPENSTEER_BROWSER_RUNTIME_ID: browser.runtimeId,
      // The Runner advertises saved-password sign-ins only for a browser that
      // can run them, so the Host never offers one this Mac cannot finish.
      ...(browser.signIn ? { OPENSTEER_BROWSER_SIGN_IN: "1" } : {}),
      ...(browser.personFill ? { OPENSTEER_BROWSER_PERSON_FILL: "1" } : {}),
      ...(computerUse ? { OPENSTEER_COMPUTER_USE_BRIDGE_URL: computerUse.url.toString() } : {}),
      // Only the engines whose bytes this release ships are named here; an
      // `installed` engine is found by the Runner on the person's own machine.
      ...Object.fromEntries(
        harnessCatalog
          .filter(shipsHarnessRuntimeBytes)
          .map((entry) => [
            harnessExecutableEnvironmentVariable(entry.kind),
            release.harnesses[entry.kind],
          ]),
      ),
      OPENSTEER_DEPLOYMENT_KIND: "personal",
      OPENSTEER_ENVIRONMENT_ID: manifest.environmentId,
      OPENSTEER_HOST_URL: `http://127.0.0.1:${manifest.hostPort}`,
      OPENSTEER_MODE: "production",
      OPENSTEER_NATIVE_FS_HELPER: release.entrypoints.nativeFsHelper,
      OPENSTEER_NODE_EXECUTABLE: release.entrypoints.node,
      OPENSTEER_RUNNER_DATA_DIR: paths.runnerDataDirectory,
      OPENSTEER_RUNNER_ID: manifest.runnerId,
      OPENSTEER_RUNNER_KIND: "main",
      // This Mac's Messages is the person's as much as a second Mac's: it carries their iMessage chat.
      OPENSTEER_RUNNER_MODULES: runnerModules(true, computerUse !== null),
      OPENSTEER_RUNNER_NAME: manifest.name,
    }),
    executable: release.entrypoints.runner,
    // Never in the environment: every Runner credential travels on stdin,
    // which the Runner reads once, before it parses its configuration.
    secretInput: {
      OPENSTEER_BROWSER_BRIDGE_TOKEN: browser.bridgeToken,
      ...(computerUse ? { OPENSTEER_COMPUTER_USE_BRIDGE_TOKEN: computerUse.token } : {}),
      ...(enrollmentToken ? { OPENSTEER_RUNNER_ENROLLMENT_TOKEN: enrollmentToken } : {}),
    },
  };
}

/** True when a Host launched from `next` serves the processes started from `running`. */
function sameRunningIdentity(
  next: PersonalDeploymentManifest,
  running: PersonalDeploymentManifest,
): boolean {
  return (
    (
      [
        "deploymentId",
        "environmentId",
        "hostInstanceId",
        "hostKeyFingerprint",
        "hostPort",
        "postgresPort",
        "runnerId",
      ] as const
    ).every((key) => next[key] === running[key]) &&
    JSON.stringify(next.release) === JSON.stringify(running.release)
  );
}

function databaseUrl(
  manifest: PersonalDeploymentManifest,
  secrets: PersonalDeploymentSecrets,
): string {
  return `postgresql://opensteer:${encodeURIComponent(secrets.databasePassword)}@127.0.0.1:${manifest.postgresPort}/postgres?sslmode=disable`;
}

function postgresEnvironment(
  base: Readonly<Record<string, string>>,
): Readonly<Record<string, string>> {
  return { ...base, LANG: base.LANG ?? "C", LC_ALL: base.LC_ALL ?? "C" };
}

function initialStatus(): DesktopPersonalDeploymentStatus {
  return DesktopPersonalDeploymentStatusSchema.parse({
    canStart: false,
    components: {
      browser: { state: "stopped", version: null },
      host: { state: "stopped", version: null },
      messaging: { state: "stopped", version: null },
      postgresql: { state: "stopped", version: null },
      runner: { state: "stopped", version: null },
    },
    deploymentId: null,
    environmentId: null,
    issue: null,
    schemaVersion: 1,
    state: "checking",
    step: "checking-computer",
  });
}

function componentsWithVersions(
  release: VerifiedPersonalRuntimeRelease,
): DesktopPersonalDeploymentStatus["components"] {
  return {
    browser: { state: "stopped", version: null },
    host: { state: "stopped", version: release.identity.hostVersion },
    // The release pins one version per independently versioned service; the
    // messaging service ships out of the Host's own tree and declares none.
    messaging: { state: "stopped", version: null },
    postgresql: { state: "stopped", version: release.identity.postgresVersion },
    runner: { state: "stopped", version: release.identity.runnerVersion },
  };
}

function componentState(
  components: DesktopPersonalDeploymentStatus["components"],
  component: PersonalStatusComponent,
  state: DesktopPersonalComponentState,
): DesktopPersonalDeploymentStatus["components"] {
  const key = component === "postgresql" ? "postgresql" : component;
  return { ...components, [key]: { ...components[key], state } };
}

function stoppedComponents(
  components: DesktopPersonalDeploymentStatus["components"],
): DesktopPersonalDeploymentStatus["components"] {
  return {
    browser: { ...components.browser, state: "stopped" },
    host: { ...components.host, state: "stopped" },
    messaging: { ...components.messaging, state: "stopped" },
    postgresql: { ...components.postgresql, state: "stopped" },
    runner: { ...components.runner, state: "stopped" },
  };
}

function classifyFailure(
  error: unknown,
  step: DesktopPersonalDeploymentStep | null,
): {
  readonly issue: DesktopPersonalDeploymentIssue;
  readonly state: "repair-required" | "update-required";
} {
  const detail = safeErrorDetail(error);
  if (error instanceof PersonalConversionError) {
    return {
      issue: issue("personal-conversion-failed", "host", detail, "restart-opensteer"),
      state: "repair-required",
    };
  }
  if (error instanceof PersonalConversionBackupError) {
    return {
      issue: issue("disk-space-insufficient", "desktop", detail, "free-disk-space"),
      state: "repair-required",
    };
  }
  if (error instanceof PersonalUpdateRequiredError) {
    return {
      issue: issue("update-incompatible", "desktop", detail, "update-opensteer"),
      state: "update-required",
    };
  }
  if (error instanceof PersonalFilesystemError) {
    return {
      issue: issue(
        error.code,
        "desktop",
        detail,
        error.code === "disk-space-insufficient" ? "free-disk-space" : "restore-permissions",
      ),
      state: "repair-required",
    };
  }
  if (error instanceof PersonalUserEnvironmentError) {
    return {
      issue: issue("provider-environment-unavailable", "runner", detail, "open-diagnostics"),
      state: "repair-required",
    };
  }
  if (error instanceof ProtectedStorageUnavailableError) {
    return {
      issue: issue("protected-storage-unavailable", "desktop", detail, "restore-permissions"),
      state: "repair-required",
    };
  }
  if (error instanceof ProtectedStateUnreadableError) {
    return {
      issue: issue("protected-state-unreadable", "desktop", detail, "open-diagnostics"),
      state: "repair-required",
    };
  }
  if (error instanceof PersonalSnapshotRestorePendingError) {
    return {
      issue: issue("database-initialization-failed", "postgresql", detail, "open-diagnostics"),
      state: "repair-required",
    };
  }
  if (error instanceof PersonalRuntimeReleaseError) {
    return {
      issue: issue(`release-${error.kind}`, "desktop", detail, "install-compatible-release"),
      state: error.kind === "incompatible" ? "update-required" : "repair-required",
    };
  }
  if (error instanceof PersonalOwnerClaimRequiredError) {
    return {
      issue: issue("personal-bootstrap-unavailable", "host", detail, "update-opensteer"),
      state: "repair-required",
    };
  }
  if (error instanceof PersonalHostAuthorityMismatchError) {
    return {
      issue: issue("host-authority-mismatch", "host", detail, "open-diagnostics"),
      state: "repair-required",
    };
  }
  if (
    error instanceof PersonalDatabaseInitializationError ||
    error instanceof PersonalDatabaseUpgradeError
  ) {
    return {
      issue: issue("database-initialization-failed", "postgresql", detail, "open-diagnostics"),
      state: "repair-required",
    };
  }
  if (error instanceof PersonalBrowserUnavailableError) {
    return {
      issue: issue("browser-unavailable", "browser", detail, "open-diagnostics"),
      state: "repair-required",
    };
  }
  if (error instanceof PersonalPrivatePortUnavailableError) {
    return {
      issue: issue("private-port-unavailable", error.component, detail, "open-diagnostics"),
      state: "repair-required",
    };
  }
  if (error instanceof PersonalChildExitedError) {
    return {
      issue: issue(
        unavailableIssueCode(error.component),
        error.component,
        detail,
        "open-diagnostics",
      ),
      state: "repair-required",
    };
  }
  if (nodeErrorCode(error) === "ENOSPC") {
    return {
      issue: issue("disk-space-insufficient", "desktop", detail, "free-disk-space"),
      state: "repair-required",
    };
  }
  const component =
    step === "preparing-database"
      ? "postgresql"
      : step === "starting-host" || step === "upgrading-database" || step === "preparing-agent-home"
        ? "host"
        : step === "starting-local-agents"
          ? "runner"
          : step === "connecting-computer"
            ? "browser"
            : "desktop";
  return {
    issue: issue(
      component === "desktop" ? "unexpected" : unavailableIssueCode(component),
      component,
      detail,
      "open-diagnostics",
    ),
    state: "repair-required",
  };
}

/** The one issue code that says a given service is not running. */
function unavailableIssueCode(
  component: PersonalStatusComponent,
): DesktopPersonalDeploymentIssue["code"] {
  if (component === "postgresql") return "database-unavailable";
  if (component === "host") return "host-unavailable";
  if (component === "runner") return "runner-unavailable";
  if (component === "messaging") return "messaging-unavailable";
  return "browser-unavailable";
}

function issue(
  code: DesktopPersonalDeploymentIssue["code"],
  component: DesktopPersonalDeploymentIssue["component"],
  detail: string,
  repairAction: DesktopPersonalDeploymentIssue["repairAction"],
): DesktopPersonalDeploymentIssue {
  return { code, component, detail: safeErrorDetail(detail), repairAction };
}

/**
 * What a failure of the start says is for the person: which part, in the words the starting screen
 * uses for it, and what comes next. Exit codes and the services' own output go to the app's log.
 */
function componentWords(component: PersonalStatusComponent): string {
  if (component === "postgresql") return "Your private database";
  if (component === "host") return "Opensteer";
  if (component === "runner") return "Local agents";
  if (component === "messaging") return "Messaging";
  return "Opensteer's browser";
}

function childExitDetail(component: PersonalStatusComponent, result?: ChildExit): string {
  return `${componentWords(component)} ${result?.error ? "couldn't start" : "stopped unexpectedly"}.`;
}

function tookTooLong(component: PersonalStatusComponent): string {
  return `${componentWords(component)} didn't start in time. This computer may be very busy.`;
}

const agentHomeUnfinished = "This computer didn't finish preparing your agent's home folder.";
const agentHomeImpossible =
  "This computer couldn't prepare your agent's home folder. Check that Opensteer may write to it, then try again.";

/** Whether a line of the Runner's log says it stopped trying to prepare Agent home. */
function givesUpAgentHome(line: string): boolean {
  if (!line.includes(agentHomeUnpreparedMessage)) return false;
  try {
    const entry = z.object({ message: z.string(), retrying: z.boolean() }).parse(JSON.parse(line));
    return entry.message === agentHomeUnpreparedMessage && !entry.retrying;
  } catch {
    return false;
  }
}

function tryingAgain(delayMs: number): string {
  const seconds = Math.ceil(delayMs / 1_000);
  return `Trying again in ${seconds} ${seconds === 1 ? "second" : "seconds"}.`;
}

/** What a service is called in the log. */
function displayComponent(component: PersonalStatusComponent): string {
  if (component === "postgresql") return "PostgreSQL";
  if (component === "host") return "Host";
  if (component === "runner") return "Runner";
  if (component === "messaging") return "Messaging";
  return "Browser Runtime";
}

function safeErrorDetail(error: unknown): string {
  return sanitizedErrorDetail(error).slice(0, 2_000);
}

/** The end of what a service wrote, for the log, without secrets. */
function logTail(output: string): string {
  return sanitizedErrorDetail(output.trim() || "nothing").slice(-1_200);
}

/** Everything an error and what caused it say, for the log, without secrets. */
function technicalDetail(error: unknown, depth = 0): string {
  const causes =
    error instanceof AggregateError
      ? error.errors
      : error instanceof Error && error.cause !== undefined
        ? [error.cause]
        : [];
  return [
    safeErrorDetail(error),
    ...(depth < 4 ? causes.map((cause) => technicalDetail(cause, depth + 1)) : []),
  ]
    .join(": ")
    .slice(0, 2_000);
}

function sanitizedErrorDetail(error: unknown): string {
  const message =
    error instanceof Error ? error.message : String(error || "Personal setup failed.");
  return redactNetworkCredentials(message, networkCredentialSecrets(process.env))
    .replace(/Bearer\s+[^\s]+/giu, "Bearer [redacted]")
    .replace(/(?:password|token|secret)=([^\s&]+)/giu, "credential=[redacted]")
    .replace(/(postgres(?:ql)?:\/\/[^:\s/]+:)[^@\s/]+@/giu, "$1[redacted]@")
    .replace(/os_secret_[A-Za-z0-9_-]+/gu, "os_secret_[redacted]");
}

/** Whether the Runner being stopped says in time that it is finishing a renewal of a sign-in. */
async function saidFinishingSignIn(running: RunningChild, withinMs: number): Promise<boolean> {
  const file = running.runnerReceipt?.file;
  if (!file) return false;
  let exited = false;
  void running.exit.then(() => (exited = true));
  for (const began = performance.now(); !exited && performance.now() - began < withinMs;) {
    if ((await readFile(file, "utf8").catch(() => "")) === runnerFinishingSignInReceipt)
      return true;
    await delay(Math.min(100, withinMs));
  }
  return false;
}

async function waitForExit(running: RunningChild, timeoutMs: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      running.exit.then(() => undefined),
      new Promise<never>((_resolvePromise, rejectPromise) => {
        timer = setTimeout(
          () => rejectPromise(new Error(`${displayComponent(running.component)} did not stop.`)),
          timeoutMs,
        );
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function boundedDuration(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > 10 * 60_000) {
    throw new TypeError(`${label} is invalid.`);
  }
  return value;
}

async function allocateLoopbackPort(): Promise<number> {
  return new Promise<number>((resolvePromise, rejectPromise) => {
    const server = createServer();
    server.unref();
    server.once("error", rejectPromise);
    server.listen({ host: "127.0.0.1", port: 0 }, () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close();
        rejectPromise(new Error("Could not allocate a private loopback port."));
        return;
      }
      const port = address.port;
      server.close((error) => {
        if (error) rejectPromise(error);
        else resolvePromise(port);
      });
    });
  });
}

async function bindAndReleaseLoopbackPort(port: number): Promise<void> {
  await new Promise<void>((resolvePromise, rejectPromise) => {
    const server = createServer();
    server.unref();
    server.once("error", rejectPromise);
    server.listen({ exclusive: true, host: "127.0.0.1", port }, () => {
      server.close((error) => {
        if (error) rejectPromise(error);
        else resolvePromise();
      });
    });
  });
}

/**
 * Decided by type alone: an error's text can carry a child's output, and a
 * word in a log line must never stop recovery.
 */
function permanentStartFailure(error: unknown): boolean {
  return (
    error instanceof PersonalOldDatabaseError ||
    error instanceof PersonalConversionError ||
    error instanceof PersonalConversionBackupError ||
    error instanceof PersonalFilesystemError ||
    error instanceof PersonalUpdateRequiredError ||
    error instanceof PersonalRuntimeTransitionError ||
    error instanceof PersonalHostAuthorityMismatchError ||
    error instanceof PersonalOwnerClaimRequiredError ||
    error instanceof PersonalDatabaseInitializationError ||
    error instanceof PersonalDatabaseUpgradeError ||
    error instanceof PersonalPrivatePortUnavailableError ||
    error instanceof PersonalUserEnvironmentError ||
    error instanceof PersonalRuntimeReleaseError ||
    error instanceof PersonalSnapshotRestorePendingError ||
    error instanceof ProtectedStorageUnavailableError ||
    error instanceof ProtectedStateUnreadableError
  );
}

const hostedStopProblem = "Couldn't confirm that one task on this computer stopped.";

function runtimeMatchesStopProofTarget(
  runtime: PersonalHostRuntimeRecord,
  manifest: PersonalDeploymentManifest,
): boolean {
  const expectedOrigin = `http://127.0.0.1:${manifest.hostPort}`;
  return (
    runtime.localOrigin === expectedOrigin &&
    runtime.discovery.canonicalOrigin === expectedOrigin &&
    runtime.discovery.deploymentId === manifest.deploymentId &&
    runtime.discovery.hostInstanceId === manifest.hostInstanceId
  );
}

function sameStopProofTarget(
  before: PersonalDeploymentManifest,
  after: PersonalDeploymentManifest,
): boolean {
  return (
    before.deploymentId === after.deploymentId &&
    before.environmentId === after.environmentId &&
    before.hostInstanceId === after.hostInstanceId &&
    before.hostPort === after.hostPort &&
    before.revision === after.revision &&
    before.runnerId === after.runnerId &&
    before.setupIntentId === after.setupIntentId &&
    before.updatedAt === after.updatedAt
  );
}

/** Settles on cancellation even when the underlying filesystem operation stalls. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    void work.catch(() => undefined);
    return Promise.reject(signal.reason);
  }
  return new Promise<T>((resolvePromise, rejectPromise) => {
    const abort = () => {
      void work.catch(() => undefined);
      rejectPromise(signal.reason);
    };
    signal.addEventListener("abort", abort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener("abort", abort);
        resolvePromise(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", abort);
        rejectPromise(error);
      },
    );
  });
}

export async function waitForRunnerBoot(
  file: string,
  deadline: AbortSignal,
  readReceipt: (file: string) => Promise<string> = (target) => readFile(target, "utf8"),
): Promise<boolean> {
  while (!deadline.aborted) {
    let value: ReturnType<typeof DesktopRunnerReadySchema.parse> | null;
    try {
      value = await untilAborted(
        readReceipt(file)
          .then((raw) => DesktopRunnerReadySchema.parse(JSON.parse(raw)))
          .catch(() => null),
        deadline,
      );
    } catch (error) {
      if (deadline.aborted) return false;
      throw error;
    }
    // I/O can finish after the Runner exits or the receipt deadline expires.
    // A late positive receipt no longer belongs to a live admissible boot.
    if (deadline.aborted) return false;
    if (value) return value.earlierBootsContained;
    try {
      await delay(50, deadline);
    } catch (error) {
      if (deadline.aborted) return false;
      throw error;
    }
  }
  return false;
}

/** Ends receipt polling with the exact Runner lifetime instead of a later replacement's. */
function waitForRunnerBootForChild(
  runner: RunningChild,
  signal: AbortSignal,
  readReceipt?: (file: string) => Promise<string>,
): Promise<boolean> {
  const receipt = runner.runnerReceipt;
  if (!receipt) return Promise.resolve(true);
  const ended = new AbortController();
  const childEnded = runner.exit.then(() => {
    ended.abort(new Error("Runner exited before its boot receipt."));
    return false;
  });
  return Promise.race([
    waitForRunnerBoot(receipt.file, AbortSignal.any([signal, ended.signal]), readReceipt),
    childEnded,
  ]);
}

/** What adopting an archive onto this Mac needs, from the move that claimed it. */
export interface PersonalAdoption {
  readonly deploymentId: string;
  readonly name: string;
  readonly hostInstanceId: string;
  readonly transferId: string;
  readonly archivePath: string;
  /** Where the Home's own files that travelled ahead are, if any did. */
  readonly arrivedPath: string;
  readonly dataKeyPath: string;
  readonly completionTokenPath: string;
  /** The epoch the claim moves from; the adopted Home takes the next one. */
  readonly fromEpoch: number;
  /** A Home kept here since it moved away, by its Host instance: adopted instead of an archive. */
  readonly kept?: string | undefined;
  /** With `kept`: the number of the last route the Account knows. */
  readonly connectGeneration?: number | undefined;
  /** This Mac's device Runner of that Opensteer, which becomes its main one (a Change here). */
  readonly runner: {
    readonly runnerId: string;
    readonly environmentId: string;
    readonly identityDirectory: string;
  } | null;
}

/** The archive needs a newer Opensteer than this app carries. */
export class PersonalAdoptionNeedsUpdateError extends Error {
  constructor(detail: string) {
    super(detail || "Update Opensteer on this Mac to finish moving Opensteer here.");
    this.name = "PersonalAdoptionNeedsUpdateError";
  }
}

/** The archive didn't authenticate under its key: nothing was placed, and a new download may. */
export class PersonalAdoptionArchiveRefusedError extends Error {
  constructor(detail: string) {
    super(detail || "The copy of Opensteer that arrived didn't authenticate.");
    this.name = "PersonalAdoptionArchiveRefusedError";
  }
}

/** `deployment-transfer adopt` exits 3 when the archive needs a newer Opensteer. */
const adoptNeedsUpdateExitCode = 3;
/** ...and 4 when the archive didn't authenticate. */
const adoptArchiveRefusedExitCode = 4;
/** `deployment-transfer receive`: the disk is full. */
const diskFullExitCode = 6;
/** ...and Agent home has no place now: the disk it is on is not connected. */
const agentHomeAwayExitCode = 7;
/** ...and nobody offers the copies at the old main computer's address now. */
const copiesEndedExitCode = 8;
/** The longest one adoption may take: the process port's own ceiling for a one-shot. */
const oneCommandMs = 10 * 60_000;

/**
 * The Host's own configuration, running `deployment-transfer adopt` (bundled beside the Host as
 * `services/deployment-transfer.mjs`) instead of the Host. Its credential key is written to
 * `credentialKeyOut` rather than read from the app, so no key is piped to it.
 */
function adoptSpec(
  host: PersonalProcessSpec,
  release: VerifiedPersonalRuntimeRelease,
  input: PersonalAdoption,
  credentialKeyOut: string,
): PersonalProcessSpec {
  const { secretInput: _secretInput, ...spec } = host;
  return {
    ...spec,
    arguments: [
      path.join(release.directory, "services", "deployment-transfer.mjs"),
      "adopt",
      "--input",
      input.archivePath,
      "--arrived",
      input.arrivedPath,
      "--data-key-file",
      input.dataKeyPath,
      "--transfer-id",
      input.transferId,
      "--completion-token-file",
      input.completionTokenPath,
      "--from-epoch",
      String(input.fromEpoch),
      "--credential-key-out",
      credentialKeyOut,
      ...(input.runner ? ["--promote-runner", input.runner.runnerId] : []),
    ],
    executable: release.entrypoints.node,
  };
}

/** Readies the copy of a Home kept here as a restored one, which completes `input`'s transfer. */
function reclaimSpec(
  host: PersonalProcessSpec,
  release: VerifiedPersonalRuntimeRelease,
  input: PersonalAdoption,
): PersonalProcessSpec {
  const { secretInput: _secretInput, ...spec } = host;
  return {
    ...spec,
    arguments: [
      path.join(release.directory, "services", "deployment-transfer.mjs"),
      "restored",
      "--transfer-id",
      input.transferId,
      "--completion-token-file",
      input.completionTokenPath,
      "--from-epoch",
      String(input.fromEpoch),
      "--connect-generation",
      String(input.connectGeneration ?? 0),
    ],
    executable: release.entrypoints.node,
  };
}

/** This Mac's device Runner identity, copied into the new Home's Runner folder when it's empty. */
async function copyRunnerIdentity(
  source: string,
  paths: PersonalDeploymentPreparedPaths,
): Promise<void> {
  const existing = await readdir(paths.runnerDataDirectory).catch(() => [] as string[]);
  if (existing.length > 0) return;
  await cp(source, paths.runnerDataDirectory, {
    errorOnExist: false,
    force: false,
    preserveTimestamps: true,
    recursive: true,
  });
}
